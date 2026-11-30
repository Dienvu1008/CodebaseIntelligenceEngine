/**
 * Reader for the path list of a git index file (`.git/index`), pure and defensive: the bytes come from the
 * workspace, which is untrusted (T4), so every offset is bounds-checked and a malformed file is reported
 * instead of thrown.
 *
 * Why: git never ignores a tracked file, whatever .gitignore says. The enumerator uses the tracked set to
 * follow that rule (P04-01). Only paths are read; hashes, times and modes are skipped (except the mode, to leave
 * out submodule and sparse-directory entries).
 *
 * Supported: index versions 2, 3 and 4 with SHA-1 object names. Anything else (SHA-256 repositories, unknown
 * versions, inconsistent offsets) yields `unsupported`, and the caller falls back to plain ignore rules. Not
 * supported, and therefore under-reporting rather than wrong: split-index (`link` extension) and sparse
 * directory entries, which are skipped.
 */
import type { CanonicalPath } from '../../shared-kernel/index.js';
import { decodeUtf8 } from './file-classification.js';
import { canonicalizePath } from './path-canonicalizer.js';

export type GitIndexResult =
  | { readonly ok: true; readonly files: readonly CanonicalPath[] }
  | { readonly ok: false; readonly reason: string };

const SHA1_BYTES = 20;
/** ctime, mtime, dev, ino, mode, uid, gid, size (10 u32) plus the object name. */
const FIXED_BYTES = 40 + SHA1_BYTES;
const MODE_OFFSET = 24;
const FLAGS_OFFSET = FIXED_BYTES;
const FLAG_EXTENDED = 0x4000;
const NAME_LENGTH_MASK = 0xfff;
const MODE_TYPE_MASK = 0xf000;
const MODE_GITLINK = 0xe000;
const MODE_TREE = 0x4000;
const MIN_ENTRY_BYTES = FIXED_BYTES + 2 + 2; // flags, a one-byte name and its NUL

const u32 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) * 0x1000000 + ((b[at + 1] ?? 0) << 16) + ((b[at + 2] ?? 0) << 8) + (b[at + 3] ?? 0)) >>> 0;
const u16 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);

const fail = (reason: string): GitIndexResult => ({ ok: false, reason });

/** v4 prefix-compression varint (git's "offset encoding"): the number of bytes to strip from the previous path. */
function readVarint(b: Uint8Array, from: number): { value: number; next: number } | null {
  let at = from;
  let byte = b[at++];
  if (byte === undefined) return null;
  let value = byte & 0x7f;
  while ((byte & 0x80) !== 0) {
    byte = b[at++];
    if (byte === undefined) return null;
    value = ((value + 1) << 7) | (byte & 0x7f);
    if (value > 0x3fffffff) return null;
  }
  return { value, next: at };
}

function nulAt(b: Uint8Array, from: number): number {
  for (let i = from; i < b.length; i++) if (b[i] === 0) return i;
  return -1;
}

interface ParsedEntry {
  readonly path: Uint8Array;
  readonly mode: number;
  readonly end: number;
}

function readEntry(b: Uint8Array, at: number, version: number, previous: Uint8Array): ParsedEntry | null {
  if (at + MIN_ENTRY_BYTES > b.length) return null;
  const flags = u16(b, at + FLAGS_OFFSET);
  const extended = (flags & FLAG_EXTENDED) !== 0;
  if (extended && version < 3) return null;
  const nameAt = at + FIXED_BYTES + 2 + (extended ? 2 : 0);
  const mode = u32(b, at + MODE_OFFSET);
  if (version === 4) {
    const strip = readVarint(b, nameAt);
    if (strip === null || strip.value > previous.length) return null;
    const nul = nulAt(b, strip.next);
    if (nul < 0) return null;
    const path = new Uint8Array(previous.length - strip.value + (nul - strip.next));
    path.set(previous.subarray(0, previous.length - strip.value));
    path.set(b.subarray(strip.next, nul), previous.length - strip.value);
    return { path, mode, end: nul + 1 };
  }
  const declared = flags & NAME_LENGTH_MASK;
  const nul = declared === NAME_LENGTH_MASK ? nulAt(b, nameAt) : nameAt + declared;
  if (nul < 0 || nul >= b.length || b[nul] !== 0) return null;
  const end = at + ((nameAt - at + (nul - nameAt) + 8) & ~7);
  return end > b.length ? null : { path: b.subarray(nameAt, nul), mode, end };
}

/** The files a git index tracks (any merge stage), as canonical paths, sorted and without duplicates. */
export function readGitIndexFiles(bytes: Uint8Array): GitIndexResult {
  if (bytes.length < 12 || bytes[0] !== 0x44 || bytes[1] !== 0x49 || bytes[2] !== 0x52 || bytes[3] !== 0x43) return fail('not a git index (no DIRC signature)');
  const version = u32(bytes, 4);
  if (version < 2 || version > 4) return fail(`unsupported git index version ${version}`);
  const count = u32(bytes, 8);
  if (count > bytes.length / MIN_ENTRY_BYTES) return fail('entry count exceeds the file size');
  const found = new Set<CanonicalPath>();
  let previous: Uint8Array = new Uint8Array(0);
  let at = 12;
  for (let i = 0; i < count; i++) {
    const entry = readEntry(bytes, at, version, previous);
    if (entry === null) return fail(`entry ${i} is malformed or the object format is not SHA-1`);
    previous = entry.path;
    at = entry.end;
    const type = entry.mode & MODE_TYPE_MASK;
    if (type === MODE_GITLINK || type === MODE_TREE) continue; // submodule, sparse directory: not files of this tree
    const path = canonicalizePath(decodeUtf8(entry.path));
    if (path.ok) found.add(path.value);
  }
  if (at > bytes.length) return fail('entries run past the end of the file');
  return { ok: true, files: [...found].sort() };
}
