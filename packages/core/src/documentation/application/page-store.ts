/**
 * PageStore: the guarded write of one generated section to a page file (DOC-002, DOC-003, DOCUMENTATION_MODEL §5).
 *
 * The domain decides (`writeSection`: bytes in, bytes out); this use case carries the decision out through the
 * `PageFiles` port, which owns the file system:
 *
 *   lock(page) { read -> writeSection -> replace(expected = what was read) }
 *
 *   written    the file was replaced atomically, only if it still held the bytes that were read (a human editor does
 *              not take our lock, so the lock alone is not enough: `replace` compares before it swaps)
 *   conflict   DOC-002: the proposal went to `.cie/conflicts/<pageId>/<sectionId>.md`, the page was not touched
 *   unchanged / skipped    nothing was written
 *
 * A generator that finds the page changed under it gets DOC_WRITE_RACE and may retry. Pages are created with
 * `createPage`, which refuses to overwrite.
 */
import type { ContentHash, DomainError, Hasher, Result } from '../../shared-kernel/index.js';
import { domainError, err, ok } from '../../shared-kernel/index.js';
import { readPage } from '../domain/read-page.js';
import type { SectionConflict, SectionProposal, WriteTarget } from '../domain/section-writer.js';
import { writeSection } from '../domain/section-writer.js';

/** `wiki`: the committed wiki directory. `draft`: generated drafts under the state directory (`.cie/wiki`). */
export interface PageTarget {
  readonly area: 'wiki' | 'draft';
  /** Path relative to the area root, canonical (`concepts/session.md`). */
  readonly path: string;
}

export interface PageFiles {
  /** The bytes of the page, or null when it does not exist. */
  read(target: PageTarget): Promise<Result<Uint8Array | null, DomainError>>;
  /**
   * Atomically replaces the page (temp file plus rename). `expected` is the hash of the bytes the caller read, or
   * null for "the file must not exist"; if the file differs, nothing is written and the error is DOC_WRITE_RACE.
   */
  replace(target: PageTarget, expected: ContentHash | null, bytes: Uint8Array): Promise<Result<void, DomainError>>;
  /** Writes a blocked proposal under `.cie/conflicts/<pageId>/<sectionId>.md` and returns that path. */
  writeConflict(pageId: string, sectionId: string, text: string): Promise<Result<string, DomainError>>;
  /** The pages of an area (paths relative to its root, .md files only), in code-unit order. */
  list(area: PageTarget['area']): Promise<Result<readonly string[], DomainError>>;
  /** The text of a pending conflict file, or null. */
  readConflict(pageId: string, sectionId: string): Promise<Result<string | null, DomainError>>;
  /** Removes a conflict file once the conflict is resolved. Absent is fine. */
  clearConflict(pageId: string, sectionId: string): Promise<Result<void, DomainError>>;
  /** Every pending conflict, in code-unit order. */
  listConflicts(): Promise<Result<readonly { readonly pageId: string; readonly sectionId: string }[], DomainError>>;
  /** Runs `fn` while holding the page's lock; DOC_LOCK_TIMEOUT when it cannot be had. */
  withLock<T>(target: PageTarget, fn: () => Promise<Result<T, DomainError>>): Promise<Result<T, DomainError>>;
}

export type PageWrite =
  | { readonly kind: 'written'; readonly hash: string }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'skipped'; readonly reason: 'no-slot' }
  | { readonly kind: 'conflict'; readonly conflictPath: string; readonly conflict: SectionConflict };

const fail = (code: string, message: string, details: Record<string, unknown> = {}): Result<never, DomainError> => err(domainError(code, message, details));

/** The text of a conflict file: a header that says what blocked the write, then the proposal as it would have been written. */
function conflictText(pageId: string, c: SectionConflict): string {
  const header = `<!-- cie:conflict page=${pageId} section=${c.sectionId} expected=${c.expectedHash} current=${c.currentHash} proposed=${c.proposedHash} -->`;
  return `${header}\n${c.proposedContent}`;
}

/** Writes one section of a page, under the page's lock. See the file header. */
export async function writePageSection(files: PageFiles, target: PageTarget, proposal: SectionProposal, hasher: Hasher): Promise<Result<PageWrite, DomainError>> {
  return files.withLock(target, async () => {
    const current = await files.read(target);
    if (!current.ok) return current;
    if (current.value === null) return fail('DOC_PAGE_MISSING', `page ${target.path} does not exist; create it first`, { path: target.path });
    const bytes = current.value;
    const mode: WriteTarget = target.area === 'draft' ? 'draft' : 'published';
    const planned = writeSection(bytes, proposal, mode, hasher);
    if (!planned.ok) return planned;
    const outcome = planned.value;
    if (outcome.kind === 'unchanged' || outcome.kind === 'skipped') return ok(outcome);
    if (outcome.kind === 'conflict') return recordConflict(files, bytes, outcome.conflict);
    const replaced = await files.replace(target, hasher.sha256(bytes), outcome.bytes);
    return replaced.ok ? ok({ kind: 'written', hash: outcome.hash }) : replaced;
  });
}

async function recordConflict(files: PageFiles, bytes: Uint8Array, conflict: SectionConflict): Promise<Result<PageWrite, DomainError>> {
  const read = readPage(bytes);
  const pageId = read.state === 'managed' ? read.page.id : null;
  if (pageId === null) return fail('DOC_WRITE_UNMANAGED', 'a conflict can only be recorded for a managed page');
  const written = await files.writeConflict(pageId, conflict.sectionId, conflictText(pageId, conflict));
  return written.ok ? ok({ kind: 'conflict', conflictPath: written.value, conflict }) : written;
}

/** Creates a page that does not exist yet (a generated draft, or `wiki adopt` output). Never overwrites. */
export async function createPage(files: PageFiles, target: PageTarget, bytes: Uint8Array): Promise<Result<void, DomainError>> {
  return files.withLock(target, () => files.replace(target, null, bytes));
}
