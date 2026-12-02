# Export format `cie-export/3`: canonicalization rules

> Status: Accepted. `cie-export/1` (Phase 01, P01-14) was extended to `/2` in Phase 02 (P02-11) by the code graph, and to `/3` in Phase 03 (P03-14) by the relation edges, `claims` and `evidence`. Enforced by `tests/cross-platform/export-golden.spec.ts` (required CI) for every golden fixture (`tests/helpers/golden.ts`). Related: WS-002, WS-004, NFR-023, FF-DAT-006

`cie dev export` writes a snapshot of the published head revision. For the **same tree, the same configuration and the same publish history**, the output is **byte-identical** on every OS, machine, locale and run. Every rule below is a hard rule. Changing any of them requires bumping `format`.

## 1. Encoding

| Rule | Detail |
|---|---|
| E1 | UTF-8, **no BOM**. |
| E2 | Every path is NFC by construction (PathCanonicalizer). Strings taken from source code (symbol names, qualified names, docs, raw import specifiers) are exported **exactly as written**, without normalization (ADR-0014: JavaScript and Python treat differently normalized identifiers as distinct). The output is still byte-stable, because it depends only on the file bytes. |
| E3 | No unpaired surrogates. Paths cannot contain them (WS-002). |

## 2. Line endings and layout

| Rule | Detail |
|---|---|
| L1 | Line separator is LF (`\n`). The output contains **no CR byte** at all; CR inside a string value would be JSON-escaped as `\r`. |
| L2 | The document ends with exactly one LF. |
| L3 | JSON with two-space indentation, exactly as produced by `JSON.stringify(value, null, 2)`. |

## 3. Structure and key order

Keys appear in this declared order, never alphabetically and never in insertion order chosen at runtime:

```
{ format, revision, manifestHash, files[], structure[], nodes[], edges[], claims[], evidence[] }
files[i]:      indexed → { path, status, hash, size, language }
               skipped → { path, status, reason, size }
structure[i]:  { id, kind, name, ecosystem, file }
nodes[i]:      { id, kind, name, file, language, symbol, producer }
  symbol:      null unless kind = symbol → { qualifiedName, kind, range, spanHash, bodyFingerprint, exported, defaultExport, doc }
  range:       { startLine, startCol, endLine, endCol }       (0-based lines, UTF-16 columns, end-exclusive)
  producer:    { adapterId, adapterVersion, toolVersion, fidelity }
edges[i]:      { type, from, to, site, status, precision, producer, evidence, attrs }
  evidence:    null or { kind, path, range, contentHash }
  attrs:       object whose keys are sorted in UTF-16 code-unit order (values: string, boolean, null or a
               non-negative integer, e.g. `occurrences`)
claims[i]:     { id, predicate, subject, object, origin, status, freshness, evidence, history }
  subject, object:  { id, kind }                    (kind: the node kind of the endpoint)
  origin:      "<kind>:<id>", e.g. "heuristic:py-calls", "llm:qwen", "page:auth"
  evidence:    the ids of the evidence items the claim cites, sorted
  history[j]:  { from, to, actor, reason, seq }     (from is null for the creating entry; actor is "<kind>:<id>")
evidence[i]:   { id, kind, producer, seq, contentHash, locator }
  producer:    { adapterId, adapterVersion, toolVersion }
  locator:     { kind: "source", path, range }      (range: null or a range object) |
               { kind: "artifact", artifact }       (e.g. "scip:index.scip#12", "llm:response:<hash>")
```

`nodes` holds the code graph (module, symbol, external, unresolved) and, when the workspace has wiki pages (Phase 04), documentation nodes: `page` (`page:<pageId>`, `file` is the page) and `concept` (`concept:<name>`, `file` is null). Documentation nodes have `language`, `symbol` and `producer` set to null. They are sorted with the others by id, and they are the endpoints of the `describes`, `implements_concept` and `related_to` claims that pages assert. Structural nodes stay in `structure`. `format` is `cie-export/3`: adding node kinds that appear only when a wiki exists changes no existing export.

`edges` holds every relation type of the code graph: `contains`, `defines`, `exports`, `imports`, `imports_symbol` (Phase 02) and `references`, `calls`, `extends`, `implements`, `references_type` (Phase 03). `claims` and `evidence` are the semantic claims visible at the head and the evidence items they cite (an evidence item no visible claim cites is not exported). They are empty until a producer writes claims (Phase 04 Markdown, Phase 07 LLM intake). Not exported: per-file line counts (`file.line_count`), which are validation data and a pure function of the file hash.

What changed from `/2`, for a reader of an old export: the format string; two new top-level sections; five new edge types; integer values in `attrs`. Every `/2` field keeps its name, position and meaning.

| Rule | Detail |
|---|---|
| S1 | Absent values are `null`, never omitted (`language`, `ecosystem`, `file`, `symbol`, `doc`, `precision`, `evidence`, a history entry's `from`, a source locator's `range`). |
| S2 | Numbers are non-negative integers. No floats, no exponents. |
| S3 | `revision` is the head seq. It depends on the publish history, not on the machine: compare exports produced by the same number of publishes (golden tests use a fresh state dir, so it is 1). The `seq` values in a claim's `history` and in evidence are revision seqs, so they follow the same rule. |
| S4 | `manifestHash` is SHA-256 over the `cie-manifest/1` serialization (WS-004). |

## 4. Paths

| Rule | Detail |
|---|---|
| P1 | Every path is a CanonicalPath: workspace-relative, `/`-separated, no `.`/`..`/empty segments, no drive or UNC prefix (WS-002). |
| P2 | Case is preserved. Two paths differing only in case are different paths. |

## 5. Ordering

| Rule | Detail |
|---|---|
| O1 | `files` is sorted by `path` in **UTF-16 code-unit** order. |
| O2 | `structure` and `nodes` are sorted by `id` in UTF-16 code-unit order. |
| O4 | `edges` are sorted by `(type, from, to, site)`, comparing field by field in UTF-16 code-unit order. |
| O5 | `claims` are sorted by `id`, and each claim's `evidence` list is sorted, in UTF-16 code-unit order. `history` keeps its chronological order. |
| O6 | `evidence` is sorted by `id` in UTF-16 code-unit order. |
| O3 | Locale collation (`localeCompare`, ICU) is never used. |

## 6. Forbidden content

The export must contain none of the following:

| Rule | Forbidden | Why |
|---|---|---|
| F1 | Absolute paths: the workspace root, the state dir, the home dir, temp dirs | Machine-specific |
| F2 | Timestamps of any kind (creation, publish, mtime) | Run-specific |
| F3 | The workspace id, lease holder ids, job ids, nonces | Random or per-run |
| F4 | Host names, user names, PIDs, OS or Node versions | Machine-specific |
| F5 | File mtimes or inode numbers | Filesystem-specific |

## 7. Inputs that must be identical for byte-identical output

These are preconditions, not rules of the export. CIE hashes the bytes it reads:

- **Checkout line endings.** Use `core.autocrlf=false` for fixture clones. CIE's own repository enforces `eol=lf` through `.gitattributes`, and marks deliberate CRLF fixtures `-text`.
- **The same configuration:** `cie.config.json` plus CIE defaults.
- **Symlinks** are reported as entries with size 0, so their target paths never leak in. Windows checkouts without symlink support produce regular files, so cross-OS fixtures contain no symlinks.
