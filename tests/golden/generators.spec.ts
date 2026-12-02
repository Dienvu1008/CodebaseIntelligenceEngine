// P04-08: the template generators. Their output is checked three ways: exact Markdown for a real fixture graph
// (the sections a reader would see), properties (the same facts give the same bytes whatever the input order; every
// link a generator writes resolves back to the node it names, even for awkward ids; a section is accepted by the
// guarded writer and parses back as one section), and the empty cases.
import { readFileSync } from 'node:fs';
import { NodeHasher } from '@cie/adapters';
import {
  claimRecord,
  codeLocations,
  componentFacts,
  componentLocations,
  conceptFacts,
  dependencyFacts,
  dependencyList,
  extractLinks,
  KnowledgeClaim,
  moduleFacts,
  proposalFor,
  readPage,
  symbolInventory,
  writeSection,
  type ClaimRecord,
  type CodeEdge,
  type CodeNode,
  type GeneratedSection,
  type GraphView,
  type NodeId,
} from '@cie/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evidence, FN_A, hasher, SYSTEM, unwrap, seq } from '../helpers/claims.js';
import { encode, managed, pageBytes } from '../helpers/pages.js';
import { repoPath } from '../helpers/repo.js';

const graph = JSON.parse(readFileSync(repoPath('fixtures/ts-relations.export.json'), 'utf8')) as GraphView & { nodes: CodeNode[]; edges: CodeEdge[] };
const MAIN = 'mod:ts:src/main.ts';
const SHAPES = 'mod:ts:src/shapes.ts';

/** A claim that code realizes a concept, by hand: the subject is a real node of the fixture. */
const realizes = (subject: string, concept: string, status: 'unknown' | 'inferred' | 'user_asserted'): ClaimRecord => {
  const node = { id: subject as NodeId, kind: 'symbol' as const };
  const object = { id: concept as NodeId, kind: 'concept' as const };
  if (status === 'user_asserted') {
    const e = evidence('user', { locator: { kind: 'artifact', artifact: 'page:p#frontmatter.relations[0]' } });
    return claimRecord(unwrap(KnowledgeClaim.assertByUser({ subject: node, predicate: 'implements_concept', object, origin: { kind: 'page', id: 'p' }, evidence: [e], actor: { kind: 'user', id: 'p' }, reason: 't', seq: seq(1) }, hasher)));
  }
  const ev = status === 'inferred' ? [evidence('heuristic')] : [];
  return claimRecord(unwrap(KnowledgeClaim.propose({ subject: node, predicate: 'implements_concept', object, origin: { kind: 'heuristic', id: 'h' }, status, evidence: ev, actor: SYSTEM, reason: 't', seq: seq(1) }, hasher)));
};

describe('generators on the ts-relations fixture', () => {
  it('lists the symbols of a module, in source order', () => {
    const s = symbolInventory(moduleFacts(SHAPES, graph) ?? (() => { throw new Error('no module'); })());
    expect(s.sectionId).toBe('symbols');
    expect(s.content.split('\n').slice(0, 6).join('\n')).toBe(
      [
        '',
        '## Symbols',
        '',
        '| Symbol | Kind | Visibility | Line |',
        '|---|---|---|---|',
        '| [Shape](cie:symbol/ts:src/shapes.ts%23Shape(interface)) | interface | exported | 1 |',
      ].join('\n'),
    );
    expect(s.sources[0]).toBe(SHAPES);
    expect(s.content.endsWith('\n') && s.content.startsWith('\n')).toBe(true);
  });

  it('lists what a module imports and what imports it, with the precision when it is not exact', () => {
    const s = dependencyList(dependencyFacts(MAIN, graph));
    expect(s.content).toBe(['', '## Dependencies', '', '### Imports', '', '- `node:fs`', '- [src/shapes.ts](cie:symbol/mod:ts:src/shapes.ts)', '', '### Imported by', '', 'None.', ''].join('\n'));
    const back = dependencyList(dependencyFacts(SHAPES, graph));
    expect(back.content).toContain('### Imported by\n\n- [src/main.ts](cie:symbol/mod:ts:src/main.ts)\n');
  });

  it('lists where a concept lives, with the claim status as a word', () => {
    const claims = [realizes('ts:src/shapes.ts#Base(class)', 'concept:shapes', 'user_asserted'), realizes('ts:src/main.ts#dispatch(function)', 'concept:shapes', 'inferred'), realizes('ts:src/main.ts#handlers(constant)', 'concept:other', 'unknown')];
    const s = codeLocations(conceptFacts('concept:shapes', graph, claims));
    const rows = s.content.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Symbol'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('\uD83D\uDD36 inferred'); // src/main.ts sorts before src/shapes.ts
    expect(rows[1]).toContain('\u2705 user-asserted');
    expect(rows[0]).toMatch(/src\/main\.ts:\d+/);
    expect(s.sources[0]).toBe('concept:shapes');
    expect(s.sources).toHaveLength(1 + 2 + 2); // the concept, the two claims, the two symbols
  });

  it('lists the member modules of a component', () => {
    const s = componentLocations(componentFacts('component:core', [SHAPES, MAIN, 'mod:ts:src/missing.ts'], graph));
    expect(s.content).toContain('| [src/main.ts](cie:symbol/mod:ts:src/main.ts) | `src/main.ts` |');
    expect(s.content).toContain('| [src/shapes.ts](cie:symbol/mod:ts:src/shapes.ts) | `src/shapes.ts` |');
    expect(s.content).not.toContain('missing');
  });

  it('says so when there is nothing to list', () => {
    expect(codeLocations(conceptFacts('concept:none', graph, [])).content).toContain('No code is linked to this concept yet.');
    expect(componentLocations(componentFacts('component:none', [], graph)).content).toContain('no member modules yet');
    expect(moduleFacts('mod:ts:src/nope.ts', graph)).toBeNull();
    expect(dependencyList(dependencyFacts('mod:ts:src/nope.ts', graph)).content).toContain('None.');
  });
});

describe('generator properties', () => {
  const shuffled = <T>(xs: readonly T[], seed: number): T[] => xs.map((x, i) => ({ x, k: Math.sin(seed + i * 7919) })).sort((a, b) => a.k - b.k).map((o) => o.x);

  it('gives the same section whatever the order of the nodes, edges and claims', () => {
    const claims = [realizes('ts:src/shapes.ts#Base(class)', 'concept:shapes', 'user_asserted'), realizes('ts:src/main.ts#dispatch(function)', 'concept:shapes', 'inferred')];
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000 }), (n) => {
        const g: GraphView = { nodes: shuffled(graph.nodes, n), edges: shuffled(graph.edges, n + 1) };
        const c = shuffled(claims, n + 2);
        expect(codeLocations(conceptFacts('concept:shapes', g, c))).toEqual(codeLocations(conceptFacts('concept:shapes', graph, claims)));
        expect(symbolInventory(moduleFacts(SHAPES, g) ?? { module: SHAPES, path: '', symbols: [] }).content).toBe(symbolInventory(moduleFacts(SHAPES, graph) ?? { module: SHAPES, path: '', symbols: [] }).content);
        expect(dependencyList(dependencyFacts(MAIN, g))).toEqual(dependencyList(dependencyFacts(MAIN, graph)));
      }),
      { numRuns: 60 },
    );
  });

  /** A graph whose symbol names are awkward for Markdown: pipes, brackets, spaces, backticks, hashes, percent signs. */
  const awkward = fc.array(fc.stringMatching(/^[A-Za-z0-9 |[\]`#%,<>.-]{1,12}$/), { minLength: 1, maxLength: 6 }).map((names) => {
    const nodes: CodeNode[] = [{ ...(graph.nodes.find((n) => n.id === SHAPES) as CodeNode) }];
    for (const [i, name] of [...new Set(names)].entries()) {
      const base = graph.nodes.find((n) => n.kind === 'symbol') as CodeNode;
      nodes.push({ ...base, id: `ts:src/shapes.ts#${name}${i}(function)` as NodeId, name, file: 'src/shapes.ts' as CodeNode['file'], symbol: { ...(base.symbol as NonNullable<CodeNode['symbol']>), qualifiedName: name } });
    }
    return { nodes, edges: [] } satisfies GraphView;
  });

  it('writes links that resolve back to exactly the nodes they name, and a section the guarded writer accepts', () => {
    fc.assert(
      fc.property(awkward, (g) => {
        const s: GeneratedSection = symbolInventory(moduleFacts(SHAPES, g) ?? { module: SHAPES, path: '', symbols: [] });
        const page = pageBytes({ id: 'pages/m', body: ['# M\n'] });
        const out = writeSection(page, proposalFor(s, 3), 'draft', new NodeHasher());
        expect(out.ok && out.value.kind).toBe('written');
        if (!out.ok || out.value.kind !== 'written') return;
        const read = readPage(out.value.bytes);
        const wp = managed(read);
        expect(wp.sections.map((x) => x.id)).toEqual(['symbols']);
        const ids = extractLinks(read.parsed, 'm.md').map((l) => (l.target.kind === 'node' ? l.target.id : null));
        const expected = g.nodes.filter((n) => n.kind === 'symbol').map((n) => n.id as string).sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
        // rows are in source order, which is the same for every generated symbol here: compare as sets
        expect([...ids].sort()).toEqual([...expected].sort());
      }),
      { numRuns: 100 },
    );
  });

  it('keeps every marker attribute parseable: sources with commas, spaces and ">" are encoded and decode back', () => {
    const s: GeneratedSection = { sectionId: 'symbols', content: '\nx\n', sources: ['ts:a.ts#f g,h-->(function)', 'mod:ts:a.ts'] };
    const out = writeSection(pageBytes({ id: 'pages/m', body: ['# M\n'] }), proposalFor(s, 1), 'draft', new NodeHasher());
    if (!out.ok || out.value.kind !== 'written') throw new Error('not written');
    const section = managed(readPage(out.value.bytes)).sections[0];
    expect(section?.sources.map(decodeURIComponent)).toEqual(s.sources);
    expect(encode('').length).toBe(0);
    expect(FN_A.id).toBeDefined();
  });
});
