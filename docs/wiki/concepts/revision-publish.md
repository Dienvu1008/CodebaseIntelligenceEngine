---
cie:
  id: concepts/revision-publish
  kind: concept
  title: Revisions and atomic publish
  subjects: [concept:revision-publish]
  relations:
    - { type: implements_concept, from: "ts:packages/core/src/synchronization/application/index-service.ts#runFullIndex(function)" }
    - { type: implements_concept, from: "ts:packages/core/src/synchronization/domain/publish-policy.ts#decidePublish(function)" }
    - { type: implements_concept, from: "ts:packages/core/src/synchronization/domain/recovery.ts#planRecovery(function)" }
---
# Revisions and atomic publish

An index run stages a whole revision and then publishes it with one compare-and-swap. A reader sees the previous
revision or the new one, never a mix of the two. Staging happens in a fixed order: files, then structure, then the
code graph, then the documentation. The revision validator then re-checks the invariants on the stored rows, and
only then does publish move the head.
[ADR-0015](../../planning/ADR/0015-revision-and-publish-model.md) records the model.

A run that fails is abandoned, and a run that crashes is cleaned up by recovery the next time an index starts. Every
row carries `valid_from_seq` and `valid_to_seq`, so an older revision stays readable. `cie dev wiki validate` depends
on that to tell whether a link's target changed since a section was written.

<!-- cie:slot section=code-locations -->
