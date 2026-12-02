/**
 * PV-001 in one place (DOMAIN_INVARIANTS): which evidence can support a `verified` claim. ClaimVerifier and the
 * StalenessEvaluator use `qualifyingEvidence` over a revision view; the publish check in the store uses
 * `supportsVerified` over file hashes it reads itself. Both are the same rule.
 */
import { isDeterministic, type Evidence, type EvidenceKind, type RevisionView } from './provenance.js';

/**
 * The PV-001 test for one evidence item: a deterministic kind, observed no later than revision `at`, and still
 * matching the content its locator points at (`current` is that content's hash at `at`, or null).
 */
export function supportsVerified(e: { readonly kind: EvidenceKind; readonly seq: number; readonly contentHash: string }, current: string | null, at: number): boolean {
  return isDeterministic(e.kind) && e.seq <= at && current === e.contentHash;
}

/** The evidence items that can support `verified` at `view.seq`. */
export function qualifyingEvidence(evidence: readonly Evidence[], view: RevisionView): readonly Evidence[] {
  return evidence.filter((e) => supportsVerified(e, view.currentHash(e.locator), view.seq));
}