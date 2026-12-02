/**
 * `wiki adopt` (DOCUMENTATION_MODEL §3): gives a page without an id its `cie.id`, only on the user's explicit
 * command. Pure: bytes in, bytes out. Nothing but the new lines is added, so the rest of the page, its BOM and its
 * line endings are untouched (DOC-003 applies to what the adopter leaves alone too).
 *
 *   no front matter                     a front matter block with the id is put in front of the text
 *   front matter without a `cie:` key   `cie:` and `id:` are added at the end of the block
 *   `cie:` block without an `id`        an `id:` line is added right under `cie:`
 *
 * Refused instead of guessed: a page that already has an id, front matter outside the supported YAML subset, and a
 * `cie:` written in flow style (`cie: { kind: concept }`), because adding to them blindly could break the page.
 */
import type { DomainError, PageId, Result } from '../../shared-kernel/index.js';
import { domainError, err, ok } from '../../shared-kernel/index.js';
import { concatBytes, encodeUtf8, lineEndingOf } from './bytes.js';
import { readFrontMatter } from './front-matter-yaml.js';
import { pageId } from './wiki-page.js';
import { parsePage } from './page-parser.js';
import { readPage } from './read-page.js';
import { decodeUtf8 } from '../../workspace/public.js';

const fail = (code: string, message: string): Result<never, DomainError> => err(domainError(code, message));

/** The page id a file would get by default: its path under the wiki directory, without `.md`. */
export function defaultPageId(relativePath: string): Result<PageId, DomainError> {
  return pageId(relativePath.replace(/\.md$/i, ''));
}

function bomLength(bytes: Uint8Array): number {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
}

/** Adds `cie.id` to a page. See the file header for what is and is not changed. */
export function adoptPage(bytes: Uint8Array, id: PageId): Result<Uint8Array, DomainError> {
  if (readPage(bytes).state === 'managed') return fail('DOC_ADOPT_ALREADY_MANAGED', 'the page already has a cie.id');
  const eol = lineEndingOf(bytes);
  const parsed = parsePage(bytes);
  const bom = bomLength(bytes);
  if (!parsed.hasFrontMatter) {
    const block = encodeUtf8(`---${eol}cie:${eol}  id: ${id}${eol}---${eol}`);
    return ok(concatBytes(bytes.subarray(0, bom), block, bytes.subarray(bom)));
  }
  if (readFrontMatter(parsed.frontMatterText) === null) return fail('DOC_ADOPT_FRONT_MATTER_UNSUPPORTED', 'the front matter is outside the supported YAML subset; add cie.id by hand');
  return addToFrontMatter(bytes, parsed.frontMatterText, parsed.frontMatterEnd, bom, id, eol);
}

/** Byte offset of the closing `---` line of a front matter whose text ends at `end` (just past that line). */
function closerStart(bytes: Uint8Array, end: number): number {
  const text = decodeUtf8(bytes.subarray(0, end)).replace(/\r?\n$/, '');
  return encodeUtf8(text.slice(0, text.lastIndexOf('---'))).length;
}

function addToFrontMatter(bytes: Uint8Array, fmText: string, end: number, bom: number, id: PageId, eol: '\n' | '\r\n'): Result<Uint8Array, DomainError> {
  const lines = fmText.split(/\r?\n/);
  const cieAt = lines.findIndex((l) => /^cie:/.test(l));
  if (cieAt < 0) {
    const at = closerStart(bytes, end);
    return ok(concatBytes(bytes.subarray(0, at), encodeUtf8(`cie:${eol}  id: ${id}${eol}`), bytes.subarray(at)));
  }
  if (!/^cie:\s*(#.*)?$/.test(lines[cieAt] ?? '')) return fail('DOC_ADOPT_FRONT_MATTER_UNSUPPORTED', 'cie is written in flow style; add its id by hand');
  // The offset just after the `cie:` line: the bom, the opening `---` line, the lines before it, and its own end.
  const head = decodeUtf8(bytes.subarray(bom)).split(/(?<=\n)/);
  const before = head.slice(0, 1 + cieAt + 1).join('');
  const at = bom + encodeUtf8(before).length;
  return ok(concatBytes(bytes.subarray(0, at), encodeUtf8(`  id: ${id}${eol}`), bytes.subarray(at)));
}
