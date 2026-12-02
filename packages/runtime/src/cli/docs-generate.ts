/**
 * `cie dev docs generate` and `cie dev docs publish` (DOCUMENTATION_MODEL §2, §5; DOC-002, DOC-003).
 *
 * generate  writes drafts under `.cie/wiki/` from the head revision, one per concept (a `code-locations` section) and
 *           one per module (`symbols` and `dependencies`), through the guarded writer: a section a human edited is
 *           left alone and its proposal goes to `.cie/conflicts/`. Drafts are never committed.
 * publish   is opt-in (user setting `wiki.publishGenerated`). For each draft it creates the page in the wiki
 *           directory when none exists there (never overwriting, and never with an id another page already has), and
 *           otherwise splices the draft's sections into the existing page, with the same guard: a section is replaced
 *           only if its hash still matches, a missing section is inserted only at a slot the user placed.
 */
import {
  codeLocations,
  conceptFacts,
  createPage,
  decodeUtf8,
  dependencyFacts,
  dependencyList,
  domainError,
  err,
  moduleFacts,
  ok,
  pageId,
  proposalFor,
  readPage,
  symbolInventory,
  writePageSection,
  canonicalizePath,
  type DomainError,
  type GeneratedSection,
  type PageFiles,
  type PageTarget,
  type PageWrite,
  type Result,
} from '@cie/core';
import type { DevRuntime } from '../composition/dev-runtime.js';
import { loadHead, loadLivePages, type HeadFacts } from './wiki-shared.js';

export interface DraftPlan {
  readonly path: string;
  readonly id: string;
  readonly kind: 'concept' | 'module';
  readonly title: string;
  readonly sections: readonly GeneratedSection[];
}

export interface Tally {
  written: number;
  unchanged: number;
  skipped: number;
  conflicts: { page: string; section: string; file: string }[];
  problems: string[];
}

export interface GenerateReport extends Tally {
  readonly revision: number;
  readonly pages: number;
  readonly created: number;
}

const newTally = (): Tally => ({ written: 0, unchanged: 0, skipped: 0, conflicts: [], problems: [] });

/**
 * The page id of a draft: its path without `.md`, with every character a page id cannot hold (non-ASCII, whitespace,
 * `#`, `%`) percent-encoded, so `src/café.ts` gets `modules/src/caf%c3%a9.ts`. Page ids are case-folded (DOC-005).
 */
export function draftPageId(path: string): string | null {
  const encoded = path.replace(/\.md$/, '').replace(/[^\x21-\x7e]|[#%]/gu, (c) => encodeURIComponent(c));
  const id = pageId(encoded);
  return id.ok ? id.value : null;
}

/**
 * The drafts the head revision calls for. A name that cannot be a portable path or a page id is reported, not written,
 * and so are two drafts whose ids collide once case-folded (`Foo.ts` and `foo.ts`): neither is written.
 */
export function planDrafts(head: HeadFacts, kinds: ReadonlySet<'concept' | 'module'>, problems: string[]): DraftPlan[] {
  const plans: DraftPlan[] = [];
  const add = (kind: 'concept' | 'module', path: string, title: string, sections: readonly GeneratedSection[]): void => {
    const id = canonicalizePath(path).ok ? draftPageId(path) : null;
    if (id !== null) plans.push({ path, id, kind, title, sections });
    else problems.push(`${title}: "${path}" cannot be a draft page path or page id`);
  };
  if (kinds.has('concept')) {
    for (const n of head.docNodes.filter((x) => x.kind === 'concept')) {
      add('concept', `concepts/${n.name}.md`, n.name, [codeLocations(conceptFacts(n.id, head.graph, head.claims))]);
    }
  }
  if (kinds.has('module')) {
    for (const n of head.graph.nodes.filter((x) => x.kind === 'module' && x.file !== null)) {
      const facts = moduleFacts(n.id, head.graph);
      if (facts !== null) add('module', `modules/${n.file}.md`, n.file ?? n.name, [symbolInventory(facts), dependencyList(dependencyFacts(n.id, head.graph))]);
    }
  }
  const byId = new Map<string, DraftPlan[]>();
  for (const p of plans) byId.set(p.id, [...(byId.get(p.id) ?? []), p]);
  const clashing = new Set<string>();
  for (const [id, same] of byId) {
    if (same.length < 2) continue;
    clashing.add(id);
    problems.push(`${same.map((p) => p.path).join(', ')}: these drafts would share the page id "${id}"; none of them is written`);
  }
  return plans.filter((p) => !clashing.has(p.id)).sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1));
}

const quoted = (s: string): string => `"${s.replace(/["\\]/g, "'")}"`;

/** The front matter and heading of a new draft. `generated.lastSeq` is written once, at creation. */
export function draftBytes(plan: DraftPlan, seq: number): Uint8Array {
  const text = ['---', 'cie:', `  id: ${plan.id}`, `  kind: ${plan.kind}`, `  title: ${quoted(plan.title)}`, '  generated:', '    schema: 1', `    lastSeq: ${seq}`, '---', `# ${plan.title.replace(/[\r\n]+/g, ' ')}`, ''].join('\n');
  return new TextEncoder().encode(text);
}

function record(tally: Tally, page: string, section: string, w: PageWrite): void {
  if (w.kind === 'written') tally.written++;
  else if (w.kind === 'unchanged') tally.unchanged++;
  else if (w.kind === 'skipped') tally.skipped++;
  else tally.conflicts.push({ page, section, file: w.conflictPath });
}

async function writeSections(files: PageFiles, target: PageTarget, plan: DraftPlan, seq: number, hasher: DevRuntime['hasher'], tally: Tally): Promise<void> {
  for (const section of plan.sections) {
    const r = await writePageSection(files, target, proposalFor(section, seq), hasher);
    if (r.ok) record(tally, plan.id, section.sectionId, r.value);
    else tally.problems.push(`${target.path}#${section.sectionId}: ${r.error.code}: ${r.error.message}`);
  }
}

export async function generateDrafts(rt: DevRuntime, kinds: ReadonlySet<'concept' | 'module'>): Promise<Result<GenerateReport, DomainError>> {
  const head = await loadHead(rt);
  if (!head.ok) return head;
  const files = await rt.pageStore();
  const tally = newTally();
  const plans = planDrafts(head.value, kinds, tally.problems);
  let created = 0;
  for (const plan of plans) {
    const target: PageTarget = { area: 'draft', path: plan.path };
    const existing = await files.read(target);
    if (existing.ok && existing.value === null) {
      const made = await createPage(files, target, draftBytes(plan, head.value.seq));
      if (!made.ok) {
        tally.problems.push(`${plan.path}: ${made.error.code}: ${made.error.message}`);
        continue;
      }
      created++;
    } else if (!existing.ok) {
      tally.problems.push(`${plan.path}: ${existing.error.code}: ${existing.error.message}`);
      continue;
    }
    await writeSections(files, target, plan, head.value.seq, rt.hasher, tally);
  }
  return ok({ ...tally, revision: head.value.seq, pages: plans.length, created });
}

export interface PublishReport extends Tally {
  readonly drafts: number;
  readonly created: number;
}

/** The sections of a draft as write proposals: their content, sources (decoded) and seq. */
function draftProposals(bytes: Uint8Array): { id: string; plan: DraftPlan['sections'] } | null {
  const read = readPage(bytes);
  if (read.state !== 'managed') return null;
  const sections: GeneratedSection[] = read.page.sections.map((s) => ({
    sectionId: s.id,
    content: decodeUtf8(bytes.subarray(s.contentStart, s.contentEnd)),
    sources: s.sources.map((x) => decodeURIComponent(x)),
  }));
  return { id: read.page.id, plan: sections };
}

export async function publishDrafts(rt: DevRuntime): Promise<Result<PublishReport, DomainError>> {
  if (!rt.user.publishGenerated) return err(domainError('PUBLISH_DISABLED', 'publishing generated pages is off; set wiki.publishGenerated to true in the user configuration to enable it'));
  const head = await loadHead(rt);
  if (!head.ok) return head;
  const live = await loadLivePages(rt);
  if (!live.ok) return live;
  const files = await rt.pageStore();
  const taken = new Set(live.value.flatMap((p) => (p.read.state === 'managed' ? [p.read.page.id as string] : [])));
  const drafts = await files.list('draft');
  if (!drafts.ok) return drafts;
  const tally = newTally();
  let created = 0;
  for (const path of drafts.value) {
    const draft = await files.read({ area: 'draft', path });
    const parsed = draft.ok && draft.value !== null ? draftProposals(draft.value) : null;
    if (!draft.ok || draft.value === null || parsed === null) {
      tally.problems.push(`${path}: the draft is missing or not a managed page`);
      continue;
    }
    const target: PageTarget = { area: 'wiki', path };
    const existing = await files.read(target);
    if (!existing.ok) {
      tally.problems.push(`${path}: ${existing.error.code}: ${existing.error.message}`);
    } else if (existing.value === null) {
      if (taken.has(parsed.id)) {
        tally.problems.push(`${path}: another page already has the id "${parsed.id}"`);
        continue;
      }
      const made = await createPage(files, target, draft.value);
      if (made.ok) created++;
      else tally.problems.push(`${path}: ${made.error.code}: ${made.error.message}`);
    } else {
      await writeSections(files, target, { path, id: parsed.id, kind: 'concept', title: parsed.id, sections: parsed.plan }, head.value.seq, rt.hasher, tally);
    }
  }
  return ok({ ...tally, drafts: drafts.value.length, created });
}

export function formatGenerate(r: GenerateReport): string {
  const lines = [`drafts at revision ${r.revision}: ${r.pages} pages (${r.created} new); sections: ${r.written} written, ${r.unchanged} unchanged, ${r.skipped} skipped, ${r.conflicts.length} conflicts`];
  for (const c of r.conflicts) lines.push(`  conflict: ${c.page}#${c.section} was edited by hand; proposal in .cie/${c.file}`);
  for (const p of r.problems) lines.push(`  problem: ${p}`);
  return `${lines.join('\n')}\n`;
}

export function formatPublish(r: PublishReport): string {
  const lines = [`published from ${r.drafts} drafts: ${r.created} pages created; sections: ${r.written} written, ${r.unchanged} unchanged, ${r.skipped} skipped (no slot), ${r.conflicts.length} conflicts`];
  for (const c of r.conflicts) lines.push(`  conflict: ${c.page}#${c.section} was edited by hand; proposal in .cie/${c.file}`);
  for (const p of r.problems) lines.push(`  problem: ${p}`);
  return `${lines.join('\n')}\n`;
}
