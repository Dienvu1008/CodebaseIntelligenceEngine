/**
 * Link extraction (DOC-004, DOCUMENTATION_MODEL §6): finds the links of a page that point inside the knowledge base
 * and says what each one targets. Pure: page bytes in, links out, in document order.
 *
 * Recognised, all of them:
 *   [text](cie:symbol/<id>)        a symbol or other node; the id is percent-decoded once
 *   [text](cie:concept/<name>)     the node `concept:<name>`
 *   [text](cie:page/<pageId>)      a page by its stable id
 *   [text](cie:file/<path>#L18)    a file; the line fragment is a hint and is dropped
 *   [text](other/page.md#frag)     a relative link to another Markdown file, resolved against the page's directory
 *   [[concept:x]]  [[ts:src/a.ts#f(function)|label]]  [[guides/onboarding]]   the wiki shorthand (never rewritten)
 * Ignored: external URLs, `#anchor` links, links inside fenced code blocks, inline code, HTML comments (which hold
 * the section markers) and the front matter.
 */
import { decodeUtf8 } from '../../workspace/public.js';
import { encodeUtf8 } from './bytes.js';
import type { ParsedPage } from './wiki-page.js';

/** What a link points at. `node` covers symbols and concepts (the full node id); `pagePath` is workspace-relative. */
export type LinkTarget =
  | { readonly kind: 'node'; readonly id: string }
  | { readonly kind: 'page'; readonly id: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'pagePath'; readonly path: string }
  | { readonly kind: 'invalid'; readonly raw: string; readonly why: string };

export interface PageLink {
  readonly target: LinkTarget;
  /** The link text (or the shorthand label), as written. */
  readonly label: string;
  /** The link exactly as written, for reports. */
  readonly raw: string;
  /** Byte offset of the first byte of the link in the page. */
  readonly offset: number;
  /** The generated section the link sits in, or null when it is in user-owned text. */
  readonly section: string | null;
}

const EXTERNAL = /^([a-z][a-z0-9+.-]*:)/i;

/** The same-length text with every character the scanner must not look at replaced by a space (newlines stay). */
function mask(text: string, from: number): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
  let out = blank(text.slice(0, from)) + text.slice(from);
  out = out.replace(/<!--[\s\S]*?-->/g, blank);
  out = out.replace(/^[ \t]{0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[^\n]*$|(?![\s\S]))/gm, blank);
  return out.replace(/(?<!\\)(`+)(?:(?!\1)[\s\S])*?\1/g, blank);
}

/** The closing `)` of a link target that starts after `open`, allowing balanced parentheses; -1 when unbalanced. */
function closingParen(text: string, open: number): number {
  let depth = 1;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') return -1;
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

const normalizePath = (path: string): string | null => {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.pop() === undefined) return null; // leaves the workspace
    } else out.push(seg);
  }
  return out.join('/');
};

/** The target of an inline link's destination. `dir` is the page's directory ('' for the root). */
function inlineTarget(dest: string, dir: string): LinkTarget | null {
  if (dest === '' || dest.startsWith('#')) return null;
  if (dest.startsWith('cie:')) return cieTarget(dest);
  if (EXTERNAL.test(dest) || dest.startsWith('//')) return null;
  const file = dest.split('#')[0] ?? '';
  const decoded = decode(file);
  if (decoded === null || !/\.md$/i.test(decoded)) return null; // only Markdown pages are wiki pages
  const path = normalizePath(decoded.startsWith('/') ? decoded : `${dir}/${decoded}`);
  return path === null ? { kind: 'invalid', raw: dest, why: 'the link leaves the workspace' } : { kind: 'pagePath', path };
}

function cieTarget(dest: string): LinkTarget {
  const m = /^cie:(symbol|concept|page|file)\/(.*)$/.exec(dest);
  if (m === null) return { kind: 'invalid', raw: dest, why: 'unknown cie: link kind' };
  const kind = m[1] as string;
  const rest = (kind === 'file' ? (m[2] ?? '').split('#')[0] : m[2]) ?? '';
  const decoded = decode(rest);
  if (decoded === null || decoded === '') return { kind: 'invalid', raw: dest, why: 'the link target is empty or not valid percent-encoding' };
  if (kind === 'symbol') return { kind: 'node', id: decoded };
  if (kind === 'concept') return { kind: 'node', id: `concept:${decoded}` };
  if (kind === 'page') return { kind: 'page', id: decoded.toLowerCase() };
  return { kind: 'file', path: decoded };
}

/** A `[[…]]` body: `target` or `target|label` (the pipe may be escaped as `\|` inside a table). */
function wikiTarget(body: string): { target: LinkTarget; label: string } {
  const m = /^(.*?)\\?\|([\s\S]*)$/.exec(body);
  const raw = (m === null ? body : (m[1] ?? '')).trim();
  const label = m === null ? raw : (m[2] ?? '').trim();
  if (raw === '') return { target: { kind: 'invalid', raw: `[[${body}]]`, why: 'an empty wiki link' }, label };
  if (raw.startsWith('page:')) return { target: { kind: 'page', id: raw.slice(5).toLowerCase() }, label };
  if (/^[a-z][a-z0-9-]*:/i.test(raw)) return { target: { kind: 'node', id: raw }, label };
  return { target: { kind: 'page', id: raw.toLowerCase() }, label };
}

/** Maps string indexes to byte offsets, for indexes asked in increasing order. */
class ByteMap {
  private at = 0;
  private bytes = 0;
  constructor(private readonly text: string) {}
  offset(index: number): number {
    this.bytes += encodeUtf8(this.text.slice(this.at, index)).length;
    this.at = index;
    return this.bytes;
  }
}

const sectionAt = (parsed: ParsedPage, offset: number): string | null => parsed.sections.find((s) => offset >= s.beginOffset && offset < s.endOffset)?.sectionId ?? null;

/** Every wiki-relevant link of a page, in document order. `pagePath` is the page's workspace-relative path. */
export function extractLinks(parsed: ParsedPage, pagePath: string): PageLink[] {
  const text = decodeUtf8(parsed.bytes);
  const view = mask(text, bodyStart(parsed));
  const dir = pagePath.includes('/') ? pagePath.slice(0, pagePath.lastIndexOf('/')) : '';
  const found: Array<{ index: number; raw: string; label: string; target: LinkTarget }> = [];
  for (const m of view.matchAll(/!?\[((?:[^\]\n\\]|\\.)*)\]\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closingParen(view, open);
    if (close < 0) continue;
    const dest = view.slice(open + 1, close).trim().split(/\s+/)[0] ?? '';
    const target = inlineTarget(dest, dir);
    if (target !== null) found.push({ index: m.index, raw: text.slice(m.index, close + 1), label: m[1] ?? '', target });
  }
  for (const m of view.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
    const w = wikiTarget(m[1] ?? '');
    found.push({ index: m.index, raw: m[0], label: w.label, target: w.target });
  }
  found.sort((a, b) => a.index - b.index);
  const bytes = new ByteMap(text);
  return found.map((f) => {
    const offset = bytes.offset(f.index);
    return { target: f.target, label: f.label, raw: f.raw, offset, section: sectionAt(parsed, offset) };
  });
}

/** The string index where the body starts: after the BOM and the front matter. */
function bodyStart(parsed: ParsedPage): number {
  return decodeUtf8(parsed.bytes.subarray(0, parsed.frontMatterEnd)).length;
}
