---
cie:
  id: index
  kind: guide
  title: CIE wiki
---
# CIE wiki

This is CIE's own wiki, kept with the tool it documents (dogfooding, P04-11). Each concept page says, in its front
matter, which code realizes the concept. CIE stores those statements as `user_asserted` claims and checks every link
on every page against the index.

## Concepts

- [[concepts/workspace-snapshot|Workspace snapshot]]: which files a revision sees.
- [[concepts/symbol-identity|Symbol identity]]: how a symbol keeps its id across edits.
- [[concepts/revision-publish|Revisions and atomic publish]]: how a full index becomes visible all at once.
- [[concepts/claims-and-provenance|Claims and provenance]]: what CIE may call verified, and on what evidence.
- [[concepts/wiki-ownership|Wiki ownership]]: how generated sections and your text share a page.

## Checking this wiki

```
node packages/runtime/dist/cli/main.js dev index
node packages/runtime/dist/cli/main.js dev wiki validate --strict
```

`tests/integration/own-wiki.spec.ts` runs the same check, so a renamed symbol or a moved file shows up as a broken
link in CI.

The planning documents are not wiki pages. They stay under [docs/planning](../planning/IMPLEMENTATION_ROADMAP.md),
and the pages here link to them.
