// DOC-004: links are resolved and broken links are reported. For a revision, every link of a page (`cie:` URI,
// `[[...]]` wiki link, relative `.md` link) is classified resolved, redirected, stale or broken, and the broken and
// stale ones are reported with their position. The knowledge base sits behind the LinkTargets port, so the four
// states are driven with a fake; lineage (redirected) arrives in Phase 05.
import { extractLinks, linkProblems, readPage, resolveLinks, type LinkTargets, type TargetFact } from '@cie/core';
import { describe, expect, it } from 'vitest';
import { encode, managed } from '../../helpers/pages.js';

const FM = '---\ncie:\n  id: pages/p\n  generated:\n    schema: 1\n    lastSeq: 10\n---\n';
const SYMBOL = 'ts:src/auth/session.ts#SessionStore.refresh(method)';

/** A fake knowledge base: node, page and file facts by key. Absent when not listed. */
function targets(facts: Record<string, TargetFact>, seen: Array<{ key: string; since: number | null }> = []): LinkTargets {
  return {
    fact: (t, since) => {
      const key = t.kind === 'file' || t.kind === 'pagePath' ? `${t.kind}:${t.path}` : `${t.kind}:${t.id}`;
      seen.push({ key, since });
      return facts[key] ?? { state: 'absent' };
    },
  };
}
const present = (changedSince = false): TargetFact => ({ state: 'present', changedSince });
const page = (body: string, path = 'docs/wiki/a.md') => {
  const read = readPage(encode(FM + body));
  const wp = managed(read);
  return { parsed: read.parsed, wp, path };
};
const links = (body: string, path?: string) => {
  const p = page(body, path);
  return extractLinks(p.parsed, p.path);
};

describe('DOC-004: link extraction', () => {
  it('finds every documented link form, with the right target', () => {
    const found = links(
      [
        `[refresh](cie:symbol/${encodeURIComponent(SYMBOL).replace(/%2F/g, '/').replace(/%3A/g, ':').replace(/%28/g, '(').replace(/%29/g, ')')})`,
        '[Session refresh](cie:concept/session-refresh)',
        '[guide](cie:page/Guides/Onboarding)',
        '[session.ts](cie:file/src/auth/session.ts#L18)',
        '[sibling](../other/b.md#intro) and [same dir](c.md)',
        '[[concept:token-storage]] [[ts:src/a.ts#f(function)|label]] [[guides/onboarding]] [[page:Guides/Intro]]',
      ].join('\n'),
      'docs/wiki/sub/a.md',
    );
    expect(found.map((l) => l.target)).toEqual([
      { kind: 'node', id: SYMBOL },
      { kind: 'node', id: 'concept:session-refresh' },
      { kind: 'page', id: 'guides/onboarding' },
      { kind: 'file', path: 'src/auth/session.ts' },
      { kind: 'pagePath', path: 'docs/wiki/other/b.md' },
      { kind: 'pagePath', path: 'docs/wiki/sub/c.md' },
      { kind: 'node', id: 'concept:token-storage' },
      { kind: 'node', id: 'ts:src/a.ts#f(function)' },
      { kind: 'page', id: 'guides/onboarding' },
      { kind: 'page', id: 'guides/intro' },
    ]);
    expect(found[7]?.label).toBe('label');
  });

  it('reads a symbol id with parentheses and an encoded # exactly', () => {
    const [l] = links('[x](cie:symbol/ts:src/auth/session.ts%23SessionStore.refresh(method))');
    expect(l?.target).toEqual({ kind: 'node', id: SYMBOL });
  });

  it('ignores external links, anchors, non-Markdown relative links, code, comments and the front matter', () => {
    const found = links(
      [
        '[web](https://example.com/a.md) [mail](mailto:a@b.c) [anchor](#top) [img](pic.png)',
        '`[inline](cie:symbol/ts:x#y(function))` and [[not-a-link]] in prose is still a link',
        '```',
        '[fenced](cie:symbol/ts:x#z(function))',
        '```',
        '~~~md',
        '[tilde](cie:symbol/ts:x#w(function))',
        '~~~',
        '<!-- [hidden](cie:symbol/ts:x#v(function)) -->',
      ].join('\n'),
    );
    expect(found.map((l) => l.raw)).toEqual(['[[not-a-link]]']);
  });

  it('reports byte offsets of the links, counting multi-byte text before them', () => {
    const body = 'Ph\u00ean b\u1ea3n \u4e2d\u6587 [x](cie:concept/a)\n';
    const bytes = encode(FM + body);
    const [l] = links(body);
    expect(l?.offset).toBe(Buffer.from(FM + body.slice(0, body.indexOf('[x]'))).length);
    expect(Buffer.from(bytes.subarray(l?.offset, (l?.offset ?? 0) + 3)).toString()).toBe('[x]');
  });

  it('says which generated section a link sits in', () => {
    const body = ['[user](cie:concept/a)', '<!-- cie:begin section=deps gen=template seq=4 hash=sha256:00 -->', '[gen](cie:concept/b)', '<!-- cie:end section=deps -->', '[user2](cie:concept/c)', ''].join('\n');
    expect(links(body).map((l) => l.section)).toEqual([null, 'deps', null]);
  });

  it('turns links it cannot use into invalid targets instead of dropping them', () => {
    const found = links('[a](cie:bogus/x) [b](cie:symbol/) [c](cie:symbol/%E0%A4%A) [d](../../../../out.md) [[ ]]');
    expect(found.map((l) => l.target.kind)).toEqual(['invalid', 'invalid', 'invalid', 'invalid', 'invalid']);
  });

  it('works on a CRLF page with a BOM', () => {
    const text = '\uFEFF' + (FM + '[x](cie:concept/a)\n[[concept:b]]\n').replace(/\n/g, '\r\n');
    const read = readPage(encode(text));
    expect(extractLinks(read.parsed, 'a.md').map((l) => l.target)).toEqual([{ kind: 'node', id: 'concept:a' }, { kind: 'node', id: 'concept:b' }]);
  });
});

describe('DOC-004: link resolution', () => {
  const body = ['[ok](cie:concept/ok)', '[changed](cie:concept/changed)', '[moved](cie:concept/moved)', '[gone](cie:concept/gone)', '[bad](cie:bogus/x)', ''].join('\n');
  const facts = { 'node:concept:ok': present(), 'node:concept:changed': present(true), 'node:concept:moved': { state: 'moved', to: 'concept:new-home' } as TargetFact };

  it('classifies a link into each of the four states and reports the broken and stale ones', () => {
    const p = page(body);
    const out = resolveLinks(p.parsed, p.wp, p.path, targets(facts));
    expect(out.map((l) => [l.label, l.state])).toEqual([['ok', 'resolved'], ['changed', 'stale'], ['moved', 'redirected'], ['gone', 'broken'], ['bad', 'broken']]);
    expect(out[2]?.detail).toBe('concept:new-home');
    expect(linkProblems(out).map((l) => l.label)).toEqual(['changed', 'gone', 'bad']);
    expect(linkProblems(out).every((l) => l.offset > 0)).toBe(true);
  });

  it('compares a link in a generated section with that section\'s seq, and one in user text with the page seq', () => {
    const seen: Array<{ key: string; since: number | null }> = [];
    const p = page(['[u](cie:concept/u)', '<!-- cie:begin section=s gen=template seq=4 hash=sha256:00 -->', '[g](cie:concept/g)', '<!-- cie:end section=s -->', ''].join('\n'));
    resolveLinks(p.parsed, p.wp, p.path, targets({}, seen));
    expect(seen).toEqual([{ key: 'node:concept:u', since: 10 }, { key: 'node:concept:g', since: 4 }]);
  });

  it('never calls a present target stale when there is no baseline revision', () => {
    const read = readPage(encode('---\ncie:\n  id: pages/p\n---\n[x](cie:concept/changed)\n'));
    const out = resolveLinks(read.parsed, managed(read), 'a.md', targets({ 'node:concept:changed': present(true) }));
    expect(out[0]?.state).toBe('resolved');
  });

  it('resolves links of an unmanaged page too (they are indexed), without a baseline', () => {
    const read = readPage(encode('# no id\n[x](cie:concept/changed) [y](cie:concept/gone)\n'));
    const out = resolveLinks(read.parsed, null, 'a.md', targets({ 'node:concept:changed': present(true) }));
    expect(out.map((l) => l.state)).toEqual(['resolved', 'broken']);
  });

  it('asks about each target kind with its own key', () => {
    const seen: Array<{ key: string; since: number | null }> = [];
    const p = page('[f](cie:file/src/a.ts#L3) [p](cie:page/g/one) [m](other.md) [s](cie:symbol/ts:src/a.ts%23f(function))\n');
    resolveLinks(p.parsed, p.wp, 'docs/wiki/a.md', targets({}, seen));
    expect(seen.map((s) => s.key)).toEqual(['file:src/a.ts', 'page:g/one', 'pagePath:docs/wiki/other.md', 'node:ts:src/a.ts#f(function)']);
  });

  it('is deterministic: the same page and facts give the same classification, in document order', () => {
    const p = page(body);
    const a = resolveLinks(p.parsed, p.wp, p.path, targets(facts));
    const b = resolveLinks(p.parsed, p.wp, p.path, targets(facts));
    expect(a).toEqual(b);
    expect(a.map((l) => l.offset)).toEqual([...a.map((l) => l.offset)].sort((x, y) => x - y));
  });
});
