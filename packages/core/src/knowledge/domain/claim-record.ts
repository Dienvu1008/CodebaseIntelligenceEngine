/**
 * Plain, canonical records of claims and evidence (Phase 03, P03-14): what the store persists and the export
 * writes. They are rebuilt field by field with a declared key order, so the serialization never depends on how
 * an object was created. A record is a *view* of a claim: only `KnowledgeClaim` and `createEvidence` create
 * claims and evidence, and nothing here can create `verified` status (PV-002).
 *
 *  - `ClaimRecord.evidence` lists evidence ids in sorted order; the evidence items themselves are separate
 *    records, shared by every claim version that cites them (evidence ids are content-derived).
 *  - Evidence locators keep their discriminant (`source` with an optional range, or `artifact`).
 */
import type { SourceRange } from '../../shared-kernel/index.js';
import type { KnowledgeClaim } from './claim.js';
import type { ClaimFreshness, ClaimStatus, Evidence, EvidenceKind } from './provenance.js';
import { formatOrigin } from './provenance.js';
import type { GraphNodeKind } from './relation-type.js';

export interface ClaimEndpointRecord {
  readonly id: string;
  readonly kind: GraphNodeKind;
}

export interface ClaimTransitionRecord {
  readonly from: ClaimStatus | null;
  readonly to: ClaimStatus;
  readonly actor: string;
  readonly reason: string;
  readonly seq: number;
}

export interface ClaimRecord {
  readonly id: string;
  readonly predicate: string;
  readonly subject: ClaimEndpointRecord;
  readonly object: ClaimEndpointRecord;
  /** `<kind>:<id>`, e.g. `heuristic:py-calls` or `page:auth`. */
  readonly origin: string;
  readonly status: ClaimStatus;
  readonly freshness: ClaimFreshness;
  /** Evidence ids, sorted. */
  readonly evidence: readonly string[];
  readonly history: readonly ClaimTransitionRecord[];
}

export type EvidenceLocatorRecord =
  | { readonly kind: 'source'; readonly path: string; readonly range: SourceRange | null }
  | { readonly kind: 'artifact'; readonly artifact: string };

export interface EvidenceRecord {
  readonly id: string;
  readonly kind: EvidenceKind;
  readonly producer: { readonly adapterId: string; readonly adapterVersion: string; readonly toolVersion: string };
  readonly seq: number;
  readonly contentHash: string;
  readonly locator: EvidenceLocatorRecord;
}

const range = (r: SourceRange): SourceRange => ({ startLine: r.startLine, startCol: r.startCol, endLine: r.endLine, endCol: r.endCol });

export function evidenceRecord(e: Evidence): EvidenceRecord {
  return {
    id: e.id,
    kind: e.kind,
    producer: { adapterId: e.producer.adapterId, adapterVersion: e.producer.adapterVersion, toolVersion: e.producer.toolVersion },
    seq: e.seq,
    contentHash: e.contentHash,
    locator: e.locator.kind === 'artifact' ? { kind: 'artifact', artifact: e.locator.artifact } : { kind: 'source', path: e.locator.path, range: e.locator.range === null ? null : range(e.locator.range) },
  };
}

export function claimRecord(c: KnowledgeClaim): ClaimRecord {
  return {
    id: c.id,
    predicate: c.predicate,
    subject: { id: c.subject.id, kind: c.subject.kind },
    object: { id: c.object.id, kind: c.object.kind },
    origin: formatOrigin(c.origin),
    status: c.status,
    freshness: c.freshness,
    evidence: c.evidence.map((e) => e.id),
    history: c.history.map((h) => ({ from: h.from, to: h.to, actor: h.actor, reason: h.reason, seq: h.seq })),
  };
}
