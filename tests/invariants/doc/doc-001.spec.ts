// DOC-001: ownership is explicit. Every byte of a wiki page belongs to exactly one region: the bytes of a matched
// `cie:begin` ... `cie:end` block (markers and content) are generated, and every other byte, front matter
// included, is user-owned. Checked as a partition of [0, length) over random pages, with LF and CRLF endings and
// with and without a BOM.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { beginMarker, encode, managed, pageBytes, read, type PageSpec, type SectionSpec } from '../../helpers/pages.js';

const text = fc.stringMatching(/^[a-zA-Z0-9 .,#*_`>|\-\n\u00e9\u1ea1\u4e2d\u{1f600}]{0,40}$/u);
const sectionIds = ['code-locations', 'summary', 'deps', 'inventory', 'notes'];

const specs: fc.Arbitrary<PageSpec> = fc
  .tuple(
    fc.subarray(sectionIds, { minLength: 0, maxLength: 5 }).chain((ids) => fc.tuple(fc.constant(ids), fc.array(text, { minLength: ids.length + 1, maxLength: ids.length + 1 }), fc.array(text, { minLength: ids.length, maxLength: ids.length }))),
    fc.constantFrom('\n' as const, '\r\n' as const),
    fc.boolean(),
  )
  .map(([[ids, users, contents], eol, bom]) => {
    const body: Array<string | SectionSpec> = [];
    ids.forEach((id, i) => {
      body.push(users[i] ?? '', { id, content: contents[i] ?? '' });
    });
    body.push(users[ids.length] ?? '');
    return { id: 'pages/prop', title: 'Pr\u00f4p', body, eol, bom };
  });

describe('DOC-001: ownership is explicit', () => {
  it('partitions every byte of the page into exactly one generated or user-owned region', () => {
    fc.assert(
      fc.property(specs, (spec) => {
        const bytes = pageBytes(spec);
        const page = managed(read(spec));
        const blocks = [
          ...page.sections.map((s) => ({ begin: s.begin, end: s.end, owner: 'generated' })),
          ...page.userRegions.map((r) => ({ begin: r.begin, end: r.end, owner: 'user' })),
        ].sort((a, b) => a.begin - b.begin);
        let at = 0;
        for (const b of blocks) {
          expect(b.begin).toBe(at); // no gap, no overlap
          expect(b.end).toBeGreaterThan(b.begin);
          at = b.end;
        }
        expect(at).toBe(bytes.length);
        expect(page.sections).toHaveLength(spec.body.filter((b) => typeof b !== 'string').length);
      }),
      { numRuns: 200 },
    );
  });

  it('puts the markers and the content of a generated section in the generated region, and only those', () => {
    fc.assert(
      fc.property(specs, (spec) => {
        const bytes = pageBytes(spec);
        const page = managed(read(spec));
        const eol = spec.eol ?? '\n';
        for (const s of page.sections) {
          const source = spec.body.find((b): b is SectionSpec => typeof b !== 'string' && b.id === s.id);
          const block = new TextDecoder().decode(bytes.subarray(s.begin, s.end));
          expect(block.startsWith('<!-- cie:begin')).toBe(true);
          expect(block.endsWith('-->')).toBe(true);
          expect(new TextDecoder().decode(bytes.subarray(s.contentStart, s.contentEnd))).toBe((source?.content ?? '').replace(/\r?\n/g, eol));
          expect(source === undefined ? '' : block.startsWith(beginMarker(source).replace(/\r?\n/g, eol))).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('counts the front matter as user-owned, whatever the BOM and line endings', () => {
    for (const eol of ['\n', '\r\n'] as const) {
      for (const bom of [false, true]) {
        const spec: PageSpec = { id: 'pages/fm', body: ['# Title\n', { id: 'deps', content: '\nx\n' }, 'tail\n'], eol, bom };
        const page = managed(read(spec));
        expect(page.userRegions[0]?.begin).toBe(0);
        const first = page.sections[0];
        expect(first).toBeDefined();
        expect(page.userRegions[0]?.end).toBe(first?.begin);
      }
    }
  });

  it('treats a page with no markers as entirely user-owned', () => {
    const bytes = encode('---\ncie:\n  id: pages/plain\n---\n# Only user text\n');
    const r = read({ id: 'pages/plain', body: ['# Only user text\n'] });
    const page = managed(r);
    expect(page.sections).toEqual([]);
    expect(page.userRegions).toEqual([{ begin: 0, end: pageBytes({ id: 'pages/plain', body: ['# Only user text\n'] }).length }]);
    expect(bytes.length).toBeGreaterThan(0);
  });

  it('reads a front matter title with non-ASCII text without corrupting it', () => {
    const page = managed(read({ id: 'pages/unicode', title: 'Phi\u00ean l\u00e0m vi\u1ec7c \u4e2d\u6587', body: ['x\n'] }));
    expect(page.frontMatter.title).toBe('Phi\u00ean l\u00e0m vi\u1ec7c \u4e2d\u6587');
  });
});
