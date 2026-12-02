---
cie:
  id: seeded/bad-assertions
  kind: concept
  subjects: [concept:seeded-bad]
  relations:
    - { type: invented_type, to: concept:x }
    - { type: implements_concept, from: "ts:src/auth/session.ts#Gone(class)" }
    - { type: belongs_to, from: mod:ts:src/auth/session.ts, to: component:auth }
---
# Bad assertions (seeded)