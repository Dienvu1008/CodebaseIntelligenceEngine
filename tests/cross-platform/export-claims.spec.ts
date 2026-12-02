// P03-14: the claims and evidence of cie-export/3. The golden fixtures export empty sections (no producer writes
// claims yet), so this spec covers the populated case end to end below the CLI:
//  - the store round-trips claims and evidence (stageClaims / claimsAt), versions changed claims without touching
//    published revisions (SN-007), keeps claims a staging call does not mention, and refuses what can never be valid;
//  - the validator re-checks endpoints (KG-001), predicate signatures (KG-002) and cited evidence (PV-003);
//  - serializeExport writes claims and evidence in the declared key order and the declared sort order, whatever
//    order they arrive in (EXPORT_FORMAT.md rules O5, O6).
import path from 'node:path';
import Database from 'better-sqlite3';
import { claimRecord, evidenceRecord, KnowledgeClaim, type ClaimRecord, type EvidenceRecord, type NodeId, type RevisionSeq } from '@cie/core';
import { ClaimVerifier } from '@cie/core/verification';
import { serializeExport } from '@cie/runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { code, evidence, hasher, hash, path as cpath, PRODUCER, seq, source, SYSTEM, unwrap, view } from '../helpers/claims.js';
import { codeGraphOf } from '../helpers/code-graph.js';
import { cseq, job, sandbox, stageAll, type Sandbox } from '../helpers/index-store.js';

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox();
});
afterEach(() => sb.dispose());

const FILES = {
  'src/a.ts': "import { b } from './b';\nexport function a() { return b() }\n",
  'src/b.ts': 'export function b() { return 1 }\n',
};
const A = { id: 'ts:src/a.ts#a(function)' as NodeId, kind: 'symbol' as const };
const B = { id: 'ts:src/b.ts#b(function)' as NodeId, kind: 'symbol' as const };

const common = { actor: SYSTEM, reason: 'test', seq: seq(1) };
const llmEvidence = evidence('llm');
const heuristicEvidence = evidence('heuristic');
// PV-001: a verified claim's evidence must still match the file it points at, so it carries the real content hash.
const compilerEvidence = evidence('compiler', { locator: source('src/b.ts'), contentHash: hash(FILES['src/b.ts']) });

/** inferred (heuristic + llm evidence), unknown (no evidence) and verified (compiler evidence). */
function claims() {
  const inferred = unwrap(KnowledgeClaim.propose({ ...common, subject: A, predicate: 'calls', object: B, origin: { kind: 'heuristic', id: 'h1' }, status: 'inferred', evidence: [heuristicEvidence, llmEvidence] }, hasher));
  const unknown = unwrap(KnowledgeClaim.propose({ ...common, subject: B, predicate: 'calls', object: A, origin: { kind: 'heuristic', id: 'h2' }, status: 'unknown', evidence: [] }, hasher));
  const toVerify = unwrap(KnowledgeClaim.propose({ ...common, subject: A, predicate: 'calls', object: B, origin: { kind: 'heuristic', id: 'h3' }, status: 'inferred', evidence: [compilerEvidence] }, hasher));
  const verified = unwrap(ClaimVerifier.verify(toVerify, view(1, { 'src/b.ts': FILES['src/b.ts'] }), PRODUCER, 'the compiler confirms the call'));
  return { inferred, unknown, verified };
}
const records = (...cs: KnowledgeClaim[]): ClaimRecord[] => cs.map(claimRecord);
const evidenceOf = (...es: ReturnType<typeof evidence>[]): EvidenceRecord[] => es.map(evidenceRecord);

async function writer() {
  const o = await sb.open();
  await o.store.lease.acquire('writer-1', 60_000);
  return o;
}

type Opened = Awaited<ReturnType<typeof writer>>;

/** Begins a revision on the head, stages the files and the graph, and returns its seq. */
async function begin(o: Opened, files: Record<string, string> = FILES): Promise<RevisionSeq> {
  const head = await o.store.head();
  const rev = await o.store.begin(head?.seq ?? null, job(`j-${Math.random()}`));
  if (!rev.ok) throw new Error(rev.error.code);
  const { manifest, graph } = await codeGraphOf(files);
  await stageAll(o, rev.value.seq, manifest, graph);
  return rev.value.seq;
}

async function publish(o: Opened, at: RevisionSeq): Promise<void> {
  await o.store.markValidating(at);
  const published = await o.store.publish(at, cseq(0));
  if (!published.ok) throw new Error(`${published.error.code}: ${JSON.stringify(published.error.details)}`);
}

async function published(o: Opened, cs: ClaimRecord[], es: EvidenceRecord[]): Promise<RevisionSeq> {
  const at = await begin(o);
  const staged = await o.store.stageClaims(at, cs, es);
  if (!staged.ok) throw new Error(staged.error.code);
  await publish(o, at);
  return at;
}

describe('claim storage', () => {
  it('round-trips claims and evidence, returning only the evidence the claims cite, sorted by id', async () => {
    const o = await writer();
    const { inferred, unknown, verified } = claims();
    const uncited = evidence('ast', { locator: source('src/b.ts', 1) });
    const at = await published(o, records(inferred, unknown, verified), evidenceOf(heuristicEvidence, llmEvidence, compilerEvidence, uncited));
    const r = await o.store.claimsAt(at);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.claims).toEqual(records(inferred, unknown, verified).sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(r.value.evidence.map((e) => e.id)).toEqual(evidenceOf(heuristicEvidence, llmEvidence, compilerEvidence).map((e) => e.id).sort());
    expect(r.value.evidence.some((e) => e.id === uncited.id)).toBe(false);
    // The locator discriminant, range and producer survive the round trip.
    const byId = new Map(r.value.evidence.map((e) => [e.id, e]));
    expect(byId.get(llmEvidence.id)?.locator).toEqual({ kind: 'artifact', artifact: expect.stringMatching(/^llm:response:/) });
    expect(byId.get(heuristicEvidence.id)?.locator).toEqual({ kind: 'source', path: 'src/a.ts', range: { startLine: 0, startCol: 0, endLine: 0, endCol: 5 } });
    expect(byId.get(compilerEvidence.id)?.producer).toEqual({ adapterId: 'lang-ts', adapterVersion: '0.1.0', toolVersion: 'typescript@6.0.3' });
    const verifiedOut = r.value.claims.find((c) => c.id === verified.id);
    expect(verifiedOut?.history.map((h) => `${h.from}->${h.to}`)).toEqual(['null->inferred', 'inferred->verified']);
  });

  it('versions a changed claim, leaves unchanged and unmentioned claims alone, and never touches a published revision', async () => {
    const o = await writer();
    const { inferred, unknown, verified } = claims();
    const s1 = await published(o, records(inferred, unknown, verified), evidenceOf(heuristicEvidence, llmEvidence, compilerEvidence));
    const demoted = unwrap(inferred.transition('unknown', SYSTEM, 'evidence invalidated', seq(2)));

    const s2 = await begin(o);
    const staged = await o.store.stageClaims(s2, records(demoted, unknown), []); // verified is not mentioned
    expect(staged.ok && staged.value).toEqual({ inserted: 1, closed: 1, unchanged: 1 });
    await publish(o, s2);

    const at1 = await o.store.claimsAt(s1);
    const at2 = await o.store.claimsAt(s2);
    if (!at1.ok || !at2.ok) throw new Error('read failed');
    expect(at1.value.claims.find((c) => c.id === inferred.id)?.status).toBe('inferred'); // SN-007
    expect(at2.value.claims.find((c) => c.id === inferred.id)?.status).toBe('unknown');
    expect(at2.value.claims.map((c) => c.id).sort()).toEqual([inferred.id, unknown.id, verified.id].sort()); // verified was kept
    // The demoted claim still cites its evidence, so it is still returned with the claim.
    expect(at2.value.evidence.map((e) => e.id)).toContain(heuristicEvidence.id);
  });

  it('replaces a claim staged twice in the same revision instead of versioning it', async () => {
    const o = await writer();
    const { inferred } = claims();
    const at = await begin(o);
    await o.store.stageClaims(at, records(inferred), evidenceOf(heuristicEvidence, llmEvidence));
    const demoted = unwrap(inferred.transition('unknown', SYSTEM, 'r', seq(2)));
    const again = await o.store.stageClaims(at, records(demoted), []);
    expect(again.ok).toBe(true);
    await publish(o, at);
    const r = await o.store.claimsAt(at);
    expect(r.ok && r.value.claims.map((c) => c.status)).toEqual(['unknown']);
  });

  it('refuses what can never be valid, and writes nothing when it does', async () => {
    const o = await writer();
    const { inferred, unknown } = claims();
    const at = await begin(o);
    const ghost = (claim: ClaimRecord): ClaimRecord => ({ ...claim, object: { ...claim.object, id: 'ts:src/ghost.ts#g(function)' } });
    const cases: [string, ClaimRecord[], EvidenceRecord[], string][] = [
      ['an endpoint with no node identity', records(inferred).map(ghost), evidenceOf(heuristicEvidence, llmEvidence), 'KG_001_UNKNOWN_NODE'],
      ['evidence that was not supplied', records(inferred), evidenceOf(heuristicEvidence), 'CLAIM_EVIDENCE_UNKNOWN'],
      ['evidence naming a file the store does not know', records(inferred), evidenceOf(heuristicEvidence, llmEvidence).map((e) => (e.locator.kind === 'source' ? { ...e, locator: { ...e.locator, path: 'src/nowhere.ts' } } : e)), 'WS_001_UNKNOWN_FILE'],
      ['an unregistered predicate', records(unknown).map((c) => ({ ...c, predicate: 'likes' })), [], 'KG_002_UNKNOWN_PREDICATE'],
      ['the same claim twice', [...records(unknown), ...records(unknown)], [], 'SY_002_DUPLICATE_CLAIM'],
    ];
    for (const [label, cs, es, expected] of cases) {
      const r = await o.store.stageClaims(at, cs, es);
      expect(r.ok === false && r.error.code, label).toBe(expected);
    }
    // Nothing leaked through the failed calls: the revision publishes with no claims at all.
    await publish(o, at);
    const r = await o.store.claimsAt(at);
    expect(r.ok && r.value).toEqual({ claims: [], evidence: [] });
  });

  it('requires the graph to be staged first', async () => {
    const o = await writer();
    const rev = await o.store.begin(null, job('j1'));
    if (!rev.ok) throw new Error(rev.error.code);
    expect(code(await o.store.stageClaims(rev.value.seq, [], []))).toBe('STAGING_ORDER');
  });
});

describe('claim validation at publish', () => {
  it('aborts the publish of a claim whose endpoint is no longer visible (KG-001)', async () => {
    const o = await writer();
    const { unknown } = claims();
    const s1 = await published(o, records(unknown), []);
    const next = await o.store.begin(s1, job('j2'));
    if (!next.ok) throw new Error(next.error.code);
    const { manifest, graph } = await codeGraphOf({ 'src/a.ts': FILES['src/a.ts'] }); // b.ts deleted: node b is gone
    await stageAll(o, next.value.seq, manifest, graph);
    await o.store.markValidating(next.value.seq);
    const violations = (await o.store.validate(next.value.seq)).filter((v) => v.startsWith('KG-001: claim'));
    expect(violations).toEqual([`KG-001: claim ${unknown.id} has an endpoint not visible at seq ${next.value.seq} (${B.id})`]);
    const result = await o.store.publish(next.value.seq, cseq(0));
    expect(result.ok === false && result.error.code).toBe('PUBLISH_VALIDATION_FAILED');
    expect((await o.store.head())?.seq).toBe(s1);
  });

  it('flags a stored claim whose status its predicate does not allow (KG-002) or whose evidence is missing (PV-003)', async () => {
    const o = await writer();
    const { inferred } = claims();
    const at = await published(o, records(inferred), evidenceOf(heuristicEvidence, llmEvidence));
    const db = new Database(path.join(sb.stateDir, 'index.db'));
    try {
      db.prepare("update claim set status = 'user_asserted' where claim_id = ?").run(inferred.id);
      db.prepare('delete from evidence where evidence_id = ?').run(llmEvidence.id);
    } finally {
      db.close();
    }
    const violations = await o.store.validate(at);
    expect(violations).toContain(`KG-002: claim ${inferred.id}: status user_asserted is not allowed for calls (allowed: verified, inferred, unknown)`);
    expect(violations).toContain(`PV-003: claim ${inferred.id} cites evidence ${llmEvidence.id}, which is not stored`);
  });
});

describe('cie-export/3 claims and evidence', () => {
  const base = { revision: 1, manifestHash: 'sha256:0', files: [], structure: [], nodes: [], edges: [] };
  const { inferred, unknown, verified } = claims();
  const cs = records(inferred, unknown, verified);
  const es = evidenceOf(heuristicEvidence, llmEvidence, compilerEvidence);

  it('writes the declared key order, in the declared section order', () => {
    const doc = JSON.parse(serializeExport({ ...base, claims: cs, evidence: es })) as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(['format', 'revision', 'manifestHash', 'files', 'structure', 'nodes', 'edges', 'claims', 'evidence']);
    expect(doc['format']).toBe('cie-export/3');
    const [claim] = doc['claims'] as Record<string, unknown>[];
    expect(Object.keys(claim ?? {})).toEqual(['id', 'predicate', 'subject', 'object', 'origin', 'status', 'freshness', 'evidence', 'history']);
    expect(Object.keys((claim?.['subject'] ?? {}) as object)).toEqual(['id', 'kind']);
    expect(Object.keys(((claim?.['history'] as object[] | undefined)?.[0] ?? {}) as object)).toEqual(['from', 'to', 'actor', 'reason', 'seq']);
    const ev = doc['evidence'] as Record<string, unknown>[];
    for (const e of ev) {
      expect(Object.keys(e)).toEqual(['id', 'kind', 'producer', 'seq', 'contentHash', 'locator']);
      expect(Object.keys(e['producer'] as object)).toEqual(['adapterId', 'adapterVersion', 'toolVersion']);
    }
    const locatorKeys = ev.map((e) => Object.keys(e['locator'] as object).join(','));
    expect(locatorKeys.filter((k) => k === 'kind,artifact')).toHaveLength(1); // the llm artifact
    expect(locatorKeys.filter((k) => k === 'kind,path,range')).toHaveLength(2); // the two source locators
  });

  it('sorts claims, evidence and each claim’s evidence ids in UTF-16 order, whatever order they arrive in', () => {
    const a = serializeExport({ ...base, claims: cs, evidence: es });
    const b = serializeExport({ ...base, claims: [...cs].reverse().map((c) => ({ ...c, evidence: [...c.evidence].reverse() })), evidence: [...es].reverse() });
    expect(b).toBe(a);
    const doc = JSON.parse(a) as { claims: { id: string; evidence: string[] }[]; evidence: { id: string }[] };
    const sorted = (xs: string[]) => [...xs].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    expect(doc.claims.map((c) => c.id)).toEqual(sorted(doc.claims.map((c) => c.id)));
    expect(doc.evidence.map((e) => e.id)).toEqual(sorted(doc.evidence.map((e) => e.id)));
    for (const c of doc.claims) expect(c.evidence).toEqual(sorted(c.evidence));
  });

  it('keeps absent values explicit, integers integral, and contains no timestamps or absolute paths', () => {
    const noRange = evidence('ast', { locator: { kind: 'source', path: cpath('src/a.ts'), range: null } });
    const text = serializeExport({ ...base, claims: cs, evidence: [...es, ...evidenceOf(noRange)] });
    const doc = JSON.parse(text) as { claims: { history: { from: string | null; seq: number }[] }[]; evidence: { locator: { range?: unknown } }[] };
    expect(doc.claims.every((c) => c.history[0]?.from === null)).toBe(true); // creation has no previous status: null, not omitted
    expect(doc.evidence.some((e) => e.locator.range === null)).toBe(true); // a source locator without a range
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(text).not.toContain(sb.dir.replaceAll('\\', '/'));
    expect(text.endsWith('}\n') && !text.endsWith('\n\n')).toBe(true);
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
  });
});
