// vx's own work on a miss's declared outputs around each attempt: the clean
// before it, and after a pass, whether they may be saved. What it finds that no
// entry could replay (a removed committed file, a found file a failed attempt
// touched) makes `own()` answer false: the task saves nothing. A declared output
// the pass never wrote, if a literal path, fails it (`missingOutputs`).

import path from 'node:path'

import { isLocalExecutor } from './local-executor.js'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  lutimesSync,
  readdirSync,
  rmSync,
  type Stats,
} from 'node:fs'
import {
  changedUnder,
  cleanOutputs,
  cleanWorkspaceOutputs,
  committedFiles,
  keptOpen,
  type OutputStamp,
  resolveOutputs,
  resolveWorkspaceOutputs,
  stampCommitted,
  doubtedSinceBoot,
  hollowAsMade,
  indexOids,
  writeIndexBlobs,
  broughtByGit,
  ofACommit,
  storedOids,
  liesAsRecorded,
  recordedByGit,
  stagedOnly,
  writtenByGit,
} from '../cache/index.js'
import {
  fsClockNow,
  onSourceDisk,
  runClockDir,
  stampGrainMs,
  type OutputFileRow,
  timesMayMove,
  WORKSPACE_OUTPUT_PREFIX,
} from '../memo/index.js'
import { OutputsFailed } from '../graph/index.js'
import { warnOf } from '../report/index.js'
import {
  firstThree,
  outputMatcher,
  anyTaskGlob,
  asTrees,
  braceAlternatives,
  grantPrefix,
  isLiteralPattern,
  LAID_DATE_S,
  literalPath,
  layWhere,
  lstatOrAbsent,
  normalizeGlob,
  outputExcluded,
  outputWritesBegin,
  outputWritesEnded,
  realpathOf,
  relPosix,
  span,
  splitNegations,
  statOrAbsent,
  stripTrailingSlash,
  taskGlob,
} from '../util/index.js'
import {
  identityOf,
  isFileOrLink,
  keepReplaced,
  keepAgain,
  keepUnsure,
  layStart,
  leftAlone,
  noteAt,
  noteOfBytes,
  noteCommitted,
  dropRunning,
  noteLeftAlone,
  noteRemoved,
  noteGone,
  cameBack,
  noteWiped,
  wipedSince,
  removedLast,
  noteRunning,
  hasStart,
  type OwnStart,
  savedSince,
  userSince,
  settleUnsure,
  type Unsure,
  ownStart,
  unvouched,
  gitLeftAlone,
  gitWroteAgain,
  keepOverwritten,
  keptIsGits,
  digestOf,
} from './committed-notes.js'
import type { ExecuteArgs } from './execute-task.js'
import { FoundOutputs, renamed } from './found-outputs.js'
import { indexTaken, ranBefore, wroteBefore, lastHere } from './hit-restore.js'
import {
  lastOwnFiles,
  lastGlobs,
  dropCut,
  lastCut,
  lastHollow,
  noteHollow,
  leftHalfWay,
  noteGlobs,
  noteMixed,
  noteOwnFiles,
  noteWholeSince,
  lastWrote,
  wholeSince,
} from './kept-notes.js'

import { IndexWatch } from './index-watch.js'
import { bracketLiteralHint } from './miss-save.js'
import {
  heldBlobs,
  heldStat,
  keepsFolder,
  outputFolders,
  pageStaysGone,
  goneOutputs,
  goneSources,
  inputGone,
  wipedFolders,
  asFirstSeen,
} from './task-hash.js'
import type { TaskPolicy } from './task-policy.js'

/** The files a save stores as the task's own; absent fields mean all it declares. */

/** How long a save waits for the git command that is putting its outputs back. */
const INDEX_WAIT_MS = 5_000

/** Whether a link or a file stands where `abs`, below `root`, has a folder; `seen`: each folder's answer. */
function wayBlocked(root: string, abs: string, seen: Map<string, boolean>): boolean {
  const dir = path.dirname(abs)
  if (dir.length <= root.length) return false
  let is = seen.get(dir)
  if (is === undefined) {
    is = lstatOrAbsent(dir)?.isDirectory() === false || wayBlocked(root, dir, seen)
    seen.set(dir, is)
  }
  return is
}

/** The committed files the command found under its outputs. */
function foundCommitted(
  kept: readonly string[],
  starts: ReadonlyMap<string, { readonly at?: string | undefined }> | undefined,
): string[] {
  // A task that keeps its outputs whole has no such list, only what it found.
  const found = [...(starts ?? [])].filter(([, { at }]) => at !== undefined).map(([f]) => f)
  return [...kept, ...found]
}

/** By run: the tasks whose command went on from what lay there, git's versions not laid. */
const leftAsIs = new WeakMap<object, Set<string>>()

/** What a save moves of a file; not its change time, which a sandbox's own hard links move. */
const contentOf = (
  abs: string,
  st: Pick<Stats, 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'> | undefined,
  was?: { bytes?: string | undefined },
): string =>
  st === undefined
    ? ''
    : `${st.ino}:${st.size}:${st.mtimeMs}:${(was ?? youngBytes(abs, st)).bytes ?? ''}`

/** vx's own work on the outputs, around a command that exited `exitCode`. */
export async function outputsStep<T>(
  step: 'clean' | 'save',
  exitCode: number,
  spentMs: number,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work()
  } catch (err) {
    throw new OutputsFailed(err, step, exitCode, spentMs)
  }
}

const unmoved = (was: OutputStamp, now: OutputStamp): boolean =>
  renamed(was, now) && was.ctimeMs === now.ctimeMs

/** Its bytes where a write later in the same second would keep its stamp. */
const youngBytes = (abs: string, st: { ctimeMs: number }): { bytes?: string | undefined } =>
  stampGrainMs(st.ctimeMs) === 0 ? {} : { bytes: digestOf(abs) }

/** Whether `abs`, now `st`, holds what it did when `was` noted its `youngBytes`. */
const sameBytes = (abs: string, st: Stats, was: { bytes?: string | undefined }): boolean =>
  was.bytes === undefined || stampGrainMs(st.ctimeMs) === 0 || was.bytes === digestOf(abs)

export class OutputGuard {
  readonly cleanArgs
  readonly wsCleanArgs

  /** Those with a note, of the task that laid them: its doubt stands. */
  // The committed files under the outputs as the first attempt found them,
  // stamped only when a retry can follow.
  private committedBefore: ReadonlyMap<string, OutputStamp> | undefined
  private wsCommittedBefore: ReadonlyMap<string, OutputStamp> | undefined
  // The committed files the last attempt's clean found and left (absolute).
  // One its run removed cannot be replayed by a hit, whose restore leaves
  // it too: that run saves nothing.
  private committedKept: string[] = []
  /** The committed files under no link and no file before the first attempt. */
  private inPlace: ReadonlySet<string> = new Set()
  /** The committed outputs as the first attempt's command found them, a missing one too, and the edit it started from. */
  private starts:
    | Map<
        string,
        {
          at: string | undefined
          was?: OutputStamp
          bytes?: string | undefined
          own: OwnStart | undefined
          /** What git's index held for it, and when the file on disk was made. */
          git?: string | undefined
          /** The same as the command starts, where git wrote its index since the listing. */
          now?: string | undefined
          /** What git held as the task before this one, whose result it holds, began: git may have moved since. */
          base?: string | undefined
          born?: number
        }
      >
    | undefined
  /** A committed file a failed attempt's time changed and no later one wrote: a user's edit, put back. */
  private edited: string | undefined
  /** New files staged while an attempt that failed ran, as the next one found them. */
  private readonly stagedSince = new Map<string, string>()
  /** One git laid another version of while the command ran: what it read is unknown. */
  private moved: string | undefined
  /** Ones git laid its own version of over a user's edit, while the command ran. */
  private readonly thrownAway = new Set<string>()
  /** Tell what git wrote from what the command did, while it runs: one for each repository that may hold its outputs, by its root. */
  private readonly indexes = new Map<string, IndexWatch>()
  /** A committed file changed after the key was taken and before the command. */
  private late: string | undefined
  /** Looks at the committed files once more, as `prepare` left them (`lookAgain`). */
  private again: (() => Promise<void>) | undefined
  /** The committed files `noteLeft` judged, as it found them; `bytes` where times move by themselves (`timesMayMove`). */
  private judged: Map<string, { id: string; bytes?: string | undefined }> = new Map()
  /** What someone wrote here while the command ran elsewhere (`keptEdit`): theirs, never noted as the task's. */
  private readonly keptEdits = new Set<string>()
  /** The ones of `held` that were not there (`goneStarts`), and one this command then did not write. */
  private readonly gone = new Set<string>()
  /** The ones that went with their whole folder or by this task's last pass, laid back as the command starts. */
  private readonly putBack = new Set<string>()
  /** The ones of them the last pass removed: keyed so, one more removal is saved. */
  private readonly removedBefore = new Set<string>()
  /** The ones of `moved` that are staged: the command may have done it. */
  private staged: ReadonlySet<string> = new Set()
  private deleted: string | undefined
  /** What lay in the outputs as a command started that they were not cleaned for (`asItLies`). */
  private readonly lain = new Map<string, string>()

  /** Copies made before the first attempt, unsaid (`Note.unsure`). */
  private asked: Unsure[] = []
  /** Copies of the files found, while `retries` can follow. */
  private readonly found: FoundOutputs
  /** The committed outputs this attempt's clean laid as its command starts from them, each to its key part. */
  starting: ReadonlyMap<string, string> | undefined

  constructor(
    private readonly args: ExecuteArgs,
    private readonly policy: TaskPolicy,
  ) {
    const { node } = args
    this.found = new FoundOutputs(args.run.workspaceRoot)
    const ownInputs = {
      projectDir: node.projectDir,
      workspaceRoot: args.run.workspaceRoot,
      declared: node.config.inputs,
    }
    this.cleanArgs = {
      projectDir: node.projectDir,
      outputs: policy.outputs,
      nestedProjectDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
      inputs: ownInputs,
      committed: committedFiles(args.run.gitFilesCache, node.projectDir),
    }
    this.wsCleanArgs = {
      workspaceRoot: args.run.workspaceRoot,
      outputs: policy.wsOutputs,
      inputs: ownInputs,
      committed: committedFiles(args.run.gitFilesCache, args.run.workspaceRoot),
    }
  }

  /**
   * Before attempt `attempt`: clean the declared outputs (before EVERY
   * attempt, so a stale prior-build artifact can't survive into a fresh
   * run, and a failed attempt's partial outputs can't leak into the next),
   * whatever the cache policy: `--no-cache` cleans too.
   */
  async prepare(attempt: number, held?: ReadonlyMap<string, string>): Promise<void> {
    const { args, policy, cleanArgs, wsCleanArgs } = this
    const { node } = args

    const { outputs, wsOutputs, write, cleans, keepOutputs, retryCanFollow } = policy
    // Git's version would lie over what the task before it in the folder wrote.
    if (node.sharesOutputs === 'after') held = undefined
    // A deferred task (`--cache-download`) cleans too: its files stay remote,
    // and what stayed here would be the last build's beside a green run.
    // The first attempt under `clean: false` finds its last outputs (tsc's
    // `.tsbuildinfo`), unless part of them is gone (`halfGone`) or a run
    // stopped or killed left them half way.
    // An uncached task cleans too: its outputs are its own, not the cache's.
    // Laid again, a tool's record would name pages that are not there: ones git
    // holds none of (an edit of theirs popped from a stash), or that stay gone.
    let asIsHere: ReadonlyMap<string, string> | undefined
    // A `.gitkeep` is no record.
    const lays = held !== undefined && [...held].some(([abs, oid]) => !keepsFolder(abs, oid))
    if (keepOutputs && attempt === 1 && held !== undefined && lays)
      if (
        (await this.fromEdit(held)) ||
        // Of a record popped from a stash too: it names no page its tool removed.
        // With no source gone, a page missing beside it is one to build again.
        (inputGone({ node, ...args.run }) &&
          [...held.keys()].every((abs) => heldStat(abs) === undefined) &&
          (await this.strayRecord(held))) ||
        pageStaysGone({ node, ...args.run }, held)
      ) {
        asIsHere = held
        held = undefined
        leftAsIs.set(args.run, (leftAsIs.get(args.run) ?? new Set()).add(node.id))
      }

    const lies = attempt === 1 && cleans && (await this.asItLies(held))
    if (lies) await this.noteLain()
    const alone = !this.wipedNow().any
    // One that shares a folder (`exclusiveOutputs: false`) goes by nothing it
    // left: it runs on what lies there, and only the first of them clears it.
    const clean =
      cleans &&
      !lies &&
      node.sharesOutputs !== 'after' &&
      (policy.remembers || !keepOutputs || attempt > 1) &&
      !(
        keepOutputs &&
        attempt === 1 &&
        // Git's versions go back below: a tool's state file (`.tsbuildinfo`)
        // tells of the last build's, and it would write only what changed.
        (held?.size ?? 0) === 0 &&
        !leftHalfWay(args) &&
        !(this.fileGone() && !((await this.strayRecord(held)) && (await this.recordStays()))) &&
        // All there is since `rm -rf dist` a failed build made: its record may name pages it never wrote.
        !(alone && wipedSince(args.run.workspaceRoot, node.id)) &&
        !(await this.halfGone()) &&
        !(await this.cutShort(held))
      )
    if (clean && keepOutputs) dropCut(args)
    this.committedKept = []
    this.starting = undefined
    if (attempt === 1 && keepOutputs && this.wipedNow().any)
      noteWiped(args.run.workspaceRoot, node.id, true)
    if (attempt > 1) this.putBackFound()

    // A worker has only its checkout to go on from: it is given what lies here
    // (`''`: not git's).
    if (asIsHere !== undefined)
      this.starting = new Map(
        [...asIsHere].map(([f, id]) => [
          f,
          args.run.gitFilesCache?.cleanAtListing(f) === undefined ? '' : id,
        ]),
      )

    if (cleans && held !== undefined) {
      // The key folded what the command starts from (git's version, or an
      // edit of the user's), not the bytes an earlier build left: one that
      // reads or appends to them saves what a clean checkout builds.
      this.clearWay(held)
      if (attempt === 1) {
        const generated = wroteBefore(args)
        for (const abs of held.keys()) {
          const st = heldStat(abs)
          if (st !== undefined && !generated(st) && this.editMoved(abs, st)) this.late = abs
        }
      }
      const saved = this.writeStarts(held, attempt)
      if (saved.size > 0) {
        this.late = [...saved][0]
        held = new Map([...held].filter(([f]) => !saved.has(f)))
      }
      this.starting = held
      args.run.gitFilesCache?.markOutputsChanged(
        node.projectDir,
        [...held.keys()].map((f) => relPosix(node.projectDir, f)),
      )
    }
    // A tool's record git holds another of, popped from a stash, names pages git
    // holds none of: a worker is given them with it.
    const git = args.run.gitFilesCache
    if (!isLocalExecutor(args.executor) && keepOutputs && attempt === 1 && git !== undefined) {
      // Through a committed link (`dist -> build`), each where it lies: git names it there.
      const here = behindLinks(args.run.workspaceRoot, [
        ...(await this.outputsNow()),
        ...(await this.wsOutputsNow()),
      ])
      const ignored = ignoredBy(args.run.workspaceRoot, git.listedAtStart?.ignored ?? [])
      // Not where its own record is laid back to git's: that names none of them.
      const edited = (f: string): boolean =>
        git.stagedOids.has(f) &&
        git.cleanAtListing(f) === undefined &&
        (asIsHere !== undefined || held === undefined || held.size === 0)
      if (here.some(edited))
        this.starting = new Map([
          ...here
            .filter((f) => !git.stagedOids.has(f) && !ignored(f))
            .map((f): [string, string] => [f, '']),
          ...(this.starting ?? []),
        ])
    }

    if (clean && outputs.length > 0) {
      // Mark the wiped paths, exactly as the workspace twin below does. The
      // git snapshot still lists them with their committed index OIDs, and
      // resolveFiles SKIPS its existence probe for any path carrying a
      // trusted OID: a declared output the producer deletes and does not
      // re-create would stay in a same-project consumer's input set, keeping
      // that consumer's key unchanged while the file is gone from disk.
      const endClean = span('miss: clean outputs')
      const watch = upstreamWrites(args, attempt, node.projectDir)
      const cleanedRels = await cleanOutputs({
        ...cleanArgs,

        beforeRun: true,
        kept: this.committedKept,
        written: watch.written,
      })

      endClean()
      watch.say()
      args.run.gitFilesCache?.markOutputsChanged(node.projectDir, cleanedRels)

      this.committedBefore = this.checkCommitted(
        node.projectDir,
        cleanedRels,
        cleanArgs.committed,
        this.committedBefore,
      )
    } else if (keepOutputs && (write || cleans) && outputs.length > 0) {
      this.committedBefore = this.checkCommitted(
        node.projectDir,
        retryCanFollow
          ? (await resolveOutputs(cleanArgs)).map((f) => relPosix(node.projectDir, f))
          : [],
        cleanArgs.committed,
        this.committedBefore,
      )
    }
    if (clean && wsOutputs.length > 0) {
      // Root-anchored deletions can land in other projects' dirs; mark
      // them so stale per-project git snapshots can't survive the wipe.
      const watch = upstreamWrites(args, attempt, args.run.workspaceRoot)
      const cleanedWsRels = await cleanWorkspaceOutputs({
        ...wsCleanArgs,

        beforeRun: true,
        kept: this.committedKept,
        written: watch.written,
      })
      watch.say()

      args.run.gitFilesCache?.markWorkspaceOutputsChanged(args.run.workspaceRoot, cleanedWsRels)

      this.wsCommittedBefore = this.checkCommitted(
        args.run.workspaceRoot,
        cleanedWsRels,
        wsCleanArgs.committed,
        this.wsCommittedBefore,
      )
    } else if (keepOutputs && (write || cleans) && wsOutputs.length > 0) {
      this.wsCommittedBefore = this.checkCommitted(
        args.run.workspaceRoot,
        retryCanFollow
          ? (await resolveWorkspaceOutputs(wsCleanArgs)).map((f) =>
              relPosix(args.run.workspaceRoot, f),
            )
          : [],
        wsCleanArgs.committed,
        this.wsCommittedBefore,
      )
    }
    if (attempt > 1) this.found.putRightsBack()
    if (attempt === 1) {
      this.starts = await this.committedStarts(clean, held)
      noteRunning(args.run.workspaceRoot, node.id, this.starts)
      const ways = new Map<string, boolean>()
      this.inPlace = new Set(
        foundCommitted(this.committedKept, this.starts).filter(
          (f) => !wayBlocked(args.run.workspaceRoot, f, ways),
        ),
      )
      this.watchIndex()
    }
    if (attempt > 1) this.late = this.found.savedSince() ?? this.late
    const lay = new Map<string, string>()

    for (const [abs, start] of this.starts ?? [])
      lay.set(abs, attempt > 1 ? contentOf(abs, heldStat(abs)) : contentOf(abs, start.was, start))
    this.again = lay.size > 0 ? () => this.lookAtChanged(lay, held) : undefined
  }

  /**
   * For the executor, as the command is about to start: building its sandbox
   * takes up to half a second, and a user's save in it, taken for the
   * command's own write, was thrown away by the next run. Undefined where
   * there is nothing to look at. Once: a sandbox may start the command twice.
   */
  get lookAgain(): (() => Promise<void>) | undefined {
    if (this.again === undefined) return undefined
    return async () => {
      const look = this.again
      this.again = undefined
      await look?.()
    }
  }

  /** The committed files that no longer are as they `lay`: saved by a user. */
  private async lookAtChanged(
    lay: ReadonlyMap<string, string>,
    held: ReadonlyMap<string, string> | undefined,
  ): Promise<void> {
    const changed = [...lay].flatMap(([abs, at]) => {
      const st = heldStat(abs)
      return st === undefined || contentOf(abs, st) === at ? [] : [abs]
    })
    if (changed.length === 0) return
    for (const [abs, start] of await this.committedStarts(false, held, changed))
      this.starts!.set(abs, start)
    if (this.policy.maxAttempts > 1) this.late = this.found.savedSince() ?? this.late
    noteRunning(this.args.run.workspaceRoot, this.args.node.id, this.starts!)
  }

  /** The command starts, or is over: what it writes in another repository is its output too. */
  writing(on: boolean): void {
    const { run, node } = this.args
    const now = (): number => fsClockNow(runClockDir(run.cacheDir, run.workspaceRoot))
    const note = on ? outputWritesBegin : outputWritesEnded
    note(node.projectDir, this.policy.outputs, now)
    note(run.workspaceRoot, this.policy.wsOutputs, now)
  }

  /**
   * Whether the command starts from its committed outputs as they lie, as a
   * source came back whose page is gone (`heldOutputs`): a tool's record among them names
   * the pages git holds none of, which a clean would take.
   */
  private async asItLies(held: ReadonlyMap<string, string> = new Map()): Promise<boolean> {
    const { args, policy } = this
    if (!policy.clearsAlone || args.node.config.cache !== true) return false
    if (!cameBack(args.run.workspaceRoot, args.node.id, args.run.gitFilesCache)) return false
    return pageStaysGone({ node: args.node, ...args.run }, held) && this.strayRecord(held)
  }

  /** Notes the outputs git holds none of, which no clean took. */
  private async noteLain(): Promise<void> {
    const found = [
      ...(await this.outputsNow()).filter((f) => !this.cleanArgs.committed(f)),
      ...(await this.wsOutputsNow()).filter((f) => !this.wsCleanArgs.committed(f)),
    ]
    for (const abs of found) {
      const st = heldStat(abs)
      if (st !== undefined) this.lain.set(abs, identityOf(st))
    }
  }

  /** One of them the command left as it was: maybe the page of a source that is gone. */
  private leftLying(): string | undefined {
    for (const [abs, was] of this.lain) {
      const st = heldStat(abs)
      if (st !== undefined && identityOf(st) === was) return abs
    }
    return undefined
  }

  /**
   * Whether a glob of the outputs finds nothing beside one that does, though
   * the last entry held files under it (`rm -rf dist`, its `.tsbuildinfo`
   * left): a tool judging by what it left would make only what changed, and
   * the save would hold that part. A wildcard the last entry held nothing
   * under is one the task does not write.
   */
  private async halfGone(): Promise<boolean> {
    const { some, absent } = await this.globsNow()
    if (some.length === 0 || absent.length === 0) return false
    if (this.args.node.config.cache !== true) {
      const last = lastGlobs(this.args)
      return absent.some((g) => last.includes(String(g.ws) + g.glob))
    }
    const { cache } = this.args.run
    const last = lastHere(this.args)[0]
    if (last === undefined) return true
    const rows = cache.memo.loadOutputFilesBatch([last]).get(last) ?? []
    return absent.some(({ glob, ws }) => {
      const under = outputMatcher([glob])
      return rows.some((r) => {
        const root = r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
        const rel = root ? r.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : r.path
        // An empty folder is a row too, and no file: there, it is not gone.
        const base = root ? this.args.run.workspaceRoot : this.args.node.projectDir
        return root === ws && under(rel) && lstatOrAbsent(path.join(base, rel)) === undefined
      })
    })
  }

  /** Which globs of the outputs find a file now, and which none; neither of a single one. */
  private async globsNow(): Promise<{
    some: { glob: string; ws: boolean }[]
    absent: { glob: string; ws: boolean }[]
  }> {
    const { outputs, wsOutputs } = this.policy
    const sides = [
      { globs: outputs, ws: false },
      { globs: wsOutputs, ws: true },
    ].map(({ globs, ws }) => ({
      ws,
      nots: globs.filter((g) => g.startsWith('!')),
      wanted: globs.filter((g) => !g.startsWith('!')),
    }))
    const absent: { glob: string; ws: boolean }[] = []
    const some: { glob: string; ws: boolean }[] = []
    if (sides[0]!.wanted.length + sides[1]!.wanted.length < 2) return { some, absent }
    for (const { ws, nots, wanted } of sides)
      for (const glob of wanted) {
        const files = ws
          ? await resolveWorkspaceOutputs({ ...this.wsCleanArgs, outputs: [glob, ...nots] })
          : await resolveOutputs({ ...this.cleanArgs, outputs: [glob, ...nots] })
        const to = files.length > 0 ? some : absent
        to.push({ glob, ws })
      }
    return { some, absent }
  }

  private async fromEdit(held: ReadonlyMap<string, string>): Promise<boolean> {
    const git = this.args.run.gitFilesCache
    for (const [abs, id] of held) {
      const oid = git?.stagedOids.get(abs)
      if (oid !== undefined && oid !== id && !(await keptIsGits(this.args, abs, oid))) return true
    }
    return false
  }

  /**
   * Whether a changed committed file lies there that no run is known to have
   * left (popped from a stash): no clean takes it, and a tool's record would
   * tell of files that went.
   */
  private async strayRecord(held?: ReadonlyMap<string, string>): Promise<boolean> {
    const git = this.args.run.gitFilesCache
    if (git === undefined || git.stagedOids.size === 0) return false
    const stray = (f: string): boolean => git.stagedOids.has(f) && held?.has(f) !== true
    // git names no change there: no need to list what lies there.
    const near = [
      ...changedUnder(git.stagedOids, this.args.node.projectDir, this.policy.outputs),
      ...changedUnder(git.stagedOids, this.args.run.workspaceRoot, this.policy.wsOutputs),
    ]
    if (!near.some(stray)) return false
    return (await this.outputsNow()).some(stray) || (await this.wsOutputsNow()).some(stray)
  }

  /**
   * Whether the machine stopped (a power cut) in the minute after some of these
   * files were written and left them empty or with holes, dated as built: a tool
   * that goes by dates kept them. Not one its command made so, or that came after it
   * (`touch`, another machine's `dist` unpacked). A committed one no run wrote outlives each clean.
   */
  private async cutShort(held?: ReadonlyMap<string, string>): Promise<boolean> {
    const cut = doubtedSinceBoot(this.args.run.cache)
    if (cut === undefined || wholeSince(this.args, cut.bootMs)) return false
    const theirs = (committed: (f: string) => boolean) => (f: string) =>
      !committed(f) || held?.has(f) === true
    const wroteMs = lastWrote(this.args)
    let hollow: ReadonlySet<string> | undefined
    const damaged = [
      ...(await this.outputsNow()).filter(theirs(this.cleanArgs.committed)),
      ...(await this.wsOutputsNow()).filter(theirs(this.wsCleanArgs.committed)),
    ].some((f) => {
      const st = lstatOrAbsent(f)
      if (st === undefined || st.ctimeMs > wroteMs || !cut.lost(f, st.ctimeMs)) return false
      return !(hollow ??= lastHollow(this.args.run.workspaceRoot)).has(f)
    })
    // Read once: the pages keep their dates.
    if (!damaged) noteWholeSince(this.args, cut.bootMs)
    return damaged
  }

  /** After a keeper's command: the files it left. */
  async noteOwn(): Promise<void> {
    if (!this.policy.remembers) return
    this.looked = { stats: new Map(), gone: new Set() }
    try {
      await this.noteHollow()
      await this.writeNotes()
    } finally {
      this.looked = undefined
    }
  }

  /**
   * The outputs as the command left them, looked at once for all that `noteOwn` notes: nothing
   * writes there till it is done.
   */
  private looked:
    | {
        files?: Promise<string[]>
        wsFiles?: Promise<string[]>
        readonly stats: Map<string, Stats>
        readonly gone: Set<string>
      }
    | undefined

  private readonly look = (f: string): Stats | undefined => {
    if (this.looked === undefined) return heldStat(f)
    const { stats, gone } = this.looked
    const was = stats.get(f)
    if (was !== undefined || gone.has(f)) return was
    const st = heldStat(f)
    if (st === undefined) gone.add(f)
    else stats.set(f, st)
    return st
  }

  /** Which files the command left empty or with holes, for `cutShort`. */
  private async noteHollow(): Promise<void> {
    const { run } = this.args
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // As in `noteOwn`.
    }
    const made = now.filter((f) => {
      const st = this.look(f)
      return st !== undefined && hollowAsMade(f, st)
    })
    noteHollow(run.workspaceRoot, made, now)
  }

  private async writeNotes(): Promise<void> {
    const { args } = this
    // No entry says what it left: the note of its last cached run tells of older files.
    if (args.node.config.cache !== true) return noteOwnFiles(args, undefined)
    try {
      noteOwnFiles(args, [...(await this.outputsNow()), ...(await this.wsOutputsNow())])
    } catch {
      // The save refuses such outputs in its own words; a failed run keeps its own exit.
    }
  }

  private outputsNow(): Promise<string[]> | [] {
    if (this.policy.outputs.length === 0) return []
    if (this.looked === undefined) return resolveOutputs(this.cleanArgs)
    const { stats } = this.looked
    return (this.looked.files ??= resolveOutputs({ ...this.cleanArgs, stats }))
  }

  private wsOutputsNow(): Promise<string[]> | [] {
    if (this.policy.wsOutputs.length === 0) return []
    if (this.looked === undefined) return resolveWorkspaceOutputs(this.wsCleanArgs)
    return (this.looked.wsFiles ??= resolveWorkspaceOutputs(this.wsCleanArgs))
  }

  /**
   * Whether the folder misses a file the last entry holds, and no older entry
   * alone lies there whole (a switch back restored that one): a tool that goes
   * by its own record would not make the file again, and the save would lack it.
   */
  private fileGone(): boolean {
    const { node, run } = this.args
    const left = lastOwnFiles(this.args)
    if (left !== undefined) return this.partGone(left)
    // Its entry is of when it was cached, or of another repository's step: builds since saved none,
    // and the page of a source deleted since is gone for good.
    if (node.config.cache !== true) return false
    const [last, ...older] = lastHere(this.args)
    if (last === undefined || !this.partGone()) return false
    const rowsOf = (hash: string): readonly OutputFileRow[] =>
      run.cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
    const isWs = (r: OutputFileRow): boolean => r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
    const inWs = (r: OutputFileRow): string => r.path.slice(WORKSPACE_OUTPUT_PREFIX.length)
    const there = rowsOf(last)
      .filter(
        (r) =>
          lstatOrAbsent(
            isWs(r) ? path.join(run.workspaceRoot, inWs(r)) : path.join(node.projectDir, r.path),
          ) !== undefined,
      )
      .map((r) => r.path)
    return !older.some((hash) => {
      const rows = rowsOf(hash)
      const paths = new Set(rows.map((r) => r.path))
      return (
        rows.length > 0 &&
        there.every((p) => paths.has(p)) &&
        run.cache.memo.isOutputsCurrent(
          node.projectDir,
          rows.filter((r) => !isWs(r)),
        ) &&
        run.cache.memo.isOutputsCurrent(
          run.workspaceRoot,
          rows.filter(isWs).map((r) => ({ ...r, path: inWs(r) })),
        )
      )
    })
  }

  /**
   * Whether a clean would leave the tool's record where it takes new pages: git
   * holds it, and it names them as built. One git ignores goes with the clean,
   * and the tool builds all again, but for a page gone with its source.
   */
  private async recordStays(): Promise<boolean> {
    const { node, run } = this.args
    const git = run.gitFilesCache
    const staged = git?.stagedOids
    if (staged === undefined) return false
    const listed = git?.listedAtStart?.ignored
    if (listed !== undefined) {
      const ignored = ignoredBy(run.workspaceRoot, listed)
      const goes = (f: string): boolean => !staged.has(f) && ignored(f)
      if (!(await this.outputsNow()).some(goes) && !(await this.wsOutputsNow()).some(goes))
        return true
    }
    return inputGone({ node, ...run }) && this.missing().every((abs) => staged.has(abs))
  }

  /** Whether a file of the last run or hit here is not there. */
  private partGone(left = lastOwnFiles(this.args)): boolean {
    // With neither a note nor an entry nothing tells what there was.
    if (left === undefined && lastHere(this.args).length === 0)
      return this.args.node.config.cache === true
    return this.missing(left).length > 0
  }

  /** The files (absolute) the last run or hit here left, or else its entry names, that are not there. */
  private missing(left = lastOwnFiles(this.args)): string[] {
    const { node, run } = this.args
    // What the last run or hit here left says it outright.
    // One vx removed after a stopped run no person deleted.
    let cut: ReadonlySet<string> | undefined
    const gone = (f: string): boolean =>
      lstatOrAbsent(f) === undefined && !(cut ??= new Set(lastCut(this.args))).has(f)
    if (left !== undefined) return [...left].filter(gone)
    const last = lastHere(this.args)[0]
    if (last === undefined) return []
    const rows = run.cache.memo.loadOutputFilesBatch([last]).get(last) ?? []
    return rows
      .map((r) =>
        r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
          ? path.join(run.workspaceRoot, r.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
          : path.join(node.projectDir, r.path),
      )
      .filter(gone)
  }

  /**
   * A file or a link the last build left where git holds a folder goes first:
   * the clean before this command deletes it, and git's files need the folder.
   */
  private clearWay(held: ReadonlyMap<string, string>): void {
    const { node, run } = this.args
    const root = run.workspaceRoot
    const seen = new Map<string, boolean>()
    const inWay = new Set<string>()

    for (const abs of held.keys()) {
      if (!wayBlocked(root, abs, seen)) continue

      let dir = path.dirname(abs)
      while (wayBlocked(root, dir, seen)) dir = path.dirname(dir)
      inWay.add(dir)
    }
    if (inWay.size === 0) return
    const { outputs, wsOutputs } = this.policy
    for (const [base, globs, committed] of [
      [node.projectDir, outputs, this.cleanArgs.committed],
      [root, wsOutputs, this.wsCleanArgs.committed],
    ] as const) {
      const { positive, negative } = splitNegations(globs)
      if (positive.length === 0) continue
      const mine = anyTaskGlob(asTrees(positive))
      const not = anyTaskGlob(asTrees(negative))
      for (const abs of inWay) {
        const rel = relPosix(base, abs)
        if (rel.startsWith('../') || !mine(rel) || not(rel) || committed(abs)) continue
        rmSync(abs, { force: true })
        run.gitFilesCache?.markWorkspaceOutputsChanged(root, [relPosix(root, abs)])
      }
    }
  }

  /** Which of its output folders were gone whole before any task ran, and whether another is there. */
  private wipedNow(): { any: boolean; inWiped: (abs: string) => boolean; beside: boolean } {
    const { node, run } = this.args
    const { config, projectDir } = node
    const root = run.workspaceRoot
    const wiped =
      run.gitFilesCache === undefined
        ? []
        : wipedFolders(run.gitFilesCache, config, projectDir, root)
    const inWiped = (abs: string): boolean =>
      wiped.some((dir) => abs === dir || abs.startsWith(dir + path.sep))
    return {
      any: wiped.length > 0,
      inWiped,
      beside: outputFolders(config, projectDir, root).some((at) => !inWiped(at)),
    }
  }

  /** Each of `held` (absolute path → its key part) as its command starts from it. */
  private writeStarts(held: ReadonlyMap<string, string>, attempt: number): ReadonlySet<string> {
    const { run } = this.args
    const root = run.workspaceRoot
    // A page saved after the key was taken is the person's: the command starts
    // from it, and no entry may hold what comes of it. Asked right before each
    // write: git takes a while to give its versions.
    // Through a link where git holds a folder, a write lands on what that names: a source.
    const seen = new Map<string, boolean>()
    const saved = new Set([...held.keys()].filter((abs) => wayBlocked(root, abs, seen)))
    if (saved.size > 0) held = new Map([...held].filter(([abs]) => !saved.has(abs)))
    const missing = new Set<string>()
    /** The last copy of each file a killed run may have written. */
    const afterKill = new Map<string, Unsure>()
    const mayWrite = (abs: string): boolean => {
      // There a moment ago: `git mv` or `git rm` took it. Not a plain `mv`: its new
      // name is one git does not know, which the clean takes.
      if (
        attempt === 1 &&
        !missing.has(abs) &&
        heldStat(abs) === undefined &&
        run.gitFilesCache?.droppedSince(abs) === true
      ) {
        saved.add(abs)
        return false
      }
      // Put back just now with its date (`putBackFound`): another one is of a save since.
      const st = attempt > 1 ? heldStat(abs) : undefined
      const user = (): boolean => savedSince(root, abs) || userSince(root, abs, held.get(abs) ?? '')
      if (attempt > 1 ? st === undefined : !user()) {
        // Git took a while: a save since the copy is in neither.
        const kept = afterKill.get(abs)
        const again = kept === undefined ? undefined : keepAgain(root, kept)
        if (again !== undefined) {
          this.asked.push(again)
          afterKill.set(abs, again)
        }
        return true
      }
      if (st !== undefined && st.mtimeMs === LAID_DATE_S * 1000) return false
      saved.add(abs)
      return false
    }
    if (attempt === 1) {
      this.asked = keepUnsure(run, held.keys())
      for (const k of this.asked) if (k.why === 'killed') afterKill.set(k.abs, k)
      // Of a folder that is gone whole, an incremental tool leaves what is laid and up to date.
      const { id: taskId } = this.args.node
      const { inWiped, beside } = this.wipedNow()
      for (const [abs, oid] of held)
        if (heldStat(abs) === undefined) {
          missing.add(abs)
          const before = removedLast(root, taskId, abs)
          if (before) this.removedBefore.add(abs)
          const whole =
            this.policy.keepOutputs || (inWiped(abs) ? beside || keepsFolder(abs, oid) : before)
          ;(whole ? this.putBack : this.gone).add(abs)
        }
    }
    const git = run.gitFilesCache
    if (attempt > 1) {
      const all = held
      held = new Map([...all].filter(([abs]) => mayWrite(abs)))
      if (held.size === 0) return saved
    }
    const blobs = heldBlobs(git, held) ?? new Map<string, string>()
    for (const [abs, id] of held) {
      if (blobs.has(abs)) continue
      // Staged since the key was taken, git's index names another version.
      if (git?.isFiltered(abs) === false && !hasStart(root, abs)) blobs.set(abs, id)
      else layWhere(abs, mayWrite, (was) => layStart(root, abs, was))
    }
    writeIndexBlobs(blobs, mayWrite)
    if (attempt > 1) this.found.laidAgain(held.keys())
    return saved
  }

  /**
   * Whether the key named an edit of `abs` that is gone since (`git stash`, or
   * another edit) while the task waited. Not asked by its change time: a
   * sandbox's links move that. Exact, though a write up to a tick later reads
   * as before the key: with a margin, what the task before wrote last counted.
   * A whole-second stamp says neither: the bytes the run first saw do.
   */
  private editMoved(abs: string, st: Stats): boolean {
    const { node, run } = this.args
    const { gitFilesCache: git, keyedTasks, workspaceRoot } = run
    // What an uncached task's dependants fold of it was taken as the run began.
    const keyedMs = onSourceDisk(
      (node.config.cache === true ? keyedTasks?.keyedMs(node.id) : keyedTasks?.keysFromMs) ??
        Infinity,
    )
    const since =
      Math.max(st.mtimeMs, st.birthtimeMs) >= keyedMs ||
      // Both whole: a copy that keeps its date has a whole one anywhere.
      (stampGrainMs(st.ctimeMs) !== 0 &&
        st.mtimeMs + stampGrainMs(st.mtimeMs) >= keyedMs &&
        !asFirstSeen(git!, workspaceRoot, abs) &&
        !wroteBefore(this.args, true)(st))
    return (
      since &&
      git!.cleanAtListing(abs) === undefined &&
      noteAt(workspaceRoot, abs, st) === undefined
    )
  }

  /**
   * The committed files under the outputs as the command is about to find
   * them.
   * `only`: just these.
   */
  private async committedStarts(
    cleaned: boolean,
    held: ReadonlyMap<string, string> | undefined,
    only?: readonly string[],
  ): Promise<NonNullable<OutputGuard['starts']>> {
    const { node, run } = this.args
    const starts: NonNullable<OutputGuard['starts']> = new Map()
    const git = run.gitFilesCache
    if (git === undefined) return starts
    const found =
      only ??
      (cleaned
        ? this.committedKept
        : [
            ...(await this.outputsNow()).filter(this.cleanArgs.committed),
            ...(await this.wsOutputsNow()).filter(this.wsCleanArgs.committed),
          ])
    const now = unvouched(this.args, found)
    const theirs = wroteBefore(this.args)
    for (const abs of found) {
      const st = heldStat(abs)
      if (st === undefined || !isFileOrLink(st)) continue
      // Written while a task this one waits for ran that declares nothing: by it, and its
      // key names that task, or by a person who saved meanwhile. The start is noted for both.
      const generated = theirs(st) && noteAt(run.workspaceRoot, abs, st) === undefined

      const keyed = held?.get(abs)
      // Laid just now, with its date: another one is of a save since, and the
      // command starts from that. Named by the key's start, the next run laid
      // that start over it.
      const saved = keyed !== undefined && this.policy.cleans && st.mtimeMs !== LAID_DATE_S * 1000
      if (saved) this.late = abs
      // The last result, put back since the run looked (`git stash pop`): no edit
      // of a user's, so the next run starts from what that one did.
      const back =
        keyed === undefined &&
        st.ctimeMs + stampGrainMs(st.ctimeMs) >= onSourceDisk(run.runStartedAtMs) &&
        noteAt(run.workspaceRoot, abs, st) === undefined
          ? noteOfBytes(
              run.workspaceRoot,
              abs,
              git.stagedOid(abs) ?? git.cleanAtListing(abs) ?? now.get(abs),
            )
          : undefined
      if (back !== undefined) this.late = abs
      const own =
        back === undefined
          ? await ownStart(this.args, abs, st, saved ? undefined : keyed, now)
          : back.start
      // A `git pull` brought it since the key was taken: a hit would lay it elsewhere.
      if (git.broughtSince(abs)) this.late = abs
      // Saved after the key named git's version of it: no entry may hold it.
      if (
        own !== undefined &&
        !generated &&
        held?.has(abs) !== true &&
        git.cleanAtListing(abs) !== undefined &&
        noteAt(run.workspaceRoot, abs, st) === undefined
      )
        this.late = abs
      if (!generated && keyed === undefined && this.editMoved(abs, st)) this.late = abs
      starts.set(abs, {
        at: identityOf(st),
        was: st,
        ...youngBytes(abs, st),
        own,
        // Restored by a hit since git last looked, it is in neither listing.
        git: git.stagedOid(abs) ?? git.cleanAtListing(abs) ?? now.get(abs),
        base: undefined,
        born: st.birthtimeMs,
      })
    }
    for (const [base, globs] of only !== undefined
      ? []
      : ([
          [node.projectDir, this.policy.outputs],
          [run.workspaceRoot, this.policy.wsOutputs],
        ] as const)) {
      const { positive, negative } = splitNegations(globs)
      if (positive.length === 0) continue
      const mine = anyTaskGlob(asTrees(positive))
      const not = anyTaskGlob(asTrees(negative))
      for (const abs of changedUnder(git.stagedOids, base, positive)) {
        const rel = relPosix(base, abs)
        if (mine(rel) && !not(rel) && heldStat(abs) === undefined)
          starts.set(abs, { at: undefined, own: undefined, git: git.stagedOid(abs) })
      }
    }
    // The listing's answers are of an index git wrote since (a commit during the run).
    if (starts.size > 0 && git.indexMoved()) {
      const now = indexOids(run.workspaceRoot, [...starts.keys()])
      for (const [abs, start] of starts) start.now = now.get(abs)
    }
    return starts
  }

  /**
   * After the attempts, whatever they came to: the committed outputs written
   * since the first one started are the task's. One this task's last pass
   * left alone may be a user's save instead (`Note.unsure`).
   */
  async noteLeft(passed: boolean): Promise<void> {
    if (passed && this.policy.keepOutputs)
      noteWiped(this.args.run.workspaceRoot, this.args.node.id, false)
    if (passed && this.policy.remembers && this.args.node.config.cache !== true) {
      // One vx cannot list (an unreadable folder) is no fault of a command that passed.
      const { some } = await this.globsNow().catch(() => ({ some: [] }))
      if (some.length > 0)
        noteGlobs(
          this.args,
          some.map((g) => String(g.ws) + g.glob),
        )
    }
    const { starts } = this
    if (starts === undefined || starts.size === 0) return this.unwatch()
    const root = this.args.run.workspaceRoot
    const before = leftAlone(root, this.args.node.id)
    // A failed command that cleared its own folder: no person asked for a build from nothing.
    if (!this.policy.keepOutputs && starts.size > 0) {
      if (passed) noteWiped(root, this.args.node.id, false)
      else if ([...starts.keys()].every((abs) => heldStat(abs) === undefined))
        noteWiped(root, this.args.node.id, true)
    }
    const left: string[] = []
    const removed: string[] = []
    const wrote: Parameters<typeof noteCommitted>[1][number][] = []
    const { memo } = this.args.run.cache
    const judged = new Map<string, { id: string; bytes?: string | undefined }>()
    this.judged = judged
    const drifts = timesMayMove(root)
    const byBytes = (st: Stats): boolean => drifts || stampGrainMs(st.ctimeMs) !== 0
    for (const [abs, start] of starts) {
      const { at, was, own, git, now: asked, base } = start
      const st = heldStat(abs)
      if (st === undefined) {
        const again = at !== undefined || removedLast(root, this.args.node.id, abs)
        if (again) removed.push(relPosix(root, abs))
        continue
      }
      const bytes = byBytes(st) ? { bytes: digestOf(abs) } : {}
      judged.set(abs, { id: identityOf(st), ...bytes })
      let seen = drifts ? {} : { seen: identityOf(st) }
      // Put back before a retry, it is as the task found it.
      const back = [this.committedBefore, this.wsCommittedBefore, undefined, undefined].find(
        (m) => m?.has(abs) === true,
      )
      if (
        // A quick command writes in the same millisecond vx laid the start in.
        (((was === undefined ? at === identityOf(st) : unmoved(was, st)) ||
          (back !== undefined && unmoved(back.get(abs)!, st))) &&
          sameBytes(abs, st, start)) ||
        ([was, back?.get(abs)].some((s) => s !== undefined && renamed(s, st)) &&
          (await memo.hashFile(abs).catch(() => null)) === (own?.id ?? git))
      ) {
        left.push(relPosix(root, abs))
        // Nor does one the last pass removed stay when the command failed before it could.
        if (this.gone.has(abs) || (!passed && this.removedBefore.has(abs))) {
          // Its source went with it: laid for the command alone, it stays deleted.
          rmSync(abs, { force: true })
          this.deleted = abs
          this.args.run.gitFilesCache?.markWorkspaceOutputsChanged(root, [relPosix(root, abs)])
          continue
        }
        let now = st
        // Laid with an old date for the command alone. Left so, `make` or `tsc -b`
        // takes it for older than what it built from other bytes. A failed one
        // finds it old again.
        if (passed && st.mtimeMs === LAID_DATE_S * 1000) {
          this.dateNow(abs)
          now = heldStat(abs)!
          judged.set(abs, { id: identityOf(now), ...bytes })
          if (!drifts) seen = { seen: identityOf(now) }
        }
        // An entry's stamp says only that a run saved it, not whose it is.
        if (own !== undefined && noteAt(root, abs, now) === undefined)
          wrote.push({ abs, start: own, left: true, ...seen })
        // An edit put back after a retry: the task left the file alone.
      } else if (abs === this.edited || this.keptEdits.has(abs)) left.push(relPosix(root, abs))
      else
        wrote.push({
          abs,
          start: own,
          // Unstaged while the command ran, git's index holds `HEAD`'s again.
          git: own === undefined ? (base ?? asked ?? git) : undefined,
          ...seen,
          unsure: before === undefined ? 'new' : before.has(relPosix(root, abs)) || undefined,
        })
    }

    const moved = await this.movedUnder(wrote.filter((w) => w.left !== true).map((w) => w.abs))
    if (!passed) this.unwatch()
    this.moved = [...moved][0]
    // Git took it away with the commit that held it (a reset, a switch): what is left is no build.
    if (this.moved === undefined && removed.length > 0 && this.headMoved())
      this.moved = path.join(root, removed[0]!)
    if (
      this.policy.keepOutputs &&
      this.args.run.gitFilesCache?.indexMoved() === true &&
      (this.moved !== undefined || this.headMoved() || (await this.putBackByGit()) !== undefined)
    )
      noteMixed(this.args)
    const clears = this.policy.clearsAlone
    noteCommitted(
      root,
      // With no note its bytes are the next command's start: no text goes.
      wrote.map((w) => {
        const { bytes } = judged.get(w.abs) ?? {}
        // Saved over since, which neither a whole-second stamp nor one that moves by itself says.
        if (bytes !== undefined && digestOf(w.abs) !== bytes) return { ...w, seen: '' }
        if (this.thrownAway.has(w.abs)) return { ...w, seen: '' }
        if (!moved.has(w.abs)) return w
        // One the last pass left alone may be a user's save.
        if (!this.policy.keepOutputs || w.unsure === true) return { ...w, seen: '' }
        // A keeper's tool trusts its own record: taken for an edit, it would stay.
        keepOverwritten(root, w.abs, wrote.length)
        return { ...w, start: undefined, moved: true }
      }),
      this.args.run.gitFilesCache,
      clears,
    )
    dropRunning(root, this.args.node.id, starts.keys())
    if (passed) {
      noteLeftAlone(root, this.args.node.id, left, this.args.run.gitFilesCache, clears)
      noteRemoved(root, this.args.node.id, removed)
      const { node, run } = this.args
      const git = run.gitFilesCache
      if (git !== undefined)
        noteGone(root, node.id, goneSources({ node, ...run }), goneOutputs({ node, ...run }), git)
    }
    settleUnsure(this.args, this.asked, (k) => left.includes(relPosix(root, k.abs)))
    this.asked = []
  }

  /** Dates `abs` now, as a write of this task's. */
  private dateNow(abs: string): void {
    const { run, node } = this.args
    const close = run.commandWindows?.open(node.id, node.projectDir, 'workspace')
    try {
      const now = fsClockNow(path.dirname(abs)) / 1000
      lutimesSync(abs, now, now)
    } catch {
      // A tree vx cannot write: it keeps its date.
    } finally {
      close?.()
    }
  }

  /**
   * The attempts are over. A committed file changed while a failed one ran
   * and written by none after it holds a user's edit, or what only a failing
   * command writes. One the task's last pass left alone gets that edit back;
   * of another the edit is kept beside, as the pass is right without it. So it
   * is of a task that ran `elsewhere`: bytes alike move nothing here, so
   * nothing says whether the pass wrote the file.
   */
  dropFound(elsewhere = false): void {
    const { run, node, log } = this.args
    const root = run.workspaceRoot
    const aside: string[] = []
    let alone: ReadonlySet<string> | undefined
    const undone = [...this.found.undone()]
    for (const { file, copy, written } of undone) {
      // The command writes it, so a save there is not told from its work.
      if (written) keepOverwritten(root, file, undone.length, copy)
      else if (
        !elsewhere &&
        (alone ??= leftAlone(root, node.id) ?? new Set()).has(relPosix(root, file))
      ) {
        copyFileSync(copy, file)
        this.edited = file
      } else aside.push(keepReplaced(root, file, copy))
    }
    if (aside.length > 0)
      warnOf(log)(
        `[vx] ${node.id}: a failed attempt's changes to ${aside.length === 1 ? 'a committed output' : `${aside.length} committed outputs`} were undone before the retry; ` +
          `if you saved there, that is kept: ${firstThree(aside)}`,
      )
    this.found.drop()
  }

  /** The committed outputs the command starts from (`ExecuteSandbox.committedOutputs`), where there are any. */
  get committedOutputs(): ReadonlyMap<string, string | undefined> | undefined {
    return this.starts === undefined || this.starts.size === 0
      ? undefined
      : new Map([...this.starts].map(([abs, s]) => [abs, s.own === undefined ? s.git : undefined]))
  }

  /**
   * `foreign` (`ExecuteResult.foreignOutputs`) without the committed outputs the
   * command started from: git or a user wrote those over while a sandbox held
   * the command's own. The task did write them, and no entry may hold them.
   */
  notOvertaken(foreign: readonly string[]): readonly string[] {
    const over = foreign.filter((f) => this.starts?.has(f) === true)
    if (over.length === 0) return foreign
    this.late ??= over[0]
    return foreign.filter((f) => !over.includes(f))
  }

  /** Whether the pass is not what its key names, or the files on disk make: an edit was made or put back beside it. */
  get editedMeanwhile(): boolean {
    return (
      this.edited !== undefined ||
      this.late !== undefined ||
      this.deleted !== undefined ||
      this.moved !== undefined ||
      this.leftLying() !== undefined
    )
  }

  private keepFound(stamps: ReadonlyMap<string, OutputStamp>): void {
    if (this.policy.maxAttempts > 1) this.found.keep(stamps.keys())
  }

  /** Before a retry: each found file and folder the failed attempt changed or removed, as it was. */
  private putBackFound(): void {
    this.found.putWaysBack()
    const theirs = (abs: string): boolean =>
      this.cleanArgs.committed(abs) || this.wsCleanArgs.committed(abs)
    const back = (
      m: ReadonlyMap<string, OutputStamp> | undefined,
    ): ReadonlyMap<string, OutputStamp> | undefined =>
      m === undefined
        ? undefined
        : this.found.putBack(m, theirs, (f, copy) =>
            keepOverwritten(this.args.run.workspaceRoot, f, m.size, copy),
          )

    this.committedBefore = back(this.committedBefore)
    this.wsCommittedBefore = back(this.wsCommittedBefore)
  }

  /**
   * A committed output a `git pull` changed, added or removed since the first
   * attempt began, asked before a retry: put back as it was found, or cleaned
   * as the attempt's own, the pull would be undone on disk.
   */
  async pulled(): Promise<string | undefined> {
    const { run } = this.args
    if (this.starts === undefined || run.gitFilesCache?.indexMoved() !== true) return undefined
    const was = new Map<string, string>()
    for (const [abs, { git }] of this.starts) if (git !== undefined) was.set(abs, git)
    const now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    const alone = leftAlone(run.workspaceRoot, this.args.node.id)
    const brought = this.broughtTo(
      was,
      now.filter((abs) => !was.has(abs)),
      // A user's own commit too, of a page the command is known to leave alone.
      (abs, oid) =>
        this.headMoved() ||
        (was.has(abs) &&
          (oid === undefined || alone?.has(relPosix(run.workspaceRoot, abs)) === true)),
    )[0]
    if (brought !== undefined) return brought
    // A user's edit thrown away (`git checkout -- <file>`): the retry would lay it back.
    const edited = [...this.starts].filter(([, s]) => s.own !== undefined).map(([abs]) => abs)
    await this.movedUnder(edited)
    return [...this.thrownAway][0]
  }

  /** `broughtByGit`, each file asked of the repository that holds it (a submodule's own). */
  private broughtTo(
    was: ReadonlyMap<string, string>,
    found: readonly string[],
    moved: (abs: string, oid: string | undefined) => boolean,
  ): string[] {
    const { workspaceRoot, gitFilesCache, runStartedAtMs } = this.args.run
    const repos = new Map<string, { was: Map<string, string>; found: string[] }>()
    const repoOf = new Map<string, string>()
    const at = (abs: string): { was: Map<string, string>; found: string[] } => {
      const dir = path.dirname(abs)
      let repo = repoOf.get(dir)
      if (repo === undefined)
        repoOf.set(dir, (repo = gitFilesCache!.nestedRepo(dir) ?? workspaceRoot))
      let group = repos.get(repo)
      if (group === undefined) repos.set(repo, (group = { was: new Map(), found: [] }))
      return group
    }
    for (const [abs, oid] of was) at(abs).was.set(abs, oid)
    for (const abs of found) at(abs).found.push(abs)
    return [...repos].flatMap(([repo, group]) =>
      // `HEAD`'s log is asked of the workspace's repository only.
      broughtByGit(
        repo,
        group.was,
        group.found,
        repo === workspaceRoot ? moved : () => true,
        onSourceDisk(runStartedAtMs),
      ),
    )
  }

  /** Whether `HEAD` went to other files since the run began: a commit of what lies here is no such move. */
  private headMoved(): boolean {
    const { run } = this.args
    return run.gitFilesCache!.switchedSince(run.runStartedAtMs, run.workspaceRoot)
  }

  /**
   * Whether the first attempt left every file it found, asked before a retry
   * only the run history wants: no copy was kept to put one back.
   */
  foundIntact(): boolean {
    return [this.committedBefore, this.wsCommittedBefore].every(
      (m) => this.found.moved(m).length === 0,
    )
  }

  /**
   * Whether what lies there is the work the key names, as a save asks. False where its run
   * removed a committed file its clean left (`committedKept`): no entry replays that.
   */
  async own(key: string): Promise<boolean> {
    // Saved over since the command ended: an entry of it would call it the task's.
    this.late ??= this.writtenOver()
    // One the retry left as it was is no work of the command's.
    for (const [abs, was] of this.stagedSince) {
      const st = heldStat(abs)
      if (st !== undefined && identityOf(st) === was) this.edited ??= abs
    }
    if (this.late !== undefined)
      return this.unsaved(
        `${relPosix(this.args.run.workspaceRoot, this.late)} was changed after the task's key was taken: that change is kept`,
      )
    if (this.deleted !== undefined)
      return this.unsaved(
        `${relPosix(this.args.run.workspaceRoot, this.deleted)}, a committed output, was deleted before it ran, and it no longer writes it: it stays deleted`,
      )
    const lying = this.leftLying()
    if (lying !== undefined)
      return this.unsaved(
        `${relPosix(this.args.run.workspaceRoot, lying)} is of an earlier build: the next one starts clean`,
      )
    if (this.edited !== undefined)
      return this.unsaved(
        `${relPosix(this.args.run.workspaceRoot, this.edited)} was changed while an attempt that failed ran, and no later attempt wrote it: that change is kept`,
      )
    if (
      this.moved !== undefined &&
      // A command that itself stages bytes an old commit holds, as `commandAdds`.
      !(
        this.staged.has(this.moved) &&
        gitWroteAgain(this.args.run.workspaceRoot, this.args.node.id, key)
      )
    )
      return this.unsaved(
        `git changed ${relPosix(this.args.run.workspaceRoot, this.moved)} while it ran (a pull, a checkout or a stash)`,
      )
    const back = (await this.beingPutBack()) ?? (await this.putBackByGit())
    if (back === undefined && (this.starts?.size ?? 0) > 0)
      gitLeftAlone(this.args.run.workspaceRoot, this.args.node.id)
    if (back !== undefined && !this.commandAdds(back, key)) {
      this.edited = back
      return this.unsaved(
        `git put ${relPosix(this.args.run.workspaceRoot, back)} back while it ran (a checkout, a stash or a reset)`,
      )
    }
    const gone = this.markWent()[0]
    if (gone !== undefined) {
      // There as the command ended, or git is laying files: not the command's
      // doing (a clean in another terminal, a checkout that has yet to write it
      // back), and what is built on it is not saved either.
      const lies = lstatOrAbsent(gone) !== undefined
      if ((this.judged.has(gone) && !lies) || indexTaken(this.args.run.gitFilesCache) !== undefined)
        this.edited = gone
      return this.unsaved(
        `it removed ${relPosix(this.args.run.workspaceRoot, gone)}, a committed file under its outputs, which no hit puts back`,
      )
    }
    return true
  }

  /**
   * An uncached task saves nothing, but what is built on it is saved under
   * its key: whether its committed outputs are its command's.
   */
  async outputsAreItsOwn(key: string): Promise<boolean> {
    this.late ??= this.writtenOver()
    const back = (await this.beingPutBack()) ?? (await this.putBackByGit())
    const byGit = back !== undefined && !this.commandAdds(back, key)
    if (byGit) this.edited = back
    else if (back === undefined && (this.starts?.size ?? 0) > 0)
      gitLeftAlone(this.args.run.workspaceRoot, this.args.node.id)
    const file = this.edited ?? this.late ?? this.moved
    if (file === undefined) return true
    warnOf(this.args.log)(
      `[vx] ${this.args.node.id}: ` +
        relPosix(this.args.run.workspaceRoot, file) +
        (byGit ? ' was put back by git' : ' was changed') +
        ` while it ran — the result stands, but nothing built on it is saved`,
    )
    return false
  }

  /**
   * An output that holds bytes of git's, of this branch or another, written
   * under the lock a git command still holds. A checkout writes all its files
   * first and its index last, so until then nothing tells its file from one
   * the command wrote alike: the index is waited for, and one that never comes
   * (`git commit -a`, its editor open) leaves the file git's.
   */
  private async beingPutBack(): Promise<string | undefined> {
    const { workspaceRoot, gitFilesCache: git, cache } = this.args.run
    if (this.starts === undefined) return undefined
    const locked = indexTaken(git)
    if (locked === undefined) return undefined
    const index = git!.indexNow()?.id
    // The kernel's clock ticks up to 10 ms behind.
    const under = (st: Stats): boolean => st.ctimeMs >= locked.at - 10 && st.ctimeMs <= locked.until
    let back: string | undefined
    const made = new Map<string, Stats>()
    for (const [abs, { at, git: held, now }] of this.starts) {
      const st = heldStat(abs)
      if (st === undefined || identityOf(st) === at || !under(st)) continue
      const is = await cache.memo.hashFile(abs).catch(() => undefined)
      if (is === undefined) continue
      if (is === held || is === now) back ??= abs
      else made.set(abs, st)
    }
    for (const abs of [...(await this.outputsNow()), ...(await this.wsOutputsNow())]) {
      if (this.starts.has(abs)) continue
      const st = heldStat(abs)
      if (st !== undefined && under(st)) made.set(abs, st)
    }
    let theirs = await this.heldByACommit(made)
    back ??= theirs[0]
    if (back === undefined) return undefined
    const until = Date.now() + INDEX_WAIT_MS
    while (git!.indexLocked()?.at === locked.at) {
      if (Date.now() > until) return back
      await Bun.sleep(20)
    }
    theirs = theirs.filter((abs) => {
      const st = heldStat(abs)
      return st !== undefined && identityOf(st) === identityOf(made.get(abs)!)
    })
    // A switch that was stopped writes no index, and leaves the files it laid.
    if (git!.indexNow()?.id === index) return theirs[0]
    return writtenByGit(workspaceRoot, new Map(theirs.map((abs) => [abs, undefined])))
  }

  /** The ones of `files` whose version, as git would store it, some commit holds. */
  private async heldByACommit(files: ReadonlyMap<string, Stats>): Promise<string[]> {
    const { workspaceRoot, runStartedAtMs, cache } = this.args.run
    if (files.size === 0) return []
    const oids = storedOids([...files].filter(([, st]) => st.isFile()).map(([abs]) => abs))
    for (const abs of files.keys()) {
      const oid = oids.get(abs) ?? (await cache.memo.hashFile(abs).catch(() => undefined))
      if (oid !== undefined) oids.set(abs, oid)
    }
    return [...ofACommit(workspaceRoot, oids, onSourceDisk(runStartedAtMs))]
  }

  /**
   * A committed output git wrote over the command's (`git checkout dist` in
   * another terminal): git's version is not what these sources make. Git
   * writes a new file, so one the command wrote in place is not git's.
   */
  private async putBackByGit(): Promise<string | undefined> {
    const { run } = this.args
    if (this.starts === undefined || run.gitFilesCache?.indexMoved() !== true) return undefined
    const asked = new Map<string, readonly string[] | undefined>()
    const made = new Map<string, Stats>()
    for (const [abs, { at, git, now, born }] of this.starts) {
      const was = [git, now].filter((oid) => oid !== undefined)
      if (was.length === 0) continue
      const st = heldStat(abs)
      if (st === undefined || identityOf(st) === at) continue
      // Zero where the disk keeps no such time.
      if (st.birthtimeMs !== 0 && st.birthtimeMs === born) continue
      asked.set(abs, was)
      made.set(abs, st)
    }
    if (made.size > 0 && this.indexes.size > 0) {
      const may = await this.mayHaveMade(made)
      for (const abs of made.keys()) if (!may.has(abs)) asked.delete(abs)
      // Of any version: `git checkout branch -- file` lays another than it held.
      for (const abs of await this.laidByGit(may)) asked.set(abs, undefined)
    }
    // Neither there nor in the index as the command started: a branch brought it.
    const git = run.gitFilesCache
    const since = [...(await this.outputsNow()), ...(await this.wsOutputsNow())].filter(
      (abs) =>
        !this.starts!.has(abs) &&
        git.broughtSince(abs) &&
        // An ignored `dist` reads as brought once the index moved, and had git
        // compare all of it with `HEAD`, once a task.
        (this.cleanArgs.committed(abs) || this.wsCleanArgs.committed(abs)),
    )
    for (const abs of this.broughtTo(new Map(), since, () => this.headMoved()))
      asked.set(abs, undefined)
    return asked.size === 0 ? undefined : writtenByGit(run.workspaceRoot, asked)
  }

  /**
   * The ones of `wrote` git laid another version of since the command began
   * (its index records the file it wrote, or found to hold that version) than
   * the one the command was to start from. One it records as it lies now is
   * `putBackByGit`'s, or what the command staged.
   */
  private async movedUnder(wrote: readonly string[]): Promise<ReadonlySet<string>> {
    const out = new Set<string>()
    const { run } = this.args
    if (wrote.length === 0 || run.gitFilesCache?.indexMoved() !== true) return out
    const added = new Map<string, string>()
    const laid = new Map<string, Stats>()
    const recorded = await recordedByGit(run.workspaceRoot, wrote)
    // Held as the command began and no longer: a merge stopped at a conflict in
    // the file, whose marks the command read, or git took it out.
    for (const abs of wrote) {
      const start = this.starts!.get(abs)
      if (start?.was !== undefined && (start.now ?? start.git) !== undefined && !recorded.has(abs))
        out.add(abs)
    }
    for (const [abs, is] of recorded) {
      const start = this.starts!.get(abs)
      if (start === undefined) continue
      const { was, own, git, now, born } = start
      const had = now ?? git
      const from = own?.id ?? had
      if (was === undefined || from === undefined) continue
      // The version it started from, laid once more: git writes a new file.
      const birth = heldStat(abs)?.birthtimeMs ?? 0
      if (is.oid === from && (birth === 0 || birth === born)) continue
      if (is.ctimeMs <= was.ctimeMs) continue
      if (liesAsRecorded(abs, is.written)) {
        // Git's own version again, over the edit the command started from: a
        // note naming that edit would bring back what the user threw away.
        if (own !== undefined && is.oid === had) this.thrownAway.add(abs)
        else if (is.oid !== had) laid.set(abs, heldStat(abs)!)
        continue
      }
      out.add(abs)
      if (is.oid !== had) added.set(abs, is.oid)
    }
    // Another version than the command wrote: the next one starts from it.
    if (laid.size > 0 && this.indexes.size > 0)
      for (const abs of await this.laidByGit(await this.mayHaveMade(laid))) this.thrownAway.add(abs)
    // Staged by the command, which wrote on after it, not taken from another
    // branch (`git checkout branch -- file`) nor merged by a pull.
    if (added.size > 0) {
      const staged = stagedOnly(run.workspaceRoot, added.keys())
      const theirs = ofACommit(
        run.workspaceRoot,
        new Map([...staged].map((abs) => [abs, added.get(abs)!])),
        onSourceDisk(run.runStartedAtMs),
      )
      for (const abs of staged) if (!theirs.has(abs)) out.delete(abs)
    }
    if (out.size > 0) this.staged = stagedOnly(run.workspaceRoot, out)
    return out
  }

  /** `IndexWatch.mayHaveMade`, each file asked of the repository that holds it (a submodule's own). */
  private async mayHaveMade(files: ReadonlyMap<string, Stats>): Promise<Map<string, boolean>> {
    const { workspaceRoot, gitFilesCache } = this.args.run
    const out = new Map<string, boolean>()
    const held = new Map<string, Map<string, Stats>>()
    for (const [abs, st] of files) {
      const nested = gitFilesCache?.nestedRepo(path.dirname(abs))
      const repo = nested !== undefined && this.indexes.has(nested) ? nested : workspaceRoot
      held.set(repo, (held.get(repo) ?? new Map<string, Stats>()).set(abs, st))
    }
    for (const [repo, of] of held)
      for (const [abs, sure] of (await this.indexes.get(repo)?.mayHaveMade(workspaceRoot, of)) ??
        [])
        out.set(abs, sure)
    return out
  }

  /**
   * The ones of `may` git laid: made while it held its index's lock, of a
   * version a commit holds. `git add -A` records what the command writes under
   * that lock just so.
   */
  private async laidByGit(may: ReadonlyMap<string, boolean>): Promise<ReadonlySet<string>> {
    const { workspaceRoot, runStartedAtMs } = this.args.run
    const sure = [...may].filter(([, made]) => made).map(([abs]) => abs)
    if (sure.length === 0) return new Set()
    const recorded = await recordedByGit(workspaceRoot, sure)
    const oids = new Map([...recorded].map(([abs, { oid }]) => [abs, oid]))
    return ofACommit(workspaceRoot, oids, onSourceDisk(runStartedAtMs))
  }

  private watchIndex(): void {
    this.unwatch()
    const git = this.args.run.gitFilesCache
    if (git === undefined || (this.starts?.size ?? 0) === 0) return
    const { node, run } = this.args
    const dirs = new Set([node.projectDir])
    // Outputs may lie in a repository of their own (`docs`), inside the project too.
    for (const abs of this.starts!.keys()) dirs.add(path.dirname(abs))
    this.indexes.clear()
    this.indexes.set(run.workspaceRoot, new IndexWatch(git))
    for (const dir of dirs) {
      git.watchNested(dir, run.workspaceRoot)
      const nested = git.nestedIndex(dir, run.workspaceRoot)
      // A `.git` with no index is no repository of theirs: the one above holds the files.
      if (nested !== undefined && !this.indexes.has(nested.repo) && existsSync(nested.file))
        this.indexes.set(nested.repo, new IndexWatch(git, nested.file))
    }
    for (const index of this.indexes.values()) index.start()
  }

  /** Whether its outputs are its own is judged: git's index is watched no longer. */
  unwatch(): void {
    for (const index of this.indexes.values()) index.stop()
  }

  /** Whether the command itself runs `git add`: git came after the file, the second time in a row for one key. */
  private commandAdds(abs: string, key: string): boolean {
    const { run, node } = this.args
    const again = gitWroteAgain(run.workspaceRoot, node.id, key)
    const st = heldStat(abs)
    return again && st !== undefined && run.gitFilesCache?.indexBegunAfter(st) === true
  }

  /**
   * A committed output changed since the command's were judged. Asked again
   * once the save has listed its files: `git checkout dist` in between put old
   * ones in the entry.
   */
  writtenOver(): string | undefined {
    for (const [abs, { id, bytes }] of this.judged) {
      const st = heldStat(abs)
      if (st === undefined) continue
      // In a whole-second stamp's own second a save keeps it.
      if (identityOf(st) === id && (bytes === undefined || stampGrainMs(st.ctimeMs) === 0)) continue
      if (bytes === undefined || digestOf(abs) !== bytes) return abs
    }
    return undefined
  }

  /**
   * The committed files the command removed, marked changed: with
   * `clean: false` no clear before it did, and a reader keyed next took git's.
   */
  markWent(): string[] {
    const { gitFilesCache, workspaceRoot } = this.args.run
    const ways = new Map<string, boolean>()
    // A link where git holds the folder (`latest -> v2`) leads to another file: this one went.
    const gone = (f: string): boolean =>
      lstatOrAbsent(f) === undefined || (this.inPlace.has(f) && wayBlocked(workspaceRoot, f, ways))
    const went = foundCommitted(this.committedKept, this.starts).filter(
      (f) => gone(f) && !this.removedBefore.has(f),
    )
    gitFilesCache?.markWorkspaceOutputsChanged(
      workspaceRoot,
      [...went].map((f) => relPosix(workspaceRoot, f)),
    )
    return went
  }

  /** `redate` dates the outputs for vx (`backdateUnsaved`): no one wrote over them by it. */
  async whileDating(redate: () => Promise<void>): Promise<void> {
    this.late ??= this.writtenOver()
    await redate()
    for (const [abs, is] of this.judged) {
      const st = heldStat(abs)
      if (st !== undefined) this.judged.set(abs, { ...is, id: identityOf(st) })
    }
  }

  /** `file` is what someone wrote here while the command ran elsewhere, not what it made. */
  keptEdit(file: string): void {
    this.late ??= file
    this.keptEdits.add(file)
  }

  /** The footer counted it `not saved` and nothing said why; `vx why` reads this line back. */
  private unsaved(why: string): false {
    warnOf(this.args.log)(`[vx] ${this.args.node.id}: ${why} — the result stands, but is not saved`)
    return false
  }

  /**
   * Stamps the committed files a clean found before the first attempt, and
   * before a retry removes one the failed attempt made.
   */
  private checkCommitted(
    root: string,
    rels: readonly string[],
    committed: (abs: string) => boolean,
    before: ReadonlyMap<string, OutputStamp> | undefined,
  ): ReadonlyMap<string, OutputStamp> | undefined {
    if (!this.policy.retryCanFollow) return undefined
    const files = rels.map((r) => path.resolve(root, r)).filter(committed)
    if (before === undefined) {
      const stamps = stampCommitted(files, committed)
      this.keepFound(stamps)
      return stamps
    }
    // Those found are put back by now; one the failed attempt made was not there.
    const git = this.args.run.gitFilesCache
    for (const f of files) {
      if (before.has(f)) continue
      // Staged while it ran, by the attempt or by a user: git's now, as any committed file.
      const st = git?.broughtSince(f) === true ? heldStat(f) : undefined
      if (st === undefined) rmSync(f, { force: true })
      else this.stagedSince.set(f, identityOf(st))
    }
    return before
  }
}

/**
 * What a first attempt's clean deletes that a same-project dependency wrote
 * earlier in this run, collected while it deletes and said after: the
 * config is wrong, and the user is told which task to declare it on.
 * Paths are shown relative to `base` (the project, or the workspace for a
 * root-anchored output).
 */
function upstreamWrites(
  args: ExecuteArgs,
  attempt: number,
  base: string,
): { written: Parameters<typeof cleanOutputs>[0]['written']; say: () => void } {
  // Asked at the first file a clean deletes: the walk passes every group below the task.
  let known: ReturnType<typeof ranBefore> | undefined
  const writers = (): ReturnType<typeof ranBefore> => (known ??= ranBefore(args))
  const found = new Map<string, string[]>()
  const { id: self } = args.node
  return {
    written:
      attempt !== 1
        ? undefined
        : {
            get windows() {
              return writers().map((w) => w.window)
            },
            onWritten: (abs, i) => {
              const id = writers()[i]!.id
              let files = found.get(id)
              if (files === undefined) found.set(id, (files = []))
              files.push(relPosix(base, abs))
            },
          },
    say: () => {
      for (const [id, files] of found) {
        const shown =
          files.length > 3
            ? `${files.slice(0, 3).join(', ')} and ${files.length - 3} more`
            : files.join(', ')
        warnOf(args.log)(
          `[vx] ${self}: its outputs' clean before it ran deleted ${shown}, which ${id} wrote earlier in this run ` +
            `— declare ${files.length === 1 ? 'it' : 'them'} in ${id}'s outputs, or have ${id} write outside ${self}'s outputs`,
        )
      }
    },
  }
}

// A literal output is required, a wildcard is optional, and a task that
// declares outputs writes at least one (M 2026-11-23): once the command
// exited 0, a positive literal path (`dist/index.js`, `dist`) that matches
// nothing fails the task, and so does a run that matched no output at all.
// A wildcard (`dist/**`, `.next/**`) may match nothing beside one that
// matched: a shared list fits a Vite app and a Next app alike. A missing
// output is a pattern against the wrong directory, a sandbox with no write
// grant or an incremental tool that skipped its emit.

const SCAN = { onlyFiles: false, followSymlinks: false, dot: true } as const

/** What `outputMatches` found: the literals that matched nothing fail the task. */
interface OutputMatches {
  /** Positive literal paths that match nothing. */
  readonly required: string[]
  /** Positive wildcard globs that match nothing (allowed). */
  readonly optional: string[]
  /** Positive globs declared. */
  readonly declared: number
}

/** One side of a task's outputs: `outputs.files` under the project, or `outputs.workspaceFiles` under the root. */
export interface OutputSet {
  readonly base: string
  readonly globs: readonly string[]
  /** Paths (absolute) whose files are none of the task's: projects inside this one, `ExecuteResult.foreignOutputs`. */
  readonly nestedDirs: readonly string[]
  /** `outputs.workspaceFiles`: what the save never takes is read from the root. Default `project`. */
  readonly scope?: 'project' | 'workspace'
}

/**
 * The positive literal paths of `sets` that match no path a `!` leaves, or,
 * when no positive glob of any set matched, every one: each fails the task.
 * A wildcard may match nothing beside one that matched.
 */
export function missingOutputs(sets: readonly OutputSet[]): string[] {
  const m = sets.map((s) => outputMatches(s.base, s.globs, s.nestedDirs, s.scope ?? 'project'))
  const required = m.flatMap((x) => x.required)
  const optional = m.flatMap((x) => x.optional)
  const declared = m.reduce((n, x) => n + x.declared, 0)
  return declared > 0 && required.length + optional.length === declared
    ? [...required, ...optional]
    : required
}

/**
 * The positive globs of `globs` (relative to `base`) that match no path a `!`
 * leaves, split into literals and wildcards. Each stops at its first match:
 * `dist/**` costs one directory read, not the walk the save does.
 */
function outputMatches(
  base: string,
  globs: readonly string[],
  nestedDirs: readonly string[],
  scope: 'project' | 'workspace',
): OutputMatches {
  const { positive, negative } = splitNegations(globs)
  const required: string[] = []
  const optional: string[] = []
  if (positive.length === 0) return { required, optional, declared: 0 }
  // Read as the save reads it: `!dist/a` takes back the whole tree there.
  const takenBack = anyTaskGlob(asTrees(negative))
  // What the save never takes (an installed file a wildcard reaches, vx's
  // own) is no match: counted, the task passed and saved an empty entry.
  const excluded = outputExcluded(globs, scope, base)
  const nested = nestedDirs
    .map((d) => path.relative(base, d))
    .filter((r) => r !== '' && !r.startsWith('..'))
  const kept = (rel: string): boolean =>
    !takenBack(rel) &&
    !excluded(rel) &&
    !keptOpen(rel) &&
    !nested.some((n) => rel === n || rel.startsWith(`${n}/`))
  for (const g of positive) {
    // `{out/,lib/}` with `out` a file and `lib/` a folder matched, and the
    // save took the file a folder was declared for: as `out/` alone, it fails.
    if (folderWrittenAsFile(base, [g]).length > 0) required.push(g)
    else if (matchesAny(base, g, kept)) continue
    // `app/[id]/out.js` typed for the folder of that name, which is there: a
    // class matching nothing, so a hit restored without it in silence.
    else if (literalPath(normalizeGlob(g)) === null && bracketLiteralHint([[base, g]]) === '')
      optional.push(g)
    else required.push(g)
  }
  return { required, optional, declared: positive.length }
}

/**
 * The first path each positive glob of `globs` matches inside a project
 * nested in `base` (`nestedDirs`, absolute), which `missingOutputs` never
 * counts: on a failure's path only, what its line names.
 */
export function nestedOutputMatches(
  base: string,
  globs: readonly string[],
  nestedDirs: readonly string[],
): string[] {
  const { positive, negative } = splitNegations(globs)
  const takenBack = anyTaskGlob(asTrees(negative))
  const nested = nestedDirs
    .map((d) => path.relative(base, d))
    .filter((r) => r !== '' && !r.startsWith('..'))
  if (nested.length === 0) return []
  const inNested = (rel: string): boolean =>
    !takenBack(rel) && nested.some((n) => rel === n || rel.startsWith(`${n}/`))
  return positive.flatMap((g) => {
    const hit = firstMatch(base, g, inNested)
    return hit === null || hit === true ? [] : [hit]
  })
}

/**
 * The first path each positive glob of `globs` matches that the save never
 * takes (`outputExcluded`): on a failure's path only, what its line names.
 */
export function unsavedOutputMatches(
  base: string,
  globs: readonly string[],
  scope: 'project' | 'workspace',
): string[] {
  const { positive, negative } = splitNegations(globs)
  const takenBack = anyTaskGlob(asTrees(negative))
  const excluded = outputExcluded(globs, scope, base)
  const unsaved = (rel: string): boolean => !takenBack(rel) && excluded(rel)
  return positive.flatMap((g) => {
    const hit = firstMatch(base, g, unsaved)
    return hit === null || hit === true ? [] : [hit]
  })
}

function matchesAny(base: string, glob: string, kept: (rel: string) => boolean): boolean {
  return firstMatch(base, glob, kept) !== null
}

/** The first kept path `glob` matches; `true` for a directory it cannot list. */
function firstMatch(
  base: string,
  glob: string,
  kept: (rel: string) => boolean,
): string | true | null {
  // `out/` names a folder: a file of that name is no match (M 2026-11-24),
  // as each alternative of `{out/,lib/}` does.
  for (const alt of braceAlternatives(glob)) {
    const hit = firstMatchOne(base, alt, kept)
    if (hit !== null) return hit
  }
  return null
}

function firstMatchOne(
  base: string,
  glob: string,
  kept: (rel: string) => boolean,
): string | true | null {
  const folder = glob.endsWith('/')
  for (const tree of asTrees([glob])) {
    if (isLiteralPattern(tree)) {
      const abs = path.join(base, tree)
      if (kept(tree) && (folder ? isDir(abs) : savable(abs))) return tree
      continue
    }
    const prefix = staticPrefix(tree)
    const from = prefix === '' ? 'folder' : folderAt(path.join(base, prefix))
    // A link to a directory is listed by its own name, which a glob reaching
    // below it does not match: its target holds the outputs.
    if (from === 'link' && kept(prefix)) return prefix
    if (from === undefined) continue
    // `dir/**` left empty matched nothing: the clean keeps the root, so an
    // empty one is no sign the command wrote. A literal `dir` is required
    // as itself, and the clean removes it.
    // Synchronous: it stops at the first match, and the async scan's answer
    // waited its turn on a busy run's loop with the task's slot held (1.1 ms
    // a build on the bench's cold run, against 0.05 ms).
    try {
      // From its own folder: `Bun.Glob` lists every folder on the way down, and
      // one holding a folder per package cost each save packages.
      const at = prefix !== '' && from !== 'other' ? `${prefix}/` : ''
      const scan = taskGlob(tree.slice(at.length)).scanSync({ ...SCAN, cwd: path.join(base, at) })
      for (const below of scan) {
        const rel = at + below
        if (below !== '' && kept(rel) && held(path.join(base, rel))) return rel
      }
    } catch {
      // A directory it cannot list holds something: the save names it.
      return true
    }
  }
  return null
}

/**
 * Whether the save holds what a wildcard reached: a folder only while empty.
 * `deep/*` over `deep/a/f` passed and saved nothing. A path no lstat reaches
 * (a name that is not UTF-8) counts, so the save refuses it by name.
 */
function held(abs: string): boolean {
  if (lstatOrAbsent(abs)?.isDirectory() !== true) return true
  try {
    return readdirSync(abs).length === 0
  } catch {
    return true
  }
}

function staticPrefix(glob: string): string {
  const parts = glob.split('/')
  const i = parts.findIndex((p) => !isLiteralPattern(p))
  return parts.slice(0, i).join('/')
}

function exists(abs: string): boolean {
  try {
    return lstatOrAbsent(abs) !== undefined
  } catch {
    return false
  }
}

/** A file, link or directory: what a save holds. A FIFO, socket or device it never does. */
function savable(abs: string): boolean {
  try {
    const st = lstatOrAbsent(abs)
    return st !== undefined && (st.isFile() || st.isSymbolicLink() || st.isDirectory())
  } catch {
    return false
  }
}

/** The positive literals of `globs` that name a FIFO, socket or device: what a failure's line names. */
export function specialOutputs(base: string, globs: readonly string[]): string[] {
  return asTrees(splitNegations(globs).positive).filter(
    (t) => isLiteralPattern(t) && exists(path.join(base, t)) && !savable(path.join(base, t)),
  )
}

function isDir(abs: string): boolean {
  try {
    return statOrAbsent(abs)?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * The trailing-slash outputs of `globs` (relative to `base`) that name a
 * file, not the folder they declare: why such a glob matched nothing.
 */
export function folderWrittenAsFile(base: string, globs: readonly string[]): string[] {
  return globs.flatMap(braceAlternatives).flatMap((g) => {
    if (!g.endsWith('/')) return []
    const rel = stripTrailingSlash(normalizeGlob(g))
    const abs = path.join(base, rel)
    return exists(abs) && !isDir(abs) ? [rel] : []
  })
}

/** What stands at `abs`, in one look: a folder, a link to one, something else, or nothing. */
function folderAt(abs: string): 'folder' | 'link' | 'other' | undefined {
  try {
    const st = lstatOrAbsent(abs)
    if (st === undefined) return undefined
    if (st.isDirectory()) return 'folder'
    return st.isSymbolicLink() && isDir(abs) ? 'link' : 'other'
  } catch {
    return undefined
  }
}

/**
 * The files a sandboxed task wrote under its own write grants inside the
 * project since `sinceMs`: where its writes went when its declared outputs
 * matched nothing (`dist/` written, `build/**` declared). What the disk
 * holds under the grants, no tool's word. A glob grant is walked from its
 * literal folder; installed packages and their caches (`node_modules`) are
 * never named. At most `cap` files are looked at: `more` says it stopped.
 */
export function writtenUnderGrants(
  projectDir: string,
  grants: readonly string[],
  sinceMs: number,
  cap = 2000,
): { files: string[]; more: boolean } {
  const found = new Set<string>()
  let seen = 0
  let more = false
  const walk = (abs: string): void => {
    if (more) return
    let st
    try {
      st = lstatSync(abs)
    } catch {
      return
    }
    if (st.isDirectory()) {
      if (path.basename(abs) === 'node_modules') return
      let names: string[]
      try {
        names = readdirSync(abs)
      } catch {
        return
      }
      for (const n of names) walk(path.join(abs, n))
    } else if (st.isFile()) {
      if (seen++ >= cap) more = true
      else if (st.mtimeMs >= sinceMs) found.add(path.relative(projectDir, abs))
    }
  }
  for (const g of grants) {
    if (g === '' || path.isAbsolute(g) || g.startsWith('~')) continue
    const abs = path.resolve(projectDir, literalPath(g) ?? grantPrefix(g))
    if (abs === projectDir || !abs.startsWith(`${projectDir}${path.sep}`)) continue
    if (abs.split(path.sep).includes('node_modules')) continue
    walk(abs)
  }
  return { files: [...found].sort(), more }
}

/** `files` where each lies under `root`; none that lies outside. */
function behindLinks(root: string, files: readonly string[]): string[] {
  const real = (p: string): string | undefined => {
    try {
      return realpathOf(p)
    } catch {
      // quiet: gone since the walk, it is no file to start from
      return undefined
    }
  }
  const dirs = new Map<string, string | undefined>()
  const top = real(root)
  const dirOf = (dir: string): string | undefined => {
    const at = real(dir)
    if (at === undefined || top === undefined) return undefined
    const rel = path.relative(top, at)
    return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : path.join(root, rel)
  }
  return files.flatMap((f) => {
    const dir = path.dirname(f)
    if (!dirs.has(dir)) dirs.set(dir, dirOf(dir))
    const at = dirs.get(dir)
    return at === undefined ? [] : [path.join(at, path.basename(f))]
  })
}

/** Whether git ignores a file, by the paths it listed as ignored (a folder with its `/`). */
function ignoredBy(root: string, listed: readonly string[]): (abs: string) => boolean {
  const paths = new Set(listed)
  return (abs) => {
    const rel = relPosix(root, abs)
    if (paths.has(rel)) return true
    for (let at = rel.indexOf('/'); at !== -1; at = rel.indexOf('/', at + 1))
      if (paths.has(rel.slice(0, at + 1))) return true
    return false
  }
}
