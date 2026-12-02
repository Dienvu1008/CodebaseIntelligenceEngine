/** Types of the documentation staging step (P04-06b), kept apart from the main ports. */
import type { DocNode } from '../../documentation/public.js';
import type { ClaimRecord, EvidenceRecord } from '../../knowledge/public.js';

/** The same shape as StageStats in ports.ts, repeated here so that the two files do not import each other. */
interface Counts {
  readonly inserted: number;
  readonly closed: number;
  readonly unchanged: number;
}

export interface DocStaging {
  readonly nodes: readonly DocNode[];
  readonly claims: readonly ClaimRecord[];
  readonly evidence: readonly EvidenceRecord[];
}

export interface DocStageStats {
  readonly nodes: Counts;
  readonly claims: Counts;
  /** Page-origin user assertions closed because their page no longer asserts them. */
  readonly retracted: number;
}