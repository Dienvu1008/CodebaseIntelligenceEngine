// Published language of the documentation context (FF-BND-001).
// Phase 04: WikiPage, PageParser, PageRegistry (P04-03); SectionWriteGuard (P04-04); LinkResolver (P04-05).
export type { PageKind, GenKind, PageFrontMatter, ParsedPage, ParsedSection, ParsedSlot, RawRelation, Section, SectionOwner, UserRegion } from './domain/wiki-page.js';
export { WikiPage } from './domain/wiki-page.js';
export type { PageId, SectionId } from '../shared-kernel/index.js';
export { pageId, sectionId } from './domain/page-id.js';
export { parsePage } from './domain/page-parser.js';
export type { YamlValue } from './domain/front-matter-yaml.js';
export { readFrontMatter } from './domain/front-matter-yaml.js';
export type { PageRead } from './domain/read-page.js';
export { readPage } from './domain/read-page.js';
export type { RegistryEntry, DuplicateId, PageRegistry } from './domain/page-registry.js';
export { buildRegistry, validateUniqueId } from './domain/page-registry.js';
export type { ConflictResolution, SectionConflict, SectionProposal, WriteOutcome, WriteTarget } from './domain/section-writer.js';
export { resolveConflict, writeSection } from './domain/section-writer.js';
export type { LinkTarget, PageLink } from './domain/link-extractor.js';
export { extractLinks } from './domain/link-extractor.js';
export type { LinkState, LinkTargets, ResolvedLink, TargetFact } from './domain/link-resolver.js';
export { linkProblems, resolveLinks } from './domain/link-resolver.js';
export type { AssertionProblem, PageAssertions } from './domain/user-assertions.js';
export { assertionsFromPage, nodeKindOfId } from './domain/user-assertions.js';
export type { DocDiagnostic, DocGraph, DocInput, DocNode, DocStats } from './domain/doc-graph.js';
export { buildDocGraph } from './domain/doc-graph.js';
export type { PageFiles, PageTarget, PageWrite } from './application/page-store.js';
export { createPage, writePageSection } from './application/page-store.js';
export type { ComponentFacts, ConceptFacts, DependencyFacts, DependencyRow, GraphView, LocationRow, ModuleFacts } from './domain/generator-facts.js';
export { componentFacts, conceptFacts, dependencyFacts, moduleFacts } from './domain/generator-facts.js';
export type { GeneratedSection } from './domain/generators.js';
export { MAX_SOURCES, codeLocations, componentLocations, dependencyList, proposalFor, symbolInventory, symbolLink } from './domain/generators.js';
