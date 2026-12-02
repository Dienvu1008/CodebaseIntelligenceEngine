/**
 * Claim and evidence storage (Phase 03, P03-14; KNOWLEDGE_GRAPH_DESIGN §5). Same visibility model as nodes and
 * edges: a claim is a revision-scoped row keyed by its stable claim id, a new version closes the old one, and
 * unchanged claims are left alone. A claim that a staging call does not mention is kept (claims are facts no file
 * determines, so a full index does not rebuild them). Evidence is append-only and keyed by its content-derived
 * id, so an item is stored once however many claim versions cite it.
 *
 * The validator re-checks what depends on visibility: both endpoints are visible nodes (KG-001), the endpoint
 * kinds and status satisfy the predicate's signature (KG-002), and every cited evidence item exists (PV-003).
 */
import type Database from 'better-sqlite3';
import { relationViolations, supportsVerified, type CanonicalPath, type ClaimRecord, type ClaimSet, type EvidenceLocatorRecord, type EvidenceRecord, type StageStats } from '@cie/core';
import type { VisibleAt } from './structure-store.js';

/** Thrown inside the staging transaction so partial writes roll back; mapped to a Result by the store. */
export class ClaimStagingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

const byString = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

function nodeKey(db: Database.Database, id: string, owner: string): number {
  const key = db.prepare('select key from node_key where node_id = ?').pluck().get(id) as number | undefined;
  if (key === undefined) throw new ClaimStagingError('KG_001_UNKNOWN_NODE', `claim ${owner} has an endpoint ${id} with no node identity (KG-001)`, { claim: owner, node: id });
  return key;
}

function stageEvidence(db: Database.Database, evidence: readonly EvidenceRecord[]): void {
  const fileKey = db.prepare('select key from file_key where path = ?').pluck();
  const insert = db.prepare(
    `insert or ignore into evidence (evidence_id, kind, producer, seq, content_hash, locator_kind, file_key, start_line, start_col, end_line, end_col, artifact)
     values (@id, @kind, @producer, @seq, @hash, @locatorKind, @file, @sl, @sc, @el, @ec, @artifact)`,
  );
  for (const e of evidence) {
    const l = e.locator;
    let file: number | null = null;
    if (l.kind === 'source') {
      const key = fileKey.get(l.path) as number | undefined;
      if (key === undefined) throw new ClaimStagingError('WS_001_UNKNOWN_FILE', `evidence ${e.id} names ${l.path}, which the store does not know (WS-001)`, { evidence: e.id, file: l.path });
      file = key;
    }
    const r = l.kind === 'source' ? l.range : null;
    insert.run({
      id: e.id,
      kind: e.kind,
      producer: `${e.producer.adapterId}@${e.producer.adapterVersion}+${e.producer.toolVersion}`,
      seq: e.seq,
      hash: e.contentHash,
      locatorKind: l.kind,
      file,
      sl: r?.startLine ?? null,
      sc: r?.startCol ?? null,
      el: r?.endLine ?? null,
      ec: r?.endCol ?? null,
      artifact: l.kind === 'artifact' ? l.artifact : null,
    });
  }
}

/** Upserts claims with version semantics. Call inside the store's write transaction; throws ClaimStagingError. */
export function stageClaims(db: Database.Database, visibleAt: VisibleAt, seq: number, claims: readonly ClaimRecord[], evidence: readonly EvidenceRecord[]): StageStats {
  const supplied = new Set(evidence.map((e) => e.id));
  const stored = db.prepare('select 1 from evidence where evidence_id = ?');
  for (const c of claims) {
    const missing = c.evidence.find((id) => !supplied.has(id) && stored.get(id) === undefined);
    if (missing !== undefined) throw new ClaimStagingError('CLAIM_EVIDENCE_UNKNOWN', `claim ${c.id} cites evidence ${missing}, which was not supplied or stored (PV-003)`, { claim: c.id, evidence: missing });
  }
  const seen = new Set<string>();
  for (const c of claims) {
    if (seen.has(c.id)) throw new ClaimStagingError('SY_002_DUPLICATE_CLAIM', `claim ${c.id} is staged twice (SY-002)`, { claim: c.id });
    seen.add(c.id);
  }
  stageEvidence(db, evidence);
  const stats = { inserted: 0, closed: 0, unchanged: 0 };
  const current = db.prepare(`select c.id, c.data, c.valid_from_seq as from_seq from claim c where c.claim_id = @id and ${visibleAt('c')}`);
  const close = db.prepare('update claim set valid_to_seq = ? where id = ? and valid_to_seq is null');
  const discard = db.prepare('delete from claim where id = ?');
  const knownPredicate = db.prepare('select 1 from relation_type where name = ?');
  const insert = db.prepare(
    `insert into claim (claim_id, predicate, subject_key, object_key, status, freshness, origin, data, valid_from_seq)
     values (@id, @predicate, @subject, @object, @status, @freshness, @origin, @data, @seq)`,
  );
  for (const c of [...claims].sort((a, b) => byString(a.id, b.id))) {
    const data = JSON.stringify(c);
    // The base is the head: staging happens on a revision whose base is the head, and `seq - 1` rows are visible
    // at `seq` until closed here, so the visibility predicate at `seq` finds the version to compare with.
    const old = current.get({ id: c.id, seq }) as { id: number; data: string; from_seq: number } | undefined;
    if (old !== undefined && old.data === data) {
      stats.unchanged++;
      continue;
    }
    if (old !== undefined && (JSON.parse(old.data) as ClaimRecord).status === 'user_asserted' && c.status !== 'user_asserted') {
      throw new ClaimStagingError('PV_005_USER_CLAIM_PROTECTED', `claim ${c.id} is a user assertion and is not changed to ${c.status} by a producer (PV-005)`, { claim: c.id, status: c.status });
    }
    if (knownPredicate.get(c.predicate) === undefined) throw new ClaimStagingError('KG_002_UNKNOWN_PREDICATE', `claim ${c.id} has predicate "${c.predicate}", which is not registered (KG-002)`, { claim: c.id, predicate: c.predicate });
    if (old !== undefined && old.from_seq === seq) {
      discard.run(old.id); // a version this unpublished revision wrote itself: replaced, not versioned
    } else if (old !== undefined) {
      close.run(seq, old.id);
      stats.closed++;
    }
    insert.run({
      id: c.id,
      predicate: c.predicate,
      subject: nodeKey(db, c.subject.id, c.id),
      object: nodeKey(db, c.object.id, c.id),
      status: c.status,
      freshness: c.freshness,
      origin: c.origin,
      data,
      seq,
    });
    stats.inserted++;
  }
  return stats;
}

interface StoredEvidence {
  evidence_id: string;
  kind: EvidenceRecord['kind'];
  producer: string;
  seq: number;
  content_hash: string;
  locator_kind: 'source' | 'artifact';
  path: string | null;
  start_line: number | null;
  start_col: number | null;
  end_line: number | null;
  end_col: number | null;
  artifact: string | null;
}

/** `adapter@version+tool`, split back at the first `@` and the first `+` after it (names contain neither). */
function parseProducer(text: string): EvidenceRecord['producer'] {
  const at = text.indexOf('@');
  const plus = text.indexOf('+', at);
  return { adapterId: text.slice(0, at), adapterVersion: text.slice(at + 1, plus), toolVersion: text.slice(plus + 1) };
}

function locatorOf(r: StoredEvidence): EvidenceLocatorRecord {
  if (r.locator_kind === 'artifact') return { kind: 'artifact', artifact: r.artifact as string };
  const range = r.start_line === null ? null : { startLine: r.start_line, startCol: r.start_col as number, endLine: r.end_line as number, endCol: r.end_col as number };
  return { kind: 'source', path: r.path as CanonicalPath, range };
}

/** The claims visible at `seq` and the evidence they cite, both in id order. */
export function selectClaims(db: Database.Database, visibleAt: VisibleAt, seq: number): ClaimSet {
  const claims = (db.prepare(`select c.data from claim c where ${visibleAt('c')}`).pluck().all({ seq }) as string[]).map((d) => JSON.parse(d) as ClaimRecord).sort((a, b) => byString(a.id, b.id));
  const ids = [...new Set(claims.flatMap((c) => c.evidence))].sort(byString);
  const get = db.prepare(
    `select e.evidence_id, e.kind, e.producer, e.seq, e.content_hash, e.locator_kind, fk.path, e.start_line, e.start_col, e.end_line, e.end_col, e.artifact
     from evidence e left join file_key fk on fk.key = e.file_key where e.evidence_id = ?`,
  );
  const evidence = ids.map((id): EvidenceRecord => {
    const r = get.get(id) as StoredEvidence;
    return { id: r.evidence_id, kind: r.kind, producer: parseProducer(r.producer), seq: r.seq, contentHash: r.content_hash, locator: locatorOf(r) };
  });
  return { claims, evidence };
}

/**
 * PV-001 for one stored claim: a `verified` claim whose freshness is `current` needs evidence that supports it at
 * `seq` (`supportsVerified`: a deterministic kind, observed no later than `seq`, and still matching what its
 * locator points at). A source locator points at a file, and its hash is that file's hash at `seq`. An artifact
 * locator names something the store cannot re-read, so it never supports `verified` here.
 *
 * Only claims written at `seq` are checked, and stale claims are exempt. A claim carried over from an earlier
 * revision whose file has since changed is no publish violation: downgrading it to stale is the job of staleness
 * propagation (Phase 05, violation class DOWNGRADE), and refusing every edit that touches a cited file would block
 * indexing.
 */
function unsupportedVerified(db: Database.Database, visibleAt: VisibleAt, seq: number, claim: ClaimRecord): boolean {
  const item = db.prepare('select e.kind, e.seq, e.content_hash as hash, e.locator_kind as locator, fk.path from evidence e left join file_key fk on fk.key = e.file_key where e.evidence_id = ?');
  const fileHash = db.prepare(`select f.hash from file f join file_key k on k.key = f.file_key where k.path = @path and ${visibleAt('f')}`).pluck();
  return !claim.evidence.some((id) => {
    const e = item.get(id) as { kind: EvidenceRecord['kind']; seq: number; hash: string; locator: string; path: string | null } | undefined;
    if (e === undefined || e.locator !== 'source' || e.path === null) return false;
    return supportsVerified({ kind: e.kind, seq: e.seq, contentHash: e.hash }, (fileHash.get({ path: e.path, seq }) as string | undefined) ?? null, seq);
  });
}

/** KG-001, KG-002, PV-001 and PV-003 over the stored claims visible at `seq`. */
export function claimViolations(db: Database.Database, visibleAt: VisibleAt, seq: number): string[] {
  const rows = db
    .prepare(
      `select c.claim_id, c.predicate, c.status, c.data, c.valid_from_seq as from_seq, s.node_id as subject_id, s.kind as subject_kind, o.node_id as object_id, o.kind as object_kind,
              exists (select 1 from node n where n.node_key = c.subject_key and ${visibleAt('n')}) as subject_ok,
              exists (select 1 from node n where n.node_key = c.object_key and ${visibleAt('n')}) as object_ok
       from claim c join node_key s on s.key = c.subject_key join node_key o on o.key = c.object_key
       where ${visibleAt('c')} order by c.claim_id`,
    )
    .all({ seq }) as Array<{ claim_id: string; predicate: string; status: string; data: string; from_seq: number; subject_id: string; subject_kind: string; object_id: string; object_kind: string; subject_ok: number; object_ok: number }>;
  const hasEvidence = db.prepare('select 1 from evidence where evidence_id = ?');
  // PV-005: a user assertion closed at this revision must not have been replaced by a version that is not one.
  const replaced = db
    .prepare(`select o.claim_id from claim o join claim n on n.claim_id = o.claim_id and n.valid_from_seq = @seq and n.status <> 'user_asserted' where o.valid_to_seq = @seq and o.status = 'user_asserted' order by o.claim_id`)
    .pluck()
    .all({ seq }) as string[];
  const out: string[] = replaced.map((id) => `PV-005: user assertion ${id} was replaced at seq ${seq} by a claim that is not a user assertion`);
  for (const r of rows) {
    if (r.subject_ok === 0 || r.object_ok === 0) out.push(`KG-001: claim ${r.claim_id} has an endpoint not visible at seq ${seq} (${r.subject_ok === 0 ? r.subject_id : r.object_id})`);
    for (const v of relationViolations({ type: r.predicate, fromKind: r.subject_kind, toKind: r.object_kind, status: r.status }, `claim ${r.claim_id}`)) out.push(v);
    const record = JSON.parse(r.data) as ClaimRecord;
    if ((r.status === 'user_asserted') !== record.origin.startsWith('page:')) {
      out.push(`PV-005: claim ${r.claim_id} is ${r.status} with origin ${record.origin}: only page claims are user assertions, and every page claim is one`);
    }
    if (r.status === 'verified' && record.freshness === 'current' && r.from_seq === seq && unsupportedVerified(db, visibleAt, seq, record)) {
      out.push(`PV-001: claim ${r.claim_id} is verified and current but no deterministic evidence matches the content of its file at seq ${seq}`);
    }
    for (const id of record.evidence) {
      if (hasEvidence.get(id) === undefined) out.push(`PV-003: claim ${r.claim_id} cites evidence ${id}, which is not stored`);
    }
  }
  return out;
}
