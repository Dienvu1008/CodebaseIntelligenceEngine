# ADR-0017: Files That Git Tracks Are Never Dropped by .gitignore

- **Status:** Accepted
- **Date:** 2026-11-30
- **Related:** FR-003, WS-004, [DOMAIN_MODEL §6](../DOMAIN_MODEL.md), `ignore-evaluator.ts`, `git-index.ts`

## Context

CIE applied `.gitignore` rules to every file, including files that git tracks. Git does not: a tracked file stays tracked, whatever a pattern says. The difference was found in Phase 03 on Zod. `packages/zod/.gitignore` contains `**/package.json`, yet `packages/zod/package.json` is tracked. CIE skipped it, so the package `zod` was never registered and the self-reference `import ... from "zod/v3"` resolved to an external package. 3737 calls stayed unresolved (347 once the file was indexed).

## Options considered

| Option | Problems |
|---|---|
| Keep the rule as is | The index silently misses files the repository owner treats as part of the project |
| Run `git ls-files` | Starts a process whose behavior depends on workspace content (`.git/config`, hooks, `fsmonitor`, `safe.directory`). The workspace is untrusted (T4). Requires a git binary |
| **Read the workspace's own `.git/index` as data** | Needs a small binary parser, which must be defensive. Does not cover every layout (below) |

## Decision

- Enumeration reads `.git/index` at the workspace root through the root-confined `FileSystem` port. A pure parser in the core (`readGitIndexFiles`) returns the tracked files. It supports index versions 2, 3 and 4 with SHA-1 object names, and every offset is bounds-checked.
- A path that the full rule set ignores is still indexed when git tracks it **and** CIE's defaults and `cie.config.json` do not ignore it. A directory is walked when it contains a tracked file. Untracked entries inside such a directory stay ignored.
- CIE defaults (`node_modules/`, `dist/`, ...) and `cie.config.json` `ignore` keep priority: a tracked `dist/x.js` stays out. A user who wants it indexed re-includes it with a negation in `.gitignore`, as before.
- When the index is absent, unreadable or unsupported, enumeration behaves as before. The result reports which case it was (`trackedIndex`: `read`, `absent` or `unsupported`) and how many files were kept because of the rule (`trackedOverrides`).
- Verified against real git: `tests/oracles/tracked-files.git-oracle.spec.ts` compares the enumerated set with `git ls-files` plus untracked, non-ignored files, for index versions 2, 3 and 4.

## Consequences

- The manifest now depends on one more workspace input, the git index, in the same way it depends on `.gitignore` files. A `git add` or `git rm` changes the file set. Determinism for a given snapshot is unchanged, and the goldens do not move (their workspaces have no `.git` at the root).
- Not covered, so the result under-reports and never invents files: workspaces whose `.git` is a file (worktrees, submodules) or that sit in a subdirectory of a repository; split indexes (`link` extension); sparse-index directory entries; SHA-256 repositories.
- Reading the index costs one file read and one pass over its entries (79 KB on Zod).
