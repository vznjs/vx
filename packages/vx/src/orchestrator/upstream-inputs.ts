// Did every task under a saving miss keep the inputs its key folded? A key
// folds each dependency's input key, never its bytes: a dependency's source
// edited while its dependant ran (an editor, a sibling task writing there)
// let the dependant build from bytes no key names, and the save filed them
// under the dependency's old key. Undo the edit and every later hit replayed
// the edited build under a green run.
//
// Two checks, so a run pays for each file about once, not once per dependant
// (a closure re-stat'd by every save took a 9,603-task cold run from 120 s to
// 288 s). A save re-stats a task under it only when a command, restore or
// fetch that may write its project ran since its inputs were last found
// unmoved: every write in contract. A write out of contract (a task writing
// another project, an editor) needs no window, so once the graph is done
// one sweep stats every input under a save again and drops each entry built
// over one that moved. A save with nothing moved under it is looked at as the
// run goes (`unmoved`): a run killed before its end loses none of those.

import { lstatSync, readlinkSync, type Stats } from 'node:fs'
import path from 'node:path'
import {
  foldedDeps,
  isDefaultBuild,
  isGroupTask,
  isPassStatus,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import {
  ABSENT_INPUT,
  behindLink,
  declaresInput,
  type DirReads,
  dirReads,
  type InputListing,
  sameNames,
  SharedLooks,
  throughLooks,
  listAhead,
  type Reached,
  withDirReads,
} from '../cache/index.js'
import {
  FILE_HASH_RACY_MS,
  FileLooks,
  bothClocksNow,
  runClockDir,
  FS_CLOCK_TICK_MS,
  LINK_MODE,
  noticeClockStep,
  type OutputFileRow,
  racyWindowMs,
  stampGrainMs,
} from '../memo/index.js'
import {
  firstThree,
  lstatOrAbsent,
  outputMatcher,
  printable,
  relPosix,
  span,
  statOrAbsent,
} from '../util/index.js'
import { atOrUnder, commandWriteReach, toRealPath } from '../sandbox/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs, RunContext } from './execute-task.js'
import type { CommandWindows } from './command-windows.js'
import { addedBefore } from './pre-run.js'
import {
  outputsAdded,
  doneAt,
  FolderOnce,
  swappedSince,
  inStampedSecond,
  outputHeld,
  outputPath,
  ownOutputHint,
  writesAnywhere,
  writtenBy,
} from './input-recheck.js'
import {
  type InputFact,
  inputListingOf,
  keyFoundAbsent,
  keySnapshotOf,
  keepsOutputs,
  movedInput,
} from './task-hash.js'
import { namesThroughLinks } from './stable-keys.js'
import { inputStabilityOf } from './task-policy.js'

/** A dependency's input files listed again (`ownInputs`), less its own outputs. */
interface OwnInputs {
  files: readonly string[]
  /** `quick`: only the listed folders that moved (cache.md's `addedInput`). */
  added: (quick?: boolean, skip?: (abs: string) => boolean, anyMove?: boolean) => string | undefined
  listings: readonly InputListing[]
  /** Whether a path is one of its own outputs, which its restore or clean writes. */
  output?: (abs: string) => boolean
}

/** A task's look for an input its key did not fold; `skip` names what counts as none (`addedInput`). */
export type LookForAdded = (
  quick?: boolean,
  skip?: (abs: string) => boolean,
  /** Name a folder that moved, though nothing in it is new. */
  anyMove?: boolean,
) => string | undefined

/** An input of `task` written since its key was taken. */
export interface MovedInput {
  readonly task: string
  readonly file: string
  readonly sinceMs: number
  readonly ownWrite: boolean
}

/** What a dependant's save asks of one task under it. */
interface Keyed {
  /** When its project's listing was last dropped before the key (`droppedAtMs`). */
  listedMs?: number | undefined
  args: ExecuteArgs
  /**
   * On the file system's clock, when its key stopped answering for a write
   * to its inputs: a hit's key taken, a miss's command ended (its own
   * re-check covers its command). A write at or after it is one no key folded.
   */
  at: number
  /** `at` on `Date.now()`'s clock, for the commands that ran since (command-windows.ts). */
  atMs: number
  /** When its key was taken (ms epoch): `atMs`, but for a miss that ended since. */
  takenMs: number
  /** A miss's keyed facts, judged as its own re-check judges them. */
  facts?: readonly InputFact[]
  /**
   * A hit's input files, listed again on the first dependant's save, and the
   * first file new to its globs since that listing.
   */
  files?: Promise<OwnInputs>
  /** Per listing of `files`, the key's snapshot it was diffed with and what that found (`goneSinceKey`). */
  gone?: WeakMap<InputListing, { was: readonly string[]; paths: readonly string[] }>
  /** Its command ran here: `at` is its end and its own re-check covered the command, unless `unchecked`. */
  ran?: boolean
  /** When its command ended, or its files landed, in the order `saveLooks` goes by. */
  endedNo?: number
  /**
   * Its command ran here and nothing re-checked it: `at` is still its key.
   * A write since moved the file, unless its `inputs.stability` is not
   * `'immutable'`: then it is judged by its bytes (`bytesJudge`).
   */
  unchecked?: boolean
  /** A miss's file new to its globs since its key, which its command or a dependant's may have read. */
  added?: (quick?: boolean) => string | undefined
  /** The last file `addedOf` found new to the task's globs. */
  addedFile?: string
  /**
   * A default `build`: its inputs that a task started after its key writes, as
   * they were then, with the key's own time (`rewriting`).
   */
  rewritten?: { by: string; at: number; digests: ReadonlyMap<string, string> }[]
  /** An input rewritten so, and back at the bytes its key folds. */
  heldOver?: string
  /**
   * A file its key did not fold, found just before its command
   * (`MissRun.addedBefore`): gone again by a dependant's save, no listing
   * names it.
   */
  addedBefore?: string
}

/**
 * `lstatSync(file).ctimeMs`, or undefined when there is no file. A link
 * answers for what lies behind it too: the key folds the content it reaches.
 */
interface CtimeOf {
  (file: string): number | undefined
  /** Whether that look found a link; left out: look now. */
  isLink?: (file: string) => boolean
}

/** When each file was written, or a folder above it renamed if that is later; each asked once. */
function ctimesOnce(root: string | undefined, looks = new FileLooks(root)): CtimeOf {
  const ctimeOf: CtimeOf = (file) => {
    const own = looks.writtenThrough(file)
    return own && Math.max(own, looks.folderMovedMs(file))
  }
  ctimeOf.isLink = (file) => looks.at(file)?.link === true
  return ctimeOf
}

/** An entry this run saved here, for the look at what lies under it. */
interface Saved {
  readonly args: ExecuteArgs
  readonly hash: string
  readonly at: number
}

/** The probes that answer otherwise now, by asker (`movedProbes`). */
export type ProbesMoved = (askers: ReadonlySet<string>) => Promise<ReadonlyMap<string, string>>

/** One run's tasks as each settled its key, by id. */
export class KeyedTasks {
  /** Per miss, the first file `starting` found added to a task its key folds. */
  private readonly seenBy = new Map<string, { task: string; file: string; sinceMs: number }>()
  private readonly keyed = new Map<string, Keyed>()
  private readonly foldedIds = new Map<string, readonly string[]>()
  /**
   * A task is dirty (`isDirty`) while a write in contract may have reached
   * it since its inputs were last found unmoved: keyed since (`marked`), or
   * a command, restore or fetch that may write its project opened since
   * (`openedAt`, later than its `cleanAt`). A save stats only these of its
   * closure. A window stamps its projects, not each of their tasks: 10,000
   * tasks in one project were each marked again by every command, tasks².
   * All by `index`: a save asks every task of its closure (~1,100 on the
   * site's 9,603), and string-keyed maps made those asks half a cold run's
   * main-thread CPU.
   */
  private readonly marked: Uint8Array
  /** Whether each task was dispatched (`keyed` holds it). */
  private readonly keyedBit: Uint8Array
  /** The `opens` count when each task was last found unmoved, or -1. */
  private readonly cleanAt: Int32Array
  /** Each task's project, by index into `openedAt`. */
  private readonly projectOf: Int32Array
  /** The `opens` count of the last window reaching each project, by `projectIndex`. */
  private readonly openedAt: Int32Array
  private readonly projectIndex = new Map<string, number>()
  /** Each node by `index`, and the indices its key folds (`foldedOf`). */
  private readonly nodeAt: TaskNode[] = []
  private readonly foldedIdx: (Int32Array | undefined)[] = []
  /** The `opens` count of the last window reaching the whole workspace. */
  private workspaceOpenedAt = 0
  private projectDirs: string[] | undefined
  /** `projectsAt`, by directory. */
  private readonly under = new Map<string, readonly string[]>()
  /** The tasks some key folds: only these are ever asked (`isDirty`). */
  private foldedAny: Set<string> | undefined
  /** By `index`: the tasks a cached task's key folds, transitively (`isUnderSave`). */
  private underSave: Uint8Array | undefined
  /** Each node's index into `marks`. */
  private readonly index = new Map<string, number>()
  /**
   * The walk that last reached each node, by `index` (`walkFolded`): one
   * array a run, never a graph-sized set per task, which was tasks² memory
   * (3.5 GB at 101,000 tasks).
   */
  private readonly marks: Uint32Array
  private walks = 0
  /** The entries this run saved here, for the end sweep (`sweep`). */
  private savedHere: Saved[] = []
  /** Each task whose save found one of its outputs changed, with that file: no row names its files. */
  private readonly lostOutputs = new Map<string, string>()
  /** Whether any task keys on `inputs.workspaceFiles`. */
  private readonly readsWorkspace: boolean
  /** Windows opened so far: a `reachedSince` answer stands until another opens. */
  private opens = 0
  /** The folders `starting` stat'd, until a command starts. */
  private readonly ahead: DirReads[] = []
  /** The tasks that keep their outputs (`outputs.clean: false`), by id. */
  private readonly keepers = new Set<string>()
  /** Those of them restored under a dependency that ran, so dated then (`restoredLate`). */
  private readonly lateKeepers = new Set<string>()
  /** The tasks whose command ran here, while some task keeps its outputs. */
  private readonly ranHere: TaskNode[] = []
  /** What each task changed on the machine that ran it, workspace-relative (`changedElsewhere`). */
  private readonly elsewhere = new Map<string, ReadonlySet<string>>()
  /** The links `elsewhere` holds names through (`readerLinks`). */
  private links: ReadonlyMap<string, string> | undefined
  /** The tasks `keyedElsewhere` said yes of. */
  private readonly misnamed = new Set<string>()

  constructor(
    private readonly nodes: ReadonlyMap<string, TaskNode>,
    /** When the up-front keys were taken: every key dispatch does not take again. */
    readonly keysFrom: number,
    readonly keysFromMs: number,
    private readonly windows?: CommandWindows,
    /** Whether a task's `workspaceFiles` may read something at, under or above a folder; left out: each may. */
    mayRead: (dir: string) => boolean = () => true,
  ) {
    windows?.readRoots(mayRead)
    if (windows !== undefined)
      this.looks = new SharedLooks((abs, since) =>
        windows.reachedSince(abs, since, Date.now(), true),
      )
    let i = 0
    const projectOf: number[] = []
    for (const [id, node] of nodes) {
      this.index.set(id, i++)
      this.nodeAt.push(node)
      let p = this.projectIndex.get(node.projectDir)
      if (p === undefined) this.projectIndex.set(node.projectDir, (p = this.projectIndex.size))
      projectOf.push(p)
    }
    this.marks = new Uint32Array(i)
    this.marked = new Uint8Array(i)
    this.keyedBit = new Uint8Array(i)
    this.cleanAt = new Int32Array(i).fill(-1)
    this.projectOf = Int32Array.from(projectOf)
    this.openedAt = new Int32Array(this.projectIndex.size)
    this.readsWorkspace = [...nodes.values()].some(
      (n) => (n.config.inputs?.workspaceFiles?.length ?? 0) > 0,
    )
    windows?.onOpen((dir, reach, roots) => {
      this.opens++
      // A task keyed on root files may read any root output, and is asked by
      // its project's folder only.
      // As `reachedSince` asked with `anyRoots`: root outputs may lie anywhere.
      this.looks?.commandOpened(reach === 'workspace' || roots.length > 0 ? undefined : dir)
      if (reach === 'workspace' || (this.readsWorkspace && roots.some(mayRead))) {
        this.workspaceOpenedAt = this.opens
        return
      }
      for (const at of reach === 'project' ? [dir, ...roots] : roots)
        for (const projectDir of this.projectsAt(at))
          this.openedAt[this.projectIndex.get(projectDir)!] = this.opens
      for (const root of roots)
        for (let up = path.dirname(root); up !== path.dirname(up); up = path.dirname(up)) {
          const i = this.projectIndex.get(up)
          if (i !== undefined) this.openedAt[i] = this.opens
        }
    })
  }

  /**
   * The input file of `args`, a task that saves here, that its key did not
   * fold. A folder of another project is asked once for every task with the
   * same `workspaceFiles`, and again only after a command that may write
   * there: what any other writer adds is found at the run's end (`addedLate`).
   */
  addedTo(args: ExecuteArgs, added: LookForAdded, quick = false): string | undefined {
    const looks = this.looksOf(args)
    if (looks === undefined) return added(quick)
    const { found, skipped } = throughLooks(looks, args.node.projectDir, () => added(quick))
    if (skipped) this.leftToEnd.set(args.node.id, added)
    return found
  }
  private readonly looks: SharedLooks | undefined

  /** The looks `args` may leave to other tasks: none when no look at the run's end can drop its entry. */
  private looksOf(args: ExecuteArgs): SharedLooks | undefined {
    // `saved` keeps none that ran on another machine for the end.
    const swept =
      args.run.cache.discard !== undefined && args.executor.capabilities?.remote !== true
    return swept ? this.looks : undefined
  }

  /**
   * The looks the save of task `id` judges its inputs by, none made before its
   * command ended: a later write is in nothing it read. Saves of commands that
   * ended before the last one asked share its looks: where every task names
   * the same files, each looked at all of them alone (800 tasks: 15 s). None
   * waits for others to share with: a save that came later left the tasks below
   * it to be looked at again by every start meanwhile.
   */
  saveLooks(id: string): FileLooks {
    const ended = this.keyed.get(id)?.endedNo
    if (this.shared === undefined || ended === undefined || this.shared.no < ended)
      this.shared = { no: ++this.turns, looks: new FileLooks(this.root()) }
    return this.shared.looks
  }

  /** The files of task `id`, run on another machine, are here: its save looks again. */
  landed(id: string): void {
    const k = this.keyed.get(id)
    if (k !== undefined) k.endedNo = ++this.turns
  }

  /** Commands that ended, files that landed and looks made, in their order. */
  private turns = 0
  private shared: { no: number; looks: FileLooks } | undefined

  private readonly leftToEnd = new Map<string, LookForAdded>()

  /**
   * The input of `saved` that a writer out of contract added to a folder
   * `addedTo` left, before it was saved: a later one is in no bytes it kept.
   */
  private addedLate(
    saved: Saved,
    looks: SharedLooks,
    reads: DirReads,
    anyMove = false,
  ): string | undefined {
    const added = this.leftToEnd.get(saved.args.node.id)
    if (added === undefined) return undefined
    const { projectDir } = saved.args.node
    const later = (abs: string): boolean =>
      (lstatOrAbsent(abs)?.ctimeMs ?? 0) > saved.at + FS_CLOCK_TICK_MS
    try {
      return withDirReads(
        reads,
        () => throughLooks(looks, projectDir, () => added(false, later, anyMove)).found,
      )
    } catch {
      return projectDir
    }
  }

  /** The project directories at or under `dir`: a window there may write in each. */
  private projectsAt(dir: string): readonly string[] {
    let dirs = this.under.get(dir)
    if (dirs === undefined) {
      this.projectDirs ??= [...new Set([...this.nodes.values()].map((n) => n.projectDir))].sort()
      const all = this.projectDirs
      const inside = dir + path.sep
      const found: string[] = all.includes(dir) ? [dir] : []
      // Sorted: everything under `dir` is one run of entries from `inside` on.
      let lo = 0
      let hi = all.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (all[mid]! < inside) lo = mid + 1
        else hi = mid
      }
      for (let i = lo; i < all.length && all[i]!.startsWith(inside); i++) found.push(all[i]!)
      dirs = found
      this.under.set(dir, dirs)
    }
    return dirs
  }

  /** Whether any task's key folds task `id`'s. */
  isFolded(id: string): boolean {
    return (this.foldedAny ??= this.foldedByAny()).has(id)
  }

  /**
   * Whether a task whose key folds task `id`'s, transitively, may save: only
   * then does what a start finds (`starting`) reach a save. One walk a run.
   */
  isUnderSave(id: string): boolean {
    if (this.underSave === undefined) {
      this.underSave = new Uint8Array(this.nodeAt.length)
      const from = this.nodeAt.filter((node) => node.config.cache === true)
      this.walkFolded(from, (i) => (this.underSave![i] = 1))
    }
    const i = this.index.get(id)
    return i !== undefined && this.underSave[i] === 1
  }

  /** A task dispatched: its key is the up-front one until `keyedNow` says otherwise. */
  dispatched(args: ExecuteArgs): void {
    const { id } = args.node
    this.keyed.set(id, {
      args,
      at: this.keysFrom,
      atMs: this.keysFromMs,
      takenMs: this.keysFromMs,
    })
    const i = this.index.get(id)
    if (i !== undefined) this.keyedBit[i] = 1
    this.mark(id)
    // The workspace's setting reaches a task with no command too, which has no outputs.
    if (args.node.config.exec !== undefined && keepsOutputs(args.node, args.run.cleanOutputs))
      this.keepers.add(id)
  }

  /** Whether a write in contract may have reached keyed task `id` since it was last found unmoved. */
  private isDirty(id: string): boolean {
    const i = this.index.get(id)
    return i !== undefined && this.isDirtyAt(i)
  }

  private isDirtyAt(i: number): boolean {
    if (this.marked[i] === 1) return true
    if (this.keyedBit[i] === 0) return false
    const clean = this.cleanAt[i]!
    return this.workspaceOpenedAt > clean || this.openedAt[this.projectOf[i]!]! > clean
  }

  private mark(id: string): void {
    const i = this.index.get(id)
    if (i !== undefined) this.marked[i] = 1
  }

  /** Task `id` found unmoved: clean until it is keyed again or a window reaches it. */
  private drop(id: string): void {
    const i = this.index.get(id)
    if (i === undefined) return
    this.marked[i] = 0
    this.cleanAt[i] = this.opens
  }

  /** The task takes its key now. */
  keyedNow(args: ExecuteArgs): void {
    const k = this.keyed.get(args.node.id)
    if (k === undefined) return
    Object.assign(k, bothClocksNow(clockDirOf(args.run)))
    k.takenMs = k.atMs
    // Asked of a task that ran no command: a no-op, or a hit. One that ran is judged by its own re-check.
    k.listedMs = args.run.gitFilesCache?.droppedAtMs(args.node.projectDir)
    this.mark(args.node.id)
  }

  /** When the task's key was taken (ms epoch). */
  keyedMs(id: string): number {
    return this.keyed.get(id)?.takenMs ?? this.keysFromMs
  }

  /** The task took its key at `at` (the file system's clock), `atMs` (ms epoch), before its dispatch (`prepareKey`). */
  keyedAt(args: ExecuteArgs, at: number, atMs: number, listedMs?: number): void {
    const k = this.keyed.get(args.node.id)
    if (k === undefined) return
    k.at = at
    k.atMs = atMs
    k.takenMs = atMs
    k.listedMs = listedMs
    this.mark(args.node.id)
  }

  /**
   * A miss's command killed mid-run (`--fail-fast`, Ctrl-C): it saves
   * nothing, yet may have rebuilt a keeper's outputs (`movedKeepers`).
   */
  killed(args: ExecuteArgs): void {
    if (this.keepers.size > 0 && args.executor.capabilities?.remote !== true)
      this.ranHere.push(args.node)
  }

  /**
   * A miss's command ended: its facts answer for its inputs from `at`, or,
   * with no `at`, still from its key (nothing re-checks a task that never
   * saves, so an edit made while it ran is its dependants' to see).
   */
  ran(
    args: ExecuteArgs,
    described:
      | { facts: readonly InputFact[]; added?: (quick?: boolean) => string | undefined }
      | undefined,
    at?: number,
    addedBefore?: string,
  ): void {
    if (this.keepers.size > 0 && args.executor.capabilities?.remote !== true)
      this.ranHere.push(args.node)
    const k = this.keyed.get(args.node.id)
    if (k === undefined) return
    if (at !== undefined) {
      k.at = at
      k.atMs = Date.now()
    } else k.unchecked = true
    k.ran = true
    k.endedNo = ++this.turns
    if (addedBefore !== undefined) k.addedBefore = addedBefore
    if (described !== undefined && this.isFolded(args.node.id)) {
      k.facts = described.facts
      if (described.added !== undefined) k.added = described.added
    }
    this.mark(args.node.id)
  }

  /**
   * A miss's command starts: each hit its key folds lists its input files
   * now, before the command can delete or rename one (an untracked file
   * gone from a listing taken at the save is a file nothing checks). Each
   * task it folds looks quickly for a file its key did not fold: one added
   * while the miss waited and gone by its save is in no listing. The first
   * found withholds the miss's save (`moved`); returned for an uncached
   * miss to hand to the tasks folding its key.
   */
  async starting(args: ExecuteArgs): Promise<string | undefined> {
    const lists: Promise<unknown>[] = []
    // Another machine runs from the key's inputs.
    const here = args.executor.capabilities?.remote !== true
    let seen: { task: string; file: string; sinceMs: number } | undefined
    // Shared only by the looks taken now: a listing that settles later reads afresh.
    const looks = this.looksOf(args)
    const reads = dirReads(looks)
    let late: DirReads | undefined
    const found = (k: Keyed, file: string | undefined): void => {
      if (file !== undefined) seen ??= { task: k.args.node.id, file, sinceMs: k.atMs }
    }
    for (const id of this.dirtyUnder(args.node)) {
      const k = this.keyed.get(id)
      if (k === undefined) continue
      const { config } = k.args.node
      if (config.inputs === undefined) continue
      if (k.facts !== undefined) {
        // It ran: the look its describe offers, from the same listing.
        if (here && k.added !== undefined)
          found(
            k,
            addedOf(k, () => k.added!(true), reads),
          )
        continue
      }
      lists.push(
        (k.files ??= ownInputs(k.args, k.atMs)).then((own) => {
          if (!here) return
          let file: string | undefined
          // Those that settle in one turn share theirs.
          if (late === undefined) {
            this.ahead.push((late = dirReads(looks)))
            setImmediate(() => (late = undefined))
          }
          try {
            file = lookFor(k, late, () => own.added(true))
          } catch {
            file = k.args.node.projectDir
          }
          found(k, file)
        }),
      )
    }
    if (lists.length > 0) await Promise.all(lists)
    await this.rewriting(args)
    // Kept apart from `dirty`: another dependant's sweep may drop the task.
    if (seen !== undefined) this.seenBy.set(args.node.id, seen)
    return seen?.file
  }

  /**
   * In a circle of packages a default `build` is keyed on what a task after it
   * writes: `gen` waits for `^build`, which waits, round the circle, for the
   * `build` of its own package. With the generated file in git every run rewrote
   * an input of a key it had, and nothing was ever saved. The same bytes put
   * back are the ones every task before the writer read.
   */
  private async rewriting(args: ExecuteArgs): Promise<void> {
    const { node, run } = args
    const files = node.config.outputs?.files ?? []
    if (files.length === 0) return
    if (this.defaultBuilds === undefined) {
      this.defaultBuilds = new Map()
      for (const n of this.nodeAt)
        if (isDefaultBuild(n.config))
          this.defaultBuilds.set(n.projectName, [
            ...(this.defaultBuilds.get(n.projectName) ?? []),
            n.id,
          ])
    }
    const own = this.defaultBuilds.get(node.projectName)
    if (own === undefined) return
    const writes = outputMatcher(files)
    for (const id of own) {
      // One that waits for this task has no key yet.
      const k = this.keyed.get(id)
      if (k === undefined || !this.isFolded(id)) continue
      const { at } = k
      k.files ??= ownInputs(k.args, k.atMs)
      const its = (await k.files).files.filter((f) => writes(relPosix(node.projectDir, f)))
      if (its.length === 0) continue
      // Moved before this task began: no later bytes answer for that.
      if ((await movedSince(k, args, ctimesOnce(run.workspaceRoot))) !== undefined) continue
      const digests = new Map<string, string>()
      for (const f of its) {
        const digest = await run.cache.memo.hashFile(f).catch(() => undefined)
        if (digest !== undefined) digests.set(f, digest)
      }
      ;(k.rewritten ??= []).push({ by: node.id, at, digests })
    }
  }
  private defaultBuilds: Map<string, string[]> | undefined

  /**
   * The tasks whose key folds `k`'s that may have run while a task of
   * `k.rewritten` wrote: neither before it nor after it.
   */
  private besideWriters(k: Keyed): ReadonlySet<string> {
    const known = this.beside.get(k)
    if (known?.writers === k.rewritten!.length) return known.ids
    const ids = new Set<string>()
    const over = this.builtOver([k.args.node.id])
    for (const { by } of k.rewritten!) {
      const before = this.allUnder(by)
      const after = this.above(by)
      for (const id of over.keys()) if (id !== by && !before.has(id) && !after.has(id)) ids.add(id)
    }
    this.beside.set(k, { writers: k.rewritten!.length, ids })
    return ids
  }
  private readonly beside = new Map<Keyed, { writers: number; ids: ReadonlySet<string> }>()

  /** Whether task `id`, or one its key folds, may have read `k.heldOver` while it was written. */
  private readBeside(k: Keyed, id: string): boolean {
    if (k.heldOver === undefined) return false
    const beside = this.besideWriters(k)
    if (beside.size === 0) return false
    return beside.has(id) || [...this.allUnder(id)].some((d) => beside.has(d))
  }

  /**
   * A command starts: the save's look lists each folder `starting` only
   * stat'd, so they are listed now, while it runs, not once it ended (200
   * projects: 7 ms).
   */
  commandStarted(): void {
    if (this.ahead.length === 0) return
    const ahead = this.ahead.splice(0)
    setImmediate(() => ahead.forEach(listAhead))
  }

  /** An output of task `id` changed before its save had it: the end sweep drops what was built on it. */
  lost(id: string, file: string): void {
    this.lostOutputs.set(id, file)
  }

  /** An entry saved here under `hash`: the end sweep may take it back. */
  saved(args: ExecuteArgs, hash: string): void {
    if (args.executor.capabilities?.remote !== true)
      this.savedHere.push({ args, hash, at: Date.now() })
  }

  /**
   * The first task under `args` (dependencies of dependencies too, through
   * groups) with an input written in contract since its key was settled, or
   * undefined. Each is stat'd only while a write may have reached it since
   * it was last found unmoved (`dirty`); the end sweep answers for writes out
   * of contract.
   */
  async moved(args: ExecuteArgs, saveLooks?: FileLooks): Promise<MovedInput | undefined> {
    // Each file stat'd once per save, not once per task reading it: on a
    // one-project chain every task is dirty again after each command, and
    // their shared inputs were lstat'd N times a save, N² a run. A ctime
    // read now stands for the whole sweep, so a task is dropped only when
    // nothing that may write its project opened since the sweep began.
    // The save's own looks, made since the command ended, answer here too: a
    // later write is in nothing it read.
    const from = saveLooks?.from ?? Date.now()
    let ctimeOf = ctimesOnce(this.root(), saveLooks)
    // Its folders likewise: every task of a one-project chain lists the same
    // `src/`. Both are read afresh once a window opens: its command may add
    // a file the next task's look must see.
    const looks = this.looksOf(args)
    let reads = dirReads(looks)
    let readsAt = this.opens
    // Per project for the sweep: from a fixed `from`, a window only ever
    // adds to the answer, and only by opening, which `opens` counts.
    const answers = new Map<string, boolean>()
    let answersAt = this.opens
    const reached = (windows: CommandWindows, dir: string): boolean => {
      if (answersAt !== this.opens) {
        answers.clear()
        answersAt = this.opens
      }
      let r = answers.get(dir)
      if (r === undefined)
        answers.set(dir, (r = windows.reachedSince(dir, from, Date.now(), this.readsWorkspace)))
      return r
    }
    // A window opened during an await marks tasks dirty after the walk: walk
    // again, as the live set's loop reached them. One still dirty since its
    // ask is not asked twice; one dropped and marked again is.
    const seen = this.seenBy.get(args.node.id)
    if (seen !== undefined) return { ...seen, ownWrite: false }
    const asked = new Set<string>()
    let walkedAt: number | undefined
    while (walkedAt !== this.opens) {
      walkedAt = this.opens
      for (const id of this.dirtyUnder(args.node)) {
        if (asked.has(id) || !this.isDirty(id)) continue
        asked.add(id)
        if (readsAt !== this.opens) {
          if (saveLooks === undefined) ctimeOf = ctimesOnce(this.root())
          reads = dirReads(looks)
          readsAt = this.opens
        }
        const found = await this.movedOne(id, args, ctimeOf, reads, reached)
        if (found !== undefined) return found
        if (!this.isDirty(id)) asked.delete(id)
      }
    }
    return undefined
  }

  private async movedOne(
    id: string,
    args: ExecuteArgs,
    ctimeOf: CtimeOf,
    reads: DirReads,
    reached: (windows: CommandWindows, dir: string) => boolean,
  ): Promise<MovedInput | undefined> {
    const k = this.keyed.get(id)!
    const node = k.args.node
    // A server's inputs are its live state, and a task with no inputs keys none.
    if (node.config.inputs === undefined) {
      this.drop(id)
      return undefined
    }
    const found = await movedInputOf(k, args, ctimeOf, reads)
    if (found !== undefined) return found
    if (k.heldOver !== undefined) {
      // Not dropped: the next dependant may be one that read it.
      if (!this.readBeside(k, args.node.id)) return undefined
      return { task: id, file: k.heldOver, sinceMs: k.atMs, ownWrite: false }
    }
    // Unmoved as of `from`, and nothing that may write there opened since,
    // the awaits included (a window opening then marked it before this
    // drop): the next write in contract opens a window, which marks it again.
    if (this.windows !== undefined && !reached(this.windows, node.projectDir)) this.drop(id)
    return undefined
  }

  /** The workspace, as the run of any keyed task names it. */
  private root(): string | undefined {
    for (const k of this.keyed.values()) return k.args.run.workspaceRoot
    return undefined
  }

  /** Task `id`'s input written since its key was taken, whoever wrote it. */
  async movedFor(id: string, args: ExecuteArgs): Promise<MovedInput | undefined> {
    const k = this.keyed.get(id)
    if (k === undefined || k.args.node.config.exec?.persistent !== undefined) return undefined
    const found = await movedInputOf(k, args, ctimesOnce(args.run.workspaceRoot))
    if (found !== undefined || !this.readBeside(k, args.node.id)) return found
    return { task: id, file: k.heldOver!, sinceMs: k.atMs, ownWrite: false }
  }

  /**
   * The first of `files` (workspace-relative) that a task under `node` (one
   * its key folds, directly or not) declares: an executor found it changed
   * where the command ran, and no key names those bytes.
   */
  declaredUnder(
    node: TaskNode,
    files: readonly string[],
    root: string,
  ): { task: string; file: string; output: boolean } | undefined {
    let found: { task: string; file: string; output: boolean } | undefined
    // What a task under it met where it ran counts too: `node` was built from that one's files.
    const every = new Set(files)
    if (this.elsewhere.size > 0)
      this.walkFolded([node], (i) => {
        const { id } = this.nodeAt[i]!
        if (id !== node.id) for (const f of this.notLaidOver(node, id, root)) every.add(f)
      })
    if (every.size === 0) return undefined
    this.walkFolded([node], (i) => {
      const { id, config, projectDir } = this.nodeAt[i]!
      // A server's inputs too: the key folds them, and its reader read what it served.
      if (found !== undefined || id === node.id) return
      const own = outputMatcher(config.outputs?.files ?? [])
      const ws = outputMatcher(config.outputs?.workspaceFiles ?? [])
      const dir = relPosix(root, projectDir)
      for (const file of every) {
        const rel = relPosix(projectDir, path.join(root, file))
        const inside = rel.startsWith('../') ? null : rel
        const output = (inside !== null && own(inside)) || ws(file)
        if (output || declaresInput(config, inside, file, false, true, dir)) {
          found = { task: id, file, output }
          return
        }
      }
    })
    return found
  }

  /**
   * Task `node`, run on another machine, changed `files` there. They are no
   * outputs of it, so they did not come back: this disk holds the old ones.
   */
  changedElsewhere(
    node: TaskNode,
    files: readonly string[],
    links?: ReadonlyMap<string, string>,
  ): void {
    this.elsewhere.set(node.id, new Set(namesThroughLinks(files, links)))
    this.links = links
  }

  /**
   * Whether a key of `node` taken from this disk names other bytes than its
   * command reads: a task it depends on changed a file it declares on another
   * machine, or a key it folds is such a one. An uncached generator that
   * rewrote a committed file on a worker had its reader hit the last commit's
   * build.
   */
  keyedElsewhere(node: TaskNode, folded: () => readonly TaskOutcome[], root: string): boolean {
    if (this.elsewhere.size === 0) return false
    if (this.misnamed.has(node.id)) return true
    const found =
      folded().some((u) => this.misnamed.has(u.node.id)) ||
      this.readsElsewhere(node, relPosix(root, node.projectDir), root)
    if (found) this.misnamed.add(node.id)
    return found
  }

  private readsElsewhere(node: TaskNode, dir: string, root: string): boolean {
    const declares = (file: string): boolean => {
      const rel = relPosix(node.projectDir, path.join(root, file))
      return declaresInput(node.config, rel.startsWith('../') ? null : rel, file, false, true, dir)
    }
    const under = this.allUnder(node.id)
    for (const [id, files] of this.elsewhere)
      if (
        under.has(id) &&
        [...files].some(declares) &&
        this.notLaidOver(node, id, root).some(declares)
      )
        return true
    return false
  }

  /**
   * Of the files `by` changed on another machine, those `node` reads as `by`
   * left them. The rest are outputs of a cached task between the two: that one
   * wrote or laid them after, and its bytes came back here. A formatter over an
   * uncached generator's committed files had all above it run again on every
   * run. Below that task, any one said to have changed the file will do: two
   * that ran there side by side are each said to have changed the other's.
   */
  private notLaidOver(node: TaskNode, by: string, root: string): string[] {
    const files = [...(this.elsewhere.get(by) ?? [])]
    if (files.length === 0) return files
    const under = this.allUnder(node.id)
    // A change made after the task that writes the file is no older than its bytes.
    const before = this.allUnder(by)
    const laid = new Set<string>()
    for (const id of under) {
      const n = this.nodes.get(id)
      if (n === undefined || id === by || before.has(id) || n.config.cache !== true) continue
      const own = outputMatcher(n.config.outputs?.files ?? [])
      const ws = outputMatcher(n.config.outputs?.workspaceFiles ?? [])
      const its = files.filter((f) => {
        const rel = relPosix(n.projectDir, path.join(root, f))
        return !laid.has(f) && ((!rel.startsWith('../') && own(rel)) || ws(f))
      })
      if (its.length === 0) continue
      const changers = [...this.allUnder(id)].flatMap((d) => this.elsewhere.get(d) ?? [])
      for (const f of its) if (changers.some((c) => c.has(f))) laid.add(f)
    }
    // Its outputs name the file where it lies; `files` also as links name it.
    const names = new Set(namesThroughLinks([...laid], this.links))
    return files.filter((f) => !names.has(f))
  }

  /** Every task `id` waits for, directly or not. */
  private allUnder(id: string): ReadonlySet<string> {
    const seen = new Set(this.nodes.get(id)?.deps)
    for (const d of seen) for (const u of this.nodes.get(d)?.deps ?? []) seen.add(u)
    return seen
  }

  /** A task that keeps its outputs was restored, its files dated after its key was taken. */
  restoredLate(args: ExecuteArgs): void {
    this.lateKeepers.add(args.node.id)
  }

  /**
   * Once the graph is done: the tasks run or restored here that keep their
   * outputs (`outputs.clean: false`) with an input of theirs, or of a task
   * their key folds, written since the keys were taken. A restore dated its
   * files after the write. A dependant's command may have rebuilt such a task's outputs
   * (`tsc -b` builds the projects it references) from the bytes before the
   * write, dated after it. Each file stat'd once a run, not once a dependant,
   * and only under a command that ran: a run of hits stats none.
   */
  async movedKeepers(): Promise<ExecuteArgs[]> {
    if (this.ranHere.length === 0 && this.lateKeepers.size === 0) return []
    // One walk from every command that ran: a node reached once is not walked again.
    const walk = this.walkFolded(this.ranHere, () => {})
    // Taken before the first await: a walk during it reuses the marks.
    const kept = [...this.keepers].flatMap((id) => {
      const i = this.index.get(id)
      if (!this.lateKeepers.has(id) && (i === undefined || this.marks[i] !== walk)) return []
      const { args } = this.keyed.get(id)!
      return args.executor.capabilities?.remote === true ? [] : [args]
    })
    const under = new Set(kept.map((args) => this.index.get(args.node.id)!))
    this.walkFolded(
      kept.map((args) => args.node),
      (i) => under.add(i),
    )
    const moved = new Set<number>()
    for (const i of under) {
      const { id, config } = this.nodeAt[i]!
      const k = this.keyed.get(id)
      if (k === undefined || config.inputs === undefined || config.exec?.persistent !== undefined)
        continue
      const sweep = movedSince(k, k.args, ctimesOnce(k.args.run.workspaceRoot))
      if ((typeof sweep === 'object' ? await sweep : sweep) !== undefined) moved.add(i)
      else if (k.heldOver !== undefined && this.besideWriters(k).size > 0) moved.add(i)
    }
    if (moved.size === 0) return []
    return kept.filter(({ node }) => {
      let found = moved.has(this.index.get(node.id)!)
      this.walkFolded([node], (i) => (found ||= moved.has(i)))
      return found
    })
  }

  /**
   * Once the graph is done: every input under an entry this run saved, each
   * file stat'd once, and each entry over one written after its task's key
   * was taken removed again. Writes in contract were judged at each save;
   * this catches the rest (a task writing into another project, an editor).
   * Returns the tasks whose entries it removed: the footer counts them as
   * not saved.
   */
  async sweep(
    run: RunContext,
    log: Logger,
    probesMoved?: ProbesMoved,
    outcomes?: ReadonlyMap<string, TaskOutcome>,
  ): Promise<ReadonlySet<string>> {
    const removed = new Set<string>()
    if (this.savedHere.length === 0) return removed
    const discard = run.cache.discard
    if (discard === undefined) return removed
    // A claimed file (a lockfile) a writer outside the run rewrote: every key
    // here folded its old bytes, and any command since may have read the new
    // install. Its time is unknown, so no entry this run saved stands.
    const watch = run.fingerprintWatch
    const claimed =
      watch?.movedOutside() ??
      (await watch?.movedExtrasBut(
        (file, ctimeMs) =>
          run.commandWindows?.writerDuring('', file, ctimeMs, ctimeMs) !== undefined,
        run.gitFilesCache?.switchedSince(run.runStartedAtMs, run.workspaceRoot),
      ))
    if (claimed !== undefined) {
      for (const { args, hash } of this.savedHere) {
        await discard.call(run.cache, hash).then(
          () => removed.add(args.node.id),
          () => {},
        )
      }
      warnOf(log)(
        `[vx] \`${claimed.join('`, `')}\` changed during the run, which a plugin puts into every key` +
          ` — the results stand, but the ${this.savedHere.length} entries this run saved are dropped:` +
          ` their keys do not name the install they were built against`,
      )
      return removed
    }
    // A dependency folder a task of the run built, read by one whose key took
    // its files because it does not depend on that task.
    const gone = new Set<string>()
    const rebuilt = (await watch?.movedBuilt(this.savedHere.map(({ args }) => args.node))) ?? []
    if (rebuilt.length > 0) {
      const over = this.builtOver(rebuilt)
      for (const id of rebuilt) over.set(id, id)
      const ids: string[] = []
      for (const { args, hash } of this.savedHere) {
        if (!over.has(args.node.id)) continue
        gone.add(hash)
        ids.push(args.node.id)
        await discard.call(run.cache, hash).then(
          () => removed.add(args.node.id),
          () => {},
        )
      }
      warnOf(log)(
        `[vx] a dependency folder another task builds changed during the run` +
          ` — the results stand, but the entries of ${firstThree(ids)} are dropped: their keys do not name the files they were built against`,
      )
    }
    const end = span('upstream inputs sweep')
    const under = this.closureOf(this.savedHere, (node) => this.folded(node))
    // A probe's answer is taken once a run: one that moves by the end (a tool
    // upgraded from another terminal) may have built any entry whose key
    // took the old answer, its own or a folded task's.
    if (probesMoved !== undefined) {
      const askers = new Set(under)
      for (const { args } of this.savedHere) askers.add(args.node.id)
      const probed = await probesMoved(askers)
      if (probed.size > 0) {
        const over = this.builtOver(probed.keys())
        const by = new Map<string, string[]>()
        for (const { args, hash } of this.savedHere) {
          const id = args.node.id
          const hit = probed.has(id) ? id : over.get(id)
          if (hit === undefined || gone.has(hash)) continue
          gone.add(hash)
          await discard.call(run.cache, hash).then(
            () => removed.add(id),
            () => {},
          )
          const command = probed.get(hit)!
          const list = by.get(command)
          if (list === undefined) by.set(command, [id])
          else list.push(id)
        }
        for (const [command, ids] of by) {
          warnOf(log)(
            `[vx] the probe \`${command}\` answered otherwise at the run's end than when keys were taken` +
              ` — the results stand, but the entries of ${firstThree(ids)} are dropped: their keys do not name what they were built with`,
          )
        }
      }
    }
    // Git brought other files and took them back while the command ran: the
    // probe answers as before, the tool the command ran may have been another.
    const away = this.askedWhileAway(run, this.savedHere)
    if (away.size > 0) {
      const over = this.builtOver(away)
      const ids: string[] = []
      for (const { args, hash } of this.savedHere) {
        const { id } = args.node
        if ((!away.has(id) && !over.has(id)) || gone.has(hash)) continue
        gone.add(hash)
        ids.push(id)
        await discard.call(run.cache, hash).then(
          () => removed.add(id),
          () => {},
        )
      }
      if (ids.length > 0)
        warnOf(log)(
          `[vx] git changed the files of the checkout and changed them back during the run` +
            ` — the results stand, but the entries of ${firstThree(ids)} are dropped: a tool version` +
            ` their keys hold may have been another meanwhile`,
        )
    }
    const swept: Keyed[] = []
    for (const id of under) {
      const k = this.keyed.get(id)
      const node = this.nodes.get(id)
      if (k === undefined || node === undefined) continue
      if (node.config.inputs === undefined) continue
      swept.push(k)
    }
    // Each file once, on this thread: the thread pool took as long for three
    // times the CPU (32,000 files: 39 ms here, 45 there).
    const ctimeOf = ctimesOnce(this.root())
    const reads = dirReads(new SharedLooks(() => false))
    const moved = new Map<string, { file: string; sinceMs: number }>()
    const held: Keyed[] = []
    for (const k of swept) {
      const id = k.args.node.id
      const sweep = movedSince(k, k.args, ctimeOf, reads)
      const file = typeof sweep === 'object' ? await sweep : sweep
      if (file !== undefined) moved.set(id, { file, sinceMs: k.atMs })
      else if (k.heldOver !== undefined) held.push(k)
    }
    const late = new Set<string>()
    const looks = new SharedLooks(() => false)
    for (const saved of this.savedHere) {
      const { id } = saved.args.node
      const file = moved.has(id) ? undefined : this.addedLate(saved, looks, reads)
      if (file === undefined) continue
      late.add(id)
      moved.set(id, { file, sinceMs: this.keyed.get(id)?.atMs ?? this.keysFromMs })
    }
    end()
    if (outcomes !== undefined) await this.sweepOutputs(run, log, outcomes, gone, removed)
    const over = this.builtOver(moved.keys())
    // One that read a file while it was rewritten, with what is built on it.
    for (const k of held) {
      const beside = this.besideWriters(k)
      if (beside.size === 0) continue
      const task = k.args.node.id
      if (!moved.has(task)) moved.set(task, { file: k.heldOver!, sinceMs: k.atMs })
      for (const id of [...beside, ...this.builtOver(beside).keys()])
        if (!over.has(id)) over.set(id, task)
    }
    if (moved.size === 0) return removed
    const dropped = new Map<string, string[]>()
    for (const { args, hash } of this.savedHere) {
      if (gone.has(hash)) continue
      const hit = late.has(args.node.id) ? args.node.id : over.get(args.node.id)
      if (hit === undefined) continue
      await discard.call(run.cache, hash).then(
        () => removed.add(args.node.id),
        () => {},
      )
      const list = dropped.get(hit)
      if (list === undefined) dropped.set(hit, [args.node.id])
      else list.push(args.node.id)
    }
    for (const [task, ids] of dropped) {
      const { file, sinceMs } = moved.get(task)!
      const rel = printable(relPosix(run.workspaceRoot, file))
      const by = run.commandWindows?.writerDuring(task, file, sinceMs, writtenBy(file))
      warnOf(log)(
        `[vx] \`${rel}\`, an input of ${task}, changed after that task's key was taken` +
          (by === undefined ? '' : ` while ${by} ran`) +
          ` — the results stand, but the entries of ${firstThree(ids)} are dropped: their keys do not name the bytes they were built from` +
          (ownOutputHint(file, `${task}'s`) ?? ''),
      )
    }
    return removed
  }

  /**
   * The outputs under each entry this run saved, however deep and through
   * servers, looked at once: a save checks its direct dependencies' only,
   * and a bundler reads what those import. One that moved since its task left
   * it drops the entries built above that task, but for one with a task
   * under it that may have written it then (a step that rewrites a build's
   * files before the rest of the graph reads them).
   */
  private async sweepOutputs(
    run: RunContext,
    log: Logger,
    outcomes: ReadonlyMap<string, TaskOutcome>,
    gone: Set<string>,
    removed: Set<string>,
  ): Promise<void> {
    const end = span('upstream outputs sweep')
    const moved = await this.movedOutputs(run, this.savedHere, (id) => outcomes.get(id))
    end()
    const said = new Map<string, { file: string; ids: string[]; by: string | undefined }>()
    for (const { id, file, at, beside: left } of moved) {
      const writers = this.writersOf(run, id, file, at)
      const above = this.above(id)
      const spared = new Set(writers.flatMap((w) => [...this.above(w)]))
      for (const { args, hash, at: savedAt } of this.savedHere) {
        const saved = args.node.id
        if (gone.has(hash) || !above.has(saved) || spared.has(saved)) continue
        // Another adder's, left there from a run before: no output of `id`.
        if (left === true && args.node.addsToOutputsOf?.includes(id) === true) continue
        // Only a task that started after its save can have written it: it read the file as it was.
        if (at > savedAt && writers.length > 0) {
          const beside = run.commandWindows!.writersDuring(file, savedAt, savedAt)
          if (!writers.some((w) => beside.includes(w))) continue
        }
        // Its own rewrite of a file it declares too: its entry holds the bytes.
        if (writers.includes(saved) && args.node.addsToOutputsOf?.includes(id) === true) continue
        gone.add(hash)
        await run.cache.discard!(hash).then(
          () => removed.add(saved),
          () => {},
        )
        const note = said.get(id)
        if (note === undefined) said.set(id, { file, ids: [saved], by: writers[0] })
        else note.ids.push(saved)
      }
    }
    for (const [id, { file, ids, by }] of said)
      warnOf(log)(
        `[vx] \`${printable(relPosix(run.workspaceRoot, file))}\`, an output of ${id}, changed after ${id} left it` +
          (by === undefined ? '' : ` while ${by} ran`) +
          ` — the results stand, but the entries of ${firstThree(ids)} are dropped: their keys do not name the bytes they were built from`,
      )
  }

  /** The tasks whose command may have written `file`, an output of `id`, at `at`. */
  private writersOf(run: RunContext, id: string, file: string, at: number): string[] {
    return (run.commandWindows?.writersDuring(file, at, at + FS_CLOCK_TICK_MS) ?? []).filter(
      (w) =>
        this.nodes.get(w)?.config.exec?.persistent === undefined &&
        // Its own save found the change: not its command's, however close behind it.
        !(w === id && this.lostOutputs.has(id)),
    )
  }

  /**
   * Whether a task of the run may have added a file, there since `at`, to the
   * outputs of `node`: one that writes there, or one above it with no sandbox,
   * which may do so on every run (a type check that writes the types of the
   * projects it references, a server that writes a page on its first visit).
   */
  mayHaveAdded(run: RunContext, node: TaskNode): (file: string, at: number) => boolean {
    const above = this.above(node.id)
    const free = (id: string): boolean => {
      const n = this.nodes.get(id)
      return n !== undefined && above.has(id) && writesAnywhere(n)
    }
    const spans = run.commandWindows?.spansOf(free) ?? []
    const servers = [...this.nodes.values()].flatMap((n) => {
      if (n.config.exec?.persistent === undefined) return []
      const nested = run.outputDirsWalledIn?.(n.projectDir) ?? []
      const reach = commandWriteReach(n, run.workspaceRoot, nested)
      return [{ dir: n.projectDir, nested, all: reach === 'workspace' || free(n.id), reach }]
    })
    return (file, at) => {
      const to = at + racyWindowMs(at, FS_CLOCK_TICK_MS)
      return (
        spans.some((s) => s.from <= to && s.to >= at) ||
        servers.some(
          (s) =>
            s.all ||
            (s.reach === 'project' &&
              atOrUnder(file, s.dir) &&
              !s.nested.some((dir) => atOrUnder(file, dir))),
        ) ||
        (run.commandWindows?.writersDuring(file, at, to) ?? []).some(
          (w) => this.nodes.get(w)?.config.exec?.persistent === undefined,
        )
      )
    }
  }

  /** The first output of `id` swapped and put back since it ended, or file something outside the run added there. */
  private addedOutput(
    run: RunContext,
    id: string,
    rows: readonly OutputFileRow[],
    outcomeOf: (id: string) => TaskOutcome | undefined,
    folders: FolderOnce,
    /** How far the disk's clock is ahead of this process's. */
    aheadMs: number,
  ): { file: string; at: number } | undefined {
    const node = this.nodes.get(id)
    const endNs = outcomeOf(id)?.timing?.endNs
    if (node === undefined || endNs === undefined) return undefined
    const since = {
      root: run.workspaceRoot,
      clean: run.cleanOutputs,
      from: run.runStartedAtMs + Number(endNs) / 1e6,
      wall: true,
      nested: () => run.outputDirsWalledIn?.(node.projectDir) ?? [],
      folders,
    }
    // One a task of the run may have written spares what is above that task: a
    // stranger's file beside it is said first.
    let back: { file: string; at: number } | undefined
    for (const b of swappedSince(
      rows,
      node,
      since.root,
      doneAt(rows, since.from + aheadMs),
      folders,
    )) {
      const swap = { file: b.file, at: b.at - aheadMs }
      if (this.writersOf(run, id, swap.file, swap.at).length === 0) return swap
      back ??= swap
    }
    let own: ((file: string, at: number) => boolean) | undefined
    for (const added of outputsAdded(rows, node, since)) {
      own ??= this.mayHaveAdded(run, node)
      if (!own(added.file, added.at)) return added
    }
    return back
  }

  /**
   * The outputs under `saves` that are not as their task left them, a task's
   * first. `unread`: told each cached task whose files no row names yet.
   * Beside running tasks each look over 3,000 held the thread for 80 ms, with
   * every slot whose command ended meanwhile empty: hence `breath`.
   */
  private async movedOutputs(
    run: RunContext,
    saves: readonly Saved[],
    outcomeOf: (id: string) => TaskOutcome | undefined,
    unread?: (id: string) => void,
    breath?: () => Promise<void> | undefined,
  ): Promise<MovedOutputOf[]> {
    const moved: MovedOutputOf[] = []
    const asked: { id: string; hash: string; projectDir: string }[] = []
    for (const id of this.closureOf(saves, (node) => node.deps)) {
      const o = outcomeOf(id)
      // Left on another machine: nothing of it here to read.
      if (o?.hash === undefined || !isPassStatus(o.status) || o.cache?.deferred === true) continue
      asked.push({ id, hash: o.hash, projectDir: o.node.projectDir })
    }
    const { memo } = run.cache
    const folders = new FolderOnce(run.workspaceRoot)
    const aheadMs = asked.length > 0 ? diskAheadMs(run) : 0
    for (let i = 0; i < asked.length; i += OUTPUT_SWEEP_BATCH) {
      const batch = asked.slice(i, i + OUTPUT_SWEEP_BATCH)
      const stamped = new Map(batch.map((a) => [a.hash, memo.stampedRowsOf?.(a.hash)]))
      const read = memo.loadOutputFilesBatch(
        [...stamped].flatMap(([hash, rows]) => (rows === undefined ? [hash] : [])),
      )
      // On this thread: nothing else runs now, and the thread pool took as
      // long for twice the CPU (3,600 files: 9 ms).
      for (const { id, hash, projectDir } of batch) {
        const pause = breath?.()
        if (pause !== undefined) await pause
        const lost = this.lostOutputs.get(id)
        if (lost !== undefined) {
          moved.push({ id, file: lost, at: lstatNow(lost)?.ctimeMs ?? goneAt(lost) })
          continue
        }
        const known = stamped.get(hash) ?? read.get(hash)
        const cached = this.nodes.get(id)?.config.cache === true
        if (known === undefined && cached) unread?.(id)
        const rows = known ?? []
        let left = false
        for (const r of rows) {
          // Never stamped here: it ran elsewhere, or its stamp was no proof.
          if (r.path.endsWith('/') || (r.mode !== LINK_MODE && r.ino === undefined)) continue
          const abs = outputPath(r, projectDir, run.workspaceRoot)
          const st = lstatNow(abs)
          if (outputHeld(r, abs, st, rows)) continue
          // Rewritten in the very second a whole-second disk stamped it: no time says by whom.
          if (cached && inStampedSecond(r, st)) continue
          const at = st?.ctimeMs ?? goneAt(abs)
          if (addedBefore(run, id)?.has(abs) === true) {
            // One is enough; the task's own file may have moved too.
            if (!left) moved.push({ id, file: abs, at, beside: true })
            left = true
            continue
          }
          moved.push({ id, file: abs, at })
          break
        }
        const added = this.addedOutput(run, id, rows, outcomeOf, folders, aheadMs)
        if (added !== undefined) moved.push({ id, ...added })
      }
    }
    return moved
  }

  /** Every task under `saves`, transitively by `next`. */
  private closureOf(
    saves: readonly Saved[],
    next: (node: TaskNode) => readonly string[],
  ): Set<string> {
    const under = new Set<string>()
    const stack = saves.flatMap(({ args }) => next(args.node))
    while (stack.length > 0) {
      const id = stack.pop()!
      if (under.has(id)) continue
      under.add(id)
      const node = this.nodes.get(id)
      if (node !== undefined) stack.push(...next(node))
    }
    return under
  }

  /** The tasks of `saves` with a probe of their own that ran while git had other files there. */
  private askedWhileAway(run: RunContext, saves: readonly Saved[]): Set<string> {
    const asked = saves.filter((s) => asksProbe(s.args.node))
    const away =
      asked.length === 0
        ? undefined
        : run.gitFilesCache?.awaySince(run.runStartedAtMs, run.workspaceRoot)
    if (away === undefined) return new Set()
    return new Set(
      asked
        .filter(({ args, at }) => {
          const since = this.keyedMs(args.node.id)
          if (at < away.from || since > away.to) return false
          // A task before this one's key may have been the one that did it: a
          // `git reset --hard` has no known end.
          return run.gitFilesCache!.awayStill(since)
        })
        .map((s) => s.args.node.id),
    )
  }

  /** How long the looks of `unmoved` so far left the thread to others. */
  pausedMs = 0

  /** Beside the scheduler: a pause to take once the thread was held for `SETTLE_SLICE_MS`. */
  private breaths(): () => Promise<void> | undefined {
    let from = performance.now()
    return () => {
      const at = performance.now()
      if (at - from <= SETTLE_SLICE_MS) return undefined
      return new Promise((resolve) =>
        setImmediate(() => {
          from = performance.now()
          this.pausedMs += from - at
          resolve()
        }),
      )
    }
  }

  /**
   * Of the entries saved so far, `isIn` the store, those with nothing under
   * them written since their keys: what was built is built, so no later write
   * is in them, and the end sweep looks at the rest. Nothing is dropped or
   * said here: a write a running task makes may yet prove its own.
   */
  async unmoved(
    run: RunContext,
    isIn: (hash: string) => boolean,
    outcomeOf: (id: string) => TaskOutcome | undefined,
    /** Absent: an entry with a probe under it is left. */
    probesMoved?: ProbesMoved,
  ): Promise<string[]> {
    const saves = this.savedHere.filter((s) => isIn(s.hash))
    if (saves.length === 0) return []
    const watch = run.fingerprintWatch
    // Another branch's install, put back by now, is no proof either.
    if (watch !== undefined)
      watch.switched =
        run.gitFilesCache?.switchedSince(run.runStartedAtMs, run.workspaceRoot) === true
    if ((await watch?.holds()) === false) return []
    const under = this.closureOf(saves, (node) => this.folded(node))
    // A dependency folder a task built meanwhile, under a key that took its old files.
    const left = new Set(await run.fingerprintWatch?.movedBuilt(saves.map((s) => s.args.node)))
    const askers = new Set<string>()
    for (const id of [...under, ...saves.map((s) => s.args.node.id)]) {
      const node = this.nodes.get(id)
      if (node !== undefined && asksProbe(node)) askers.add(id)
    }
    if (askers.size > 0)
      for (const id of (await probesMoved?.(askers))?.keys() ?? askers) left.add(id)
    for (const id of this.askedWhileAway(run, saves)) left.add(id)
    const ctimeOf = ctimesOnce(this.root())
    const reads = dirReads(new SharedLooks(() => false))
    const breath = this.breaths()
    for (const id of under) {
      const k = this.keyed.get(id)
      if (k === undefined || k.args.node.config.inputs === undefined || left.has(id)) continue
      const sweep = movedSince(k, k.args, ctimeOf, reads)
      if ((typeof sweep === 'object' ? await sweep : sweep) !== undefined) left.add(id)
      else if (k.heldOver !== undefined && this.besideWriters(k).size > 0) left.add(id)
      const pause = breath()
      if (pause !== undefined) await pause
    }
    // Its own: these ask of a folder that just moved too, which no look above did.
    const looks = new SharedLooks(() => false)
    // A file may have come and gone, and git, which took it, says so only once
    // it is done: the end look asks then.
    for (const saved of saves)
      if (this.addedLate(saved, looks, reads, true) !== undefined) left.add(saved.args.node.id)
    const over = left.size === 0 ? undefined : this.builtOver(left)
    const above = new Set<string>()
    const unread = (id: string): void => this.above(id).forEach((up) => above.add(up))
    for (const { id } of await this.movedOutputs(run, saves, outcomeOf, unread, breath)) unread(id)
    return saves.flatMap(({ args: { node }, hash }) =>
      left.has(node.id) || over?.has(node.id) === true || above.has(node.id) ? [] : [hash],
    )
  }

  /** Whether a save here still waits for its look. */
  get hasSaves(): boolean {
    return this.savedHere.length > 0
  }

  /** These need no look at the end (`unmoved`). */
  settled(hashes: readonly string[]): void {
    const done = new Set(hashes)
    this.savedHere = this.savedHere.filter((s) => {
      if (!done.has(s.hash)) return true
      this.leftToEnd.delete(s.args.node.id)
      return false
    })
  }

  private get dependantsOf(): ReadonlyMap<string, readonly string[]> {
    if (this.dependants === undefined) {
      this.dependants = new Map()
      for (const node of this.nodes.values())
        for (const d of node.deps) {
          const by = this.dependants.get(d)
          if (by === undefined) this.dependants.set(d, [node.id])
          else by.push(node.id)
        }
    }
    return this.dependants
  }

  /**
   * Whether a cached task needs `id`, through others too, and not `than`, which adds to its
   * outputs: it may run beside that one. The steps between the two run before `than`.
   */
  neededWithout(id: string, than: string): boolean {
    if (!this.underCached.has(id)) return false
    const later = this.nodes.get(than)
    const under = new Set(later?.deps)
    // Its own project's alone: the whole graph below each step grew with the square of the packages.
    for (const d of under) {
      const node = this.nodes.get(d)
      if (node?.projectDir === later?.projectDir) for (const u of node?.deps ?? []) under.add(u)
    }
    const seen = new Set(this.dependantsOf.get(id))
    for (const by of seen) {
      const node = this.nodes.get(by)
      if (node === undefined || by === than || node.deps.includes(than)) continue
      if (node.config.cache === true && !under.has(by)) return true
      if (this.underCached.has(by)) for (const up of this.dependantsOf.get(by) ?? []) seen.add(up)
    }
    return false
  }

  /** The tasks some cached task needs, transitively: found once, for `neededWithout` asks per step. */
  private get underCached(): ReadonlySet<string> {
    if (this.needed === undefined) {
      this.needed = new Set()
      for (const node of this.nodes.values())
        if (node.config.cache === true) for (const d of node.deps) this.needed.add(d)
      for (const id of this.needed)
        for (const d of this.nodes.get(id)?.deps ?? []) this.needed.add(d)
    }
    return this.needed
  }
  private needed: Set<string> | undefined

  /** Every task that depends on `id`, transitively. */
  private above(id: string): ReadonlySet<string> {
    const seen = new Set<string>()
    const stack = [id]
    while (stack.length > 0)
      for (const up of this.dependantsOf.get(stack.pop()!) ?? [])
        if (!seen.has(up)) {
          seen.add(up)
          stack.push(up)
        }
    return seen
  }
  private dependants: Map<string, string[]> | undefined

  /**
   * Each task whose key folds one of `ids`, transitively, with the one that
   * reached it first: one walk up from them. A walk down from every saved
   * entry was tasks² (12 s at the end of an 8,000-task run).
   */
  private builtOver(ids: Iterable<string>): Map<string, string> {
    const foldedBy = new Map<string, string[]>()
    for (const node of this.nodes.values()) {
      for (const id of this.folded(node)) {
        const by = foldedBy.get(id)
        if (by === undefined) foldedBy.set(id, [node.id])
        else by.push(node.id)
      }
    }
    const over = new Map<string, string>()
    const queue: [id: string, from: string][] = [...ids].map((id) => [id, id])
    for (let i = 0; i < queue.length; i++) {
      const [id, from] = queue[i]!
      for (const up of foldedBy.get(id) ?? []) {
        if (over.has(up)) continue
        over.set(up, from)
        queue.push([up, from])
      }
    }
    return over
  }

  /** The tasks `node`'s key folds (`inputs.tasks`): one it does not fold answers for nothing in it. */
  private folded(node: TaskNode): readonly string[] {
    let ids = this.foldedIds.get(node.id)
    if (ids === undefined) {
      ids = foldedDeps(node, (id) => this.nodes.get(id)!).map((c) => c.node.id)
      this.foldedIds.set(node.id, ids)
    }
    return ids
  }

  private foldedByAny(): Set<string> {
    const ids = new Set<string>()
    // From the tasks with a command: a group saves nothing, so what it alone
    // folds no save asks about. One a task folds passes its members on.
    const stack = [...this.nodes.values()].filter((n) => !isGroupTask(n))
    while (stack.length > 0)
      for (const id of this.folded(stack.pop()!)) {
        if (ids.has(id)) continue
        ids.add(id)
        const node = this.nodes.get(id)
        if (node !== undefined && isGroupTask(node)) stack.push(node)
      }
    return ids
  }

  /**
   * The dirty tasks `node`'s key folds, transitively. Its own closure is
   * walked, not the run's dirty set: a scan of every dirty task on each
   * start and save was tasks² time (101,000 per-file tasks: past 11 min).
   * One with no inputs keys none, and may be left out.
   */
  private dirtyUnder(node: TaskNode): string[] {
    const found: string[] = []
    // A task folding one other has that one's closure under it: the tests,
    // the type check and the build of a package share one list.
    let ids = this.foldedOf(node)
    while (ids.length === 1) {
      const at = ids[0]!
      if (this.isDirtyAt(at)) found.push(this.nodeAt[at]!.id)
      ids = this.foldedIdx[at] ?? this.foldedOf(this.nodeAt[at]!)
    }
    if (ids.length === 0) return found
    const under = this.closureOver(ids)
    for (let k = 0; k < under.length; k++)
      if (this.isDirtyAt(under[k]!)) found.push(this.nodeAt[under[k]!]!.id)
    return found
  }

  /**
   * `ids` (a list of `foldedOf`) and what they fold, transitively, the nearest
   * first and only those with inputs: walked once while `CLOSURES_HELD` holds it.
   */
  private closureOver(ids: Int32Array): Int32Array {
    let under = this.closures.get(ids)
    // Asked last, dropped last.
    if (under !== undefined) this.closures.delete(ids)
    else {
      under = this.walkOver(ids)
      this.closuresHeld += under.length
      for (const [old, list] of this.closures) {
        if (this.closuresHeld <= CLOSURES_HELD) break
        this.closures.delete(old)
        this.closuresHeld -= list.length
      }
    }
    this.closures.set(ids, under)
    return under
  }
  private readonly closures = new Map<Int32Array, Int32Array>()
  private closuresHeld = 0

  private walkOver(ids: Int32Array): Int32Array {
    const walk = ++this.walks
    const marks = this.marks
    const queue = (this.queue ??= new Int32Array(this.nodeAt.length))
    let end = 0
    const add = (list: Int32Array): void => {
      for (let k = 0; k < list.length; k++) {
        const i = list[k]!
        if (marks[i] === walk) continue
        marks[i] = walk
        queue[end++] = i
      }
    }
    add(ids)
    let kept = 0
    for (let next = 0; next < end; next++) {
      const i = queue[next]!
      const node = this.nodeAt[i]!
      add(this.foldedIdx[i] ?? this.foldedOf(node))
      // Behind `next`: what was read already is written over.
      if (node.config.inputs !== undefined) queue[kept++] = i
    }
    return queue.slice(0, kept)
  }
  private queue: Int32Array | undefined

  /** Visit once each task the keys of `from` fold, transitively; returns the walk's mark. */
  private walkFolded(from: readonly TaskNode[], visit: (i: number) => void): number {
    const walk = ++this.walks
    const marks = this.marks
    const stack = from.map((node) => this.foldedOf(node))
    while (stack.length > 0) {
      const ids = stack.pop()!
      for (let k = 0; k < ids.length; k++) {
        const i = ids[k]!
        if (marks[i] === walk) continue
        marks[i] = walk
        visit(i)
        stack.push(this.foldedIdx[i] ?? this.foldedOf(this.nodeAt[i]!))
      }
    }
    return walk
  }

  private readonly lists = new Map<string, Int32Array>()

  /** The indices of the tasks `node`'s key folds directly, in this run's graph. */
  private foldedOf(node: TaskNode): Int32Array {
    const at = this.index.get(node.id)
    const known = at === undefined ? undefined : this.foldedIdx[at]
    if (known !== undefined) return known
    const found: number[] = []
    for (const id of this.folded(node)) {
      const i = this.index.get(id)
      if (i !== undefined) found.push(i)
    }
    let idx: Int32Array = Int32Array.from(found)
    if (found.length > 1) {
      // A group of dependencies and a task folding the same ones share one list.
      const name = found.join()
      const same = this.lists.get(name)
      if (same === undefined) this.lists.set(name, idx)
      else idx = same
    }
    if (at !== undefined) this.foldedIdx[at] = idx
    return idx
  }
}

/** Whether a key of `node` holds a command's answer. */
function asksProbe(node: TaskNode): boolean {
  const { inputs } = node.config
  return (inputs?.runtime?.length ?? 0) + (inputs?.workspaceRuntime?.length ?? 0) > 0
}

/** The most entries `closureOver` keeps (4 MiB): a list per task of a large run is tasks² memory. */
const CLOSURES_HELD = 1 << 20

/** How many tasks' outputs `sweepOutputs` looks at at once. */
const OUTPUT_SWEEP_BATCH = 256

/** How long `unmoved` holds the thread at once. */
const SETTLE_SLICE_MS = 4

/** When a file that is gone went: the nearest folder still there moved then. */
function goneAt(file: string): number {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const st = statOrAbsent(dir)
    if (st !== undefined || dir === path.dirname(dir)) return st?.ctimeMs ?? 0
  }
}

const clockDirOf = (run: RunContext): string => runClockDir(run.cacheDir, run.workspaceRoot)

/** How far the disk's clock is ahead of this process's (behind: negative), past a tick and what a coarse stamp hides. */
function diskAheadMs(run: RunContext): number {
  const { at, atMs } = bothClocksNow(clockDirOf(run))
  return Math.abs(at - atMs) > FS_CLOCK_TICK_MS + stampGrainMs(at) ? at - atMs : 0
}

async function movedInputOf(
  k: Keyed,
  dependant: ExecuteArgs,
  ctimeOf: CtimeOf,
  reads?: DirReads,
): Promise<MovedInput | undefined> {
  const sweep = movedSince(k, dependant, ctimeOf, reads)
  const file = typeof sweep === 'object' ? await sweep : sweep
  if (file === undefined) return undefined
  // `ownWrite`: an unchecked task's command may have rewritten a fact's
  // file, which its strategy (`bytesJudge`) would let pass. Not a file new
  // to its globs (`added`), or one judged with no facts: no strategy does.
  return {
    task: k.args.node.id,
    file,
    sinceMs: k.atMs,
    ownWrite:
      k.unchecked === true && k.facts !== undefined && !bytesJudge(k) && k.addedFile !== file,
  }
}

/** Undefined, or a promise of it, when nothing moved: most sweeps settle with no await. */
function movedSince(
  k: Keyed,
  dependant: ExecuteArgs,
  ctimeOf: CtimeOf,
  reads?: DirReads,
): string | undefined | Promise<string | undefined> {
  if (k.addedBefore !== undefined) return k.addedBefore
  const at = k.at
  // A write stamped in the tick `at` was read in may be the task's own last
  // one (tsdown's package.json): judged by its bytes. Any later one moved
  // the file whatever it holds.
  if (k.facts !== undefined) {
    // A file new to the task's globs since its key: its command, or a
    // dependant's that reads the task's inputs (a no-op task's), may have
    // read it (`cat src/*`), and no key folded it.
    if (!unwritten(k.facts, at, ctimeOf)) {
      const moved = movedInput(
        k.facts,
        dependant.run.cache,
        at,
        (file, ctimeMs) =>
          ctimeMs <= at ||
          (k.unchecked === true && bytesJudge(k) && ownRewrite(k, dependant, file, ctimeMs)),
        (file, ctimeMs) => ownRewrite(k, dependant, file, ctimeMs),
        dependant.run.workspaceRoot,
      )
      return moved instanceof Promise
        ? moved.then((f) => f ?? addedOf(k, k.added, reads))
        : (moved ?? addedOf(k, k.added, reads))
    }
    return addedOf(k, k.added, reads)
  }
  return movedFile(k, dependant, ctimeOf, reads)
}

/**
 * Whether an unchecked task's write since its key is judged by its bytes:
 * its own `inputs.stability`, as a saving task's re-check reads it. Under
 * `'immutable'` any write counts: an edit its command read and put back by
 * the end left the bytes the key folded, and a cached dependant saved the
 * edit's output under that key (a stale hit on every later run).
 */
const bytesJudge = (k: Keyed): boolean =>
  inputStabilityOf(k.args.node.config.inputs, k.args.run.inputStability).strategy !== 'immutable'

/**
 * Under a bytes judge, a write that left the key's bytes is the unchecked
 * task's own identical rewrite only if no other command that may write the
 * file ran between its key and that write, as its own re-check would judge
 * it (input-recheck.ts `ownRewrite`): one that did may have changed it and
 * put it back while the command read it.
 */
const ownRewrite = (k: Keyed, dependant: ExecuteArgs, file: string, ctimeMs: number): boolean =>
  dependant.run.commandWindows?.writerDuring(
    k.args.node.id,
    file,
    k.atMs,
    ctimeMs + racyWindowMs(ctimeMs, 0),
    dependant.node.id,
  ) === undefined

/**
 * Every fact's file written before both its digest was learned and `at`,
 * by its ctime alone: `movedInput` would hash none of them. One lstat each.
 */
function unwritten(facts: readonly InputFact[], at: number, ctimeOf: CtimeOf): boolean {
  noticeClockStep()
  for (const f of facts) {
    if (f.behind !== undefined) return false
    const ctimeMs = ctimeOf(f.path)
    if (ctimeMs === undefined) {
      if (f.digest === ABSENT_INPUT) continue
      return false
    }
    if (f.digest === ABSENT_INPUT) return false
    const grainMs = stampGrainMs(ctimeMs)
    if (ctimeMs >= at - grainMs || ctimeMs >= f.since - racyWindowMs(ctimeMs, FILE_HASH_RACY_MS))
      return false
  }
  return true
}

async function movedFile(
  k: Keyed,
  dependant: ExecuteArgs,
  ctimeOf: CtimeOf,
  reads?: DirReads,
): Promise<string | undefined> {
  const { cache, gitFilesCache } = dependant.run
  // A tracked file's key folds the OID git vouched for when its enumeration
  // began, before the key was taken: a write since then (an editor's save,
  // a `setup` hook) moved it. A task that ran and re-checked answers from its command's end.
  const indexedAtMs = gitFilesCache?.enumeratedAtMs
  const at =
    (k.ran !== true || k.unchecked === true) && indexedAtMs !== undefined && indexedAtMs < k.atMs
      ? k.at - (k.atMs - indexedAtMs)
      : k.at
  k.files ??= ownInputs(k.args, k.atMs)
  const own = await k.files
  const { files, added } = own
  const { projectDir } = k.args.node
  // Asked once, not once a file; again after an await, when a task may have dropped some.
  let oids: ReadonlyMap<string, string> | undefined
  let rootOids: ReadonlyMap<string, string> | undefined
  const askOids = (): void => {
    oids = gitFilesCache?.oidsFor(projectDir)
    rootOids = gitFilesCache?.oidsFor(dependant.run.workspaceRoot)
  }
  askOids()
  const oidOf = (f: string): string | undefined => oids?.get(f) ?? rootOids?.get(f)
  const listed = (f: string): boolean => oidOf(f) !== undefined
  // An output the run wrote (a codegen's `gen/` restored, a save's
  // files), after the listing and before the key: its mark took the run's
  // identity of it, so the key read it. Judged from the listing, every
  // dependant's save was withheld; judged from the mark instead, read on
  // the file system's clock within its tick (a write that close after the
  // mark passes). A mark before the write (a clean) reads the write as moved.
  const readFrom = (f: string): number => {
    if (at >= k.at || indexedAtMs === undefined) return at
    const wrote = gitFilesCache?.writtenAtMs(f)
    if (wrote === undefined || wrote <= indexedAtMs || wrote > k.atMs) return at
    return Math.min(k.at, Math.max(at, k.at - (k.atMs - wrote) + FS_CLOCK_TICK_MS))
  }
  // A real path as the run spells it, where the workspace is itself behind a link.
  let realRoot: string | undefined
  const asRun = (real: string): string => {
    const { workspaceRoot } = dependant.run
    realRoot ??= toRealPath(workspaceRoot)
    return realRoot === workspaceRoot
      ? real
      : path.join(workspaceRoot, path.relative(realRoot, real))
  }
  const readBehind = (real: string): number => readFrom(asRun(real))
  // Once a task that declares no outputs ran in the project, its files were
  // listed anew and read by content: judged since then. Not a root file, whose
  // listing may have stayed.
  const relisted =
    k.listedMs !== undefined && indexedAtMs !== undefined && k.listedMs > indexedAtMs
      ? Math.min(k.at, k.at - (k.atMs - k.listedMs) + FS_CLOCK_TICK_MS)
      : at
  for (const f of files) {
    let from = Math.max(
      listed(f) ? at : readFrom(f),
      f.startsWith(projectDir + path.sep) ? relisted : at,
    )
    const ctimeMs = ctimeOf(f)
    // Read through a link to its folder, the run marked it under its own name.
    if (ctimeMs !== undefined && ctimeMs > from && !listed(f))
      from = Math.max(from, readBehind(toRealPath(f)))
    if (ctimeMs === undefined) {
      // Gone: since `from` only if its directory changed since.
      if (changedAfter(path.dirname(f), from)) return f
      continue
    }
    // A link's time is its target's too, which is judged behind it.
    if (ctimeMs > from && !((lstatNow(f)?.ctimeMs ?? Infinity) <= from && isLink(f))) {
      const was = k.rewritten?.findLast((r) => r.at === k.at && r.digests.has(f))?.digests.get(f)
      if (was === undefined || (await cache.memo.hashFile(f).catch(() => undefined)) !== was)
        return f
      askOids()
      k.heldOver = f
      continue
    }
    // Git's list says what is a link: only a file it has no id for is asked.
    if (oidOf(f)?.startsWith('120000:') ?? (ctimeOf.isLink ?? isLink)(f)) {
      const { id } = k.args.node
      const laid = (dir: string, ms: number): boolean =>
        k.args.run.commandWindows?.writerDuring(
          id,
          path.join(asRun(dir), '_'),
          // vx dates the outputs once the command is over; a coarse clock lags its start.
          ms - 1000,
          ms + FS_CLOCK_TICK_MS,
        ) !== undefined
      if (await behindSince(f, id, from, reads, readBehind, laid)) return f
      askOids()
    }
    if (ctimeMs < from - stampGrainMs(ctimeMs)) continue
    // Its tick: the identity the run learned for it, if it learned one.
    const known = oidOf(f) ?? gitFilesCache?.identityOf(f)
    if (known === undefined) continue
    if ((await cache.memo.hashFile(f).catch(() => undefined)) !== known) return f
    askOids()
  }
  return goneSinceKey(k, own, ctimeOf, at) ?? addedOf(k, added, reads)
}

/**
 * An input file the key's snapshot listed that is gone now, where the
 * listing came from a later snapshot (`keySnapshotOf`): its tree, taken
 * after a branch switch deleted the file, never names it. Listed from the
 * key's own snapshot, a file git's status saw on disk that the listing
 * found absent (`missing`), unless the key's own listing found it absent
 * too: a key folded from its memo listed nothing.
 */
function goneSinceKey(
  k: Keyed,
  listed: OwnInputs,
  ctimeOf: CtimeOf,
  at: number,
): string | undefined {
  for (const l of listed.listings) {
    const was = keySnapshotOf(k.args.node, l.root)
    if (was === undefined) continue
    if (was === l.listed) {
      for (const abs of l.missing ?? [])
        if (
          listed.output?.(abs) !== true &&
          !keyFoundAbsent(k.args.node, abs) &&
          ctimeOf(abs) === undefined
        )
          return abs
      continue
    }
    // The diff is walked once per listing and key snapshot: each later save
    // stats only the paths it found.
    let seen = (k.gone ??= new WeakMap()).get(l)
    if (seen === undefined || seen.was !== was) {
      const now = nameSet(l.listed)
      const base = l.root.endsWith(path.sep) ? l.root : l.root + path.sep
      const here = new Set(listed.files)
      const paths: string[] = []
      for (const rel of was) {
        const abs = base + rel
        // Before the globs: nearly every one, for each task a save asks about.
        if (now.has(rel) && here.has(abs)) continue
        if (l.nested(rel) || !l.isInput(rel)) continue
        if (listed.output?.(abs) === true) continue
        // Git lists a tracked file that is gone from disk: gone since the key
        // only if its folder changed since (as `movedFile` asks), and not when it
        // was gone before the run: a generator writing beside it moves the folder too.
        if (
          !now.has(rel) ||
          (!here.has(abs) &&
            k.args.run.gitFilesCache?.goneAtSnapshot(abs) !== true &&
            changedAfter(path.dirname(abs), at))
        )
          paths.push(abs)
      }
      k.gone.set(l, (seen = { was, paths }))
    }
    for (const abs of seen.paths) if (ctimeOf(abs) === undefined) return abs
  }
  return undefined
}

const nameSets = new WeakMap<readonly string[], ReadonlySet<string>>()

/** The names of a listing as a set, once for the listings of the same names. */
function nameSet(listed: readonly string[]): ReadonlySet<string> {
  const names = sameNames(listed)
  let set = nameSets.get(names)
  if (set === undefined) nameSets.set(names, (set = new Set(names)))
  return set
}

/** `look` for `k`'s added file, through what `reads` shares. */
function lookFor(
  k: Keyed,
  reads: DirReads | undefined,
  look: () => string | undefined,
): string | undefined {
  if (reads?.looks === undefined) return withDirReads(reads, look)
  const { projectDir } = k.args.node
  return throughLooks(reads.looks, projectDir, () => withDirReads(reads, look)).found
}

/**
 * A file new to the task's globs since its listing, remembered as `k.addedFile`.
 * A listing that fails (git cannot answer) counts as moved: the save is withheld.
 */
function addedOf(k: Keyed, added = k.added, reads?: DirReads): string | undefined {
  if (added === undefined) return undefined
  // One found before and still there answers again: each task above it asks, and
  // a listing apiece was tasks squared in `git ls-files`.
  if (
    k.addedFile !== undefined &&
    k.addedFile !== k.args.node.projectDir &&
    lstatOrAbsent(k.addedFile) !== undefined
  )
    return k.addedFile
  let f: string | undefined
  try {
    f = lookFor(k, reads, () => added())
  } catch {
    f = k.args.node.projectDir
  }
  if (f !== undefined) k.addedFile = f
  return f
}

/**
 * Whether a file behind the link `f`, or a link on the way to it, was written
 * after `at`: neither moves the ctime of `f` or of the folder it leads to.
 * `readFrom`: for a file the run wrote before the key, when the key read it.
 * `laid`: whether a task of the run may have written in a folder then.
 */
async function behindSince(
  f: string,
  taskId: string,
  at: number,
  reads?: DirReads,
  readFrom?: (file: string) => number,
  laid?: (dir: string, ms: number) => boolean,
): Promise<boolean> {
  // A folder many packages link to is walked once a sweep, for every task: a
  // newer write there may be a task's own output, so only then its own walk.
  if (reads !== undefined) {
    let target
    try {
      target = path.resolve(path.dirname(f), readlinkSync(f))
    } catch {
      return true
    }
    let newest = reads.behind.get(target)
    if (newest === undefined) reads.behind.set(target, (newest = newestBehind(f)))
    if ((await newest) <= at) return false
  }
  // Judged file by file: a generator's file behind the link was read as it left
  // it, one beside it that a person saved was not.
  const since =
    readFrom === undefined ? undefined : (p: string, ms: number) => (ms > readFrom(p) ? ms : 0)
  return (await newestBehind(f, taskId, since, laid)) > at
}

/** An output of task `id` that is not as it left it, written `at`. */
interface MovedOutputOf {
  readonly id: string
  readonly file: string
  readonly at: number
  /** A later task's, left from a run before (`addedBefore`). */
  readonly beside?: boolean
}

/** `lstatSync`, or undefined where it cannot be asked. */
function lstatNow(p: string): Stats | undefined {
  try {
    return lstatSync(p)
  } catch {
    return undefined
  }
}

const isLink = (p: string): boolean => lstatNow(p)?.isSymbolicLink() === true

/**
 * The newest write at a file or link behind the link `f`; `taskId`'s own
 * outputs are left out. `judged`: what each write counts as.
 */
async function newestBehind(
  f: string,
  taskId?: string,
  judged: (file: string, ms: number) => number = (_, ms) => ms,
  laid?: (dir: string, ms: number) => boolean,
): Promise<number> {
  const reached: Reached = new Map()
  // The walk alone: a link is told by its mode, and no bytes are read.
  await behindLink(
    f,
    async (p, seen) => {
      const st = lstatNow(p)
      if (st !== undefined) seen?.(st.ctimeMs, st.dev)
      return st?.isSymbolicLink() === true ? '120000:' : ''
    },
    taskId,
    reached,
  )
  let newest = 0
  for (const [p, { ctimeMs }] of reached) newest = Math.max(newest, judged(p, ctimeMs))
  // A file removed: its folder's own time.
  if (statOrAbsent(f)?.isDirectory() !== true) return newest
  // Made anew by the run, a file moves it as well.
  const dirs = new Map<string, number>()
  const own = toRealPath(f)
  // One that holds folders alone is judged by what lies below it.
  if (![...reached.keys()].some((p) => path.dirname(p) === own)) {
    const ms = statOrAbsent(own)?.ctimeMs ?? Infinity
    const below = [...reached.keys()].some((p) => p.startsWith(own + path.sep))
    // Nothing there but what a folded task declares, laid when it ran: its key says it.
    if (below || laid?.(own, ms) !== true)
      newest = Math.max(newest, Math.min(ms, ...[...reached.keys()].map((p) => judged(p, ms))))
  }
  for (const p of reached.keys()) {
    const dir = path.dirname(p)
    const ms = dirs.get(dir) ?? statOrAbsent(dir)?.ctimeMs ?? Infinity
    dirs.set(dir, Math.min(ms, judged(p, ms)))
  }
  for (const ms of dirs.values()) newest = Math.max(newest, ms)
  return newest
}

function changedAfter(dir: string, at: number): boolean {
  try {
    return lstatSync(dir).ctimeMs > at
  } catch {
    return true
  }
}

/** A hit's input files less its own outputs, which its restore writes. */
async function ownInputs(args: ExecuteArgs, keyedAtMs: number): Promise<OwnInputs> {
  const end = span('miss: list upstream inputs')
  const { node, run } = args
  let listing: Awaited<ReturnType<typeof inputListingOf>>
  try {
    listing = await inputListingOf(hashArgsOf(args), keyedAtMs)
  } catch {
    // Unlisted (git cannot answer): moved, so no dependant's save trusts it.
    end()
    return { files: [], added: () => node.projectDir, listings: [] }
  }
  const { files, listings } = listing
  const { added } = listing
  end()
  const own = node.config.outputs?.files ?? []
  const ws = node.config.outputs?.workspaceFiles ?? []
  if (own.length === 0 && ws.length === 0) return { files, added, listings }
  const ownOut = outputMatcher(own)
  const wsOut = outputMatcher(ws)
  const output = (f: string): boolean =>
    (own.length > 0 && ownOut(relPosix(node.projectDir, f))) ||
    (ws.length > 0 && wsOut(relPosix(run.workspaceRoot, f)))
  return { files: files.filter((f) => !output(f)), added, listings, output }
}
