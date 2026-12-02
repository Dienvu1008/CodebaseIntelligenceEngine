// The golden fixtures (P02-12): committed workspaces under fixtures/<name>, each with a committed, reviewed
// export at fixtures/<name>.export.json. Every fitness and golden test iterates this one list.
export const GOLDEN_FIXTURES = ['xplat-basic', 'ts-basic', 'ts-monorepo', 'js-mixed', 'py-basic', 'py-src-layout', 'edge-cases', 'ts-relations', 'py-relations', 'wiki-basic'] as const;
export type GoldenFixture = (typeof GOLDEN_FIXTURES)[number];

/** Golden fixtures with a wiki directory (Phase 04): their exports carry page and concept nodes, claims and evidence. */
export const WIKI_FIXTURES: ReadonlySet<GoldenFixture> = new Set(['wiki-basic']);
