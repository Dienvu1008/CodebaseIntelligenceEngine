// FF-CPX-001 export counter: the number of exported symbols each source module declares.
//
// Counted: top-level exported declarations (function, class, interface, type, enum, namespace, each variable
// declarator) and the names of a local `export { a, b }` list. Not counted: `export … from` re-exports, so a
// module that only re-exports is a barrel and counts zero, and default exports are counted once.
// Test files, declaration files and generated output are not source modules.
//
//   node scripts/count-exports.mjs [--json]     prints modules above the limit (or every count with --json)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPORT_LIMIT = 15;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(import.meta.url)('typescript');

/** @param {string} dir @returns {string[]} */
function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules' && name !== 'dist') out.push(...sourceFiles(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const hasExport = (/** @type {any} */ n) => (ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Export) !== 0;

/** @param {string} file @returns {number} */
export function countExports(file) {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  let count = 0;
  for (const s of sf.statements) {
    if (ts.isExportDeclaration(s)) {
      if (s.moduleSpecifier === undefined && s.exportClause !== undefined && ts.isNamedExports(s.exportClause)) count += s.exportClause.elements.length;
    } else if (ts.isExportAssignment(s)) count += 1;
    else if (ts.isVariableStatement(s)) {
      if (hasExport(s)) count += s.declarationList.declarations.length;
    } else if (hasExport(s)) count += 1;
  }
  return count;
}

/** Every source module under packages/*\/src with its export count, as repo-relative '/' paths. */
export function exportCounts() {
  const packages = path.join(root, 'packages');
  const result = {};
  for (const pkg of readdirSync(packages).sort()) {
    const src = path.join(packages, pkg, 'src');
    try {
      if (!statSync(src).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const file of sourceFiles(src)) result[path.relative(root, file).split(path.sep).join('/')] = countExports(file);
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const counts = exportCounts();
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(counts, null, 2)}\n`);
  else {
    const over = Object.entries(counts).filter(([, n]) => n > EXPORT_LIMIT).sort((a, b) => b[1] - a[1]);
    for (const [file, n] of over) process.stdout.write(`${String(n).padStart(3)}  ${file}\n`);
    process.stdout.write(`${over.length} of ${Object.keys(counts).length} modules exceed ${EXPORT_LIMIT} exports\n`);
  }
}
