// Builders for documentation-context tests: wiki pages as bytes, with LF or CRLF endings and an optional BOM.
import { NodeHasher } from '@cie/adapters';
import { readPage, type PageRead } from '@cie/core';

export interface SectionSpec {
  readonly id: string;
  /** Text between the markers, written as given (include your own newlines). */
  readonly content: string;
  readonly attrs?: string;
}

export interface PageSpec {
  readonly id?: string | null;
  readonly title?: string;
  /** Alternating user text and sections: strings are user text, objects are generated sections. */
  readonly body: ReadonlyArray<string | SectionSpec>;
  readonly eol?: '\n' | '\r\n';
  readonly bom?: boolean;
}

export const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const hasher = new NodeHasher();
const withEol = (text: string, eol: '\n' | '\r\n'): string => text.replace(/\r?\n/g, eol);

/** The begin marker with the real SHA-256 of the content as it is written (line endings converted to `eol`). */
export const beginMarker = (s: SectionSpec, eol: '\n' | '\r\n' = '\n'): string =>
  `<!-- cie:begin section=${s.id} gen=template seq=1 hash=${hasher.sha256(encode(withEol(s.content, eol)))} ${s.attrs ?? 'sources=ts:src/a.ts#a(function)'} -->`;
export const endMarker = (s: SectionSpec): string => `<!-- cie:end section=${s.id} -->`;

/** A page as text. `\n` in user text and content is converted to the page's line ending. */
export function pageText(spec: PageSpec): string {
  const eol = spec.eol ?? '\n';
  const fm = spec.id === null ? '' : `---${eol}cie:${eol}  id: ${spec.id ?? 'pages/example'}${eol}  kind: concept${eol}  title: ${spec.title ?? 'Example'}${eol}---${eol}`;
  const body = spec.body.map((b) => (typeof b === 'string' ? b : `${beginMarker(b, eol)}${b.content}${endMarker(b)}`)).join('');
  return (spec.bom === true ? '\uFEFF' : '') + (fm + body).replace(/\r?\n/g, eol);
}

export const pageBytes = (spec: PageSpec): Uint8Array => encode(pageText(spec));

export function read(spec: PageSpec): PageRead {
  return readPage(pageBytes(spec));
}

export function managed(r: PageRead) {
  if (r.state !== 'managed') throw new Error(`expected a managed page, got ${r.state}`);
  return r.page;
}
