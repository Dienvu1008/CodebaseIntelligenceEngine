---
cie:
  id: concepts/claims-and-provenance
  kind: concept
  title: Claims and provenance
  subjects: [concept:claims-and-provenance]
  relations:
    - { type: implements_concept, from: "ts:packages/core/src/knowledge/domain/claim.ts#KnowledgeClaim(class)" }
    - { type: implements_concept, from: "ts:packages/core/src/knowledge/domain/verification/claim-verifier.ts#ClaimVerifier(constant)" }
    - { type: implements_concept, from: "ts:packages/core/src/knowledge/domain/evidence-support.ts#supportsVerified(function)" }
    - { type: related_to, to: concept:wiki-ownership }
---
# Claims and provenance

A claim says something about the code, such as "this method implements that concept", and carries its evidence. Its
status says how much it can be trusted:

- `verified`: deterministic evidence (compiler, parser, file system) still matches the code. Only the
  [ClaimVerifier](cie:symbol/ts:packages/core/src/knowledge/domain/verification/claim-verifier.ts%23ClaimVerifier(constant))
  can grant this status, and publish refuses a verified claim that nothing supports.
- `user_asserted`: written by a person in a page's front matter. Only that page can create, change or retract it.
  The concept pages of this wiki make exactly such claims.
- `inferred` and `unknown`: a heuristic or a model proposed it, and nothing has confirmed it.

Every claim and its evidence appear in `cie dev export` (`cie-export/3`).

<!-- cie:slot section=code-locations -->
