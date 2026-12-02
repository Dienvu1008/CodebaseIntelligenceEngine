/**
 * The documentation part of one revision's graph (P04-06b; DOCUMENTATION_MODEL §9, KNOWLEDGE_GRAPH_DESIGN §2):
 * the page and concept nodes that wiki pages introduce, and the user assertions their front matter makes.
 * Pure and deterministic: the same page bytes and the same set of existing nodes give the same output, sorted.
 *
 *   page node     one per valid managed page, `page:<pageId>`, backed by the page's file (KG-003)
 *   concept node  one per `concept:<name>` that a surviving assertion names; no file, it exists while a page asserts it
 *   claims        the page's user assertions (PV-005), with their evidence
 *
 * What is left out, and reported as a diagnostic instead, so a published revision never holds a dangling claim (KG-001):
 *   - pages whose markers are malformed (DOC-007) and pages whose id is shared by several pages (DOC-005);
 *   - an assertion whose endpoint is a code node that does not exist at this revision, or a node kind that no
 *     producer creates yet (`component`, `layer`);
 *   - an assertion that is invalid by itself (see `assertionsFromPage`), or that repeats another of the same page.
 * Unmanaged pages (no usable `cie.id`) are counted and otherwise ignored.
 */
import type { CanonicalPath, Hasher, NodeId, RevisionSeq } from '../../shared-kernel/index.js';
import type { ClaimRecord, EvidenceRecord, KnowledgeClaim } from '../../knowledge/public.js';
import { claimRecord, evidenceRecord } from '../../knowledge/public.js';
import { buildRegistry } from './page-registry.js';
import { readPage } from './read-page.js';
import { assertionsFromPage } from './user-assertions.js';
import type { ParsedPage, WikiPage } from './wiki-page.js';

export interface DocNode {
  readonly id: NodeId;
  readonly kind: 'page' | 'concept';
  readonly name: string;
  /** The page file for a page node; null for a concept. */
  readonly file: CanonicalPath | null;
}

export interface DocInput {
  readonly path: CanonicalPath;
  readonly bytes: Uint8Array;
}

export interface DocDiagnostic {
  readonly code: string;
  /** The page path, with the front-matter path after `#` when the problem is in one assertion. */
  readonly where: string;
  readonly message: string;
}

export interface DocStats {
  readonly pages: number;
  readonly unmanaged: number;
  readonly invalid: number;
  readonly claims: number;
  readonly concepts: number;
}

export interface DocGraph {
  readonly nodes: readonly DocNode[];
  readonly claims: readonly ClaimRecord[];
  readonly evidence: readonly EvidenceRecord[];
  readonly diagnostics: readonly DocDiagnostic[];
  readonly stats: DocStats;
}

const byString = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);
/** Node kinds that no producer creates yet; an assertion naming one cannot be stored. */
const NO_PRODUCER = new Set(['component', 'layer']);
const CODE_KINDS = new Set(['module', 'symbol', 'external', 'unresolved']);

interface Valid {
  readonly path: CanonicalPath;
  readonly page: WikiPage;
  readonly parsed: ParsedPage;
}

/** Reads every input; returns the valid managed pages (DOC-005, DOC-007 applied) and what was set aside. */
function validPages(inputs: readonly DocInput[], diagnostics: DocDiagnostic[]): { valid: Valid[]; unmanaged: number; invalid: number } {
  const managed: Valid[] = [];
  let unmanaged = 0;
  let invalid = 0;
  for (const input of [...inputs].sort((a, b) => byString(a.path, b.path))) {
    const read = readPage(input.bytes);
    if (read.state === 'managed') managed.push({ path: input.path, page: read.page, parsed: read.parsed });
    else if (read.state === 'unmanaged') unmanaged++;
    else {
      invalid++;
      diagnostics.push({ code: read.error.code, where: input.path, message: read.error.message });
    }
  }
  const registry = buildRegistry(managed.map((m) => ({ path: m.path, page: m.page })));
  for (const dup of registry.duplicates) {
    invalid += dup.paths.length;
    for (const path of dup.paths) diagnostics.push({ code: 'DOC_005_DUPLICATE_ID', where: path, message: `page id "${dup.id}" is used by ${dup.paths.join(', ')}; none of them is valid` });
  }
  const dropped = new Set(registry.duplicates.flatMap((d) => d.paths));
  return { valid: managed.filter((m) => !dropped.has(m.path)), unmanaged, invalid };
}

/** Why an assertion's end cannot be stored at this revision, or null when it can. */
function endpointProblem(kind: string, id: string, known: ReadonlySet<string>): string | null {
  if (NO_PRODUCER.has(kind)) return `${id} is a ${kind}, and no ${kind} nodes exist yet`;
  if (CODE_KINDS.has(kind) && !known.has(id)) return `${id} does not exist at this revision`;
  return null;
}

/** Builds the documentation graph of one revision. `known` holds the ids of the code nodes staged in the same revision. */
export function buildDocGraph(inputs: readonly DocInput[], known: ReadonlySet<string>, seq: RevisionSeq, hasher: Hasher): DocGraph {
  const diagnostics: DocDiagnostic[] = [];
  const { valid, unmanaged, invalid } = validPages(inputs, diagnostics);
  const nodes = new Map<string, DocNode>();
  const claims = new Map<string, KnowledgeClaim>();
  for (const { path, page, parsed } of valid) {
    nodes.set(`page:${page.id}`, { id: `page:${page.id}` as NodeId, kind: 'page', name: page.frontMatter.title ?? page.id, file: path });
    const made = assertionsFromPage(page, parsed, seq, hasher);
    for (const p of made.problems) diagnostics.push({ code: 'PV_005_ASSERTION_INVALID', where: `${path}#${p.path}`, message: p.message });
    made.claims.forEach((claim, i) => {
      const problem = endpointProblem(claim.subject.kind, claim.subject.id, known) ?? endpointProblem(claim.object.kind, claim.object.id, known);
      const where = `${path}#${made.sources[i] ?? ''}`;
      if (problem !== null) diagnostics.push({ code: 'KG_001_ENDPOINT_MISSING', where, message: problem });
      else if (claims.has(claim.id)) diagnostics.push({ code: 'PV_005_ASSERTION_DUPLICATE', where, message: `${claim.subject.id} ${claim.predicate} ${claim.object.id} is asserted twice on this page` });
      else claims.set(claim.id, claim);
    });
  }
  for (const c of claims.values()) {
    for (const end of [c.subject, c.object]) {
      if (end.kind === 'concept') nodes.set(end.id, { id: end.id, kind: 'concept', name: end.id.slice('concept:'.length), file: null });
    }
  }
  const records = [...claims.values()].map(claimRecord).sort((a, b) => byString(a.id, b.id));
  const evidence = new Map<string, EvidenceRecord>();
  for (const c of claims.values()) for (const e of c.evidence) evidence.set(e.id, evidenceRecord(e));
  const sortedNodes = [...nodes.values()].sort((a, b) => byString(a.id, b.id));
  return {
    nodes: sortedNodes,
    claims: records,
    evidence: [...evidence.values()].sort((a, b) => byString(a.id, b.id)),
    diagnostics: diagnostics.sort((a, b) => byString(a.where, b.where) || byString(a.code, b.code)),
    stats: { pages: valid.length, unmanaged, invalid, claims: records.length, concepts: sortedNodes.filter((n) => n.kind === 'concept').length },
  };
}
