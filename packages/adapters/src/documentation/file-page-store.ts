/**
 * FilePageStore: the file-system implementation of PageFiles (DOC-002, DOC-003, SEC-002).
 *
 *   - Every path is resolved under its area's root and checked by WriteConfinement before anything is written:
 *     `wiki` pages under `<workspace>/<wikiDir>` (purpose `wiki`), drafts, conflicts and locks under the state
 *     directory (purpose `state`). A symlink or junction that leaves the root is refused on its real location.
 *   - A page is replaced by writing a temp file next to it and renaming it over the page, so a reader sees the old
 *     page or the new one, never half of one, and a crash leaves at most a `.<name>.cie-tmp-*` file.
 *   - Before the rename the page is read again and compared with the bytes the caller read: a human editor does not
 *     take our lock, so a change made since is DOC_WRITE_RACE and nothing is written.
 *   - A lock is a directory created with mkdir (atomic on every OS) under `<state>/locks/`, holding a small record
 *     of who took it and when. A lock older than `staleLockMs` belongs to a dead holder and is taken over.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalizePath, domainError, err, ok, type ContentHash, type DomainError, type Hasher, type PageFiles, type PageTarget, type Result } from '@cie/core';
import { WriteConfinement } from '../fs/write-confinement.js';

export interface FilePageStoreOptions {
  readonly workspaceRoot: string;
  /** Workspace-relative wiki directory; without it the `wiki` area is not writable. */
  readonly wikiDir?: string;
  /** Absolute state directory (`<workspace>/.cie` by default). */
  readonly stateDir: string;
  readonly hasher: Hasher;
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 60_000;
const LOCK_POLL_MS = 20;
const RENAME_RETRIES = 6;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;
const fail = (c: string, message: string, details: Record<string, unknown> = {}): Result<never, DomainError> => err(domainError(c, message, details));

/** A relative path made of canonical segments only: no `..`, no absolute parts, nothing the OS would treat specially. */
function checkedRelative(rel: string): Result<string, DomainError> {
  const c = canonicalizePath(rel);
  return c.ok ? ok(c.value) : fail('WRITE_NOT_PERMITTED', `"${rel}" is not a portable relative path`, { path: rel });
}

export class FilePageStore implements PageFiles {
  private constructor(
    private readonly opts: FilePageStoreOptions,
    private readonly confinement: WriteConfinement,
  ) {}

  static async create(opts: FilePageStoreOptions): Promise<FilePageStore> {
    const confinement = await WriteConfinement.create({
      workspaceRoot: opts.workspaceRoot,
      stateDir: opts.stateDir,
      ...(opts.wikiDir === undefined ? {} : { wikiDir: opts.wikiDir }),
    });
    return new FilePageStore(opts, confinement);
  }

  /** Absolute path of a target, confined to its area; the area root is never escaped. */
  private async resolve(target: PageTarget): Promise<Result<string, DomainError>> {
    const rel = checkedRelative(target.path);
    if (!rel.ok) return rel;
    if (target.area === 'wiki' && this.opts.wikiDir === undefined) return fail('WRITE_NOT_PERMITTED', 'no wiki directory is configured, so wiki pages cannot be written');
    const root = target.area === 'wiki' ? path.join(this.opts.workspaceRoot, this.opts.wikiDir ?? '') : path.join(this.opts.stateDir, 'wiki');
    return this.confinement.check(path.join(root, ...rel.value.split('/')), target.area === 'wiki' ? 'wiki' : 'state');
  }

  async read(target: PageTarget): Promise<Result<Uint8Array | null, DomainError>> {
    const abs = await this.resolve(target);
    if (!abs.ok) return abs;
    try {
      return ok(new Uint8Array(await readFile(abs.value)));
    } catch (e) {
      if (code(e) === 'ENOENT') return ok(null);
      return fail('DOC_IO_ERROR', `cannot read ${target.path}: ${code(e) ?? 'unknown error'}`, { path: target.path });
    }
  }

  async replace(target: PageTarget, expected: ContentHash | null, bytes: Uint8Array): Promise<Result<void, DomainError>> {
    const abs = await this.resolve(target);
    if (!abs.ok) return abs;
    const current = await this.read(target);
    if (!current.ok) return current;
    const now = current.value === null ? null : this.opts.hasher.sha256(current.value);
    if (now !== expected) return fail('DOC_WRITE_RACE', `${target.path} changed since it was read; nothing was written`, { path: target.path });
    await mkdir(path.dirname(abs.value), { recursive: true });
    const tmp = path.join(path.dirname(abs.value), `.${path.basename(abs.value)}.cie-tmp-${randomBytes(6).toString('hex')}`);
    try {
      const handle = await open(tmp, 'wx');
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameOver(tmp, abs.value);
      return ok(undefined);
    } catch (e) {
      await rm(tmp, { force: true });
      return fail('DOC_IO_ERROR', `cannot write ${target.path}: ${code(e) ?? 'unknown error'}`, { path: target.path });
    }
  }

  async writeConflict(pageId: string, sectionId: string, text: string): Promise<Result<string, DomainError>> {
    const rel = checkedRelative(`${pageId}/${sectionId}.md`);
    if (!rel.ok) return rel;
    const abs = await this.confinement.check(path.join(this.opts.stateDir, 'conflicts', ...rel.value.split('/')), 'state');
    if (!abs.ok) return abs;
    try {
      await mkdir(path.dirname(abs.value), { recursive: true });
      await writeFile(abs.value, text, 'utf8');
      return ok(`conflicts/${rel.value}`);
    } catch (e) {
      return fail('DOC_IO_ERROR', `cannot write the conflict file: ${code(e) ?? 'unknown error'}`, { page: pageId, section: sectionId });
    }
  }

  async list(area: PageTarget['area']): Promise<Result<readonly string[], DomainError>> {
    if (area === 'wiki' && this.opts.wikiDir === undefined) return ok([]);
    const root = area === 'wiki' ? path.join(this.opts.workspaceRoot, this.opts.wikiDir ?? '') : path.join(this.opts.stateDir, 'wiki');
    return ok(await markdownFiles(root, ''));
  }

  private async conflictFile(pageId: string, sectionId: string): Promise<Result<string, DomainError>> {
    const rel = checkedRelative(`${pageId}/${sectionId}.md`);
    if (!rel.ok) return rel;
    return this.confinement.check(path.join(this.opts.stateDir, 'conflicts', ...rel.value.split('/')), 'state');
  }

  async readConflict(pageId: string, sectionId: string): Promise<Result<string | null, DomainError>> {
    const abs = await this.conflictFile(pageId, sectionId);
    if (!abs.ok) return abs;
    try {
      return ok(await readFile(abs.value, 'utf8'));
    } catch (e) {
      return code(e) === 'ENOENT' ? ok(null) : fail('DOC_IO_ERROR', `cannot read the conflict file: ${code(e) ?? 'unknown error'}`);
    }
  }

  async clearConflict(pageId: string, sectionId: string): Promise<Result<void, DomainError>> {
    const abs = await this.conflictFile(pageId, sectionId);
    if (!abs.ok) return abs;
    await rm(abs.value, { force: true });
    return ok(undefined);
  }

  async listConflicts(): Promise<Result<readonly { readonly pageId: string; readonly sectionId: string }[], DomainError>> {
    const files = await markdownFiles(path.join(this.opts.stateDir, 'conflicts'), '');
    return ok(files.map((f) => ({ pageId: f.slice(0, f.lastIndexOf('/')), sectionId: f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '') })));
  }

  async withLock<T>(target: PageTarget, fn: () => Promise<Result<T, DomainError>>): Promise<Result<T, DomainError>> {
    const lockPath = await this.lockPath(target);
    if (!lockPath.ok) return lockPath;
    const taken = await this.acquire(lockPath.value, target.path);
    if (!taken.ok) return taken;
    try {
      return await fn();
    } finally {
      await rm(lockPath.value, { recursive: true, force: true });
    }
  }

  private async lockPath(target: PageTarget): Promise<Result<string, DomainError>> {
    const abs = await this.resolve(target);
    if (!abs.ok) return abs;
    const name = createHash('sha256').update(`${target.area}\u0000${target.path}`).digest('hex').slice(0, 32);
    return this.confinement.check(path.join(this.opts.stateDir, 'locks', `${name}.lock`), 'state');
  }

  private async acquire(lock: string, label: string): Promise<Result<void, DomainError>> {
    const timeout = this.opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const stale = this.opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    const deadline = Date.now() + timeout;
    await mkdir(path.dirname(lock), { recursive: true });
    for (;;) {
      try {
        await mkdir(lock);
        await writeFile(path.join(lock, 'holder.json'), JSON.stringify({ pid: process.pid, at: Date.now() }));
        return ok(undefined);
      } catch (e) {
        if (code(e) !== 'EEXIST') return fail('DOC_IO_ERROR', `cannot take the lock for ${label}: ${code(e) ?? 'unknown error'}`, { path: label });
      }
      if (await isStale(lock, stale)) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) return fail('DOC_LOCK_TIMEOUT', `${label} is locked by another writer`, { path: label, waitedMs: timeout });
      await sleep(LOCK_POLL_MS);
    }
  }
}

/** The `.md` files under `dir`, as `/`-separated paths relative to `root`, in code-unit order. Links are not followed. */
async function markdownFiles(dir: string, prefix: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
    if (e.isDirectory()) out.push(...(await markdownFiles(path.join(dir, e.name), rel)));
    else if (e.isFile() && /\.md$/i.test(e.name)) out.push(rel);
  }
  return out.sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
}

/** A lock is stale when its directory has not been touched for `staleMs` (its holder died without releasing it). */
async function isStale(lock: string, staleMs: number): Promise<boolean> {
  try {
    return Date.now() - (await stat(lock)).mtimeMs > staleMs;
  } catch {
    return false; // released while we looked: try to take it
  }
}

/** rename(2) over an existing file; on Windows it can fail briefly while a scanner or editor holds the target. */
async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const transient = code(e) === 'EPERM' || code(e) === 'EBUSY' || code(e) === 'EACCES';
      if (!transient || attempt >= RENAME_RETRIES) throw e;
      await sleep(15 * (attempt + 1));
    }
  }
}
