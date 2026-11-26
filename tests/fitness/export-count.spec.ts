// FF-CPX-001 (export count) and FF-CPX-003 (context size), P03-13.
//  - A source module declares at most 15 exported symbols, except the baselined modules, which may not grow
//    and must leave the list once they are back within the limit (a ratchet that can only shrink).
//  - The counter itself is tested on synthetic modules, including a 16-export negative control.
//  - Context size is a report, not a gate: the test checks the report works and that no context is over the
//    threshold set from the Phase 03 observations; a flagged context means a split review at sign-off.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { countExports, EXPORT_LIMIT, exportCounts } from '../../scripts/count-exports.mjs';
import { contextSizes, flagged, readConfig } from '../../scripts/report-context-size.mjs';
import { readFileSync } from 'node:fs';
import { repoPath } from '../helpers/repo.js';

interface Baseline {
  limit: number;
  modules: Record<string, { max: number; reason: string }>;
}
const baseline = JSON.parse(readFileSync(repoPath('governance/export-baseline.json'), 'utf8')) as Baseline;

const scratch = mkdtempSync(path.join(tmpdir(), 'cie-exports-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
function count(source: string): number {
  const file = path.join(scratch, `m${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(file, source);
  return countExports(file);
}

describe('FF-CPX-001: the export counter', () => {
  it('counts exported declarations, each variable declarator and local export lists; ignores re-exports and private names', () => {
    expect(count('export function f() {}\nexport class C {}\nexport interface I {}\nexport type T = 1;\nexport enum E { A }\nexport namespace N {}')).toBe(6);
    expect(count('export const a = 1, b = 2;\nexport let c = 3;')).toBe(3);
    expect(count('const x = 1;\nconst y = 2;\nexport { x, y as z };')).toBe(2);
    expect(count("export { a, b } from './other.js';\nexport * from './all.js';\nexport type { T } from './t.js';")).toBe(0); // a barrel
    expect(count('const hidden = 1;\nfunction inner() {}\nclass Local {}')).toBe(0);
    expect(count('const d = 1;\nexport default d;')).toBe(1);
  });

  it('flags a module over the limit (negative control)', () => {
    const over = Array.from({ length: EXPORT_LIMIT + 1 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    expect(count(over)).toBeGreaterThan(EXPORT_LIMIT);
    expect(count(over.split('\n').slice(0, EXPORT_LIMIT).join('\n'))).toBe(EXPORT_LIMIT);
  });
});

describe('FF-CPX-001: every source module', () => {
  const counts = exportCounts();

  it('uses the same limit as the baseline file', () => {
    expect(baseline.limit).toBe(EXPORT_LIMIT);
  });

  it('declares at most the limit of exports, or at most its baselined maximum', () => {
    const over = Object.entries(counts)
      .filter(([file, n]) => n > (baseline.modules[file]?.max ?? EXPORT_LIMIT))
      .map(([file, n]) => `${file}: ${n} exports, allowed ${baseline.modules[file]?.max ?? EXPORT_LIMIT}`);
    expect(over).toEqual([]);
  });

  it('has no stale baseline entry: each listed module exists, exceeds the limit and sits exactly at its recorded maximum', () => {
    const stale = Object.entries(baseline.modules).flatMap(([file, entry]) => {
      const n = counts[file];
      if (n === undefined) return [`${file}: no such module; delete the entry`];
      if (n <= EXPORT_LIMIT) return [`${file}: now ${n} exports, within the limit; delete the entry`];
      if (n < entry.max) return [`${file}: now ${n}, below the recorded ${entry.max}; lower max to ${n}`];
      return [];
    });
    expect(stale).toEqual([]);
    for (const [file, entry] of Object.entries(baseline.modules)) expect(entry.reason.length, `${file} needs a reason`).toBeGreaterThan(20);
  });
});

describe('FF-CPX-003: context size', () => {
  it('has a positive integer threshold, set with a recorded basis', () => {
    const config = readConfig();
    expect(Number.isInteger(config.threshold) && config.threshold > 0).toBe(true);
    expect(config.setIn).toMatch(/^Phase \d+/);
  });

  it('sizes every core context and adapter folder, and none is over the threshold', () => {
    const sizes = contextSizes();
    expect(Object.keys(sizes.core ?? {})).toEqual(expect.arrayContaining(['code-intelligence', 'knowledge', 'query', 'shared-kernel', 'synchronization', 'workspace']));
    expect(Object.keys(sizes.adapters ?? {})).toEqual(expect.arrayContaining(['sqlite', 'treesitter', 'lang-ts', 'lang-python']));
    expect(flagged(sizes)).toEqual([]);
  });

  it('flags the contexts over a threshold, largest first (negative control)', () => {
    const sizes = { core: { a: 3, b: 9, c: 5 }, adapters: { d: 7 } };
    expect(flagged(sizes, { threshold: 4, setIn: 'Phase 0' })).toEqual([
      { group: 'core', name: 'b', modules: 9 },
      { group: 'adapters', name: 'd', modules: 7 },
      { group: 'core', name: 'c', modules: 5 },
    ]);
    expect(flagged(sizes, { threshold: 9, setIn: 'Phase 0' })).toEqual([]);
  });
});
