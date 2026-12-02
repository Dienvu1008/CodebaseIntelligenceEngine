/**
 * Page registry (DOC-005): tracks `WikiPage` by their `cie.id`. Duplicate IDs invalidate both pages;
 * they are reported and not counted as valid. The registry is a pure, immutable value.
 */
import type { PageId } from '../../shared-kernel/index.js';
import { domainError } from '../../shared-kernel/index.js';
import type { DomainError, Result } from '../../shared-kernel/index.js';
import { err, ok } from '../../shared-kernel/index.js';
import type { WikiPage } from './wiki-page.js';

export interface RegistryEntry {
  readonly page: WikiPage;
  /** The file path as supplied by the caller (workspace-relative). */
  readonly path: string;
}

export interface DuplicateId {
  readonly id: PageId;
  readonly paths: readonly string[];
}

export interface PageRegistry {
  /** All valid (non-duplicate) pages, in the order they were registered. */
  readonly pages: readonly RegistryEntry[];
  /** Every id that appeared on more than one page. DOC-005: both pages are invalid. */
  readonly duplicates: readonly DuplicateId[];
  /** Looks up a valid page by its stable id. */
  byId(id: PageId): RegistryEntry | null;
}

/** Builds an immutable registry from a list of `(path, page)` pairs. */
export function buildRegistry(entries: ReadonlyArray<{ path: string; page: WikiPage }>): PageRegistry {
  // Collect all ids and detect duplicates.
  const idToEntries = new Map<PageId, Array<{ path: string; page: WikiPage }>>();
  for (const e of entries) {
    const list = idToEntries.get(e.page.id) ?? [];
    list.push(e);
    idToEntries.set(e.page.id, list);
  }
  const duplicates: DuplicateId[] = [];
  const duplicateIds = new Set<PageId>();
  for (const [id, list] of idToEntries) {
    if (list.length > 1) {
      duplicates.push({ id, paths: list.map((e) => e.path) });
      duplicateIds.add(id);
    }
  }
  const valid = entries.filter((e) => !duplicateIds.has(e.page.id)).map((e) => ({ page: e.page, path: e.path }));
  const byIdMap = new Map(valid.map((e) => [e.page.id, e]));
  return {
    pages: valid,
    duplicates,
    byId: (id) => byIdMap.get(id) ?? null,
  };
}

/** Validates a single new page against an existing registry; returns an error when the id is already taken. */
export function validateUniqueId(registry: PageRegistry, page: WikiPage, path: string): Result<void, DomainError> {
  const existing = registry.byId(page.id);
  if (existing !== null && existing.path !== path) {
    return err(domainError('DOC_005_DUPLICATE_ID', `page id "${page.id}" is already used by ${existing.path}`, { id: page.id, existing: existing.path, candidate: path }));
  }
  return ok(undefined);
}
