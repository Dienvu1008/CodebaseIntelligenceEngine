# Phase 05 profile report (P05-01)

This report attributes two changes on Zod, and does so before any Phase 05 baseline is set: the indexing time that grew in Phase 03 (about 3.9 s to 13 s warm), and the peak memory that grew in Phase 04 (about 880 MB to 1.2 to 1.5 GB). It records measurements and what they show. It sets no thresholds (NFR-066) and changes no code.

Raw numbers: `benchmarks/results/2026-12-30-cfdc9e95-zod-profile.json`. Tools, both new: `scripts/bench/cpu-summary.mjs` (a V8 CPU profile as self time by bucket, inclusive time of CIE stages, and a per-function drill-down) and `scripts/bench/gc-summary.mjs` (heap size per stage from `--trace-gc`). Machine: i5-12400F, 16 GB, Windows, Node 24.15.0, Ollama off, about 2 GB free.

## 1. Where the time goes

A full index of Zod at commit `cfdc9e9` under `node --cpu-prof`: 25.5 s wall, 23.7 s of sampled CPU. A profiled run is slower than an unprofiled one (about 16 to 23 s), so read the shares, not the seconds.

| Self time by what was running | Share |
|---|---|
| TypeScript compiler | 38.4% |
| `adapters/sqlite/graph-store.js` | 19.5% |
| idle (waiting) | 11.0% |
| SQLite binding (`transaction` wrapper, `close`, `pragma`) | 7.8% |
| other code and dependencies | 5.7% |
| garbage collector | 4.2% |
| native builtins | 4.1% |
| Node internals | 2.6% |
| tree-sitter (WebAssembly runtime) | 1.1% |

| Stage, inclusive (outermost call) | Time |
|---|---|
| `resolve` (type-checked Programs and relations) | 9.55 s |
| `stageGraph` | 4.30 s |
| `extractFile` (tree-sitter, all files) | 1.69 s |
| `publish` (it validates again inside its transaction) | 1.05 s |
| `validate` | 0.99 s |
| `verifySpans` | 0.09 s |

What this shows:

- **The compiler is the largest single cost.** `createProgram` is 1.8 s of the 9.55 s in `resolve` and `getTypeChecker` 0.56 s; the rest is type checking inside the resolver. The hottest functions are the compiler's own type instantiation and relation checks, each under 1% of the total: the cost is spread over many functions, with no single hotspot.
- **`stageGraph` is the second.** Its time sits in `stageGraphEdges` (2.1 s self), plus the node-key lookup it calls (0.39 s). The V8 profiler attributes the time of a native SQLite call to the JavaScript function that made it, so this is mostly statement execution: 63,176 edges, each with two key lookups and one insert. The validator's per-rule queries (attribution, endpoint, relation type, duplicate, evidence) add about 1.7 s between them in `validate` and again in `publish`.
- **Extraction is small** (1.7 s for 523 files, about 3 ms per file), as in Phase 02.
- **11% of the samples are idle.** Not attributed: the profile does not say what the process waited for.

The profile is of the current build. The Phase 03 jump (staged phase 2.9 s to 10.9 s in the P03 benchmarks) is therefore explained by the two stages above, `resolve` and `stageGraph`, which Phase 03 introduced or enlarged: type-checked Programs, and about four times as many edges. That is an inference from the stage names and sizes, not a profile of the Phase 03 build.

## 2. Where the memory goes

`node --trace-gc`, heap per stage window of one run (peak RSS 1460 MB):

| Stage | Peak heap used | Live after a full GC |
|---|---|---|
| enumerate | 12 MB | 8 MB |
| extract | 48 MB | 13 MB |
| **resolve** | **1,112 MB** | **504 MB** |
| stage | 1,248 MB | not measured (no full GC in the window) |
| publish | 302 MB | 213 MB |

- **The peak is in `resolve`.** The type-checked Programs hold the memory, and they are built and dropped one at a time, so the peak is that of the largest Program plus garbage not yet collected.
- **A large part of the peak is collectable garbage.** After full collections the heap is 504 MB; the peak is 1.1 to 1.2 GB. With `--max-old-space-size=900` the run still completed, with peak RSS 1,028 MB against 1,177 MB uncapped and about 10% more wall time. At 700 MB and below it ran out of memory. So the real working set of the largest Program lies between 504 and about 800 MB, and the rest of the peak depends on when V8 chooses to collect. That also explains the two clusters seen in the Phase 04 benchmark samples (about 1,290 MB and about 1,480 MB) against Phase 03's tight 855 to 898 MB.

## 3. What caused the Phase 04 rise

The same build, the same Zod files, with one difference: whether `packages/zod/package.json` is indexed (P04-01, ADR-0017). The "old behaviour" run is a copy of Zod without `.git`, where no tracked-file rule applies.

| Run | Files | Time | Peak RSS |
|---|---|---|---|
| tracked-file rule applies (current behaviour), 3 runs | 742 | 22.3 to 22.8 s | 1,186 to 1,391 MB |
| old behaviour, 3 runs | 741 | 16.0 to 16.8 s | 868 to 886 MB |

**The memory and time rise comes from P04-01.** With `package.json` indexed, the package is registered, `import ... from "zod/v3"` and `"zod/v4"` resolve to Zod's own source, and the type checker follows them. Before, those imports were `ext:npm:zod`, typed as `any` and nearly free. The same change removed 3,390 unresolved calls and added about 20,000 edges, so the cost is the price of the correct answer. What was not measured is which TypeScript project of the repository carries most of the added memory; the profile does not break `resolve` down by project.

## 4. Options, not decisions

Nothing was changed. The measurements point to these candidates, ordered by measured share, for the owner to decide; each would change the baselines, so each belongs before the Phase 05 baselines or not at all:

1. **Fewer SQLite statements while staging edges** (cache the node keys of the staged graph instead of looking each one up): aimed at the 2.1 s in `stageGraphEdges` and the 0.39 s in the lookup. Gain not measured.
2. **Validate once instead of twice** (`validate` then again inside `publish`): at most the 1.0 s that `publish` spends. Whether the second check is needed is a design question (ADR-0015 says publish re-validates so that no gap exists between check and swap).
3. **A heap policy for the long-lived runtime** (Phase 06): the cap experiment shows the process works within a smaller heap at a cost in time. For a one-shot CLI there is no reason to cap.
4. **Per-project memory** in the resolver, to find the projects that dominate: needed before deciding anything about the Programs themselves.

## 5. Reproduce

```
node --cpu-prof --cpu-prof-dir=<dir> packages/runtime/dist/cli/main.js dev index --workspace <zod> --state-dir <new dir>
node scripts/bench/cpu-summary.mjs <dir> [--drill graph-store]
node --trace-gc packages/runtime/dist/cli/main.js dev index --workspace <zod> --state-dir <new dir> --json --timings > trace.txt
node scripts/bench/gc-summary.mjs trace.txt
```

Do not pipe a profiled run into `Select -First` (or `head`): closing the pipe ends the process before the profile is written.
