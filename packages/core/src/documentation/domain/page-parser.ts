/**
 * PageParser: bytes → ParsedPage (DOC-001, DOC-007, DOCUMENTATION_MODEL §3–§4).
 *
 * Contract:
 *  - detects a YAML front matter block at the very start of the file (`---\n … \n---\n`);
 *  - scans for `<!-- cie:begin … -->` / `<!-- cie:end … -->` pairs and `<!-- cie:slot … -->` markers;
 *  - never decodes the YAML: that is the caller's job. Front matter text is returned as a raw slice;
 *  - never follows links or resolves ids: that is the resolver's job;
 *  - is deterministic and pure: given the same bytes, it always returns the same ParsedPage;
 *  - tolerates CRLF line endings and an optional UTF-8 BOM.
 *
 * Pairing and nesting are NOT validated here: `WikiPage.from` enforces DOC-007. The parser only
 * locates markers and returns them in encounter order.
 */
import { decodeUtf8 } from '../../workspace/public.js';
import type { GenKind, ParsedPage, ParsedSection, ParsedSlot } from './wiki-page.js';

// ------------------------------------------------------------------ byte helpers

/** Returns the index of the next `\n` byte at or after `from`, or `buf.length` if none. */
function nextLF(buf: Uint8Array, from: number): number {
  for (let i = from; i < buf.length; i++) if (buf[i] === 10) return i;
  return buf.length;
}

/** Decodes bytes [from, to) as UTF-8 (invalid sequences become U+FFFD). */
function textSlice(buf: Uint8Array, from: number, to: number): string {
  return decodeUtf8(buf.subarray(from, to));
}

/** Returns the byte offset after a leading UTF-8 BOM in `buf`, or 0 if none. */
function skipBom(buf: Uint8Array): number {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
}

// ------------------------------------------------------------------ front matter

interface FrontMatterResult {
  readonly hasFrontMatter: boolean;
  readonly text: string;
  readonly end: number;
}

function parseFrontMatter(buf: Uint8Array, start: number): FrontMatterResult {
  if (!isFmOpener(buf, start)) return { hasFrontMatter: false, text: '', end: start };
  const cr = buf[start + 3] === 13 ? 1 : 0;
  const bodyStart = start + 3 + cr + 1;
  for (let i = bodyStart; i < buf.length; ) {
    const lf = nextLF(buf, i);
    const { found, end } = findFmCloser(buf, lf);
    if (found) return { hasFrontMatter: true, text: textSlice(buf, bodyStart, lf), end };
    i = lf + 1;
  }
  return { hasFrontMatter: false, text: '', end: start };
}

function isFmOpener(buf: Uint8Array, start: number): boolean {
  const cr = buf[start + 3] === 13 ? 1 : 0;
  return buf[start] === 45 && buf[start + 1] === 45 && buf[start + 2] === 45 && (buf[start + 3] === 10 || (cr === 1 && buf[start + 4] === 10));
}

function findFmCloser(buf: Uint8Array, lf: number): { found: boolean; end: number } {
  const next = lf + 1;
  if (next + 2 >= buf.length || buf[next] !== 45 || buf[next + 1] !== 45 || buf[next + 2] !== 45) return { found: false, end: 0 };
  const afterDashes = next + 3;
  const cr2 = buf[afterDashes] === 13 ? 1 : 0;
  const isEof = afterDashes >= buf.length;
  const isNewline = buf[afterDashes] === 10 || (cr2 === 1 && buf[afterDashes + 1] === 10);
  if (!isEof && !isNewline) return { found: false, end: 0 };
  return { found: true, end: afterDashes + cr2 + 1 };
}

// ------------------------------------------------------------------ marker scanning

/** An HTML comment that starts with `<!-- cie:`. */
interface RawMarker {
  readonly kind: 'begin' | 'end' | 'slot';
  readonly attrs: Record<string, string>;
  /** Byte offset of the first `<` of the comment. */
  readonly offset: number;
  /** Byte offset just after `-->`. */
  readonly end: number;
}

/** Looks for `<!-- cie:…` markers in `buf` starting at `from`, returning them in order. */
function scanMarkers(buf: Uint8Array, from: number): RawMarker[] {
  const markers: RawMarker[] = [];
  let i = from;
  while (i < buf.length) {
    // Find `<!--`.
    const lt = findBytes(buf, [60, 33, 45, 45], i);
    if (lt < 0) break;
    // Find `-->` after the opening.
    const close = findBytes(buf, [45, 45, 62], lt + 4);
    if (close < 0) break;
    const inner = textSlice(buf, lt + 4, close).trim();
    if (inner.startsWith('cie:begin')) {
      const attrs = parseAttrs(inner.slice('cie:begin'.length));
      markers.push({ kind: 'begin', attrs, offset: lt, end: close + 3 });
    } else if (inner.startsWith('cie:end')) {
      const attrs = parseAttrs(inner.slice('cie:end'.length));
      markers.push({ kind: 'end', attrs, offset: lt, end: close + 3 });
    } else if (inner.startsWith('cie:slot')) {
      const attrs = parseAttrs(inner.slice('cie:slot'.length));
      markers.push({ kind: 'slot', attrs, offset: lt, end: close + 3 });
    }
    i = close + 3;
  }
  return markers;
}

/** Finds the first occurrence of `pattern` bytes in `buf` at or after `from`. Returns -1 if not found. */
function findBytes(buf: Uint8Array, pattern: number[], from: number): number {
  outer: for (let i = from; i <= buf.length - pattern.length; i++) {
    for (let j = 0; j < pattern.length; j++) {
      if (buf[i + j] !== pattern[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** Parses ` key=value key2=value2` attribute strings from marker bodies. Values may not contain spaces. */
function parseAttrs(rest: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const part of rest.trim().split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) attrs[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return attrs;
}

// ------------------------------------------------------------------ pair resolution

interface Paired {
  readonly sections: ParsedSection[];
  readonly slots: ParsedSlot[];
  /** DOC-007: unpaired, nested, mismatched or anonymous markers, in document order. */
  readonly problems: string[];
}

function pairSections(markers: RawMarker[]): Paired {
  const out: Paired = { sections: [], slots: [], problems: [] };
  const stack: RawMarker[] = [];
  for (const m of markers) {
    if (m.kind === 'slot') out.slots.push({ sectionId: m.attrs['section'] ?? '', offset: m.offset, end: m.end });
    else if (m.kind === 'begin') beginMarker(out, stack, m);
    else endMarker(out, stack, m);
  }
  for (const open of stack) out.problems.push(`section "${open.attrs['section'] ?? ''}" at byte ${open.offset} is never closed`);
  return out;
}

function beginMarker(out: Paired, stack: RawMarker[], m: RawMarker): void {
  if (stack.length > 0) out.problems.push(`section "${m.attrs['section'] ?? ''}" at byte ${m.offset} is nested inside another section`);
  if ((m.attrs['section'] ?? '') === '') out.problems.push(`a begin marker at byte ${m.offset} has no section id`);
  stack.push(m);
}

function endMarker(out: Paired, stack: RawMarker[], m: RawMarker): void {
  const begin = stack.pop();
  if (begin === undefined) {
    out.problems.push(`an end marker at byte ${m.offset} has no begin marker`);
    return;
  }
  if ((begin.attrs['section'] ?? '') !== (m.attrs['section'] ?? '')) {
    out.problems.push(`the end marker at byte ${m.offset} names section "${m.attrs['section'] ?? ''}", but the open section is "${begin.attrs['section'] ?? ''}"`);
  }
  out.sections.push(resolveSection(begin, m));
}

function resolveSection(begin: RawMarker, end: RawMarker): ParsedSection {
  return {
    sectionId: begin.attrs['section'] ?? '',
    gen: (begin.attrs['gen'] as GenKind | undefined) ?? 'template',
    genSeq: Number(begin.attrs['seq'] ?? '0'),
    writtenHash: begin.attrs['hash'] ?? '',
    sources: (begin.attrs['sources'] ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0),
    beginOffset: begin.offset,
    contentStart: begin.end,
    contentEnd: end.offset,
    endOffset: end.end,
  };
}
// ------------------------------------------------------------------ public API

/** Parses a Markdown page from raw bytes. Never throws: errors are expressed in the returned structure. */
export function parsePage(bytes: Uint8Array): ParsedPage {
  const start = skipBom(bytes);
  const fm = parseFrontMatter(bytes, start);
  const markers = scanMarkers(bytes, fm.end);
  const { sections, slots, problems } = pairSections(markers);
  return { hasFrontMatter: fm.hasFrontMatter, frontMatterText: fm.text, frontMatterEnd: fm.end, sections, slots, markerProblems: problems, bytes };
}
