// DOC-007: malformed markers freeze generation. A page with unpaired, nested, overlapping, mismatched, anonymous
// or duplicate-id markers is reported as `malformed` (MALFORMED_MARKERS), and no WikiPage is produced: nothing can
// write to it. A page without an id is `unmanaged`, which is also never written.
import { describe, expect, it } from 'vitest';
import { encode, read } from '../../helpers/pages.js';
import { readPage } from '@cie/core';

const FM = '---\ncie:\n  id: pages/x\n---\n';
const begin = (id: string) => `<!-- cie:begin section=${id} gen=template seq=1 hash=sha256:00 sources=a -->`;
const end = (id: string) => `<!-- cie:end section=${id} -->`;
const raw = (body: string) => readPage(encode(FM + body));

describe('DOC-007: malformed markers freeze generation', () => {
  it.each([
    ['a begin with no end', `${begin('a')}\nx\n`],
    ['an end with no begin', `x\n${end('a')}\n`],
    ['nested sections', `${begin('a')}\n${begin('b')}\nx\n${end('b')}\n${end('a')}\n`],
    ['an end that names another section', `${begin('a')}\nx\n${end('b')}\n`],
    ['two sections with the same id', `${begin('a')}\nx\n${end('a')}\n${begin('a')}\ny\n${end('a')}\n`],
    ['a begin marker with no section id', `<!-- cie:begin gen=template seq=1 hash=sha256:00 -->\nx\n<!-- cie:end -->\n`],
    ['an end before its begin', `${end('a')}\n${begin('a')}\n`],
  ])('reports %s as malformed and produces no page', (_name, body) => {
    const r = raw(body);
    expect(r.state).toBe('malformed');
    if (r.state === 'malformed') {
      expect(r.error.code).toBe('DOC_007_MALFORMED_MARKERS');
      expect(r.error.message).toMatch(/^MALFORMED_MARKERS: /);
    }
    expect('page' in r).toBe(false);
  });

  it('reports a well-formed page as managed', () => {
    expect(raw(`${begin('a')}\nx\n${end('a')}\n${begin('b')}\ny\n${end('b')}\n`).state).toBe('managed');
  });

  it('keeps unrelated HTML comments and look-alike markers out of the way', () => {
    const r = raw(`<!-- a normal comment -->\n<!-- cie:note not a marker -->\n${begin('a')}\nx\n${end('a')}\n`);
    expect(r.state).toBe('managed');
  });

  it('reports malformed markers under CRLF and a BOM the same way', () => {
    const r = read({ id: 'pages/x', body: ['<!-- cie:begin section=a gen=template seq=1 hash=sha256:00 -->\nx\n'], eol: '\r\n', bom: true });
    expect(r.state).toBe('malformed');
  });

  it('treats a page with broken markers and no id as unmanaged (never written either way)', () => {
    const r = readPage(encode(`${begin('a')}\nx\n`));
    expect(r.state).toBe('unmanaged');
  });

  it('reports every problem, not only the first', () => {
    const r = raw(`${end('a')}\n${begin('b')}\n`);
    expect(r.state === 'malformed' && (r.error.details as { problems: string[] }).problems.length).toBe(2);
  });
});
