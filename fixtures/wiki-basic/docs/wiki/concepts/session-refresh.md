---
cie:
  id: concepts/session-refresh
  kind: concept
  title: Session refresh
  aliases: [token refresh]
  subjects: [concept:session-refresh]
  relations:
    - { type: implements_concept, from: "ts:src/auth/session.ts#SessionStore.refresh(method)" }
    - { type: implements_concept, from: "ts:src/auth/token-client.ts#fetchToken(function)" }
    - { type: related_to, to: concept:token-storage }
---
# Session refresh

Sessions are refreshed shortly before the access token expires. See
[SessionStore.refresh](cie:symbol/ts:src/auth/session.ts%23SessionStore.refresh(method)) and the
[onboarding guide](cie:page/guides/onboarding).

> Design note: refresh must never run concurrently for the same session.

<!-- cie:slot section=code-locations -->

The section above is filled in by `cie dev docs publish`.