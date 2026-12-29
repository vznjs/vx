// The cache layer contract and the records that cross it: every cache
// implementation (`Cache`, `LayeredCache`, a plugin's remote layer) honours it.
// No implementation lives here.

import type { Stats } from 'node:fs'
import type { Cache } from './cache.js'
import type { ArtifactInfo } from './layered-cache.js'
import type { OutputDirRow, OutputFileRow, StampProbe } from '../memo/index.js'

export interface CacheKeyInput {
  taskId: string
  /** The version of the vx that keys the task. */
  vxVersion: string
  /**
   * Hash of the resolved task config: everything the user wrote, including
   * values a config imported.
   */
  taskConfigHash: string
  /** Runtime values of the declared env inputs, `undefined` for an unset name. */
  envValues: Array<[name: string, value: string | undefined]>
  /**
   * Resolved `inputs.runtime` commands as [command, trimmed output] pairs,
   * folded apart from workspaceRuntimeValues.
   */
  runtimeValues?: Array<[command: string, output: string]>
  /** Resolved `inputs.workspaceRuntime` pairs (root-cwd commands). */
  workspaceRuntimeValues?: Array<[command: string, output: string]>
  /** Absolute paths to input files. */
  inputFiles: string[]
  workspaceRoot: string
  /** Cache keys of upstream tasks this one depends on, sorted. */
  upstreamHashes: string[]
  /**
   * Upstream hash → task id, only to name `captureInto` rows; never folded (the
   * key folds the sorted hashes).
   */
  upstreamIds?: ReadonlyMap<string, string>
  /** CLI args forwarded after `--`. Folded, so different args never share a hit. */
  forwardArgs?: readonly string[]
  /**
   * Precomputed git blob OIDs by absolute path (the run's `git ls-files -s`). A
   * listed path skips `hashFile`; the key is the same either way.
   */
  fileHashes?: ReadonlyMap<string, string>
  /** What lies behind each linked input (`behindLink`), when the caller has read it. */
  linked?: ReadonlyMap<string, string>
  /**
   * A plugin's `key` stage material as sorted `[name, value]` pairs. Folded
   * only when non-empty, so a workspace without one keeps its keys.
   */
  pluginParts?: ReadonlyArray<readonly [name: string, value: string]>
  /**
   * The platform a task declaring `exec.platforms` runs on. Folded only when
   * set.
   */
  platform?: string
  /**
   * When set, `key()` pushes each component it folds, at the fold sites,
   * without changing the digest. A miss persists them to `entry_inputs` so a
   * later run can say why it re-ran; capturing at the fold sites keeps the
   * record in step with the key.
   */
  captureInto?: Array<{ kind: string; name: string; hash: string }>
}

export interface CacheEntry {
  hash: string
  taskId: string
  command: string
  exitCode: number
  durationMs: number
  /**
   * CPU time and peak RSS of the producing execution, carried in the artifact
   * so a remote entry knows them too. A hit reports them as what it skipped.
   */
  cpuMs?: number
  peakRssBytes?: number
  outputFiles: string[]
  /**
   * The `output_files` rows behind `outputFiles`, when the layer had them:
   * `restoreHit` reads them instead of querying again.
   */
  outputRows?: OutputFileRow[]
  /**
   * The `output_dirs` rows behind the directory short-circuit, when the batched
   * `getMany` loaded them: one query per run, not per hit.
   */
  outputDirRows?: OutputDirRow[]
  /**
   * The task's output log, both streams in print order. A local entry's is a
   * getter that reads on each access: read it once.
   */
  stdout: string
  storedAt: string
  /**
   * Where the hit came from: `'remote'` when LayeredCache pulled it this
   * lookup, so the run can report `cache-hit-remote`.
   */
  source?: 'local' | 'remote'
  /** The artifact's compressed size, when the index knows it. */
  sizeBytes?: number
  /** On a remote hit this run pulled: how long the download and its ingest took. */
  fetchMs?: number
}

/**
 * One key component as `key()` folded it. Persisted on a miss so a later run
 * can diff its inputs; a hit saves nothing.
 */
export interface TaskInputComponent {
  kind: string
  name: string
  hash: string
}

/**
 * One `entry_inputs` row, keyed by the entry hash, written in the entry-save
 * transaction on a miss. The diff reads them through `runs.hash`.
 */
export interface TaskInputRow {
  entryHash: string
  kind: string
  name: string
  hash: string
}

export interface CacheStats {
  entryCount: number
  totalBytes: number
  runCountLast24h: number
  hitCountLast24h: number
  /** Of those hits, the ones that restored outputs; the rest found the disk up to date. */
  restoredCountLast24h: number
}

export interface CacheStatsOptions {
  /** Narrow every aggregate to one project. Absent = the whole workspace. */
  project?: string
}

export interface PruneOptions {
  /** Drop entries last accessed before this ms-epoch threshold. */
  olderThanMs?: number
  /**
   * After `olderThanMs`, evict least recently used (a row-less artifact by its
   * file time) until the cache is under this many bytes.
   */
  maxBytes?: number
  /**
   * Pick the victims and count the orphans, delete nothing: the result
   * says what a real prune with the same policy would reap right now.
   */
  dry?: boolean
}

export interface PruneResult {
  /** Index entries evicted by the age / size policy (each with its artifact). */
  evicted: number
  /** Bytes the evicted entries occupied, per the index. */
  bytesFreed: number
  /**
   * Artifacts and temp files with no index row (a dropped row, a deleted
   * `cache.db`, a crashed save), unlinked by the same policy. Files younger
   * than an hour are never counted.
   */
  orphans: number
  /** Bytes the reaped orphans occupied on disk. */
  orphanBytes: number
  /**
   * Run history and hash-memo rows older than 30 days, dropped. Absent
   * when none went, and on a dry run.
   */
  historyRows?: number
  /** Bytes the index files shrank by once those rows' pages were given back. */
  historyBytes?: number
  /**
   * Artifacts the policy took that this user could not remove (another
   * user's files): their entries stay. Absent when there were none.
   */
  unremovable?: string[]
}

/**
 * Context for `get()`. Needed when the lookup may resolve remotely: the local
 * row a remote hit inserts needs `taskId` and `command`, which the artifact
 * does not carry.
 */
export interface CacheGetContext {
  taskId: string
  command: string
  /**
   * The task's declared `outputs`. A remote artifact is ingested only when
   * every file it carries is one of them, so network bytes cannot write an
   * input or a git hook. Absent, names are not checked.
   */
  outputs?: DeclaredOutputs
  /** `getSaved` alone: the one copy asked for (`CacheLayer.copyOf`), read off a remote where the local store holds another. */
  copy?: string
  /** Asked for a server held for the task, not by the task: its slot stays its own. */
  ahead?: true
}

/** A task's declared outputs, as its config spells them. */
export interface DeclaredOutputs {
  files: readonly string[]
  workspaceFiles: readonly string[]
  /**
   * Output paths, absolute, the caller's walk just found absent: the
   * copy-out builds such a directory without asking again (one made since is
   * met by the rename, which refuses to replace it). A file is still asked:
   * it is written in place, and a link made there since must not be written
   * through.
   */
  absent?: ReadonlySet<string>
  /**
   * The mtime (ms) of each file the restore writes; absent, now. One moment
   * for every hit of a run: restored side by side, a dependency's files came
   * out newer than its dependant's, and `tsc -b` or make rebuilt it.
   */
  datedAt?: number
  /**
   * Asked right before a file (absolute path) is replaced: true where a user
   * saved it since the caller looked, and it stays as it is.
   */
  savedOver?: (abs: string) => boolean
  /** Told of each file as it is replaced: a restore tried again finds it so. */
  laid?: (abs: string) => void
  /** Whether the task's own inputs can match below a real directory: never written through a link. */
  readsBelow?: (real: string) => boolean
}

/** Metadata supplied at ingest time — values the artifact does not carry. */
export interface IngestMeta {
  taskId: string
  command: string
  /** Wall-clock time of the original task execution. */
  durationMs: number
  /**
   * Key components to persist into `entry_inputs` with the entry row. Omitted
   * on a remote ingest: the artifact does not carry them.
   */
  inputComponents?: readonly TaskInputRow[]
  /** See `CacheGetContext.outputs`: the names the artifact may carry. */
  outputs?: DeclaredOutputs
}

/** An entry no remote can take, whatever is tried: its reason is the entry's own. */
export class NeverSent extends Error {}

/**
 * Bytes that are not the artifact their key names: they do not decompress or
 * parse, or a remote's digest or signature check failed. The hit becomes a
 * miss, and the re-run's save replaces that remote's copy.
 */
export class CorruptArtifactError extends Error {
  constructor(
    public readonly hash: string,
    reason: string,
    public override readonly cause?: unknown,
  ) {
    super(`cache: corrupt artifact for ${hash}: ${reason}`)
    this.name = 'CorruptArtifactError'
  }
}

/** A `CorruptArtifactError` by name: a plugin may load its own copy of core. */
export function isCorruptArtifact(err: unknown): boolean {
  return err instanceof Error && err.name === 'CorruptArtifactError'
}

/**
 * `restoreOutputs` found no artifact where the probe found one: a prune, a
 * clean or a re-save removed it in between. The entry is a miss and the task
 * runs. Also thrown, with `reason`, for an artifact whose bytes are wrong: the
 * entry is dropped and saved again.
 */
export class ArtifactVanishedError extends Error {
  constructor(
    public readonly hash: string,
    /** Why the entry cannot be restored, when it is not gone but unreadable. */
    reason?: string,
    /** The `CorruptArtifactError` behind a `reason`. */
    cause?: unknown,
  ) {
    super(
      reason ??
        `its cache artifact ${hash} vanished before the restore (another process removed or replaced it)`,
      cause === undefined ? undefined : { cause },
    )
    this.name = 'ArtifactVanishedError'
  }
}

/**
 * The machine-local memos a key and a hit read: file hashes and the output rows
 * and stamps that prove a tree current.
 */
export interface TaskMemo {
  /**
   * Content-hash a file, reusing the stored digest (a git blob OID) while its
   * `(mtime_ms, size_bytes)` match. Same hash a fresh read gives.
   */
  hashFile(filePath: string): Promise<string>
  /**
   * Output-file fingerprints for many entries in one query, by entry hash.
   * Misses are absent.
   */
  loadOutputFilesBatch(hashes: readonly string[]): Map<string, OutputFileRow[]>
  /** The empty folders any of these entries holds, as its rows name them. */
  loadOutputFolders(hashes: readonly string[]): string[]
  /** Changes when the names `loadOutputNames` gives for these entries may have. */
  namesVersion(hashes: readonly string[]): string
  /** Each name these entries' rows give, once. */
  loadOutputNames(hashes: readonly string[]): { path: string; link: boolean }[]
  /** When this index took the place of one whose vx kept no notes on shared folders (ms), else 0. */
  noNotesTill?(): number
  /**
   * An entry's rows as this process last stamped them (optional): a check
   * after a save or restore here needs no query.
   */
  stampedRowsOf?(hash: string): readonly OutputFileRow[] | undefined
  /**
   * Each of `files` (`rel\0ino:ctime`, ctime floored) that an output stamp
   * holds under an entry whose key folded the file's OID (optional): a file
   * still at it holds bytes a save or restore here left under a key that
   * took git's version. One scan of the stamps.
   */
  foldedStamps?(files: readonly StampProbe[]): Set<string>
  /**
   * True iff every `expected` row's file under `projectDir` matches its size,
   * mode and mtime: the hit then skips clean and restore. Any mismatch or
   * missing file falls through to a real restore.
   */
  isOutputsCurrent(
    projectDir: string,
    expected: readonly OutputFileRow[],
    /** Where a row under `WORKSPACE_OUTPUT_PREFIX` anchors, here and below. */
    workspaceRoot?: string,
  ): boolean
  /**
   * The directory-mtime short-circuit behind a warm hit (optional).
   * `recordOutputDirs` snapshots every directory under `prefixes` after a save
   * or restore; `outputDirsCurrent` is true iff each still has its recorded
   * mtime, proving no file was added or removed. `holds`, when given, is asked
   * of each non-directory path; false records nothing, since a snapshot of a
   * tree the entry does not hold would vouch for it later.
   */
  recordOutputDirs?(
    hash: string,
    projectDir: string,
    prefixes: readonly string[],
    holds?: (files: readonly string[]) => boolean,
    workspaceRoot?: string,
  ): Promise<void>
  /**
   * Stamp `hash`'s output rows with each file's inode and ctime once the tree
   * equals the entry (optional: without it `isOutputsCurrent` trusts no row and
   * every hit restores). Skips a file that no longer matches. A promise where
   * it must read them (an SMB share, whose times move by themselves).
   */
  recordOutputStamps?(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
  ): Promise<void> | undefined
  /**
   * Before it: a user saved over `paths` (as the rows name them) since the
   * restore laid them. Of the same length and millisecond, one was stamped as
   * the entry's, and the next build laid git's version over it.
   */
  leaveUnstamped?(hash: string, paths: Iterable<string>, workspaceRoot: string): void
  /** After it, where another checkout re-saved `hash` since this one's save (optional: its files read as moved). */
  settleResaved?(hash: string, projectDir: string, workspaceRoot: string): Promise<void> | undefined
  /**
   * Before a dependant's save asks `hash`'s stamps (optional): files stamped in
   * their own second on a disk that keeps whole seconds hold once the entry
   * proves to have their bytes. Without it they read as moved.
   */
  settleYoung?(hash: string, projectDir: string, workspaceRoot: string): Promise<void> | undefined
  /** A save the local store did not take (writes off): stamp its files in memory only. */
  stampUnstored?(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
    taken: ReadonlyMap<string, Stats>,
    wsTaken: ReadonlyMap<string, Stats>,
    racyKept?: boolean,
  ): Promise<void> | undefined
  loadOutputDirsBatch?(hashes: readonly string[]): Map<string, OutputDirRow[]>
  outputDirsCurrent?(
    projectDir: string,
    rows: readonly OutputDirRow[],
    workspaceRoot?: string,
  ): boolean
  /**
   * Ends the use of what the store read and stat'ed ahead of the probe
   * (optional; `StoreMemo.warmOutputs`): a run calls it before anything may
   * write.
   */
  dropWarm?(): void
}

/** What an upload came to: taken, not taken, or `'held'`: the remote keeps the copy it had. */
export type Uploaded = boolean | 'held'

/**
 * The shape every cache implementation honours, so `executeTask` takes `Cache`
 * or `LayeredCache` alike.
 */
export interface CacheLayer {
  /** The local store's memos (`TaskMemo`). */
  readonly memo: TaskMemo
  /**
   * The local handle this layer wraps, if any: `resolveCache` drops a bare
   * local layer another layer already contains, so the local store is not
   * written twice.
   */
  readonly local?: Cache | undefined
  /**
   * Whether a remote sits behind this layer. With none, the run clamps the
   * remote policy axes off; with one, it skips the up-front local classify and
   * runs the prefetch pass. Answer truthfully: a pass-through decorator has no
   * remote. Absent reads as no remote.
   */
  readonly hasRemote?: boolean
  /**
   * Which `hashes` the remote holds and what the first holder knows of each, in
   * one round trip, or `null` to probe per hash.
   */
  remoteHasMany?(hashes: readonly string[]): Promise<Map<string, ArtifactInfo> | null>
  /**
   * `remoteHasMany`, asking a remote with no batch query key by key,
   * `concurrency` at a time: a complete answer or `null`. For a run that plans
   * on the answer.
   */
  remoteHasEach?(
    hashes: readonly string[],
    concurrency: number,
  ): Promise<Map<string, ArtifactInfo> | null>
  /**
   * The subset of `hashes` the local store holds; the prefetch pass probes the
   * remote only for the rest.
   */
  localHasMany?(hashes: readonly string[]): Promise<Set<string>>
  /**
   * The subset of `hashes` the local index remembers a remote holding: trusted
   * with no round trip, so a pull starts at once.
   */
  remoteKnown?(hashes: readonly string[]): Map<string, ArtifactInfo>
  /**
   * Record that the remote holds none of `hashes`, so a later `get` misses with
   * no round trip.
   */
  markRemoteAbsent?(hashes: Iterable<string>): void
  /**
   * The run's up-front keys for each remote it writes but does not read
   * (`--force`): one background probe, and an upload the remote already holds
   * is skipped.
   */
  probeBeforeUpload?(hashes: Promise<readonly string[]>): void
  /** Resolves once every background upload settles; awaited before `close()`. */
  drainUploads?(): Promise<void>
  /** The run was stopped: give up every remote read. */
  stopReads?(): void
  /** Start no more uploads, and let `drainUploads` resolve now. */
  stopUploads?(): void
  key(input: CacheKeyInput): Promise<string>
  get(hash: string, ctx?: CacheGetContext): Promise<CacheEntry | null>
  /**
   * `get` past the run's read policy: an entry this run's own machines saved is
   * its work, not a hit.
   */
  getSaved?(hash: string, ctx?: CacheGetContext): Promise<CacheEntry | null>
  /** The entry a remote holds whose download was given up for running the task; null for any other key. */
  getGivenUp?(hash: string, ctx?: CacheGetContext): Promise<CacheEntry | null>
  /** Another machine of the run saved `hash` and a remote took it, unread here: a save of it is not sent again. */
  savedElsewhere?(hash: string): void
  /**
   * True once a remote the run reads holds entry `hash`, uploading the local
   * entry where none does.
   */
  share?(hash: string): Promise<boolean>
  /**
   * The local entry uploaded as `as`, a key of this run alone, whatever the
   * run's policy says of the remotes (`TaskArtifacts.shareAs`).
   */
  shareAs?(hash: string, as: string): Promise<boolean>
  /**
   * The local entry uploaded over each written remote's copy, which another
   * machine found corrupt (`TaskArtifacts.resend`). True when one took it.
   */
  resend?(hash: string): Promise<boolean>
  /**
   * Whether a remote this run writes took entry `hash` when `save` uploaded
   * it; `'held'` where one kept the copy it had, undefined when this run sent it
   * to none.
   */
  uploaded?(hash: string): Promise<Uploaded | undefined>
  /** Names the copy of entry `hash` the local store holds: two builds under one key differ. */
  copyOf?(hash: string): Promise<string | undefined>
  /** Why no remote can ever take entry `hash`, once its upload found out: its size, not a fault. */
  refused?(hash: string): string | undefined
  /** Optional batched `get`; without it the short-circuit probes hash by hash. */
  getMany?(
    hashes: readonly string[],
    ctx?: (hash: string) => CacheGetContext,
  ): Promise<Map<string, CacheEntry>>
  /**
   * Existence probe: `'local'`, `'remote'` or `null`. Never moves bytes or
   * bumps `accessed_at`, so `--dry` predicts hits without downloads. Remote
   * errors read as `null`.
   */
  has(hash: string): Promise<'local' | 'remote' | null>
  /**
   * Best-effort warm of `hash` from the remote into the local store, off the
   * task's critical path. Never throws; `LayeredCache` shares one GET between
   * prefetch and `get`.
   */
  prefetch(hash: string, ctx?: CacheGetContext): Promise<boolean>
  /**
   * Extract `outputs/` into `projectDir` and, given `workspaceRoot`,
   * `workspace-outputs/` into the root. Pass `workspaceRoot` whenever the entry
   * may carry workspace outputs.
   */
  restoreOutputs(
    hash: string,
    projectDir: string,
    workspaceRoot?: string,
    /** The task's declared outputs: an entry outside them fails the restore, nothing written. */
    outputs?: DeclaredOutputs,
  ): Promise<void>
  save(args: {
    hash: string
    /**
     * No `exitCode`: vx caches only successes, so the stored value is 0. Taking
     * one would let a failing task's outputs be read back as a green hit.
     */
    entry: Omit<CacheEntry, 'hash' | 'storedAt' | 'outputFiles' | 'exitCode'>
    projectDir: string
    outputFiles: string[]
    /** The empty directories under the outputs (absolute), kept so a hit makes them. */
    outputDirs?: string[]
    /**
     * Resolved `outputs.workspaceFiles` and their root, packed under
     * `workspace-outputs/<rel>`.
     */
    workspaceOutputFiles?: string[]
    /** The empty directories under `workspaceOutputFiles`' globs (absolute). */
    workspaceOutputDirs?: string[]
    workspaceRoot?: string
    /**
     * Key components persisted to `entry_inputs` with the entry row (`INSERT OR
     * IGNORE`). Miss path only.
     */
    inputComponents?: readonly TaskInputRow[]
    /** No remote held `hash` when the run asked: an upload asks none first. */
    absent?: boolean
    /**
     * The files were laid from the entry this store holds: it stays, and only
     * the key's components are recorded. Saved again it was another copy
     * (`copyOf`) of the one a remote holds.
     */
    held?: boolean
    /**
     * An output written over since the task left it, or undefined. Asked once
     * the files to pack are looked at: a save may wait in a queue, and what
     * `git checkout` put there meanwhile is no output of the task's.
     */
    writtenOver?: () => string | undefined
  }): Promise<void>
  /**
   * Adopt an artifact produced elsewhere (a remote hit): stream it to
   * `<cacheDir>/<hash>.tar.zst`, index its files and insert the entry with
   * `meta`.
   */
  ingest(hash: string, body: Blob | Response, meta: IngestMeta): Promise<void>
  /**
   * The key components this machine derived `hash` from, for an entry a
   * remote served (an ingest carries none). Never replaces a row.
   */
  recordInputs?(hash: string, components: readonly TaskInputComponent[]): void
  stats(opts?: CacheStatsOptions): CacheStats
  /**
   * Where a file-backed artifact for `hash` lives, whether or not it exists (a
   * small one lives in the index). `restoreOutputs` is how to materialize it.
   */
  outputsPath(hash: string): string
  /** The stored artifact's compressed size, wherever it lives; undefined when none is stored. */
  artifactSize?(hash: string): number | undefined
  /** False when a save leaves the local store as it was (`--cache-policy local:`): its rows are an earlier save's. */
  readonly localWritesEnabled?: boolean
  /** The output files' bytes, uncompressed, of the entry this process just saved; asked once. */
  outputBytes?(hash: string): number | undefined
  /**
   * Remove the entry this machine holds for `hash`: one this run saved
   * whose key turned out not to name the bytes it was built from.
   */
  discard?(hash: string): Promise<void>
  prune(options: PruneOptions): Promise<PruneResult>
  close(): void
}

/**
 * The `save()` args, for `LayeredCache` to forward.
 *
 * @internal
 */
export type SaveArgs = Parameters<CacheLayer['save']>[0]
