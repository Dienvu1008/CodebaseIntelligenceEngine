// P04-11: CIE's own wiki (docs/wiki) stays valid. The repository is indexed into a scratch state directory (nothing is
// written into the checkout) and `wiki validate --strict` must pass: every symbol a page names exists, every link
// resolves, and every concept page's assertions become claims. A renamed function or a moved file fails this test,
// which is the point of dogfooding the wiki.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLI_TEST_TIMEOUT_MS, runCli } from '../helpers/cli.js';
import { repoPath } from '../helpers/repo.js';

vi.setConfig({ testTimeout: CLI_TEST_TIMEOUT_MS, hookTimeout: CLI_TEST_TIMEOUT_MS });

const scratch = mkdtempSync(path.join(tmpdir(), 'cie-own-wiki-'));
const args = ['--workspace', repoPath(''), '--state-dir', path.join(scratch, 'state')];
const env = { CIE_CONFIG_DIR: path.join(scratch, 'user-config') };
let indexed = '';

beforeAll(() => {
  const r = runCli(['dev', 'index', ...args], env);
  if (r.code !== 0) throw new Error(r.stderr);
  indexed = r.stdout;
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("CIE's own wiki", () => {
  it('indexes every page as managed, with no documentation diagnostic', () => {
    const line = indexed.split('\n').find((l) => l.trimStart().startsWith('docs:')) ?? '';
    expect(line).toMatch(/docs: \d+ pages \(0 unmanaged, 0 invalid\), \d+ concepts, \d+ user assertions .*; diagnostics: 0$/);
  });

  it('passes wiki validate --strict', () => {
    const r = runCli(['dev', 'wiki', 'validate', '--strict', ...args], env);
    expect(r.stdout.split('\n').filter((l) => / (error|warning) /.test(l))).toEqual([]);
    expect(r.code).toBe(0);
  });
});
