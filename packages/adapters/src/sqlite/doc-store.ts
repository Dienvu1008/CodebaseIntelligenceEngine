/**
 * Documentation storage (Phase 04, P04-06b): page and concept nodes, and the page producer's user assertions.
 * Same version semantics as the code graph (ADR-0015): a node row identical to the base revision's is kept, a
 * changed row is closed and re-inserted, a row that no longer appears is closed. A node version is its canonical
 * JSON (`data`).
 *
 * The user assertions of pages are the one claim set that is replaced as a whole. Any other producer's claims
 * persist until they are re-staged (see claim-store); a page's assertions follow the page: an assertion that the
 * page no longer makes is retracted, and an assertion whose evidence (the front matter that was read) is unchanged
 * keeps the version already stored, with its original history. Only this path may close a user assertion (PV-005).
 */
import type Database from 'better-sqlite3';
import type { ClaimRecord, DocNode, DocStageStats, DocStaging, StageStats } from '@cie/core';
import type { VisibleAt } from './structure-store.js';
import { stageClaims } from './claim-store.js';

export const DOC_KINDS_SQL = "('page','concept')";

/** Thrown inside the staging transaction so partial writes roll back; mapped to a Result by the store. */
export class DocStagingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

const byString = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

interface Version {
  id: number;
  ident: string;
  data: string;
}

function baseNodes(db: Database.Database, visibleAt: VisibleAt, seq: number | null): Map<string, Version> {
  if (seq === null) return new Map();
  const rows = db.prepare(`select n.id, k.node_id as ident, n.data from node n join node_key k on k.key = n.node_key where ${visibleAt('n')} and n.kind in ${DOC_KINDS_SQL}`).all({ seq }) as Version[];
  return new Map(rows.map((r) => [r.ident, r]));
}

function nodeKey(db: Database.Database, id: string, kind: string): number {
  const row = db.prepare('select key, kind from node_key where node_id = ?').get(id) as { key: number; kind: string } | undefined;
  if (row === undefined) return Number(db.prepare('insert into node_key (node_id, kind) values (?, ?)').run(id, kind).lastInsertRowid);
  if (row.kind !== kind) throw new DocStagingError('NODE_KIND_CONFLICT', `${id} is a ${row.kind}, not a ${kind}`, { node: id });
  return row.key;
}

function stageNodes(db: Database.Database, seq: number, base: Map<string, Version>, nodes: readonly DocNode[]): StageStats {
  const stats = { inserted: 0, closed: 0, unchanged: 0 };
  const ids = new Set<string>();
  const close = db.prepare('update node set valid_to_seq = ? where id = ? and valid_to_seq is null');
  const insert = db.prepare('insert into node (node_key, kind, name, file_key, data, valid_from_seq) values (@key, @kind, @name, @file, @data, @seq)');
  const fileKey = db.prepare('select key from file_key where path = ?').pluck();
  for (const n of nodes) {
    if (ids.has(n.id)) throw new DocStagingError('SY_002_DUPLICATE_NODE', `node ${n.id} is staged twice (SY-002)`, { node: n.id });
    ids.add(n.id);
    const data = JSON.stringify(n);
    const old = base.get(n.id);
    base.delete(n.id);
    if (old !== undefined && old.data === data) {
      stats.unchanged++;
      continue;
    }
    if (old !== undefined) {
      close.run(seq, old.id);
      stats.closed++;
    }
    let file: number | null = null;
    if (n.file !== null) {
      file = (fileKey.get(n.file) as number | undefined) ?? null;
      if (file === null) throw new DocStagingError('WS_001_UNKNOWN_FILE', `page ${n.id} is backed by ${n.file}, which the store does not know (WS-001)`, { node: n.id, file: n.file });
    }
    insert.run({ key: nodeKey(db, n.id, n.kind), kind: n.kind, name: n.name, file, data, seq });
    stats.inserted++;
  }
  for (const removed of base.values()) {
    close.run(seq, removed.id);
    stats.closed++;
  }
  return stats;
}

/** Substitutes the stored version for every claim whose stored evidence set is identical, so its history stays. */
function reuseStored(db: Database.Database, visibleAt: VisibleAt, seq: number, claims: readonly ClaimRecord[]): ClaimRecord[] {
  const stored = db.prepare(`select c.data from claim c where c.claim_id = @id and ${visibleAt('c')}`).pluck();
  return claims.map((c) => {
    const data = stored.get({ id: c.id, seq }) as string | undefined;
    if (data === undefined) return c;
    const old = JSON.parse(data) as ClaimRecord;
    return old.status === c.status && old.evidence.join('\u0000') === c.evidence.join('\u0000') ? old : c;
  });
}

/** Closes the page-origin user assertions visible at the base that this revision does not assert any more. */
function retract(db: Database.Database, seq: number, keep: readonly string[]): number {
  const r = db
    .prepare(
      `update claim set valid_to_seq = @seq
       where valid_to_seq is null and valid_from_seq < @seq and status = 'user_asserted' and origin like 'page:%'
         and claim_id not in (select value from json_each(@keep))`,
    )
    .run({ seq, keep: JSON.stringify([...keep]) });
  return r.changes;
}

/** Stages the documentation of a revision. Call inside the store's write transaction; throws DocStagingError or ClaimStagingError. */
export function stageDocumentation(db: Database.Database, visibleAt: VisibleAt, seq: number, baseSeq: number | null, docs: DocStaging): DocStageStats {
  const nodes = stageNodes(db, seq, baseNodes(db, visibleAt, baseSeq), docs.nodes);
  const claims = stageClaims(db, visibleAt, seq, reuseStored(db, visibleAt, seq, docs.claims), docs.evidence);
  const retracted = retract(db, seq, docs.claims.map((c) => c.id));
  return { nodes, claims, retracted };
}

/** The page and concept nodes visible at `seq`, in id order. */
export function selectDocNodes(db: Database.Database, visibleAt: VisibleAt, seq: number): DocNode[] {
  const rows = db.prepare(`select n.data from node n where ${visibleAt('n')} and n.kind in ${DOC_KINDS_SQL}`).pluck().all({ seq }) as string[];
  return rows.map((d) => JSON.parse(d) as DocNode).sort((a, b) => byString(a.id, b.id));
}

/** KG-003 for pages: a page node is backed by a file visible at `seq`; a concept node has no file. */
export function docViolations(db: Database.Database, visibleAt: VisibleAt, seq: number): string[] {
  const unbacked = db
    .prepare(
      `select k.node_id from node n join node_key k on k.key = n.node_key
       where ${visibleAt('n')} and n.kind = 'page'
         and (n.file_key is null or not exists (select 1 from file f where f.file_key = n.file_key and ${visibleAt('f')}))
       order by k.node_id`,
    )
    .pluck()
    .all({ seq }) as string[];
  const kindMismatch = db
    .prepare(`select k.node_id from node n join node_key k on k.key = n.node_key where ${visibleAt('n')} and n.kind in ${DOC_KINDS_SQL} and k.kind <> n.kind order by k.node_id`)
    .pluck()
    .all({ seq }) as string[];
  return [
    ...unbacked.map((id) => `KG-003: page ${id} has no backing file visible at seq ${seq}`),
    ...kindMismatch.map((id) => `KG-003: documentation node ${id} has a node kind that disagrees with its identity`),
  ];
}
