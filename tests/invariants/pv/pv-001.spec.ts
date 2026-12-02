// PV-001: verified requires deterministic evidence. A claim becomes `verified` at seq S only if at least one
// evidence item (a) has a deterministic kind (filesystem, ast, compiler, scip, lsp), (b) was observed at a
// seq <= S and (c) still matches the current content hash of its locator at S. ClaimVerifier is the
// enforcement point; `qualifyingEvidence` is the single definition it shares with the RevisionValidator.
import { claimRecord, DETERMINISTIC_EVIDENCE_KINDS, evidenceRecord, EVIDENCE_KINDS, KnowledgeClaim, qualifyingEvidence, type EvidenceKind, type NodeId, type RevisionSeq } from '@cie/core';
import { ClaimVerifier } from '@cie/core/verification';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { code, evidence, hash, hasher, LLM, PRODUCER, proposed, seq, source, SYSTEM, unwrap, view } from '../../helpers/claims.js';
import { codeGraphOf } from '../../helpers/code-graph.js';
import { cseq, job, sandbox, stageAll, type Sandbox } from '../../helpers/index-store.js';

describe('PV-001: ClaimVerifier', () => {
  it('verifies an inferred claim backed by matching compiler evidence and records the transition', () => {
    const claim = proposed('inferred', [evidence('heuristic'), evidence('compiler')]);
    const v = unwrap(ClaimVerifier.verify(claim, view(2), PRODUCER, 'lang-ts resolved the call'));
    expect(v.status).toBe('verified');
    expect(v.freshness).toBe('current');
    expect(v.id).toBe(claim.id);
    expect(v.history.at(-1)).toEqual({ from: 'inferred', to: 'verified', actor: 'producer:lang-ts', reason: 'lang-ts resolved the call', seq: 2 });
    expect(claim.status).toBe('inferred'); // immutable: the original claim is unchanged
  });

  it('verifies an unknown claim once deterministic evidence is attached', () => {
    const claim = unwrap(proposed('unknown').withEvidence([evidence('ast')], PRODUCER, 'parser saw the call', seq(1)));
    expect(unwrap(ClaimVerifier.verify(claim, view(), PRODUCER, 'ok')).status).toBe('verified');
  });

  it.each([
    ['only heuristic and LLM evidence', () => proposed('inferred', [evidence('heuristic'), evidence('llm')]), view()],
    ['deterministic evidence whose file changed since', () => proposed('inferred', [evidence('compiler')]), view(2, { 'src/a.ts': 'v2' })],
    ['deterministic evidence whose file was deleted', () => proposed('inferred', [evidence('compiler')]), view(2, { 'src/a.ts': null })],
    ['deterministic evidence from a later revision', () => proposed('inferred', [evidence('compiler', { seq: seq(5) })]), view(4)],
    ['no evidence at all', () => proposed('unknown'), view()],
  ])('refuses a claim with %s', (_label, build, at) => {
    const r = ClaimVerifier.verify(build(), at, PRODUCER, 'try');
    expect(code(r)).toBe('PV_001_NO_QUALIFYING_EVIDENCE');
  });

  it('re-verification returns a verified claim to current after its evidence was refreshed', () => {
    const v = unwrap(ClaimVerifier.verify(proposed('inferred', [evidence('compiler')]), view(1), PRODUCER, 'first'));
    const fresh = unwrap(v.withEvidence([evidence('compiler', { seq: seq(2), contentHash: hash('v2') })], PRODUCER, 'file changed', seq(2)));
    const again = unwrap(ClaimVerifier.verify(fresh, view(2, { 'src/a.ts': 'v2' }), PRODUCER, 're-verified'));
    expect(again.history.map((t) => `${t.from}->${t.to}`)).toEqual(['null->inferred', 'inferred->verified', 'verified->verified', 'verified->verified']);
  });

  it('refuses an LLM actor even with qualifying evidence (AI-002)', () => {
    expect(code(ClaimVerifier.verify(proposed('inferred', [evidence('compiler')]), view(), LLM, 'trust me'))).toBe('AI_002_LLM_CANNOT_VERIFY');
  });
});

describe('PV-001: qualifying evidence', () => {
  it('accepts exactly the deterministic kinds', () => {
    expect(DETERMINISTIC_EVIDENCE_KINDS).toEqual(['filesystem', 'ast', 'compiler', 'scip', 'lsp']);
    const kinds = EVIDENCE_KINDS.filter((k) => k !== 'llm' && k !== 'user');
    const q = qualifyingEvidence(kinds.map((k) => evidence(k)), view());
    expect(q.map((e) => e.kind).sort()).toEqual([...DETERMINISTIC_EVIDENCE_KINDS].sort());
  });

  it('verification succeeds exactly when some evidence qualifies (property-based)', () => {
    const item = fc.record({
      kind: fc.constantFrom<EvidenceKind>('filesystem', 'ast', 'compiler', 'scip', 'lsp', 'heuristic'),
      seenAt: fc.integer({ min: 1, max: 4 }),
      content: fc.constantFrom('v1', 'v2'),
      file: fc.constantFrom('src/a.ts', 'src/b.ts'),
      line: fc.nat(3),
    });
    fc.assert(
      fc.property(fc.uniqueArray(item, { minLength: 1, maxLength: 5, selector: (i) => `${i.kind}|${i.content}|${i.file}|${i.line}` }), fc.integer({ min: 1, max: 4 }), (items, at) => {
        const ev = items.map((i) => evidence(i.kind, { seq: seq(i.seenAt), contentHash: hash(i.content), locator: { kind: 'source', path: i.file as never, range: { startLine: i.line, startCol: 0, endLine: i.line, endCol: 1 } } }));
        const current = view(at, { 'src/a.ts': 'v1', 'src/b.ts': 'v2' });
        const expected = items.some((i) => i.kind !== 'heuristic' && i.seenAt <= at && i.content === (i.file === 'src/a.ts' ? 'v1' : 'v2'));
        const r = ClaimVerifier.verify(proposed('inferred', ev), current, PRODUCER, 'property');
        expect(r.ok).toBe(expected);
      }),
      { numRuns: 300 },
    );
  });
});

// The same rule at publish: the RevisionValidator refuses a `verified`, current claim written at this revision
// that no deterministic evidence supports. It is checked against the stored rows, independently of ClaimVerifier,
// so a claim record written around the domain (a damaged or hand-made store) cannot publish as verified.
describe('PV-001: publish check', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await sandbox();
  });
  afterEach(() => sb.dispose());
  const FILES = { 'src/a.ts': "import { b } from './b';\nexport function a() { return b() }\n", 'src/b.ts': 'export function b() { return 1 }\n' };
  const A = { id: 'ts:src/a.ts#a(function)' as NodeId, kind: 'symbol' as const };
  const B = { id: 'ts:src/b.ts#b(function)' as NodeId, kind: 'symbol' as const };
  const onB = (over: Parameters<typeof evidence>[1] = {}) => evidence('compiler', { locator: source('src/b.ts'), contentHash: hash(FILES['src/b.ts']), ...over });
  const claimWith = (...es: ReturnType<typeof evidence>[]) =>
    unwrap(KnowledgeClaim.propose({ subject: A, predicate: 'calls', object: B, origin: { kind: 'heuristic', id: 'h' }, status: 'inferred', evidence: es, actor: SYSTEM, reason: 't', seq: seq(1) }, hasher));
  const verifiedOn = (e: ReturnType<typeof evidence>) => unwrap(ClaimVerifier.verify(claimWith(e), view(1, { 'src/b.ts': FILES['src/b.ts'] }), PRODUCER, 'ok'));

  /** Stages the files and the given claim records on a fresh revision and tries to publish it. */
  async function tryPublish(claims: ReturnType<typeof claimRecord>[], evidences: ReturnType<typeof evidenceRecord>[], files: Record<string, string> = FILES) {
    const o = await sb.open();
    await o.store.lease.acquire('writer-1', 60_000);
    const head = await o.store.head();
    const rev = await o.store.begin(head?.seq ?? null, job(`j-${Math.random()}`));
    if (!rev.ok) throw new Error(rev.error.code);
    const { manifest, graph } = await codeGraphOf(files);
    await stageAll(o, rev.value.seq, manifest, graph);
    const staged = await o.store.stageClaims(rev.value.seq, claims, evidences);
    if (!staged.ok) throw new Error(staged.error.code);
    await o.store.markValidating(rev.value.seq);
    return { o, at: rev.value.seq as RevisionSeq, result: await o.store.publish(rev.value.seq, cseq(0)) };
  }
  const violations = (r: { ok: boolean; error?: { details?: unknown } }): string[] => ((r.error?.details as { violations?: string[] } | undefined)?.violations ?? []);

  it('publishes a verified claim whose evidence still matches its file', async () => {
    const e = onB();
    const { result } = await tryPublish([claimRecord(verifiedOn(e))], [evidenceRecord(e)]);
    expect(result.ok).toBe(true);
  });

  it('refuses a verified, current claim whose evidence hash no longer matches the file', async () => {
    const good = onB();
    const claim = verifiedOn(good);
    const stale = onB({ contentHash: hash('an older version of b.ts') });
    // The record cites evidence that does not match: written around the domain on purpose.
    const { result } = await tryPublish([{ ...claimRecord(claim), evidence: [stale.id] }], [evidenceRecord(stale)]);
    expect(result.ok).toBe(false);
    expect(violations(result)[0]).toMatch(/^PV-001: claim /);
  });

  it('refuses a verified claim supported only by non-deterministic evidence or an artifact', async () => {
    const claim = verifiedOn(onB());
    const heuristic = evidence('heuristic', { locator: source('src/b.ts'), contentHash: hash(FILES['src/b.ts']) });
    const artifact = evidence('scip', { locator: { kind: 'artifact', artifact: 'scip:index#1' }, contentHash: hash('index') });
    for (const e of [heuristic, artifact]) {
      const { result } = await tryPublish([{ ...claimRecord(claim), evidence: [e.id] }], [evidenceRecord(e)]);
      expect(result.ok).toBe(false);
      expect(violations(result).some((v) => v.startsWith('PV-001:'))).toBe(true);
      await sb.dispose();
      sb = await sandbox(); // each attempt starts from an empty store
    }
  });

  it('refuses evidence observed after the revision that publishes it', async () => {
    const future = onB({ seq: seq(99) });
    const { result } = await tryPublish([{ ...claimRecord(verifiedOn(onB())), evidence: [future.id] }], [evidenceRecord(future)]);
    expect(result.ok).toBe(false);
    expect(violations(result)[0]).toMatch(/^PV-001:/);
  });

  it('does not refuse a stale claim, nor a claim that is not verified', async () => {
    const stale = onB({ contentHash: hash('older') });
    const base = claimRecord(verifiedOn(onB()));
    const { result } = await tryPublish([{ ...base, evidence: [stale.id], freshness: 'stale' }], [evidenceRecord(stale)]);
    expect(result.ok).toBe(true);
    await sb.dispose();
    sb = await sandbox();
    const inferred = claimRecord(claimWith(stale));
    expect((await tryPublish([inferred], [evidenceRecord(stale)])).result.ok).toBe(true);
  });
});