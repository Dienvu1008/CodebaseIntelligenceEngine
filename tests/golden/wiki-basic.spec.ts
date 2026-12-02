// P04-10: the wiki-basic golden. The fixture's pages make a small but complete wiki (a concept with user assertions,
// a slot and code links; a guide with every link form; an unmanaged page; an abstract concept) plus a `seeded/`
// directory with one broken, malformed, duplicate or invalid case of each kind. Checked here, beyond the byte-exact
// export of export-golden.spec.ts:
//   - the user assertions in the export are exactly the ones the valid pages make (PV-005), and the seeded cases make none;
//   - `wiki validate` reports exactly the seeded problems, with their positions, and nothing about the valid pages;
//   - `docs generate` + `docs publish` on a copy splice the generated section after the user's slot, the published page
//     is byte-identical to the committed golden page, every user byte survives, and a second run changes nothing.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { CLI_TEST_TIMEOUT_MS, runCli } from '../helpers/cli.js';
import { repoPath } from '../helpers/repo.js';

vi.setConfig({ testTimeout: CLI_TEST_TIMEOUT_MS, hookTimeout: CLI_TEST_TIMEOUT_MS });

const FIXTURE = repoPath('fixtures/wiki-basic');
const GOLDEN_PAGE = repoPath('fixtures/wiki-basic.published/concepts/session-refresh.md');
const scratch = mkdtempSync(path.join(tmpdir(), 'cie-wiki-basic-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const env = { CIE_CONFIG_DIR: path.join(scratch, 'user-config') };

interface Claim {
  predicate: string;
  subject: { id: string };
  object: { id: string };
  origin: string;
  status: string;
}
const exported = JSON.parse(readFileSync(repoPath('fixtures/wiki-basic.export.json'), 'utf8')) as { claims: Claim[]; nodes: { id: string; kind: string }[] };

describe('wiki-basic: user assertions in the export', () => {
  it('are exactly the assertions of the valid pages', () => {
    expect(exported.claims.map((c) => `${c.origin} | ${c.subject.id} ${c.predicate} ${c.object.id}`).sort()).toEqual([
      'page:concepts/session-refresh | concept:session-refresh related_to concept:token-storage',
      'page:concepts/session-refresh | page:concepts/session-refresh describes concept:session-refresh',
      'page:concepts/session-refresh | ts:src/auth/session.ts#SessionStore.refresh(method) implements_concept concept:session-refresh',
      'page:concepts/session-refresh | ts:src/auth/token-client.ts#fetchToken(function) implements_concept concept:session-refresh',
      'page:seeded/bad-assertions | page:seeded/bad-assertions describes concept:seeded-bad', // the valid one of that page
    ]);
    expect(exported.claims.every((c) => c.status === 'user_asserted')).toBe(true);
  });

  it('give no node to a malformed page, to either duplicate, or to the unmanaged page', () => {
    const pages = exported.nodes.filter((n) => n.kind === 'page').map((n) => n.id);
    expect(pages).toEqual(['page:concepts/abstract-idea', 'page:concepts/session-refresh', 'page:guides/onboarding', 'page:seeded/bad-assertions', 'page:seeded/broken-links', 'page:seeded/no-code']);
  });
});

describe('wiki-basic: wiki validate', () => {
  const stateDir = path.join(scratch, 'validate');
  const args = ['--workspace', FIXTURE, '--state-dir', stateDir];
  const report = () => {
    const indexed = runCli(['dev', 'index', ...args], env);
    if (indexed.code !== 0) throw new Error(indexed.stderr);
    return JSON.parse(runCli(['dev', 'wiki', 'validate', '--json', ...args], env).stdout) as { problems: { severity: string; code: string; page: string | null; line: number | null; column: number | null; message: string }[] };
  };

  it('reports every seeded case, with its position, and nothing else', () => {
    const r = report();
    expect(r.problems.map((p) => `${p.severity} ${p.code} ${p.page}${p.line === null ? '' : `:${p.line}:${p.column}`}`)).toEqual([
      'info DOC_005_UNMANAGED docs/wiki/notes/plain.md',
      'error KG_001_ENDPOINT_MISSING docs/wiki/seeded/bad-assertions.md',
      'error KG_001_ENDPOINT_MISSING docs/wiki/seeded/bad-assertions.md',
      'error PV_005_ASSERTION_INVALID docs/wiki/seeded/bad-assertions.md',
      'error DOC_004_BROKEN_LINK docs/wiki/seeded/broken-links.md:8:3',
      'error DOC_004_BROKEN_LINK docs/wiki/seeded/broken-links.md:9:1',
      'error DOC_004_BROKEN_LINK docs/wiki/seeded/broken-links.md:9:44',
      'error DOC_004_BROKEN_LINK docs/wiki/seeded/broken-links.md:9:78',
      'error DOC_005_DUPLICATE_ID docs/wiki/seeded/duplicate-a.md',
      'error DOC_005_DUPLICATE_ID docs/wiki/seeded/duplicate-b.md',
      'error DOC_007_MALFORMED_MARKERS docs/wiki/seeded/malformed.md',
      'warning DOC_008_NO_CODE_LINK docs/wiki/seeded/no-code.md',
    ]);
    expect(r.problems.filter((p) => p.page !== null && !p.page.startsWith('docs/wiki/seeded/') && p.code !== 'DOC_005_UNMANAGED')).toEqual([]);
  });
});

describe('wiki-basic: generate and publish', () => {
  const copy = path.join(scratch, 'copy');
  const stateDir = path.join(scratch, 'publish-state');
  const userConfig = path.join(scratch, 'publish-config');
  const publishEnv = { CIE_CONFIG_DIR: userConfig };
  const args = ['--workspace', copy, '--state-dir', stateDir];
  const cli = (...rest: string[]) => runCli(['dev', ...rest, ...args], publishEnv);

  it('splices the generated section after the slot, byte-identical to the golden page, and leaves the user bytes alone', () => {
    cpSync(FIXTURE, copy, { recursive: true });
    mkdirSync(userConfig, { recursive: true });
    writeFileSync(path.join(userConfig, 'config.json'), JSON.stringify({ wiki: { publishGenerated: true } }));
    const pagePath = path.join(copy, 'docs', 'wiki', 'concepts', 'session-refresh.md');
    const before = readFileSync(pagePath, 'utf8');
    expect(cli('index').code).toBe(0);
    expect(cli('docs', 'generate', '--kind', 'concept').code).toBe(0);
    const published = cli('docs', 'publish');
    expect(published.code).toBe(0);
    const after = readFileSync(pagePath);
    if (process.env['CIE_UPDATE_GOLDEN'] === '1') {
      mkdirSync(path.dirname(GOLDEN_PAGE), { recursive: true });
      writeFileSync(GOLDEN_PAGE, after);
    }
    expect(after.equals(readFileSync(GOLDEN_PAGE)), 'differs from fixtures/wiki-basic.published/concepts/session-refresh.md').toBe(true);
    const slot = '<!-- cie:slot section=code-locations -->';
    const [head, tail] = before.split(slot);
    const text = after.toString('utf8');
    expect(text.startsWith(`${head}${slot}`)).toBe(true);
    expect(text.endsWith(tail ?? '')).toBe(true);
    expect(text).toContain('| [SessionStore.refresh](cie:symbol/ts:src/auth/session.ts%23SessionStore.refresh(method)) | \u2705 user-asserted | `src/auth/session.ts:7` |');
    expect(text).toContain('| [fetchToken](cie:symbol/ts:src/auth/token-client.ts%23fetchToken(function)) | \u2705 user-asserted | `src/auth/token-client.ts:2` |');
    // A second round changes nothing anywhere.
    expect(cli('docs', 'generate', '--kind', 'concept').stdout).toMatch(/0 written/);
    expect(cli('docs', 'publish').stdout).toMatch(/0 pages created; sections: 0 written/);
    expect(readFileSync(pagePath).equals(after)).toBe(true);
    // The published page is still a valid, managed page with no new problem.
    expect(cli('index').code).toBe(0);
    const problems = (JSON.parse(cli('wiki', 'validate', '--json').stdout) as { problems: { page: string | null }[] }).problems;
    expect(problems.filter((p) => p.page === 'docs/wiki/concepts/session-refresh.md')).toEqual([]);
  });
});
