// P04-06b: wiki pages become graph nodes and user assertions through a real index run. Page and concept nodes appear
// in the export with their claims and evidence; invalid pages and assertions are reported, not stored; editing or
// deleting a page retracts what it no longer asserts; a front matter that did not change keeps its stored claim
// version. Runs the real CLI in separate processes.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_TEST_TIMEOUT_MS, cliWorkspace, runCli, type CliWorkspace } from '../helpers/cli.js';

vi.setConfig({ testTimeout: CLI_TEST_TIMEOUT_MS, hookTimeout: CLI_TEST_TIMEOUT_MS });

let ws: CliWorkspace | null = null;
afterEach(() => ws?.dispose());

const SRC = 'export function refresh() { return 1 }\nexport function other() { return 2 }\n';
const SESSION = (extra = '', body = '# Session\n') =>
  [
    '---',
    'cie:',
    '  id: concepts/session',
    '  subjects: [concept:session]',
    '  relations:',
    '    - { type: implements_concept, from: "ts:src/a.ts#refresh(function)" }',
    '    - { type: related_to, to: concept:tokens }',
    extra,
    '---',
    body,
  ]
    .filter((l) => l !== '')
    .join('\n');

interface Exported {
  nodes: { id: string; kind: string; name: string; file: string | null; producer: unknown }[];
  claims: { id: string; predicate: string; subject: { id: string }; object: { id: string }; status: string; origin: string; evidence: string[]; history: { seq: number; actor: string }[] }[];
  evidence: { id: string; kind: string; locator: { kind: string; artifact?: string } }[];
}

const index = (w: CliWorkspace) => runCli(['dev', 'index', ...w.args()], w.env());
const exported = (w: CliWorkspace): Exported => JSON.parse(runCli(['dev', 'export', ...w.args()], w.env()).stdout) as Exported;
const make = (files: Record<string, string>): CliWorkspace => (ws = cliWorkspace({ 'src/a.ts': SRC, ...files }));

describe('wiki pages in the graph', () => {
  it('stores page and concept nodes and user assertions, with evidence, in the export', () => {
    const w = make({ 'docs/wiki/session.md': SESSION() });
    const r = index(w);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('docs: 1 pages (0 unmanaged, 0 invalid), 2 concepts, 3 user assertions (+3 -0 =0, 0 retracted); diagnostics: 0');
    const x = exported(w);
    const wikiNodes = x.nodes.filter((n) => n.kind === 'page' || n.kind === 'concept');
    expect(wikiNodes.map((n) => `${n.kind} ${n.id} ${n.file}`)).toEqual(['concept concept:session null', 'concept concept:tokens null', 'page page:concepts/session docs/wiki/session.md']);
    expect(wikiNodes.every((n) => n.producer === null)).toBe(true);
    expect(x.claims.map((c) => `${c.subject.id} ${c.predicate} ${c.object.id}`).sort()).toEqual([
      'concept:session related_to concept:tokens',
      'page:concepts/session describes concept:session',
      'ts:src/a.ts#refresh(function) implements_concept concept:session',
    ]);
    expect(x.claims.every((c) => c.status === 'user_asserted' && c.origin === 'page:concepts/session')).toBe(true);
    expect(x.claims.every((c) => c.history[0]?.actor === 'user:concepts/session')).toBe(true);
    expect(x.evidence.every((e) => e.kind === 'user' && e.locator.kind === 'artifact' && /^page:concepts\/session#frontmatter\./.test(e.locator.artifact ?? ''))).toBe(true);
    expect(x.evidence).toHaveLength(3);
  });

  it('reports pages and assertions it cannot store instead of storing them', () => {
    const w = make({
      'docs/wiki/session.md': SESSION('    - { type: implements_concept, from: "ts:src/a.ts#missing(function)", to: concept:session }'),
      'docs/wiki/dup-a.md': '---\ncie:\n  id: shared\n---\n# A\n',
      'docs/wiki/dup-b.md': '---\ncie:\n  id: shared\n---\n# B\n',
      'docs/wiki/plain.md': '# No front matter\n',
      'docs/wiki/broken.md': '---\ncie:\n  id: broken\n---\n<!-- cie:begin section=a gen=template seq=1 hash=sha256:0 -->\nnever closed\n',
    });
    const r = index(w);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/docs: 1 pages \(1 unmanaged, 3 invalid\), 2 concepts, 3 user assertions/);
    expect(r.stdout).toContain('docs/wiki/session.md#relations[2]: KG_001_ENDPOINT_MISSING: ts:src/a.ts#missing(function) does not exist at this revision');
    expect(r.stdout).toContain('DOC_005_DUPLICATE_ID');
    expect(r.stdout).toContain('DOC_007_MALFORMED_MARKERS');
    const x = exported(w);
    expect(x.nodes.filter((n) => n.kind === 'page').map((n) => n.id)).toEqual(['page:concepts/session']);
  });

  it('keeps the stored claim versions when the front matter is unchanged, even if the page body changes', () => {
    const w = make({ 'docs/wiki/session.md': SESSION() });
    index(w);
    const before = exported(w);
    w.write('docs/wiki/session.md', SESSION('', '# Session\nA new paragraph in the body.\n'));
    const r = index(w);
    expect(r.stdout).toContain('3 user assertions (+0 -0 =3, 0 retracted)');
    const after = exported(w);
    expect(after.claims).toEqual(before.claims); // the same versions, with their original history
    expect(after.evidence).toEqual(before.evidence);
  });

  it('retracts an assertion that the page no longer makes, and its concept node once nothing names it', () => {
    const w = make({ 'docs/wiki/session.md': SESSION() });
    index(w);
    w.write('docs/wiki/session.md', SESSION().replace('    - { type: related_to, to: concept:tokens }\n', ''));
    const r = index(w);
    expect(r.stdout).toMatch(/1 concepts, 2 user assertions .*, 1 retracted/); // the front matter changed: claims are re-versioned
    const x = exported(w);
    expect(x.claims.map((c) => c.predicate).sort()).toEqual(['describes', 'implements_concept']);
    expect(x.nodes.some((n) => n.id === 'concept:tokens')).toBe(false);
  });

  it('retracts everything when the page is deleted', () => {
    const w = make({ 'docs/wiki/session.md': SESSION() });
    index(w);
    w.remove('docs/wiki/session.md');
    const r = index(w);
    expect(r.stdout).toContain('3 retracted');
    const x = exported(w);
    expect(x.claims).toEqual([]);
    expect(x.nodes.filter((n) => n.kind === 'page' || n.kind === 'concept')).toEqual([]);
  });

  it('reads the wiki directory from cie.config.json (wikiDir)', () => {
    const w = make({ 'cie.config.json': '{ "wikiDir": "notes" }', 'notes/session.md': SESSION(), 'docs/wiki/ignored.md': '---\ncie:\n  id: not-read\n---\n' });
    index(w);
    expect(exported(w).nodes.filter((n) => n.kind === 'page').map((n) => n.id)).toEqual(['page:concepts/session']);
  });

  it('produces a byte-identical export on a second run from scratch', () => {
    const w = make({ 'docs/wiki/session.md': SESSION() });
    index(w);
    const a = runCli(['dev', 'export', ...w.args()], w.env()).stdout;
    const second = runCli(['dev', 'index', ...w.args(`${w.root}/other-state`)], w.env());
    expect(second.code).toBe(0);
    expect(runCli(['dev', 'export', ...w.args(`${w.root}/other-state`)], w.env()).stdout).toBe(a);
  });
});
