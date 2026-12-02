/**
 * `cie dev wiki validate` (DOC-004, DOC-005, DOC-007, DOC-008, PV-005): reports everything wrong with the pages of the
 * wiki directory, with page, line and column:
 *
 *   error    DOC_007 malformed markers, DOC_005 duplicate ids, DOC_004 broken links, PV_005 assertions that cannot be
 *            claims, DOC_002 conflicts waiting for an answer
 *   warning  DOC_004 stale links (target changed since documented), DOC_008 concept pages that link to no code
 *   info     unmanaged pages (no cie.id: indexed for links, never written)
 *
 * It reads and reports; it never writes. With `--strict` it exits 1 when any error or stale link is found, which is
 * how a CI job uses it. Without it, it exits 0 whatever it finds.
 */
import {
  buildDocGraph,
  buildRegistry,
  extractLinks,
  nodeKindOfId,
  resolveLinks,
  revisionSeq,
  type DomainError,
  type LinkTargets,
  type Result,
  type ResolvedLink,
  type TargetFact,
  ok,
} from '@cie/core';
import type { DevRuntime } from '../composition/dev-runtime.js';
import { loadHead, loadLivePages, positionOf, type HeadFacts, type LivePage } from './wiki-shared.js';

export interface Problem {
  readonly severity: 'error' | 'warning' | 'info';
  readonly code: string;
  readonly page: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly message: string;
}

export interface ValidationReport {
  readonly revision: number;
  readonly pages: { readonly managed: number; readonly unmanaged: number; readonly malformed: number };
  readonly problems: readonly Problem[];
}

const at = (page: LivePage, offset: number | null): Pick<Problem, 'page' | 'line' | 'column'> => {
  if (offset === null) return { page: page.path, line: null, column: null };
  const p = positionOf(page.bytes, offset);
  return { page: page.path, line: p.line, column: p.column };
};

/** The older revisions that links are compared with: the `seq` of every generated section and page. */
function baselines(pages: readonly LivePage[]): number[] {
  const seqs = new Set<number>();
  for (const p of pages) {
    if (p.read.state !== 'managed') continue;
    const last = p.read.page.frontMatter.generated?.lastSeq;
    if (last !== undefined) seqs.add(last);
    for (const s of p.read.parsed.sections) seqs.add(s.genSeq);
  }
  return [...seqs];
}

interface Old {
  readonly spanHashes: Map<string, string | null>;
  readonly fileHashes: Map<string, string>;
}

/** The graph and the files as they were at an older revision; null when that revision is no longer readable. */
async function loadOld(rt: DevRuntime, seq: number): Promise<Old | null> {
  const s = revisionSeq(seq);
  if (!s.ok) return null;
  const graph = await rt.index.store.graphAt(s.value);
  const files = await rt.index.store.filesAt(s.value);
  if (!graph.ok || !files.ok) return null;
  return {
    spanHashes: new Map(graph.value.nodes.map((n) => [n.id as string, n.symbol?.spanHash ?? null])),
    fileHashes: new Map(files.value.flatMap((f) => (f.status === 'indexed' ? [[f.path as string, f.hash as string] as [string, string]] : []))),
  };
}

async function buildTargets(rt: DevRuntime, head: HeadFacts, pages: readonly LivePage[]): Promise<LinkTargets> {
  const old = new Map<number, Old | null>();
  for (const seq of baselines(pages)) old.set(seq, await loadOld(rt, seq));
  const nodes = new Map(head.graph.nodes.map((n) => [n.id as string, n]));
  const docIds = new Set(head.docNodes.map((n) => n.id as string));
  const files = new Map(head.files.flatMap((f) => (f.status === 'indexed' ? [[f.path as string, f.hash as string] as [string, string]] : [])));
  const pageIds = new Set(pages.flatMap((p) => (p.read.state === 'managed' ? [p.read.page.id as string] : [])));
  const pagePaths = new Set(pages.map((p) => p.path as string));
  const fileChanged = (path: string | null, since: number | null): boolean => {
    const o = since === null ? null : (old.get(since) ?? null);
    return o !== null && path !== null && o.fileHashes.get(path) !== files.get(path);
  };
  const nodeChanged = (id: string, since: number | null): boolean => {
    const o = since === null ? null : (old.get(since) ?? null);
    const node = nodes.get(id);
    if (o === null || node === undefined) return false;
    return node.symbol !== null ? o.spanHashes.get(id) !== node.symbol.spanHash : fileChanged(node.file, since);
  };
  return {
    fact(target, since): TargetFact {
      switch (target.kind) {
        case 'node':
          return nodes.has(target.id) || docIds.has(target.id) ? { state: 'present', changedSince: nodeChanged(target.id, since) } : { state: 'absent' };
        case 'page':
          return pageIds.has(target.id) ? { state: 'present', changedSince: false } : { state: 'absent' };
        case 'pagePath':
          // A wiki page, or any other Markdown file the head revision indexed (an ADR, a README).
          return pagePaths.has(target.path) || files.has(target.path) ? { state: 'present', changedSince: false } : { state: 'absent' };
        case 'file':
          return files.has(target.path) ? { state: 'present', changedSince: fileChanged(target.path, since) } : { state: 'absent' };
      }
    },
  };
}

const linkProblem = (page: LivePage, l: ResolvedLink): Problem => ({
  severity: l.state === 'broken' ? 'error' : 'warning',
  code: l.state === 'broken' ? 'DOC_004_BROKEN_LINK' : 'DOC_004_STALE_LINK',
  ...at(page, l.offset),
  message: l.state === 'broken' ? `${l.raw}: ${l.detail ?? 'the target does not exist at the head revision'}` : `${l.raw}: the target changed since the page or section was written`,
});

/** DOC-008: a concept page should reference code, or say it is abstract. */
function conceptWithoutCode(page: LivePage & { read: { state: 'managed' } }): boolean {
  const fm = page.read.page.frontMatter;
  if (fm.kind !== 'concept' || fm.abstract) return false;
  const isCode = (id: string | null): boolean => id !== null && ['module', 'symbol'].includes(nodeKindOfId(id) ?? '');
  const frontMatterCode = fm.relations.some((r) => isCode(r.from) || isCode(r.to)) || fm.subjects.some(isCode);
  const linkCode = extractLinks(page.read.parsed, page.path).some((l) => l.target.kind === 'file' || (l.target.kind === 'node' && isCode(l.target.id)));
  return !frontMatterCode && !linkCode;
}

function pageProblems(page: LivePage, targets: LinkTargets): Problem[] {
  const read = page.read;
  if (read.state === 'unmanaged') return [{ severity: 'info', code: 'DOC_005_UNMANAGED', ...at(page, null), message: `no cie.id (${read.reason}); run \`cie dev wiki adopt\` to manage it` }];
  if (read.state === 'malformed') return [{ severity: 'error', code: read.error.code, ...at(page, null), message: read.error.message }];
  const out: Problem[] = [];
  for (const l of resolveLinks(read.parsed, read.page, page.path, targets)) if (l.state === 'broken' || l.state === 'stale') out.push(linkProblem(page, l));
  if (conceptWithoutCode(page as LivePage & { read: { state: 'managed' } })) out.push({ severity: 'warning', code: 'DOC_008_NO_CODE_LINK', ...at(page, null), message: 'a concept page should link to code, or declare `abstract: true`' });
  return out;
}

/** The index's own verdict on each page's assertions (the same rules as `dev index`): invalid, repeated, or with an endpoint that does not exist at the head. */
const ASSERTION_CODES = new Set(['PV_005_ASSERTION_INVALID', 'PV_005_ASSERTION_DUPLICATE', 'KG_001_ENDPOINT_MISSING']);
function assertionProblems(rt: DevRuntime, head: HeadFacts, pages: readonly LivePage[]): Problem[] {
  const s = revisionSeq(head.seq);
  if (!s.ok) return [];
  const graph = buildDocGraph(pages.map((p) => ({ path: p.path, bytes: p.bytes })), new Set(head.graph.nodes.map((n) => n.id as string)), s.value, rt.hasher);
  return graph.diagnostics
    .filter((d) => ASSERTION_CODES.has(d.code))
    .map((d) => {
      const [path, where] = d.where.split('#');
      return { severity: 'error' as const, code: d.code, page: path ?? d.where, line: null, column: null, message: `${where ?? ''}: ${d.message}` };
    });
}
export async function validateWiki(rt: DevRuntime): Promise<Result<ValidationReport, DomainError>> {
  const head = await loadHead(rt);
  if (!head.ok) return head;
  const live = await loadLivePages(rt);
  if (!live.ok) return live;
  const targets = await buildTargets(rt, head.value, live.value);
  const problems: Problem[] = [];
  for (const page of live.value) problems.push(...pageProblems(page, targets));
  problems.push(...assertionProblems(rt, head.value, live.value));
  const registry = buildRegistry(live.value.flatMap((p) => (p.read.state === 'managed' ? [{ path: p.path as string, page: p.read.page }] : [])));
  for (const d of registry.duplicates) {
    for (const path of d.paths) problems.push({ severity: 'error', code: 'DOC_005_DUPLICATE_ID', page: path, line: null, column: null, message: `page id "${d.id}" is used by ${d.paths.join(', ')}; none of them is valid` });
  }
  const store = await rt.pageStore();
  const conflicts = await store.listConflicts();
  for (const c of conflicts.ok ? conflicts.value : []) {
    problems.push({ severity: 'error', code: 'DOC_002_CONFLICT', page: null, line: null, column: null, message: `generated section "${c.sectionId}" of page ${c.pageId} was edited by hand; the proposal is in .cie/conflicts/${c.pageId}/${c.sectionId}.md (resolve with \`cie dev wiki resolve\`)` });
  }
  const count = (state: string): number => live.value.filter((p) => p.read.state === state).length;
  const sorted = problems.sort((a, b) => (a.page ?? '').localeCompare(b.page ?? '') || (a.line ?? 0) - (b.line ?? 0) || a.code.localeCompare(b.code));
  return ok({ revision: head.value.seq, pages: { managed: count('managed'), unmanaged: count('unmanaged'), malformed: count('malformed') }, problems: sorted });
}

/** Whether `--strict` must fail: any error, or any stale link. */
export const failsStrict = (r: ValidationReport): boolean => r.problems.some((p) => p.severity === 'error' || p.code === 'DOC_004_STALE_LINK');

export function formatReport(r: ValidationReport): string {
  const lines = r.problems.map((p) => `${p.page ?? '-'}${p.line === null ? '' : `:${p.line}:${p.column}`}: ${p.severity} ${p.code}: ${p.message}`);
  const total = (sev: string): number => r.problems.filter((p) => p.severity === sev).length;
  const summary = `wiki: ${r.pages.managed} managed, ${r.pages.unmanaged} unmanaged, ${r.pages.malformed} malformed pages at revision ${r.revision}; ${total('error')} errors, ${total('warning')} warnings, ${total('info')} notes`;
  return `${[...lines, summary].join('\n')}\n`;
}
