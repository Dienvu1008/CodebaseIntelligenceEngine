/**
 * SQLite IndexStore (ADR-0015): revision metadata, staging, validation, compare-and-swap publish and
 * abandon, plus the revision-pinned file read model.
 *
 * Every write runs in one transaction that first checks the writer still owns the lease (SN-004), so a
 * writer whose lease expired cannot keep writing. Reads are pinned to a published seq and filter rows
 * through `visibleAt` (SN-003). Published rows are never updated in place, except setting valid_to_seq to
 * a later seq (SN-007); graph staging completes `file.line_count` only on rows the staging revision introduced.
 */
import type Database from 'better-sqlite3';
import {
  canonicalizePath,
  changeSeq,
  decidePublish,
  domainError,
  err,
  ok,
  parseContentHash,
  revisionSeq,
  revisionTransition,
  type ChangeSeq,
  type Clock,
  type DomainError,
  type FileManifestReader,
  type HeadState,
  type JobId,
  type ManifestEntry,
  type Result,
  type RevisionRecord,
  type RevisionSeq,
  type RevisionStatus,
  type RevisionStore,
  type RevisionWriter,
  type SkipReason,
  type SpanSample,
  type StageStats,
  type StructuralNode,
  type CodeEdge,
  type CodeGraph,
  type CodeGraphReader,
  type CodeNode,
  type SymbolHit,
  type SymbolQuery,
  type SymbolSearch,
  type ClaimReader,
  type ClaimRecord,
  type DocNode,
  type DocStageStats,
  type DocStaging,
  type ClaimSet,
  type ClaimWriter,
  type EvidenceRecord,
  type GraphReadModel,
  type NeighborRequest,
  type NeighborResult,
  type NodeId,
  type TraversalRequest,
  type TraversalResult,
  clampSearchLimit,
  searchTerms,
  SYMBOL_KINDS,
} from '@cie/core';
import { GraphStagingError, graphViolations, sampleSymbolSpans, selectGraph, stageGraph, type GraphStageStats } from './graph-store.js';
import { neighbors as graphNeighbors, nodeExists as graphNodeExists, traverse as graphTraverse } from './graph-read.js';
import { ClaimStagingError, claimViolations, selectClaims, stageClaims } from './claim-store.js';
import { DocStagingError, docViolations, selectDocNodes, stageDocumentation } from './doc-store.js';

import { searchSymbols, syncSearchIndex } from './search-store.js';
import { SqliteLeaseManager } from './lease.js';
import { nodeViolations, selectNodes, stageNodes, toStructuralNode } from './structure-store.js';

/** index_revision.staged: 0 nothing, 1 manifest, 2 manifest + structure, 3 manifest + structure + code graph. */
const STAGED_MANIFEST = 1;
const STAGED_STRUCTURE = 2;
const STAGED_COMPLETE = 3;

/** The single source of the visibility predicate (FF-BND-003). Binds the named parameter @seq. */
export const visibleAt = (alias: string): string =>
  `${alias}.valid_from_seq <= @seq and (${alias}.valid_to_seq is null or ${alias}.valid_to_seq > @seq)`;

interface RevisionRow {
  seq: number;
  base_seq: number | null;
  status: RevisionStatus;
  watermark: number;
  job_id: string;
  staged: number;
}

interface FileRow {
  id: number;
  file_key: number;
  path: string;
  status: 'indexed' | 'skipped';
  hash: string | null;
  skip_reason: string | null;
  size: number;
  lang: string | null;
}

const must = <T>(r: Result<T, DomainError>): T => {
  if (!r.ok) throw new Error(`invariant broken in stored data: ${r.error.code}`);
  return r.value;
};

function toRecord(row: RevisionRow): RevisionRecord {
  return {
    seq: must(revisionSeq(row.seq)),
    baseSeq: row.base_seq === null ? null : must(revisionSeq(row.base_seq)),
    status: row.status,
    watermark: must(changeSeq(row.watermark)),
    jobId: row.job_id as JobId,
  };
}

function toEntry(row: FileRow): ManifestEntry {
  const path = must(canonicalizePath(row.path));
  return row.status === 'indexed'
    ? { path, status: 'indexed', hash: must(parseContentHash(row.hash ?? '')), size: row.size, language: row.lang }
    : { path, status: 'skipped', reason: row.skip_reason as SkipReason, size: row.size };
}

const sameVersion = (row: FileRow, e: ManifestEntry): boolean =>
  e.status === 'indexed'
    ? row.status === 'indexed' && row.hash === e.hash && row.size === e.size && row.lang === e.language
    : row.status === 'skipped' && row.skip_reason === e.reason && row.size === e.size;

export class SqliteIndexStore implements RevisionStore, RevisionWriter, FileManifestReader, CodeGraphReader, SymbolSearch, GraphReadModel, ClaimWriter, ClaimReader {
  readonly lease: SqliteLeaseManager;

  constructor(
    private readonly db: Database.Database,
    private readonly clock: Clock,
    /** Lease holder id of this process. Writes are refused unless it owns a live lease. */
    private readonly holder: string,
  ) {
    this.lease = new SqliteLeaseManager(db, clock);
  }

  // ---------------------------------------------------------------- read side

  async head(): Promise<HeadState | null> {
    const row = this.db.prepare('select current_seq, watermark from workspace_head where id = 1').get() as { current_seq: number | null; watermark: number };
    return row.current_seq === null ? null : { seq: must(revisionSeq(row.current_seq)), watermark: must(changeSeq(row.watermark)) };
  }

  async get(seq: RevisionSeq): Promise<RevisionRecord | null> {
    const row = this.db.prepare('select * from index_revision where seq = ?').get(seq) as RevisionRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  async listUnfinished(): Promise<readonly RevisionRecord[]> {
    const rows = this.db.prepare("select * from index_revision where status in ('building','validating') order by seq").all() as RevisionRow[];
    return rows.map(toRecord);
  }

  /** Files visible at a published revision (SN-003: staging and abandoned seqs are never readable). */
  async filesAt(seq: RevisionSeq): Promise<Result<readonly ManifestEntry[], DomainError>> {
    const rev = this.db.prepare('select status from index_revision where seq = ?').get(seq) as { status: RevisionStatus } | undefined;
    if (rev === undefined || (rev.status !== 'published' && rev.status !== 'superseded')) {
      return err(domainError('REVISION_NOT_VISIBLE', 'only published revisions can be read', { seq }));
    }
    return ok(this.selectFiles(seq).map(toEntry));
  }

  async structureAt(seq: RevisionSeq): Promise<Result<readonly StructuralNode[], DomainError>> {
    const visible = this.requirePublished(seq);
    if (!visible.ok) return visible;
    return ok(selectNodes(this.db, visibleAt, seq).map(toStructuralNode));
  }

  async graphAt(seq: RevisionSeq): Promise<Result<{ readonly nodes: readonly CodeNode[]; readonly edges: readonly CodeEdge[] }, DomainError>> {
    const visible = this.requirePublished(seq);
    if (!visible.ok) return visible;
    return ok(selectGraph(this.db, visibleAt, seq));
  }

  async searchSymbols(seq: RevisionSeq, query: SymbolQuery): Promise<Result<{ readonly hits: readonly SymbolHit[]; readonly truncated: boolean }, DomainError>> {
    const head = await this.head();
    if (head === null || head.seq !== seq) return err(domainError('SEARCH_HEAD_ONLY', 'symbol search is available for the head revision only', { seq, head: head?.seq ?? null }));
    const terms = searchTerms(query.text);
    if (!terms.ok) return terms;
    const kinds = query.kinds?.filter((k) => SYMBOL_KINDS.includes(k));
    return ok(searchSymbols(this.db, visibleAt, seq, terms.value, clampSearchLimit(query.limit), kinds));
  }

  // --------------------------------------------------------------- graph read model (KG-004)

  async traverse(seq: RevisionSeq, request: TraversalRequest): Promise<Result<TraversalResult, DomainError>> {
    const visible = this.requirePublished(seq);
    return visible.ok ? graphTraverse(this.db, visibleAt, seq, request) : visible;
  }

  async neighbors(seq: RevisionSeq, request: NeighborRequest): Promise<Result<NeighborResult, DomainError>> {
    const visible = this.requirePublished(seq);
    return visible.ok ? graphNeighbors(this.db, visibleAt, seq, request) : visible;
  }

  async nodeExists(seq: RevisionSeq, start: NodeId): Promise<Result<boolean, DomainError>> {
    const visible = this.requirePublished(seq);
    return visible.ok ? graphNodeExists(this.db, visibleAt, seq, start) : visible;
  }

  private requirePublished(seq: RevisionSeq): Result<true, DomainError> {
    const rev = this.db.prepare('select status from index_revision where seq = ?').get(seq) as { status: RevisionStatus } | undefined;
    if (rev === undefined || (rev.status !== 'published' && rev.status !== 'superseded')) {
      return err(domainError('REVISION_NOT_VISIBLE', 'only published revisions can be read', { seq }));
    }
    return ok(true);
  }

  private selectFiles(seq: number): FileRow[] {
    // Ordering uses the UTF-16 code-unit order of canonical paths. SQLite's default BINARY collation
    // compares UTF-8 bytes, which orders astral characters differently, so the final sort is in JS (WS-004).
    const rows = this.db
      .prepare(`select f.id, f.file_key, k.path, f.status, f.hash, f.skip_reason, f.size, f.lang
                from file f join file_key k on k.key = f.file_key where ${visibleAt('f')}`)
      .all({ seq }) as FileRow[];
    return rows.sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1));
  }

  // ---------------------------------------------------------------- write side

  /** Runs `fn` in one transaction, after verifying that this process owns a live lease (SN-004). */
  private write<T>(fn: () => Result<T, DomainError>): Result<T, DomainError> {
    try {
      return this.db.transaction(() => {
        if (!this.lease.holds(this.holder)) return err(domainError('LEASE_NOT_HELD', 'writes require a live index lease (SN-004)'));
        return fn();
      }).immediate();
    } catch (e) {
      if (e instanceof StructureStagingError) {
        return err(domainError('WS_001_UNKNOWN_FILE', 'a structural node references a file the store does not know (WS-001)', { node: e.nodeId, file: e.file }));
      }
      if (e instanceof GraphStagingError || e instanceof ClaimStagingError || e instanceof DocStagingError) return err(domainError(e.code, e.message, e.details));
      throw e;
    }
  }

  private revisionRow(seq: number): RevisionRow | undefined {
    return this.db.prepare('select * from index_revision where seq = ?').get(seq) as RevisionRow | undefined;
  }

  private setStatus(row: RevisionRow, to: RevisionStatus): Result<void, DomainError> {
    const t = revisionTransition(row.status, to);
    if (!t.ok) return t;
    this.db.prepare('update index_revision set status = ? where seq = ?').run(to, row.seq);
    return ok(undefined);
  }

  async begin(base: RevisionSeq | null, jobId: JobId): Promise<Result<RevisionRecord, DomainError>> {
    return this.write(() => {
      const head = (this.db.prepare('select current_seq from workspace_head where id = 1').get() as { current_seq: number | null }).current_seq;
      if (head !== base) return err(domainError('PUBLISH_CONFLICT', 'base is not the current head', { expectedBase: base, actualHead: head }));
      const open = this.db.prepare("select seq from index_revision where status in ('building','validating')").get() as { seq: number } | undefined;
      if (open !== undefined) return err(domainError('STAGING_IN_PROGRESS', 'another revision is still being built', { seq: open.seq }));
      const next = ((this.db.prepare('select max(seq) as m from index_revision').get() as { m: number | null }).m ?? 0) + 1;
      this.db
        .prepare("insert into index_revision (seq, base_seq, status, watermark, job_id, created_at_ms) values (?, ?, 'building', 0, ?, ?)")
        .run(next, base, jobId, this.clock.nowMs());
      return ok(toRecord(this.revisionRow(next) as RevisionRow));
    });
  }

  async stageManifest(seq: RevisionSeq, entries: readonly ManifestEntry[]): Promise<Result<StageStats, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined || rev.status !== 'building') return err(domainError('NOT_STAGING', 'revision is not in status building', { seq }));
      if (rev.staged !== 0) return err(domainError('ALREADY_STAGED', 'the manifest of this revision was already staged', { seq }));
      const baseRows = rev.base_seq === null ? [] : this.selectFiles(rev.base_seq);
      const byPath = new Map(baseRows.map((r) => [r.path, r]));
      const stats = { inserted: 0, closed: 0, unchanged: 0 };
      const keyOf = this.db.prepare('select key from file_key where path = ?').pluck();
      const addKey = this.db.prepare('insert into file_key (path) values (?)');
      const close = this.db.prepare('update file set valid_to_seq = ? where id = ? and valid_to_seq is null');
      const insert = this.db.prepare(
        'insert into file (file_key, status, hash, skip_reason, size, lang, valid_from_seq) values (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const e of entries) {
        const old = byPath.get(e.path);
        byPath.delete(e.path);
        if (old !== undefined && sameVersion(old, e)) {
          stats.unchanged++;
          continue;
        }
        if (old !== undefined) {
          close.run(seq, old.id);
          stats.closed++;
        }
        const key = (keyOf.get(e.path) as number | undefined) ?? Number(addKey.run(e.path).lastInsertRowid);
        if (e.status === 'indexed') insert.run(key, 'indexed', e.hash, null, e.size, e.language, seq);
        else insert.run(key, 'skipped', null, e.reason, e.size, null, seq);
        stats.inserted++;
      }
      for (const removed of byPath.values()) {
        close.run(seq, removed.id);
        stats.closed++;
      }
      this.db.prepare('update index_revision set staged = ? where seq = ?').run(STAGED_MANIFEST, seq);
      return ok(stats);
    });
  }

  async stageStructure(seq: RevisionSeq, nodes: readonly StructuralNode[]): Promise<Result<StageStats, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined || rev.status !== 'building') return err(domainError('NOT_STAGING', 'revision is not in status building', { seq }));
      if (rev.staged !== STAGED_MANIFEST) {
        return err(domainError('STAGING_ORDER', 'stage the manifest exactly once before the structure', { seq, staged: rev.staged }));
      }
      const r = stageNodes(this.db, visibleAt, seq, rev.base_seq, nodes);
      if (!r.ok) {
        // Thrown inside the transaction so that the partial node writes roll back; mapped to a Result below.
        throw new StructureStagingError(r.nodeId, r.file);
      }
      this.db.prepare('update index_revision set staged = ? where seq = ?').run(STAGED_STRUCTURE, seq);
      return ok(r.stats);
    });
  }

  async stageGraph(seq: RevisionSeq, graph: CodeGraph): Promise<Result<GraphStageStats, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined || rev.status !== 'building') return err(domainError('NOT_STAGING', 'revision is not in status building', { seq }));
      if (rev.staged !== STAGED_STRUCTURE) {
        return err(domainError('STAGING_ORDER', 'stage the manifest and the structure exactly once before the code graph', { seq, staged: rev.staged }));
      }
      const stats = stageGraph(this.db, visibleAt, seq, rev.base_seq, graph); // throws GraphStagingError -> rollback
      this.db.prepare('update index_revision set staged = ? where seq = ?').run(STAGED_COMPLETE, seq);
      return ok(stats);
    });
  }

  /** Optional fourth staging step (P03-14): after the graph, before validation; see ClaimWriter. */
  async stageClaims(seq: RevisionSeq, claims: readonly ClaimRecord[], evidence: readonly EvidenceRecord[]): Promise<Result<StageStats, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined || rev.status !== 'building') return err(domainError('NOT_STAGING', 'revision is not in status building', { seq }));
      if (rev.staged !== STAGED_COMPLETE) return err(domainError('STAGING_ORDER', 'stage the manifest, the structure and the code graph before the claims', { seq, staged: rev.staged }));
      return ok(stageClaims(this.db, visibleAt, seq, claims, evidence)); // throws ClaimStagingError -> rollback
    });
  }

  /** The documentation step (P04-06b): page and concept nodes plus the page producer's user assertions. After the graph, before validation. */
  async stageDocs(seq: RevisionSeq, docs: DocStaging): Promise<Result<DocStageStats, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined || rev.status !== 'building') return err(domainError('NOT_STAGING', 'revision is not in status building', { seq }));
      if (rev.staged !== STAGED_COMPLETE) return err(domainError('STAGING_ORDER', 'stage the manifest, the structure and the code graph before the documentation', { seq, staged: rev.staged }));
      return ok(stageDocumentation(this.db, visibleAt, seq, rev.base_seq, docs)); // throws DocStagingError / ClaimStagingError -> rollback
    });
  }

  async docNodesAt(seq: RevisionSeq): Promise<Result<readonly DocNode[], DomainError>> {
    const visible = this.requirePublished(seq);
    return visible.ok ? ok(selectDocNodes(this.db, visibleAt, seq)) : visible;
  }

  async claimsAt(seq: RevisionSeq): Promise<Result<ClaimSet, DomainError>> {
    const visible = this.requirePublished(seq);
    return visible.ok ? ok(selectClaims(this.db, visibleAt, seq)) : visible;
  }

  async markValidating(seq: RevisionSeq): Promise<Result<void, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      return rev === undefined ? err(domainError('REVISION_NOT_FOUND', 'unknown revision', { seq })) : this.setStatus(rev, 'validating');
    });
  }

  /** RevisionValidator checks (Phase 01 subset: WS-001 a for file records, head uniqueness, FK integrity). */
  async validate(seq: RevisionSeq): Promise<readonly string[]> {
    return this.validateSync(seq);
  }

  async sampleSpans(seq: RevisionSeq, sample: number | null): Promise<Result<SpanSample, DomainError>> {
    const rev = this.revisionRow(seq);
    if (rev === undefined) return err(domainError('REVISION_NOT_FOUND', 'unknown revision', { seq }));
    if (rev.status !== 'building' && rev.status !== 'validating') return err(domainError('NOT_STAGING', 'span samples are taken before publish', { seq }));
    return ok(sampleSymbolSpans(this.db, visibleAt, seq, sample));
  }

  /** Synchronous so that publish can re-validate inside its own transaction (no gap between check and swap). */
  private validateSync(seq: number): string[] {
    const violations: string[] = [];
    const rev = this.revisionRow(seq);
    if (rev === undefined) return [`revision ${seq} does not exist`];
    if (rev.staged !== STAGED_COMPLETE) violations.push(`revision ${seq} is not completely staged (manifest, structure and code graph)`);
    violations.push(...nodeViolations(this.db, visibleAt, seq));
    violations.push(...graphViolations(this.db, visibleAt, seq));
    violations.push(...docViolations(this.db, visibleAt, seq));
    violations.push(...claimViolations(this.db, visibleAt, seq));
    const dup = this.db
      .prepare(`select k.path from file f join file_key k on k.key = f.file_key where ${visibleAt('f')} group by f.file_key having count(*) > 1`)
      .pluck()
      .all({ seq }) as string[];
    for (const p of dup) violations.push(`WS-001/SY-002: path visible twice at seq ${seq}: ${p}`);
    const badPaths = this.db
      .prepare(`select k.path from file f join file_key k on k.key = f.file_key where ${visibleAt('f')}`)
      .pluck()
      .all({ seq }) as string[];
    for (const p of badPaths) {
      const c = canonicalizePath(p);
      if (!c.ok || c.value !== p) violations.push(`WS-002: stored path is not canonical: ${p}`);
    }
    const fk = this.db.pragma('foreign_key_check') as unknown[];
    if (fk.length > 0) violations.push(`FF-DAT-001: ${fk.length} foreign-key violation(s)`);
    return violations;
  }

  /**
   * Store-level guarantees: status validating, no validation violations, atomic CAS on the head
   * (SN-002, SN-003). The SN-001 watermark rule (watermark >= the source change set) needs the change
   * set, which only the caller knows, so IndexService checks it with decidePublish before calling this.
   */
  async publish(seq: RevisionSeq, watermark: ChangeSeq): Promise<Result<void, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined) return err(domainError('REVISION_NOT_FOUND', 'unknown revision', { seq }));
      const head = (this.db.prepare('select current_seq from workspace_head where id = 1').get() as { current_seq: number | null }).current_seq;
      const decision = decidePublish({
        candidate: { ...toRecord(rev), watermark },
        headSeq: head === null ? null : must(revisionSeq(head)),
        sourceMaxChangeSeq: watermark, // see the doc comment: SN-001 is the caller's check
        violations: this.validateSync(seq),
      });
      if (!decision.ok) return decision;
      // Compare-and-swap: succeeds only if the head is still the revision's base (SN-002).
      const swapped = this.db
        .prepare('update workspace_head set current_seq = ?, watermark = ? where id = 1 and current_seq is ?')
        .run(seq, watermark, rev.base_seq).changes;
      if (swapped !== 1) return err(domainError('PUBLISH_CONFLICT', 'the head moved during publish', { expectedBase: rev.base_seq }));
      this.db.prepare('update index_revision set watermark = ?, published_at_ms = ? where seq = ?').run(watermark, this.clock.nowMs(), seq);
      const published = this.setStatus(rev, 'published');
      if (!published.ok) return published;
      syncSearchIndex(this.db, seq); // head-only search moves with the head, in the same transaction
      if (rev.base_seq !== null) {
        const prev = this.revisionRow(rev.base_seq);
        if (prev !== undefined && prev.status === 'published') this.setStatus(prev, 'superseded');
      }
      return ok(undefined);
    });
  }

  async abandon(seq: RevisionSeq, reason: string): Promise<Result<void, DomainError>> {
    return this.write(() => {
      const rev = this.revisionRow(seq);
      if (rev === undefined) return err(domainError('REVISION_NOT_FOUND', 'unknown revision', { seq }));
      const status = this.setStatus(rev, 'abandoned');
      if (!status.ok) return status;
      // ADR-0015 §5: remove what the revision introduced, re-open what it closed.
      for (const table of ['edge', 'node', 'file']) {
        this.db.prepare(`delete from ${table} where valid_from_seq = ?`).run(seq);
        this.db.prepare(`update ${table} set valid_to_seq = null where valid_to_seq = ?`).run(seq);
      }
      this.db.prepare('update index_revision set abandon_reason = ? where seq = ?').run(reason, seq);
      return ok(undefined);
    });
  }
}

/** Internal signal used to roll back a structure-staging transaction; never escapes the store. */
class StructureStagingError extends Error {
  constructor(
    readonly nodeId: string,
    readonly file: string,
  ) {
    super(`node ${nodeId} references unknown file ${file}`);
  }
}
