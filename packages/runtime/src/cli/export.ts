/**
 * Deterministic export (FR-002, NFR-023, WS-004, FF-DAT-006; docs/specs/EXPORT_FORMAT.md): the same tree and
 * configuration give byte-identical output on every run and every OS. No timestamps, workspace ids, absolute
 * paths or holder ids appear in it.
 *
 * `cie-export/2` (Phase 02) added the code graph: `nodes` (module, symbol, external, unresolved) and `edges`.
 * `cie-export/3` (Phase 03) adds the relation edges (references, calls, extends, implements, references_type, with
 * integer `attrs`) and the `claims` and `evidence` sections.
 * Every object is rebuilt here with its declared key order, so the export never depends on how a record was
 * serialized in storage.
 */
import { NodeHasher } from '@cie/adapters';
import {
  buildManifest,
  domainError,
  err,
  ok,
  type ClaimRecord,
  type CodeEdge,
  type CodeNode,
  type DocNode,
  type DomainError,
  type EvidenceRecord,
  type ProducerRef,
  type Result,
  type SourceRange,
} from '@cie/core';
import type { DevRuntime } from '../composition/dev-runtime.js';

export const EXPORT_FORMAT = 'cie-export/3';

const range = (r: SourceRange) => ({ startLine: r.startLine, startCol: r.startCol, endLine: r.endLine, endCol: r.endCol });
const producer = (p: ProducerRef) => ({ adapterId: p.adapterId, adapterVersion: p.adapterVersion, toolVersion: p.toolVersion, fidelity: p.fidelity });

const isDocNode = (n: CodeNode | DocNode): n is DocNode => n.kind === 'page' || n.kind === 'concept';

/** A node of the export: a code node, or a page or concept node (no language, symbol or producer). */
export function exportNode(n: CodeNode | DocNode) {
  if (isDocNode(n)) return { id: n.id, kind: n.kind, name: n.name, file: n.file, language: null, symbol: null, producer: null };
  const s = n.symbol;
  return {
    id: n.id,
    kind: n.kind,
    name: n.name,
    file: n.file,
    language: n.language,
    symbol:
      s === null
        ? null
        : {
            qualifiedName: s.qualifiedName,
            kind: s.kind,
            range: range(s.range),
            spanHash: s.spanHash,
            bodyFingerprint: s.bodyFingerprint,
            exported: s.exported,
            defaultExport: s.defaultExport,
            doc: s.doc,
          },
    producer: producer(n.producer),
  };
}

const byCodeUnit = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

export function exportEdge(e: CodeEdge) {
  const ev = e.evidence;
  // attrs keys in UTF-16 order; values are strings, booleans or null.
  const attrs = Object.fromEntries(Object.entries(e.attrs).sort(([a], [b]) => byCodeUnit(a, b)));
  return {
    type: e.type,
    from: e.from,
    to: e.to,
    site: e.site,
    status: e.status,
    precision: e.precision,
    producer: producer(e.producer),
    evidence: ev === null ? null : { kind: ev.kind, path: ev.path, range: range(ev.range), contentHash: ev.contentHash },
    attrs,
  };
}

/** Edge order: (type, from, to, site) compared field by field in UTF-16 code-unit order. */
export function compareEdges(a: CodeEdge, b: CodeEdge): number {
  return byCodeUnit(a.type, b.type) || byCodeUnit(a.from, b.from) || byCodeUnit(a.to, b.to) || byCodeUnit(a.site, b.site);
}

export function exportClaim(c: ClaimRecord) {
  return {
    id: c.id,
    predicate: c.predicate,
    subject: { id: c.subject.id, kind: c.subject.kind },
    object: { id: c.object.id, kind: c.object.kind },
    origin: c.origin,
    status: c.status,
    freshness: c.freshness,
    evidence: [...c.evidence].sort(byCodeUnit),
    history: c.history.map((h) => ({ from: h.from, to: h.to, actor: h.actor, reason: h.reason, seq: h.seq })),
  };
}

export function exportEvidence(e: EvidenceRecord) {
  const l = e.locator;
  return {
    id: e.id,
    kind: e.kind,
    producer: { adapterId: e.producer.adapterId, adapterVersion: e.producer.adapterVersion, toolVersion: e.producer.toolVersion },
    seq: e.seq,
    contentHash: e.contentHash,
    locator: l.kind === 'artifact' ? { kind: l.kind, artifact: l.artifact } : { kind: l.kind, path: l.path, range: l.range === null ? null : range(l.range) },
  };
}

/** Everything one export contains, as read from a published revision. */
export interface ExportInput {
  readonly revision: number;
  readonly manifestHash: string;
  readonly files: readonly unknown[];
  readonly structure: readonly unknown[];
  readonly nodes: readonly (CodeNode | DocNode)[];
  readonly edges: readonly CodeEdge[];
  readonly claims: readonly ClaimRecord[];
  readonly evidence: readonly EvidenceRecord[];
}

/** The serialized document: fixed key order, every list sorted in UTF-16 code-unit order (EXPORT_FORMAT.md). */
export function serializeExport(x: ExportInput): string {
  const doc = {
    format: EXPORT_FORMAT,
    revision: x.revision,
    manifestHash: x.manifestHash,
    files: x.files,
    structure: x.structure,
    nodes: [...x.nodes].sort((a, b) => byCodeUnit(a.id, b.id)).map(exportNode),
    edges: [...x.edges].sort(compareEdges).map(exportEdge),
    claims: [...x.claims].sort((a, b) => byCodeUnit(a.id, b.id)).map(exportClaim),
    evidence: [...x.evidence].sort((a, b) => byCodeUnit(a.id, b.id)).map(exportEvidence),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export async function exportHead(rt: DevRuntime): Promise<Result<string, DomainError>> {
  const head = await rt.index.store.head();
  if (head === null) return err(domainError('INDEX_NOT_READY', 'nothing has been published yet'));
  const files = await rt.index.store.filesAt(head.seq);
  if (!files.ok) return files;
  const structure = await rt.index.store.structureAt(head.seq);
  if (!structure.ok) return structure;
  const graph = await rt.index.store.graphAt(head.seq);
  if (!graph.ok) return graph;
  const docNodes = await rt.index.store.docNodesAt(head.seq);
  if (!docNodes.ok) return docNodes;
  const claims = await rt.index.store.claimsAt(head.seq);
  if (!claims.ok) return claims;
  const manifest = buildManifest(files.value, new NodeHasher());
  if (!manifest.ok) return manifest;
  return ok(
    serializeExport({
      revision: head.seq,
      manifestHash: manifest.value.manifestHash,
      files: manifest.value.entries,
      structure: structure.value,
      nodes: [...graph.value.nodes, ...docNodes.value],
      edges: graph.value.edges,
      claims: claims.value.claims,
      evidence: claims.value.evidence,
    }),
  );
}
