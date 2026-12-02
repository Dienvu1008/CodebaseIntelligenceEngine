// PV-005: user assertions are attributed and untouched. A `user_asserted` claim originates from repo Markdown: its
// origin is the page, its evidence names the front-matter path it came from, and only the page's author acts on it.
// Generators and LLM intake never create, modify or delete one. Enforced by the claim factories (origin-typed), by
// the transition rules, and at the store by a staging guard and a publish check.
import { assertionsFromPage, claimRecord, evidenceRecord, KnowledgeClaim, nodeKindOfId, readPage, revisionSeq, type ClaimRecord } from '@cie/core';
import { ClaimVerifier } from '@cie/core/verification';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { code, evidence, FN_A, FN_B, hasher, LLM, PRODUCER, proposed, seq, SYSTEM, unwrap, USER, userAsserted, view } from '../../helpers/claims.js';
import { codeGraphOf } from '../../helpers/code-graph.js';
import { cseq, job, sandbox, stageAll, type Sandbox } from '../../helpers/index-store.js';
import { encode, managed } from '../../helpers/pages.js';

const PAGE = [
  '---',
  'cie:',
  '  id: concepts/session-refresh',
  '  kind: concept',
  '  subjects:',
  '    - concept:session-refresh',
  '  relations:',
  '    - { type: implements_concept, from: "ts:src/auth/session.ts#SessionStore.refresh(method)" }',
  '    - { type: related_to, to: concept:token-storage }',
  '---',
  '# Session refresh',
  '',
].join('\n');

const assertions = (text = PAGE) => {
  const read = readPage(encode(text));
  return assertionsFromPage(managed(read), read.parsed, unwrap(revisionSeq(3)), hasher);
};

describe('PV-005: assertions from front matter', () => {
  it('turns subjects and relations into user assertions with the page as origin and the front-matter path as evidence', () => {
    const { claims, problems } = assertions();
    expect(problems).toEqual([]);
    expect(claims.map((c) => `${c.subject.id} ${c.predicate} ${c.object.id}`)).toEqual([
      'page:concepts/session-refresh describes concept:session-refresh',
      'ts:src/auth/session.ts#SessionStore.refresh(method) implements_concept concept:session-refresh', // `to` defaults to the page's subject
      'concept:session-refresh related_to concept:token-storage', // `from` defaults to the page's subject
    ]);
    for (const c of claims) {
      expect(c.status).toBe('user_asserted');
      expect(c.freshness).toBe('current');
      expect(c.origin).toEqual({ kind: 'page', id: 'concepts/session-refresh' });
      expect(c.history).toEqual([{ from: null, to: 'user_asserted', actor: 'user:concepts/session-refresh', reason: expect.stringContaining('front matter of page concepts/session-refresh'), seq: 3 }]);
      expect(c.evidence).toHaveLength(1);
      expect(c.evidence[0]?.kind).toBe('user');
    }
    expect(claims.map((c) => (c.evidence[0]?.locator as { artifact: string }).artifact)).toEqual([
      'page:concepts/session-refresh#frontmatter.subjects[0]',
      'page:concepts/session-refresh#frontmatter.relations[0]',
      'page:concepts/session-refresh#frontmatter.relations[1]',
    ]);
  });

  it('is deterministic, and an edited front matter keeps the claim ids but changes the evidence', () => {
    const a = assertions();
    const again = assertions();
    expect(a.claims.map((c) => c.id)).toEqual(again.claims.map((c) => c.id));
    expect(a.claims.map((c) => c.evidence[0]?.id)).toEqual(again.claims.map((c) => c.evidence[0]?.id));
    const edited = assertions(PAGE.replace('kind: concept', 'kind: concept\n  title: Renamed'));
    expect(edited.claims.map((c) => c.id)).toEqual(a.claims.map((c) => c.id));
    expect(edited.claims[0]?.evidence[0]?.id).not.toBe(a.claims[0]?.evidence[0]?.id);
  });

  it('reports what cannot become a claim, with its front-matter path, and still produces the valid ones', () => {
    const text = [
      '---',
      'cie:',
      '  id: pages/x',
      '  subjects: [concept:a, not a node id, mod:ts:src/a.ts]',
      '  relations:',
      '    - { type: invented_type, to: concept:b }',
      '    - { type: related_to, to: "not a node id" }',
      '    - { type: implements_concept, from: concept:a, to: concept:b }',
      '    - { type: related_to, to: concept:b }',
      '---',
      '',
    ].join('\n');
    const { claims, problems } = assertions(text);
    expect(claims.map((c) => c.predicate)).toEqual(['describes', 'related_to']);
    expect(problems.map((p) => p.path)).toEqual(['subjects[1]', 'subjects[2]', 'relations[0]', 'relations[1]', 'relations[2]']);
    expect(problems[2]?.message).toContain('not a relation type');
    expect(problems[3]?.message).toContain('is not a node id');
  });

  it('cannot default an omitted end when the page has no subject', () => {
    const { claims, problems } = assertions('---\ncie:\n  id: pages/x\n  relations:\n    - { type: related_to, to: concept:b }\n---\n');
    expect(claims).toEqual([]);
    expect(problems[0]?.message).toContain('no subject to default to');
  });

  it('classifies node ids by their form', () => {
    expect(['concept:a', 'component:b', 'page:c', 'mod:ts:src/a.ts', 'ext:npm:zod', 'ts:src/a.ts#f(function)', 'plain', 'ts:no-hash', 'has space:x#y'].map(nodeKindOfId)).toEqual(['concept', 'component', 'page', 'module', 'external', 'symbol', null, null, null]);
  });
});

describe('PV-005: only the author acts on a user assertion', () => {
  it('is created only through the user-assertion factory, from a page, by a user', () => {
    expect(code(KnowledgeClaim.propose({ subject: FN_A, predicate: 'calls', object: FN_B, origin: { kind: 'page', id: 'x' }, status: 'unknown', evidence: [], actor: SYSTEM, reason: 't', seq: seq(1) }, hasher))).toBe('CLAIM_ORIGIN_INVALID');
    const base = { subject: FN_A, predicate: 'implements_concept' as const, object: { id: 'concept:c' as never, kind: 'concept' as const }, evidence: [evidence('user', { locator: { kind: 'artifact', artifact: 'page:x#frontmatter' } })], reason: 't', seq: seq(1) };
    expect(code(KnowledgeClaim.assertByUser({ ...base, origin: { kind: 'page', id: 'x' }, actor: LLM }, hasher))).toBe('PV_005_ORIGIN_REQUIRED');
    expect(code(KnowledgeClaim.assertByUser({ ...base, origin: { kind: 'page', id: 'x' }, actor: SYSTEM }, hasher))).toBe('PV_005_ORIGIN_REQUIRED');
    expect(code(KnowledgeClaim.assertByUser({ ...base, origin: { kind: 'heuristic', id: 'x' } as never, actor: USER }, hasher))).toBe('PV_005_ORIGIN_REQUIRED');
    expect(code(KnowledgeClaim.assertByUser({ ...base, origin: { kind: 'page', id: 'x' }, actor: USER }, hasher))).toBe('ok');
  });

  it('cannot be changed by a system, producer or LLM actor, nor verified by a tool', () => {
    const claim = userAsserted();
    for (const actor of [SYSTEM, PRODUCER, LLM]) expect(claim.transition('user_asserted', actor, 'r', seq(2)).ok).toBe(false);
    expect(code(claim.transition('inferred', USER, 'r', seq(2)))).toBe('PV_002_TRANSITION_INVALID'); // not even the author demotes it into a tool status
    const verify = ClaimVerifier.verify(claim as never, view(), PRODUCER, 'tool says so');
    expect(verify.ok).toBe(false);
  });

  it('is never produced by a heuristic: an inferred proposal with the same endpoints is a different claim', () => {
    expect(proposed('inferred').id).not.toBe(userAsserted().id);
  });
});

describe('PV-005: the store', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await sandbox();
  });
  afterEach(() => sb.dispose());
  const FILES = { 'src/a.ts': "import { b } from './b';\nexport function a() { return b() }\n", 'src/b.ts': 'export function b() { return 1 }\n' };

  /** A claim record between two real symbols whose status and origin are set by hand (a damaged or hostile writer). */
  const tampered = (status: ClaimRecord['status'], origin: string): { record: ClaimRecord; ev: ReturnType<typeof evidenceRecord> } => {
    const e = evidence('heuristic');
    const base = claimRecord(proposed('inferred', [e]));
    return { record: { ...base, status, origin, history: [] }, ev: evidenceRecord(e) };
  };
  async function stage(records: ClaimRecord[], evs: ReturnType<typeof evidenceRecord>[]) {
    const o = await sb.open();
    await o.store.lease.acquire('writer-1', 60_000);
    const head = await o.store.head();
    const rev = await o.store.begin(head?.seq ?? null, job(`j-${Math.random()}`));
    if (!rev.ok) throw new Error(rev.error.code);
    const { manifest, graph } = await codeGraphOf(FILES);
    await stageAll(o, rev.value.seq, manifest, graph);
    const first = await o.store.stageClaims(rev.value.seq, records.slice(0, 1), evs);
    const second = records.length > 1 ? await o.store.stageClaims(rev.value.seq, records.slice(1), evs) : null;
    return { o, at: rev.value.seq, first, second };
  }

  it('refuses to change a stored user assertion into another status', async () => {
    const asserted = tampered('user_asserted', 'page:x');
    const demoted = { ...asserted.record, status: 'inferred' as const };
    const { first, second } = await stage([asserted.record, demoted], [asserted.ev]);
    expect(first.ok).toBe(true);
    expect(second?.ok).toBe(false);
    expect(second && !second.ok && second.error.code).toBe('PV_005_USER_CLAIM_PROTECTED');
  });

  it.each([
    ['a user assertion whose origin is not a page', 'user_asserted', 'heuristic:h'],
    ['an inferred claim that claims a page as its origin', 'inferred', 'page:x'],
  ] as const)('refuses to publish %s', async (_name, status, origin) => {
    const t = tampered(status, origin);
    const { o, at } = await stage([t.record], [t.ev]);
    await o.store.markValidating(at);
    const published = await o.store.publish(at, cseq(0));
    expect(published.ok).toBe(false);
    const violations = (!published.ok && (published.error.details as { violations?: string[] }).violations) || [];
    expect(violations.some((v) => v.startsWith('PV-005:'))).toBe(true);
  });
});
