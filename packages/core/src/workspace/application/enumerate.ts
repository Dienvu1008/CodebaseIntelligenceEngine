/**
 * Workspace enumeration (FR-002..FR-007, WS-002, WS-004): walks the tree through the FileSystem port and
 * produces manifest entries.
 *
 * Determinism: directories are listed in code-unit order and entries are emitted in walk order. The manifest
 * builder sorts again anyway. Policies:
 *  - ignore rules follow IgnoreEvaluator (git-compatible), with CIE defaults and cie.config.json layers;
 *  - a file that git tracks (listed in the workspace's own .git/index) is never dropped by a .gitignore rule, as in git.
 *    CIE defaults and cie.config.json ignores still apply to it. The index is data, read through the FileSystem port;
 *    when it is absent, unreadable or unsupported, enumeration behaves as before and says so in 	rackedIndex;
 *  - symlinks are never followed: inside the root they become 'symlink', outside 'symlink_escape'; size 0;
 *  - files above maxFileBytes become 'too_large' without being read; NUL bytes mean 'binary';
 *  - names that cannot be canonical paths are reported in `unrepresentable` and never enter the manifest;
 *  - .gitignore files themselves are regular files and are indexed like any other.
 */
import type { CancellationSignal, CanonicalPath, DomainError, Hasher, Result } from '../../shared-kernel/index.js';
import { domainError, err, ok } from '../../shared-kernel/index.js';
import { decodeUtf8, languageForPath, looksBinary } from '../domain/file-classification.js';
import { readGitIndexFiles } from '../domain/git-index.js';
import { CIE_DEFAULT_IGNORES, IgnoreEvaluator } from '../domain/ignore-evaluator.js';
import type { ManifestEntry } from '../domain/manifest.js';
import { canonicalizePath } from '../domain/path-canonicalizer.js';
import type { WorkspaceSettings } from '../domain/settings.js';
import type { DirEntry, FileSystem } from './ports.js';

export interface Unrepresentable {
  readonly parent: CanonicalPath | null;
  readonly name: string;
  readonly code: string;
}

export interface EnumerationResult {
  readonly entries: readonly ManifestEntry[];
  readonly unrepresentable: readonly Unrepresentable[];
  /** Directories that exist but could not be listed (permissions, races). Reported, never fatal. */
  readonly unlistable: readonly CanonicalPath[];
  readonly ignored: number;
  /** Files kept only because git tracks them although a .gitignore rule matches. */
  readonly trackedOverrides: number;
  /** 
ead: the index was used; bsent: no readable .git/index at the root; unsupported: present but not parseable. */
  readonly trackedIndex: 'read' | 'absent' | 'unsupported';
}

export interface EnumerationDeps {
  readonly fs: FileSystem;
  readonly hasher: Hasher;
  readonly settings: WorkspaceSettings;
  readonly signal: CancellationSignal;
}

interface WalkState {
  readonly entries: ManifestEntry[];
  readonly unrepresentable: Unrepresentable[];
  readonly unlistable: CanonicalPath[];
  ignored: number;
  trackedOverrides: number;
  /** Rules from CIE defaults and cie.config.json only: what a tracked file can never escape. */
  readonly baseline: IgnoreEvaluator;
  readonly trackedFiles: ReadonlySet<string>;
  readonly trackedDirs: ReadonlySet<string>;
}

const cancelled = (): Result<never, DomainError> => err(domainError('CANCELLED', 'enumeration was cancelled'));

async function withGitignore(
  deps: EnumerationDeps,
  dir: CanonicalPath | null,
  listing: readonly DirEntry[],
  ev: IgnoreEvaluator,
): Promise<IgnoreEvaluator> {
  if (!listing.some((e) => e.name === '.gitignore' && e.kind === 'file')) return ev;
  const path = canonicalizePath(dir === null ? '.gitignore' : `${dir}/.gitignore`);
  if (!path.ok) return ev;
  const bytes = await deps.fs.readFile(path.value, deps.signal);
  if (!bytes.ok) return ev;
  return ev.with({ layer: 'gitignore', base: dir, text: decodeUtf8(bytes.value), origin: path.value });
}

async function fileEntry(deps: EnumerationDeps, path: CanonicalPath): Promise<ManifestEntry> {
  const stat = await deps.fs.stat(path);
  if (stat === null) return { path, status: 'skipped', reason: 'unreadable', size: 0 };
  if (stat.size > deps.settings.maxFileBytes) return { path, status: 'skipped', reason: 'too_large', size: stat.size };
  const content = await deps.fs.readFile(path, deps.signal);
  if (!content.ok) return { path, status: 'skipped', reason: 'unreadable', size: stat.size };
  if (looksBinary(content.value)) return { path, status: 'skipped', reason: 'binary', size: content.value.length };
  return { path, status: 'indexed', hash: deps.hasher.sha256(content.value), size: content.value.length, language: languageForPath(path) };
}

async function symlinkEntry(deps: EnumerationDeps, path: CanonicalPath): Promise<ManifestEntry> {
  const real = await deps.fs.realpath(path);
  return { path, status: 'skipped', reason: real.kind === 'outside' ? 'symlink_escape' : 'symlink', size: 0 };
}

/**
 * Whether a path that the full rule set ignores must still be walked or listed because git tracks it: a tracked
 * file, or a directory that contains one. Only .gitignore rules are overridden: a path that CIE defaults or
 * cie.config.json ignore stays ignored. Inside a directory kept this way, untracked entries are ignored by the
 * caller's own `isIgnored` (the ignoring directory's rule still matches them).
 */
function keptByGit(state: WalkState, path: CanonicalPath, kind: 'file' | 'directory'): boolean {
  if (state.baseline.isIgnored(path, kind)) return false;
  return kind === 'file' ? state.trackedFiles.has(path) : state.trackedDirs.has(path);
}

/** Applies the ignore rules and the tracked-file rule to one entry; counts what is dropped or kept by git. */
function admit(state: WalkState, ev: IgnoreEvaluator, path: CanonicalPath, kind: 'file' | 'directory'): boolean {
  if (!ev.isIgnored(path, kind)) return true;
  if (!keptByGit(state, path, kind)) {
    state.ignored++;
    return false;
  }
  if (kind === 'file') state.trackedOverrides++;
  return true;
}

/** The tracked files of the workspace's own git index, or why there are none. */
async function readTracked(deps: EnumerationDeps): Promise<{ files: ReadonlySet<string>; dirs: ReadonlySet<string>; status: 'read' | 'absent' | 'unsupported' }> {
  const none = { files: new Set<string>(), dirs: new Set<string>() };
  const index = canonicalizePath('.git/index');
  if (!index.ok) return { ...none, status: 'absent' };
  const bytes = await deps.fs.readFile(index.value, deps.signal);
  if (!bytes.ok) return { ...none, status: 'absent' };
  const parsed = readGitIndexFiles(bytes.value);
  if (!parsed.ok) return { ...none, status: 'unsupported' };
  const dirs = new Set<string>();
  for (const file of parsed.files) {
    for (let cut = file.lastIndexOf('/'); cut > 0; cut = file.lastIndexOf('/', cut - 1)) dirs.add(file.slice(0, cut));
  }
  return { files: new Set<string>(parsed.files), dirs, status: 'read' };
}

async function walk(deps: EnumerationDeps, dir: CanonicalPath | null, inherited: IgnoreEvaluator, state: WalkState): Promise<Result<void, DomainError>> {
  if (deps.signal.aborted) return cancelled();
  const listing = await deps.fs.list(dir, deps.signal);
  if (!listing.ok) {
    if (listing.error.code === 'FS_CANCELLED') return cancelled();
    if (dir === null) return listing;
    state.unlistable.push(dir);
    return ok(undefined);
  }
  const ev = await withGitignore(deps, dir, listing.value, inherited);
  for (const entry of listing.value) {
    if (deps.signal.aborted) return cancelled();
    const path = canonicalizePath(dir === null ? entry.name : `${dir}/${entry.name}`);
    if (!path.ok) {
      state.unrepresentable.push({ parent: dir, name: entry.name, code: path.error.code });
      continue;
    }
    const kind = entry.kind === 'directory' ? 'directory' : 'file'; // git treats symlinks like files for ignore rules
    if (!admit(state, ev, path.value, kind)) continue;
    if (entry.kind === 'directory') {
      const sub = await walk(deps, path.value, ev, state);
      if (!sub.ok) return sub;
    } else if (entry.kind === 'file') {
      state.entries.push(await fileEntry(deps, path.value));
    } else if (entry.kind === 'symlink') {
      state.entries.push(await symlinkEntry(deps, path.value));
    }
    // 'other' (sockets, FIFOs, devices) is skipped silently: such entries are not content.
  }
  return ok(undefined);
}

export async function enumerateWorkspace(deps: EnumerationDeps): Promise<Result<EnumerationResult, DomainError>> {
  const base = IgnoreEvaluator.from([
    { layer: 'default', base: null, text: CIE_DEFAULT_IGNORES, origin: 'cie-defaults' },
    { layer: 'config', base: null, text: deps.settings.ignore.join('\n'), origin: 'cie.config.json' },
  ]);
  const tracked = await readTracked(deps);
  const state: WalkState = {
    entries: [],
    unrepresentable: [],
    unlistable: [],
    ignored: 0,
    trackedOverrides: 0,
    baseline: base,
    trackedFiles: tracked.files,
    trackedDirs: tracked.dirs,
  };
  const r = await walk(deps, null, base, state);
  if (!r.ok) return r;
  return ok({
    entries: state.entries,
    unrepresentable: state.unrepresentable,
    unlistable: state.unlistable,
    ignored: state.ignored,
    trackedOverrides: state.trackedOverrides,
    trackedIndex: tracked.status,
  });
}
