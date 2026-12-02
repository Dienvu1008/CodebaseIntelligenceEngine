// P04-07: the PageStore on a real file system. DOC-002 and DOC-003 hold on disk (a blocked write leaves the page
// untouched and leaves a conflict file; user bytes survive a write, BOM and CRLF included), writes are atomic and
// serialized per page, a change made by a human between the read and the swap is refused, and nothing is written
// outside the wiki directory and the state directory.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FilePageStore, NodeHasher } from '@cie/adapters';
import { createPage, readPage, writePageSection, type PageFiles, type PageTarget, type SectionProposal } from '@cie/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkDir } from '../helpers/links.js';
import { encode, pageBytes } from '../helpers/pages.js';

const hasher = new NodeHasher();
const dec = (b: Uint8Array | Buffer) => Buffer.from(b).toString('utf8');
let root: string;
let ws: string;
let state: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cie-pagestore-'));
  ws = path.join(root, 'ws');
  state = path.join(ws, '.cie');
  mkdirSync(path.join(ws, 'docs', 'wiki'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const store = (extra: { lockTimeoutMs?: number; staleLockMs?: number; wikiDir?: string | null } = {}) =>
  FilePageStore.create({ workspaceRoot: ws, stateDir: state, hasher, ...(extra.wikiDir === null ? {} : { wikiDir: extra.wikiDir ?? 'docs/wiki' }), ...(extra.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: extra.lockTimeoutMs }), ...(extra.staleLockMs === undefined ? {} : { staleLockMs: extra.staleLockMs }) });

const wiki = (p: string): PageTarget => ({ area: 'wiki', path: p });
const draft = (p: string): PageTarget => ({ area: 'draft', path: p });
const onDisk = (p: string) => path.join(ws, 'docs', 'wiki', ...p.split('/'));
const proposal = (content: string, id = 'deps', seq = 2): SectionProposal => ({ sectionId: id, content, gen: 'template', seq, sources: ['ts:src/a.ts#a(function)'] });
const PAGE = { id: 'concepts/p', body: ['# Title\n\nuser text\n\n', { id: 'deps', content: '\nold\n' }, '\ntail\n'] } as const;
const ok = <T>(r: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
};
const tempFiles = (dir: string) => readdirSync(dir).filter((n) => n.includes('.cie-tmp-'));

describe('PageStore: writing a section', () => {
  it('replaces the section on disk, atomically, leaving no temp file', async () => {
    const s = await store();
    ok(await createPage(s, wiki('p.md'), pageBytes(PAGE)));
    const r = ok(await writePageSection(s, wiki('p.md'), proposal('\nnew\n'), hasher));
    expect(r.kind).toBe('written');
    expect(dec(readFileSync(onDisk('p.md')))).toContain('\nnew\n<!-- cie:end section=deps -->');
    expect(tempFiles(path.join(ws, 'docs', 'wiki'))).toEqual([]);
    expect(existsSync(path.join(state, 'locks')) ? readdirSync(path.join(state, 'locks')) : []).toEqual([]); // the lock is released
  });

  it('DOC-003 on disk: every byte outside the section survives, with CRLF and a BOM', async () => {
    const s = await store();
    const before = pageBytes({ ...PAGE, eol: '\r\n', bom: true });
    ok(await createPage(s, wiki('crlf.md'), before));
    ok(await writePageSection(s, wiki('crlf.md'), proposal('\nline one\nline two\n'), hasher));
    const after = readFileSync(onDisk('crlf.md'));
    const b = Buffer.from(before);
    const begin = b.indexOf('<!-- cie:begin');
    const endMarker = '<!-- cie:end section=deps -->';
    const end = b.indexOf(endMarker) + endMarker.length;
    expect(after.subarray(0, begin).equals(b.subarray(0, begin))).toBe(true);
    expect(after.subarray(after.length - (b.length - end)).equals(b.subarray(end))).toBe(true);
    expect(after[0]).toBe(0xef); // BOM kept
    expect(dec(after).replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('DOC-002 on disk: a human edit blocks the write, leaves the page untouched and leaves a conflict file', async () => {
    const s = await store();
    ok(await createPage(s, wiki('p.md'), pageBytes(PAGE)));
    const edited = dec(readFileSync(onDisk('p.md'))).replace('old', 'old, edited by a human');
    writeFileSync(onDisk('p.md'), edited);
    const r = ok(await writePageSection(s, wiki('p.md'), proposal('\nnew\n'), hasher));
    expect(r.kind).toBe('conflict');
    expect(dec(readFileSync(onDisk('p.md')))).toBe(edited);
    const conflictFile = path.join(state, 'conflicts', 'concepts', 'p', 'deps.md');
    expect(r.kind === 'conflict' && r.conflictPath).toBe('conflicts/concepts/p/deps.md');
    const text = dec(readFileSync(conflictFile));
    expect(text).toMatch(/^<!-- cie:conflict page=concepts\/p section=deps expected=sha256:[0-9a-f]{64} current=sha256:[0-9a-f]{64} proposed=sha256:[0-9a-f]{64} -->\n\nnew\n$/);
  });

  it('writes a draft under the state directory and creates it with createPage only', async () => {
    const s = await store();
    ok(await createPage(s, draft('concepts/p.md'), pageBytes({ id: 'concepts/p', body: ['# Draft\n'] })));
    expect(ok(await writePageSection(s, draft('concepts/p.md'), proposal('\nfresh\n', 'inventory'), hasher)).kind).toBe('written');
    const text = dec(readFileSync(path.join(state, 'wiki', 'concepts', 'p.md')));
    expect(readPage(encode(text)).state).toBe('managed');
    expect(text).toContain('<!-- cie:begin section=inventory');
    const again = await createPage(s, draft('concepts/p.md'), encode('overwrite'));
    expect(!again.ok && again.error.code).toBe('DOC_WRITE_RACE'); // never overwrites
  });

  it('refuses a missing page, an unmanaged page and a published page without a slot', async () => {
    const s = await store();
    const missing = await writePageSection(s, wiki('nope.md'), proposal('x'), hasher);
    expect(!missing.ok && missing.error.code).toBe('DOC_PAGE_MISSING');
    writeFileSync(onDisk('plain.md'), '# No id\n');
    const unmanaged = await writePageSection(s, wiki('plain.md'), proposal('x'), hasher);
    expect(!unmanaged.ok && unmanaged.error.code).toBe('DOC_WRITE_UNMANAGED');
    expect(dec(readFileSync(onDisk('plain.md')))).toBe('# No id\n');
    ok(await createPage(s, wiki('p.md'), pageBytes({ id: 'concepts/p', body: ['# T\n'] })));
    expect(ok(await writePageSection(s, wiki('p.md'), proposal('x', 'unplanned'), hasher))).toEqual({ kind: 'skipped', reason: 'no-slot' });
  });
});

describe('PageStore: races and locks', () => {
  it('refuses to overwrite a change a human made between the read and the swap', async () => {
    const real = await store();
    ok(await createPage(real, wiki('p.md'), pageBytes(PAGE)));
    // The page is edited by something that does not take our lock, right after we read it.
    const racing: PageFiles = {
      ...real,
      read: async (t) => {
        const r = await real.read(t);
        writeFileSync(onDisk('p.md'), `${dec(readFileSync(onDisk('p.md')))}\nA late human edit.\n`);
        return r;
      },
      replace: (t, e, b) => real.replace(t, e, b),
      writeConflict: (p, sId, text) => real.writeConflict(p, sId, text),
      withLock: (t, fn) => real.withLock(t, fn),
      list: (a) => real.list(a),
      readConflict: (p, s) => real.readConflict(p, s),
      clearConflict: (p, s) => real.clearConflict(p, s),
      listConflicts: () => real.listConflicts(),
    };
    const r = await writePageSection(racing, wiki('p.md'), proposal('\nnew\n'), hasher);
    expect(!r.ok && r.error.code).toBe('DOC_WRITE_RACE');
    expect(dec(readFileSync(onDisk('p.md')))).toContain('A late human edit.');
    expect(dec(readFileSync(onDisk('p.md')))).not.toContain('\nnew\n');
    expect(tempFiles(path.join(ws, 'docs', 'wiki'))).toEqual([]);
  });

  it('serializes concurrent writers to the same page: no update is lost', async () => {
    const s = await store();
    ok(await createPage(s, draft('busy.md'), pageBytes({ id: 'busy', body: ['# Busy\n'] })));
    const ids = Array.from({ length: 12 }, (_, i) => `section-${i}`);
    const results = await Promise.all(ids.map((id) => writePageSection(s, draft('busy.md'), proposal(`\nbody of ${id}\n`, id), hasher)));
    expect(results.every((r) => r.ok && r.value.kind === 'written')).toBe(true);
    const page = readPage(readFileSync(path.join(state, 'wiki', 'busy.md')));
    expect(page.state).toBe('managed');
    expect(page.state === 'managed' && page.page.sections.map((x) => x.id).sort()).toEqual([...ids].sort());
  });

  it('times out when another writer holds the lock, and releases it afterwards', async () => {
    const s = await store({ lockTimeoutMs: 150 });
    ok(await createPage(s, wiki('p.md'), pageBytes(PAGE)));
    let release!: () => void;
    const held = s.withLock(wiki('p.md'), () => new Promise<{ ok: true; value: number }>((resolve) => (release = () => resolve({ ok: true, value: 1 }))));
    await new Promise((r) => setTimeout(r, 50));
    const blocked = await writePageSection(s, wiki('p.md'), proposal('\nnew\n'), hasher);
    expect(!blocked.ok && blocked.error.code).toBe('DOC_LOCK_TIMEOUT');
    release();
    await held;
    expect(ok(await writePageSection(s, wiki('p.md'), proposal('\nnew\n'), hasher)).kind).toBe('written');
  });

  it('takes over a lock whose holder died', async () => {
    const s = await store({ staleLockMs: 100, lockTimeoutMs: 2_000 });
    ok(await createPage(s, wiki('p.md'), pageBytes(PAGE)));
    expect(readdirSync(path.join(state, 'locks'))).toEqual([]);
    let lockDir = '';
    await s.withLock(wiki('p.md'), async () => {
      lockDir = path.join(state, 'locks', readdirSync(path.join(state, 'locks'))[0] ?? '');
      return { ok: true as const, value: 0 };
    });
    mkdirSync(lockDir); // a leftover from a crashed writer
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);
    expect(ok(await writePageSection(s, wiki('p.md'), proposal('\nnew\n'), hasher)).kind).toBe('written');
  });
});

describe('PageStore: confinement (SEC-002)', () => {
  it.each([
    ['a parent directory', '../escape.md'],
    ['a nested parent directory', 'a/../../escape.md'],
    ['an absolute path', '/etc/escape.md'],
    ['a drive path', 'C:/escape.md'],
    ['a name Windows reserves', 'aux.md'],
  ])('refuses %s', async (_name, rel) => {
    const s = await store();
    const r = await createPage(s, wiki(rel), encode('x'));
    expect(!r.ok && r.error.code).toBe('WRITE_NOT_PERMITTED');
    expect(existsSync(path.join(ws, 'escape.md'))).toBe(false);
  });

  it('refuses to write wiki pages when no wiki directory is configured', async () => {
    const s = await store({ wikiDir: null });
    const r = await createPage(s, wiki('p.md'), encode('x'));
    expect(!r.ok && r.error.code).toBe('WRITE_NOT_PERMITTED');
    expect(ok(await createPage(s, draft('p.md'), encode('x')))).toBeUndefined(); // drafts live under the state directory
  });

  it('refuses a link inside the wiki directory that leads outside of it', async () => {
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    linkDir(outside, path.join(ws, 'docs', 'wiki', 'link'));
    const s = await store();
    const r = await createPage(s, wiki('link/p.md'), encode('x'));
    expect(!r.ok && r.error.code).toBe('WRITE_NOT_PERMITTED');
    expect(existsSync(path.join(outside, 'p.md'))).toBe(false);
  });

  it('refuses a conflict file for a page id that would leave the conflicts directory', async () => {
    const s = await store();
    const r = await s.writeConflict('../../x', 'deps', 'text');
    expect(!r.ok && r.error.code).toBe('WRITE_NOT_PERMITTED');
  });
});
