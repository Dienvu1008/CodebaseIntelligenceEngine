/**
 * The documentation step of an index run (P04-06b): reads the wiki pages of the manifest through the FileSystem
 * port and turns them into page and concept nodes and the page producer's user assertions, with
 * `buildDocGraph`. Application layer: the only I/O is the port; every rule is in the documentation domain.
 *
 * Wiki pages are the indexed `.md` files under the wiki directory (`wikiDir` in cie.config.json, default
 * `docs/wiki`). A page that cannot be read is skipped and reported, never fatal.
 */
import type { CancellationSignal, Hasher, DomainError, Result, RevisionSeq } from '../../shared-kernel/index.js';
import { ok } from '../../shared-kernel/index.js';
import type { CodeNode } from '../../code-intelligence/public.js';
import type { DocDiagnostic, DocInput, DocStats } from '../../documentation/public.js';
import { buildDocGraph } from '../../documentation/public.js';
import type { FileSystem, ManifestEntry } from '../../workspace/public.js';
import type { DocStaging } from './doc-ports.js';

export interface DocumentationDeps {
  readonly fs: FileSystem;
  /** Workspace-relative directory of the wiki, without a trailing slash. */
  readonly wikiDir: string;
}

export interface BuiltDocs {
  readonly staging: DocStaging;
  readonly stats: DocStats;
  readonly diagnostics: readonly DocDiagnostic[];
}

export const DEFAULT_WIKI_DIR = 'docs/wiki';

const EMPTY: BuiltDocs = { staging: { nodes: [], claims: [], evidence: [] }, stats: { pages: 0, unmanaged: 0, invalid: 0, claims: 0, concepts: 0 }, diagnostics: [] };

/** The indexed Markdown files under the wiki directory. */
export function wikiEntries(entries: readonly ManifestEntry[], wikiDir: string): readonly ManifestEntry[] {
  const prefix = wikiDir === '' ? '' : `${wikiDir}/`;
  return entries.filter((e) => e.status === 'indexed' && e.path.startsWith(prefix) && /\.md$/i.test(e.path));
}

export async function buildDocs(
  deps: DocumentationDeps | undefined,
  hasher: Hasher,
  entries: readonly ManifestEntry[],
  codeNodes: readonly CodeNode[],
  seq: RevisionSeq,
  signal: CancellationSignal,
): Promise<Result<BuiltDocs, DomainError>> {
  if (deps === undefined) return ok(EMPTY);
  const inputs: DocInput[] = [];
  const unreadable: DocDiagnostic[] = [];
  for (const entry of wikiEntries(entries, deps.wikiDir)) {
    const bytes = await deps.fs.readFile(entry.path, signal);
    if (bytes.ok) inputs.push({ path: entry.path, bytes: bytes.value });
    else unreadable.push({ code: bytes.error.code, where: entry.path, message: `the page could not be read: ${bytes.error.message}` });
  }
  const graph = buildDocGraph(inputs, new Set(codeNodes.map((n) => n.id as string)), seq, hasher);
  return ok({
    staging: { nodes: graph.nodes, claims: graph.claims, evidence: graph.evidence },
    stats: graph.stats,
    diagnostics: [...unreadable, ...graph.diagnostics],
  });
}
