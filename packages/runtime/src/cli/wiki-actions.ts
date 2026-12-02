/**
 * `cie dev wiki adopt` and `cie dev wiki resolve`: the two commands that change a page because the user said so.
 *
 * adopt    gives a page without an id its `cie.id` (DOCUMENTATION_MODEL §3). Only files under the wiki directory.
 * resolve  answers a DOC-002 conflict (DOCUMENTATION_MODEL §8) with accept, keep or detach, writes the page through
 *          the guarded store, and removes the conflict file. `ignore` needs no command: leave the file.
 */
import path from 'node:path';
import {
  adoptPage,
  canonicalizePath,
  defaultPageId,
  domainError,
  err,
  ok,
  pageId,
  readPage,
  resolveConflict,
  type ConflictResolution,
  type DomainError,
  type PageFiles,
  type PageTarget,
  type Result,
} from '@cie/core';
import type { DevRuntime } from '../composition/dev-runtime.js';
import { loadHead, loadLivePages, relativeToWiki, wikiDirOf } from './wiki-shared.js';

const fail = (code: string, message: string): Result<never, DomainError> => err(domainError(code, message));

/** A path given on the command line, as a canonical workspace-relative path. */
function workspaceRelative(rt: DevRuntime, file: string): Result<string, DomainError> {
  const rel = path.isAbsolute(file) ? path.relative(rt.workspaceRoot, file) : file;
  const c = canonicalizePath(rel.split(path.sep).join('/'));
  return c.ok ? ok(c.value) : fail('WIKI_PATH_INVALID', `"${file}" is not a path inside the workspace`);
}

export async function adoptFile(rt: DevRuntime, file: string, id: string | undefined): Promise<Result<{ path: string; id: string }, DomainError>> {
  const rel = workspaceRelative(rt, file);
  if (!rel.ok) return rel;
  if (!rel.value.startsWith(`${wikiDirOf(rt)}/`) || !/\.md$/i.test(rel.value)) return fail('WIKI_PATH_INVALID', `only Markdown files under ${wikiDirOf(rt)}/ can be adopted`);
  const inWiki = relativeToWiki(rt, rel.value);
  const chosen = id === undefined ? defaultPageId(inWiki) : pageId(id);
  if (!chosen.ok) return chosen;
  const live = await loadLivePages(rt);
  if (!live.ok) return live;
  const clash = live.value.find((p) => p.path !== rel.value && p.read.state === 'managed' && p.read.page.id === chosen.value);
  if (clash !== undefined) return fail('DOC_005_DUPLICATE_ID', `the id "${chosen.value}" is already used by ${clash.path}; pass --id to choose another`);
  const files = await rt.pageStore();
  const target: PageTarget = { area: 'wiki', path: inWiki };
  const done = await files.withLock(target, async () => {
    const bytes = await files.read(target);
    if (!bytes.ok) return bytes;
    if (bytes.value === null) return fail('DOC_PAGE_MISSING', `${rel.value} does not exist`);
    const adopted = adoptPage(bytes.value, chosen.value);
    return adopted.ok ? files.replace(target, rt.hasher.sha256(bytes.value), adopted.value) : adopted;
  });
  return done.ok ? ok({ path: rel.value, id: chosen.value }) : done;
}

/**
 * Finds the page with this id that holds the section, in the wiki directory first and then among the drafts. A draft
 * and its published page share an id, so the section decides which of them the conflict is about.
 */
async function locate(rt: DevRuntime, files: PageFiles, id: string, sectionId: string): Promise<PageTarget | null> {
  const holds = (bytes: Uint8Array | null): boolean => {
    const read = bytes === null ? null : readPage(bytes);
    return read?.state === 'managed' && read.page.id === id && read.page.sections.some((s) => s.id === sectionId);
  };
  const live = await loadLivePages(rt);
  const hit = live.ok ? live.value.find((p) => holds(p.bytes)) : undefined;
  if (hit !== undefined) return { area: 'wiki', path: relativeToWiki(rt, hit.path) };
  const drafts = await files.list('draft');
  for (const p of drafts.ok ? drafts.value : []) {
    const bytes = await files.read({ area: 'draft', path: p });
    if (bytes.ok && holds(bytes.value)) return { area: 'draft', path: p };
  }
  return null;
}

/** The proposal text of a conflict file: everything after its header line. */
const proposalOf = (text: string): string => text.slice(text.indexOf('\n') + 1);

export async function resolveFile(rt: DevRuntime, id: string, sectionId: string, resolution: ConflictResolution): Promise<Result<{ page: string; section: string; resolution: ConflictResolution }, DomainError>> {
  const files = await rt.pageStore();
  const conflict = await files.readConflict(id, sectionId);
  if (!conflict.ok) return conflict;
  if (conflict.value === null) return fail('DOC_CONFLICT_NONE', `there is no pending conflict for section "${sectionId}" of page ${id}`);
  const target = await locate(rt, files, id, sectionId);
  if (target === null) return fail('DOC_PAGE_MISSING', `no page with the id "${id}" has a section "${sectionId}"`);
  const head = await loadHead(rt);
  const done = await files.withLock(target, async () => {
    const bytes = await files.read(target);
    if (!bytes.ok) return bytes;
    if (bytes.value === null) return fail('DOC_PAGE_MISSING', `${target.path} does not exist`);
    const read = readPage(bytes.value);
    const section = read.state === 'managed' ? read.page.sections.find((s) => s.id === sectionId) : undefined;
    if (section === undefined) return fail('DOC_CONFLICT_NO_SECTION', `page ${id} has no section "${sectionId}"`);
    const proposal = { sectionId, content: proposalOf(conflict.value ?? ''), gen: 'template' as const, seq: head.ok ? head.value.seq : (section.genSeq ?? 0), sources: section.sources };
    const next = resolveConflict(bytes.value, proposal, resolution, rt.hasher);
    return next.ok ? files.replace(target, rt.hasher.sha256(bytes.value), next.value) : next;
  });
  if (!done.ok) return done;
  const cleared = await files.clearConflict(id, sectionId);
  if (!cleared.ok) return cleared;
  return ok({ page: id, section: sectionId, resolution });
}

export const isResolution = (s: string | undefined): s is ConflictResolution => s === 'accept' || s === 'keep' || s === 'detach';
