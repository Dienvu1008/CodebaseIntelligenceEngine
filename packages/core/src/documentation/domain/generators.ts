/**
 * Template generators (P04-08, DOCUMENTATION_MODEL §2, §6, §10): pure functions from facts to the Markdown that
 * goes between a section's markers. No LLM, no I/O, no clock. The same facts always give the same bytes, with LF
 * line endings (the writer converts them to the page's, DOC-003).
 *
 *   codeLocations   concept pages: where the concept lives in code, with the claim status as a text label
 *   symbolInventory module pages: the symbols the file declares
 *   dependencyList  module pages: imports and importers
 *   componentLocations  component pages: the member modules
 *
 * Symbols link with the canonical `cie:symbol/` scheme, so the page's links stay resolvable (DOC-004). Status always
 * comes with a word, never an emoji alone (accessibility). `sources` lists the ids the section was derived from
 * (DOC-006): the subject and, up to MAX_SOURCES, the items. Beyond that the subject stands for its members; the
 * overflow reference arrives with staleness propagation (Phase 05).
 */
import type { SectionProposal } from './section-writer.js';
import type { ComponentFacts, ConceptFacts, DependencyFacts, DependencyRow, LocationRow, ModuleFacts } from './generator-facts.js';

export interface GeneratedSection {
  readonly sectionId: string;
  /** The text between the markers, starting and ending with a newline. */
  readonly content: string;
  readonly sources: readonly string[];
}

export const MAX_SOURCES = 40;

const BADGES: Readonly<Record<string, string>> = {
  verified: '\u2705 verified',
  user_asserted: '\u2705 user-asserted',
  inferred: '\uD83D\uDD36 inferred',
  unknown: '\u2754 unknown',
};

const badge = (status: string | null): string => (status === null ? '' : (BADGES[status] ?? status));

/** Text for a table cell or a link label: no pipe, no line break, no bracket that could end a link. */
const cell = (s: string): string => s.replace(/\\/g, '\\\\').replace(/[|[\]`]/g, (c) => `\\${c}`).replace(/\s+/g, ' ').trim();
const code = (s: string): string => `\`${s.replace(/`/g, "'").replace(/\|/g, '\\|')}\``;

/** The id as a `cie:symbol/` destination: only the characters that would end or change the link are escaped. */
export function symbolLink(label: string, id: string): string {
  const dest = id.replace(/[%#?\s[\]<>|\\`]/g, (c) => encodeURIComponent(c));
  return `[${cell(label)}](cie:symbol/${dest})`;
}

const place = (r: LocationRow): string => code(`${r.path}:${r.line}`);

function sourcesOf(subject: string, items: readonly string[]): string[] {
  return items.length <= MAX_SOURCES ? [subject, ...items] : [subject];
}

const section = (sectionId: string, body: string, sources: readonly string[]): GeneratedSection => ({ sectionId, content: `\n${body.trimEnd()}\n`, sources });

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

export function codeLocations(f: ConceptFacts): GeneratedSection {
  const heading = '## Where it lives in code';
  if (f.rows.length === 0) return section('code-locations', `${heading}\n\nNo code is linked to this concept yet.`, [f.concept]);
  const rows = f.rows.map((r) => [symbolLink(r.name, r.id), badge(r.status), place(r)]);
  return section('code-locations', `${heading}\n\n${table(['Symbol', 'Status', 'Location'], rows)}`, sourcesOf(f.concept, [...f.claims, ...f.rows.map((r) => r.id)]));
}

export function symbolInventory(f: ModuleFacts): GeneratedSection {
  const heading = '## Symbols';
  if (f.symbols.length === 0) return section('symbols', `${heading}\n\nThis file declares no symbols.`, [f.module]);
  const rows = f.symbols.map((r) => [symbolLink(r.name, r.id), r.kind, r.exported ? 'exported' : 'internal', String(r.line)]);
  return section('symbols', `${heading}\n\n${table(['Symbol', 'Kind', 'Visibility', 'Line'], rows)}`, sourcesOf(f.module, f.symbols.map((r) => r.id)));
}

function dependencyLine(d: DependencyRow): string {
  const note = d.status === 'verified' && (d.precision === 'exact' || d.precision === null) ? '' : ` (${[d.status, d.precision].filter((x): x is string => x !== null).join(', ')})`;
  const target = d.kind === 'module' ? symbolLink(d.id.replace(/^mod:[a-z]+:/, ''), d.id) : code(d.id.replace(/^(ext|unres):/, ''));
  return `- ${target}${note}`;
}

export function dependencyList(f: DependencyFacts): GeneratedSection {
  const list = (rows: readonly DependencyRow[]): string => (rows.length === 0 ? 'None.' : rows.map(dependencyLine).join('\n'));
  const body = `## Dependencies\n\n### Imports\n\n${list(f.imports)}\n\n### Imported by\n\n${list(f.importedBy)}`;
  return section('dependencies', body, sourcesOf(f.subject, [...f.imports, ...f.importedBy].map((d) => d.id)));
}

export function componentLocations(f: ComponentFacts): GeneratedSection {
  const heading = '## Members';
  if (f.members.length === 0) return section('members', `${heading}\n\nThis component has no member modules yet.`, [f.component]);
  const rows = f.members.map((r) => [symbolLink(r.path, r.id), code(r.path)]);
  return section('members', `${heading}\n\n${table(['Module', 'File'], rows)}`, sourcesOf(f.component, f.members.map((r) => r.id)));
}

/**
 * A generated section as a write proposal. Marker attributes cannot hold whitespace, commas or >, so source ids are
 * percent-encoded for the marker (%2C, %20, %3E, %25); a reader decodes them with decodeURIComponent.
 */
export function proposalFor(s: GeneratedSection, seq: number): SectionProposal {
  const safe = (id: string): string => id.replace(/[%,<>\s]/g, (c) => encodeURIComponent(c));
  return { sectionId: s.sectionId, content: s.content, gen: 'template', seq, sources: s.sources.map(safe) };
}
