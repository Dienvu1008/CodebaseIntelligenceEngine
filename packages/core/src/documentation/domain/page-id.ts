/**
 * WikiPage and Section identity (DOC-005): a `PageId` is a workspace-unique, stable string that the page
 * owner sets once in front matter and never changes when the file is renamed or moved. The raw string is
 * normalised before branding (lower-case, forward slashes, leading and trailing slashes stripped).
 *
 * Construction rules (DOC-005):
 *  - must not be empty;
 *  - must contain only printable ASCII, no control characters, no raw `#`;
 *  - is case-folded to lower-case and trailing/leading whitespace is removed.
 */
import type { DomainError } from '../../shared-kernel/index.js';
import { domainError } from '../../shared-kernel/index.js';
import type { PageId, SectionId } from '../../shared-kernel/index.js';
import type { Result } from '../../shared-kernel/index.js';
import { err, ok } from '../../shared-kernel/index.js';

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
