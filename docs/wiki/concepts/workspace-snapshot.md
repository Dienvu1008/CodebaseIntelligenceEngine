---
cie:
  id: concepts/workspace-snapshot
  kind: concept
  title: Workspace snapshot
  subjects: [concept:workspace-snapshot]
  relations:
    - { type: implements_concept, from: "ts:packages/core/src/workspace/application/enumerate.ts#enumerateWorkspace(function)" }
    - { type: implements_concept, from: "ts:packages/core/src/workspace/domain/git-index.ts#readGitIndexFiles(function)" }
    - { type: implements_concept, from: "ts:packages/adapters/src/fs/write-confinement.ts#WriteConfinement(class)" }
    - { type: related_to, to: concept:revision-publish }
---
# Workspace snapshot

A revision is built from one snapshot of the workspace: the files that enumeration lists, their hashes, and nothing
else. Enumeration walks the tree through a root-confined file system and applies the ignore layers: CIE's defaults,
the `.gitignore` files, then `cie.config.json`. A file that git tracks is kept even when a `.gitignore` pattern matches
it ([ADR-0017](../../planning/ADR/0017-tracked-files-are-never-ignored.md)). The tracked set is read from
`.git/index` as data, and no git process runs.

Reading and writing are separate. Everything CIE writes goes through
[WriteConfinement](cie:symbol/ts:packages/adapters/src/fs/write-confinement.ts%23WriteConfinement(class)), which allows
only the state directory and the wiki directory and checks the real location of every target.

<!-- cie:slot section=code-locations -->
