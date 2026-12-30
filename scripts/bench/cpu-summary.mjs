#!/usr/bin/env node
// @ts-check
/**
 * Summarizes a V8 CPU profile (`node --cpu-prof`) of a CIE run (P05-01). It measures and records; it never judges.
 *
 *   node --cpu-prof --cpu-prof-dir=<dir> packages/runtime/dist/cli/main.js dev index --workspace <w> --state-dir <s>
 *   node scripts/bench/cpu-summary.mjs <dir-or-file> [--top 12] [--json] [--drill <text>]
 *
 * Two views of the same profile:
 *   - self time by bucket: where the CPU was spent, by the code that was running (the TypeScript compiler, CIE's own
 *     packages by file, tree-sitter, SQLite, Node itself, the garbage collector);
 *   - inclusive time of named functions: how long a stage of CIE took, counting everything it called. A function that
 *     recurses is counted once, at its outermost call.
 * --drill <text> lists the functions with the most self time among those whose bucket or file contains the text.
 * Sampling is the profiler's default interval, so a bucket under about 1% is noise.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

/** CIE stages worth an inclusive figure, by function name. A name that is not in the profile is reported as absent. */
const STAGES = ['runFullIndex', 'enumerateWorkspace', 'buildCodeGraph', 'extractFile', 'extract', 'resolve', 'createProgram', 'getTypeChecker', 'stageGraph', 'stageDocumentation', 'validate', 'publish', 'verifySpans'];

/** @param {string} url */
function bucketOf(url, /** @type {string} */ fn) {
  if (fn === '(garbage collector)') return 'garbage collector';
  if (fn === '(program)') return 'native / program';
  if (fn === '(idle)') return 'idle';
  if (url === '') return 'native / builtin';
  const u = url.replaceAll('\\', '/');
  if (u.includes('/node_modules/typescript/')) return 'typescript compiler';
  if (u.includes('web-tree-sitter')) return 'tree-sitter (wasm runtime)';
  if (u.includes('better-sqlite3')) return 'sqlite binding';
  const cie = /\/packages\/([^/]+)\/dist\/(.*)$/.exec(u);
  if (cie !== null) return `cie ${cie[1]}/${(cie[2] ?? '').split('/').slice(0, 2).join('/')}`;
  if (u.startsWith('node:')) return 'node internals';
  if (u.includes('/node_modules/')) return `other dependency (${/node_modules\/(@[^/]+\/[^/]+|[^/]+)/.exec(u)?.[1] ?? '?'})`;
  return 'other';
}

/** @param {string} target */
function load(target) {
  const file = statSync(target).isDirectory() ? path.join(target, /** @type {string} */ (readdirSync(target).find((f) => f.endsWith('.cpuprofile')))) : target;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** @param {any} profile @param {number} top */
export function summarize(profile, top = 12) {
  /** @type {Map<number, any>} */
  const nodes = new Map(profile.nodes.map((/** @type {any} */ n) => [n.id, n]));
  /** @type {Map<number, number>} */
  const self = new Map();
  profile.samples.forEach((/** @type {number} */ id, /** @type {number} */ i) => self.set(id, (self.get(id) ?? 0) + profile.timeDeltas[i]));
  const total = [...self.values()].reduce((a, b) => a + b, 0);

  /** @type {Map<string, number>} */
  const buckets = new Map();
  for (const [id, t] of self) {
    const n = nodes.get(id);
    const key = bucketOf(n.callFrame.url, n.callFrame.functionName);
    buckets.set(key, (buckets.get(key) ?? 0) + t);
  }

  /** @type {Map<string, number>} */
  const inclusive = new Map();
  /** @param {number} id @param {Set<string>} open @returns {number} */
  const walk = (id, open) => {
    const n = nodes.get(id);
    const name = n.callFrame.functionName;
    const counted = STAGES.includes(name) && !open.has(name);
    if (counted) open.add(name);
    let sum = self.get(id) ?? 0;
    for (const c of n.children ?? []) sum += walk(c, open);
    if (counted) {
      open.delete(name);
      inclusive.set(name, (inclusive.get(name) ?? 0) + sum);
    }
    return sum;
  };
  walk(profile.nodes[0].id, new Set());

  const ms = (/** @type {number} */ us) => Math.round(us / 100) / 10;
  const pct = (/** @type {number} */ us) => Math.round((us / total) * 1000) / 10;
  /** @type {Map<string, number>} */
  const functions = new Map();
  for (const [id, t] of self) {
    const n = nodes.get(id);
    const file = String(n.callFrame.url).split('/').slice(-1)[0];
    const key = `${bucketOf(n.callFrame.url, n.callFrame.functionName)} :: ${n.callFrame.functionName || '(anonymous)'} (${file}:${n.callFrame.lineNumber + 1})`;
    functions.set(key, (functions.get(key) ?? 0) + t);
  }
  return {
    functions: [...functions].sort((a, b) => b[1] - a[1]).map(([name, us]) => ({ name, ms: ms(us), percent: pct(us) })),
    totalMs: ms(total),
    selfByBucket: [...buckets].sort((a, b) => b[1] - a[1]).slice(0, top).map(([name, us]) => ({ name, ms: ms(us), percent: pct(us) })),
    inclusiveStages: STAGES.map((name) => ({ name, ms: inclusive.has(name) ? ms(inclusive.get(name) ?? 0) : null })),
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll('\\', '/')}` || process.argv[1]?.endsWith('cpu-summary.mjs')) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { top: { type: 'string' }, json: { type: 'boolean' }, drill: { type: 'string' } } });
  const target = positionals[0];
  if (target === undefined) {
    process.stderr.write('usage: node scripts/bench/cpu-summary.mjs <dir-or-file> [--top N] [--json]\n');
    process.exit(2);
  }
  const s = summarize(load(target), values.top === undefined ? 12 : Number(values.top));
  if (values.drill !== undefined) {
    const wanted = values.drill;
    for (const f of s.functions.filter((x) => x.name.includes(wanted)).slice(0, values.top === undefined ? 12 : Number(values.top))) {
      process.stdout.write(`${String(f.ms).padStart(10)} ms ${String(f.percent).padStart(5)}%  ${f.name}\n`);
    }
  } else if (values.json === true) process.stdout.write(`${JSON.stringify({ ...s, functions: undefined }, null, 2)}\n`);
  else {
    process.stdout.write(`total sampled CPU: ${s.totalMs} ms\n\nself time by bucket\n`);
    for (const b of s.selfByBucket) process.stdout.write(`${String(b.ms).padStart(10)} ms ${String(b.percent).padStart(5)}%  ${b.name}\n`);
    process.stdout.write('\ninclusive time of CIE stages (outermost call)\n');
    for (const st of s.inclusiveStages) process.stdout.write(`${st.ms === null ? '       n/a' : `${String(st.ms).padStart(10)} ms`}  ${st.name}\n`);
  }
}
