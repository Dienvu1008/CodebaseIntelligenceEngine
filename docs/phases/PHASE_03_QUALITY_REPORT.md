# Phase 03 quality report (P03-15)

This report measures the Phase 03 relations (`references`, `references_type`, `calls`, `extends`, `implements`) against SCIP indexers and re-runs the benchmarks. It records numbers and causes. It sets no thresholds (NFR-066) and nothing in it runs in required CI.

Raw results are in `benchmarks/results/`:

- `2026-11-30-3662a2b3-scip-quality.json`: Zod, Zod with one ignore rule removed, Requests, CodeForge-v2.
- `2026-11-30-3662a2b3-scip-quality-golden.json`: the golden fixtures that have relations.
- `2026-11-30-3662a2b3-b4176ed995b4-{zod,requests,codeforge-v2,codeforge-v2-worktree}.json`: benchmarks (clean tree, commit `3662a2b`).

The SCIP files carry `dirty: true` because `scripts/quality/scip.mjs` was not yet committed when they were produced. The benchmark files were produced with that script moved out of the tree, so they are clean.

## 1. Method

- Oracle: `@sourcegraph/scip-typescript@0.6.2` and `@sourcegraph/scip-python@0.6.8`, installed with `--ignore-scripts` into a scratch directory outside the repository. The indexers run on a scratch copy of each workspace because `--infer-tsconfig` writes into the directory it indexes.
- **Disclosure: scip-python 0.6.8 does not start on Windows.** It builds `new RegExp(path.sep, "g")`, and a lone backslash is an invalid pattern. The scratch copy of `dist/scip-python.js` was patched to escape that one expression. Nothing else was changed. The result files record `tools.scipPythonWindowsPatch: true`. The TypeScript indexer was not patched.
- SCIP has no call role and does not separate a reference from a call, a type use or a heritage clause. The CIE side is therefore the union of the five relation types, compared as (from, to) symbol pairs.
  - Recall (R) is the share of oracle pairs that CIE also has.
  - Precision (P) is the share of CIE pairs that the oracle confirms.
  - Calls are scored for precision only: a CIE call site counts when an oracle occurrence has the same position and target. Call recall cannot be measured.
- Both sides are restricted to files the oracle indexed and CIE extracted symbols from. Module-level CIE edges and SCIP occurrences outside every extracted symbol are excluded and counted. A constructor target is normalized to its class. Self-pairs are excluded.
- `referencesByName` repeats the comparison with symbol ids reduced to file and name, because SCIP gives one symbol to merged declarations (`const X` plus `interface X`) and to overload sets, while CIE keeps one node per declaration.

## 2. Results

Golden fixtures (all indexed by both sides):

| Fixture | Oracle pairs found | CIE pairs confirmed | Call sites confirmed |
|---|---|---|---|
| ts-basic | 23/23 | 23/23 | 6/6 |
| ts-relations | 11/11 | 11/11 | 5/5 |
| js-mixed | 4/4 | 4/4 | 1/1 |
| ts-monorepo | 6/6 | 6/6 | 4/4 |
| py-basic | 2/4 | 2/2 | 2/2 |
| py-src-layout | 1/1 | 1/2 | 1/2 |
| py-relations | 10/16 | 10/10 | 5/5 |

Real repositories:

| Repository | Files compared | R (by id) | R (by name) | P (by id) | Call sites confirmed | Unresolved call edges |
|---|---|---|---|---|---|---|
| Zod `packages/zod` | 248 of 423 | 0.611 | 0.685 | 0.978 | 3728/4311 | 3737 |
| Zod, `**/package.json` ignore rule removed | 248 of 423 | 0.636 | 0.717 | 0.934 | 4211/5252 | 347 |
| CodeForge-v2 (4 projects) | 356 of 446 | 0.776 | 0.776 | 0.979 | 1956/1962 | 2274 |
| Requests | 17 of 32 | 0.476 | 0.477 | 0.979 | 160/167 | 0 |

Files not compared are files the oracle did not index (outside the chosen projects, or excluded by their configuration) or in which CIE extracted no symbols.

Missing pairs by cause (the char before the use is `.` for a member access):

| Repository | Member access | Plain name |
|---|---|---|
| Zod | 3514 | 5174 |
| CodeForge-v2 | 143 | 1692 |
| Requests | 404 | 54 |

## 3. What the misses and extras are

Found by hand-sampling the missing and extra lists, as in Phase 02.

1. **Tracked files that `.gitignore` matches are not indexed (a CIE defect, not fixed here).** `packages/zod/.gitignore` contains `**/package.json`, yet `packages/zod/package.json` is tracked by git. CIE skips it, so the package name `zod` is never registered and `import { z } from "zod/v3"` (a package self-reference) resolves to the external package `ext:npm:zod`. Every call through `z` in Zod's tests and benchmarks becomes unresolved. Removing that one line in a scratch copy cut unresolved calls from 3737 to 347 and raised call sites from 4311 to 5252. Git's own rule is that ignore patterns do not apply to tracked files. Following it needs the git index, which touches the Phase 01 manifest rules. Left for an owner decision (see the sign-off).
2. **Property uses on union types.** SCIP reports a use of `issue.code` for every member of the union that has a `code` property. CIE reports none of them. About 2100 of Zod's missing pairs target a `.code` property.
3. **Object-literal keys typed by a declared type.** A literal `{ status: "dirty", value }` returned from `DIRTY(): DIRTY<T>` references `DIRTY.status` and `DIRTY.value` in SCIP. CIE has no edge for a property key. The first CodeForge-v2 misses in the sorted list are of this kind (`CheckpointService.capture -> Checkpoint.sessionId`, and similar); the full share was not counted.
4. **Merged declarations.** `$ZodType` and `$constructor` are each a value and an interface. SCIP uses one symbol. This accounts for the gap between the by-id and by-name recall for Zod (0.611 to 0.685). It is a difference in node granularity, not a missing relation.
5. **Python member access.** Requests' 404 member-access misses are `self.attr` and `obj.attr` uses. The Python resolver has no type information (L2). The extractor and resolver also do not bind aliased imports (`from X import a as b`) or calls of local functions. These gaps were already listed in P03-08.
6. **Extras that are CIE answers the oracle does not give.**
   - A call to a re-exported alias (`z.string()`, with `export { stringType as string }`) is bound by CIE to the original `stringType`. SCIP binds it to the alias symbol, which has no definition CIE can map.
   - A parameter property (`constructor(private deps: D)`) is attributed by CIE to the class, and by SCIP to the constructor.
   - In Python, 9 of Requests' pairs are CIE-only (for example `HTTPAdapter.send -> ConnectionError`). They were not analysed one by one.
   - `py-src-layout`: scip-python does not resolve the `src` root, so CIE's `test_run -> run` is unconfirmed through an oracle limit.
7. **Overload choice.** `flatten(method)~1` against `~3` differs between the sides for the same call in a few places.

Items 2 and 3 are real relation gaps in lang-ts. They are not Phase 03 acceptance items (the checklist asks for the measurement). They are recorded as deferred.

## 4. Benchmarks

Machine: i5-12400F, 16 GB, Node 24.15.0, win32. Ollama was not running. Free memory was 1.5 to 1.8 GB, lower than in Phase 02, so memory pressure may add noise to the Phase 03 numbers. All four fixtures are deterministic in every scenario (export bytes identical).

B-02 (warm full index, median of the measured runs, in-process milliseconds):

| Fixture | Phase 02 | Phase 03 | Peak RSS (MB) P02 to P03 | index.db (MB) P02 to P03 | Edges P02 to P03 |
|---|---|---|---|---|---|
| Requests | 650 | 1015 | 128 to 153 | 3.6 to 4.5 | 1846 to 2884 |
| Zod | 3948 | 13169 | 236 to 881 | 20.6 to 52.0 | 11348 to 43234 |
| CodeForge-v2 | 3425 | 8959 | 211 to 505 | 21.6 to 39.2 | 10343 to 26782 |
| CodeForge-v2 worktree | 3730 | 15503 | 215 to 585 | 22.3 to 51.6 | 10671 to 36123 |

Most of the added time is in the staged phase (Zod 2915 ms to 10923 ms, CodeForge-v2 2475 ms to 7152 ms). That phase contains the per-project TypeScript Programs and the relation resolution, then staging. The benchmark does not split it further, and a CPU profile was not obtained, so the share of each part is not known. Two changes in Phase 03 are the likely contributors: a type-checked Program per project with the bundled lib files (P03-01, P03-07, option A), and about four times as many edges to stage. Publish also grew (Zod 255 ms to 1221 ms), which fits the larger graph and the Phase 03 publish checks.

Phase 03 also moves the dominant memory cost from tens of MB to about 0.9 GB on Zod. There is no threshold on this (NFR-066). It is recorded for the Phase 04 baseline discussion.

B-01, B-10 and B-11 medians are in the result files. The cv is 0.06 to 0.27 for most, and 0.70 for Requests B-02 (a 1 s run).

## 5. Reproduction

```
node scripts/quality/scip.mjs --tools <scratch tools dir>                       # golden fixtures
node scripts/quality/scip.mjs --tools <dir> --jobs <jobs.json> --out <file>     # real repositories
node scripts/bench/run.mjs --fixture <zod|requests|codeforge-v2|codeforge-v2-worktree> --note "..."
```

`--jobs` takes a JSON array of `{ id, workspace, language, projects?, linkWorkspaces? }`. The jobs used here: Zod `projects: ["packages/zod"]`; CodeForge-v2 `projects: ["packages/agent-core", "packages/infrastructure", "packages/testing", "tests"]` with `linkWorkspaces: true`; Requests as a plain Python workspace.
