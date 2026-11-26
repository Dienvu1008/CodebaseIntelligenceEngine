// FF-CPX-003: context size. Counts the source modules of each bounded context of @cie/core (and the
// per-folder size of @cie/adapters) and flags a context that exceeds the review threshold in
// governance/context-size.json. The report never fails the build: a flagged context means "review whether it
// should split" at the next phase sign-off (ARCHITECTURE_FITNESS §3.3). Modules are source files, excluding
// tests, declaration files and `public.ts` barrels (published language, not implementation).
//
//   node scripts/report-context-size.mjs [--json]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} dir @returns {number} */
function moduleCount(dir) {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) n += moduleCount(p);
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts') && name !== 'public.ts' && name !== 'index.ts') n += 1;
  }
  return n;
}

/** @param {string} dir @returns {Record<string, number>} */
function folderSizes(dir) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out[name] = moduleCount(p);
  }
  return out;
}

export function contextSizes() {
  return {
    core: folderSizes(path.join(root, 'packages/core/src')),
    adapters: folderSizes(path.join(root, 'packages/adapters/src')),
  };
}

export function readConfig() {
  return JSON.parse(readFileSync(path.join(root, 'governance/context-size.json'), 'utf8'));
}

/** Contexts and adapter folders above the threshold, largest first. */
export function flagged(sizes = contextSizes(), config = readConfig()) {
  const out = [];
  for (const [group, folders] of Object.entries(sizes)) {
    for (const [name, n] of Object.entries(folders)) if (n > config.threshold) out.push({ group, name, modules: n });
  }
  return out.sort((a, b) => b.modules - a.modules);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sizes = contextSizes();
  const config = readConfig();
  const review = flagged(sizes, config);
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify({ threshold: config.threshold, sizes, review }, null, 2)}\n`);
  else {
    for (const [group, folders] of Object.entries(sizes)) {
      process.stdout.write(`${group}:\n`);
      for (const [name, n] of Object.entries(folders)) process.stdout.write(`  ${name.padEnd(20)} ${String(n).padStart(3)}${n > config.threshold ? '  ← over the threshold: split review' : ''}\n`);
    }
    process.stdout.write(`threshold: ${config.threshold} modules (set in ${config.setIn}); ${review.length} over\n`);
  }
}
