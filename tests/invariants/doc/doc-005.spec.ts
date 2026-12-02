// DOC-005: stable, unique page identity. A page's `cie.id` comes from its front matter and not from its path, so
// moving the file keeps the id. Two pages with the same id are both invalid until resolved. A page with no id is
// unmanaged: indexed for links, never written.
import { buildRegistry, readPage, validateUniqueId, type PageId } from '@cie/core';
import { describe, expect, it } from 'vitest';
import { encode, managed, read } from '../../helpers/pages.js';

const page = (id: string | null, body = 'text\n') => managed(read({ id, body: [body] }));

describe('DOC-005: stable, unique page identity', () => {
  it('takes the id from the front matter, normalised, and not from the file path', () => {
    expect(page('Concepts/Session-Refresh').id).toBe('concepts/session-refresh');
    const registry = buildRegistry([{ path: 'docs/wiki/a.md', page: page('concepts/x') }]);
    const moved = buildRegistry([{ path: 'docs/wiki/deeper/renamed.md', page: page('concepts/x') }]);
    expect(registry.byId('concepts/x' as PageId)?.path).toBe('docs/wiki/a.md');
    expect(moved.byId('concepts/x' as PageId)?.path).toBe('docs/wiki/deeper/renamed.md'); // same id, new path
  });

  it('invalidates both pages that share an id and reports the duplicate with both paths', () => {
    const registry = buildRegistry([
      { path: 'a.md', page: page('same') },
      { path: 'b.md', page: page('same') },
      { path: 'c.md', page: page('other') },
    ]);
    expect(registry.pages.map((p) => p.path)).toEqual(['c.md']);
    expect(registry.byId('same' as PageId)).toBeNull();
    expect(registry.duplicates).toEqual([{ id: 'same', paths: ['a.md', 'b.md'] }]);
  });

  it('detects a new page whose id is already taken by another path, and allows the same path', () => {
    const registry = buildRegistry([{ path: 'a.md', page: page('taken') }]);
    const clash = validateUniqueId(registry, page('taken'), 'b.md');
    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.error.code).toBe('DOC_005_DUPLICATE_ID');
    expect(validateUniqueId(registry, page('taken'), 'a.md').ok).toBe(true);
    expect(validateUniqueId(registry, page('fresh'), 'c.md').ok).toBe(true);
  });

  it.each([
    ['no front matter', '# Just text\n'],
    ['front matter without cie', '---\ntitle: Plain\n---\n# x\n'],
    ['a cie block without an id', '---\ncie:\n  kind: concept\n---\n# x\n'],
    ['an id that is not a string', '---\ncie:\n  id: [a, b]\n---\n# x\n'],
    ['an empty id', '---\ncie:\n  id: ""\n---\n# x\n'],
    ['front matter outside the supported YAML subset', '---\ncie: &anchor\n  id: x\n---\n# x\n'],
  ])('treats a page with %s as unmanaged', (_name, text) => {
    const r = readPage(encode(text));
    expect(r.state).toBe('unmanaged');
    expect('page' in r).toBe(false);
  });

  it('rejects ids that cannot identify a page', () => {
    for (const bad of ['"has#hash"', '"   "', '"caf\u00e9"', '"two words"']) {
      expect(readPage(encode(`---\ncie:\n  id: ${bad}\n---\n`)).state).toBe('unmanaged');
    }
  });

  it('reads the documented front matter example completely', () => {
    const text = [
      '---',
      'cie:',
      '  id: concepts/session-refresh            # required, workspace-unique, stable (DOC-005)',
      '  kind: concept',
      '  title: Session refresh',
      '  aliases: [token refresh, re-auth]',
      '  subjects:',
      '    - concept:session-refresh',
      '  relations:',
      '    - { type: implements_concept, from: "ts:src/auth/session.ts#SessionStore.refresh(method)" }',
      '    - { type: related_to, to: concept:token-storage }',
      '  abstract: false',
      '  generated:',
      '    schema: 1',
      '    lastSeq: 42',
      '---',
      '# Session refresh',
      '',
    ].join('\n');
    const r = readPage(encode(text));
    const fm = managed(r).frontMatter;
    expect(fm).toMatchObject({ id: 'concepts/session-refresh', kind: 'concept', title: 'Session refresh', aliases: ['token refresh', 're-auth'], abstract: false, generated: { schema: 1, lastSeq: 42 } });
    expect(fm.relations).toEqual([
      { type: 'implements_concept', from: 'ts:src/auth/session.ts#SessionStore.refresh(method)', to: null },
      { type: 'related_to', from: null, to: 'concept:token-storage' },
    ]);
  });
});
