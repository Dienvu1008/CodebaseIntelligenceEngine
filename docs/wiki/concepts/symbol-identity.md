---
cie:
  id: concepts/symbol-identity
  kind: concept
  title: Symbol identity
  subjects: [concept:symbol-identity]
  relations:
    - { type: implements_concept, from: "ts:packages/core/src/code-intelligence/domain/symbol-identity.ts#identifySymbols(function)" }
---
# Symbol identity

A symbol id is `<lang>:<path>#<qualified name>(<kind>)`, with `~n` when two declarations would otherwise collide. It
stays the same when the body changes or the declaration moves within its file. It changes when the symbol is renamed
or moves to another file, and lineage (Phase 05) is meant to follow those moves.
[ADR-0014](../../planning/ADR/0014-symbol-identity-and-lineage.md) records the decision.

Wiki links name symbols by this id, which is why a link written today still resolves after the code around it is
edited. Example: [identifySymbols](cie:symbol/ts:packages/core/src/code-intelligence/domain/symbol-identity.ts%23identifySymbols(function)).

<!-- cie:slot section=code-locations -->
