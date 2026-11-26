/**
 * Claim persistence ports (Phase 03, P03-14). Claims are semantic facts that no file determines, so unlike
 * nodes and edges they are not rebuilt by a full index: a revision keeps the claims of its base unless a
 * staging call replaces them. The first producer of claims (the LLM intake, Phase 07, or the Markdown reader,
 * Phase 04) will call `stageClaims`; until then the claim set of a workspace is empty.
 */
import type { DomainError, Result, RevisionSeq } from '../../shared-kernel/index.js';
import type { ClaimRecord, EvidenceRecord } from '../domain/claim-record.js';

export interface ClaimSet {
  /** Sorted by claim id. */
  readonly claims: readonly ClaimRecord[];
  /** Only the evidence items cited by `claims`, sorted by evidence id. */
  readonly evidence: readonly EvidenceRecord[];
}

export interface ClaimStageStats {
  readonly inserted: number;
  readonly closed: number;
  readonly unchanged: number;
}

export interface ClaimWriter {
  /**
   * Upserts claims and their evidence into a revision that completed graph staging: a claim whose record
   * changed gets a new version (the old one is closed at `seq`), an unchanged claim is left alone, and a claim
   * that is not mentioned is kept. Evidence is append-only: an item is stored once. Fails with
   * KG_001_UNKNOWN_NODE (an endpoint has no node identity), CLAIM_EVIDENCE_UNKNOWN (a claim cites evidence not
   * supplied or stored) or WS_001_UNKNOWN_FILE (source evidence names a file the store does not know), and then
   * writes nothing.
   */
  stageClaims(seq: RevisionSeq, claims: readonly ClaimRecord[], evidence: readonly EvidenceRecord[]): Promise<Result<ClaimStageStats, DomainError>>;
}

export interface ClaimReader {
  /** The claims visible at a published seq, with the evidence they cite. */
  claimsAt(seq: RevisionSeq): Promise<Result<ClaimSet, DomainError>>;
}
