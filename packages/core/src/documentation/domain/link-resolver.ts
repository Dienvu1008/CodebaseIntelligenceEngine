/**
 * LinkResolver (DOC-004, DOCUMENTATION_MODEL §6): classifies every link of a page for one revision as
 *
 *   resolved    the target exists at head
 *   redirected  the target id is gone and lineage names where it went
 *   stale       the target exists but changed since the page or section was written (span hash differs)
 *   broken      the target was deleted, never existed, or the link itself is unusable
 *
 * The resolver is pure. What the knowledge base knows is behind the `LinkTargets` port, answered per target with
 * the revision to compare against: the `seq` of the generated section the link sits in, else the page's
 * `generated.lastSeq`, else null (no baseline, so a present target is simply `resolved`). Lineage is Phase 05, so
 * until then a port never answers `moved`; the state exists and is tested through a fake.
 */
import type { PageLink, LinkTarget } from './link-extractor.js';
import { extractLinks } from './link-extractor.js';
import type { ParsedPage, WikiPage } from './wiki-page.js';

export type LinkState = 'resolved' | 'redirected' | 'stale' | 'broken';

/** What the knowledge base says about one target at head. */
export type TargetFact =
  | { readonly state: 'present'; /** The target changed after `since`. Always false when `since` is null. */ readonly changedSince: boolean }
  | { readonly state: 'moved'; readonly to: string }
  | { readonly state: 'absent' };

export interface LinkTargets {
  fact(target: Exclude<LinkTarget, { kind: 'invalid' }>, since: number | null): TargetFact;
}

export interface ResolvedLink extends PageLink {
  readonly state: LinkState;
  /** The new target for `redirected`; the reason for `broken` links that are unusable. */
  readonly detail: string | null;
}

function classify(link: PageLink, since: number | null, targets: LinkTargets): { state: LinkState; detail: string | null } {
  if (link.target.kind === 'invalid') return { state: 'broken', detail: link.target.why };
  const fact = targets.fact(link.target, since);
  if (fact.state === 'absent') return { state: 'broken', detail: null };
  if (fact.state === 'moved') return { state: 'redirected', detail: fact.to };
  return { state: since !== null && fact.changedSince ? 'stale' : 'resolved', detail: null };
}

/** The revision a link was written against: its generated section's seq, else the page's last generation. */
function baseline(link: PageLink, parsed: ParsedPage, page: WikiPage): number | null {
  const section = link.section === null ? undefined : parsed.sections.find((s) => s.sectionId === link.section);
  return section === undefined ? (page.frontMatter.generated?.lastSeq ?? null) : section.genSeq;
}

/** Classifies every link of a managed or unmanaged page; `page` is null for an unmanaged page (no baseline). */
export function resolveLinks(parsed: ParsedPage, page: WikiPage | null, pagePath: string, targets: LinkTargets): ResolvedLink[] {
  return extractLinks(parsed, pagePath).map((link) => {
    const since = page === null ? null : baseline(link, parsed, page);
    return { ...link, ...classify(link, since, targets) };
  });
}

/** What `wiki validate` reports for links (DOC-004): the broken and stale ones, with their position. */
export const linkProblems = (links: readonly ResolvedLink[]): ResolvedLink[] => links.filter((l) => l.state === 'broken' || l.state === 'stale');
