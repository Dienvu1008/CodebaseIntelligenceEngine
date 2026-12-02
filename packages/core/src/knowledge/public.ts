// Published language of the knowledge context, including provenance (FF-BND-001).
// Phase 03: the RelationType registry (P03-04) and claims with explicit evidence (P03-05).
// ClaimVerifier is deliberately absent: it is the `@cie/core/verification` subpath (DEPENDENCY_RULES C8).
// Only the token's *type* is published, so `markVerified` can be called but a token cannot be created.
export type {
  GraphNodeKind,
  RegisteredCodeEdgeType,
  RegisteredEdgeStatus,
  RelationFacts,
  RelationSignature,
  RelationStatus,
  RelationType,
  RelationTypeName,
} from './domain/relation-type.js';
export { GRAPH_NODE_KINDS, RELATION_STATUSES, RELATION_TYPES, isRelationTypeName, relationType, relationViolations } from './domain/relation-type.js';
export type {
  ClaimActor,
  ClaimNode,
  ClaimOrigin,
  ClaimStatus,
  Evidence,
  EvidenceInput,
  EvidenceKind,
  EvidenceLocator,
  ClaimFreshness,
  RevisionView,
} from './domain/provenance.js';
export {
  DETERMINISTIC_EVIDENCE_KINDS,
  EVIDENCE_KINDS,
  claimId,
  createEvidence,
  formatActor,
  formatOrigin,
  isDeterministic,
} from './domain/provenance.js';
export { qualifyingEvidence, supportsVerified } from './domain/evidence-support.js';
export type { ClaimProposal, ClaimTransition, ProposedStatus, UserAssertion } from './domain/claim.js';
export type { EvaluableClaim, FreshnessEvaluation } from './domain/staleness.js';
export { StalenessEvaluator } from './domain/staleness.js';
export { KnowledgeClaim } from './domain/claim.js';
export type { VerificationToken } from './domain/verification/claim-verifier.js';
export type {
  ClaimEndpointRecord,
  ClaimRecord,
  ClaimTransitionRecord,
  EvidenceLocatorRecord,
  EvidenceRecord,
} from './domain/claim-record.js';
export { claimRecord, evidenceRecord } from './domain/claim-record.js';
export type { ClaimReader, ClaimSet, ClaimStageStats, ClaimWriter } from './application/ports.js';
