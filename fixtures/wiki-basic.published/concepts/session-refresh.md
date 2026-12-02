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
<!-- cie:begin section=code-locations gen=template seq=1 hash=sha256:4efe24436f953b63898a83c40e0a3da2b3cb76fe5751694027857b3aa2f55f50 sources=concept:session-refresh,claim:55cdaca011157a52584629801813fd26,claim:ce8ef1fb71b579b1d97a9078345f0ba5,ts:src/auth/session.ts#SessionStore.refresh(method),ts:src/auth/token-client.ts#fetchToken(function) -->
## Where it lives in code

| Symbol | Status | Location |
|---|---|---|
| [SessionStore.refresh](cie:symbol/ts:src/auth/session.ts%23SessionStore.refresh(method)) | ✅ user-asserted | `src/auth/session.ts:7` |
| [fetchToken](cie:symbol/ts:src/auth/token-client.ts%23fetchToken(function)) | ✅ user-asserted | `src/auth/token-client.ts:2` |
<!-- cie:end section=code-locations -->

The section above is filled in by `cie dev docs publish`.