// P04-09: the wiki and docs commands of the dev CLI, end to end in real processes: `wiki validate` reports every
// seeded problem with its position, `wiki adopt` manages a page without touching the rest of it, `docs generate`
// writes drafts that a second run leaves alone, a hand edit becomes a conflict that `wiki resolve` answers, and
// `docs publish` is opt-in and splices into pages without overwriting them.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_TEST_TIMEOUT_MS, cliWorkspace, runCli, type CliWorkspace } from '../helpers/cli.js';

vi.setConfig({ testTimeout: CLI_TEST_TIMEOUT_MS, hookTimeout: CLI_TEST_TIMEOUT_MS });

let ws: CliWorkspace | null = null;
afterEach(() => ws?.dispose());

const A = 'export function refresh() { return 1 }\nexport function other() { return 2 }\n';
const B = "import { refresh } from './a';\nexport function run() { return refresh() }\n";
const SESSION = [
  '---',
  'cie:',
  '  id: concepts/session',
  '  kind: concept',
  '  subjects: [concept:session]',
  '  relations:',
  '    - { type: implements_concept, from: "ts:src/a.ts#refresh(function)" }',
  '---',
  '# Session',
  '',
  'Written by a person.',
  '<!-- cie:slot section=code-locations -->',
  '',
  'More text by a person.',
  '',
].join('\n');

const make = (files: Record<string, string> = {}): CliWorkspace => (ws = cliWorkspace({ 'src/a.ts': A, 'src/b.ts': B, 'docs/wiki/concepts/session.md': SESSION, ...files }));
const run = (w: CliWorkspace, ...args: string[]) => runCli(['dev', ...args, ...w.args()], w.env());
const index = (w: CliWorkspace) => {
  const r = run(w, 'index');
  if (r.code !== 0) throw new Error(r.stderr);
};
const read = (w: CliWorkspace, rel: string) => readFileSync(path.join(w.workspace, ...rel.split('/')), 'utf8');
const draft = (w: CliWorkspace, rel: string) => path.join(w.workspace, '.cie', 'wiki', ...rel.split('/'));

interface Report {
  problems: { severity: string; code: string; page: string | null; line: number | null; column: number | null; message: string }[];
  pages: { managed: number; unmanaged: number; malformed: number };
}
const validate = (w: CliWorkspace, ...extra: string[]) => {
  const r = run(w, 'wiki', 'validate', ...extra, '--json');
  return { code: r.code, report: JSON.parse(r.stdout) as Report, stderr: r.stderr };
};
const codes = (r: Report) => r.problems.map((p) => p.code).sort();

describe('wiki validate', () => {
  it('reports a clean wiki as clean, and exits 0 even with --strict', () => {
    const w = make();
    index(w);
    const { code, report } = validate(w, '--strict');
    expect(code).toBe(0);
    expect(report.problems.filter((p) => p.severity === 'error')).toEqual([]);
    expect(report.pages).toEqual({ managed: 1, unmanaged: 0, malformed: 0 });
  });

  it('reports every seeded broken, malformed and duplicate case with its position', () => {
    const w = make({
      'docs/wiki/broken-links.md': ['---', 'cie:', '  id: guides/links', '---', '# Links', '', 'A [missing symbol](cie:symbol/ts:src/a.ts%23gone(function)) and a [ghost page](cie:page/guides/nope).', 'A [fine one](cie:symbol/ts:src/a.ts%23refresh(function)).', ''].join('\n'),
      'docs/wiki/malformed.md': '---\ncie:\n  id: guides/malformed\n---\n<!-- cie:begin section=a gen=template seq=1 hash=sha256:0 -->\nnever closed\n',
      'docs/wiki/dup-1.md': '---\ncie:\n  id: guides/same\n---\n# One\n',
      'docs/wiki/dup-2.md': '---\ncie:\n  id: guides/same\n---\n# Two\n',
      'docs/wiki/plain.md': '# Plain\n',
      'docs/wiki/bad-relation.md': '---\ncie:\n  id: guides/bad\n  relations:\n    - { type: invented, to: concept:x }\n---\n# Bad\n',
    });
    index(w);
    const { code, report } = validate(w);
    expect(code).toBe(0); // not strict: it reports and exits 0
    expect(codes(report)).toEqual(['DOC_004_BROKEN_LINK', 'DOC_004_BROKEN_LINK', 'DOC_005_DUPLICATE_ID', 'DOC_005_DUPLICATE_ID', 'DOC_005_UNMANAGED', 'DOC_007_MALFORMED_MARKERS', 'PV_005_ASSERTION_INVALID']);
    const broken = report.problems.filter((p) => p.code === 'DOC_004_BROKEN_LINK');
    expect(broken.map((p) => `${p.page}:${p.line}:${p.column}`)).toEqual(['docs/wiki/broken-links.md:7:3', 'docs/wiki/broken-links.md:7:67']);
    expect(report.pages).toEqual({ managed: 5, unmanaged: 1, malformed: 1 });
    expect(validate(w, '--strict').code).toBe(1);
  });

  it('reports a link whose target changed since the section was written as stale', () => {
    const page = ['---', 'cie:', '  id: guides/stale', '---', '# Stale', '<!-- cie:begin section=s gen=template seq=1 hash=sha256:0 -->', 'See [refresh](cie:symbol/ts:src/a.ts%23refresh(function)).', '<!-- cie:end section=s -->', ''].join('\n');
    const w = make({ 'docs/wiki/stale.md': page });
    index(w); // revision 1
    expect(codes(validate(w).report)).not.toContain('DOC_004_STALE_LINK');
    w.write('src/a.ts', 'export function refresh() {\n  return 42;\n}\nexport function other() { return 2 }\n');
    index(w); // revision 2: refresh has a new body
    const { report } = validate(w, '--strict');
    expect(report.problems.find((p) => p.code === 'DOC_004_STALE_LINK')?.line).toBe(7);
    expect(validate(w, '--strict').code).toBe(1);
  });

  it('warns about a concept page that links to no code, unless it is abstract', () => {
    const w = make({ 'docs/wiki/idea.md': '---\ncie:\n  id: concepts/idea\n  kind: concept\n---\n# Idea\n', 'docs/wiki/abstract.md': '---\ncie:\n  id: concepts/abstract\n  kind: concept\n  abstract: true\n---\n# Abstract\n' });
    index(w);
    const warnings = validate(w).report.problems.filter((p) => p.code === 'DOC_008_NO_CODE_LINK');
    expect(warnings.map((p) => p.page)).toEqual(['docs/wiki/idea.md']);
    expect(validate(w, '--strict').code).toBe(0); // a recommendation never blocks
  });

  it('needs an index and says so', () => {
    const w = make();
    const r = run(w, 'wiki', 'validate');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('INDEX_NOT_READY');
  });
});

describe('wiki adopt', () => {
  it('gives a page without an id its id and leaves every other byte alone, BOM and CRLF included', () => {
    const w = make({ 'docs/wiki/guides/onboarding.md': '\uFEFF# Onboarding\r\nText.\r\n' });
    const r = run(w, 'wiki', 'adopt', 'docs/wiki/guides/onboarding.md');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('adopted docs/wiki/guides/onboarding.md as guides/onboarding');
    expect(read(w, 'docs/wiki/guides/onboarding.md')).toBe('\uFEFF---\r\ncie:\r\n  id: guides/onboarding\r\n---\r\n# Onboarding\r\nText.\r\n');
    const again = run(w, 'wiki', 'adopt', 'docs/wiki/guides/onboarding.md');
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('DOC_ADOPT_ALREADY_MANAGED');
  });

  it('adds cie to existing front matter, and an id under an existing cie block', () => {
    const w = make({ 'docs/wiki/a.md': '---\ntitle: Plain\n---\nbody\n', 'docs/wiki/b.md': '---\ncie:\n  kind: guide\n---\nbody\n' });
    expect(run(w, 'wiki', 'adopt', 'docs/wiki/a.md', '--id', 'notes/a').code).toBe(0);
    expect(read(w, 'docs/wiki/a.md')).toBe('---\ntitle: Plain\ncie:\n  id: notes/a\n---\nbody\n');
    expect(run(w, 'wiki', 'adopt', 'docs/wiki/b.md').code).toBe(0);
    expect(read(w, 'docs/wiki/b.md')).toBe('---\ncie:\n  id: b\n  kind: guide\n---\nbody\n');
  });

  it('refuses an id that is taken, a file outside the wiki directory, and front matter it cannot edit safely', () => {
    const w = make({ 'docs/wiki/dupe.md': '# x\n', 'README.md': '# readme\n', 'docs/wiki/flow.md': '---\ncie: { kind: guide }\n---\n' });
    expect(run(w, 'wiki', 'adopt', 'docs/wiki/dupe.md', '--id', 'concepts/session').stderr).toContain('DOC_005_DUPLICATE_ID');
    expect(run(w, 'wiki', 'adopt', 'README.md').stderr).toContain('WIKI_PATH_INVALID');
    expect(run(w, 'wiki', 'adopt', '../outside.md').stderr).toContain('WIKI_PATH_INVALID');
    expect(run(w, 'wiki', 'adopt', 'docs/wiki/flow.md').stderr).toContain('DOC_ADOPT_FRONT_MATTER_UNSUPPORTED');
    expect(read(w, 'docs/wiki/dupe.md')).toBe('# x\n');
  });
});

describe('docs generate and the conflict flow', () => {
  it('writes drafts under .cie/wiki and leaves them alone on a second run', () => {
    const w = make();
    index(w);
    const first = run(w, 'docs', 'generate');
    expect(first.code).toBe(0);
    expect(first.stdout).toMatch(/drafts at revision 1: 3 pages \(3 new\); sections: 5 written, 0 unchanged, 0 skipped, 0 conflicts/);
    const concept = readFileSync(draft(w, 'concepts/session.md'), 'utf8');
    expect(concept).toContain('<!-- cie:begin section=code-locations gen=template');
    expect(concept).toContain('| [refresh](cie:symbol/ts:src/a.ts%23refresh(function)) | \u2705 user-asserted | `src/a.ts:1` |');
    const mod = readFileSync(draft(w, 'modules/src/b.ts.md'), 'utf8');
    expect(mod).toContain('## Symbols');
    expect(mod).toContain('- [src/a.ts](cie:symbol/mod:ts:src/a.ts)');
    const second = run(w, 'docs', 'generate');
    expect(second.stdout).toMatch(/3 pages \(0 new\); sections: 0 written, 5 unchanged/);
    expect(readFileSync(draft(w, 'concepts/session.md'), 'utf8')).toBe(concept);
    expect(run(w, 'docs', 'generate', '--kind', 'concept').stdout).toMatch(/1 pages/);
    expect(run(w, 'docs', 'generate', '--kind', 'bogus').code).toBe(2);
  });

  it('turns a hand edit of a generated section into a conflict, and wiki resolve answers it', () => {
    const w = make();
    index(w);
    run(w, 'docs', 'generate', '--kind', 'concept');
    const file = draft(w, 'concepts/session.md');
    const original = readFileSync(file, 'utf8');
    const edited = original.replace('No code', 'No code').replace('| Symbol | Status | Location |', '| Symbol | Status | Location | Notes |');
    writeFileSync(file, edited);
    // The concept gains a second implementation, so the next generation has something new to propose.
    w.write('docs/wiki/concepts/session.md', SESSION.replace('  relations:', '  relations:\n    - { type: implements_concept, from: "ts:src/a.ts#other(function)" }'));
    index(w);
    const blocked = run(w, 'docs', 'generate', '--kind', 'concept');
    expect(blocked.code).toBe(3);
    expect(blocked.stdout).toContain('conflict: concepts/session#code-locations was edited by hand; proposal in .cie/conflicts/concepts/session/code-locations.md');
    expect(readFileSync(file, 'utf8')).toBe(edited); // DOC-002: the page was not touched
    const conflictFile = path.join(w.workspace, '.cie', 'conflicts', 'concepts', 'session', 'code-locations.md');
    expect(readFileSync(conflictFile, 'utf8')).toMatch(/^<!-- cie:conflict page=concepts\/session section=code-locations /);
    expect(validate(w).report.problems.some((p) => p.code === 'DOC_002_CONFLICT')).toBe(true);

    const accepted = run(w, 'wiki', 'resolve', 'concepts/session', 'code-locations', '--resolution', 'accept');
    expect(accepted.code).toBe(0);
    expect(existsSync(conflictFile)).toBe(false);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('[other](cie:symbol/ts:src/a.ts%23other(function))');
    expect(after).not.toContain('| Notes |');
    expect(run(w, 'docs', 'generate', '--kind', 'concept').code).toBe(0); // the guard passes again
  });

  it('keep makes the hand edit the baseline, and detach hands the section to the user for good', () => {
    const w = make();
    index(w);
    run(w, 'docs', 'generate', '--kind', 'concept');
    const file = draft(w, 'concepts/session.md');
    const generated = readFileSync(file, 'utf8');
    writeFileSync(file, generated.replace('| Symbol |', '| Name |'));
    expect(run(w, 'docs', 'generate', '--kind', 'concept').code).toBe(3);
    expect(run(w, 'wiki', 'resolve', 'concepts/session', 'code-locations', '--resolution', 'keep').code).toBe(0);
    const kept = readFileSync(file, 'utf8');
    expect(kept).toContain('| Name |');
    expect(kept.replace(/hash=sha256:[0-9a-f]+/, 'H')).toBe(generated.replace('| Symbol |', '| Name |').replace(/hash=sha256:[0-9a-f]+/, 'H')); // only the hash changed
    // The section is still generator-owned: the guard passes, so the next generation replaces the hand edit.
    expect(run(w, 'docs', 'generate', '--kind', 'concept').code).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(generated);
    writeFileSync(file, generated.replace('| Symbol |', '| Mine |'));
    expect(run(w, 'docs', 'generate', '--kind', 'concept').code).toBe(3);
    expect(run(w, 'wiki', 'resolve', 'concepts/session', 'code-locations', '--resolution', 'detach').code).toBe(0);
    const detached = readFileSync(file, 'utf8');
    expect(detached).not.toContain('cie:begin');
    expect(detached).toContain('| Mine |');
    expect(run(w, 'docs', 'generate', '--kind', 'concept').stdout).toMatch(/1 written/); // a fresh section is appended to the draft; the detached text stays
    expect(readFileSync(file, 'utf8').startsWith(detached)).toBe(true);
    expect(run(w, 'wiki', 'resolve', 'concepts/session', 'code-locations', '--resolution', 'accept').stderr).toContain('DOC_CONFLICT_NONE');
  });
  it('gives a module with a non-ASCII name a draft with a percent-encoded id', () => {
    const w = make({ 'src/caf\u00e9.ts': 'export const x = 1;\n' });
    index(w);
    const r = run(w, 'docs', 'generate', '--kind', 'module');
    expect(r.stdout).not.toContain('problem:');
    const text = readFileSync(draft(w, 'modules/src/caf\u00e9.ts.md'), 'utf8');
    expect(text).toContain('  id: modules/src/caf%c3%a9.ts\n');
    expect(text).toContain('<!-- cie:begin section=symbols');
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('writes neither of two module drafts whose ids differ only in case', () => {
    const w = make({ 'src/Foo.ts': 'export const a = 1;\n', 'src/foo.ts': 'export const b = 1;\n' });
    index(w);
    const r = run(w, 'docs', 'generate', '--kind', 'module');
    expect(r.stdout).toContain('these drafts would share the page id "modules/src/foo.ts"; none of them is written');
    expect(existsSync(draft(w, 'modules/src/foo.ts.md')) || existsSync(draft(w, 'modules/src/Foo.ts.md'))).toBe(false);
  });

  it('refuses wiki resolve without a valid resolution', () => {
    const w = make();
    index(w);
    expect(run(w, 'wiki', 'resolve', 'concepts/session', 'code-locations').code).toBe(2);
  });
});

describe('docs publish', () => {
  const enable = (w: CliWorkspace) => {
    mkdirSync(w.userConfig, { recursive: true });
    writeFileSync(path.join(w.userConfig, 'config.json'), JSON.stringify({ wiki: { publishGenerated: true } }));
  };

  it('is off by default', () => {
    const w = make();
    index(w);
    run(w, 'docs', 'generate');
    const r = run(w, 'docs', 'publish');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PUBLISH_DISABLED');
    expect(existsSync(path.join(w.workspace, 'docs', 'wiki', 'modules'))).toBe(false);
  });

  it('creates pages that do not exist, splices into the ones that do at their slot, and keeps the user text byte for byte', () => {
    const w = make();
    enable(w);
    index(w);
    run(w, 'docs', 'generate');
    const r = run(w, 'docs', 'publish');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/published from 3 drafts: 2 pages created; sections: 1 written, 0 unchanged, 0 skipped/);
    expect(existsSync(path.join(w.workspace, 'docs', 'wiki', 'modules', 'src', 'a.ts.md'))).toBe(true);
    const page = read(w, 'docs/wiki/concepts/session.md');
    const [before, after] = SESSION.split('<!-- cie:slot section=code-locations -->');
    expect(page.startsWith(`${before}<!-- cie:slot section=code-locations -->`)).toBe(true);
    expect(page.endsWith(after ?? '')).toBe(true);
    expect(page).toContain('<!-- cie:begin section=code-locations');
    // Running it again changes nothing, and never overwrites a page that exists.
    const again = run(w, 'docs', 'publish');
    expect(again.stdout).toMatch(/0 pages created; sections: 0 written, 5 unchanged/);
    expect(read(w, 'docs/wiki/concepts/session.md')).toBe(page);
  });

  it('skips a section that has no slot on a curated page, and refuses an id another page already has', () => {
    const w = make({ 'docs/wiki/other.md': '---\ncie:\n  id: modules/src/a.ts\n---\n# Someone else\n' });
    enable(w);
    index(w);
    run(w, 'docs', 'generate', '--kind', 'module');
    const r = run(w, 'docs', 'publish');
    expect(r.stdout).toContain('another page already has the id "modules/src/a.ts"');
    expect(read(w, 'docs/wiki/other.md')).toBe('---\ncie:\n  id: modules/src/a.ts\n---\n# Someone else\n');
  });
});
