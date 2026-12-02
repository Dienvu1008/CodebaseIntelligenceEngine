// DOC-003: user regions are preserved byte for byte. After any generator write, every byte outside the written
// section's own block is identical to before, including the BOM and the line endings. Property-based, over random
// pages with LF and CRLF, with and without a BOM, with user text before, between and after the sections.
import { NodeHasher } from '@cie/adapters';
import { readPage, writeSection, type SectionProposal } from '@cie/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { managed, pageBytes, type PageSpec, type SectionSpec } from '../../helpers/pages.js';

const hasher = new NodeHasher();
const text = fc.stringMatching(/^[a-zA-Z0-9 .,#*_`>|\-\n\r\u00e9\u1ea1\u4e2d\u{1f600}]{0,30}$/u);
const ids = ['code-locations', 'summary', 'deps'];

const pages = fc
  .tuple(fc.subarray(ids, { minLength: 1, maxLength: 3 }), fc.constantFrom('\n' as const, '\r\n' as const), fc.boolean())
  .chain(([used, eol, bom]) => fc.tuple(fc.constant({ used, eol, bom }), fc.array(text, { minLength: used.length + 1, maxLength: used.length + 1 }), fc.array(text, { minLength: used.length, maxLength: used.length }), fc.nat({ max: used.length - 1 }), text))
  .map(([{ used, eol, bom }, users, contents, target, replacement]) => {
    const body: Array<string | SectionSpec> = [];
    used.forEach((id, i) => body.push(users[i] ?? '', { id, content: contents[i] ?? '' }));
    body.push(users[used.length] ?? '');
    const spec: PageSpec = { id: 'pages/prop', title: 'T\u00edtle', body, eol, bom };
    return { spec, targetId: used[target] as string, replacement };
  });

const proposal = (id: string, content: string): SectionProposal => ({ sectionId: id, content, gen: 'template', seq: 9, sources: ['ts:src/z.ts#z(function)'] });

describe('DOC-003: user regions are preserved byte for byte', () => {
  it('copies every byte outside the written section unchanged, whatever the page and the new content', () => {
    fc.assert(
      fc.property(pages, ({ spec, targetId, replacement }) => {
        const before = pageBytes(spec);
        const target = managed(readPage(before)).sections.find((s) => s.id === targetId);
        if (target === undefined) throw new Error('target section missing');
        const r = writeSection(before, proposal(targetId, replacement), 'published', hasher);
        if (!r.ok) return; // content with a marker-like text is refused, which is also a preserved page
        if (r.value.kind !== 'written') return; // unchanged
        const after = r.value.bytes;
        const newBlock = managed(readPage(after)).sections.find((s) => s.id === targetId);
        if (newBlock === undefined) throw new Error('the written section is not on the page');
        expect(Buffer.from(after.subarray(0, target.begin)).equals(Buffer.from(before.subarray(0, target.begin)))).toBe(true); // BOM and everything before
        expect(Buffer.from(after.subarray(newBlock.end)).equals(Buffer.from(before.subarray(target.end)))).toBe(true); // everything after
      }),
      { numRuns: 300 },
    );
  });

  it('leaves the other generated sections untouched too, markers, hashes and content', () => {
    fc.assert(
      fc.property(pages, ({ spec, targetId, replacement }) => {
        const before = pageBytes(spec);
        const parsed = managed(readPage(before));
        const r = writeSection(before, proposal(targetId, replacement), 'published', hasher);
        if (!r.ok || r.value.kind !== 'written') return;
        const after = managed(readPage(r.value.bytes));
        for (const s of parsed.sections.filter((x) => x.id !== targetId)) {
          const twin = after.sections.find((x) => x.id === s.id);
          expect(Buffer.from(r.value.bytes.subarray(twin?.begin, twin?.end)).equals(Buffer.from(before.subarray(s.begin, s.end)))).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('writes generated content with the page line ending, so a CRLF page never gains a bare LF', () => {
    const before = pageBytes({ id: 'pages/crlf', body: ['user\n', { id: 'deps', content: '\nold\n' }, 'tail\n'], eol: '\r\n', bom: true });
    const r = writeSection(before, proposal('deps', '\nline one\nline two\n'), 'published', hasher);
    if (!r.ok || r.value.kind !== 'written') throw new Error('write failed');
    const out = Buffer.from(r.value.bytes).toString('utf8');
    expect(out.charCodeAt(0)).toBe(0xfeff);
    expect(out.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('appending to a draft keeps the whole original page as a prefix', () => {
    fc.assert(
      fc.property(pages, ({ spec, replacement }) => {
        const before = pageBytes(spec);
        const r = writeSection(before, proposal('brand-new', replacement), 'draft', hasher);
        if (!r.ok || r.value.kind !== 'written') return;
        expect(Buffer.from(r.value.bytes.subarray(0, before.length)).equals(Buffer.from(before))).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('inserting at a slot copies the bytes before and after the slot unchanged', () => {
    const before = pageBytes({ id: 'pages/slot', body: ['intro\n', '<!-- cie:slot section=extra -->\n', 'outro\n'], eol: '\r\n', bom: true });
    const slotAt = Buffer.from(before).indexOf('<!-- cie:slot');
    const slotEnd = Buffer.from(before).indexOf('-->', slotAt) + 3;
    const r = writeSection(before, proposal('extra', '\nx\n'), 'published', hasher);
    if (!r.ok || r.value.kind !== 'written') throw new Error('write failed');
    expect(Buffer.from(r.value.bytes.subarray(0, slotEnd)).equals(Buffer.from(before.subarray(0, slotEnd)))).toBe(true);
    expect(Buffer.from(r.value.bytes).toString('utf8').endsWith('<!-- cie:end section=extra -->\r\noutro\r\n')).toBe(true);
  });
});
