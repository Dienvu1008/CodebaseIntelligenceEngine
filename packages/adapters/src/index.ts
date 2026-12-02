/**
 * @cie/adapters: implementations of @cie/core ports.
 *
 * Each adapter lives in its own subfolder (sqlite, fs, config, ...) with a third-party allow-list per
 * subfolder (DEPENDENCY_RULES §4). Only this entry point is exported.
 */
export { defaultUserConfigDir, FileConfigSource, USER_CONFIG_FILE, WORKSPACE_CONFIG_FILE } from './config/file-config-source.js';
export { FilePageStore, type FilePageStoreOptions } from './documentation/file-page-store.js';
export { GuardedFileSystem } from './fs/guarded-file-system.js';
export { NodeHasher, SystemClock } from './fs/system.js';
export { JsonWorkspaceRepository, newWorkspaceId } from './fs/workspace-identity.js';
export { WriteConfinement, type WriteConfinementOptions, type WritePurpose } from './fs/write-confinement.js';
export { SqliteIndexStore, visibleAt } from './sqlite/index-store.js';
// The read-side statements, exported for the FF-PRF-004 query-plan test (tests/fitness/query-plans.spec.ts).
export { GRAPH_STATEMENTS } from './sqlite/graph-read.js';
export { SEARCH_STATEMENTS } from './sqlite/search-store.js';
export { SqliteLeaseManager } from './sqlite/lease.js';
export { openIndexStore, type OpenedIndexStore, type OpenIndexStoreOptions, type StateWriteGate } from './sqlite/open.js';
export { INDEX_SCHEMA_VERSION, type OpenOutcome } from './sqlite/schema.js';
export { migrate, STATE_MIGRATIONS, STATE_SCHEMA_VERSION, validateChain, type Migration, type MigrationOutcome } from './sqlite/state-migrations.js';
export { openStateStore, SqliteJobRepository, type OpenedStateStore, type OpenStateStoreOptions } from './sqlite/state-store.js';
export { LANG_PYTHON_ADAPTER_VERSION, PythonImportResolver } from './lang-python/resolver.js';
export { PYTHON_STDLIB } from './lang-python/stdlib.js';
export { NODE_BUILTINS } from './lang-ts/builtins.js';
export { LANG_TS_ADAPTER_VERSION, LangTsResolver } from './lang-ts/resolver.js';
export { decodeSource, type SourceEncoding } from './treesitter/decode.js';
export { TREESITTER_ADAPTER_VERSION, TreeSitterExtractor } from './treesitter/extractor.js';
export {
  defaultGrammarLoader,
  GRAMMAR_LOCK_FILE,
  GRAMMAR_LOCK_FORMAT,
  GrammarLoader,
  parseGrammarLock,
  VENDORED_GRAMMARS_DIR,
  type GrammarLoaderOptions,
  type GrammarLock,
  type GrammarLockEntry,
} from './treesitter/grammar-loader.js';
