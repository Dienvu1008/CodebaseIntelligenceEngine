/**
 * SectionWriteGuard and the splice-only writer (DOC-002, DOC-003, DOCUMENTATION_MODEL §5 and §8).
 *
 * `writeSection` plans one generator write to one section of one page, as bytes in and bytes out. It touches the
 * file system never; the PageStore adapter reads the page, calls this, and writes the result atomically under a
 * lock (P04-07).
 *
 *   DOC-007  a page that is not `managed` is never written.
 *   DOC-002  an existing section is replaced only if the SHA-256 of the bytes now between its markers equals the
 *            `hash` its begin marker recorded at the last generator write. Otherwise the outcome is a `conflict`
 *            carrying the proposal, and no bytes are produced.
 *   DOC-003  the result is `before + new block + after`: every byte outside the section's own block is copied
 *            unchanged, so user text, front matter, line endings and the BOM cannot change. Only the generated
 *            content adapts to the page's line ending.
 *
 * A missing section is appended to a draft page, inserted after its `<!-- cie:slot … -->` on a published page when
 * the user placed one, and otherwise skipped (a generator may only add sections where it was invited).
 */
import type { DomainError, Hasher, Result } from '../../shared-kernel/index.js';
import { domainError, err, ok } from '../../shared-kernel/index.js';
import { concatBytes, encodeUtf8, lineEndingOf } from './bytes.js';
import { readPage } from './read-page.js';
import type { GenKind, ParsedPage, Section } from './wiki-page.js';

export interface SectionProposal {
  readonly sectionId: string;
  /** The new content. Line endings are converted to the page's. */
  readonly content: string;
  readonly gen: GenKind;
  readonly seq: number;
  readonly sources: readonly string[];
}

export type WriteTarget = 'draft' | 'published';

/** A proposal blocked by DOC-002: what the generator wanted, and the hashes that disagreed. */
export interface SectionConflict {
  readonly sectionId: string;
  readonly expectedHash: string;
  readonly currentHash: string;
  readonly proposedContent: string;
  readonly proposedHash: string;
}

export type WriteOutcome =
  | { readonly kind: 'written'; readonly bytes: Uint8Array; readonly hash: string }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'conflict'; readonly conflict: SectionConflict }
  | { readonly kind: 'skipped'; readonly reason: 'no-slot' };

const fail = (code: string, message: string, details: Record<string, unknown> = {}): Result<never, DomainError> => err(domainError(code, message, details));

/** What may not appear in a marker attribute or in generated content, or the page could no longer be parsed back. */
function proposalProblem(p: SectionProposal): string | null {
  if (p.sectionId === '' || /[\s"<>]|-->/.test(p.sectionId)) return `section id "${p.sectionId}" is not a valid marker attribute`;
  if (!Number.isSafeInteger(p.seq) || p.seq < 0) return 'seq must be a non-negative integer';
  if (p.sources.some((s) => /[\s,]|-->/.test(s))) return 'a source id contains whitespace, a comma or "-->"';
  if (/[\s]|-->/.test(p.gen)) return 'gen contains whitespace or "-->"';
  if (/<!--\s*cie:(begin|end)/.test(p.content)) return 'the content contains a cie marker';
  return null;
}

const toEol = (text: string, eol: '\n' | '\r\n'): string => text.replace(/\r\n|\r|\n/g, eol);

function beginMarker(p: SectionProposal, hash: string): string {
  return `<!-- cie:begin section=${p.sectionId} gen=${p.gen} seq=${p.seq} hash=${hash} sources=${p.sources.join(',')} -->`;
}

const endMarker = (sectionId: string): string => `<!-- cie:end section=${sectionId} -->`;

function slice(bytes: Uint8Array, from: number, to: number): Uint8Array {
  return bytes.subarray(from, to);
}

/** The block (begin marker, content, end marker) for a proposal, with the hash of its content. */
function renderBlock(p: SectionProposal, eol: '\n' | '\r\n', hasher: Hasher): { bytes: Uint8Array; hash: string } {
  const content = encodeUtf8(toEol(p.content, eol));
  const hash = hasher.sha256(content);
  return { bytes: concatBytes(encodeUtf8(beginMarker(p, hash)), content, encodeUtf8(endMarker(p.sectionId))), hash };
}

function replaceSection(bytes: Uint8Array, s: Section, block: Uint8Array): Uint8Array {
  return concatBytes(slice(bytes, 0, s.begin), block, slice(bytes, s.end, bytes.length));
}

function insertAfterSlot(bytes: Uint8Array, parsed: ParsedPage, p: SectionProposal, block: Uint8Array, eol: '\n' | '\r\n'): Uint8Array | null {
  const slot = parsed.slots.find((s) => s.sectionId === p.sectionId);
  if (slot === undefined) return null;
  return concatBytes(slice(bytes, 0, slot.end), encodeUtf8(eol), block, slice(bytes, slot.end, bytes.length));
}

function appendBlock(bytes: Uint8Array, block: Uint8Array, eol: '\n' | '\r\n'): Uint8Array {
  const endsWithEol = bytes.length > 0 && bytes[bytes.length - 1] === 10;
  return concatBytes(bytes, endsWithEol ? new Uint8Array(0) : encodeUtf8(eol), block, encodeUtf8(eol));
}

/** Plans the write of one proposal. See the file header for the rules. */
export function writeSection(bytes: Uint8Array, proposal: SectionProposal, target: WriteTarget, hasher: Hasher): Result<WriteOutcome, DomainError> {
  const problem = proposalProblem(proposal);
  if (problem !== null) return fail('DOC_WRITE_INVALID_PROPOSAL', problem, { section: proposal.sectionId });
  const read = readPage(bytes);
  if (read.state === 'malformed') return err(read.error);
  if (read.state === 'unmanaged') return fail('DOC_WRITE_UNMANAGED', `the page is unmanaged and is never written: ${read.reason}`);
  const eol = lineEndingOf(bytes);
  const block = renderBlock(proposal, eol, hasher);
  const existing = read.page.sections.find((s) => s.id === proposal.sectionId);
  if (existing === undefined) return ok(addSection(bytes, read.parsed, proposal, target, block, eol));
  const currentHash = hasher.sha256(slice(bytes, existing.contentStart, existing.contentEnd));
  if (existing.writtenHash !== currentHash) {
    const proposedHash = block.hash;
    return ok({ kind: 'conflict', conflict: { sectionId: proposal.sectionId, expectedHash: existing.writtenHash ?? '', currentHash, proposedContent: toEol(proposal.content, eol), proposedHash } });
  }
  const next = replaceSection(bytes, existing, block.bytes);
  return ok(sameBytes(next, bytes) ? { kind: 'unchanged' } : { kind: 'written', bytes: next, hash: block.hash });
}

function addSection(bytes: Uint8Array, parsed: ParsedPage, p: SectionProposal, target: WriteTarget, block: { bytes: Uint8Array; hash: string }, eol: '\n' | '\r\n'): WriteOutcome {
  if (target === 'draft') return { kind: 'written', bytes: appendBlock(bytes, block.bytes, eol), hash: block.hash };
  const inserted = insertAfterSlot(bytes, parsed, p, block.bytes, eol);
  return inserted === null ? { kind: 'skipped', reason: 'no-slot' } : { kind: 'written', bytes: inserted, hash: block.hash };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ------------------------------------------------------------------ conflict resolution (DOCUMENTATION_MODEL §8)

export type ConflictResolution = 'accept' | 'keep' | 'detach';

/**
 * The user's answer to a conflict. Each is an explicit action and the only way a section ever changes after a
 * conflict:
 *   accept  the proposal replaces the section (the only path that overwrites edited generated content);
 *   keep    the current content becomes the baseline: only the begin marker's hash changes;
 *   detach  both markers are removed and the content becomes user-owned for good.
 * `ignore` needs no function: nothing is written.
 */
export function resolveConflict(bytes: Uint8Array, proposal: SectionProposal, resolution: ConflictResolution, hasher: Hasher): Result<Uint8Array, DomainError> {
  const read = readPage(bytes);
  if (read.state === 'malformed') return err(read.error);
  if (read.state === 'unmanaged') return fail('DOC_WRITE_UNMANAGED', `the page is unmanaged and is never written: ${read.reason}`);
  const s = read.page.sections.find((x) => x.id === proposal.sectionId);
  if (s === undefined) return fail('DOC_CONFLICT_NO_SECTION', `section ${proposal.sectionId} is not on the page`, { section: proposal.sectionId });
  if (resolution === 'accept') {
    const problem = proposalProblem(proposal);
    return problem === null ? ok(replaceSection(bytes, s, renderBlock(proposal, lineEndingOf(bytes), hasher).bytes)) : fail('DOC_WRITE_INVALID_PROPOSAL', problem);
  }
  const content = slice(bytes, s.contentStart, s.contentEnd);
  if (resolution === 'detach') return ok(concatBytes(slice(bytes, 0, s.begin), content, slice(bytes, s.end, bytes.length)));
  const marker = rewriteHash(bytes, s, hasher.sha256(content));
  return marker === null ? fail('DOC_CONFLICT_NO_HASH', `the begin marker of section ${proposal.sectionId} has no hash attribute`) : ok(marker);
}

/** Replaces only the `hash=` value inside a section's begin marker, byte for byte: nothing else in it is touched. */
function rewriteHash(bytes: Uint8Array, s: Section, hash: string): Uint8Array | null {
  const key = encodeUtf8(' hash=');
  const at = indexOfBytes(bytes, key, s.begin, s.contentStart);
  if (at < 0) return null;
  const valueStart = at + key.length;
  let valueEnd = valueStart;
  while (valueEnd < s.contentStart && bytes[valueEnd] !== 32 && bytes[valueEnd] !== 9 && bytes[valueEnd] !== 10 && bytes[valueEnd] !== 13 && bytes[valueEnd] !== 45) valueEnd++;
  return concatBytes(slice(bytes, 0, valueStart), encodeUtf8(hash), slice(bytes, valueEnd, bytes.length));
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number, to: number): number {
  for (let i = from; i + needle.length <= to; i++) {
    if (needle.every((b, j) => hay[i + j] === b)) return i;
  }
  return -1;
}