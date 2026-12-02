// DOC-002: hash-guarded generated writes. A generator may replace a section only if the SHA-256 of the bytes now
// between its markers equals the hash its begin marker recorded at the last generator write. Otherwise the
// outcome is a conflict carrying the proposal, and the page is not modified. The user's three answers
// (accept, keep, detach) are the only way a section changes after a conflict.
import { NodeHasher } from '@cie/adapters';
import { readPage, resolveConflict, writeSection, type SectionProposal, type WriteOutcome } from '@cie/core';
import { describe, expect, it } from 'vitest';
import { encode, managed, pageBytes } from '../../helpers/pages.js';

const hasher = new NodeHasher();
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const proposal = (content: string, over: Partial<SectionProposal> = {}): SectionProposal => ({ sectionId: 'deps', content, gen: 'template', seq: 2, sources: ['ts:src/a.ts#a(function)'], ...over });

/** A page whose `deps` section carries a correct hash for "old\n". */
const page = () => pageBytes({ id: 'pages/p', body: ['# Title\n\nuser text\n\n', { id: 'deps', content: '\nold\n' }, '\ntail\n'] });
const run = (bytes: Uint8Array, p: SectionProposal, target: 'draft' | 'published' = 'published'): WriteOutcome => {
  const r = writeSection(bytes, p, target, hasher);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
};
const written = (o: WriteOutcome): Uint8Array => {
  if (o.kind !== 'written') throw new Error(`expected written, got ${o.kind}`);
  return o.bytes;
};

describe('DOC-002: hash-guarded generated writes', () => {
  it('replaces a section whose content still matches the recorded hash, and records the new hash, seq and sources', () => {
    const out = written(run(page(), proposal('\nnew\n', { seq: 7, sources: ['ts:src/b.ts#b(function)', 'claim:abc'] })));
    const text = dec(out);
    expect(text).toContain('\nnew\n<!-- cie:end section=deps -->');
    expect(text).toMatch(/seq=7 hash=sha256:[0-9a-f]{64} sources=ts:src\/b\.ts#b\(function\),claim:abc -->/);
    const section = managed(readPage(out)).sections[0];
    expect(section?.genSeq).toBe(7);
    // The new hash is the hash of the new content, so the next write is allowed too.
    expect(section?.writtenHash).toBe(hasher.sha256(encode('\nnew\n')));
    expect(run(out, proposal('\nnewer\n', { seq: 8 })).kind).toBe('written');
  });

  it('records a conflict, with the proposal, when the user edited the generated content, and produces no bytes', () => {
    const edited = encode(dec(page()).replace('old', 'old, edited by a human'));
    const outcome = run(edited, proposal('\nnew\n'));
    expect(outcome.kind).toBe('conflict');
    if (outcome.kind !== 'conflict') return;
    expect(outcome.conflict).toMatchObject({ sectionId: 'deps', proposedContent: '\nnew\n' });
    expect(outcome.conflict.expectedHash).toBe(hasher.sha256(encode('\nold\n')));
    expect(outcome.conflict.currentHash).toBe(hasher.sha256(encode('\nold, edited by a human\n')));
    expect(outcome.conflict.proposedHash).toBe(hasher.sha256(encode('\nnew\n')));
    expect('bytes' in outcome).toBe(false);
  });

  it('treats a begin marker with no hash as a conflict, never as permission to write', () => {
    const noHash = encode(dec(page()).replace(/ hash=sha256:[0-9a-f]+/, ''));
    expect(run(noHash, proposal('\nnew\n')).kind).toBe('conflict');
  });

  it('detects a whitespace-only edit, because the hash covers the exact bytes', () => {
    const spaced = encode(dec(page()).replace('old\n', 'old \n'));
    expect(run(spaced, proposal('\nnew\n')).kind).toBe('conflict');
  });

  it('is idempotent: writing the content that is already there changes nothing', () => {
    const once = written(run(page(), proposal('\nnew\n')));
    expect(run(once, proposal('\nnew\n')).kind).toBe('unchanged');
  });

  it('never writes an unmanaged or malformed page', () => {
    const unmanaged = writeSection(encode('# no id\n<!-- cie:begin section=deps gen=template seq=1 hash=x -->\nold\n<!-- cie:end section=deps -->\n'), proposal('x'), 'published', hasher);
    expect(!unmanaged.ok && unmanaged.error.code).toBe('DOC_WRITE_UNMANAGED');
    const broken = writeSection(encode('---\ncie:\n  id: p\n---\n<!-- cie:begin section=deps gen=template seq=1 hash=x -->\nold\n'), proposal('x'), 'published', hasher);
    expect(!broken.ok && broken.error.code).toBe('DOC_007_MALFORMED_MARKERS');
  });

  it.each([
    ['a content that contains a begin marker', proposal('<!-- cie:begin section=z -->')],
    ['a content that contains an end marker', proposal('x <!-- cie:end section=deps -->')],
    ['a section id with a space', proposal('x', { sectionId: 'a b' })],
    ['a source id with a comma', proposal('x', { sources: ['a,b'] })],
    ['a negative seq', proposal('x', { seq: -1 })],
  ])('refuses %s, which could not be parsed back', (_name, p) => {
    const r = writeSection(page(), p, 'published', hasher);
    expect(!r.ok && r.error.code).toBe('DOC_WRITE_INVALID_PROPOSAL');
  });

  describe('adding a section that is not on the page yet', () => {
    const plain = pageBytes({ id: 'pages/p', body: ['# Title\nuser text\n'] });
    it('appends to a draft', () => {
      const out = dec(written(run(plain, proposal('\nbody\n', { sectionId: 'new' }), 'draft')));
      expect(out.startsWith(dec(plain))).toBe(true);
      expect(managed(readPage(encode(out))).sections.map((s) => s.id)).toEqual(['new']);
    });
    it('skips a published page that has no slot for it', () => {
      expect(run(plain, proposal('\nbody\n', { sectionId: 'new' }), 'published')).toEqual({ kind: 'skipped', reason: 'no-slot' });
    });
    it('inserts after the slot the user placed on a published page', () => {
      const withSlot = pageBytes({ id: 'pages/p', body: ['# Title\n<!-- cie:slot section=new -->\nafter slot\n'] });
      const out = dec(written(run(withSlot, proposal('\nbody\n', { sectionId: 'new' }), 'published')));
      expect(out).toMatch(/<!-- cie:slot section=new -->\n<!-- cie:begin section=new /);
      expect(out.endsWith('<!-- cie:end section=new -->\nafter slot\n')).toBe(true);
    });
  });

  describe('resolving a conflict (the only ways to change an edited section)', () => {
    const edited = () => encode(dec(page()).replace('old', 'old, edited'));
    it('accept: the proposal replaces the section and the hash is re-adopted', () => {
      const r = resolveConflict(edited(), proposal('\nnew\n'), 'accept', hasher);
      if (!r.ok) throw new Error(r.error.code);
      expect(dec(r.value)).toContain('\nnew\n<!-- cie:end');
      expect(run(r.value, proposal('\nnewer\n')).kind).toBe('written');
    });
    it('keep: only the begin marker hash changes, and the section stays generator-owned', () => {
      const before = edited();
      const r = resolveConflict(before, proposal('\nnew\n'), 'keep', hasher);
      if (!r.ok) throw new Error(r.error.code);
      expect(dec(r.value).replace(/hash=sha256:[0-9a-f]+/, 'H')).toBe(dec(before).replace(/hash=sha256:[0-9a-f]+/, 'H'));
      expect(managed(readPage(r.value)).sections).toHaveLength(1);
      expect(run(r.value, proposal('\nnew\n')).kind).toBe('written'); // the guard now passes
    });
    it('detach: both markers go, the content stays, and nothing generated is left on the page', () => {
      const r = resolveConflict(edited(), proposal('\nnew\n'), 'detach', hasher);
      if (!r.ok) throw new Error(r.error.code);
      const text = dec(r.value);
      expect(text).toContain('\nold, edited\n');
      expect(text).not.toContain('cie:begin');
      expect(text).not.toContain('cie:end');
      expect(managed(readPage(r.value)).sections).toEqual([]);
    });
  });
});
