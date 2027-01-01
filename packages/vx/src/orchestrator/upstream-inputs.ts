// Did every task under a saving miss keep the inputs its key folded? A key
// folds each dependency's input key, never its bytes: a dependency's source
// edited while its dependant ran (an editor, a sibling task writing there)
// let the dependant build from bytes no key names, and the save filed them
// under the dependency's old key. Undo the edit and every later hit replayed
// the edited build under a green run.
//
// One check, whoever wrote and whenever (`movedUnder`): a look at a file
// answers for every command that ended before it began, so a run pays for
// each file about once, not once per dependant (a closure re-stat'd by every
// save took a 9,603-task cold run from 120 s to 288 s). It is taken as the
// run goes (`unmoved`: a killed run keeps what it passed), before a task that
// saves nothing starts (`builtOverMoved`: a deploy cannot be taken back), and
// once the graph is done (`sweep`). What ran over a moved input is dropped
// from the cache, and fails unless `inputs.stability` says otherwise.

import { lstatSync, readdirSync, readlinkSync, type Stats } from 'node:fs'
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
  type AnyMove,
  behindLink,
  declaresInput,
  type DirReads,
  dirReads,
  type InputListing,
  sameNames,
  SharedLooks,
  throughLooks,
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
  offSourceDisk,
  type OutputFileRow,
  ownWriteWindowMs,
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
import {
  outputsAdded,
  doneAt,
  FolderOnce,
  swappedSince,
  inStampedSecond,
  outputHeld,
  passedDeps,
  outputPath,
  movedInputNote,
  writesAnywhere,
  writtenBy,
} from './input-recheck.js'
import {
  describeTaskInputs,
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
  added: (quick?: boolean, skip?: (abs: string) => boolean, anyMove?: AnyMove) => string | undefined
  listings: readonly InputListing[]
  /** Whether a path is one of its own outputs, which its restore or clean writes. */
  output?: (abs: string) => boolean
}

/** A task's look for an input its key did not fold; `skip` names what counts as none (`addedInput`). */
export type LookForAdded = (
  quick?: boolean,
  skip?: (abs: string) => boolean,
  anyMove?: AnyMove,
) => string | undefined

/** An input of `task` written since its key was taken. */
export interface MovedInput {
  readonly task: string
  readonly file: string
  readonly sinceMs: number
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
  /** When its command ended, or its files landed (`FileLooks.ended`). */
  endedNo?: number
  /** The last command its inputs were found unmoved for, by that order. */
  cleanFor?: number
  /**
   * Its command ran here and nothing re-checked it: `at` is still its key.
   * A write since moved the file, unless its `inputs.stability` is not
   * `'immutable'`: then it is judged by its bytes (`bytesJudge`).
   */
  unchecked?: boolean
  /** A miss's file new to its globs since its key, which its command or a dependant's may have read. */
  added?: LookForAdded
  /** `KeyedTasks.cameAndWent`. */
  cameAndWent: AnyMove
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
  addedBefore?: string | undefined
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
function ctimesOnce(looks: FileLooks): CtimeOf {
  const ctimeOf: CtimeOf = (file) => {
    const own = looks.writtenThrough(file)
    return own && Math.max(own, looks.folderMovedMs(file))
  }
  ctimeOf.isLink = (file) => looks.at(file)?.link === true
  return ctimeOf
}

/** A task whose command passed here, for the look at what lies under it. */
interface Built {
  readonly args: ExecuteArgs
  /** Its entry; none for one that saves nothing. */
  readonly hash: string | undefined
  /** When its command began. */
  readonly from: number
  readonly at: number
  /** `Keyed.endedNo`. */
  readonly no: number
}

/** What a task may fail over: `file` changed at `at`; an input of `task`, else an output. */
interface FailedOver {
  readonly file: string
  readonly at: number
  readonly task?: string
}

/** The probes that answer otherwise now, by asker (`movedProbes`). */
export type ProbesMoved = (askers: ReadonlySet<string>) => Promise<ReadonlyMap<string, string>>

/** One run's tasks as each settled its key, by id. */
export class KeyedTasks {
  private readonly keyed = new Map<string, Keyed>()
  private readonly foldedIds = new Map<string, readonly string[]>()
  /** The tasks some key folds: only these are ever asked. */
  private foldedAny: Set<string> | undefined
  /** The tasks a cached task's key folds, transitively (`isUnderSave`). */
  private underSave: ReadonlySet<string> | undefined
  /** What ran here and no look has passed yet (`unmoved`, `sweep`). */
  private builtHere: Built[] = []
  /** Each task whose save found one of its outputs changed, with that file: no row names its files. */
  private readonly lostOutputs = new Map<string, string>()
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
    root?: string,
  ) {
    this.looked = new FileLooks(root)
    windows?.readRoots(mayRead)
    if (windows !== undefined)
      this.looks = new SharedLooks((abs, since) =>
        windows.reachedSince(abs, since, Date.now(), true),
      )
    // As `reachedSince` asked with `anyRoots`: root outputs may lie anywhere.
    windows?.onOpen((dir, reach, roots) =>
      this.looks?.commandOpened(reach === 'workspace' || roots.length > 0 ? undefined : dir),
    )
  }

  /**
   * The input file of `args`, a task that saves here, that its key did not
   * fold. A folder of another project is asked once for every task with the
   * same `workspaceFiles`, and again only after a command that may write
   * there: what any other writer adds is found at the run's end (`addedLate`).
   */
  addedTo(args: ExecuteArgs, added: LookForAdded, quick = false): string | undefined {
    const looks = this.looksOf(args)
    const k = this.keyed.get(args.node.id)
    const look = (): string | undefined =>
      added(quick, undefined, (dir, ctimeMs) => this.cameAndWent(k, dir, ctimeMs))
    if (looks === undefined) return look()
    const { found, skipped } = throughLooks(looks, args.node.projectDir, look)
    if (skipped) this.leftToEnd.set(args.node.id, added)
    return found
  }
  private readonly looks: SharedLooks | undefined

  /**
   * Whether a folder that moved at `ctimeMs` with nothing new in it held a
   * file no key names: nothing of this run was writing there, so somebody
   * else put it there and took it away, and what ran meanwhile may have read it.
   * A file still there that moved the folder (an ignored one) says why it did.
   */
  private cameAndWent(k: Keyed | undefined, dir: string, ctimeMs: number): boolean {
    const at = offSourceDisk(ctimeMs)
    if (k !== undefined && at <= k.takenMs) return false
    const window = ownWriteWindowMs(ctimeMs)
    const inside = path.join(dir, 'file')
    return (
      this.windows !== undefined &&
      this.windows.writerDuring('', inside, at - window, at + window) === undefined &&
      !namesOf(dir).some((name) => {
        const st = lstatNow(path.join(dir, name))
        return [st?.ctimeMs, st?.birthtimeMs].some((ms) => Math.abs((ms ?? 0) - ctimeMs) <= window)
      })
    )
  }

  /** The looks `args` may leave to other tasks: none when no look at the run's end can drop its entry. */
  private looksOf(args: ExecuteArgs): SharedLooks | undefined {
    // `saved` keeps none that ran on another machine for the end.
    const swept =
      args.run.cache.discard !== undefined && args.executor.capabilities?.remote !== true
    return swept ? this.looks : undefined
  }

  /**
   * The looks the save of task `id` judges its inputs by: one begun after its
   * command ended answers, whichever task it was for. A file many tasks
   * name was looked at by each (800 tasks: 15 s).
   */
  saveLooks(id: string): FileLooks {
    return this.looked.since(this.keyed.get(id)?.endedNo ?? this.looked.ended())
  }

  /** The files of task `id`, run on another machine, are here: its save looks again. */
  landed(id: string): void {
    const k = this.keyed.get(id)
    if (k !== undefined) k.endedNo = this.looked.ended()
  }

  private readonly looked: FileLooks

  private readonly leftToEnd = new Map<string, LookForAdded>()

  /**
   * The input of `saved` that a writer out of contract added to a folder
   * `addedTo` left, before it was saved: a later one is in no bytes it kept.
   */
  private addedLate(
    saved: Built,
    looks: SharedLooks,
    reads: DirReads,
    anyMove = false,
  ): string | undefined {
    const added = this.leftToEnd.get(saved.args.node.id)
    if (added === undefined) return undefined
    const { projectDir } = saved.args.node
    const later = (abs: string): boolean =>
      offSourceDisk(lstatOrAbsent(abs)?.ctimeMs ?? 0) > saved.at + FS_CLOCK_TICK_MS
    try {
      return withDirReads(
        reads,
        () => throughLooks(looks, projectDir, () => added(false, later, anyMove)).found,
      )
    } catch {
      return projectDir
    }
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
    this.underSave ??= this.under([...this.nodes.values()].filter((n) => n.config.cache === true))
    return this.underSave.has(id)
  }

  /** A task dispatched: its key is the up-front one until `keyedNow` says otherwise. */
  dispatched(args: ExecuteArgs): void {
    const { id } = args.node
    const k: Keyed = {
      args,
      at: this.keysFrom,
      atMs: this.keysFromMs,
      takenMs: this.keysFromMs,
      cameAndWent: (dir, ctimeMs) => this.cameAndWent(k, dir, ctimeMs),
    }
    this.keyed.set(id, k)
    // The workspace's setting reaches a task with no command too, which has no outputs.
    if (args.node.config.exec !== undefined && keepsOutputs(args.node, args.run.cleanOutputs))
      this.keepers.add(id)
  }

  /** The task takes its key now. */
  keyedNow(args: ExecuteArgs): void {
    const k = this.keyed.get(args.node.id)
    if (k === undefined) return
    Object.assign(k, bothClocksNow(clockDirOf(args.run)))
    k.takenMs = k.atMs
    // Asked of a task that ran no command: a no-op, or a hit. One that ran is judged by its own re-check.
    k.listedMs = args.run.gitFilesCache?.droppedAtMs(args.node.projectDir)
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
    described: { facts: readonly InputFact[]; added?: LookForAdded } | undefined,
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
    k.endedNo = this.looked.ended()
    if (addedBefore !== undefined) k.addedBefore = addedBefore
    if (described !== undefined && this.isFolded(args.node.id)) {
      k.facts = described.facts
      if (described.added !== undefined) k.added = described.added
    }
  }

  /**
   * In a circle of packages a default `build` is keyed on what a task after it
   * writes: `gen` waits for `^build`, which waits, round the circle, for the
   * `build` of its own package. With the generated file in git every run rewrote
   * an input of a key it had, and nothing was ever saved. The same bytes put
   * back are the ones every task before the writer read.
   */
  async starting(args: ExecuteArgs): Promise<void> {
    const { node, run } = args
    await this.addedUnder(args)
    const files = node.config.outputs?.files ?? []
    if (files.length === 0) return
    if (this.defaultBuilds === undefined) {
      this.defaultBuilds = new Map()
      for (const n of this.nodes.values())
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
      if ((await movedSince(k, args, ctimesOnce(new FileLooks(run.workspaceRoot)))) !== undefined)
        continue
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
   * A file added to the inputs of a task under this one in its own project:
   * gone again while this command runs, its folder's time reads as this
   * command's own (`cameAndWent`).
   */
  private async addedUnder({ node, executor }: ExecuteArgs): Promise<void> {
    if (executor.capabilities?.remote === true) return
    const reads = dirReads(new SharedLooks(() => false))
    const own = this.under([node], (n) =>
      this.folded(n).filter((id) => this.nodes.get(id)?.projectDir === node.projectDir),
    )
    for (const id of own) {
      const k = this.keyed.get(id)
      if (k?.args.node.config.inputs === undefined) continue
      const its = k.facts === undefined ? await (k.files ??= ownInputs(k.args, k.atMs)) : k
      if (its.added !== undefined) k.addedBefore ??= addedOf(k, () => its.added!(true), reads)
    }
  }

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

  /** The passes `sweep` fails, each with what changed while it ran. */
  readonly failed = new Map<string, string>()

  /** The tasks whose save left the look at its dependencies' outputs to one for all (`leftToOneLook`). */
  readonly outputsLeft = new Set<string>()

  /** An output of task `id` changed before its save had it: the end sweep drops what was built on it. */
  lost(id: string, file: string): void {
    this.lostOutputs.set(id, file)
  }

  /**
   * A command that ran `from` `at` passed here, its entry saved under `hash`:
   * a look at what lies under it is due.
   */
  saved(args: ExecuteArgs, hash: string | undefined, from: number, at = Date.now()): void {
    if (args.executor.capabilities?.remote === true) return
    const no = this.keyed.get(args.node.id)?.endedNo ?? this.looked.ended()
    this.builtHere.push({ args, hash, from, at, no })
  }

  /**
   * The inputs written since their keys were taken, of the tasks under
   * `builds`, by task. Each file is looked at once for every command that
   * ended before the look.
   */
  private async movedUnder(
    builds: readonly Built[],
    breath?: () => Promise<void> | undefined,
  ): Promise<Map<string, MovedInput>> {
    const moved = new Map<string, MovedInput>()
    const reads = dirReads(new SharedLooks(() => false))
    const asked = new Set<string>()
    // The last to end first: what it asks answers for the others.
    for (const b of [...builds].sort((x, y) => y.no - x.no)) {
      const ctimeOf = ctimesOnce(this.looked.since(b.no))
      const stack = [...this.folded(b.args.node)]
      while (stack.length > 0) {
        const id = stack.pop()!
        if (asked.has(id)) continue
        asked.add(id)
        const node = this.nodes.get(id)
        if (node !== undefined) stack.push(...this.folded(node))
        const k = this.keyed.get(id)
        if (k === undefined || k.args.node.config.inputs === undefined) continue
        if (k.cleanFor !== undefined && k.cleanFor >= b.no) continue
        const found = await movedInputOf(k, k.args, ctimeOf, reads)
        if (found !== undefined) moved.set(id, found)
        else k.cleanFor = b.no
        const pause = breath?.()
        if (pause !== undefined) await pause
      }
    }
    return moved
  }

  /**
   * Before a task that saves nothing starts: an input that changed while a
   * command under it ran over it. What a cached task makes can be taken back
   * at the run's end; a deploy cannot. What `clears` passed is not asked again.
   */
  async builtOverMoved(args: ExecuteArgs): Promise<(MovedInput & { by: string }) | undefined> {
    const builds = this.builtUnder(args.node)
    if (builds.length === 0) return undefined
    return this.failedUnder(builds, await this.movedBelow(builds))
  }

  private async failedUnder(
    builds: readonly Built[],
    { moved, over }: Awaited<ReturnType<KeyedTasks['movedBelow']>>,
  ): Promise<(MovedInput & { by: string }) | undefined> {
    for (const b of builds) {
      const input = moved.get(over.get(b.args.node.id) ?? '')
      // One written after `b` ended too: an earlier write to it no time shows.
      if (
        input !== undefined &&
        this.failsOver({ ...b, at: Infinity }, changedMs(input.file), input) &&
        !(await this.sameBelow(b, moved))
      )
        return { ...input, by: b.args.node.id }
    }
    return undefined
  }

  /** What ran here under `node` and no look has passed. */
  private builtUnder(node: TaskNode): Built[] {
    if (this.builtHere.length === 0) return []
    const under = this.under([node], (n) => n.deps, this.passedUnder)
    return this.builtHere.filter((b) => under.has(b.args.node.id))
  }
  /** The tasks a look found in order, with all under them: a later write is in none of them. */
  private readonly passedUnder = new Set<string>()

  private nextLook: { builds: Set<Built>; done: Promise<void> } | undefined
  private lastLook: Promise<void> = Promise.resolve()
  /** When the last look ended, and what it took. */
  private lookedAt = -Infinity
  private lookMs = 1

  /**
   * The look `builtOverMoved` needs, before `node` is ready: one for all such
   * tasks that wait. Each took its own: 600 packages with an uncached task
   * each, all below looked at again for each, took 15 s instead of 7.
   */
  clears(node: TaskNode, slotFree: () => boolean, stop: AbortSignal): Promise<void> | undefined {
    const { exec, cache } = node.config
    if (exec === undefined || exec.persistent !== undefined || cache === true) return undefined
    const builds = this.builtUnder(node)
    if (builds.length === 0) return undefined
    if (this.nextLook === undefined) {
      const asked = new Set<Built>()
      const done = this.lastLook.then(() => this.lookBelow(asked, slotFree, stop)).catch(() => {})
      this.lastLook = done
      this.nextLook = { builds: asked, done }
    }
    for (const b of builds) this.nextLook.builds.add(b)
    return this.nextLook.done
  }

  private async lookBelow(
    asked: ReadonlySet<Built>,
    slotFree: () => boolean,
    stop: AbortSignal,
  ): Promise<void> {
    while (!stop.aborted) {
      const share = slotFree() ? IDLE_LOOK_SHARE : LOOK_SHARE
      const left = this.lookedAt + this.lookMs * share - performance.now()
      if (left <= 0) break
      await new Promise((r) => setTimeout(r, Math.min(left, this.lookMs)))
    }
    this.nextLook = undefined
    if (stop.aborted) return
    const from = performance.now()
    let paused = 0
    const builds = [...asked]
    const found = await this.movedBelow(
      builds,
      this.breaths((ms) => (paused += ms)),
    )
    this.lookedAt = performance.now()
    this.lookMs = Math.max(1, this.lookedAt - from - paused)
    if ((await this.failedUnder(builds, found)) !== undefined) return
    for (const b of builds) this.passedUnder.add(b.args.node.id)
  }

  /**
   * The inputs that moved under `builds`, by task, and each build over one
   * with the task it is over.
   */
  private async movedBelow(
    builds: readonly Built[],
    breath?: () => Promise<void> | undefined,
  ): Promise<{ moved: Map<string, MovedInput>; over: Map<string, string> }> {
    const moved = await this.movedUnder(builds, breath)
    const late = new Set<string>()
    const looks = new SharedLooks(() => false)
    const reads = dirReads(looks)
    for (const b of builds) {
      const { id } = b.args.node
      const file = moved.has(id) ? undefined : this.addedLate(b, looks, reads)
      if (file === undefined) continue
      late.add(id)
      const sinceMs = this.keyed.get(id)?.atMs ?? this.keysFromMs
      moved.set(id, { task: id, file, sinceMs })
    }
    const over = this.builtOver(moved.keys())
    // One that read a file while it was rewritten, with what is built on it.
    for (const k of this.keyed.values()) {
      const task = k.args.node.id
      if (k.heldOver === undefined || moved.has(task)) continue
      const beside = this.besideWriters(k)
      if (beside.size === 0) continue
      moved.set(task, { task, file: k.heldOver, sinceMs: k.atMs })
      for (const id of [...beside, ...this.builtOver(beside).keys()])
        if (!over.has(id)) over.set(id, task)
    }
    for (const id of late) over.set(id, id)
    return { moved, over }
  }

  /** `input`, or another of its task's that moved by `at` where that one moved later: the edit `at` had read. */
  private async firstWrite(input: MovedInput, at: number): Promise<{ file: string; at: number }> {
    const last = { file: input.file, at: changedMs(input.file) }
    const k = this.keyed.get(input.task)
    if (last.at <= at || k === undefined || bytesJudge(k)) return last
    for (const file of k.facts?.map((f) => f.path) ?? (await k.files)?.files ?? []) {
      const ms = lstatNow(file)?.ctimeMs
      if (ms !== undefined && ms > k.at && offSourceDisk(ms) <= at)
        return { file, at: offSourceDisk(ms) }
    }
    return last
  }

  /** Whether a command of `args`, begun at `from` and over now, fails over `moved` (`failsOver`). */
  async failsOverInput(args: ExecuteArgs, from: number, moved: MovedInput): Promise<boolean> {
    return (
      this.failsOver({ args, from, at: Infinity }, changedMs(moved.file), moved) &&
      !(await this.sameBelow({ args, from }, new Map([[moved.task, moved]])))
    )
  }

  /** Task `id`'s input written since its key was taken, whoever wrote it. */
  async movedFor(id: string, args: ExecuteArgs): Promise<MovedInput | undefined> {
    const k = this.keyed.get(id)
    if (k === undefined || k.args.node.config.exec?.persistent !== undefined) return undefined
    const found = await movedInputOf(k, args, ctimesOnce(new FileLooks(args.run.workspaceRoot)))
    if (found !== undefined || k.heldOver === undefined) return found
    const beside = this.besideWriters(k)
    const read = [args.node.id, ...this.allUnder(args.node.id)].some((d) => beside.has(d))
    return read ? { task: id, file: k.heldOver, sinceMs: k.atMs } : undefined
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
    // What a task under it met where it ran counts too: `node` was built from that one's files.
    const every = new Set(files)
    if (this.elsewhere.size > 0)
      for (const id of this.under([node]))
        for (const f of this.notLaidOver(node, id, root)) every.add(f)
    if (every.size === 0) return undefined
    for (const id of this.under([node])) {
      const { config, projectDir } = this.nodes.get(id)!
      const own = outputMatcher(config.outputs?.files ?? [])
      const ws = outputMatcher(config.outputs?.workspaceFiles ?? [])
      const dir = relPosix(root, projectDir)
      for (const file of every) {
        const rel = relPosix(projectDir, path.join(root, file))
        const inside = rel.startsWith('../') ? null : rel
        const output = (inside !== null && own(inside)) || ws(file)
        // A server's inputs too: the key folds them, and its reader read what it served.
        if (output || declaresInput(config, inside, file, false, true, dir))
          return { task: id, file, output }
      }
    }
    return undefined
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
    const ranOver = this.under(this.ranHere)
    const kept = [...this.keepers].flatMap((id) => {
      if (!this.lateKeepers.has(id) && !ranOver.has(id)) return []
      const { args } = this.keyed.get(id)!
      return args.executor.capabilities?.remote === true ? [] : [args]
    })
    const nodes = kept.map((args) => args.node)
    const moved = new Set<string>()
    const ctimeOf = ctimesOnce(this.looked.since(this.looked.ended()))
    for (const id of new Set([...nodes.map((n) => n.id), ...this.under(nodes)])) {
      const k = this.keyed.get(id)
      const { inputs, exec } = k?.args.node.config ?? {}
      if (k === undefined || inputs === undefined || exec?.persistent !== undefined) continue
      const sweep = movedSince(k, k.args, ctimeOf)
      if ((typeof sweep === 'object' ? await sweep : sweep) !== undefined) moved.add(id)
      else if (k.heldOver !== undefined && this.besideWriters(k).size > 0) moved.add(id)
    }
    if (moved.size === 0) return []
    const over = this.builtOver(moved)
    return kept.filter(({ node: { id } }) => moved.has(id) || over.has(id))
  }

  /**
   * Once the graph is done: what no look has passed yet (`builtHere`). An
   * entry built over something its key does not name is removed again, and
   * where that is an input or an output that changed before its command ended,
   * the task fails (`failed`). Returns the tasks whose entries went.
   */
  async sweep(
    run: RunContext,
    log: Logger,
    probesMoved?: ProbesMoved,
    outcomes?: ReadonlyMap<string, TaskOutcome>,
  ): Promise<ReadonlySet<string>> {
    const removed = new Set<string>()
    if (this.builtHere.length === 0) return removed
    const over = new Set<Built>()
    /** Takes back what `hit` names, each once; the tasks by what it named. */
    const drop = async (
      hit: (b: Built) => string | undefined,
      moved?: (hit: string, b: Built) => FailedOver | Promise<FailedOver>,
      same?: (b: Built) => Promise<boolean>,
    ): Promise<Map<string, { dropped: string[]; failed: string[] }>> => {
      const by = new Map<string, { dropped: string[]; failed: string[] }>()
      for (const b of this.builtHere) {
        const { id } = b.args.node
        // One dropped for a probe or a lockfile still fails over an input.
        if (this.failed.has(id) || (over.has(b) && moved === undefined)) continue
        const named = hit(b)
        if (named === undefined) continue
        const what = await moved?.(named, b)
        const fails =
          what !== undefined && this.failsOver(b, what.at, what) && (await same?.(b)) !== true
        const dropped = over.has(b) || b.hash === undefined
        if (dropped && !fails) continue
        over.add(b)
        if (!dropped)
          await run.cache.discard?.(b.hash!).then(
            () => removed.add(id),
            () => {},
          )
        if (fails) this.failed.set(id, printable(relPosix(run.workspaceRoot, what.file)))
        let ids = by.get(named)
        if (ids === undefined) by.set(named, (ids = { dropped: [], failed: [] }))
        ;(fails ? ids.failed : ids.dropped).push(id)
      }
      return by
    }
    const warn = (what: string, ids: string[], why: string): void => {
      if (ids.length > 0)
        warnOf(log)(
          `[vx] ${what} — the results stand, but the entries of ${firstThree(ids)} are dropped: their keys do not name ${why}`,
        )
    }
    const fail = (what: string, ids: string[], hint = ''): void => {
      if (ids.length > 0)
        warnOf(log)(
          `[vx] ${what} — ${firstThree(ids)} ran over it, and inputs.stability.severity is 'error', so ` +
            `${ids.length === 1 ? 'that task fails' : 'those tasks fail'}${hint}`,
        )
    }
    const saves = this.builtHere.filter((b) => b.hash !== undefined)
    // A claimed file (a lockfile) a writer outside the run rewrote: every key
    // here folded its old bytes, and any command since may have read the new
    // install. Its time is unknown, so no entry this run saved stands.
    const watch = saves.length === 0 ? undefined : run.fingerprintWatch
    const claimed =
      watch?.movedOutside() ??
      (await watch?.movedExtrasBut(
        (file, ctimeMs) =>
          run.commandWindows?.writerDuring('', file, ctimeMs, ctimeMs) !== undefined,
        run.gitFilesCache?.switchedSince(run.runStartedAtMs, run.workspaceRoot),
      ))
    if (claimed !== undefined) {
      await drop(() => '')
      warnOf(log)(
        `[vx] \`${claimed.join('`, `')}\` changed during the run, which a plugin puts into every key` +
          ` — the results stand, but the ${saves.length} entries this run saved are dropped:` +
          ` their keys do not name the install they were built against`,
      )
    }
    const aboveAny = (ids: Iterable<string>): ((b: Built) => string | undefined) => {
      const named = new Set(ids)
      if (named.size === 0) return () => undefined
      const up = this.builtOver(named)
      return ({ args: { node } }) => (named.has(node.id) ? node.id : up.get(node.id))
    }
    const all = (by: Map<string, { dropped: string[] }>): string[] =>
      [...by.values()].flatMap((ids) => ids.dropped)
    // A dependency folder a task of the run built, read by one whose key took
    // its files because it does not depend on that task.
    const rebuilt = (await watch?.movedBuilt(saves.map(({ args }) => args.node))) ?? []
    warn(
      'a dependency folder another task builds changed during the run',
      all(await drop(aboveAny(rebuilt))),
      'the files they were built against',
    )
    const end = span('upstream inputs sweep')
    // A probe's answer is taken once a run: one that moves by the end (a tool
    // upgraded from another terminal) may have built any entry whose key
    // took the old answer, its own or a folded task's.
    if (probesMoved !== undefined && saves.length > 0) {
      const nodes = saves.map((b) => b.args.node)
      const probed = await probesMoved(new Set([...this.under(nodes), ...nodes.map((n) => n.id)]))
      const by = new Map<string, string[]>()
      for (const [asker, ids] of await drop(aboveAny(probed.keys()))) {
        const command = probed.get(asker)!
        by.set(command, [...(by.get(command) ?? []), ...ids.dropped])
      }
      for (const [command, ids] of by)
        warn(
          `the probe \`${command}\` answered otherwise at the run's end than when keys were taken`,
          ids,
          'what they were built with',
        )
    }
    // Git brought other files and took them back while the command ran: the
    // probe answers as before, the tool the command ran may have been another.
    const away = all(await drop(aboveAny(this.askedWhileAway(run, saves))))
    if (away.length > 0)
      warnOf(log)(
        `[vx] git changed the files of the checkout and changed them back during the run` +
          ` — the results stand, but the entries of ${firstThree(away)} are dropped: a tool version` +
          ` their keys hold may have been another meanwhile`,
      )
    const { moved, over: up } = await this.movedBelow(this.builtHere)
    end()
    if (outcomes !== undefined) {
      const outputs = await this.sweepOutputs(run, outcomes)
      for (const [id, ids] of await drop(outputs.hit, (by) => outputs.moved.get(by)!)) {
        const { file, writer } = outputs.moved.get(id)!
        const what =
          `\`${printable(relPosix(run.workspaceRoot, file))}\`, an output of ${id}, changed after ${id} left it` +
          (writer === undefined ? '' : ` while ${writer} ran`)
        warn(what, ids.dropped, 'the bytes they were built from')
        fail(what, ids.failed)
      }
    }
    const by = await drop(
      ({ args: { node } }) => up.get(node.id),
      async (id, b) => ({ ...(await this.firstWrite(moved.get(id)!, b.at)), task: id }),
      (b) => this.sameBelow(b, moved),
    )
    for (const [task, ids] of by) {
      const input = moved.get(task)!
      const { file, sinceMs } = input
      const wroteMs = lstatNow(file)?.ctimeMs ?? -Infinity
      const writer = run.commandWindows?.writerDuring(
        task,
        file,
        Math.max(sinceMs, wroteMs - 1),
        writtenBy(file),
      )
      const what =
        `\`${printable(relPosix(run.workspaceRoot, file))}\`, an input of ${task}, changed after that task's key was taken` +
        (writer === undefined ? '' : ` while ${writer} ran`)
      const note = movedInputNote(input)
      if (ids.dropped.length > 0)
        warnOf(log)(
          `[vx] ${what} — the results stand, but are not saved: the entries of ${firstThree(ids.dropped)} are dropped, as their keys do not name the bytes they were built from${note}`,
        )
      fail(what, ids.failed, note)
    }
    return removed
  }

  /**
   * The outputs under what ran here, however deep and through
   * servers, that `movedOutputs` finds: a save checks its direct dependencies'
   * only, and a bundler reads what those import. One that moved since its task left
   * it is in all that is built above that task, but for one with a task
   * under it that may have written it then (a step that rewrites a build's
   * files before the rest of the graph reads them).
   */
  private async sweepOutputs(
    run: RunContext,
    outcomes: ReadonlyMap<string, TaskOutcome>,
  ): Promise<{
    moved: ReadonlyMap<string, MovedOutputOf & { writer: string | undefined }>
    hit: (b: Built) => string | undefined
  }> {
    const end = span('upstream outputs sweep')
    const found = await this.movedOutputs(run, this.builtHere, (id) => outcomes.get(id))
    end()
    const moved = new Map<string, MovedOutputOf & { writer: string | undefined }>()
    const reads = found.map((m) => {
      const writers = this.writersOf(run, m.id, m.file, m.at)
      moved.set(m.id, { ...m, writer: writers[0] })
      const above = this.above(m.id)
      const spared = new Set(writers.flatMap((w) => [...this.above(w)]))
      return (b: Built): boolean => {
        const { id } = b.args.node
        if (!above.has(id) || spared.has(id)) return false
        if (m.at <= b.at || writers.length === 0) return true
        // Only a task that started after it ended can have written it: it read the file as it was.
        const beside = run.commandWindows!.writersDuring(m.file, b.at, b.at)
        return writers.some((w) => beside.includes(w))
      }
    })
    return { moved, hit: (b) => found.find((_, i) => reads[i]!(b))?.id }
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
   * first. A save's direct dependencies are, where it left its look to this one,
   * and all where git moved files during the run (a checkout and back, a stash: outputs kept
   * in git go with them); otherwise only what a save found. Nothing else in
   * contract writes there: no other task may, and another vx run waits for this
   * one. At 60 packages a look at all took 13 ms of each edit, 33 ms of a first
   * build. `unread`: told each cached task whose files no row names yet.
   * Beside running tasks each look over 3,000 held the thread for 80 ms, with
   * every slot whose command ended meanwhile empty: hence `breath`.
   */
  private async movedOutputs(
    run: RunContext,
    saves: readonly Built[],
    outcomeOf: (id: string) => TaskOutcome | undefined,
    unread?: (id: string) => void,
    breath?: () => Promise<void> | undefined,
  ): Promise<MovedOutputOf[]> {
    const all = run.gitFilesCache?.wroteFilesSince(run.runStartedAtMs, run.workspaceRoot) === true
    const left = all ? [] : saves.filter((s) => this.outputsLeft.has(s.args.node.id))
    const look = new Set(left.flatMap((s) => passedDeps(s.args).map((o) => o.node.id)))
    for (const id of this.lostOutputs.keys()) look.add(id)
    if (!all && unread === undefined && look.size === 0) return []
    const moved: MovedOutputOf[] = []
    const asked: { id: string; hash: string; projectDir: string }[] = []
    for (const id of this.under(
      saves.map((s) => s.args.node),
      (node) => node.deps,
    )) {
      const o = outcomeOf(id)
      // Left on another machine: nothing of it here to read.
      if (o?.hash === undefined || !isPassStatus(o.status) || o.cache?.deferred === true) continue
      // Another task writes there after it: no change of its files says anything.
      if (o.node.sharesOutputs !== undefined) continue
      // One whose own save is under way may yet say its output was lost.
      const unsaved =
        unread !== undefined &&
        o.status === 'success' &&
        o.node.config.cache === true &&
        run.cache.memo.stampedRowsOf?.(o.hash) === undefined
      if (!all && !unsaved && !look.has(id)) continue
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
          moved.push({ id, file: lost, at: changedMs(lost) })
          continue
        }
        const known = stamped.get(hash) ?? read.get(hash)
        const cached = this.nodes.get(id)?.config.cache === true
        if (known === undefined && cached) unread?.(id)
        const rows = known ?? []
        for (const r of rows) {
          // Never stamped here: it ran elsewhere, or its stamp was no proof.
          if (r.path.endsWith('/') || (r.mode !== LINK_MODE && r.ino === undefined)) continue
          const abs = outputPath(r, projectDir, run.workspaceRoot)
          const st = lstatNow(abs)
          if (outputHeld(r, abs, st, rows)) continue
          // Rewritten in the very second a whole-second disk stamped it: no time says by whom.
          if (cached && inStampedSecond(r, st)) continue
          moved.push({ id, file: abs, at: offSourceDisk(st?.ctimeMs ?? goneAt(abs)) })
          break
        }
        const added = this.addedOutput(run, id, rows, outcomeOf, folders, aheadMs)
        if (added !== undefined) moved.push({ id, ...added })
      }
    }
    return moved
  }

  /** Every task under `from`, transitively by `next`: those their keys fold. */
  private under(
    from: readonly TaskNode[],
    next: (node: TaskNode) => readonly string[] = (node) => this.folded(node),
    but?: ReadonlySet<string>,
  ): Set<string> {
    const under = new Set<string>()
    const stack = from.flatMap(next)
    while (stack.length > 0) {
      const id = stack.pop()!
      if (under.has(id) || but?.has(id) === true) continue
      under.add(id)
      const node = this.nodes.get(id)
      if (node !== undefined) stack.push(...next(node))
    }
    return under
  }

  /** The tasks of `saves` with a probe of their own that ran while git had other files there. */
  private askedWhileAway(run: RunContext, saves: readonly Built[]): Set<string> {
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
  private breaths(paused: (ms: number) => void): () => Promise<void> | undefined {
    let from = performance.now()
    return () => {
      const at = performance.now()
      if (at - from <= SETTLE_SLICE_MS) return undefined
      return new Promise((resolve) =>
        setImmediate(() => {
          from = performance.now()
          paused(from - at)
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
    const saves = this.builtHere.filter((b) => b.hash === undefined || isIn(b.hash))
    if (saves.length === 0) return []
    const watch = run.fingerprintWatch
    // Another branch's install, put back by now, is no proof either.
    if (watch !== undefined)
      watch.switched =
        run.gitFilesCache?.switchedSince(run.runStartedAtMs, run.workspaceRoot) === true
    if ((await watch?.holds()) === false) return []
    const under = this.under(saves.map((s) => s.args.node))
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
    const breath = this.breaths((ms) => (this.pausedMs += ms))
    for (const id of (await this.movedUnder(saves, breath)).keys()) left.add(id)
    for (const k of this.keyed.values())
      if (k.heldOver !== undefined && this.besideWriters(k).size > 0) left.add(k.args.node.id)
    // Its own: these ask of a folder that just moved too, which no look above did.
    const looks = new SharedLooks(() => false)
    const reads = dirReads(looks)
    // A file may have come and gone, and git, which took it, says so only once
    // it is done: the end look asks then.
    for (const saved of saves)
      if (this.addedLate(saved, looks, reads, true) !== undefined) left.add(saved.args.node.id)
    const over = left.size === 0 ? undefined : this.builtOver(left)
    const above = new Set<string>()
    const unread = (id: string): void => this.above(id).forEach((up) => above.add(up))
    for (const { id } of await this.movedOutputs(run, saves, outcomeOf, unread, breath)) unread(id)
    const passed = new Set(
      saves.filter(
        ({ args: { node } }) =>
          !left.has(node.id) && over?.has(node.id) !== true && !above.has(node.id),
      ),
    )
    this.passed((b) => b.hash === undefined && passed.has(b))
    return [...passed].flatMap(({ hash }) => hash ?? [])
  }

  /** These need no look at the end (`unmoved`). */
  settled(hashes: readonly string[]): void {
    const done = new Set<string | undefined>(hashes)
    this.passed((b) => b.hash !== undefined && done.has(b.hash))
  }

  private passed(over: (b: Built) => boolean): void {
    this.builtHere = this.builtHere.filter((b) => {
      if (!over(b)) return true
      this.leftToEnd.delete(b.args.node.id)
      return false
    })
  }

  /** Whether what ran here still waits for its look. */
  get hasSaves(): boolean {
    return this.builtHere.length > 0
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
    if (this.foldedBy === undefined) {
      this.foldedBy = new Map()
      for (const node of this.nodes.values())
        for (const id of this.folded(node)) {
          const by = this.foldedBy.get(id)
          if (by === undefined) this.foldedBy.set(id, [node.id])
          else by.push(node.id)
        }
    }
    const over = new Map<string, string>()
    const queue: [id: string, from: string][] = [...ids].map((id) => [id, id])
    for (let i = 0; i < queue.length; i++) {
      const [id, from] = queue[i]!
      for (const up of this.foldedBy.get(id) ?? []) {
        if (over.has(up)) continue
        over.set(up, from)
        queue.push([up, from])
      }
    }
    return over
  }

  private foldedBy: Map<string, string[]> | undefined

  /** The tasks `node`'s key folds (`inputs.tasks`): one it does not fold answers for nothing in it. */
  private folded(node: TaskNode): readonly string[] {
    let ids = this.foldedIds.get(node.id)
    if (ids === undefined) {
      ids = foldedDeps(node, (id) => this.nodes.get(id)!).map((c) => c.node.id)
      this.foldedIds.set(node.id, ids)
    }
    return ids
  }

  /**
   * Whether `b` fails over what changed at `ms`, an input of `task` or an
   * output: not where `b` ended before. Nor where `task` may change its own
   * inputs (`severity: 'warn'`, a formatter) and did before `b` began: `b`
   * read the bytes it left.
   */
  private failsOver(
    { args, from, at }: Pick<Built, 'args' | 'from' | 'at'>,
    ms: number,
    { task }: { task?: string | undefined },
  ): boolean {
    const { severity, strategy } = inputStabilityOf(args.node.config.inputs, args.run)
    if (severity !== 'error' || strategy === 'unchecked' || ms > at) return false
    const below = task === undefined ? undefined : this.keyed.get(task)?.args
    return (
      ms > from ||
      below === undefined ||
      inputStabilityOf(below.node.config.inputs, below.run).severity === 'error'
    )
  }

  /** The key of each task that ended, for `sameBytes`. */
  readonly keys = new Map<string, string>()

  /**
   * Whether `b` is `'mutable'` and all that `moved` below it holds the bytes
   * the keys there name, with no other command beside `b` that may have
   * written it: a test that writes its fixture again, before or after one that
   * reads it.
   */
  private async sameBelow(
    { args, from }: Pick<Built, 'args' | 'from'>,
    moved: ReadonlyMap<string, MovedInput>,
  ): Promise<boolean> {
    if (inputStabilityOf(args.node.config.inputs, args.run).strategy !== 'mutable') return false
    let judged = false
    for (const id of [args.node.id, ...this.under([args.node])]) {
      const input = moved.get(id)
      if (input === undefined) continue
      judged = true
      let same = this.sameOf.get(input)
      if (same === undefined) this.sameOf.set(input, (same = this.sameBytes(input)))
      const files = await same
      for (const [f, ms] of files ?? [])
        if (
          ms > from &&
          args.run.commandWindows?.writerDuring(args.node.id, f, from, ms) !== undefined
        )
          return false
      if (files === undefined) return false
    }
    return judged
  }

  /** `sameBytes` of each moved input one look found. */
  private readonly sameOf = new WeakMap<MovedInput, Promise<Map<string, number> | undefined>>()

  /** The inputs of its task written since its key, each with when, where that key still names them all. */
  private async sameBytes({ task, file }: MovedInput): Promise<Map<string, number> | undefined> {
    const k = this.keyed.get(task)
    const key = this.keys.get(task)
    if (k === undefined || key === undefined) return undefined
    const { run } = k.args
    const files =
      k.facts?.map((f) => f.path) ?? (await (k.files ??= ownInputs(k.args, k.atMs))).files
    // A folder: what came there and went is not known.
    if (!files.includes(file)) return undefined
    const written = new Map<string, number>()
    for (const f of files) {
      const st = lstatNow(f)
      // What lies behind a link has a time and writers of its own.
      if (st === undefined || (f === file && st.isSymbolicLink())) return undefined
      if (st.isSymbolicLink() && changedMs(toRealPath(f)) > k.at) return undefined
      if (st.ctimeMs <= k.at && f !== file) continue
      written.set(f, offSourceDisk(writtenBy(f)))
      // Or its key would answer from git's list of before.
      run.gitFilesCache?.forgetListingsOf(f, Infinity)
    }
    try {
      const { hash } = await describeTaskInputs({
        ...hashArgsOf(k.args),
        probesAfterWrites: run.probesAfterWrites,
      })
      return hash === key ? written : undefined
    } catch {
      return undefined
    }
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
}

/** Whether a key of `node` holds a command's answer. */
function asksProbe(node: TaskNode): boolean {
  const { inputs } = node.config
  return (inputs?.runtime?.length ?? 0) + (inputs?.workspaceRuntime?.length ?? 0) > 0
}

/** How many tasks' outputs `sweepOutputs` looks at at once. */
const OUTPUT_SWEEP_BATCH = 256

/** How long `unmoved` holds the thread at once. */
const SETTLE_SLICE_MS = 4
/** `lookBelow` waits this many times what the last look took: 5 % of a run at most. */
const LOOK_SHARE = 20
/** The same while a slot is free: then the wait costs more than the look. */
const IDLE_LOOK_SHARE = 4

/** When a file that is gone went: the nearest folder still there moved then. */
function goneAt(file: string): number {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const st = statOrAbsent(dir)
    if (st !== undefined || dir === path.dirname(dir)) return st?.ctimeMs ?? 0
  }
}

/** When `file` last changed: its ctime, or its folder's for one that is gone. */
const changedMs = (file: string): number => offSourceDisk(lstatNow(file)?.ctimeMs ?? goneAt(file))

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
  return { task: k.args.node.id, file, sinceMs: k.atMs }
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
  inputStabilityOf(k.args.node.config.inputs, k.args.run).strategy !== 'immutable'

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
    f = lookFor(k, reads, () => added(false, undefined, k.cameAndWent))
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
}

function namesOf(dir: string): readonly string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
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
