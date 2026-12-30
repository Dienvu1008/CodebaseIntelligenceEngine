#!/usr/bin/env node
// @ts-check
/**
 * Relates V8's heap size to the stages of a CIE index run (P05-01). It measures and records; it never judges.
 *
 *   node --trace-gc packages/runtime/dist/cli/main.js dev index --workspace <w> --state-dir <s> --json --timings > trace.txt
 *   node scripts/bench/gc-summary.mjs trace.txt
 *
 * `--trace-gc` and the JSON result share stdout, so the JSON object is found inside the text. For each stage window
 * of the run it prints the largest heap seen just before a collection ("peak heap used") and the largest live size
 * after a full collection ("live after full GC", what the program really holds). The peak resident set size is the
 * operating system's figure and is larger than the heap: it also holds native memory, such as SQLite and WebAssembly.
 */
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (file === undefined) {
  process.stderr.write('usage: node scripts/bench/gc-summary.mjs <trace.txt>\n');
  process.exit(2);
}
const raw = readFileSync(file);
// Windows PowerShell 5 writes redirected output as UTF-16 with a BOM; anything else is read as UTF-8.
const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le').replace(/^\uFEFF/, '') : raw.toString('utf8');

/** The first complete JSON object that starts with `{"seq"`. */
function resultOf(/** @type {string} */ s) {
  const start = s.indexOf('{"seq"');
  if (start < 0) throw new Error('no index result found in the trace; run with --json --timings');
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return JSON.parse(s.slice(start, i + 1));
  }
  throw new Error('the index result is cut off');
}

const result = resultOf(text);
const timings = result.timings;
const gcPattern = /\]\s+(\d+) ms: ([A-Za-z-]+)(?: \(interleaved\))? ([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB/;
const events = text
  .split(/\r?\n/)
  .map((l) => gcPattern.exec(l))
  .filter((m) => m !== null)
  .map((m) => ({ ms: Number(m?.[1]), kind: String(m?.[2]), before: Number(m?.[3]), after: Number(m?.[5]) }));

const OFFSET_MS = 50; // the isolate starts a little before the command's own clock
process.stdout.write(`total ${timings.totalMs} ms, peak RSS ${Math.round(timings.maxRssKb / 1024)} MB, ${events.length} GC events\n`);
process.stdout.write('stage window (ms)        peak heap used   live after full GC\n');
let previous = 0;
for (const [name, at] of Object.entries(timings.stagesMs).sort((a, b) => Number(a[1]) - Number(b[1]))) {
  const window = events.filter((e) => e.ms > previous + OFFSET_MS && e.ms <= Number(at) + OFFSET_MS);
  const peak = Math.max(0, ...window.map((e) => e.before));
  const live = Math.max(0, ...window.filter((e) => e.kind === 'Mark-Compact').map((e) => e.after));
  process.stdout.write(`${name.padEnd(14)} ${String(Math.round(previous)).padStart(6)}-${String(Math.round(Number(at))).padEnd(6)} ${peak.toFixed(0).padStart(10)} MB  ${live > 0 ? `${live.toFixed(0).padStart(10)} MB` : '         -'}\n`);
  previous = Number(at);
}
const full = events.filter((e) => e.kind === 'Mark-Compact');
process.stdout.write(`highest heap used before any collection: ${Math.max(...events.map((e) => e.before)).toFixed(0)} MB; highest live after a full collection: ${full.length === 0 ? '-' : Math.max(...full.map((e) => e.after)).toFixed(0)} MB (${full.length} full collections)\n`);
