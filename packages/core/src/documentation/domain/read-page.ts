/**
 * Reads a page's bytes into one of three states (DOCUMENTATION_MODEL §3, DOC-005, DOC-007):
 *
 *   managed    a valid `cie.id`, well-formed markers: generators may write (subject to DOC-002).
 *   unmanaged  no usable `cie.id` (absent, or front matter outside the supported YAML subset): the page is
 *              indexed for links and search, and no generator ever writes to it.
 *   malformed  an id is present but the markers are unpaired, nested, mismatched or duplicated: no writes (DOC-007).
 *
 * Pure: bytes in, value out. Never throws.
 */
import type { DomainError } from '../../shared-kernel/index.js';
import { readFrontMatter } from './front-matter-yaml.js';
import { parsePage } from './page-parser.js';
import type { ParsedPage } from './wiki-page.js';
import { WikiPage } from './wiki-page.js';

export type PageRead =
  | { readonly state: 'managed'; readonly page: WikiPage; readonly parsed: ParsedPage }
  | { readonly state: 'unmanaged'; readonly reason: string; readonly parsed: ParsedPage }
  | { readonly state: 'malformed'; readonly error: DomainError; readonly parsed: ParsedPage };

/** Codes of `WikiPage.from` that mean "this page has no usable identity" rather than "the markers are broken". */
const IDENTITY_CODES = new Set(['DOC_005_MISSING_CIE_FIELD', 'DOC_005_MISSING_ID', 'DOC_005_INVALID_ID']);

export function readPage(bytes: Uint8Array): PageRead {
  const parsed = parsePage(bytes);
  const value = parsed.hasFrontMatter ? readFrontMatter(parsed.frontMatterText) : null;
  if (value === null) {
    const why = parsed.hasFrontMatter ? 'the front matter is empty or outside the supported YAML subset' : 'the page has no front matter';
    return { state: 'unmanaged', reason: why, parsed };
  }
  const built = WikiPage.from(parsed, value);
  if (built.ok) return { state: 'managed', page: built.value, parsed };
  return IDENTITY_CODES.has(built.error.code) ? { state: 'unmanaged', reason: built.error.message, parsed } : { state: 'malformed', error: built.error, parsed };
}
