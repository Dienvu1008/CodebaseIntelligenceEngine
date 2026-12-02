---
cie:
  id: concepts/wiki-ownership
  kind: concept
  title: Wiki ownership
  subjects: [concept:wiki-ownership]
  relations:
    - { type: implements_concept, from: "ts:packages/core/src/documentation/domain/page-parser.ts#parsePage(function)" }
    - { type: implements_concept, from: "ts:packages/core/src/documentation/domain/read-page.ts#readPage(function)" }
    - { type: implements_concept, from: "ts:packages/core/src/documentation/domain/section-writer.ts#writeSection(function)" }
    - { type: implements_concept, from: "ts:packages/core/src/documentation/domain/link-resolver.ts#resolveLinks(function)" }
    - { type: implements_concept, from: "ts:packages/adapters/src/documentation/file-page-store.ts#FilePageStore(class)" }
    - { type: implements_concept, from: "ts:packages/adapters/src/sqlite/doc-store.ts#stageDocumentation(function)" }
---
# Wiki ownership

Everything on a page belongs to you, except the bytes between a `cie:begin` and a `cie:end` marker. Those bytes are
generated, and the begin marker records their hash at the last write. A generator replaces a section only while that
hash still matches. If you edited the section, the write stops and the proposal goes to `.cie/conflicts/`, where
`cie dev wiki resolve` lets you accept it, keep your text, or detach the section for good.

A generator adds a section to a page you curate only where you placed a slot, like the one at the end of this page.
`cie dev docs publish` does so only when you turned publishing on. The rules come from the documentation model
([DOCUMENTATION_MODEL](../../planning/DOCUMENTATION_MODEL.md)) and are checked as DOC-001 to DOC-008.

<!-- cie:slot section=code-locations -->
