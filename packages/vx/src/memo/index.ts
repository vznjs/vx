// Module contract. What a run remembers so a warm run repeats no work: file
// hashes, each task's last fold, lockfile parses, output stamps and what the
// remotes said they hold. Each memo owns its statements over the index the
// store opens; a memo is a speed-up, never the source of a cache answer.
export { FileHashStore, fileIdentity } from './file-hashes.js'
export { type FoldMemo, IndexFoldMemo } from './fold-memo.js'
export {
  FILE_HASH_RACY_MS,
  bothClocksNow,
  FS_CLOCK_TICK_MS,
  clockDir,
  clockOffset,
  onClockNow,
  runClockDir,
  momentNow,
  sourceClockDir,
  fsClockNow,
  measureFsClockLag,
  noticeClockStep,
  offSourceDisk,
  ownWriteWindowMs,
  onSourceDisk,
  writtenSince,
  racyWindowMs,
  stampGrainMs,
} from './fs-clock.js'
export { LocalMemo, type StoreMemo } from './local-memo.js'
export { type LockfileMemo, readLockfileMemo, writeLockfileMemo } from './lockfile-memo.js'
export {
  DIR_MODE,
  LINK_MODE,
  linkTargetBytes,
  type TakenStats,
  digestOrAbsent,
  OUTPUT_DIRS_OVER_CAP,
  type OutputDirRow,
  type OutputFileRow,
  type FoldedStamps,
  type StampProbe,
  OutputIndex,
  rowAncestors,
  wideDirMode,
  WORKSPACE_OUTPUT_PREFIX,
} from './output-index.js'
export { IndexRemoteHits, type RemoteHits } from './remote-hits.js'
export {
  bytesDigest,
  fileDigest,
  maySettle,
  notePacked,
  readDigest,
  timesMayMove,
} from './share-bytes.js'
export {
  FileLooks,
  folderMovedMs,
  linkRelaid,
  linkRelaidMs,
  nameMoved,
  removalStarted,
  writtenMs,
} from './written.js'
