# Phase 03 Sign-off: Knowledge Graph and Provenance

- **Status:** **Accepted** by the project owner on 2026-11-30. CI was green on all six jobs for the closing commit `2bca96e`, read from the GitHub Actions API. `main` is fast-forwarded per the branch workflow (IMPLEMENTATION_ROADMAP). The owner also decided that CIE will index files that git tracks even when a gitignore pattern matches them (Phase 04, P04-01).
- **Branch:** `phase-03` (from `main` at `45acf3d`)
- **Checklist:** [`governance/phase_03_checklist.yaml`](../../governance/phase_03_checklist.yaml), all 16 items done.
- **Quality and benchmarks:** [`PHASE_03_QUALITY_REPORT.md`](PHASE_03_QUALITY_REPORT.md)

> **Before:** the code graph held symbols, imports and structure edges.
> **After:** it also holds references, calls, type relations and heritage edges with honest precision (TS/JS at L3 through the TypeScript compiler, Python at L2). A RelationType registry validates every edge at publish. Knowledge claims and evidence have a domain model, a verifier capability token, storage and export. Bounded traversal (`deps`, `refs`, `impact`, `neighbors`) answers from a read model with checked query plans. The export format is `cie-export/3`.

## Phase gate

- [x] **Every Phase 03 invariant has a passing test:** KG-002, KG-003, KG-004, PV-001, PV-002, PV-003. AI-002 is covered by `pv-002.spec.ts` and FF-BND-005/005b. Its own test file is due in Phase 07.
- [x] **Fitness functions activated:** FF-PRF-004 (query plans for every graph and search statement), FF-BND-005 and FF-BND-005b (the verifier token), and the three split FF-BND-002c rules.
- [x] **Ratchets:** ESLint `complexity` (15) and `max-lines` are errors. Export counts per module may not grow (`governance/export-baseline.json`). Context size is reported (`governance/context-size.json`, threshold 15, report only).
- [x] **Reference and call quality** against SCIP indexers, and **benchmarks re-run** without thresholds: P03-15 and the quality report.
- [x] **CI green** on `c9d0834` (P03-15, all six jobs, read from the Actions API) and on every earlier Phase 03 commit, as reported by the owner. CI on the closing commit is recorded in the acceptance commit.

## Commits

| Commit | Content |
|---|---|
| `ddffd88` | P03-01 and P03-03: a Program per project, exact `imports_symbol` through the checker |
| `c6244ad` | P03-02: SY-003 at publish, `file.line_count` (schema v5) |
| `0a28499` | P03-04: RelationType registry, KG-002, FF-BND-002c split |
| `c15380f` | P03-05: KnowledgeClaim, evidence, ClaimVerifier token |
| `a1b48d7` | P03-06: StalenessEvaluator and `applyFreshness` |
| `9a56ae9` | P03-07: lang-ts references, calls, extends, implements, references_type at L3 (schema v6) |
| `17f825e` | P03-08: Python references and calls at L2 |
| `f7fd2c8` | P03-09: schema v7 (`relation_type`, `claim`, `evidence`), KG-003 backing check |
| `0fdda19` | P03-10: GraphReadModel, bounded traversal, CLI `deps`, `refs`, `impact`, `neighbors` |
| `a153379` | P03-11: FF-PRF-004, two traversal defects fixed |
| `3fb547f` | P03-12 and P03-13: invariant gate, complexity and size ratchets |
| `3662a2b` | P03-14: `cie-export/3` with claims and evidence, claim storage path |
| `c9d0834` | P03-15: SCIP comparison, benchmark re-run |
| `2bca96e` | Closing commit: this sign-off, the Phase 04 checklist, `phase.yaml` to 4 |
| *acceptance commit* | The status change only |

## Components delivered

- **Core (still pure, no npm or `node:` imports):**
  - `knowledge/domain`: `relation-type.ts` (22 types, endpoint signatures, allowed statuses, occurrence flag), `provenance.ts`, `claim.ts`, `claim-record.ts`, and the StalenessEvaluator.
  - `knowledge/application/ports.ts`: `ClaimWriter`, `ClaimReader`.
  - `verification/claim-verifier.ts`, published only as the `@cie/core/verification` subpath.
  - `query/domain/traversal.ts` (caps: depth 10, limit 1000) and the graph query use cases.
  - Synchronization: span sampling (`span-check.ts`), `relation edges` with SY-006 applied at construction.
- **Adapters:**
  - `lang-ts`: a type-checked Program per project over the snapshot-only host, with the pinned compiler's bundled lib files; `bindings.ts`; relation extraction at L3.
  - `treesitter`: free-name occurrences for Python (`python-scopes.ts`).
  - `lang-python`: `relations.ts` binds occurrences against module scope and the import map.
  - `sqlite`: schema v7, `claim-store.ts`, `graph-read.ts`, `GRAPH_STATEMENTS`.
- **Runtime and CLI:** `dev deps|refs|impact|neighbors`, `dev export` as `cie-export/3`, `serializeExport` exported from `@cie/runtime`.
- **Tooling:** `scripts/quality/scip.mjs`, `scripts/count-exports.mjs`, `scripts/report-context-size.mjs`.
- **Fixtures:** golden fixtures `ts-relations` and `py-relations`.

## Decisions taken in this phase

| Decision | Reason | Where |
|---|---|---|
| Programs load the pinned compiler's bundled lib files (owner chose option A) | Type resolution of lib types is part of exact binding; `noLib` would leave `Promise`, `Array` and others unresolved | ADR-0016 |
| `cie-export/3` adds `claims[]` and `evidence[]` (owner decision) | A claim without its evidence in the export cannot be audited from the file alone | EXPORT_FORMAT.md O5, O6, S1 to S3 |
| Only `calls` is occurrence-based; the other relations are one edge per (from, to) with `attrs.occurrences` | Keeps the graph small and the edge identity stable | KNOWLEDGE_GRAPH_DESIGN section 3 |
| KNOWLEDGE_GRAPH_DESIGN section 3 corrected: there is no `file` node kind; `imports_symbol` may target `unresolved`; `references`, `references_type`, `calls` may start at a `module` | The registry and the data disagreed with the table | `relation-type.ts` |
| `ClaimVerifier` is published only as `@cie/core/verification`, confined by FF-BND-005 and 005b; a stale verified claim returns to current only through it | PV-001 and PV-002 need a capability that cannot be forged or imported by accident | DEPENDENCY_RULES C8 |
| Python occurrences are extracted by tree-sitter and bound by `lang-python`; Python declares `references` at L1 and the binding is L2 | A design that parsed inside lang-python was refused by FF-DEP-008b | P03-08 |
| Traversal bounds work as well as output: `exploreBudget(limit)` inside the recursive CTE, and a node is listed once at its shallowest depth | The first version bounded only the output, and listed a node several times | `graph-read.ts` |
| Graph reads go through exported statements checked by `EXPLAIN QUERY PLAN` | A new scan or temp B-tree shows up as a failing test | FF-PRF-004 |
| Calls are scored for precision only against SCIP, and relations are compared as their union | SCIP has no call role and does not separate reference kinds | PHASE_03_QUALITY_REPORT |

## Problems found by our own checks (and fixed)

- **Traversal work was unbounded (P03-11).** The depth cap and the limit applied to the returned rows, while the recursive query explored the whole reachable graph. A budget inside the CTE now bounds the work, and `truncated` is reported when it runs out. The same review found that a node could appear several times.
- **The FF-BND-002c rule was wrong (P03-04).** It forbade `knowledge` to depend on `code-intelligence`, which the architecture allows. It is now three rules with a violation fixture each.
- **The section 3 relation table was wrong in three places (P03-04),** found when the registry was tested against every golden edge.
- **A first Python design broke a dependency rule (P03-08)** and was split into extraction and binding.
- **Process error:** a PowerShell command that spliced a temp file into a script was blocked by a hook. Edits are now made with full-file writes or targeted replacements.
- **Process error:** the SCIP indexers wrote untracked `tsconfig.json` files into two fixtures (`--infer-tsconfig`). They were deleted, and the indexers now always run on a scratch copy.
- **Process error:** a first benchmark pass ran with the tree dirty (the new script was untracked). It was discarded and re-run with the script moved out of the tree.

## Quality (details in the quality report)

| Workspace | Relation pairs found by SCIP that CIE has (recall) | CIE pairs the oracle confirms (precision) | Call sites confirmed |
|---|---|---|---|
| TS/JS golden fixtures | 1 | 1 | all |
| Python golden fixtures | 0.5 to 1 | 1 (0.5 on `py-src-layout`, an oracle limit) | all but 1 |
| Zod | 0.611 (0.685 by name) | 0.978 | 3728/4311 |
| CodeForge-v2 | 0.776 | 0.979 | 1956/1962 |
| Requests | 0.476 | 0.979 | 160/167 |

Call recall is not measurable, because SCIP has no call role. The `scip-python@0.6.8` indexer needed a one-expression patch in a scratch copy to start on Windows (disclosed in the report and EVIDENCE E-36).

## Benchmarks (clean commit `3662a2b`, B-02 warm full index, in-process median)

| Fixture | Phase 02 | Phase 03 | Peak RSS | index.db |
|---|---|---|---|---|
| Zod | 3.9 s | 13.2 s | 236 to 881 MB | 21 to 52 MB |
| CodeForge-v2 | 3.4 s | 9.0 s | 211 to 505 MB | 22 to 39 MB |
| Requests | 0.65 s | 1.0 s | 128 to 153 MB | 3.6 to 4.5 MB |

Every scenario is deterministic over the export bytes. Free RAM was 1.5 to 1.8 GB (lower than in Phase 02), so these numbers may include memory pressure. No thresholds (NFR-066). The added cost sits in the staged phase (Programs, relation resolution, staging of about four times as many edges). It was not attributed further, because no CPU profile was obtained.

## Honest self-review

- **No claim producer exists.** Claims, evidence, the verifier, storage and export are in place, and every golden exports empty `claims` and `evidence`. The first producers are user assertions (Phase 04) and inference (Phase 07). The domain has been exercised only through tests that build claims by hand.
- **The PV-001 publish check is missing.** PV-001 is enforced at the domain level (the token and `qualifyingEvidence`), and KG-001, KG-002 and PV-003 for claims are checked at publish. A store row marked verified without qualifying evidence would not be refused by the validator. This is harmless while nothing writes claims, and it must be added with the first producer.
- **Gitignore rules are applied to files that git tracks.** This leaves out files such as `packages/zod/package.json` and breaks package self-references (3737 unresolved calls on Zod, 347 without the rule). It is a Phase 01 manifest decision, not a Phase 03 defect, and is listed below as an owner decision.
- **lang-ts has two known relation gaps:** property uses on union types, and object-literal keys typed by a declared type.
- **Python is heuristic:** aliased imports (`from X import a as b`), attribute calls and calls of local functions are not bound.
- **The SCIP comparison is not a complete oracle.** It cannot score call recall, it excludes module-level code and files the oracle did not index, and some of its answers are the weaker ones (it binds a re-exported alias to the alias, CIE to the origin). Precision and recall are reported with these scopes.
- **Memory:** peak RSS on Zod is about 0.9 GB, driven by the Programs. No limit is set, and the Phase 04 baseline discussion should look at it.
- **Three modules exceed the export-count limit** and are baselined, with no growth allowed: `provenance.ts` (20), `traversal.ts` (18), `capability.ts` (17).
- **The agent had no CI access in earlier phases.** In this phase the agent reads the public Actions API for commits pushed to this public repository, and the owner remains the approver.

## Deferred (explicitly out of scope, or carried into Phase 04)

- **Owner decision:** whether the manifest should index files that git tracks even when a gitignore pattern matches them (affects P01 manifest rules; proposed as the first Phase 04 item).
- The PV-001 publish check, with the first claim producer (Phase 04 for user assertions, Phase 07 for inference).
- Property uses on union types, and object-literal key references (lang-ts); Python aliased imports, attribute calls and local calls.
- AI-002's own test file (Phase 07).
- Attribution of the Phase 03 indexing cost, and any performance target (Phase 05 baselines).
- The three baselined export-count modules (reduce them when touched).
- Cross-OS benchmark runs: the benchmarks were measured on Windows only. The goldens are byte-identical on Windows and Linux in CI.
- `npm audit`: the same dev-only chain as in earlier phases; nothing is shipped.

## Test progression

| Point | Tests |
|---|---|
| Phase 02 exit | 460 plus 1 skipped (52 spec files) |
| Phase 03 exit | 643 plus 1 skipped locally on Windows (64 spec files) |
