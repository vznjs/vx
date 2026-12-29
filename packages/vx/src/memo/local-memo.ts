// The memos a task's key and hit read on this machine, as one object over
// the store's index: file hashes, blob sizes and verdicts, folds, output
// rows and stamps. The store opens the index and hands each slice in.

import type { Stats } from 'node:fs'
import path from 'node:path'
import { relPosix } from '../util/index.js'
import type { FileHashStore } from './file-hashes.js'
import type { FoldMemo } from './fold-memo.js'
import {
  baseOf,
  type OutputDirRow,
  type OutputFileRow,
  type OutputIndex,
  rowPath,
  underBases,
  type StampProbe,
} from './output-index.js'
import { seeAll, type SeenBytes, timesMayMove } from './share-bytes.js'
import { STAT_FIELDS, StatThread } from './stat-thread.js'

// About 1.3 ms of inserts per turn: a task's exit waits at most that.
const HELD_SLICE = 250

/** Runs an index read or write, its error refused as the store refuses one. */
type Guard = <T>(op: () => T) => T

/** The memos a store hands its callers (`Cache.memo`); `LocalMemo` is the one core opens. */
export interface StoreMemo {
  hashFile(filePath: string): Promise<string>
  hashBytes(bytes: Uint8Array, nearPath: string): string
  hashFiles(paths: readonly string[]): Promise<Map<string, string>>
  knownBlobSizes(oids: readonly string[]): Map<string, number>
  rememberBlobSizes(sizes: ReadonlyMap<string, number>): void
  holdBlobSizes(): void
  storeHeldBlobSizes(): void
  blobVerdict(digest: string): string[] | undefined
  rememberBlobVerdict(digest: string, paths: readonly string[]): void
  /** Each task's last key by its probe (`computeTaskHash`). */
  readonly folds: FoldMemo
  loadOutputFilesBatch(hashes: readonly string[]): Map<string, OutputFileRow[]>
  loadOutputFolders(hashes: readonly string[]): string[]
  namesVersion(hashes: readonly string[]): string
  loadOutputNames(hashes: readonly string[]): { path: string; link: boolean }[]
  noNotesTill(): number
  stampedRowsOf(hash: string): readonly OutputFileRow[] | undefined
  foldedStamps(files: readonly StampProbe[]): Set<string>
  isOutputsCurrent(
    projectDir: string,
    expected: readonly OutputFileRow[],
    workspaceRoot?: string,
  ): boolean
  recordOutputDirs(
    hash: string,
    projectDir: string,
    prefixes: readonly string[],
    holds?: (files: readonly string[]) => boolean,
    workspaceRoot?: string,
  ): Promise<void>
  recordOutputStamps(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
  ): Promise<void> | undefined
  settleResaved(hash: string, projectDir: string, workspaceRoot: string): Promise<void> | undefined
  settleYoung(hash: string, projectDir: string, workspaceRoot: string): Promise<void> | undefined
  stampUnstored(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
    taken: ReadonlyMap<string, Stats>,
    wsTaken: ReadonlyMap<string, Stats>,
    racyKept?: boolean,
  ): Promise<void> | undefined
  loadOutputDirsBatch(hashes: readonly string[]): Map<string, OutputDirRow[]>
  outputDirsCurrent(
    projectDir: string,
    rows: readonly OutputDirRow[],
    workspaceRoot?: string,
  ): boolean
  warmOutputs(
    tasks: Iterable<readonly [taskId: string, projectDir: string]>,
    done: () => boolean,
    workspaceRoot: string,
  ): Promise<void>
  warmSettled(): Promise<void>
  dropWarm(): void
}

/**
 * Output files a run must be about to prove before their stats go to a
 * thread: its spawn is ~3 ms of the main thread, 1,300 stats' worth.
 */
const WARM_STATS_FROM = 2048

/** Tasks read ahead between two turns of the event loop: git's answer is not kept waiting behind all of them. */
const WARM_TASKS_A_TURN = 256

export class LocalMemo implements StoreMemo {
  /**
   * The mtime each file the last restore of a key left, by row path
   * (`extractArtifactStream`'s `dated`): its stamps take that, not the
   * row's saved one. Taken by `recordOutputStamps`.
   */
  readonly datedMtimes = new Map<string, Map<string, number>>()
  private held: Array<[string, number]> | undefined
  private heldTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * The held sizes being stored, `oid\0size` in OID order, and how many
   * are: fields, not a closure's, so the store lets them go.
   */
  private storing: string[] | undefined
  private stored = 0
  /**
   * `relPosix` against the run's workspace root, memoized: the same three
   * thousand files are re-relativized for every task of the project, which
   * is 132,000 calls for 3,000 answers on this repo's own gate. Cleared
   * when a caller arrives with a different root, so the memo can never
   * answer for a workspace it did not measure.
   */
  private relMemo = new Map<string, string>()
  private relMemoRoot: string | undefined
  /** `root` and a slash, when a file under it is relative by slicing; else undefined. */
  private relPrefix: string | undefined

  constructor(
    /** The per-file (mtime, size) → blob-OID memo behind `hashFile`. */
    private readonly files: FileHashStore,
    /** Each task's last key by its probe (`computeTaskHash`). */
    readonly folds: FoldMemo,
    private readonly outputs: OutputIndex,
    private readonly guard: Guard,
    /** The local READ axis: off, and no entry is a hit to read ahead for. */
    private readonly read: boolean = true,
  ) {}

  /** The thread `warmOutputs` asked, until `warmSettled` has its answers. */
  private warming: { thread: StatThread; answers: Promise<void> } | undefined

  /**
   * Content-hash a file with an mtime+size fast path: a git blob OID, from
   * the memo when the file's stat matches the row it was hashed at.
   */
  hashFile(filePath: string): Promise<string> {
    return this.guard(() => this.files.hashFile(filePath))
  }

  /**
   * `hashFile`, and `seen` told the ctime of the stat its digest came from
   * (the re-check's tie rule, `InputFact.ctimeMs`).
   */
  hashFileSeen(filePath: string, seen: (ctimeMs: number, dev: number) => void): Promise<string> {
    return this.guard(() => this.files.hashFile(filePath, seen))
  }

  hashBytes(bytes: Uint8Array, nearPath: string): string {
    return this.files.hashBytes(bytes, nearPath)
  }

  hashFiles(paths: readonly string[]): Promise<Map<string, string>> {
    return this.guard(() => this.files.hashFiles(paths))
  }

  /** `BlobSizeMemo`: the sizes of these blobs this index has learned. */
  knownBlobSizes(oids: readonly string[]): Map<string, number> {
    return this.guard(() => this.files.knownBlobSizes(oids))
  }

  /** `BlobSizeMemo`: remember blob sizes, honouring the local WRITE axis. */
  rememberBlobSizes(sizes: ReadonlyMap<string, number>): void {
    if (this.held !== undefined) for (const e of sizes) this.held.push(e)
    else this.guard(() => this.files.rememberBlobSizes(sizes))
  }

  /**
   * Hold the blob sizes remembered from now on until `storeHeldBlobSizes`
   * or the store's close: a run learns them before its first task, where
   * storing 40,030 cost a cold 9,603-task run 217 ms.
   */
  holdBlobSizes(): void {
    this.held ??= []
  }

  /**
   * Store the held blob sizes `HELD_SLICE` per event-loop turn from the
   * next turn on, while the run's tasks run; the store's close stores the rest.
   */
  storeHeldBlobSizes(): void {
    const held = this.held
    this.held = undefined
    if (held === undefined || held.length === 0) return
    // In OID order, so each slice appends at the key index's right edge:
    // in git's path order every slice dirtied pages across the whole
    // index, and the 160 commits of a cold 9,603-task run cost its main
    // thread ~5x more. Sorted as `oid\0size` strings with no
    // comparator: a JS comparator over 40,000 entries was 32 ms of a cold
    // 8,002-task run's main thread before its first task, the native
    // string sort 8. `\0` sorts below every OID character,
    // so the order is the OIDs'. No entry outlives this: the strings are
    // all the store keeps.
    const keys: string[] = []
    for (let i = 0; i < held.length; i++) keys.push(`${held[i]![0]}\0${held[i]![1]}`)
    keys.sort()
    this.storing = keys
    this.stored = 0
    this.heldTimer = setTimeout(() => this.storeHeldSlice(), 0)
  }

  // A closure over the sizes kept all of them while anything held it (the
  // rest's getter, a fired timer's callback): a cold 9,603-task run's
  // 38,331 to its end, ~5 MB of heap.
  private storeHeldSlice(): void {
    const held = this.storing
    if (held === undefined) return
    const at = this.stored
    this.stored = at + HELD_SLICE
    this.guard(() => this.files.rememberBlobSizes(heldSizes(held, at, this.stored)))
    if (this.stored < held.length) this.heldTimer = setTimeout(() => this.storeHeldSlice(), 0)
    else {
      this.heldTimer = undefined
      this.storing = undefined
    }
  }

  /** Every size still held or not yet stored, taken: the store's close writes them at once. */
  takeHeldBlobSizes(): Map<string, number> | undefined {
    clearTimeout(this.heldTimer)
    const held =
      this.held !== undefined
        ? new Map(this.held)
        : this.storing !== undefined
          ? heldSizes(this.storing, this.stored, this.storing.length)
          : undefined
    this.held = undefined
    this.storing = undefined
    this.heldTimer = undefined
    return held
  }

  /** `BlobSizeMemo`: the paths an index with this digest distrusts, when known. */
  blobVerdict(digest: string): string[] | undefined {
    return this.guard(() => this.files.blobVerdict(digest))
  }

  /** `BlobSizeMemo`: remember a verdict, honouring the local WRITE axis. */
  rememberBlobVerdict(digest: string, paths: readonly string[]): void {
    this.guard(() => this.files.rememberBlobVerdict(digest, paths))
  }

  /** `file` relative to `root`, POSIX-separated. */
  relFor(root: string, file: string): string {
    if (root !== this.relMemoRoot) {
      this.relMemoRoot = root
      this.relMemo.clear()
      this.relPrefix =
        path.sep === '/' && path.isAbsolute(root) && path.normalize(root) === root
          ? root.endsWith('/')
            ? root
            : `${root}/`
          : undefined
    }
    // An input file is a normalized absolute path (`resolveInputs` makes
    // every one), and under a normalized root that is the root, a slash and
    // its relative path: a slice, where the memo hashed the whole path per
    // file per task (~15 ms over 36,000 files).
    const prefix = this.relPrefix
    if (prefix !== undefined && file.startsWith(prefix)) return file.slice(prefix.length)
    let rel = this.relMemo.get(file)
    if (rel === undefined) this.relMemo.set(file, (rel = relPosix(root, file)))
    return rel
  }

  // The slices' proofs and hashes are returned as the slice's own promise:
  // an `async` wrapper added a promise and a microtask hop per call, and a
  // 1,000-hit warm run pays the proofs 2,000 times (+3 ms on `classify + probe`).

  /** When this index took the place of one whose vx kept no notes on shared folders (ms), else 0. */
  noNotesTill(): number {
    return this.guard(() => this.outputs.noNotesTill())
  }

  /**
   * Each of `hashes`' output-file fingerprints, in one SQL round trip.
   * Hashes with no rows (cache misses) are absent from the result.
   */
  loadOutputFilesBatch(hashes: readonly string[]): Map<string, OutputFileRow[]> {
    return this.guard(() => this.outputs.loadOutputFilesBatch(hashes))
  }

  namesVersion(hashes: readonly string[]): string {
    return this.guard(() => this.outputs.namesVersion(hashes))
  }

  loadOutputNames(hashes: readonly string[]): { path: string; link: boolean }[] {
    return this.guard(() => this.outputs.loadOutputNames(hashes))
  }

  loadOutputFolders(hashes: readonly string[]): string[] {
    return this.guard(() => this.outputs.loadOutputFolders(hashes))
  }

  /**
   * Whether every `expected` row's file under `projectDir` still matches
   * it (size, mode, mtime, and the stamp a save or restore left). Pure FS
   * check: a mismatch, a missing file or a stat error is false.
   */
  isOutputsCurrent(
    projectDir: string,
    expected: readonly OutputFileRow[],
    workspaceRoot?: string,
  ): boolean {
    return this.outputs.isOutputsCurrent(projectDir, expected, workspaceRoot)
  }

  /** `hash`'s rows as this process last stamped them: no read. */
  stampedRowsOf(hash: string): readonly OutputFileRow[] | undefined {
    return this.outputs.stampedRowsOf(hash)
  }

  /** The identities among `files`' a stamp holds under an entry whose key folded the file's OID. */
  foldedStamps(files: readonly StampProbe[]): Set<string> {
    return this.guard(() => this.outputs.foldedStamps(files))
  }

  /**
   * Snapshot every directory under each of `prefixes` after a save or
   * restore: unchanged mtimes on a later hit prove no file was added or
   * removed where the glob could see. `holds` false records nothing.
   */
  recordOutputDirs(
    hash: string,
    projectDir: string,
    prefixes: readonly string[],
    holds?: (files: readonly string[]) => boolean,
    workspaceRoot?: string,
  ): Promise<void> {
    return this.outputs.recordOutputDirs(hash, projectDir, prefixes, holds, workspaceRoot)
  }

  /**
   * Whether the stored entry's files hold the bytes these rows' files have
   * here; the store sets it. Asked only where another checkout re-saved a key.
   */
  storedHere:
    | ((
        hash: string,
        rows: readonly OutputFileRow[],
        fileOf: (rel: string) => string,
      ) => Promise<boolean>)
    | undefined

  /** The same of each file on its own: the ones alike, by the rows' paths. */
  storedAlike:
    | ((
        hash: string,
        rows: readonly OutputFileRow[],
        fileOf: (rel: string) => string,
      ) => Promise<ReadonlySet<string>>)
    | undefined

  /** Stamp `hash`'s output rows once a save or restore left the tree equal to the entry. */
  recordOutputStamps(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
  ): Promise<void> | undefined {
    const dated = this.datedMtimes.get(hash)
    this.datedMtimes.delete(hash)
    const stamp = (seen?: ReadonlyMap<string, SeenBytes>): void => {
      const own = this.outputs.recordOutputStamps(hash, projectDir, workspaceRoot, dated, seen)
      if (own !== undefined) this.resaved.set(hash, own)
    }
    if (!timesMayMove(workspaceRoot)) return void stamp()
    return this.outputs.seenOutputs(hash, projectDir, workspaceRoot, dated).then(stamp)
  }

  private readonly settling = new Map<string, Promise<void>>()

  /**
   * Before a dependant's save asks `hash`'s stamps: its files still in the
   * second they were written on a whole-second disk had none, and read as
   * moved. They hold once the entry proves to have their bytes. Asked there
   * only, as it reads both: a run that hits pays nothing.
   */
  settleYoung(hash: string, projectDir: string, workspaceRoot: string): Promise<void> | undefined {
    const under = this.settling.get(hash)
    if (under !== undefined) return under
    const young = this.outputs.takeYoung(hash, projectDir, workspaceRoot)
    if (young === undefined || young.size === 0) return undefined
    // Hashed before this look, so a rewrite in between is held to the entry too.
    const settled = this.storedAlike?.(hash, [...young.values()], (rel) =>
      rowPath(rel, projectDir, workspaceRoot),
    ).then((alike) => {
      this.outputs.vouch(hash, new Map([...young].filter(([rel]) => alike.has(rel))))
      this.settling.delete(hash)
    })
    if (settled !== undefined) this.settling.set(hash, settled)
    return settled
  }

  /**
   * The next `recordOutputStamps` of `hash` takes none of `paths`: a user saved
   * over them. Not on a share, whose times move with no save.
   */
  leaveUnstamped(hash: string, paths: Iterable<string>, workspaceRoot: string): void {
    if (timesMayMove(workspaceRoot)) return
    const dated = this.datedMtimes.get(hash) ?? new Map<string, number>()
    for (const p of paths) dated.set(p, Number.NaN)
    this.datedMtimes.set(hash, dated)
  }

  /** The rows this process saved of keys another checkout re-saved since, until `settleResaved`. */
  private readonly resaved = new Map<string, readonly OutputFileRow[]>()

  /**
   * After `recordOutputStamps`: where another checkout re-saved `hash` since
   * this one's save, its files are stamped once the entry's bytes prove to be
   * theirs. Undefined, as a rule: nothing to compare.
   */
  settleResaved(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
  ): Promise<void> | undefined {
    const own = this.resaved.get(hash)
    if (own === undefined) return undefined
    this.resaved.delete(hash)
    const fileOf = (rel: string): string => rowPath(rel, projectDir, workspaceRoot)
    const hold = this.outputs.stampOwnRows(hash, own, projectDir, workspaceRoot)
    return this.storedHere?.(hash, own, fileOf).then((same) => {
      if (same) hold()
    })
  }

  /** In memory only: see `OutputIndex.stampUnstored`. */
  stampUnstored(
    hash: string,
    projectDir: string,
    workspaceRoot: string,
    taken: ReadonlyMap<string, Stats>,
    wsTaken: ReadonlyMap<string, Stats>,
    racyKept?: boolean,
  ): Promise<void> | undefined {
    const stamp = (seen?: ReadonlyMap<string, SeenBytes>): void =>
      this.outputs.stampUnstored(hash, projectDir, workspaceRoot, taken, wsTaken, racyKept, seen)
    if (!timesMayMove(workspaceRoot)) return void stamp()
    return (async () => {
      const files = [...taken, ...wsTaken].filter(([, was]) => was.isFile())
      stamp(await seeAll(files, hash, (st, was) => st.mtimeMs === was.mtimeMs))
    })()
  }

  /**
   * Read ahead what a hit on each task's last key will ask: its output rows
   * here, and past `WARM_STATS_FROM` files their stats on a thread. A warm
   * run proves every output file of every hit by a stat, after git has
   * answered, and did nothing while git walked: payload's 14,484 files were
   * 53 ms of a 172 ms no-op, read and stat'ed back to back. A task keyed
   * anew wastes its read, ~1 µs a row it is about to write again. Reads
   * until `done` says the wait is over: past it nothing here is free (the
   * site's 9,603-task no-op, where git has answered by now, read 6 ms
   * slower when it read on). `warmSettled` waits for the thread;
   * `dropWarm` ends their use, and a run calls it before anything may write.
   */
  async warmOutputs(
    tasks: Iterable<readonly [taskId: string, projectDir: string]>,
    done: () => boolean,
    workspaceRoot: string,
  ): Promise<void> {
    this.outputs.dropWarm()
    this.warming = undefined
    if (!this.read) return
    const name = this.outputs.warmName
    const wsBase = baseOf(workspaceRoot)
    type Tree = readonly [rows: readonly OutputFileRow[], base: string]
    const asked: Array<Promise<void>> = []
    let thread: StatThread | undefined
    let waiting: Tree[] = []
    let files = 0
    const ask = (trees: readonly Tree[]): void => {
      const paths: string[] = []
      for (const [rows, base] of trees)
        for (const r of rows) paths.push(underBases(r.path, base, wsBase))
      asked.push(
        thread!.stat(paths).then((stats) => {
          if (stats === undefined) return
          let at = 0
          for (const [rows, base] of trees) {
            const end = at + rows.length * STAT_FIELDS
            this.outputs.noteWarmStats(rows, base, stats.subarray(at, end), name)
            at = end
          }
        }),
      )
    }
    const dirs = new Map<string, string>()
    const turn = async (): Promise<void> => {
      const keys = this.folds.lastKeys([...dirs.keys()])
      const rowsOf = this.guard(() => this.outputs.warmRows([...new Set(keys.values())]))
      for (const [id, key] of keys) {
        const rows = rowsOf.get(key)
        if (rows === undefined) continue
        files += rows.length
        waiting.push([rows, baseOf(dirs.get(id)!)])
      }
      dirs.clear()
      if (files >= WARM_STATS_FROM && waiting.length > 0) {
        thread ??= new StatThread()
        ask(waiting)
        waiting = []
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    // The wait may be over before it began (an unscoped run starts git
    // first): then nothing here is free, and nothing is read.
    await Promise.resolve()
    try {
      for (const [id, dir] of tasks) {
        if (done() || this.outputs.warmName !== name) break
        dirs.set(id, dir)
        if (dirs.size >= WARM_TASKS_A_TURN) await turn()
      }
      if (dirs.size > 0 && !done() && this.outputs.warmName === name) await turn()
    } finally {
      const asking = thread
      if (asking !== undefined)
        this.warming = { thread: asking, answers: Promise.all(asked).then(() => {}) }
    }
  }

  /** The stats `warmOutputs` asked a thread for are in, and the thread is gone. */
  async warmSettled(): Promise<void> {
    const warming = this.warming
    if (warming === undefined) return
    this.warming = undefined
    warming.thread.hold()
    try {
      await warming.answers
    } finally {
      warming.thread.end()
    }
  }

  /** What `warmOutputs` read and stat'ed answers nothing from here on. */
  dropWarm(): void {
    this.outputs.dropWarm()
  }

  loadOutputDirsBatch(hashes: readonly string[]): Map<string, OutputDirRow[]> {
    return this.guard(() => this.outputs.loadOutputDirsBatch(hashes))
  }

  outputDirsCurrent(
    projectDir: string,
    rows: readonly OutputDirRow[],
    workspaceRoot?: string,
  ): boolean {
    return this.outputs.outputDirsCurrent(projectDir, rows, workspaceRoot)
  }
}

function heldSizes(held: readonly string[], from: number, to: number): Map<string, number> {
  const out = new Map<string, number>()
  for (let i = from; i < Math.min(to, held.length); i++) {
    const k = held[i]!
    const at = k.indexOf('\0')
    out.set(k.slice(0, at), Number(k.slice(at + 1)))
  }
  return out
}
