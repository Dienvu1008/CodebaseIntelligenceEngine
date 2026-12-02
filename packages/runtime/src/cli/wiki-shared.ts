/**
 * What the wiki commands share: reading the pages of the working tree, and reading the head revision's graph.
 * Pages are read live from the workspace (the working tree is the truth for text), the graph from the published head
 * (the index is the truth for code). A wiki command therefore needs an index, and tells the user when it is missing.
 */
import {
  DEFAULT_WIKI_DIR,
  domainError,
  enumerateWorkspace,
  err,
  ok,
  readPage,
  wikiEntries,
  type CanonicalPath,
  type ClaimRecord,
  type CodeGraph,
  type DocNode,
  type DomainError,
  type ManifestEntry,
  type PageRead,
  type Result,
  type RevisionSeq,
} from '@cie/core';
import type { DevRuntime } from '../composition/dev-runtime.js';

export interface LivePage {
  readonly path: CanonicalPath;
  readonly bytes: Uint8Array;
  readonly read: PageRead;
}

export const wikiDirOf = (rt: DevRuntime): string => rt.settings.wikiDir ?? DEFAULT_WIKI_DIR;

/** The path of a page relative to the wiki directory. */
export const relativeToWiki = (rt: DevRuntime, path: string): string => path.slice(wikiDirOf(rt).length + 1);

/** The indexed `.md` pages under the wiki directory, read from the working tree, in path order. */
export async function loadLivePages(rt: DevRuntime): Promise<Result<readonly LivePage[], DomainError>> {
  const controller = new AbortController();
  const enumerated = await enumerateWorkspace({ fs: rt.fs, hasher: rt.hasher, settings: rt.settings, signal: controller.signal });
  if (!enumerated.ok) return enumerated;
  const pages: LivePage[] = [];
  for (const entry of wikiEntries(enumerated.value.entries, wikiDirOf(rt))) {
    const bytes = await rt.fs.readFile(entry.path, controller.signal);
    if (bytes.ok) pages.push({ path: entry.path, bytes: bytes.value, read: readPage(bytes.value) });
  }
  return ok(pages);
}

/** Everything the head revision knows that the wiki commands need. */
export interface HeadFacts {
  readonly seq: RevisionSeq;
  readonly graph: CodeGraph;
  readonly docNodes: readonly DocNode[];
  readonly claims: readonly ClaimRecord[];
  readonly files: readonly ManifestEntry[];
}

export async function loadHead(rt: DevRuntime): Promise<Result<HeadFacts, DomainError>> {
  const head = await rt.index.store.head();
  if (head === null) return err(domainError('INDEX_NOT_READY', 'nothing has been indexed yet; run `cie dev index` first'));
  const graph = await rt.index.store.graphAt(head.seq);
  if (!graph.ok) return graph;
  const docNodes = await rt.index.store.docNodesAt(head.seq);
  if (!docNodes.ok) return docNodes;
  const claims = await rt.index.store.claimsAt(head.seq);
  if (!claims.ok) return claims;
  const files = await rt.index.store.filesAt(head.seq);
  if (!files.ok) return files;
  return ok({ seq: head.seq, graph: { nodes: graph.value.nodes, edges: graph.value.edges, files: [], diagnostics: [] }, docNodes: docNodes.value, claims: claims.value.claims, files: files.value });
}

/** 1-based line and column of a byte offset in a page (the column counts characters, not bytes). */
export function positionOf(bytes: Uint8Array, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < bytes.length; i++) {
    if (bytes[i] === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  let column = 1;
  for (let i = lineStart; i < offset && i < bytes.length; i++) if (((bytes[i] ?? 0) & 0xc0) !== 0x80) column++;
  return { line, column };
}
