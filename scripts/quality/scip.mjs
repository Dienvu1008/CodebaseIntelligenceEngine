#!/usr/bin/env node
// @ts-check
/**
 * Reference and call quality against SCIP indexers (P03-15, IMPLEMENTATION_ROADMAP Phase 03 acceptance). It
 * measures and records; it never judges. There are no thresholds, and nothing here runs in required CI: the SCIP
 * indexers are third-party tools installed outside the repository (see "Tools" below), and the indexes are
 * generated offline on demand.
 *
 * Oracle: scip-typescript (TS/JS) and scip-python (Python). A SCIP *occurrence* is a use of a symbol at a range;
 * its `symbol_roles` bit 1 marks a definition. SCIP does not tell a reference from a call, a type use or a
 * heritage clause, so the CIE side is the union of every symbol-to-symbol relation (references, references_type,
 * calls, extends, implements), compared as (from, to) pairs: "the extracted symbol S uses the extracted symbol T".
 * A SCIP occurrence becomes an oracle pair when it is not a definition, its enclosing extracted symbol exists and its
 * target definition maps to an extracted symbol. Mapping is by position: a definition occurrence's range lies inside
 * the declaration range of the innermost extracted symbol of that file with the same name.
 *
 * SCIP has no "call" role, so calls are not scored for recall. Every CIE call site is instead looked up among the
 * SCIP occurrences at the same position with the same target ("call precision"), and the report says so.
 *
 * Scope and normalizations, all recorded in the output:
 *   - both sides are compared on the files the oracle indexed and CIE extracted symbols from;
 *   - only pairs whose two ends are extracted symbols are compared (parameters, locals, lib and external symbols
 *     are out of scope on both sides), and self-references are excluded;
 *   - CIE edges from module-level code (`mod:` sources) are excluded and counted separately, as are SCIP
 *     occurrences outside every extracted symbol;
 *   - SCIP binds `new C()` to the constructor symbol and CIE to the class: a constructor target is normalized to its
 *     class, and the number of normalized definitions is reported;
 *   - `referencesByName` repeats the comparison with symbol ids reduced to file and name (no kind, no overload
 *     suffix), because SCIP gives one symbol to merged declarations and overload sets while CIE keeps one node per
 *     declaration;
 *   - each missing pair is classified: a use written as a member access (`x.name`) needs the receiver's type, which
 *     a type-less L2 resolver does not have; any other missing pair is a plain name.
 *
 * Tools (not part of the repository; pinned, installed with --ignore-scripts into a scratch directory):
 *   npm install --prefix <tools> --ignore-scripts --save-exact @sourcegraph/scip-typescript@0.6.2 @sourcegraph/scip-python@0.6.8
 * scip-python 0.6.8 does not start on Windows (`new RegExp(path.sep, "g")` with a backslash); the scratch copy needs
 * that one expression escaped, and the report records whether it was patched.
 *
 *   node scripts/quality/scip.mjs --tools <dir> [--jobs <file.json>] [--sample N] [--out <file>]
 * `--jobs` is a JSON array of `{ "id", "workspace", "language": "ts"|"py", "projects": [dir…], "linkWorkspaces": bool }`.
 * `projects` lists the directories (relative to the workspace) to index separately, one TypeScript project each;
 * `linkWorkspaces` links the workspace packages under node_modules in the scratch copy, as npm would.
 * Without --jobs it reports the golden fixtures that have relations. Results go to benchmarks/results/.
 * The indexers always run on a scratch copy of the workspace: they write into the directory they index.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const REPO = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const CLI = path.join(REPO, 'packages', 'runtime', 'dist', 'cli', 'main.js');
const DEFINITION = 1; // scip.SymbolRole.Definition
/** Every relation CIE stores between two symbols. */
const SYMBOL_RELATIONS = new Set(['references', 'references_type', 'calls', 'extends', 'implements']);

let SAMPLE = 25;
const round = (/** @type {number} */ x) => Math.round(x * 10000) / 10000;
const sortU16 = (/** @type {string[]} */ xs) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// ------------------------------------------------------------------ CIE side

function exportOf(/** @type {string} */ workspace) {
  const state = mkdtempSync(path.join(tmpdir(), 'cie-scipq-'));
  try {
    const env = { ...process.env, CIE_CONFIG_DIR: path.join(state, 'user-config') };
    const opts = { encoding: /** @type {const} */ ('utf8'), env, maxBuffer: 1024 * 1024 * 1024 };
    const indexed = spawnSync(process.execPath, [CLI, 'dev', 'index', '--json', '--workspace', workspace, '--state-dir', state], opts);
    if (indexed.status !== 0) throw new Error(`index failed for ${workspace}: ${indexed.stderr}`);
    const exported = spawnSync(process.execPath, [CLI, 'dev', 'export', '--workspace', workspace, '--state-dir', state], opts);
    if (exported.status !== 0) throw new Error(`export failed for ${workspace}: ${exported.stderr}`);
    return JSON.parse(exported.stdout);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ SCIP side

/** `[startLine, startCol, endLine, endCol]` from SCIP's 3- or 4-element range (end line may be omitted). */
function scipRange(/** @type {number[]} */ r) {
  return r.length === 3 ? [r[0], r[1], r[0], r[2]] : [r[0], r[1], r[2], r[3]];
}
const startsInside = (/** @type {number[]} */ inner, /** @type {any} */ outer) =>
  (inner[0] > outer.startLine || (inner[0] === outer.startLine && inner[1] >= outer.startCol)) &&
  (inner[0] < outer.endLine || (inner[0] === outer.endLine && inner[1] < outer.endCol));
const span = (/** @type {any} */ r) => (r.endLine - r.startLine) * 100000 + (r.endCol - r.startCol);

/**
 * Per-file symbol lookup over the CIE export: the innermost extracted symbol whose declaration range contains a
 * position, optionally restricted to a name (definition occurrences are matched by name, as CIE's own declaration
 * mapping does). `classOf` maps a constructor to its class.
 */
function symbolIndex(/** @type {any} */ doc) {
  /** @type {Map<string, any[]>} */
  const byFile = new Map();
  /** @type {Map<string, any>} */
  const byFileAndQualified = new Map();
  for (const n of doc.nodes) {
    if (n.kind !== 'symbol') continue;
    const list = byFile.get(n.file) ?? [];
    list.push(n);
    byFile.set(n.file, list);
    byFileAndQualified.set(`${n.file}\u0000${n.symbol.qualifiedName}`, n);
  }
  const innermost = (/** @type {string} */ file, /** @type {number[]} */ pos, /** @type {string | null} */ name) => {
    let best = null;
    for (const n of byFile.get(file) ?? []) {
      if (name !== null && n.name !== name && n.name.replace(/~\d+$/, '') !== name) continue;
      if (!startsInside(pos, n.symbol.range)) continue;
      if (best === null || span(n.symbol.range) < span(best.symbol.range)) best = n;
    }
    return best;
  };
  const classOf = (/** @type {any} */ node) => {
    if (node.symbol.kind !== 'constructor') return node;
    const qn = node.symbol.qualifiedName;
    return byFileAndQualified.get(`${node.file}\u0000${qn.slice(0, qn.lastIndexOf('.'))}`) ?? node;
  };
  return { innermost, classOf };
}

/** The identifier at a range, from the file text. */
function textAt(/** @type {string[]} */ lines, /** @type {number[]} */ r) {
  return r[0] === r[2] ? (lines[r[0]] ?? '').slice(r[1], r[3]) : null;
}

/**
 * Decodes a SCIP index into oracle occurrences. A definition occurrence maps its SCIP symbol to the CIE symbol that
 * declares it; every other occurrence of a mapped symbol becomes `{ from, to }`, `from` being the innermost CIE
 * symbol around it. `attribute` marks a use written as a member access (`x.name`).
 */
async function scipPairs(/** @type {string} */ tools, /** @type {string} */ toolPackage, /** @type {{ file: string, prefix: string }[]} */ indexes, /** @type {string} */ workspace, /** @type {any} */ doc) {
  const { index, documents } = await readIndexes(tools, indexes, workspace);
  const symbols = symbolIndex(doc);
  const linesFor = lineReader(workspace);
  const { definitionOf, constructorsNormalized } = mapDefinitions(documents, symbols, linesFor);
  const { occurrences, unmapped, moduleLevel } = collectOccurrences(documents, definitionOf, symbols, linesFor);
  return {
    tool: `${toolPackage}@${index?.metadata?.toolInfo?.version ?? '?'}`,
    documents: documents.map((/** @type {any} */ d) => /** @type {string} */ (d.relativePath)),
    occurrences,
    definitions: definitionOf.size,
    constructorsNormalized,
    unmappedOccurrences: unmapped,
    moduleLevelOccurrences: moduleLevel,
  };
}

/** Reads the SCIP indexes; documents get workspace-relative '/' paths and only files that exist are kept. */
async function readIndexes(/** @type {string} */ tools, /** @type {{ file: string, prefix: string }[]} */ indexes, /** @type {string} */ workspace) {
  const { IndexSchema } = await import(pathToFileURL(path.join(tools, 'node_modules', '@scip-code', 'scip', 'dist', 'scip_pb.js')).href);
  const { fromBinary } = await import(pathToFileURL(path.join(tools, 'node_modules', '@bufbuild', 'protobuf', 'dist', 'esm', 'index.js')).href);
  const parsed = indexes.map((i) => ({ prefix: i.prefix, index: fromBinary(IndexSchema, readFileSync(i.file)) }));
  // scip-typescript writes OS-native separators in relative_path (backslashes on Windows); CIE paths use '/'. A
  // project index is relative to its own directory: the prefix makes the path relative to the workspace root.
  for (const p of parsed) for (const d of p.index.documents) d.relativePath = `${p.prefix}${d.relativePath.replaceAll('\\', '/')}`;
  const index = parsed[0]?.index;
  const documents = parsed.flatMap((p) => p.index.documents).filter((/** @type {any} */ d) => existsSync(path.join(workspace, d.relativePath)));
  return { index, documents };
}

/** A cached reader of a workspace file's lines (without a BOM). */
function lineReader(/** @type {string} */ workspace) {
  /** @type {Map<string, string[]>} */
  const linesOf = new Map();
  return (/** @type {string} */ file) => {
    let lines = linesOf.get(file);
    if (lines === undefined) {
      lines = readFileSync(path.join(workspace, file), 'utf8').replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
      linesOf.set(file, lines);
    }
    return lines;
  };
}

/** An occurrence of a global (non-local) symbol; `definition` selects definitions or uses. */
const isGlobal = (/** @type {any} */ o, /** @type {boolean} */ definition) => (o.symbolRoles & DEFINITION) !== 0 === definition && o.symbol !== '' && !o.symbol.startsWith('local ');

/** Maps each SCIP symbol to the CIE symbol that declares it (constructors normalized to their class). */
function mapDefinitions(/** @type {any[]} */ documents, /** @type {ReturnType<typeof symbolIndex>} */ symbols, /** @type {(file: string) => string[]} */ linesFor) {
  /** @type {Map<string, string>} */
  const definitionOf = new Map();
  let constructorsNormalized = 0;
  for (const d of documents) {
    for (const o of d.occurrences.filter((/** @type {any} */ x) => isGlobal(x, true))) {
      const r = scipRange(o.range);
      const name = textAt(linesFor(d.relativePath), r);
      const hit = name === null || name === '' ? null : symbols.innermost(d.relativePath, r, name);
      if (hit === null || definitionOf.has(o.symbol)) continue;
      const target = symbols.classOf(hit);
      if (target !== hit) constructorsNormalized++;
      definitionOf.set(o.symbol, target.id);
    }
  }
  return { definitionOf, constructorsNormalized };
}

/** Every use of a mapped symbol as `{ from, to }`; counts the uses that cannot be placed. */
function collectOccurrences(/** @type {any[]} */ documents, /** @type {Map<string, string>} */ definitionOf, /** @type {ReturnType<typeof symbolIndex>} */ symbols, /** @type {(file: string) => string[]} */ linesFor) {
  /** @type {{ from: string, to: string, file: string, range: number[], attribute: boolean }[]} */
  const occurrences = [];
  let unmapped = 0;
  let moduleLevel = 0;
  for (const d of documents) {
    const lines = linesFor(d.relativePath);
    for (const o of d.occurrences.filter((/** @type {any} */ x) => isGlobal(x, false))) {
      const to = definitionOf.get(o.symbol);
      if (to === undefined) {
        unmapped++;
        continue;
      }
      const r = scipRange(o.range);
      const from = symbols.innermost(d.relativePath, r, null);
      if (from === null) {
        moduleLevel++; // a module-level use: no enclosing extracted symbol
        continue;
      }
      const attribute = r[1] > 0 && (lines[r[0]] ?? '')[r[1] - 1] === '.';
      occurrences.push({ from: from.id, to, file: d.relativePath, range: r, attribute });
    }
  }
  return { occurrences, unmapped, moduleLevel };
}

// ------------------------------------------------------------------ comparison

/** Sets of pairs compared; `classify` labels each missing pair (why CIE does not have it). */
function compare(/** @type {Iterable<string>} */ actualIds, /** @type {Iterable<string>} */ expectedIds, /** @type {(pair: string) => string} */ classify = () => 'unclassified') {
  const actual = new Set(actualIds);
  const expected = new Set(expectedIds);
  const matched = [...actual].filter((x) => expected.has(x)).length;
  const missing = sortU16([...expected].filter((x) => !actual.has(x)));
  const extra = sortU16([...actual].filter((x) => !expected.has(x)));
  const count = (/** @type {string[]} */ xs) => Object.fromEntries(Object.entries(Object.groupBy(xs, classify)).map(([k, v]) => [k, v?.length ?? 0]).sort());
  return {
    expected: expected.size,
    actual: actual.size,
    matched,
    precision: actual.size === 0 ? null : round(matched / actual.size),
    recall: expected.size === 0 ? null : round(matched / expected.size),
    missingByCause: count(missing),
    missingSample: missing.slice(0, SAMPLE),
    extraSample: extra.slice(0, SAMPLE),
  };
}

const pair = (/** @type {{ from: string, to: string }} */ e) => `${e.from} -> ${e.to}`;

function cieRelations(/** @type {any} */ doc, /** @type {Set<string>} */ files) {
  const own = (/** @type {any} */ e) => SYMBOL_RELATIONS.has(e.type) && files.has(e.evidence?.path);
  const concrete = (/** @type {any} */ e) => own(e) && !e.from.startsWith('mod:') && !e.to.startsWith('unres:') && e.from !== e.to;
  const all = doc.edges.filter(concrete);
  return {
    pairs: all,
    calls: all.filter((/** @type {any} */ e) => e.type === 'calls'),
    moduleLevel: doc.edges.filter((/** @type {any} */ e) => own(e) && e.from.startsWith('mod:')).length,
    unresolvedCalls: doc.edges.filter((/** @type {any} */ e) => own(e) && e.type === 'calls' && e.to.startsWith('unres:')).length,
    byType: Object.fromEntries(Object.entries(Object.groupBy(all, (/** @type {any} */ e) => e.type)).map(([k, v]) => [k, v?.length ?? 0]).sort()),
  };
}

/** The package directories a root `workspaces` field names (`dir/*` globs and plain directories). */
function workspacePackageDirs(/** @type {string} */ root) {
  let field;
  try {
    field = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).workspaces;
  } catch {
    return [];
  }
  const patterns = Array.isArray(field) ? field : (field?.packages ?? []);
  /** @type {string[]} */
  const dirs = [];
  for (const p of patterns) {
    if (p.endsWith('/*')) {
      const parent = path.join(root, p.slice(0, -2));
      if (existsSync(parent)) for (const e of readdirSync(parent, { withFileTypes: true })) if (e.isDirectory()) dirs.push(path.join(p.slice(0, -2), e.name));
    } else dirs.push(p);
  }
  return dirs.filter((d) => existsSync(path.join(root, d, 'package.json')));
}

/**
 * A scratch copy of the workspace (no .git, node_modules, dist or .cie), so the indexers never write into it. With
 * `link`, every workspace package is also linked under node_modules, as `npm install` would, so the TypeScript
 * compiler resolves imports between packages the way it does in a real checkout. Nothing is installed from the
 * network, and the original workspace is never touched.
 */
function linkedCopy(/** @type {string} */ workspace, /** @type {string} */ into, /** @type {boolean} */ link) {
  const skip = new Set(['.git', 'node_modules', 'dist', '.cie']);
  const copy = mkdtempSync(path.join(into, 'workspace-copy-'));
  cpSync(workspace, copy, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });
  for (const dir of link ? workspacePackageDirs(copy) : []) {
    const name = JSON.parse(readFileSync(path.join(copy, dir, 'package.json'), 'utf8')).name;
    if (typeof name !== 'string') continue;
    const link = path.join(copy, 'node_modules', ...name.split('/'));
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(path.join(copy, dir), link, 'junction');
  }
  return copy;
}

/**
 * Runs the indexer once per project directory of the scratch copy.
 * @param {{ id: string, language: 'ts' | 'py', scratch: string, projects?: string[] }} job
 * @returns {{ indexes: { file: string, prefix: string }[] } | { error: string }}
 */
function runIndexers(job, /** @type {string} */ entry, /** @type {string} */ root) {
  /** @type {{ file: string, prefix: string }[]} */
  const indexes = [];
  for (const project of job.projects ?? ['']) {
    const cwd = path.join(root, project);
    const indexFile = path.join(job.scratch, `${job.id}-${indexes.length}.scip`);
    const flags = job.language === 'ts' ? (existsSync(path.join(cwd, 'tsconfig.json')) ? [] : ['--infer-tsconfig']) : ['--project-name', job.id, '--project-version', '0'];
    const run = spawnSync(process.execPath, [entry, 'index', '--cwd', cwd, '--output', indexFile, ...flags], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 512, timeout: 20 * 60_000 });
    if (run.status !== 0 || !existsSync(indexFile)) return { error: `indexer failed on "${project}" (status ${run.status}): ${(run.stderr || run.stdout || '').slice(-600)}` };
    indexes.push({ file: indexFile, prefix: project === '' ? '' : `${project.replaceAll('\\', '/')}/` });
  }
  return { indexes };
}

/**
 * @param {{ id: string, workspace: string, language: 'ts' | 'py', tools: string, scratch: string, projects?: string[], linkWorkspaces?: boolean }} job
 */
async function reportOne(job) {
  const toolPackage = job.language === 'ts' ? '@sourcegraph/scip-typescript' : '@sourcegraph/scip-python';
  // The indexers are run through node directly (no shell): workspace paths contain spaces and a shell would split them.
  const entry = path.join(job.tools, 'node_modules', '@sourcegraph', job.language === 'ts' ? 'scip-typescript/dist/src/main.js' : 'scip-python/index.js');
  // Always a scratch copy: `scip-typescript --infer-tsconfig` writes a tsconfig.json into the directory it indexes.
  const root = linkedCopy(job.workspace, job.scratch, job.linkWorkspaces === true);
  const started = Date.now();
  const ran = runIndexers(job, entry, root);
  if ('error' in ran) return { id: job.id, language: job.language, error: ran.error };
  const indexes = ran.indexes;
  const seconds = round((Date.now() - started) / 1000);
  const doc = exportOf(job.workspace);
  const languages = job.language === 'ts' ? ['ts', 'tsx', 'js'] : ['py'];
  const cieFiles = new Set(doc.nodes.filter((/** @type {any} */ n) => n.kind === 'symbol' && languages.includes(n.language)).map((/** @type {any} */ n) => n.file));
  const scip = await scipPairs(job.tools, toolPackage, indexes, job.workspace, doc);
  // Both sides are compared on the files the oracle indexed and CIE extracted symbols from.
  const common = new Set(scip.documents.filter((/** @type {string} */ f) => cieFiles.has(f)));
  const cie = cieRelations(doc, common);
  const oracle = scip.occurrences.filter((o) => common.has(o.file) && o.from !== o.to);
  /** @type {Map<string, boolean>} pair -> every occurrence of it is a member access */
  const memberOnly = new Map();
  for (const o of oracle) memberOnly.set(pair(o), (memberOnly.get(pair(o)) ?? true) && o.attribute);
  const cause = (/** @type {string} */ p) => (memberOnly.get(p) === true ? 'member access (needs the receiver type)' : 'plain name');
  const references = compare(cie.pairs.map(pair), memberOnly.keys(), cause);
  // Lenient view: a symbol is its id without kind and overload suffix. SCIP gives one symbol to merged declarations
  // (`const $ZodType` + `interface $ZodType`) and to overload sets; CIE keeps one node per declaration.
  const loose = (/** @type {string} */ id) => id.replace(/\([a-z]+\)(~\d+)?$/, '');
  const loosePair = (/** @type {string} */ p) => p.split(' -> ').map(loose).join(' -> ');
  const referencesByName = compare(new Set(cie.pairs.map(pair).map(loosePair)), new Set([...memberOnly.keys()].map(loosePair)), () => 'unclassified');
  referencesByName.missingSample = referencesByName.missingSample.slice(0, 0);
  referencesByName.extraSample = referencesByName.extraSample.slice(0, 0);
  // Calls: precision only. A CIE call site counts as confirmed when SCIP has an occurrence of the same target at
  // the same starting position.
  const scipAt = new Set(scip.occurrences.map((o) => `${o.file}:${o.range[0]}:${o.range[1]}:${o.to}`));
  const callSites = cie.calls.map((/** @type {any} */ e) => `${e.evidence.path}:${e.evidence.range.startLine}:${e.evidence.range.startCol}:${e.to}`);
  const confirmed = callSites.filter((s) => scipAt.has(s)).length;
  return {
    id: job.id,
    language: job.language,
    tool: scip.tool,
    toolSeconds: seconds,
    files: { cieWithSymbols: cieFiles.size, oracleIndexed: scip.documents.length, compared: common.size },
    scip: { mappedDefinitions: scip.definitions, constructorsNormalizedToClass: scip.constructorsNormalized, occurrencePairs: oracle.length, unmappedOccurrences: scip.unmappedOccurrences, moduleLevelOccurrencesExcluded: scip.moduleLevelOccurrences },
    cie: { relationPairs: cie.pairs.length, byType: cie.byType, callSites: cie.calls.length, moduleLevelEdgesExcluded: cie.moduleLevel, unresolvedCalls: cie.unresolvedCalls },
    references,
    referencesByName: { note: 'same comparison with symbol ids reduced to file+name (no kind, no overload suffix)', ...referencesByName },
    calls: { callSites: callSites.length, confirmedByAnOracleOccurrence: confirmed, precision: callSites.length === 0 ? null : round(confirmed / callSites.length), recall: 'not measurable: SCIP has no call role' },
  };
}

function git(/** @type {string[]} */ args) {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Whether the scratch scip-python carries the Windows path-separator patch (see the header). */
function scipPythonPatched(/** @type {string} */ tools) {
  const file = path.join(tools, 'node_modules', '@sourcegraph', 'scip-python', 'dist', 'scip-python.js');
  return existsSync(`${file}.orig`) ? readFileSync(file, 'utf8') !== readFileSync(`${file}.orig`, 'utf8') : false;
}

async function main() {
  const { values } = parseArgs({ options: { tools: { type: 'string' }, jobs: { type: 'string' }, out: { type: 'string' }, sample: { type: 'string' } } });
  if (values.tools === undefined) throw new Error('--tools <dir> is required (where the SCIP indexers are installed)');
  if (values.sample !== undefined) SAMPLE = Number(values.sample);
  const tools = path.resolve(values.tools);
  const scratch = mkdtempSync(path.join(tmpdir(), 'cie-scipq-idx-'));
  /** @type {any[]} */
  const jobs = [];
  if (values.jobs === undefined) {
    for (const [id, language] of [['ts-basic', 'ts'], ['ts-relations', 'ts'], ['js-mixed', 'ts'], ['py-basic', 'py'], ['py-src-layout', 'py'], ['py-relations', 'py']]) {
      jobs.push({ id, workspace: path.join(REPO, 'fixtures', id), language, tools, scratch });
    }
    // A workspaces monorepo: each package is its own TypeScript project, and the packages are linked as npm would.
    jobs.push({ id: 'ts-monorepo', workspace: path.join(REPO, 'fixtures', 'ts-monorepo'), language: 'ts', tools, scratch, projects: ['packages/app', 'packages/core'], linkWorkspaces: true });
  } else {
    for (const job of JSON.parse(readFileSync(path.resolve(values.jobs), 'utf8'))) jobs.push({ ...job, workspace: path.resolve(job.workspace), tools, scratch });
  }
  try {
    const entries = [];
    for (const job of jobs) {
      const e = /** @type {any} */ (await reportOne(job));
      entries.push(e);
      console.log(e.error ? `${e.id}: ${e.error}` : `${e.id} (${e.tool}, ${e.files.compared} files): ${e.references.matched}/${e.references.expected} oracle pairs found (R ${e.references.recall}), ${e.references.matched}/${e.references.actual} CIE pairs confirmed (P ${e.references.precision}); calls at oracle positions ${e.calls.confirmedByAnOracleOccurrence}/${e.calls.callSites}`);
    }
    const commit = git(['rev-parse', 'HEAD']);
    const out = values.out ?? path.join(REPO, 'benchmarks', 'results', `${new Date().toISOString().slice(0, 10)}-${(commit ?? 'nocommit').slice(0, 8)}-scip-quality.json`);
    const doc = { format: 'cie-scip-quality/1', createdAt: new Date().toISOString(), cie: { commit, dirty: (git(['status', '--porcelain']) ?? '') !== '' }, tools: { scipPythonWindowsPatch: scipPythonPatched(tools) }, entries };
    writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
    console.log(`wrote ${path.relative(REPO, out)}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
