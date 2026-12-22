// Module contract. cache.db: one schema, shared by the store (cache), the
// memos (memo) and the run history (history). Below all three, so none of
// them reaches another for the tables they share.
export {
  hasMoved,
  INDEX_SIDES,
  indexFileIn,
  type IndexKind,
  indexNames,
  isSharedIndex,
  openNamed,
  soleName,
  sqliteName,
} from './index-file.js'
export { joinKeyRows, KeyRowWriter } from './key-rows.js'
export {
  closeDb,
  createArtifactTables,
  createTables,
  EXECUTED_RUNS_SQL,
  inHashes,
  isIndexFull,
  isIndexLocked,
  KEYED_RUNS_SQL,
  lazyStatement,
  pruneHistoryRows,
  recordEntryPasses,
  RUNS_VIEW,
  SCHEMA_VERSION,
  SQLITE_FCNTL_PERSIST_WAL,
  unreadableIndex,
} from './schema.js'
