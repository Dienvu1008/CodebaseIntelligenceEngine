// DOC-008 (recommendation): a concept page should reference at least one symbol or file, or declare
// `cie.abstract: true`. It is reported by `wiki validate` as a warning and never blocks, not even with --strict.
// "References code" means any of: a code endpoint in the front matter (subjects or relations), a `cie:symbol/`
// link or `[[…]]` shorthand to a module or symbol, or a `cie:file/` link.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLI_TEST_TIMEOUT_MS, cliWorkspace, runCli, type CliWorkspace } from '../../helpers/cli.js';

vi.setConfig({ testTimeout: CLI_TEST_TIMEOUT_MS, hookTimeout: CLI_TEST_TIMEOUT_MS });

const concept = (id: string, extra: string, body: string) => `---\ncie:\n  id: ${id}\n  kind: concept\n${extra}---\n# ${id}\n\n${body}\n`;

const PAGES: Record<string, string> = {
  'docs/wiki/no-code.md': concept('c/no-code', '', 'Only prose, and [a page link](cie:page/c/symbol-link).'),
  'docs/wiki/concept-link-only.md': concept('c/concept-link-only', '', 'Links to [another concept](cie:concept/fm) only.'),
  'docs/wiki/abstract.md': concept('c/abstract', '  abstract: true\n', 'Nothing in code, and declared so.'),
  'docs/wiki/symbol-link.md': concept('c/symbol-link', '', 'See [f](cie:symbol/ts:src/a.ts%23f(function)).'),
  'docs/wiki/wiki-shorthand.md': concept('c/wiki-shorthand', '', 'See [[ts:src/a.ts#f(function)]].'),
  'docs/wiki/module-link.md': concept('c/module-link', '', 'See [the module](cie:symbol/mod:ts:src/a.ts).'),
  'docs/wiki/file-link.md': concept('c/file-link', '', 'See [a.ts](cie:file/src/a.ts#L1).'),
  'docs/wiki/front-matter.md': concept('c/front-matter', '  relations:\n    - { type: implements_concept, from: "ts:src/a.ts#f(function)", to: concept:fm }\n', 'No link in the body.'),
  'docs/wiki/guide.md': '---\ncie:\n  id: g/guide\n  kind: guide\n---\n# A guide is not a concept\n',
};

let ws: CliWorkspace;
let report: { code: number | null; problems: { code: string; page: string | null; severity: string }[] };

beforeAll(() => {
  ws = cliWorkspace({ 'src/a.ts': 'export function f() { return 1 }\n', ...PAGES });
  const indexed = runCli(['dev', 'index', ...ws.args()], ws.env());
  if (indexed.code !== 0) throw new Error(indexed.stderr);
  const r = runCli(['dev', 'wiki', 'validate', '--strict', '--json', ...ws.args()], ws.env());
  report = { code: r.code, problems: (JSON.parse(r.stdout) as { problems: { code: string; page: string | null; severity: string }[] }).problems };
});
afterAll(() => ws.dispose());

describe('DOC-008: concept pages link to code', () => {
  it('warns about exactly the concept pages that reference no code', () => {
    const flagged = report.problems.filter((p) => p.code === 'DOC_008_NO_CODE_LINK');
    expect(flagged.map((p) => p.page)).toEqual(['docs/wiki/concept-link-only.md', 'docs/wiki/no-code.md']);
    expect(flagged.every((p) => p.severity === 'warning')).toBe(true);
  });

  it('never blocks: --strict passes when the only findings are DOC-008 warnings', () => {
    expect(report.problems.filter((p) => p.code !== 'DOC_008_NO_CODE_LINK')).toEqual([]);
    expect(report.code).toBe(0);
  });
});
