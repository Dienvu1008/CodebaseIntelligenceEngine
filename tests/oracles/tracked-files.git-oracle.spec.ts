// Oracle test for tracked files (P04-01). Git never ignores a tracked file, whatever .gitignore says. On a real
// repository, the files that enumeration returns must equal what git lists (`git ls-files`, plus untracked files
// that are not ignored), minus what CIE's own defaults and cie.config.json exclude. It lives in tests/oracles
// because it spawns git (FF-DEP-007). The index is read in versions 2, 3 and 4.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GuardedFileSystem, NodeHasher } from '@cie/adapters';
import { DEFAULT_WORKSPACE_SETTINGS, enumerateWorkspace, readGitIndexFiles, type EnumerationResult } from '@cie/core';
import { afterEach, describe, expect, it } from 'vitest';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.ignorecase=false', '-c', 'core.quotepath=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

const FILES: Record<string, string> = {
  '.gitignore': '**/package.json\nignored-dir/\n*.log\n',
  'pkg/package.json': '{"name":"pkg"}\n',
  'package.json': '{"name":"root"}\n', // ignored by the pattern and NOT tracked: stays out
  'src/a.ts': 'export const a = 1;\n',
  'ignored-dir/forced.ts': 'export const f = 1;\n',
  'ignored-dir/other.ts': 'export const o = 1;\n', // inside an ignored directory, untracked: stays out
  'ignored-dir/sub/deep.ts': 'export const d = 1;\n',
  'keep.log': 'tracked log\n',
  'app.log': 'untracked log\n',
  'dist/x.js': 'tracked, but a CIE default ignores dist/\n',
  'gen/y.ts': 'tracked, but cie.config.json ignores gen/\n',
  'sp ace/é.ts': 'export const u = 1;\n',
};
const FORCED = ['pkg/package.json', 'ignored-dir/forced.ts', 'ignored-dir/sub/deep.ts', 'keep.log', 'dist/x.js', 'gen/y.ts'];

function makeRepo(version: 2 | 3 | 4): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cie-tracked-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, 'init', '-q');
  git(dir, 'add', '.gitignore', 'src/a.ts', 'sp ace/é.ts');
  git(dir, 'add', '-f', ...FORCED);
  if (version === 3) git(dir, 'update-index', '--skip-worktree', 'src/a.ts'); // skip-worktree needs extended flags: index v3
  git(dir, 'update-index', '--index-version', String(version === 3 ? 3 : version));
  return dir;
}

async function run(dir: string): Promise<EnumerationResult> {
  const r = await enumerateWorkspace({
    fs: await GuardedFileSystem.open(dir),
    hasher: new NodeHasher(),
    settings: { ...DEFAULT_WORKSPACE_SETTINGS, ignore: ['gen/'] },
    signal: new AbortController().signal,
  });
  if (!r.ok) throw new Error(r.error.code);
  return r.value;
}

const gitFiles = (dir: string): string[] =>
  [...git(dir, 'ls-files', '-z').split('\0'), ...git(dir, 'ls-files', '-z', '--others', '--exclude-standard').split('\0')].filter((p) => p !== '' && !p.startsWith('dist/') && !p.startsWith('gen/')).sort();

describe('tracked files follow git, not .gitignore', () => {
  for (const version of [2, 3, 4] as const) {
    it(`index version ${version}: enumeration equals git's file set (minus CIE defaults and config)`, async () => {
      const dir = makeRepo(version);
      const r = await run(dir);
      expect(r.trackedIndex).toBe('read');
      expect(r.entries.map((e) => e.path as string).sort()).toEqual(gitFiles(dir));
      // the cases the rule exists for, spelled out
      const paths = new Set(r.entries.map((e) => e.path as string));
      for (const kept of ['pkg/package.json', 'ignored-dir/forced.ts', 'ignored-dir/sub/deep.ts', 'keep.log']) expect(paths.has(kept)).toBe(true);
      for (const dropped of ['package.json', 'ignored-dir/other.ts', 'app.log', 'dist/x.js', 'gen/y.ts']) expect(paths.has(dropped)).toBe(false);
      expect(r.trackedOverrides).toBe(4);
    });

    it(`index version ${version}: readGitIndexFiles lists exactly git's tracked files`, async () => {
      const dir = makeRepo(version);
      const { readFileSync } = await import('node:fs');
      const parsed = readGitIndexFiles(readFileSync(path.join(dir, '.git', 'index')));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect([...parsed.files]).toEqual(git(dir, 'ls-files', '-z').split('\0').filter((p) => p !== '').sort());
    });
  }

  it('behaves as before when there is no index, and reports it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cie-tracked-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, '.gitignore'), '*.log\n');
    writeFileSync(path.join(dir, 'a.log'), 'x\n');
    writeFileSync(path.join(dir, 'b.ts'), 'export {};\n');
    const r = await run(dir);
    expect(r.trackedIndex).toBe('absent');
    expect(r.entries.map((e) => e.path as string).sort()).toEqual(['.gitignore', 'b.ts']);
    expect(r.trackedOverrides).toBe(0);
  });

  it('treats a damaged index as unsupported instead of failing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cie-tracked-'));
    dirs.push(dir);
    mkdirSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, '.git', 'index'), Buffer.from('DIRC\0\0\0\u0002\0\0\0\u0009garbage'));
    writeFileSync(path.join(dir, 'b.ts'), 'export {};\n');
    const r = await run(dir);
    expect(r.trackedIndex).toBe('unsupported');
    expect(r.entries.map((e) => e.path as string)).toEqual(['b.ts']);
  });

  it('rejects hostile index bytes without throwing', () => {
    expect(readGitIndexFiles(new Uint8Array(0)).ok).toBe(false);
    expect(readGitIndexFiles(Buffer.from('DIRC\0\0\0\u0004\xff\xff\xff\xff')).ok).toBe(false);
    expect(readGitIndexFiles(Buffer.from('DIRC\0\0\0\u0009\0\0\0\0')).ok).toBe(false);
  });
});
