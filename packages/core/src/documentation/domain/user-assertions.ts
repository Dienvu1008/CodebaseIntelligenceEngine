/**
 * User assertions from page front matter (PV-005, DOCUMENTATION_MODEL §3): the first claim producer.
 *
 *   subjects:  [concept:x]                 each becomes `describes` (page -> subject)
 *   relations: [{ type, from?, to? }]      each becomes a claim of that type
 *
 * A relation that omits one end uses the page's first subject for it, so `{ type: related_to, to: concept:b }` on a
 * page about `concept:a` means a -> b. Every claim is `user_asserted`, made by the user actor `user:<pageId>`, with
 * origin `page:<pageId>`, and cites one evidence item of kind `user` whose artifact locator names the front-matter
 * path it came from (`page:<pageId>#frontmatter.relations[1]`). Its content hash is the hash of the front matter
 * text, so an edited assertion is a different observation.
 *
 * Nothing here throws. A relation that cannot become a claim (unknown type, an end that is not a node id, a kind the
 * type does not allow, no subject to default to) is returned as a `problem` with its front-matter path, for
 * `wiki validate`. Valid siblings are still produced.
 */
import type { ContentHash, Hasher, NodeId, RevisionSeq } from '../../shared-kernel/index.js';
import { producerIdentity } from '../../code-intelligence/public.js';
import type { ClaimNode, Evidence, GraphNodeKind } from '../../knowledge/public.js';
import { createEvidence, isRelationTypeName, KnowledgeClaim } from '../../knowledge/public.js';
import type { ParsedPage, WikiPage } from './wiki-page.js';

export interface AssertionProblem {
  /** The front-matter path, e.g. `relations[2]` or `subjects[0]`. */
  readonly path: string;
  readonly message: string;
}

export interface PageAssertions {
  readonly claims: readonly KnowledgeClaim[];
  /** The front-matter path of each claim, in the same order (subjects[0], elations[2]). */
  readonly sources: readonly string[];
  readonly problems: readonly AssertionProblem[];
}

/** The node kind a node id denotes, from its form; null when it is not a node id at all. */
export function nodeKindOfId(id: string): GraphNodeKind | null {
  if (/\s/.test(id) || id === '') return null;
  const scheme = /^([a-z][a-z0-9-]*):/.exec(id)?.[1];
  if (scheme === undefined) return null;
  if (scheme === 'concept' || scheme === 'component' || scheme === 'page' || scheme === 'layer') return scheme;
  if (scheme === 'mod') return 'module';
  if (scheme === 'ext') return 'external';
  if (scheme === 'unres') return 'unresolved';
  return id.includes('#') ? 'symbol' : null; // `<lang>:<path>#<name>(<kind>)`
}

const node = (id: string): ClaimNode | null => {
  const kind = nodeKindOfId(id);
  return kind === null ? null : { id: id as NodeId, kind };
};

interface Context {
  readonly pageId: string;
  readonly hash: ContentHash;
  readonly hasher: Hasher;
  readonly seq: RevisionSeq;
}

function evidenceFor(ctx: Context, path: string): Evidence | null {
  const producer = producerIdentity('markdown', '0.1.0', 'front-matter@1');
  if (!producer.ok) return null;
  const e = createEvidence({ kind: 'user', producer: producer.value, seq: ctx.seq, contentHash: ctx.hash, locator: { kind: 'artifact', artifact: `page:${ctx.pageId}#frontmatter.${path}` } }, ctx.hasher);
  return e.ok ? e.value : null;
}

function assertion(ctx: Context, path: string, type: string, from: ClaimNode, to: ClaimNode): { claim: KnowledgeClaim } | { problem: AssertionProblem } {
  if (!isRelationTypeName(type)) return { problem: { path, message: `"${type}" is not a relation type` } };
  const evidence = evidenceFor(ctx, path);
  if (evidence === null) return { problem: { path, message: 'the evidence for this assertion could not be built' } };
  const made = KnowledgeClaim.assertByUser(
    {
      subject: from,
      predicate: type,
      object: to,
      origin: { kind: 'page', id: ctx.pageId },
      evidence: [evidence],
      actor: { kind: 'user', id: ctx.pageId },
      reason: `asserted in the front matter of page ${ctx.pageId} (${path})`,
      seq: ctx.seq,
    },
    ctx.hasher,
  );
  return made.ok ? { claim: made.value } : { problem: { path, message: made.error.message } };
}

/** The user assertions of a managed page. `seq` is the revision they are read at. */
export function assertionsFromPage(page: WikiPage, parsed: ParsedPage, seq: RevisionSeq, hasher: Hasher): PageAssertions {
  const pageNode: ClaimNode = { id: `page:${page.id}` as NodeId, kind: 'page' };
  const ctx: Context = { pageId: page.id, hash: hasher.sha256Text(parsed.frontMatterText), hasher, seq };
  const claims: KnowledgeClaim[] = [];
  const sources: string[] = [];
  const problems: AssertionProblem[] = [];
  const take = (path: string, r: { claim: KnowledgeClaim } | { problem: AssertionProblem }): void => {
    if ('claim' in r) {
      claims.push(r.claim);
      sources.push(path);
    } else problems.push(r.problem);
  };
  const subjects = page.frontMatter.subjects.map((s) => node(s));
  page.frontMatter.subjects.forEach((s, i) => {
    const n = subjects[i] ?? null;
    if (n === null) problems.push({ path: `subjects[${i}]`, message: `"${s}" is not a node id` });
    else take(`subjects[${i}]`, assertion(ctx, `subjects[${i}]`, 'describes', pageNode, n));
  });
  const primary = subjects.find((s): s is ClaimNode => s !== null) ?? null;
  page.frontMatter.relations.forEach((r, i) => take(`relations[${i}]`, relation(ctx, `relations[${i}]`, r, primary)));
  return { claims, sources, problems };
}

/** One end of a relation: the node it names, the page's primary subject when omitted, or why it cannot be one. */
function end(raw: string | null, primary: ClaimNode | null, side: string): ClaimNode | string {
  if (raw === null) return primary ?? `"${side}" is omitted and the page has no subject to default to`;
  return node(raw) ?? `"${side}" ("${raw}") is not a node id`;
}

function relation(ctx: Context, path: string, r: { type: string; from: string | null; to: string | null }, primary: ClaimNode | null): { claim: KnowledgeClaim } | { problem: AssertionProblem } {
  const from = end(r.from, primary, 'from');
  const to = end(r.to, primary, 'to');
  if (typeof from === 'string') return { problem: { path, message: from } };
  if (typeof to === 'string') return { problem: { path, message: to } };
  return assertion(ctx, path, r.type, from, to);
}