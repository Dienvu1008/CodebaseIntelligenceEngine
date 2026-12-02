/**
 * WikiPage value objects (DOC-001, DOC-002, DOC-005, DOC-007, DOCUMENTATION_MODEL §2–§5):
 *
 *  - `ParsedPage`: the raw output of `PageParser` — markers with offsets, front matter text.
 *  - `WikiPage`: a resolved, validated view of the page used by writers and generators.
 *
 * Invariants checked here:
 *   DOC-001: every byte of the page belongs to exactly one ownership region.
 *   DOC-005: the page has a unique `cie.id` in front matter (uniqueness across pages is the registry's job).
 *   DOC-007: markers are non-nested, paired, and each section id is unique per page.
 */
import type { DomainError, PageId, SectionId } from '../../shared-kernel/index.js';
import { domainError } from '../../shared-kernel/index.js';
import type { Result } from '../../shared-kernel/index.js';
import { err, ok } from '../../shared-kernel/index.js';

// ------------------------------------------------------------------ identity (DOC-005)

/**
 * A `PageId` is a workspace-unique, stable string the page owner sets once in front matter; renaming or moving the
 * file does not change it. It is normalised before branding: trimmed, lower-case, forward slashes, no leading or
 * trailing slash. It must be printable ASCII without `#` or whitespace (it is also a claim origin and actor token).
 */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function bad(msg: string, value: unknown): Result<never, DomainError> {
  return err(domainError('DOC_005_INVALID_ID', msg, { value }));
}

export function pageId(raw: string): Result<PageId, DomainError> {
  const s = raw.trim().toLowerCase().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.length === 0) return bad('page id must not be empty', raw);
  if (!PRINTABLE_ASCII.test(s)) return bad('page id must contain only printable ASCII', raw);
  if (s.includes('#')) return bad('page id must not contain "#"', raw);
  if (/\s/.test(s)) return bad('page id must not contain whitespace (it is used as a claim origin and actor)', raw);
  return ok(s as PageId);
}

export function sectionId(raw: string): Result<SectionId, DomainError> {
  const s = raw.trim();
  if (s.length === 0) return bad('section id must not be empty', raw);
  if (!PRINTABLE_ASCII.test(s)) return bad('section id must contain only printable ASCII', raw);
  if (s.includes(' ')) return bad('section id must not contain spaces', raw);
  return ok(s as SectionId);
}

// ------------------------------------------------------------------ parsed

export type PageKind = 'concept' | 'module' | 'component' | 'flow' | 'guide' | 'index';
export type GenKind = 'template' | `llm:${string}`;

/** One `<!-- cie:begin … -->` / `<!-- cie:end … -->` pair as extracted by the parser. */
export interface ParsedSection {
  readonly sectionId: string;
  /** `template` or `llm:<model>` */
  readonly gen: GenKind;
  readonly genSeq: number;
  /** SHA-256 of the content bytes at the last generator write, `sha256:…`. */
  readonly writtenHash: string;
  /** Source IDs the section was derived from, comma-separated in the marker. */
  readonly sources: readonly string[];
  /** Byte offset of the first byte of the `<!-- cie:begin` marker. */
  readonly beginOffset: number;
  /** First byte after the begin marker: the generated content is exactly [contentStart, contentEnd). */
  readonly contentStart: number;
  /** Byte offset of the first byte of the `<!-- cie:end` marker. */
  readonly contentEnd: number;
  /** First byte after the end marker. */
  readonly endOffset: number;
}
/** An insertion slot `<!-- cie:slot section=… -->` where a generator may add a new section. */
export interface ParsedSlot {
  readonly sectionId: string;
  /** Byte offset of the first byte of the slot marker. */
  readonly offset: number;
  /** Byte offset just after the slot marker. */
  readonly end: number;
}

/** The raw result of parsing a Markdown page. No validation of correctness yet. */
export interface ParsedPage {
  /** Whether the front matter block ended cleanly (`--- … ---`). */
  readonly hasFrontMatter: boolean;
  /** The raw YAML text between the opening and closing `---`, or empty. */
  readonly frontMatterText: string;
  /** Byte offset of the first byte after the closing `---\n` (or 0 if no front matter). */
  readonly frontMatterEnd: number;
  readonly sections: readonly ParsedSection[];
  readonly slots: readonly ParsedSlot[];
  /** DOC-007: unpaired, nested, mismatched or anonymous markers (empty when the markers are well formed). */
  readonly markerProblems: readonly string[];
  /** Source text, as a Uint8Array (UTF-8 or as-is; the parser does not decode). */
  readonly bytes: Uint8Array;
}

// ------------------------------------------------------------------ front matter

export interface PageFrontMatter {
  readonly id: PageId;
  readonly kind: PageKind | null;
  readonly title: string | null;
  readonly aliases: readonly string[];
  /** What the page describes (node ids); each becomes a describes user assertion. */
  readonly subjects: readonly string[];
  readonly abstract: boolean;
  /** User-authored relations; raw strings — validation is the claim layer's job. */
  readonly relations: readonly RawRelation[];
  /** Generator metadata, may be absent on user-only pages. */
  readonly generated: { readonly schema: number; readonly lastSeq: number } | null;
}

export interface RawRelation {
  readonly type: string;
  readonly from: string | null;
  readonly to: string | null;
}

// ------------------------------------------------------------------ wiki page

export type SectionOwner = 'generated' | 'user';

/** A section resolved and validated on the page. */
export interface Section {
  readonly id: SectionId;
  readonly owner: SectionOwner;
  /** Present when owner is 'generated'. */
  readonly gen: GenKind | null;
  readonly genSeq: number | null;
  readonly writtenHash: string | null;
  readonly sources: readonly string[];
  /** Byte range of the full marker+content block: [begin, end). */
  readonly begin: number;
  readonly end: number;
  /** Byte range of just the content between the markers: [contentStart, end-of-content). */
  readonly contentStart: number;
  readonly contentEnd: number;
}

/** The user-owned regions of the page (not inside any generated section). */
export interface UserRegion {
  readonly begin: number;
  readonly end: number;
}

/** A validated WikiPage. Build with `WikiPage.from`. */
export class WikiPage {
  private constructor(
    readonly bytes: Uint8Array,
    readonly frontMatter: PageFrontMatter,
    readonly sections: readonly Section[],
    readonly userRegions: readonly UserRegion[],
  ) {}

  get id(): PageId {
    return this.frontMatter.id;
  }

  /** The section with this id, or null. */
  sectionById(id: SectionId): Section | null {
    return this.sections.find((s) => s.id === id) ?? null;
  }

  /**
   * Builds a WikiPage from a ParsedPage and the YAML front-matter value (already parsed by the caller).
   * Enforces DOC-001, DOC-005, DOC-007.
   */
  static from(parsed: ParsedPage, frontMatterValue: unknown): Result<WikiPage, DomainError> {
    // DOC-005: a page must have a cie.id.
    const fm = extractFrontMatter(frontMatterValue);
    if (!fm.ok) return fm;

    // DOC-007: validate markers: paired, non-nested, named, unique ids.
    const problem = parsed.markerProblems[0];
    if (problem !== undefined) return err(domainError('DOC_007_MALFORMED_MARKERS', `MALFORMED_MARKERS: ${problem}`, { problems: parsed.markerProblems }));
    const sectResult = validateSections(parsed);
    if (!sectResult.ok) return sectResult;
    const sections = sectResult.value;

    // DOC-001: derive user-owned regions as the complement of generated sections.
    const userRegions = deriveUserRegions(parsed.bytes.length, sections);

    return ok(new WikiPage(parsed.bytes, fm.value, sections, userRegions));
  }
}

// ------------------------------------------------------------------ helpers

const PAGE_KINDS: readonly string[] = ['concept', 'module', 'component', 'flow', 'guide', 'index'];

function extractFrontMatter(raw: unknown): Result<PageFrontMatter, DomainError> {
  if (raw === null || typeof raw !== 'object') return err(domainError('DOC_005_MISSING_CIE_FIELD', 'page has no front matter or cie field is not an object'));
  const cie = (raw as Record<string, unknown>)['cie'];
  if (cie === null || typeof cie !== 'object') return err(domainError('DOC_005_MISSING_CIE_FIELD', 'front matter has no cie object'));
  const c = cie as Record<string, unknown>;
  const rawId = c['id'];
  if (typeof rawId !== 'string') return err(domainError('DOC_005_MISSING_ID', 'cie.id is required and must be a string'));
  const id = pageId(rawId);
  if (!id.ok) return id;
  return ok(assembleFrontMatter(id.value, c));
}

function assembleFrontMatter(id: PageId, c: Record<string, unknown>): PageFrontMatter {
  const kind = typeof c['kind'] === 'string' && PAGE_KINDS.includes(c['kind']) ? (c['kind'] as PageKind) : null;
  const title = typeof c['title'] === 'string' ? c['title'] : null;
  const aliases = Array.isArray(c['aliases']) ? (c['aliases'] as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const subjects = Array.isArray(c['subjects']) ? (c['subjects'] as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const abstract = c['abstract'] === true;
  const rawRels = Array.isArray(c['relations']) ? c['relations'] : [];
  const relations: RawRelation[] = rawRels.flatMap((r) => {
    if (r === null || typeof r !== 'object') return [];
    const ro = r as Record<string, unknown>;
    return [{ type: typeof ro['type'] === 'string' ? ro['type'] : '', from: typeof ro['from'] === 'string' ? ro['from'] : null, to: typeof ro['to'] === 'string' ? ro['to'] : null }];
  });
  const gen = c['generated'] != null && typeof c['generated'] === 'object' ? c['generated'] as { schema?: unknown; lastSeq?: unknown } : null;
  const generated = gen !== null && typeof gen['schema'] === 'number' && typeof gen['lastSeq'] === 'number' ? { schema: gen['schema'], lastSeq: gen['lastSeq'] } : null;
  return { id, kind, title, aliases, subjects, abstract, relations, generated };
}

function validateSections(parsed: ParsedPage): Result<Section[], DomainError> {
  const seen = new Set<string>();
  const sections: Section[] = [];
  // Sort by begin offset; they should already be in order from the parser.
  const ordered = [...parsed.sections].sort((a, b) => a.beginOffset - b.beginOffset);
  let last = 0;
  for (const p of ordered) {
    // DOC-007: non-overlapping (a previous section must have ended before this begins).
    if (p.beginOffset < last) {
      return err(domainError('DOC_007_MALFORMED_MARKERS', `MALFORMED_MARKERS: section ${p.sectionId} overlaps a previous section`, { section: p.sectionId }));
    }
    // DOC-007: unique ids.
    if (seen.has(p.sectionId)) {
      return err(domainError('DOC_007_MALFORMED_MARKERS', `MALFORMED_MARKERS: section id ${p.sectionId} is used more than once`, { section: p.sectionId }));
    }
    seen.add(p.sectionId);
    const id = sectionId(p.sectionId);
    if (!id.ok) return id;
    sections.push({
      id: id.value,
      owner: 'generated',
      gen: p.gen,
      genSeq: p.genSeq,
      writtenHash: p.writtenHash,
      sources: p.sources,
      begin: p.beginOffset,
      end: p.endOffset,
      contentStart: p.contentStart,
      contentEnd: p.contentEnd,
    });
    last = p.endOffset;
  }
  return ok(sections);
}

function deriveUserRegions(totalBytes: number, sections: readonly Section[]): UserRegion[] {
  const regions: UserRegion[] = [];
  let pos = 0;
  for (const s of [...sections].sort((a, b) => a.begin - b.begin)) {
    if (pos < s.begin) regions.push({ begin: pos, end: s.begin });
    pos = s.end;
  }
  if (pos < totalBytes) regions.push({ begin: pos, end: totalBytes });
  return regions;
}
