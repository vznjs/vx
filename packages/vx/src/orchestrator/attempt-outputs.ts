// vx's own work on a miss's declared outputs around each attempt: the clean
// before it (or, for an additive task, the stamp), and after a pass, which
// files are the task's own to save. What it finds that no entry could
// replay (a removed committed file, a found file a failed attempt touched)
// makes `own()` answer undefined: the task saves nothing. A declared output
// the pass never wrote, if a literal path, fails it (`missingOutputs`).

import path from 'node:path'
import { laidRows } from './laid-rows.js'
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
  cleanOutputPaths,
  cleanOutputs,
  cleanWorkspaceOutputs,
  committedFiles,
  keptOpen,
  type OutputStamp,
  ownOutputsSince,
  ownWorkspaceOutputsSince,
  resolveOutputs,
  resolveOutputTree,
  resolveWorkspaceOutputs,
  resolveWorkspaceOutputTree,
  stampCommitted,
  stampOutputs,
  stampWorkspaceOutputs,
  doubtedSinceBoot,
  hollowAsMade,
  taskEntryHashes,
  entryCommand,
  indexOids,
  writeIndexBlobs,
  broughtByGit,
  ofACommit,
  storedOids,
  liesAsRecorded,
  recordedByGit,
  stagedOnly,
  writtenByGit,
  type TaskInputComponent,
} from '../cache/index.js'
import {
  fsClockNow,
  onSourceDisk,
  runClockDir,
  stampGrainMs,
  LINK_MODE,
  type OutputFileRow,
  timesMayMove,
  WORKSPACE_OUTPUT_PREFIX,
} from '../memo/index.js'
import { OutputsFailed, type TaskNode } from '../graph/index.js'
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
  MASKED,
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
  xxh3hex,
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
import {
  movedBy,
  noteTook,
  noteJoined,
  lastJoined,
  noteHollow,
  lastHollow,
  dropTook,
  addedAs,
  lastAdded,
  addedMayGo,
  lastUnknown,
  markedBy,
  noteAddedFiles,
  lastLaid,
  lastTheirs,
  type Took,
  dropInto,
  noteInto,
  tookBack,
  noteOver,
  writesOver,
  lastStamped,
  noteStamped,
  noteLaid,
  noteWork,
  NONE_OLD,
  lastSources,
  sourcesThere,
  sharedOnce,
  madeAsNow,
  madeByGone,
  ranBeside,
  mayMakeSince,
  mayHaveMoved,
  NO_PAGE,
  onlyMadeBy,
  gaveAway,
  everBanner,
  olderTill,
  writtenIn,
  lastMade,
  noteAlone,
  wasAlone,
  hasAdded,
  laidBeside,
  lastAdders,
  madeWithout,
  noteMade,
  type Made,
  noteHere,
  rightsOf,
  withRights,
  sameAdded,
  holdsBytesOf,
  allNamed,
  noteAllNamed,
  noteUnknown,
  stillUnknown,
  type Unknown,
  tookAs,
  wroteLast,
  wasAway,
} from './added-notes.js'
import { FoundOutputs, renamed } from './found-outputs.js'
import {
  lateStamp,
  entriesHold,
  entriesName,
  noteTakenFrom,
  keptAsOwn,
  leftFromHit,
  refusedFor,
  heldAbove,
  indexTaken,
  globsHold,
  ranBefore,
  wroteBefore,
  keptAbove,
  keptBeside,
  wholeAdders,
  madeByNote,
  notUpstreams,
  ranAbove,
  heldByAdders,
  filesOf,
  mayBeMovedUp,
  makesStill,
  olderThanSource,
  wroteAbove,
  mayBeUntold,
  foundIsOwn,
  madeBy,
  heldByAwayAdders,
  madeByAwayUncached,
  lastHere,
  splitOff,
  leftForAdders,
  addedLater,
  ownLeftovers,
  sweptAway,
  upstreamHeld,
  upstreamLaid,
  addersFolders,
  folderAbove,
  foldersNamed,
  upstreamFolders,
  addedLast,
  upstreamOwns,
  upstreamRows,
  upstreamUnsure,
  noteBeside,
  wroteInto,
  madeOfTaken,
  compiles,
  keySeen,
  pagesOf,
  madeHere,
  renamedBy,
  sourcesAbove,
  tookOfUncached,
  sourcesWithAbove,
} from './hit-restore.js'
import {
  additionsTaken,
  lastEnded,
  lastOwnFiles,
  lastGlobs,
  dropCut,
  lastCut,
  leftHalfWay,
  noteWrote,
  noteGlobs,
  noteMixed,
  toStartClean,
  noteStartsClean,
  noteOwnFiles,
  lastRan,
  dropOwnNotes,
  cachedBefore,
  dropMade,
  noteTaken,
  noteDoubted,
  stillDoubted,
  doubtedOwn,
  takenMadeGood,
  noteShort,
  tookFiles,
  noteWholeSince,
  lastWrote,
  wholeSince,
} from './kept-notes.js'
import { hashArgsOf } from './execute-args.js'
import { IndexWatch } from './index-watch.js'
import { bracketLiteralHint } from './miss-save.js'
import {
  heldBlobs,
  heldStat,
  keepsFolder,
  keepsOutputs,
  outputFolders,
  pageStaysGone,
  goneOutputs,
  goneSources,
  describeTaskInputs,
  inputFilesOf,
  inputGone,
  stemOf,
  wipedFolders,
  asFirstSeen,
} from './task-hash.js'
import {
  liesAs,
  noteKeysAbove,
  noteOverNow,
  notePreRun,
  noteRanBefore,
  sharers,
  preRunOf,
} from './pre-run.js'
import type { TaskPolicy } from './task-policy.js'

/** The files a save stores as the task's own; absent fields mean all it declares. */
export interface OwnOutputs {
  ownOutputFiles?: string[]
  ownOutputDirs?: string[]
  ownWsOutputFiles?: string[]
  ownWsOutputDirs?: string[]
}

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

/** A task above that keeps its outputs: which files it is known to have made, and which nothing tells of. */
interface Keeper {
  readonly made: (abs: string) => boolean
  readonly unknown: (abs: string) => boolean
}

/** Whether `abs`, now `st`, holds what it did when `was` noted its `youngBytes`. */
const sameBytes = (abs: string, st: Stats, was: { bytes?: string | undefined }): boolean =>
  was.bytes === undefined || stampGrainMs(st.ctimeMs) === 0 || was.bytes === digestOf(abs)

interface Spared {
  page: (f: string) => boolean
  named: (f: string) => boolean
  /** Only uncached dependants' pages stay: one that loses some has to know. */
  uncached?: true
}

/** What the steps of this run that are not saved left alone of their earlier work: a later step may make it now. */
const inDoubtNow = new WeakMap<ExecuteArgs['run'], Set<string>>()

/** Which step of a run first left a page a later one may have made of another: that step may have found it. */
const leftFirst = new WeakMap<ExecuteArgs['run'], Map<string, string>>()

export class OutputGuard {
  readonly cleanArgs
  readonly wsCleanArgs
  // An ADDITIVE task (its outputs overlap an upstream's, with the edge that
  // orders them) does not clean by glob: the glob selects the upstream's
  // files it adds beside. Its outputs are stamped once before the first
  // attempt, and after a 0 exit its own set is what the run added or
  // changed against that stamp, or found as a save or restore of its own
  // left it (`leftByOwnEntries`); a retry first removes what the failed
  // attempt added (`dropFailedAdditions`) and puts back what it changed. What
  // an earlier run left goes before the first (`clearEarlierRun`).
  private stampedBefore: ReadonlyMap<string, OutputStamp> | undefined
  private wsStampedBefore: ReadonlyMap<string, OutputStamp> | undefined
  /** The empty folders there with them: no work of its command's. */
  private readonly emptyBefore = new Set<string>()
  /** The folders found with them, each with the rights it had. */
  private readonly foldersBefore = new Map<string, number>()
  private readonly wsEmptyBefore = new Set<string>()
  /** A found file only an upstream with no entry may also own (`upstreamUnsure`). */
  private unsure: string | undefined
  /** Committed files a task before this one laid, with no note, as the command found them. */
  private readonly passedBy = new Map<string, { at: string; bytes?: string | undefined }>()
  /** Those of `passedBy` that held git's version: what the command started from. */
  private readonly passedAsGits = new Set<string>()
  /** Those with a note, of the task that laid them: its doubt stands. */
  private readonly noted = new Set<string>()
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
  /**
   * Committed files behind a link as the command was due, in a folder tasks share:
   * no one deleted them, and git's version stays, as in a clean checkout.
   */
  private readonly behindLink = new Set<string>()
  /** The ones of `moved` that are staged: the command may have done it. */
  private staged: ReadonlySet<string> = new Set()
  private deleted: string | undefined
  /** What lay in the outputs as a command started that they were not cleaned for (`asItLies`). */
  private readonly lain = new Map<string, string>()
  /** Nothing noted who made `lain` (`unknownFound`). */
  private unknown = false
  /** Whether some of `lain` a run before this one could not tell either (`doubtedOwn`). */
  private doubts = false
  /** Whether one of `lain` may be a task's that never ran here till now (`unknownFound`). */
  private joined = false
  /** Copies made before the first attempt, unsaid (`Note.unsure`). */
  private asked: Unsure[] = []
  /** Copies of the files found, while `retries` can follow. */
  private readonly found: FoundOutputs
  /** The committed outputs this attempt's clean laid as its command starts from them, each to its key part. */
  starting: ReadonlyMap<string, string> | undefined
  /** All its key folds, hashed, with `aboveKeyed` for the tasks it adds to; '' where unknown. */
  private keyedBy = ''

  constructor(
    private readonly args: ExecuteArgs,
    private readonly policy: TaskPolicy,
    /** As an entry of it keeps the command, its secrets masked. */
    private readonly command: string,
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
  async prepare(
    attempt: number,
    held?: ReadonlyMap<string, string>,
    keyRows: readonly TaskInputComponent[] = [],
  ): Promise<void> {
    const { args, policy, cleanArgs, wsCleanArgs } = this
    const { node } = args
    const above = node.addsToOutputsOf ?? []
    if (above.length > 0 || args.run.overlapping?.has(node.id) === true) noteKeysAbove(args)
    const steps = keyRows.length > 0 ? await this.aboveKeyed(above) : undefined
    if (steps !== undefined) {
      const own = keyRows.filter((r) => r.kind !== 'upstream' || !above.includes(r.name))
      this.keyedBy = xxh3hex(JSON.stringify([own, steps]))
    }
    const { outputs, wsOutputs, additive, write, cleans, keepOutputs, retryCanFollow } = policy
    // A deferred task (`--cache-download`) cleans too: its files stay remote,
    // and what stayed here would be the last build's beside a green run.
    // The first attempt under `clean: false` finds its last outputs (tsc's
    // `.tsbuildinfo`), unless part of them is gone (`halfGone`), a run stopped
    // or killed left them half way, or some are a later task's no entry holds.
    // An uncached task cleans too: its outputs are its own, not the cache's.
    // An additive one never cleans by glob (its upstream's files are there):
    // its retry removes what the failed attempt added, whatever the cache
    // policy, as an exclusive task's clean does.
    // Laid again, a tool's record would name pages that are not there: ones git
    // holds none of (an edit of theirs popped from a stash), or that stay gone.
    // Not where a task before it took files away: what is there lacks pages too.
    let asIsHere: ReadonlyMap<string, string> | undefined
    // A `.gitkeep` is no record.
    const lays = held !== undefined && [...held].some(([abs, oid]) => !keepsFolder(abs, oid))
    if (keepOutputs && attempt === 1 && held !== undefined && lays && !additionsTaken(args))
      if (
        (await this.fromEdit(held)) ||
        // Of a record popped from a stash too: it names no page its tool removed.
        // With no source gone, a page missing beside it is one to build again.
        (inputGone({ node, ...args.run }) &&
          [...held.keys()].every((abs) => heldStat(abs) === undefined) &&
          (await this.strayRecord(held))) ||
        pageStaysGone({ node, ...args.run }, held, args.run.overlapping?.get(node.id) ?? [])
      ) {
        asIsHere = held
        held = undefined
        leftAsIs.set(args.run, (leftAsIs.get(args.run) ?? new Set()).add(node.id))
      }
    // Nor does the clean of a task before it lay the record.
    if (!keepOutputs && attempt === 1 && held !== undefined) {
      const outside = node.outsideAdders ?? []
      for (const a of [...(args.run.overlapping?.get(node.id) ?? []), ...outside]) {
        if (a.config.cache !== true || !keepsOutputs(a, args.run.cleanOutputs)) continue
        // One not in this run lays no page with it: committed so, it named one that isn't there.
        if (!pageStaysGone({ node: a, ...args.run }, held, [], outside.includes(a))) continue
        // One of this task's own that that one wrote again is laid as ever.
        const own = entriesHold(args, node, false)
        const names = entriesHold(args, a, false)
        held = new Map([...held].filter(([f]) => own(f) || !names(f) || heldStat(f) === undefined))
      }
    }
    // Nor does one that adds to such a task's lay a page that task went on from.
    const asIs = leftAsIs.get(args.run)
    if (asIs !== undefined && node.addsToOutputsOf?.some((id) => asIs.has(id)) === true)
      held = held && new Map([...held].filter(([abs]) => heldStat(abs) === undefined))
    if (attempt === 1 && keepOutputs && (node.outputsAddedToBy?.length ?? 0) > 0)
      this.popped = await this.strayRecord(held)
    const stamps = additive && (write || cleans)
    const lies = attempt === 1 && cleans && !additive && (await this.asItLies(held))
    if (lies) await this.noteLain()
    const alone = !additive && (node.outputsAddedToBy ?? []).length === 0 && !this.wipedNow().any
    const clean =
      cleans &&
      !additive &&
      !lies &&
      !(
        keepOutputs &&
        attempt === 1 &&
        // Git's versions go back below: a tool's state file (`.tsbuildinfo`)
        // tells of the last build's, and it would write only what changed.
        (held?.size ?? 0) === 0 &&
        !leftHalfWay(args) &&
        !this.owesClean &&
        !(
          (this.fileGone() ||
            this.lacksTaken() ||
            wasAway(args.run, node, args.run.overlapping?.get(node.id) ?? [])) &&
          !((await this.strayRecord(held)) && (await this.recordStays()))
        ) &&
        // All there is since `rm -rf dist` a failed build made: its record may name pages it never wrote.
        !(alone && wipedSince(args.run.workspaceRoot, node.id)) &&
        !(await this.halfGone()) &&
        ((await this.strayRecord(held)) || !(await this.unknownFound())) &&
        !(await this.cutShort(held))
      )
    if (clean && keepOutputs) dropCut(args)
    this.committedKept = []
    this.starting = undefined
    if (attempt === 1 && keepOutputs && this.wipedNow().any)
      noteWiped(args.run.workspaceRoot, node.id, true)
    if (attempt > 1) this.putBackFound()
    // An additive task leaves what the tasks it adds to laid: their work.
    const laid = additive ? this.laidAbove() : undefined
    const known = held
    if (held !== undefined && laid !== undefined)
      // What is not there no task laid, whatever its globs say.
      held = new Map([...held].filter(([f]) => !laid(f) || heldStat(f) === undefined))
    // A worker has only its checkout to go on from: it is given what lies here
    // (`''`: not git's), but for what a task before this one laid.
    if (asIsHere !== undefined)
      this.starting = new Map(
        [...asIsHere]
          .filter(([f]) => laid?.(f) !== true)
          .map(([f, id]) => [f, args.run.gitFilesCache?.cleanAtListing(f) === undefined ? '' : id]),
      )
    const spared =
      cleans && !additionsTaken(args) ? await this.sparedPages(attempt, held, known) : undefined
    // Nor does git's version go over one: this task's entry names each that git
    // holds, whoever wrote it.
    if (spared !== undefined && held !== undefined)
      held = new Map([...held].filter(([f]) => !spared.named(f) || heldStat(f) === undefined))
    if (cleans && held !== undefined) {
      // The key folded what the command starts from (git's version, or an
      // edit of the user's), not the bytes an earlier build left: one that
      // reads or appends to them saves what a clean checkout builds.
      if (!additive) this.clearWay(held)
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
    if (
      !isLocalExecutor(args.executor) &&
      keepOutputs &&
      attempt === 1 &&
      git !== undefined &&
      !additionsTaken(args)
    ) {
      // Through a committed link (`dist -> build`), each where it lies: git names it there.
      const here = behindLinks(
        args.run.workspaceRoot,
        [...(await this.outputsNow()), ...(await this.wsOutputsNow())].filter(
          (f) => laid?.(f) !== true,
        ),
      )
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
    if (attempt === 1 && cleans) await this.clearLaterWriters()
    if (attempt === 1 && cleans && (keepOutputs || additive) && !this.unknown)
      await this.clearAway()
    if (attempt === 1 && cleans && (keepOutputs || additive)) await this.clearMoved(keepOutputs)
    if (stamps && attempt === 1) await this.clearEarlierRun(held, spared?.page)
    if (stamps && outputs.length > 0) {
      const endStamp = span('miss: stamp outputs')
      if (this.stampedBefore === undefined) {
        this.stampedBefore = await stampOutputs(cleanArgs, this.emptyBefore)
        this.noteFolders(node.projectDir, this.stampedBefore.keys(), this.emptyBefore)
        this.keepFound(this.stampedBefore)
      } else {
        const empty = new Set<string>()
        const rels = await this.dropFailedAdditions(
          node.projectDir,
          outputs,
          this.stampedBefore,
          cleanArgs.committed,
          await ownOutputsSince(cleanArgs, this.stampedBefore, undefined, undefined, empty),
          { now: empty, before: this.emptyBefore },
          () => resolveOutputs(cleanArgs),
        )
        args.run.gitFilesCache?.markOutputsChanged(node.projectDir, rels)
      }
      endStamp()
    } else if (clean && outputs.length > 0) {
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
        ...(spared === undefined
          ? {}
          : { committed: (f: string) => cleanArgs.committed(f) || spared.page(f) }),
        beforeRun: true,
        kept: this.committedKept,
        written: watch.written,
      })
      if (spared !== undefined) {
        this.committedKept = this.committedKept.filter(cleanArgs.committed)
        for (const f of await this.outputsNow())
          if (!cleanArgs.committed(f) && spared.page(f)) this.spared.set(f, heldStat(f)?.ctimeMs)
      }
      endClean()
      watch.say()
      args.run.gitFilesCache?.markOutputsChanged(node.projectDir, cleanedRels)
      const gone = cleanedRels
        .map((r) => path.join(node.projectDir, r))
        .filter((f) => spared?.page(f) !== true)
      if (cleanedRels.length > 0 && (spared === undefined || spared.uncached))
        tookFiles(args, wholeAdders(args, gone))
      noteTakenFrom(args, gone)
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
    if (stamps && wsOutputs.length > 0) {
      // A root-anchored addition is stamped as the project one above: a
      // glob clean deleted the upstream's files before this task, which
      // reads them, ran.
      if (this.wsStampedBefore === undefined) {
        this.wsStampedBefore = await stampWorkspaceOutputs(wsCleanArgs, this.wsEmptyBefore)
        this.noteFolders(args.run.workspaceRoot, this.wsStampedBefore.keys(), this.wsEmptyBefore)
        this.keepFound(this.wsStampedBefore)
      } else {
        const empty = new Set<string>()
        const rels = await this.dropFailedAdditions(
          args.run.workspaceRoot,
          wsOutputs,
          this.wsStampedBefore,
          wsCleanArgs.committed,
          await ownWorkspaceOutputsSince(
            wsCleanArgs,
            this.wsStampedBefore,
            undefined,
            undefined,
            empty,
          ),
          { now: empty, before: this.wsEmptyBefore },
          () => resolveWorkspaceOutputs(wsCleanArgs),
        )
        args.run.gitFilesCache?.markWorkspaceOutputsChanged(args.run.workspaceRoot, rels)
      }
    } else if (clean && wsOutputs.length > 0) {
      // Root-anchored deletions can land in other projects' dirs; mark
      // them so stale per-project git snapshots can't survive the wipe.
      const watch = upstreamWrites(args, attempt, args.run.workspaceRoot)
      const cleanedWsRels = await cleanWorkspaceOutputs({
        ...wsCleanArgs,
        ...(spared === undefined
          ? {}
          : { committed: (f: string) => wsCleanArgs.committed(f) || spared.page(f) }),
        beforeRun: true,
        kept: this.committedKept,
        written: watch.written,
      })
      watch.say()
      if (spared !== undefined) {
        this.committedKept = this.committedKept.filter(
          (f) => cleanArgs.committed(f) || wsCleanArgs.committed(f),
        )
        for (const f of await this.wsOutputsNow())
          if (!cleanArgs.committed(f) && !wsCleanArgs.committed(f) && spared.page(f))
            this.spared.set(f, heldStat(f)?.ctimeMs)
      }
      args.run.gitFilesCache?.markWorkspaceOutputsChanged(args.run.workspaceRoot, cleanedWsRels)
      const wsGone = cleanedWsRels
        .map((r) => path.join(args.run.workspaceRoot, r))
        .filter((f) => spared?.page(f) !== true)
      if (cleanedWsRels.length > 0 && (spared === undefined || spared.uncached))
        tookFiles(args, wholeAdders(args, wsGone))
      noteTakenFrom(args, wsGone)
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
      this.starts = await this.committedStarts(clean, held, laid)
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
    for (const abs of this.passedBy.keys()) lay.set(abs, contentOf(abs, heldStat(abs)))
    for (const [abs, start] of this.starts ?? [])
      lay.set(abs, attempt > 1 ? contentOf(abs, heldStat(abs)) : contentOf(abs, start.was, start))
    this.again = lay.size > 0 ? () => this.lookAtChanged(lay, held) : undefined
    // What a dependant adds here survives the clean: stamped once it is
    // done, a file this run then leaves as it was is told from one it wrote
    // (`upstreamUnsure`).
    // One that adds to it may be out of the config on this branch only: what the note
    // holds is kept up.
    if (attempt === 1 && this.policy.keepOutputs && node.config.cache !== true)
      this.madeBefore =
        lastMade(args.run.workspaceRoot, node.id) ?? cachedBefore(args) ?? (await this.madeAsOne())
    // One step made two: the later one may make now what this one made till then.
    const before = this.madeBefore
    const split =
      before === undefined
        ? undefined
        : (splitOff(args, () => [...before.made].some(this.madeByEarlier(before))) ??
          this.joinedSince(before))
    if (before !== undefined && split !== undefined) {
      this.madeBefore = {
        ...before,
        made: new Set([...before.made].filter((f) => !split(f))),
        unknown: new Set([...before.unknown, ...[...before.made].filter(split)]),
      }
      // What is built on them is not saved, while they lie there (`outputsAreItsOwn`).
      const either = [...before.made].filter((f) => split(f) && !this.committed(f))
      noteDoubted(args, [...new Set([...doubtedOwn(args), ...either])])
      // Nor does the note on what it wrote tell of them.
      const laid = [...lastLaid(args.run.workspaceRoot, node.id)].filter(([f]) => !split(f))
      noteLaid(args.run.workspaceRoot, node.id, new Map(laid))
    }
    // As one step under the later one's name: what that build added is in no note of this task.
    const under = before && this.joinedUnder(args.run.overlapping?.get(node.id) ?? [])
    if (under !== undefined) {
      const last = this.madeBefore!
      const now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
      const either = now.filter((f) => under(f) && !last.made.has(f))
      this.madeBefore = { ...last, unknown: new Set([...last.unknown, ...either]) }
      const mayGo = either.filter((f) => !this.committed(f))
      noteDoubted(args, [...new Set([...doubtedOwn(args), ...mayGo])])
    }
    if (before !== undefined) stillDoubted(args, (f) => heldStat(f) !== undefined)
    // One that adds to it is new in the config: what lies there is this task's.
    const adders = args.run.overlapping?.get(node.id) ?? []
    if (attempt === 1) this.foundIsOwn = foundIsOwn(args)
    const ranAlone =
      attempt === 1 &&
      this.madeBefore === undefined &&
      (node.outputsAddedToBy?.length ?? 0) > 0 &&
      this.policy.keepOutputs &&
      node.config.cache !== true
        ? wasAlone(args.run.workspaceRoot, node.id, this.command)
        : undefined
    // One that ran without this task has pages there too.
    if (ranAlone !== undefined && !adders.some((a) => hasAdded(args.run.workspaceRoot, a.id))) {
      // What a task above laid is its own, however often this one is new to the later one.
      const above = upstreamRows(args)
      const root = args.run.workspaceRoot
      // One without an entry: written since its command began, or as its last run left it.
      const ran = (node.addsToOutputsOf ?? []).map((id) => ({
        pre: preRunOf(args, id),
        laid: lastLaid(root, id),
      }))
      const isAbove = (f: string): boolean =>
        above?.(f) === true ||
        ran.some(({ pre, laid }) => {
          if (pre !== undefined && !liesAs(f, pre.get(f))) return true
          const [was, st] = [laid.get(f), heldStat(f)]
          return was !== undefined && st !== undefined && sameAdded(was, f, st)
        })
      const made = [...(await this.outputsNow()), ...(await this.wsOutputsNow())].filter(
        (f) => !isAbove(f),
      )
      // Of another command: one step made two, as above.
      if (ranAlone === 'another') {
        const either = splitOff(args, () => true)
        noteDoubted(
          args,
          either === undefined ? [] : made.filter((f) => either(f) && !this.committed(f)),
        )
      } else {
        this.madeBefore = { made: new Set(made), unknown: new Set(), running: false }
        const laid = made.flatMap((f): [string, string][] => {
          const st = heldStat(f)
          return st === undefined ? [] : [[f, withRights(addedAs(f, st, undefined, true), st.mode)]]
        })
        noteLaid(args.run.workspaceRoot, node.id, new Map(laid))
      }
    }
    if (
      attempt === 1 &&
      ((node.outputsAddedToBy?.length ?? 0) > 0 || this.madeBefore !== undefined)
    ) {
      const proj =
        outputs.length === 0 ? undefined : (this.stampedBefore ?? (await stampOutputs(cleanArgs)))
      const ws =
        wsOutputs.length === 0
          ? undefined
          : (this.wsStampedBefore ?? (await stampWorkspaceOutputs(wsCleanArgs)))
      notePreRun(args, new Map([...(proj ?? []), ...(ws ?? [])]))
      if (this.madeBefore !== undefined) noteRanBefore(args, lastRan(args))
      // One on another machine touches nothing here until it is over.
      if (this.madeBefore !== undefined && isLocalExecutor(args.executor))
        noteMade(args.run.workspaceRoot, node.id, { ...this.madeBefore, running: true })
    }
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

  /**
   * The committed files that no longer are as they `lay`: saved by a user,
   * over a page an earlier task laid too.
   */
  private async lookAtChanged(
    lay: ReadonlyMap<string, string>,
    held: ReadonlyMap<string, string> | undefined,
  ): Promise<void> {
    const changed = [...lay].flatMap(([abs, at]) => {
      const st = heldStat(abs)
      return st === undefined || contentOf(abs, st) === at ? [] : [abs]
    })
    if (changed.length === 0) return
    for (const [abs, start] of await this.committedStarts(false, held, undefined, changed)) {
      this.starts!.set(abs, start)
      this.passedBy.delete(abs)
      this.passedAsGits.delete(abs)
    }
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
    return pageStaysGone({ node: args.node, ...args.run }, held, []) && this.strayRecord(held)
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

  /** Whether a record popped from a stash lay there as the first attempt began (`strayRecord`). */
  private popped = false
  /** The pages the clean left for a dependant (`sparedPages`), by change time. */
  private readonly spared = new Map<string, number | undefined>()

  private async fromEdit(held: ReadonlyMap<string, string>): Promise<boolean> {
    const git = this.args.run.gitFilesCache
    for (const [abs, id] of held) {
      const oid = git?.stagedOids.get(abs)
      if (oid !== undefined && oid !== id && !(await keptIsGits(this.args, abs, oid))) return true
    }
    return false
  }

  /** By step that keeps its outputs, cached or not, the pages it makes now (`gaveAway`). */
  private gave(cached: boolean, stays: boolean | 'both'): ((abs: string) => boolean)[] {
    const { node, run } = this.args
    return (run.overlapping?.get(node.id) ?? [])
      .filter((a) => (a.config.cache === true) === cached && keepsOutputs(a, run.cleanOutputs))
      .map((a) => gaveAway(run, node, a, stays))
  }

  /** The pages an uncached step that keeps its outputs makes now, and this task did (`gaveAway`). */
  private given(stays: boolean | 'both' = false): (abs: string) => boolean {
    const gave = this.gave(false, stays)
    return (f) => gave.some((to) => to(f))
  }

  /** As `given`, of any later step but a banner, whose note names pages it only marked. */
  private givenSince(): (abs: string) => boolean {
    const { node, run } = this.args
    const gave = (run.overlapping?.get(node.id) ?? [])
      .filter((a) => !everBanner(run.workspaceRoot, a))
      .map((a) => gaveAway(run, node, a))
    return (f) => gave.some((to) => to(f))
  }

  /**
   * The pages a dependant that keeps its outputs made here, where its tool's
   * record is one no clean takes (`strayRecord`): it names them still.
   */
  private async sparedPages(
    attempt: number,
    held?: ReadonlyMap<string, string>,
    /** `held`, with those that a task before this one laid: none of them is a stray. */
    known = held,
  ): Promise<Spared | undefined> {
    const { node, run } = this.args
    const adders = (run.overlapping?.get(node.id) ?? []).filter((a) =>
      keepsOutputs(a, run.cleanOutputs),
    )
    if (adders.length === 0) return undefined
    const own = entriesHold(this.args, node, false)
    if (!(held !== undefined && (await this.fromEdit(held))) && !(await this.strayRecord(known))) {
      // An uncached one's record may lie where no output names it (`keptBeside`).
      const keeps = this.policy.keepOutputs
      const beside = keeps ? keptBeside(this.args) : undefined
      if (beside === undefined) return undefined
      const root = run.workspaceRoot
      const uncached = node.config.cache === true ? undefined : lastMade(root, node.id)
      // Nobody knows what a killed one wrote: it goes, whole or not.
      if (node.config.cache !== true && uncached?.running !== false) return undefined
      const made = uncached?.made
      // A later step that writes into these (a banner) may keep its record there: made anew, they
      // need it gone.
      const into = (a: TaskNode): boolean =>
        [...lastStamped(root, a.id).keys()].some((f) => made?.has(f) === true)
      if (made !== undefined && adders.some(into)) return undefined
      const left = lastOwnFiles(this.args)
      // Of files that lay there before any note, that run could not tell its own from that step's.
      const doubted = doubtedOwn(this.args)
      const pre = attempt > 1 ? preRunOf(this.args, node.id) : undefined
      const steps = run.overlapping?.get(node.id) ?? []
      const lie = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
      const renamed = await Promise.all(steps.map((a) => renamedBy(this.args, a)))
      // With one of a step's files left, all it made stay: its record may be among them.
      const theirs = steps.flatMap((a, i) =>
        lie.some(renamed[i]!) ? [wroteLast(run, a, true)] : [],
      )
      // One this task made till now and that step makes since: an entry of this one names it still.
      const given = this.given(true)
      const untold = await mayBeUntold(this.args, async () => lie)
      const stays = (f: string): boolean =>
        given(f) ||
        theirs.some((made) => made(f) === true) ||
        untold?.(f) === true ||
        ((beside(f) || renamed.some((is) => is(f))) &&
          !own(f) &&
          made?.has(f) !== true &&
          (left?.has(f) !== true || doubted.has(f)))
      // Nor go some of a cached one's, that an old entry or note of this task names, beside its record.
      const whole = new Set(
        steps
          .filter((a) => a.config.cache === true || !keepsOutputs(a, run.cleanOutputs))
          .map((a) => wroteLast(run, a, true))
          .map((by) => lie.filter((f) => by(f) === true))
          .filter((its) => its.some(stays))
          .flat(),
      )
      return {
        named: () => false,
        // One a failed attempt wrote into goes with that attempt's work.
        page: (f) => (stays(f) || whole.has(f)) && (pre === undefined || liesAs(f, pre.get(f))),
        uncached: true,
      }
    }
    const theirs = adders.map((a) => entriesHold(this.args, a, false))
    const named = (f: string): boolean => theirs.some((names) => names(f))
    return { named, page: (f) => !own(f) && named(f) }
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
   * Whether a task others add to finds a file no entry of its own or of theirs
   * holds as it lies (a run of theirs that saved nothing left it): kept, its
   * save would take a dependant's file for its own. Its own last run, saved or
   * not, ended before theirs. An uncached dependant has no entry ever: what it
   * alone made goes, and it makes it again after this one.
   */
  private async unknownFound(): Promise<boolean> {
    const { args, cleanArgs, wsCleanArgs } = this
    const { node, run } = args
    if ((node.outputsAddedToBy?.length ?? 0) === 0 || node.config.cache !== true) return false
    const adders = run.overlapping?.get(node.id) ?? []
    if (adders.length === 0) return false
    const all = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    this.foundAt = new Map(all.map((f) => [f, lstatOrAbsent(f)?.ctimeMs]))
    // Nor does a later run know them for its own: while they lie there it saves nothing.
    let doubted = doubtedOwn(args)
    // One that ran before this one till now is new here by the order alone: in no doubt for good.
    const steps = ranBeside(run, node)
    const off = splitOff(
      args,
      () => this.lastWasAnother(),
      adders.filter((a) => !steps.has(a.id)),
    )
    const split = off ?? this.eithers(adders)
    // One git holds stays there whatever the user deletes.
    const either = all.filter(
      (f) => split(f) && !cleanArgs.committed(f) && !wsCleanArgs.committed(f),
    )
    if (either.length > 0) {
      doubted = new Set([...doubted, ...either])
      noteDoubted(args, [...doubted])
    }
    // One a later step makes since is not this one's, though its entry names it still: but for one
    // of `either`, which this one made for a while, that one not in the config.
    const mayGo = new Set(either)
    const [given, since] = [this.given(), this.givenSince()]
    const gave = (f: string): boolean => given(f) || (!mayGo.has(f) && since(f))
    for (const f of doubted.size === 0 ? [] : all) {
      const st = doubted.has(f) && !gave(f) ? heldStat(f) : undefined
      if (st !== undefined) this.lain.set(f, identityOf(st))
    }
    this.doubts = this.lain.size > 0
    // One that never ran here may do now what this task did till now, inside a script perhaps:
    // its first run, later in this one, tells (`doubtFirst`). What this command leaves waits.
    const inRun = adders.filter((a) => run.laterWriters?.node(a.id) !== undefined)
    const joins = off === undefined ? splitOff(args, () => true, inRun) : undefined
    for (const f of joins === undefined ? [] : all) {
      const st = joins?.(f) === true && !this.committed(f) ? heldStat(f) : undefined
      if (st === undefined || this.lain.has(f)) continue
      this.lain.set(f, identityOf(st))
      this.joined = true
    }
    const own = entriesHold(args, node)
    const theirs = adders.filter((a) => a.config.cache === true).map((a) => entriesHold(args, a))
    const left = lastOwnFiles(args)
    const beside = keptBeside(args)
    const stays = this.awayStays()
    const renamed = await Promise.all(
      adders.map((a) => renamedBy(args, a, false, { id: node.id, again: () => true })),
    )
    // No entry of this task's names them.
    for (const f of all) {
      const st = renamed.some((is) => is(f)) && !own(f) ? heldStat(f) : undefined
      if (st !== undefined) this.spared.set(f, st.ctimeMs)
    }
    const untold = await mayBeUntold(args, async () => all)
    const kept = (f: string): boolean =>
      (beside?.(f) === true && left?.has(f) !== true) ||
      untold?.(f) === true ||
      stays?.(f) === true ||
      renamed.some((is) => is(f))
    const saved = taskEntryHashes(run.cache, node.id).length > 0
    // A dependant's entry names this task's files too where it wrote them again:
    // with none of its own left (evicted), its save would take them for the dependant's.
    if (!saved && all.some((f) => left?.has(f) !== false && theirs.some((holds) => holds(f))))
      return true
    const endedMs = lastEnded(args)
    // On a disk that keeps whole seconds, a dependant's page may be dated as this command's
    // end is: the notes on both tell.
    let noted: ReadonlyMap<string, string>[] | undefined
    const addedThen = (f: string, ctimeMs: number): boolean => {
      if (ctimeMs !== endedMs || stampGrainMs(ctimeMs) === 0 || left?.has(f) !== false) return false
      noted ??= adders.map((a) => lastAdded(run.workspaceRoot, a.id))
      const st = noted.some((n) => n.has(f)) ? heldStat(f) : undefined
      return st !== undefined && noted.some((n) => n.has(f) && sameAdded(n.get(f)!, f, st))
    }
    const ended = (f: string): boolean => {
      const at = lstatOrAbsent(f)?.ctimeMs ?? 0
      return at <= endedMs && !addedThen(f, at)
    }
    const unknown = (committed: (f: string) => boolean) => (f: string) =>
      !own(f) && !theirs.some((holds) => holds(f)) && !committed(f) && !kept(f) && !ended(f)
    let files = (await this.outputsNow()).filter(unknown(cleanArgs.committed))
    let wsFiles = (await this.wsOutputsNow()).filter(unknown(wsCleanArgs.committed))
    // A later step's pages go all or none: a record among those that stay calls the others done.
    // Not all where it is uncached: that record may lie elsewhere.
    const go = new Set([...files, ...wsFiles])
    const wrote = go.size === 0 ? [] : adders.map((a) => ({ a, last: wroteLast(run, a) }))
    const free = (f: string): boolean =>
      !own(f) && !cleanArgs.committed(f) && !wsCleanArgs.committed(f)
    for (const { a, last } of wrote) {
      if (a.config.cache !== true || ![...go].some((f) => last(f) === true)) continue
      const rest = all.filter((f) => !go.has(f) && last(f) === true)
      const its = (f: string): boolean => wrote.every((w) => w.a === a || w.last(f) === false)
      // One it made of pages it took nobody makes again.
      const again = (f: string): boolean => !renamed.some((is) => is(f))
      if (rest.every((f) => free(f) && its(f) && again(f))) for (const f of rest) go.add(f)
    }
    // One that stays for a step keeps the pages of each other that wrote it too.
    for (let was = -1; was !== go.size;) {
      was = go.size
      for (const { last } of wrote)
        if (all.some((f) => !go.has(f) && last(f) === true))
          for (const f of go) if (last(f) === true) go.delete(f)
    }
    files = (await this.outputsNow()).filter((f) => go.has(f))
    wsFiles = (await this.wsOutputsNow()).filter((f) => go.has(f))
    if (go.size === 0) return false
    // A cached one too: under `--no-cache` it ran and saved nothing.
    const adds = adders.map((a) => globsHold(a.projectDir, run.workspaceRoot, a.config.outputs))
    // Named by an entry, or left by a run that saved none (`--no-cache`).
    const inEntry = keptAsOwn(args, node)
    const ours = (f: string): boolean => (inEntry(f) || left?.has(f) === true) && !gave(f)
    const rewritten = (f: string): boolean => adds.some((names) => names(f))
    const another = (f: string): boolean => rewritten(f) && !ours(f)
    // One in doubt may be this task's though a later one wrote it again: gone, nobody makes it.
    // Nor does anyone where a vx without notes left it, till a step writes it again.
    const older = [node, ...adders].some((t) => olderTill(run.workspaceRoot, t.id) > 0)
    const maker = older ? madeBy(args) : undefined
    const makerless = (f: string): boolean => maker?.(f) === 'none'
    const added = (f: string): boolean => another(f) && !doubted.has(f) && !makerless(f)
    // Nothing noted here yet (built outside vx, or its cache is new): all stays, as
    // under one task. A tool whose record lies elsewhere takes it for built.
    if (left === undefined && !saved) {
      // Whose a file a dependant names is, nothing tells: no entry is made of it.
      this.unknown = true
      for (const f of [...files, ...wsFiles].filter(rewritten)) {
        const st = heldStat(f)
        if (st !== undefined) this.lain.set(f, identityOf(st))
      }
      return false
    }
    if (endedMs === Number.NEGATIVE_INFINITY && left === undefined) return true
    if (!files.every(rewritten) || !wsFiles.every(rewritten)) return true
    // A dependant's page beside a record of its that this task's entry names too
    // (both lay in git): gone alone, its tool takes the page for built.
    const found = [...files, ...wsFiles]
    // One its last run left is its own, though a dependant wrote it again: not one it
    // kept unwritten, which may be that record.
    const mine = (f: string): boolean => left?.has(f) === true && !doubted.has(f)
    if (found.some(added) && found.some((f) => !another(f) && !mine(f))) return true
    const rels = files.filter(added).map((f) => relPosix(node.projectDir, f))
    const wsRels = wsFiles.filter(added).map((f) => relPosix(run.workspaceRoot, f))
    await cleanOutputPaths({
      projectDir: node.projectDir,
      rels,
      outputs: this.policy.outputs,
      committed: cleanArgs.committed,
    })
    await cleanOutputPaths({
      projectDir: run.workspaceRoot,
      rels: wsRels,
      outputs: this.policy.wsOutputs,
      committed: wsCleanArgs.committed,
    })
    run.gitFilesCache?.markOutputsChanged(node.projectDir, rels)
    run.gitFilesCache?.markWorkspaceOutputsChanged(run.workspaceRoot, wsRels)
    const taken = [...files, ...wsFiles].filter(added)
    if (taken.length > 0) tookFiles(args, wholeAdders(args, taken))
    noteTakenFrom(args, taken)
    return false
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

  /** What lay in the shared outputs before the command and no entry or note names, its upstreams having left it alone. */
  private readonly unknownBeside = new Set<string>()
  private unknownBefore: Unknown | undefined
  /** Whether the note on what this task added may be older than its last command. */
  private get killedSince(): boolean {
    return this.unknownBefore === undefined || this.unknownBefore.running === true
  }
  /** `unknownBeside` was asked: a step that keeps its files mostly is not. */
  private lookedBeside = false
  /** What an entry of this task holds as it lay before the command. */
  private readonly namedBeside = new Set<string>()
  /** What the last note says this task added, and none above claims since. */
  private readonly notedBeside = new Set<string>()

  /** The outputs `unknownFound` met, by change time. */
  private foundAt: ReadonlyMap<string, number | undefined> | undefined

  /** After a keeper's command: the files that are its own, made under it or its own before. */
  async noteOwn(passed = true): Promise<void> {
    this.looked = { stats: new Map(), gone: new Set() }
    try {
      await this.noteHollow()
      await this.writeNotes(passed)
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

  /** Which files the command left empty or with holes, for `cutShort` of this task and those beside. */
  private async noteHollow(): Promise<void> {
    const { node, run } = this.args
    const { keepOutputs, additive } = this.policy
    if (!keepOutputs && !additive && (node.addsToOutputsOf ?? []).length === 0) return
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

  private foundIsOwn = false

  /** Pages of its own that a later step took: a record left may call them done. */
  private lacks: readonly string[] = []

  /** Whether a page is from a vx that kept no notes: whose it is goes by the config, as it did there. */
  private older(st: Pick<Stats, 'ctimeMs'> | undefined): boolean {
    this.olderTill ??= olderTill(this.args.run.workspaceRoot, this.args.node.id)
    return st !== undefined && st.ctimeMs < this.olderTill
  }
  private olderTill: number | undefined

  private ofOtherWork = NONE_OLD

  private async noteWork(wrote: (f: string) => boolean, passed: boolean): Promise<void> {
    const { run, node } = this.args
    const others = sharers(this.args)
    const alone = others.length === 0
    if (alone && !sharedOnce(run, node.id)) return
    if (!isLocalExecutor(this.args.executor)) {
      // What came from its worker is its work, as a hit's is.
      const laid = filesOf(this.args, node, laidRows(run.cache, node.id) ?? [])
      if (passed && laid.length > 0)
        noteWork(
          run,
          node,
          others,
          laid,
          () => true,
          undefined,
          true,
          run.overlapping?.get(node.id),
        )
      return
    }
    try {
      const now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
      const pre = preRunOf(this.args, node.id)
      // One a later step took is this one's work still: an entry that lacks it is not whole.
      // One that keeps its files clears all of them for that (`clearEarlierRun`).
      const lost = this.policy.keepOutputs
        ? []
        : this.lacks.filter((f) => heldStat(f) === undefined)
      // Of one alone in the folder no stamps were taken.
      const since = onSourceDisk(run.runStartedAtMs)
      const wroteNow = (f: string): boolean => {
        const at = this.look(f)?.ctimeMs
        return at !== undefined && at + stampGrainMs(at) >= since
      }
      const did = alone ? wroteNow : wrote
      const its = (f: string): boolean =>
        !lost.includes(f) && (pre === undefined ? did(f) : !liesAs(f, pre.get(f), this.look))
      const old = noteWork(
        run,
        node,
        others,
        [...now, ...lost],
        its,
        (f) => this.foundIsOwn || this.older(this.look(f)),
        passed,
        run.overlapping?.get(node.id),
      )
      if (!alone) this.ofOtherWork = old
    } catch {
      // As in `noteOwn`.
    }
  }

  private async writeNotes(passed: boolean): Promise<void> {
    const { args } = this
    // A task that adds to another's finds that one's files too: no work of its own.
    const foundAt =
      this.foundAt ??
      new Map([
        ...[...(this.stampedBefore ?? []), ...(this.wsStampedBefore ?? [])].map(
          ([f, st]): [string, number] => [f, st.ctimeMs],
        ),
        ...this.spared,
      ])
    const wrote = (f: string): boolean => foundAt.get(f) !== this.look(f)?.ctimeMs
    await this.noteWork(wrote, passed)
    // Pages the clean left, and the command did not (`rm -rf dist` in it).
    const lost = [...this.spared.keys()].filter((f) => this.look(f) === undefined)
    if (lost.length > 0) {
      tookFiles(args, wholeAdders(args, lost))
      noteTakenFrom(args, lost)
    }
    // One that keeps its outputs too: a run of it that saves nothing leaves no entry
    // that names its pages, and the next hit left them there.
    // Nothing is noted of a step whose first run is in doubt: the next one is judged as a first too.
    if (this.policy.keepOutputs || this.policy.additive) await this.noteWrittenOver()
    this.noteWroteInto()
    if (this.policy.additive) await this.noteStamps(wrote, foundAt, passed)
    if (this.policy.additive && !(await this.doubtFirst()))
      await this.noteAdded(wrote, (f) => foundAt.has(f), passed)
    if (!this.policy.keepOutputs) {
      dropMade(args)
      if ((args.node.outputsAddedToBy?.length ?? 0) > 0) {
        let now: string[] = []
        try {
          if (!passed) now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
        } catch {
          // Outputs vx refuses: a failed run keeps its own exit.
        }
        noteShort(args, now.filter(wrote))
      }
      return
    }
    if (args.node.config.cache !== true) return this.noteUncached()
    const before = lastOwnFiles(args)
    const inEntry = keptAsOwn(args, args.node)
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // The save refuses such outputs in its own words; a failed run keeps its own exit.
    }
    // A tool that writes into every file it finds takes no page of a later task over.
    now = now.filter((f) => !this.over.has(f))
    const made = now.filter(wrote)
    this.noteWroteHere(made)
    // Kept, with nothing noted: its own too, but for what only a dependant writes, one
    // whose outputs name nothing this command wrote (`dist/*.html` beside pages in `.js`).
    const others = !this.unknown
      ? []
      : (args.run.overlapping?.get(args.node.id) ?? [])
          .map((a) => globsHold(a.projectDir, args.run.workspaceRoot, a.config.outputs))
          .filter((names) => made.length > 0 && !made.some(names))
    const kept = (f: string): boolean => this.unknown && !others.some((names) => names(f))
    // No longer once it went, though a dependant makes it again, or this task wrote it.
    // Nor in doubt, or its own, once a later step makes it since: with this one renamed, it went
    // as that of a step no longer there; with this one changed again, it stayed in doubt for good.
    const given = this.given()
    const was = doubtedOwn(args)
    const doubted = this.unknown
      ? new Set(now.filter((f) => this.lain.has(f) && kept(f) && !wrote(f)))
      : stillDoubted(args, (f) => foundAt.has(f) && !wrote(f) && !(passed && given(f)))
    if (this.unknown) noteDoubted(args, [...doubted])
    noteOwnFiles(
      args,
      now.filter(
        (f) =>
          wrote(f) ||
          (!given(f) &&
            (kept(f) ||
              (was.has(f)
                ? doubted.has(f) && before?.has(f) === true
                : before?.has(f) || inEntry(f)))),
      ),
    )
  }

  private madeBefore: Made | undefined
  /** One this task wrote into and a task above may have made (`clearEarlierRun`). */
  private anyones: string | undefined
  /** The later tasks' pages this command wrote into (`noteWrittenOver`), and what it ran without. */
  private over: ReadonlySet<string> = new Set()
  private ranWithout: readonly string[] = []

  /**
   * After a keeper's command: where it wrote into a page a later task made, that page may be this
   * one's by now (moved here in a script no command line tells of) or that one's still (a banner on
   * every file it finds). Its next run with that task starts clean, and from then on each runs without them
   * (`clearAway`): what lies there after it is its own. Till it made such a page itself.
   */
  private async noteWrittenOver(): Promise<void> {
    const { args } = this
    const { node, run } = args
    const pre = preRunOf(args, node.id)
    if (pre === undefined || !run.overlapping?.has(node.id)) return
    if (this.ranWithout.some((f) => this.look(f) !== undefined))
      noteOver(run.workspaceRoot, node.id, undefined)
    else if (this.owesClean) noteOver(run.workspaceRoot, node.id, 'known')
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // As in `noteOwn`.
    }
    const theirs = addedLater(args, this.madeBefore ?? null)
    const wrote = now.filter((f) => pre.has(f) && !liesAs(f, pre.get(f), this.look))
    const over = new Set(wrote.filter(theirs))
    // A later task's hard link to a page changes with that one: nobody wrote into it.
    const own = new Set(wrote.filter((f) => !over.has(f)).map((f) => this.look(f)?.ino))
    const into = [...over].filter((f) => !own.has(this.look(f)?.ino))
    if (into.length === 0) return
    // Nor is one nobody would make again for its next run to take away.
    const once = await this.madeOnce()
    // One it made now of a page it removed (moved up) is its own, whoever wrote into the last one.
    const gone = this.goneSince()
    const took = gone.length > 0 ? this.tookFromAbove(gone, await sourcesAbove(args, node)) : []
    const sizeOf = (f: string): number | undefined =>
      (this.stampedBefore?.get(f) ?? this.wsStampedBefore?.get(f))?.size
    const moved = new Set(
      [...this.madeOf(took, into).of].flatMap(([page, to]) =>
        to.filter((f) => this.look(f)?.size === sizeOf(page)),
      ),
    )
    this.over = new Set(into.filter((f) => !once(f) && !moved.has(f)))
    if (this.over.size === 0) return
    noteOverNow(args, this.over)
    noteOver(run.workspaceRoot, node.id, 'new')
  }

  /**
   * The pages these tasks, by default all that share its outputs, made of ones they removed: nobody
   * makes them again.
   */
  private async madeOnce(
    tasks: readonly TaskNode[] = [
      ...this.andAbove(),
      ...(this.args.run.overlapping?.get(this.args.node.id) ?? []),
    ],
    /** Not where a step after this one made it, and makes it again once all it made goes. */
    again: (id: string) => boolean = () => true,
  ): Promise<(abs: string) => boolean> {
    const { node } = this.args
    const runs = { id: node.id, again }
    const made = await Promise.all(
      tasks.map((a) => madeOfTaken(this.args, a, a.id !== node.id, runs)),
    )
    return (abs) => made.some((of) => of(abs))
  }

  /**
   * What stands for the tasks it adds to in `keyedBy`: nothing for a single one, whose sources
   * change with each edit. Of several, the pages of a cached one in front of all uncached ones, the
   * command of an uncached one that compiles its sources, and all the key of any other would fold
   * but the tasks above.
   */
  private async aboveKeyed(above: readonly string[]): Promise<readonly unknown[] | undefined> {
    if (above.length < 2) return above.length === 0 ? undefined : []
    const { run } = this.args
    const nodes = above.flatMap((id) => run.laterWriters?.node(id) ?? [])
    if (nodes.length < above.length) return undefined
    // The key of one behind an uncached one changes with that one's sources.
    const byKey = (n: TaskNode): boolean =>
      n.config.cache === true &&
      !nodes.some((up) => up.config.cache !== true && n.addsToOutputsOf?.includes(up.id))
    const steps: unknown[] = []
    for (const a of nodes) {
      let as: unknown
      if (byKey(a)) {
        const key = keySeen(this.args, a.id)
        as = key === undefined ? undefined : await pagesOf(this.args, a, key)
      } else if (a.config.cache !== true && (await compiles(this.args, a))) as = a.config.exec
      else if (a.config.inputs !== undefined) {
        const rows: TaskInputComponent[] = []
        const nestedProjectDirs = [...(run.nestedDirsOf?.(a.projectDir) ?? [])]
        const of = { ...hashArgsOf(this.args), node: a, upstream: [], nestedProjectDirs }
        await describeTaskInputs({ ...of, captureInto: rows })
        const others = a.deps
          .filter((id) => !above.includes(id))
          .map((id) => keySeen(this.args, id))
        if (!others.includes(undefined)) as = [rows, others]
      }
      if (as === undefined) return undefined
      steps.push([a.id, as])
    }
    return steps
  }

  private andAbove(): TaskNode[] {
    const { run, node } = this.args
    return [node, ...(node.addsToOutputsOf ?? []).flatMap((id) => run.laterWriters?.node(id) ?? [])]
  }

  private wroteInto(page: string): string {
    const rel = relPosix(this.args.run.workspaceRoot, page)
    return `it wrote into ${rel}, which a task after it made: its next run with that task goes without it`
  }

  /** Whether this run is to tell whose the pages are: each task whose pages they may be comes after it. */
  private get owesClean(): boolean {
    return (this.owes ??=
      this.wroteOver === 'new' && (this.args.node.outsideAdders ?? []).length === 0)
  }
  private owes: boolean | undefined
  private wroteOverBefore: { is: ReturnType<typeof writesOver> } | undefined
  private get wroteOver(): ReturnType<typeof writesOver> {
    const { run, node } = this.args
    if (run.overlapping?.has(node.id) !== true) return undefined
    return (this.wroteOverBefore ??= { is: writesOver(run.workspaceRoot, node.id) }).is
  }

  /** What a later step wrote by its note, uncached and with a clean start perhaps, but as a banner. */
  private madeByLater(): (abs: string) => boolean {
    const { run, node } = this.args
    const whose = this.madeBy()
    const makers = (run.overlapping?.get(node.id) ?? []).map((a) => {
      const [wrote, marked] = [wroteLast(run, a), markedBy(run, a)]
      return (f: string): boolean => wrote(f) === true && !marked(f)
    })
    return (f) => makers.some((made) => made(f)) && whose(f) === 'other'
  }

  /** Files of another machine that came after the command: the note is taken once they are here. */
  async noteLanded(passed: boolean): Promise<void> {
    await this.noteWork(() => true, passed)
    const cached = this.policy.keepOutputs && this.args.node.config.cache === true
    if (cached && !this.policy.additive) await this.noteOwn()
    else if (this.madeBefore !== undefined) await this.noteUncached()
  }

  /** What the command wrote, for `cutBack`: only where a step after it writes there too. */
  private noteWroteHere(files: readonly string[], known?: ReadonlyMap<string, string>): void {
    if ((this.args.node.outputsAddedToBy?.length ?? 0) === 0) return
    const words = files.flatMap((f): [string, string][] => {
      const st = known?.has(f) === true ? undefined : this.look(f)
      const word = known?.get(f) ?? (st && addedAs(f, st, undefined, true))
      return word === undefined ? [] : [[f, word]]
    })
    noteWrote(this.args, new Map(words))
  }

  /** After an uncached keeper's command, where others add to its folder: what it wrote, now or before. */
  private async noteUncached(): Promise<void> {
    const { run, node } = this.args
    if (!run.overlapping?.has(node.id) && this.madeBefore === undefined)
      return noteAlone(run.workspaceRoot, node.id, this.command)
    const pre = preRunOf(this.args, node.id)
    if (pre === undefined) return
    const before = lastLaid(run.workspaceRoot, node.id)
    const laid = new Map<string, string>()
    const still = new Set<string>()
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // As in `noteOwn`.
    }
    // One it found and wrote again may be a later task's: its own only where a note says so.
    const later = run.overlapping?.get(node.id) ?? []
    let notes: { theirs: ReadonlyMap<string, string>; holds: (abs: string) => boolean }[]
    const known = (f: string): boolean => {
      notes ??= later.map((a) => {
        const added = lastAdded(run.workspaceRoot, a.id)
        const named = a.config.cache === true ? entriesHold(this.args, a, false) : undefined
        return {
          theirs: lastTheirs(run.workspaceRoot, a.id),
          holds: (abs) => added.has(abs) || named?.(abs) === true,
        }
      })
      return notes.some((n) => n.theirs.has(f)) && !notes.some((n) => n.holds(f))
    }
    for (const f of now) {
      const st = this.look(f)
      if (st === undefined) continue
      const was = before.get(f)
      const found = pre.get(f)
      const wrote =
        !liesAs(f, found, this.look) && (found === undefined || was !== undefined || known(f))
      const same = was !== undefined && sameAdded(was, f, st)
      if (wrote || same) still.add(f)
      // The very bytes it left are its own, laid again by another branch's build too.
      if (wrote || same || (was !== undefined && holdsBytesOf(was, f, st))) {
        // Those a later task gave a page this one left alone (`chmod +x`) are not its own.
        const rights = was !== undefined && liesAs(f, found, this.look) ? rightsOf(was) : st.mode
        laid.set(f, withRights(addedAs(f, st, was, true), rights))
      }
      // One a later task wrote again (a stamp): the bytes this one left, which lie no longer.
      else if (was !== undefined) laid.set(f, was)
    }
    // What another machine sent is dated by vx, not by this task's command.
    if (isLocalExecutor(this.args.executor)) noteLaid(run.workspaceRoot, node.id, laid)
    this.noteWroteHere(
      now.filter((f) => !this.over.has(f) && !liesAs(f, pre.get(f), this.look)),
      laid,
    )
    // By path alone: a later task may write each of them again.
    const last = this.madeBefore
    const told = last?.running === false ? last.unknown : undefined
    // One its worker made with the bytes that lay here already is not laid anew.
    const brought = new Set(
      isLocalExecutor(this.args.executor)
        ? []
        : filesOf(this.args, node, laidRows(run.cache, node.id) ?? []),
    )
    const own = new Set(
      now.filter((f) => {
        // One it found and wrote again too, whoever made it: a page too many beats one lost.
        if (this.over.has(f)) return false
        return last?.made.has(f) === true || !liesAs(f, pre.get(f), this.look) || brought.has(f)
      }),
    )
    // What an earlier command made and this run left may be a step's that is yet to be declared.
    const earlier = last === undefined ? undefined : this.madeByEarlier(last)
    const older = new Set(
      [...own].filter((f) => earlier?.(f) === true && liesAs(f, pre.get(f), this.look)),
    )
    const away =
      later.length === 0
        ? ['*']
        : lastAdders(run, run.workspaceRoot, node.id)
            .map((a) => a.id)
            .filter((id) => !later.some((a) => a.id === id))
    const alone = new Map<string, Set<string>>()
    for (const id of new Set([...away, ...(last?.alone?.keys() ?? [])])) {
      const files = [...own].filter((f) =>
        liesAs(f, pre.get(f), this.look)
          ? // Not one a later task wrote again since.
            last?.alone?.get(id)?.has(f) === true && still.has(f)
          : away.includes(id),
      )
      if (files.length > 0) alone.set(id, new Set(files))
    }
    dropOwnNotes(this.args)
    noteMade(run.workspaceRoot, node.id, {
      made: own,
      unknown: new Set(now.filter((f) => !own.has(f) && told?.has(f) !== false)),
      running: false,
      by: xxh3hex(this.command),
      older,
      alone,
    })
  }

  /**
   * After the command of a task that adds to another's outputs: which files
   * it left, there and beside them (its tool's record), for the next run's tasks before it (`clearLaterWriters`) and
   * its own next clear (`addedLast`), as it may save no entry that says so.
   */
  private async noteAdded(
    wrote: (f: string) => boolean,
    found: (f: string) => boolean,
    passed: boolean,
  ): Promise<void> {
    const { run, node } = this.args
    // Another machine's files are still to come, or came all at once.
    if (!isLocalExecutor(this.args.executor)) return
    const before = lastAdded(run.workspaceRoot, node.id)
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // As in `noteOwn`.
    }
    const added = new Map<string, string>()
    let theirs: ReadonlyMap<string, string> | undefined
    let above: readonly ReadonlyMap<string, string>[] | undefined
    const stampedAbove = (f: string): boolean => {
      above ??= (node.addsToOutputsOf ?? []).map((id) => lastStamped(run.workspaceRoot, id))
      return above.some((files) => files.has(f))
    }
    let after: readonly ReadonlyMap<string, string>[] | undefined
    const stampedAfter = (f: string): boolean => {
      after ??= (run.overlapping?.get(node.id) ?? []).map((a) =>
        lastStamped(run.workspaceRoot, a.id),
      )
      return after.some((files) => files.has(f))
    }
    // One it removed before and put back is that step's still, which takes it for made.
    const back = tookBack(run.workspaceRoot, node.id)
    if (back.size > 0) this.givenBack(back)
    noteBeside(
      this.args,
      now.filter((f) => !wrote(f)),
      this.look,
    )
    for (const f of now) {
      const st = this.look(f)
      if (st === undefined) continue
      // One it found and wrote again is the other task's, which may lay it anew.
      const own = !back.has(f) && (before.has(f) || !found(f))
      // One killed since that note was taken may have written it, and none said so.
      const killed = this.killedSince && this.notedBeside.has(f)
      const was = before.get(f)
      if ((own && wrote(f)) || (was !== undefined && sameAdded(was, f, st)) || killed)
        added.set(f, addedAs(f, st, was))
      // One a step above wrote into (a banner) is this one's still: its tool has no need to write it.
      else if (own && was !== undefined && stampedAbove(f)) added.set(f, was)
      // One its tool, run by hand, wrote since: no other task did.
      else if (
        own &&
        was !== undefined &&
        node.config.cache !== true &&
        this.policy.keepOutputs &&
        st.ctimeMs < onSourceDisk(run.runStartedAtMs) &&
        !(theirs ??= lastTheirs(run.workspaceRoot, node.id)).has(f) &&
        !stampedAfter(f)
      )
        added.set(f, was)
    }
    const gone = this.goneSince()
    const sources = gone.length > 0 ? await sourcesAbove(this.args, node) : undefined
    const took = this.tookFromAbove(gone, sources)
    // One a step after this one wrote into since is its own by what it made of a page before.
    const renamed = took.length > 0 ? movedBy(run.workspaceRoot, node.id) : undefined
    const its = (f: string): boolean => (added.has(f) || renamed?.has(f) === true) && wrote(f)
    const made = took.length > 0 ? this.madeOf(took, now.filter(its)) : undefined
    // Of pages it left, a step after this one may remove them.
    const later = (run.overlapping?.get(node.id) ?? []).length > 0 && !this.policy.keepOutputs
    const left = later && made === undefined ? now.filter((f) => !added.has(f)) : []
    const { rest } =
      made ?? (left.length > 0 ? this.madeOf(left, [...added.keys()].filter(wrote)) : { rest: [] })
    const takenAs = (f: string): Took => ({
      to: made?.of.get(f) ?? [],
      sourced: sources?.has(stemOf(f)) === true,
      by: passed ? this.keyedBy : '',
    })
    noteTook(run.workspaceRoot, node.id, new Map(took.map((f) => [f, takenAs(f)])))
    if (rest.length > 0) {
      // The only file it made is of the pages, whatever its name.
      const alone = made !== undefined && rest.length === 1 && made.of.size === 0
      const inputs = alone ? [] : await inputFilesOf(hashArgsOf(this.args))
      const named = (f: string): string[] => inputs.filter((p) => stemOf(p) === stemOf(f))
      noteJoined(run.workspaceRoot, node.id, new Map(rest.map((f) => [f, named(f)])))
    }
    // Its next run starts clean, and what it made of these is gone: only that step's command,
    // told that it is not done, writes them again. Not a step that made none of them.
    const taken = [...tookOfUncached(this.args, node).keys()]
    if (!this.policy.keepOutputs && taken.length > 0) {
      const names = globsHold(node.projectDir, run.workspaceRoot, node.config.outputs)
      for (const id of node.addsToOutputsOf ?? []) {
        const up = run.laterWriters?.node(id)
        if (up === undefined || up.config.cache === true || !keepsOutputs(up, run.cleanOutputs))
          continue
        const made = lastMade(run.workspaceRoot, id)?.made
        const its = made === undefined ? taken : taken.filter((f) => made.has(f))
        if (its.length === 0) continue
        const all = [...(made ?? [])]
        // A record nobody declared outlives that clean, and calls the pages it took done: only where
        // that step has a file of its own beside.
        if (!all.every(names)) noteStartsClean(this.args, up, true, 'took')
      }
    }
    const first = !hasAdded(run.workspaceRoot, node.id)
    const namedBefore = allNamed(run.workspaceRoot, node.id)
    noteAddedFiles(run.workspaceRoot, node.id, added)
    noteHere(run.workspaceRoot, node.id)
    const was = this.unknownBefore
    // Nobody looked, and nothing says so: the next run has to.
    if (!this.lookedBeside && was === undefined) {
      // Also one of the last note that someone wrote since: the tool, run by hand.
      // Also, with no note till now, each that no task of this run laid: it may be of an older run
      // of this one (`.vx/cache` deleted, an upgrade).
      const older = (f: string): boolean =>
        first && (this.look(f)?.ctimeMs ?? 0) < onSourceDisk(run.runStartedAtMs)
      const unnamed = (f: string): boolean =>
        !added.has(f) && (wrote(f) || before.has(f) || older(f))
      noteAllNamed(run.workspaceRoot, node.id, namedBefore && !now.some(unnamed))
      return
    }
    // Laid by an entry of its own since, it is known.
    const files = [...this.unknownBeside].filter((f) => found(f) && !this.namedBeside.has(f))
    const rows = files.flatMap((f): [string, number][] => {
      const st = this.look(f)
      return st === undefined ? [] : [[relPosix(run.workspaceRoot, f), st.mtimeMs]]
    })
    noteUnknown(run.workspaceRoot, node.id, {
      files: rows,
      rewrote:
        rows.length > 0 && (was?.rewrote === true || was?.running === true || files.some(wrote)),
    })
  }

  /** Pages a later task wrote again last time, and this command into since: that one may not run now. */
  private noteWroteInto(): void {
    const { args } = this
    const { node, run } = args
    const later = run.overlapping?.get(node.id) ?? []
    if (later.length === 0 || !isLocalExecutor(args.executor)) return
    const laid = lastLaid(run.workspaceRoot, node.id)
    for (const a of later) {
      if (a.config.cache !== true) continue
      // The bytes it left before that one's: it makes the page whole, nothing of that one is in there.
      const whole = (f: string, was: string): boolean => {
        const left = laid.get(f)
        return left !== undefined && holdsBytesOf(left, f) && !holdsBytesOf(was, f)
      }
      const into = [...lastStamped(run.workspaceRoot, a.id)].filter(
        ([f, was]) => wroteInto(args, node.id, f, was, this.look) && !whole(f, was),
      )
      noteInto(
        run.workspaceRoot,
        a.id,
        into.map(([f]) => f),
      )
    }
  }

  /**
   * A page of a cached step above that this task left alone till now and wrote itself this time may
   * have moved here: whose it is stays in doubt till that step writes it again.
   */
  private noteTakenOver(
    files: readonly string[],
    found: ReadonlyMap<string, number | undefined>,
  ): void {
    const { run, node } = this.args
    const left = files.length === 0 ? undefined : lastTheirs(run.workspaceRoot, node.id)
    const taken = files.filter((f) => left?.has(f) === true)
    if (taken.length === 0) return
    for (const id of node.addsToOutputsOf ?? []) {
      const up = run.laterWriters?.node(id)
      if (up?.config.cache !== true || !keepsOutputs(up, run.cleanOutputs)) continue
      const at = { ...this.args, node: up }
      const own = lastOwnFiles(at)
      // One that step wrote in this run is its own: this task writes into it (a banner).
      const ran = preRunOf(this.args, id)
      const alone = (f: string): boolean => {
        const was = ran?.get(f)
        return was !== undefined && was.ctimeMs === found.get(f)
      }
      const doubted = taken.filter((f) => own?.has(f) === true && alone(f))
      if (doubted.length > 0) noteDoubted(at, [...doubtedOwn(at), ...doubted])
    }
  }

  private async noteStamps(
    wrote: (f: string) => boolean,
    found: ReadonlyMap<string, number | undefined>,
    passed: boolean,
  ): Promise<void> {
    const { run, node } = this.args
    if (!isLocalExecutor(this.args.executor)) return
    const before = lastStamped(run.workspaceRoot, node.id)
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // As in `noteOwn`.
    }
    const writtenAbove = (f: string): boolean =>
      (node.addsToOutputsOf ?? []).some((id) => {
        const lay = preRunOf(this.args, id)?.get(f)
        return lay !== undefined && lay.ctimeMs !== found.get(f)
      })
    const stamped = new Map<string, string>()
    for (const f of now) {
      const st = found.has(f) ? this.look(f) : undefined
      if (st === undefined) continue
      // With its bytes: a run that saves nothing dates it back after this.
      const was = before.get(f)
      if (wrote(f) || (was !== undefined && holdsBytesOf(was, f, st)))
        stamped.set(f, addedAs(f, st, was, true))
      // One a later step wrote again since holds this one's work still, and the save asks this note.
      else if (was !== undefined && lateStamp(this.args, f, was)) stamped.set(f, was)
      // One a step above wrote again in this run may hold it still (a formatter keeps a banner).
      else if (was !== undefined && writtenAbove(f) && !refusedFor(this.args, f))
        stamped.set(f, addedAs(f, st, was, true))
    }
    this.noteTakenOver(
      [...stamped.keys()].filter((f) => wrote(f) && !before.has(f)),
      found,
    )
    noteStamped(run.workspaceRoot, node.id, stamped)
    // One it left as a step above wrote it may hold its stamp still, for a hit of another key.
    if (passed) dropInto(run.workspaceRoot, node.id, wrote)
  }

  /** Pages of an uncached task above that this command put back: that one's again, whose own next run finds them. */
  private givenBack(files: ReadonlySet<string>): void {
    const { run, node } = this.args
    const root = run.workspaceRoot
    for (const id of node.addsToOutputsOf ?? []) {
      const up = run.laterWriters?.node(id)
      const last = up === undefined || up.config.cache === true ? undefined : lastMade(root, id)
      if (last === undefined || !keepsOutputs(up!, run.cleanOutputs)) continue
      noteMade(root, id, { ...last, made: new Set([...last.made, ...files]) })
      const laid = new Map(lastLaid(root, id))
      for (const f of files) {
        const st = laid.has(f) ? undefined : this.look(f)
        if (st !== undefined) laid.set(f, withRights(addedAs(f, st, undefined, true), st.mode))
      }
      noteLaid(root, id, laid)
    }
  }

  /** It ran from nothing and made its files: one a later task removed before, and that is not there, it makes no more. */
  private tookNoMore(): void {
    const { run, node } = this.args
    const pre = preRunOf(this.args, node.id)
    if (pre === undefined || [...pre.keys()].some((f) => !this.committed(f))) return
    const names = globsHold(node.projectDir, run.workspaceRoot, node.config.outputs)
    for (const a of run.overlapping?.get(node.id) ?? []) {
      dropTook(run.workspaceRoot, a.id, names)
      dropInto(run.workspaceRoot, a.id, names)
    }
  }

  /**
   * Which of `wrote` this command made of each page it `took`: that page renamed, or one with its
   * name and more behind or before it (`x-1a2b.js`, `old-x.js` of `x.js`). `rest` fits none: a
   * bundle of them all, say.
   */
  private madeOf(
    took: readonly string[],
    wrote: readonly string[],
  ): { of: ReadonlyMap<string, readonly string[]>; rest: readonly string[] } {
    // A rename keeps all three; an inode alone may be one a removed page gave free.
    const idOf = (st: { ino: number; size: number; mtimeMs: number }): string =>
      `${st.ino}:${st.size}:${st.mtimeMs}`
    const byId = new Map<string, string>()
    const byName = new Map<string, string[]>()
    for (const page of took) {
      const was = this.stampedBefore?.get(page) ?? this.wsStampedBefore?.get(page)
      if (was !== undefined) byId.set(idOf(was), page)
      byName.set(stemOf(page), [...(byName.get(stemOf(page)) ?? []), page])
    }
    // Of `x.js` and `x.d.ts`, `x-1a2b.d.cts` is of the one with as many ends.
    const ends = (f: string): number => path.basename(f).split('.').length
    const renamedOf = (f: string): string | undefined => {
      const st = this.look(f)
      return st === undefined ? undefined : byId.get(idOf(st))
    }
    const pageOf = (f: string): string | undefined => {
      const renamed = renamedOf(f)
      if (renamed !== undefined) return renamed
      const stem = stemOf(f)
      const cut = (n: number): boolean => n === stem.length || /[^a-z\d]/i.test(stem[n]!)
      const at = Array.from({ length: stem.length }, (_, n) => n + 1)
      // `x-1a2b` first, then `old-x`.
      const names = [
        ...at.toReversed().flatMap((n) => (cut(n) ? [stem.slice(0, n)] : [])),
        ...at.flatMap((n) => (cut(n - 1) ? [stem.slice(n)] : [])),
      ]
      for (const name of names) {
        const pages = byName.get(name)
        if (pages === undefined) continue
        const near = pages.filter((p) => path.dirname(p) === path.dirname(f))
        const of = near.length > 0 ? near : pages
        return of.find((p) => ends(p) === ends(f)) ?? of[0]
      }
      return undefined
    }
    const made = new Map<string, string[]>()
    const rest: string[] = []
    // Made of more pages once, whatever this run took.
    const before =
      took.length === 1 ? lastJoined(this.args.run.workspaceRoot, this.args.node.id) : []
    for (const f of wrote) {
      const page = before.includes(f) ? undefined : pageOf(f)
      if (page === undefined) rest.push(f)
      else made.set(page, [...(made.get(page) ?? []), f])
    }
    // One of many pages: `all-x` holds them all, and goes with no single one.
    const named = new Set([...made.keys()].map(stemOf))
    const removed = new Set(took.filter((p) => this.look(p) === undefined).map(stemOf))
    const others = [...removed].some((name) => !named.has(name))
    // Of a page with more files than any other, `x-shared` beside `x-1a2b` is one of them all.
    const counts = [...made.values()].map((to) => to.length).sort((a, b) => b - a)
    const most = counts[1] ?? Infinity
    for (const [page, all] of made) {
      const name = stemOf(page)
      const itself = (f: string): boolean => renamedOf(f) !== undefined || stemOf(f) === name
      const behind = (f: string): boolean => itself(f) || stemOf(f).startsWith(name)
      // `common-x` beside the `x.mjs` made of `x.js` is no second one of it.
      const only = others && named.size === 1 ? itself : behind
      const near = others || all.some(behind) ? all.filter(only) : all
      const own = near.filter(itself)
      const more = near.filter((f) => !itself(f)).sort((a, b) => a.length - b.length)
      const its = [...own, ...more.slice(0, Math.max(0, most - own.length))]
      if (its.length === all.length) continue
      rest.push(...all.filter((f) => !its.includes(f)))
      if (its.length > 0) made.set(page, its)
      else made.delete(page)
    }
    return { of: made, rest }
  }

  private goneSince(): string[] {
    const found = [...(this.stampedBefore?.keys() ?? []), ...(this.wsStampedBefore?.keys() ?? [])]
    return found.filter((f) => this.look(f) === undefined)
  }

  /**
   * Which of the files `gone` since the command began a task above made. Of one that clears its
   * own, only those named like a `source` still there: it makes them of the pages it finds.
   */
  private tookFromAbove(gone: string[], sources: ReadonlySet<string> | undefined): string[] {
    const { run, node } = this.args
    if (gone.length === 0) return gone
    const root = run.workspaceRoot
    const made = (node.addsToOutputsOf ?? []).flatMap((id) => {
      const up = run.laterWriters?.node(id)
      if (up === undefined) return []
      // What that one made of pages it took itself: moved up by it, then renamed here.
      const taken = [...tookAs(root, id).values()]
      const joined = taken.length > 0 ? lastJoined(root, id) : []
      const moved = new Set([...taken.flatMap(({ to }) => to), ...joined])
      const its = (f: string): boolean => moved.has(f)
      const keeps = keepsOutputs(up, run.cleanOutputs)
      // Of a cached one heeded only once it is cached no longer (`tookOfUncached`).
      const held = up.config.cache === true ? entriesHold(this.args, up, false) : undefined
      // No entry of a cached one holds what a run made that was not saved, whatever its name.
      const made = wroteLast(run, up)
      if (keeps && held !== undefined) return [its, held, (f: string): boolean => made(f) === true]
      if (!keeps) {
        const added = held === undefined ? lastAdded(root, id) : undefined
        return [
          its,
          (f: string): boolean =>
            made(f) === true ||
            (sources?.has(stemOf(f)) !== false && (held?.(f) === true || added?.has(f) === true)),
        ]
      }
      const [laid, last] = [lastLaid(root, id), lastMade(root, id)?.made]
      return [its, (f: string): boolean => laid.has(f) || last?.has(f) === true]
    })
    return gone.filter((f) => made.some((holds) => holds(f)))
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
    if (left !== undefined)
      return this.partGone(left) && (node.config.cache === true || this.recordKnown(left))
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
   * Whether a step cached since may lack a file a later one took in a build before: with its own
   * record left, it would not make that again, and every clone would lack it.
   */
  private lacksTaken(): boolean {
    const { node, run } = this.args
    if (node.config.cache !== true || taskEntryHashes(run.cache, node.id).length > 0) return false
    const later = run.overlapping?.get(node.id) ?? []
    return later.some((w) => {
      for (const { sourced } of tookAs(run.workspaceRoot, w.id).values()) if (sourced) return true
      return false
    })
  }

  /**
   * Whether a clean start of a step no longer cached brings back what is gone of the files it `left`:
   * a later step may have taken it, and where no file of its own beside the shared folder goes too,
   * its tool takes all pages for built.
   */
  private recordKnown(left: ReadonlySet<string>): boolean {
    const { node, run } = this.args
    const others = run.overlapping?.get(node.id) ?? []
    if (others.length === 0) return true
    const [names, ...shared] = [node, ...others].map((o) =>
      globsHold(o.projectDir, run.workspaceRoot, o.config.outputs),
    )
    return [...left].some((f) => names!(f) && !shared.some((holds) => holds(f)))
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

  /** `halfGone` of a task that adds to another's outputs: that one's restore took some of its files. */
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
    const shared = (node.addsToOutputsOf?.length ?? 0) + (node.outputsAddedToBy?.length ?? 0) > 0
    for (const abs of held.keys()) {
      if (!wayBlocked(root, abs, seen)) continue
      if (shared) this.behindLink.add(abs)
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
            this.policy.keepOutputs ||
            this.behindLink.has(abs) ||
            (inWiped(abs) ? beside || keepsFolder(abs, oid) : before)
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
   * them. One a task before this one laid (`laid`) is theirs while a note says so.
   * `only`: just these.
   */
  private async committedStarts(
    cleaned: boolean,
    held: ReadonlyMap<string, string> | undefined,
    laid: ((abs: string) => boolean) | undefined,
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
            // An additive task's were listed just now, for their stamps.
            ...(this.stampedBefore === undefined
              ? await this.outputsNow()
              : [...this.stampedBefore.keys()]
            ).filter(this.cleanArgs.committed),
            ...(this.wsStampedBefore === undefined
              ? await this.wsOutputsNow()
              : [...this.wsStampedBefore.keys()]
            ).filter(this.wsCleanArgs.committed),
          ])
    const now = unvouched(this.args, found)
    const theirs = wroteBefore(this.args)
    for (const abs of found) {
      const st = heldStat(abs)
      if (st === undefined || !isFileOrLink(st)) continue
      // Written while a task this one waits for ran that declares nothing: by it, and its
      // key names that task, or by a person who saved meanwhile. The start is noted for both.
      const generated = theirs(st) && noteAt(run.workspaceRoot, abs, st) === undefined
      // Laid by a task before this one: its start stays what that task's was.
      if (laid?.(abs) === true && noteAt(run.workspaceRoot, abs, st) === undefined) {
        this.passedBy.set(abs, { at: identityOf(st), ...youngBytes(abs, st) })
        // Of the same bytes and a new date (`git stash pop`), its doubt is that task's still.
        const oid = git.cleanAtListing(abs) ?? git.stagedOid(abs) ?? now.get(abs)
        if (noteOfBytes(run.workspaceRoot, abs, oid) !== undefined)
          this.noted.add(relPosix(run.workspaceRoot, abs))
        if (oid !== undefined && (await run.cache.memo.hashFile(abs).catch(() => null)) === oid)
          this.passedAsGits.add(abs)
        continue
      }
      const theirNote = laid?.(abs) === true ? noteAt(run.workspaceRoot, abs, st) : undefined
      if (theirNote !== undefined) this.noted.add(relPosix(run.workspaceRoot, abs))
      const keyed = laid?.(abs) === true ? undefined : held?.get(abs)
      // Laid just now, with its date: another one is of a save since, and the
      // command starts from that. Named by the key's start, the next run laid
      // that start over it.
      const saved = keyed !== undefined && this.policy.cleans && st.mtimeMs !== LAID_DATE_S * 1000
      if (saved) this.late = abs
      // The last result, put back since the run looked (`git stash pop`): no edit
      // of a user's, so the next run starts from what that one did.
      const back =
        keyed === undefined &&
        laid?.(abs) !== true &&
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
        laid?.(abs) !== true &&
        git.cleanAtListing(abs) !== undefined &&
        noteAt(run.workspaceRoot, abs, st) === undefined
      )
        this.late = abs
      if (!generated && keyed === undefined && laid?.(abs) !== true && this.editMoved(abs, st))
        this.late = abs
      starts.set(abs, {
        at: identityOf(st),
        was: st,
        ...youngBytes(abs, st),
        own,
        // Restored by a hit since git last looked, it is in neither listing.
        git: git.stagedOid(abs) ?? git.cleanAtListing(abs) ?? now.get(abs),
        base: theirNote?.git,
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
    if (passed && this.policy.keepOutputs && this.args.node.config.cache !== true) {
      // One vx cannot list (an unreadable folder) is no fault of a command that passed.
      const { some } = await this.globsNow().catch(() => ({ some: [] }))
      if (some.length > 0)
        noteGlobs(
          this.args,
          some.map((g) => String(g.ws) + g.glob),
        )
      if (some.length > 0) this.tookNoMore()
    }
    const { starts } = this
    if (starts === undefined || starts.size + this.passedBy.size === 0) return this.unwatch()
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
      const back = [
        this.committedBefore,
        this.wsCommittedBefore,
        this.stampedBefore,
        this.wsStampedBefore,
      ].find((m) => m?.has(abs) === true)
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
    // Theirs, or a user's save beside this command: one its last pass left alone.
    for (const [abs, found] of this.passedBy) {
      const st = heldStat(abs)
      const rel = relPosix(root, abs)
      if (st === undefined) {
        // A page of this task's own that the one before it laid: its source went.
        removed.push(rel)
        continue
      }
      judged.set(abs, { id: identityOf(st), ...(byBytes(st) ? { bytes: digestOf(abs) } : {}) })
      if (found.at === identityOf(st) && sameBytes(abs, st, found)) left.push(rel)
      else if (before?.has(rel) === true || this.passedAsGits.has(abs))
        wrote.push({
          abs,
          start: undefined,
          ...(drifts ? {} : { seen: identityOf(st) }),
          unsure: before === undefined ? 'new' : before.has(rel) || undefined,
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
      noteLeftAlone(root, this.args.node.id, left, this.args.run.gitFilesCache, this.noted, clears)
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
      const above = written ? undefined : this.madeAbove(file)
      // The command writes it, or a task before this one, so a save there is not told from their work.
      if (written || above === true) keepOverwritten(root, file, undone.length, copy)
      else if (
        !elsewhere &&
        above === false &&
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
      this.leftLying() !== undefined ||
      this.forHit?.left === true ||
      this.over.size > 0 ||
      // Nothing tells whose one of them is, maybe of a source that is gone: till they are deleted.
      this.anyones !== undefined ||
      this.unsure !== undefined
    )
  }

  /** Of one that ran in place of a hit: a page it ran for, and whether it left that as it lay. */
  private forHit: ReturnType<typeof leftFromHit>

  /** Its command passed in place of a hit (`takesFromAbove`), or not: saved or not, what is above it is told. */
  settleHit(key: string): void {
    this.forHit ??= leftFromHit(this.args, key)
  }

  /** One git holds stays there whatever the user deletes. */
  private committed(abs: string): boolean {
    return this.cleanArgs.committed(abs) || this.wsCleanArgs.committed(abs)
  }

  private firstDoubted: boolean | undefined
  /**
   * After the first run of a task that adds to a keeper's outputs: whether that one may have done
   * this task's work till now (one step made two, inside a script perhaps, where no command tells).
   * Its files lay there before the run, the keeper left them, and this task wrote one of them
   * again, or found nothing to write at all. On another machine it finds none of them.
   * Nor is a file known for its own that the keeper wrote while this task was out of the config
   * (both one step on another branch), and that lies there still.
   */
  async doubtFirst(passed = true): Promise<boolean> {
    if (this.firstDoubted !== undefined) return this.firstDoubted
    this.firstDoubted = false
    const { node, run } = this.args
    const start = new Map([...(this.stampedBefore ?? []), ...(this.wsStampedBefore ?? [])])
    if (start.size === 0 || !isLocalExecutor(this.args.executor)) return false
    if (hasAdded(run.workspaceRoot, node.id) || taskEntryHashes(run.cache, node.id).length > 0) {
      const alone = (node.addsToOutputsOf ?? []).flatMap((id) => [
        ...madeWithout(lastMade(run.workspaceRoot, id), node.id),
      ])
      if (alone.length === 0) return false
      const names = entriesHold(this.args, node, false)
      const noted = lastAdded(run.workspaceRoot, node.id)
      const theirs = alone.find(
        (f) =>
          (names(f) || noted.has(f)) &&
          !this.committed(f) &&
          start.has(f) &&
          liesAs(f, start.get(f)),
      )
      this.unsure ??= theirs
      return (this.firstDoubted = theirs !== undefined)
    }
    const lay = (node.addsToOutputsOf ?? []).flatMap((id) => {
      const up = run.laterWriters?.node(id)
      const pre = preRunOf(this.args, id)
      return up === undefined || pre === undefined || !keepsOutputs(up, run.cleanOutputs)
        ? []
        : [pre]
    })
    const found = [...start].filter(([f]) => !this.committed(f))
    const startedMs = onSourceDisk(run.runStartedAtMs)
    const old = found.filter(
      ([f, st]) =>
        // Of one from before the notes no later run could tell more: it goes by the config.
        !this.older(st) &&
        // Not one a task above made, or a hit laid, in this run.
        st.ctimeMs + stampGrainMs(st.ctimeMs) < startedMs &&
        lay.some((pre) => {
          const was = pre.get(f)
          return was !== undefined && was.ino === st.ino && was.ctimeMs === st.ctimeMs
        }),
    )
    if (lay.length === 0 || old.length === 0) return false
    const over = old.find(([f, st]) => !liesAs(f, st))
    // A new file tells of new work, but where the keeper made one too: it may be of that page,
    // with those of the others left as the keeper made them.
    if (over === undefined && found.every(([f]) => lay.some((pre) => pre.has(f)))) {
      const now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
      if (now.some((f) => !start.has(f) || !liesAs(f, start.get(f)))) return false
    }
    // A failed one tells nothing: the next run is its first.
    if (!passed) return (this.firstDoubted = true)
    // Nor may the keeper save them for its own, run without this task, while they lie there.
    for (const id of node.addsToOutputsOf ?? []) {
      const up = run.laterWriters?.node(id)
      if (up?.config.cache !== true || !keepsOutputs(up, run.cleanOutputs)) continue
      const at = { ...this.args, node: up }
      noteDoubted(at, [...new Set([...doubtedOwn(at), ...old.map(([f]) => f)])])
    }
    if (over !== undefined) this.anyones ??= over[0]
    else this.unsure ??= old[0]![0]
    return (this.firstDoubted = true)
  }

  /** One of an uncached step split in two that its command left as it lay. */
  private stillAnyones(): string | undefined {
    const pre = this.policy.keepOutputs ? preRunOf(this.args, this.args.node.id) : undefined
    if (pre === undefined) return undefined
    // One a step before it wrote in this run is that one's.
    const lies = (f: string): boolean =>
      writtenIn(this.args.run, f) === undefined && pre.has(f) && liesAs(f, pre.get(f))
    return [...stillDoubted(this.args, lies)][0]
  }

  /**
   * For a step not cached that kept no note since: what a cached build of another command left,
   * as of a branch where this step and a later one are one that cleans.
   */
  private async madeAsOne(): Promise<Made | undefined> {
    const { node, run } = this.args
    const adders = run.overlapping?.get(node.id) ?? []
    const wasBehind = ({ id }: TaskNode): boolean =>
      hasAdded(run.workspaceRoot, id) || laidBeside(run.workspaceRoot, id, node.id).size > 0
    if (taskEntryHashes(run.cache, node.id).length === 0 || !adders.some(wasBehind))
      return undefined
    if (!this.lastWasAnother()) return undefined
    const another = this.byAnother()
    const now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())].filter(another)
    return now.length === 0 ? undefined : { made: new Set(now), unknown: new Set(), running: false }
  }

  /**
   * The pages an uncached task out of the config left here for its return (`madeByAwayUncached`).
   * Under another command this task may make them itself by now: one step made of two.
   */
  private awayStays(): ((abs: string) => boolean) | undefined {
    const made = madeByAwayUncached(this.args)
    return made === undefined || this.lastWasAnother() ? undefined : made
  }

  /**
   * The pages of the uncached keepers that add here. A step out of the config may have written into
   * them (a banner); gone, their tools' records name them still, and nobody would make them.
   */
  private madeByUncached(): ((abs: string) => boolean) | undefined {
    const { run, node } = this.args
    const made = (run.overlapping?.get(node.id) ?? []).flatMap((a) =>
      a.config.cache !== true && keepsOutputs(a, run.cleanOutputs)
        ? (lastMade(run.workspaceRoot, a.id)?.made ?? [])
        : [],
    )
    return made.length === 0 ? undefined : (abs) => made.some((of) => of.has(abs))
  }

  /** Whether the last entry that lay here is of another command. */
  private lastWasAnother(): boolean {
    const last = lastHere(this.args)[0]
    return last !== undefined && entryCommand(this.args.run.cache, last) !== this.command
  }

  /** Whether a file lies as an entry of another command of this task left it, saved here or laid by a hit, and no entry of this one. */
  private byAnother(): (abs: string) => boolean {
    const { node, run } = this.args
    const same = (hash: string): boolean => entryCommand(run.cache, hash) === this.command
    const other = entriesHold(this.args, node, true, (h) => !same(h))
    const own = entriesHold(this.args, node, true, same)
    return (abs) => other(abs) && !own(abs)
  }

  /**
   * As `byAnother`, for a task that adds to another's outputs: by an entry it was not seen to
   * lay or save while it did, as of a branch where both are one step.
   */
  private notBeside(
    task: TaskNode,
    command: string | undefined,
    step: string,
  ): ((abs: string) => boolean) | undefined {
    const { cache, workspaceRoot } = this.args.run
    const beside = laidBeside(workspaceRoot, task.id, step)
    // Never here behind that step, not by a hit either: it is new (`splitOff`).
    if (beside.size === 0 && !hasAdded(workspaceRoot, task.id)) return undefined
    const apart = (h: string): boolean => {
      if (beside.has(h)) return false
      const ran = entryCommand(cache, h)
      // One that holds a secret is stored masked: no telling.
      return ran !== command && ran?.includes(MASKED) !== true
    }
    if (!taskEntryHashes(cache, task.id).some(apart)) return undefined
    const added = lastAdded(workspaceRoot, task.id)
    const theirs = lastTheirs(workspaceRoot, task.id)
    const other = entriesHold(this.args, task, true, apart)
    const own = entriesHold(this.args, task, true, (h) => !apart(h))
    return (abs) => !added.has(abs) && !theirs.has(abs) && other(abs) && !own(abs)
  }

  /**
   * As of a branch where this step and a later one are one: the files that lie as an entry of
   * another command left them, and that the later one's entries or note name.
   */
  private joinedLast(adders: readonly TaskNode[]): (abs: string) => boolean {
    const another = this.byAnother()
    const { node, run } = this.args
    const { workspaceRoot } = run
    // One not cached, now or then, has no entry: the note on its last run here names its files.
    const names = adders.map((a) => {
      // One an entry of this task names that was made with the later one there is this task's,
      // which that one wrote again (a banner).
      const beside = laidBeside(workspaceRoot, node.id, a.id)
      const mine = entriesHold(this.args, node, false, (h) => beside.has(h))
      const inEntry = entriesHold(this.args, a, false)
      const added = lastAdded(workspaceRoot, a.id)
      const noted = beside.size === 0 && hasAdded(workspaceRoot, a.id)
      return (abs: string): boolean => added.has(abs) || (!noted && inEntry(abs) && !mine(abs))
    })
    return (abs) => names.some((holds) => holds(abs)) && another(abs)
  }

  private eithers(adders: readonly TaskNode[]): (abs: string) => boolean {
    const last = this.joinedLast(adders)
    const under = this.joinedUnder(adders)
    return (abs) => last(abs) || under?.(abs) === true
  }

  /**
   * As `joinedLast`, for a task that is not cached: a file under a later one's outputs that this
   * one made by another command, that one not in the config, and that it has not seen or made since.
   */
  private joinedSince(before: Made): ((abs: string) => boolean) | undefined {
    const { node, run } = this.args
    const adders = run.overlapping?.get(node.id) ?? []
    const earlier = this.madeByEarlier(before)
    if (adders.length === 0 || ![...before.made].some(earlier)) return undefined
    const later = adders.map((a) => {
      const theirs = lastTheirs(run.workspaceRoot, a.id)
      const added = lastAdded(run.workspaceRoot, a.id)
      const inEntry = entriesHold(this.args, a, false)
      const asIs = entriesHold(this.args, a)
      const names = globsHold(a.projectDir, run.workspaceRoot, a.config.outputs)
      // Of its last cached runs the entries tell.
      const beside = laidBeside(run.workspaceRoot, node.id, a.id)
      const together = entriesHold(this.args, node, false, (h) => beside.has(h))
      const without = madeWithout(before, a.id)
      const away = (abs: string): boolean =>
        before.by === undefined ? !together(abs) : without.has(abs)
      return {
        may: (abs: string): boolean => names(abs) && away(abs),
        knows: (abs: string): boolean => theirs.has(abs) || added.has(abs) || inEntry(abs),
        left: (abs: string): boolean => {
          const [was, st] = [added.get(abs), heldStat(abs)]
          return (was && st && sameAdded(was, abs, st)) || asIs(abs)
        },
      }
    })
    // One the later one knew, but that lies as none left it (stamped by the one step): that step
    // did that one's work there too.
    const laid = lastLaid(run.workspaceRoot, node.id)
    const again = (abs: string): boolean => {
      const was = laid.get(abs)
      return heldStat(abs) !== undefined && (was === undefined || !holdsBytesOf(was, abs))
    }
    const stamped = (abs: string): boolean => again(abs) && !later.some((a) => a.left(abs))
    return (abs) => earlier(abs) && later.some((a) => a.may(abs) && (!a.knows(abs) || stamped(abs)))
  }

  /**
   * As `joinedLast`, where the one step had the later one's name: what that build made, and none
   * of its runs behind this task ever saw or made.
   */
  private joinedUnder(adders: readonly TaskNode[]): ((abs: string) => boolean) | undefined {
    const others = adders.flatMap(
      (a) => this.notBeside(a, a.config.exec?.command, this.args.node.id) ?? [],
    )
    if (others.length === 0) return undefined
    // Nor one this task made and the later one wrote again.
    const mine = lastOwnFiles(this.args)
    return (abs) => mine?.has(abs) !== true && others.some((o) => o(abs))
  }

  /** Of what a note says this task made: whether it did under another command than now. */
  private madeByEarlier({ made, by, older }: Made): (abs: string) => boolean {
    const another = by === undefined ? this.lastWasAnother() : by !== xxh3hex(this.command)
    return (abs) => (another ? made : older)?.has(abs) === true
  }

  private keepFound(stamps: ReadonlyMap<string, OutputStamp>): void {
    if (this.policy.maxAttempts > 1) this.found.keep(stamps.keys())
  }

  /** Before a retry: each found file and folder the failed attempt changed or removed, as it was. */
  private putBackFound(): void {
    this.found.putWaysBack()
    // One a task before this one laid too: a cache hit lays pages nobody but a user writes (`madeAbove`).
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
    this.stampedBefore = back(this.stampedBefore)
    this.wsStampedBefore = back(this.wsStampedBefore)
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
    return [
      this.stampedBefore,
      this.wsStampedBefore,
      this.committedBefore,
      this.wsCommittedBefore,
    ].every((m) => this.found.moved(m).length === 0)
  }

  /**
   * Whether a task this one adds to wrote the committed `abs` in its last pass
   * here, a cache hit now or not. Undefined where one laid it and none ran here
   * yet: an entry does not say which of its files the command left alone.
   */
  private madeAbove(abs: string): boolean | undefined {
    const { run, node } = this.args
    if (upstreamLaid(this.args)?.(abs) !== true) return false
    const rel = relPosix(run.workspaceRoot, abs)
    const left = (node.addsToOutputsOf ?? []).map((id) =>
      leftAlone(run.workspaceRoot, id)?.has(rel),
    )
    return left.includes(false) ? true : left.includes(undefined) ? undefined : false
  }

  /**
   * `upstreamLaid`, less a committed file this task made in an earlier run,
   * where each task above that ran here found it and left it: their entries
   * hold it too, as a clean leaves what git tracks.
   */
  private laidAbove(): ((abs: string) => boolean) | undefined {
    const { args } = this
    const laid = upstreamLaid(args)
    if (laid === undefined) return undefined
    const left = ranAbove(args).map((id) => leftAlone(args.run.workspaceRoot, id))
    return (abs) => {
      if (!laid(abs)) return false
      const rel = relPosix(args.run.workspaceRoot, abs)
      return left.length === 0 || !left.every((l) => l?.has(rel) === true)
    }
  }

  /**
   * Before a cached keeper's first attempt: removes the pages of a task that added here and is
   * out of the config now (on this branch). Kept, its entry would hold them, and lay them old
   * over that task's; left out of it, pages this command makes itself by now would be missing.
   * Of one that writes into a later task's pages, those too: that task makes them again.
   */
  private async clearAway(): Promise<void> {
    const { args, cleanArgs, wsCleanArgs } = this
    const { node, run } = args
    const keeper = this.policy.keepOutputs && node.config.cache === true
    const away = keeper ? heldByAwayAdders(args) : undefined
    const added =
      this.wroteOver === 'known' || this.owesClean ? addedLater(args, undefined, true) : undefined
    const once = added === undefined ? undefined : await this.madeOnce()
    // One a step before it wrote in this run is that one's by now, and one that step's record told
    // it to leave alone.
    const steps = run.overlapping?.get(node.id) ?? []
    let kept: ((f: string) => boolean)[][] | undefined
    const above = (f: string): boolean =>
      (kept ??= (node.addsToOutputsOf ?? []).flatMap((id) => {
        const up = run.laterWriters?.node(id)
        return up === undefined || up.config.cache === true || !keepsOutputs(up, run.cleanOutputs)
          ? []
          : [steps.map((a) => gaveAway(run, a, up, true))]
      })).some((to) => to.length > 0 && to.every((gave) => gave(f)))
    // One that an uncached step above made, a banner's mark or not: that one's record stays.
    const ownAbove = (added === undefined ? [] : (node.addsToOutputsOf ?? [])).flatMap((id) => {
      const up = run.laterWriters?.node(id)
      return up === undefined || up.config.cache === true || !keepsOutputs(up, run.cleanOutputs)
        ? []
        : [wroteLast(run, up, true)]
    })
    // One a step above may make by now, whose tool found it up to date, would be lost.
    const moved = added === undefined ? (): boolean => false : await mayBeMovedUp(args)
    const mayGo = (f: string): boolean =>
      once?.(f) !== true &&
      writtenIn(run, f) === undefined &&
      !above(f) &&
      !moved(f) &&
      !(ownAbove.some((made) => made(f) === true) && !ownNow(f))
    // With one it wrote itself go all it wrote: a record left would call that one done.
    const by = added === undefined ? undefined : madeBy(args)
    // One a banner marked since is its own by its note.
    const its = added === undefined ? undefined : wroteLast(run, node, true)
    const alone = added === undefined ? [] : steps.filter((w) => !everBanner(run.workspaceRoot, w))
    const makers = alone.map((w) => wroteLast(run, w, true))
    const ownNow = (f: string): boolean =>
      by?.(f) === 'own' ||
      (by?.(f) === 'other' && its?.(f) === true && !makers.some((made) => made(f) === true))
    const lie =
      added === undefined
        ? []
        : [
            ...(await this.outputsNow()).filter((f) => !cleanArgs.committed(f)),
            ...(await this.wsOutputsNow()).filter((f) => !wsCleanArgs.committed(f)),
          ]
    const whole = lie.some((f) => added!(f) && ownNow(f) && mayGo(f))
    // And none, where one of them stays (made of a page that is gone, or perhaps by a step above
    // now): it may be the record. Not one it only marked.
    const wrote = whole ? wroteLast(run, node, true) : undefined
    const part =
      whole && lie.some((f) => ownNow(f) && (once!(f) || (wrote!(f) === true && !mayGo(f))))
    const goes = new Set(
      added === undefined
        ? []
        : lie.filter(
            (f) => (part ? added(f) && !ownNow(f) : added(f) || (whole && ownNow(f))) && mayGo(f),
          ),
    )
    // The same for a later step whose files a banner added since: that one's record would stay.
    const groups = makers.map((made) => lie.filter((f) => made(f) === true && !ownNow(f)))
    for (const its of groups)
      if (its.some((f) => goes.has(f)) && its.every(mayGo)) for (const f of its) goes.add(f)
    // Two may have noted one file: what stays for one stays for both.
    for (let kept = -1; kept !== goes.size;) {
      kept = goes.size
      for (const its of groups)
        if (!its.every((f) => goes.has(f))) for (const f of its) goes.delete(f)
    }
    const later = added && ((f: string): boolean => goes.has(f))
    if (away === undefined && later === undefined) return
    const own = keptAsOwn(args, node)
    const awayStays = keeper ? this.awayStays() : undefined
    const uncached = keeper ? this.madeByUncached() : undefined
    const stays =
      awayStays === undefined && uncached === undefined
        ? undefined
        : (f: string): boolean => awayStays?.(f) === true || (uncached?.(f) === true && !own(f))
    // One that adds to others finds theirs too, which that task may have written again.
    const upstreams = upstreamOwns(args)
    const theirs = (f: string): boolean =>
      later?.(f) === true ||
      (!own(f) && upstreams?.(f) !== true && away?.(f) === true && stays?.(f) !== true)
    const files = (await this.outputsNow()).filter((f) => !cleanArgs.committed(f) && theirs(f))
    const wsFiles = (await this.wsOutputsNow()).filter(
      (f) => !wsCleanArgs.committed(f) && theirs(f),
    )
    if (stays !== undefined)
      for (const f of [...(await this.outputsNow()), ...(await this.wsOutputsNow())])
        if (stays(f)) this.spared.set(f, heldStat(f)?.ctimeMs)
    if (files.length + wsFiles.length === 0) return
    // First: a run stopped half way has taken some.
    noteTakenFrom(args, [...files, ...wsFiles])
    if (added !== undefined)
      this.ranWithout = [...files, ...wsFiles].filter((f) => added(f) && later?.(f) === true)
    const keep = upstreamFolders(args)
    const rels = files.map((f) => relPosix(node.projectDir, f))
    const wsRels = wsFiles.map((f) => relPosix(run.workspaceRoot, f))
    await cleanOutputPaths({
      projectDir: node.projectDir,
      rels,
      outputs: this.policy.outputs,
      committed: cleanArgs.committed,
      keep,
    })
    await cleanOutputPaths({
      projectDir: run.workspaceRoot,
      rels: wsRels,
      outputs: this.policy.wsOutputs,
      committed: wsCleanArgs.committed,
      keep,
    })
    run.gitFilesCache?.markOutputsChanged(node.projectDir, rels)
    run.gitFilesCache?.markWorkspaceOutputsChanged(run.workspaceRoot, wsRels)
  }

  /**
   * Before a keeper's first attempt: removes pages a later step made, one that starts clean, since
   * the work of either changed. This one's tool, which leaves a page that is up to date, makes it
   * again if its making moved here, and else that step does, or its entry holds it.
   */
  private async clearMoved(keeps: boolean): Promise<void> {
    const { args, cleanArgs, wsCleanArgs } = this
    const { node, run } = args
    // One out of this run would not make them again.
    const later = (run.overlapping?.get(node.id) ?? []).filter(
      (w) =>
        keeps &&
        !keepsOutputs(w, run.cleanOutputs) &&
        !node.outsideAdders?.some(({ id }) => id === w.id),
    )
    // One that starts clean next lacks pages a later step took: it makes them all again, and this
    // one those that are its own by now.
    const owing = (run.overlapping?.get(node.id) ?? []).filter(
      (w) =>
        ((keeps && w.config.cache === true && toStartClean({ ...args, node: w })) ||
          mayMakeSince(run, w, node)) &&
        tookAs(run.workspaceRoot, w.id).size === 0 &&
        !node.outsideAdders?.some(({ id }) => id === w.id),
    )
    if (later.length + owing.length === 0) return
    const steps = [node, ...sharers(args)]
    const away = later.flatMap((w) =>
      madeByGone(run, w, steps, entriesHold(args, w, false), run.laterWriters!.configured),
    )
    const moved = new Map([
      ...later.flatMap((w) => onlyMadeBy(run, w, node, steps).map((f) => [f, w.id] as const)),
      ...owing.flatMap((w) => onlyMadeBy(run, w, node, steps, true).map((f) => [f, w.id] as const)),
      // One of a step that is gone, which `w` made before it: cleared as `w` starts, after this
      // one found it up to date, nobody would make it.
      ...away,
    ])
    const owes = new Set(owing.map(({ id }) => id))
    if (moved.size === 0) return
    // Nor one a keeper above has by its notes: found up to date there, it is made no more.
    const kept = this.andAbove()
      .filter((t) => keepsOutputs(t, run.cleanOutputs))
      .map((t) => keptAsOwn(args, t))
    // Nor one that a step above names, that overlaps not the one that made it: it ran, and nothing
    // was cleared for it. One that starts clean cleared none of that one's either.
    const above = this.andAbove()
      .filter((t) => t !== node)
      .map((t) => ({
        names: globsHold(t.projectDir, run.workspaceRoot, t.config.outputs),
        over: new Set(run.overlapping?.get(t.id)?.map(({ id }) => id)),
        may: keepsOutputs(t, run.cleanOutputs)
          ? NO_PAGE
          : (f: string) =>
              [...later, ...owing].some((w) => w.id === moved.get(f) && mayHaveMoved(run, w, t)(f)),
      }))
    const own = (f: string): boolean =>
      kept.some((has) => has(f)) ||
      above.some(({ names, over, may }) => names(f) && (!over.has(moved.get(f)!) || may(f)))
    // One made of a page it took: that page is gone, and with it what it would be made of.
    const goers = new Set(moved.values())
    const renamed = await this.madeOnce(later, (id) => goers.has(id))
    // Nor one a step above was left for that reason: its tool found it up to date, and makes it no more.
    const left = leftFirst.get(run) ?? new Map<string, string>()
    leftFirst.set(run, left)
    const line = new Set(this.andAbove().map((t) => t.id))
    const spared = (f: string): boolean => {
      if (renamed(f) && !left.has(f)) left.set(f, node.id)
      return renamed(f) || (left.has(f) && line.has(left.get(f)!))
    }
    // All of a step or none: its record may be among them.
    const part = new Set(
      [...moved].flatMap(([f, by]) =>
        !owes.has(by) && heldStat(f) !== undefined && !own(f) && spared(f) ? [by] : [],
      ),
    )
    // An uncached one's record may lie beside the folder: told, it starts clean.
    const told = new Set([
      ...owing.filter((w) => w.config.cache !== true).map(({ id }) => id),
      ...away.map(([, id]) => id),
    ])
    const goes = (root: string, files: readonly string[], git: (f: string) => boolean): string[] =>
      files
        .filter((f) => moved.has(f) && !part.has(moved.get(f)!) && !own(f) && !git(f))
        .map((f) => {
          if (told.delete(moved.get(f)!)) noteTaken(run.workspaceRoot, moved.get(f)!)
          return relPosix(root, f)
        })
    // Its empty folders too: a copy finds what lies there.
    const mine = foldersNamed(args)
    const theirs = new Set(later.flatMap((w) => [...foldersNamed(args, w)]))
    const emptyOf = (root: string, dirs: readonly string[]): string[] =>
      dirs.filter((d) => theirs.has(d) && !mine.has(d)).map((d) => relPosix(root, d))
    const { outputs, wsOutputs } = this.policy
    const tree = outputs.length > 0 ? await resolveOutputTree(cleanArgs) : undefined
    const wsTree = wsOutputs.length > 0 ? await resolveWorkspaceOutputTree(wsCleanArgs) : undefined
    if (tree !== undefined) {
      const rels = goes(node.projectDir, tree.files, cleanArgs.committed)
      const emptyDirs = emptyOf(node.projectDir, tree.emptyDirs)
      const { committed } = cleanArgs
      if (rels.length + emptyDirs.length > 0)
        await cleanOutputPaths({
          projectDir: node.projectDir,
          rels,
          outputs,
          committed,
          emptyDirs,
        })
      run.gitFilesCache?.markOutputsChanged(node.projectDir, rels)
    }
    if (wsTree !== undefined) {
      const rels = goes(run.workspaceRoot, wsTree.files, wsCleanArgs.committed)
      const emptyDirs = emptyOf(run.workspaceRoot, wsTree.emptyDirs)
      const { committed } = wsCleanArgs
      if (rels.length + emptyDirs.length > 0)
        await cleanOutputPaths({
          projectDir: run.workspaceRoot,
          rels,
          outputs: wsOutputs,
          committed,
          emptyDirs,
        })
      run.gitFilesCache?.markWorkspaceOutputsChanged(run.workspaceRoot, rels)
    }
    // All of one that starts clean next: this one may name each of its files, and so none of those.
    const names = globsHold(node.projectDir, run.workspaceRoot, node.config.outputs)
    for (const w of owing) {
      const { files = [], workspaceFiles = [] } = w.config.outputs ?? {}
      for (const [projectDir, globs, git] of [
        [w.projectDir, files, committedFiles(run.gitFilesCache, w.projectDir)],
        [run.workspaceRoot, workspaceFiles, wsCleanArgs.committed],
      ] as const) {
        const its = globsHold(projectDir, projectDir, { files: globs })
        const lie = [...moved].flatMap(([f, by]) =>
          by === w.id && its(f) && !names(f) && heldStat(f) !== undefined ? [f] : [],
        )
        const rels = goes(projectDir, lie, git)
        if (rels.length === 0) continue
        await cleanOutputPaths({ projectDir, rels, outputs: globs, committed: git })
        if (globs === files) run.gitFilesCache?.markOutputsChanged(projectDir, rels)
        else run.gitFilesCache?.markWorkspaceOutputsChanged(projectDir, rels)
      }
    }
  }

  /**
   * Before the first attempt: removes what tasks that run after this one
   * added to an upstream's outputs in an earlier run. The upstream is up to
   * date beside them, and a clean checkout would not hold them yet.
   */
  private async clearLaterWriters(): Promise<void> {
    const { run, node } = this.args
    const outside = run.laterWriters?.outside(node.id) ?? []
    const later = [...(run.laterWriters?.of(node.id) ?? []), ...outside]
    if (later.length === 0) return
    // One outside the run is not made again here: a page git does not hold yet
    // would be missing from the next commit.
    const nextCommit = outside.length > 0 ? uncommittedPages(run) : undefined
    // Asked only of a file one left: most runs find none.
    const under = run.laterWriters!.under(node.id)
    let above: { held: ReadonlySet<string>; kept: (abs: string) => boolean } | undefined
    const fromAbove = (abs: string): boolean => {
      if (above === undefined) {
        above = { held: heldAbove(this.args, under), kept: keptAbove(this.args, under) }
      }
      return above.held.has(abs) || above.kept(abs)
    }
    // One a step above names, that overlaps not the one that left it, is that step's now: it ran,
    // and may have found it up to date.
    let naming: { names: (abs: string) => boolean; over: ReadonlySet<string> }[] | undefined
    const namedAbove = (w: TaskNode, abs: string): boolean =>
      (naming ??= [...under].flatMap((id) => {
        const t = run.laterWriters!.node(id)
        // One whose outputs never land here found none.
        if (t?.config.outputs === undefined || t.config.exec?.remote === 'only') return []
        return {
          names: globsHold(t.projectDir, run.workspaceRoot, t.config.outputs),
          over: new Set(run.overlapping?.get(id)?.map((o) => o.id)),
        }
      })).some(({ names, over }) => !over.has(w.id) && names(abs))
    const adders = [node, ...(run.overlapping?.get(node.id) ?? [])]
    // One a step above may make by now, whose tool found it up to date, would be lost.
    const moved = await mayBeMovedUp(this.args, later)
    // Of any of them: one after it may have written into such a page (a banner) and hold it as its own.
    const once = await this.madeOnce([...this.andAbove(), ...later])
    for (const w of later) {
      if (keepsOutputs(w, run.cleanOutputs)) continue
      const its = await madeOfTaken(this.args, w)
      const renamed = (f: string): boolean => its(f) || once(f)
      // One a step before it makes by now, that this one only marked since (a banner).
      const marked = everBanner(run.workspaceRoot, w)
        ? await Promise.all(
            // Or one between them, whose record would call it done.
            [
              node,
              ...[...under].flatMap((id) => run.laterWriters!.node(id) ?? []),
              ...later.filter((t) => w.addsToOutputsOf?.includes(t.id)),
            ].map((t) => makesStill(this.args, t)),
          )
        : []
      // One a task between them keeps, or one beside this task in a folder of its own, and
      // has no need to write: its tool's record names it still.
      const beside = (w.addsToOutputsOf ?? [])
        .filter((id) => !under.has(id) && !adders.some((a) => a.id === id))
        .flatMap((id) => run.laterWriters!.anywhere(id) ?? [])
      // What one beside declares and neither this task nor one above it does is that one's to
      // clear, whether it keeps its outputs or not: it may write there right now.
      const theirs = beside.map((a) => globsHold(a.projectDir, run.workspaceRoot, a.config.outputs))
      const inLine =
        theirs.length === 0
          ? []
          : [node, ...[...under].flatMap((id) => run.laterWriters!.node(id) ?? [])].map((a) =>
              globsHold(a.projectDir, run.workspaceRoot, a.config.outputs),
            )
      const last = wroteLast(run, w)
      const between = [...adders, ...beside]
        .filter(
          (a) =>
            a.id !== w.id &&
            keepsOutputs(a, run.cleanOutputs) &&
            w.addsToOutputsOf?.includes(a.id) === true,
        )
        .flatMap((a) => {
          const [holds, wrote] =
            a.config.cache === true
              ? [keptAsOwn(this.args, a), NO_PAGE]
              : [madeByNote(run.workspaceRoot, a), wroteLast(run, a, true)]
          // One it made over this one's, that this one's note names no more, is its own since.
          return [holds, (abs: string): boolean => wrote(abs) === true && last(abs) === false]
        })
      const known = (abs: string): boolean =>
        fromAbove(abs) || namedAbove(w, abs) || marked.some((made) => made(abs))
      const stays = (abs: string): boolean =>
        known(abs) ||
        moved(abs) ||
        renamed(abs) ||
        (theirs.some((names) => names(abs)) && !inLine.some((names) => names(abs))) ||
        between.some((holds) => holds(abs)) ||
        (outside.includes(w) && nextCommit!(w.projectDir, abs))
      const left = ownLeftovers(
        {
          cache: run.cache,
          taskId: w.id,
          projectDir: w.projectDir,
          workspaceRoot: run.workspaceRoot,
          ...(run.gitFilesCache !== undefined ? { gitFilesCache: run.gitFilesCache } : {}),
        },
        '',
        [],
        [],
      )
      const mine = new Set(left.rels)
      const wsMine = new Set(left.wsRels)
      // A run that saved no entry noted what it added.
      const inProject = globsHold(w.projectDir, w.projectDir, {
        files: w.config.outputs?.files ?? [],
      })
      const shared = (w.addsToOutputsOf ?? []).flatMap((id) => {
        const up = run.laterWriters?.node(id)
        return up === undefined
          ? []
          : [globsHold(up.projectDir, run.workspaceRoot, up.config.outputs)]
      })
      const noted = addedMayGo(run.workspaceRoot, w.id) ? lastAdded(run.workspaceRoot, w.id) : []
      for (const [abs, was] of noted) {
        const st = heldStat(abs)
        if (st === undefined || !sameAdded(was, abs, st)) continue
        // One beside the folder they share: no other task writes there.
        if (!shared.some((names) => names(abs))) continue
        if (inProject(abs)) mine.add(relPosix(w.projectDir, abs))
        else wsMine.add(relPosix(run.workspaceRoot, abs))
      }
      // One that may be a step's above by now may be its record as well: then all it made stays.
      const lie = [
        ...[...mine].map((r) => path.join(w.projectDir, r)),
        ...[...wsMine].map((r) => path.join(run.workspaceRoot, r)),
      ].filter((abs) => !known(abs))
      const makes = lie.some((f) => moved(f) || renamed(f)) ? wroteLast(run, w, true) : NO_PAGE
      const goes = (abs: string): boolean => !stays(abs) && makes(abs) !== true
      const rels = [...mine].filter((r) => goes(path.join(w.projectDir, r)))
      const wsRels = [...wsMine].filter((r) => goes(path.join(run.workspaceRoot, r)))
      if (rels.length + wsRels.length > 0) noteTaken(run.workspaceRoot, w.id)
      if (rels.length > 0) {
        await cleanOutputPaths({
          projectDir: w.projectDir,
          rels,
          outputs: w.config.outputs?.files ?? [],
          committed: committedFiles(run.gitFilesCache, w.projectDir),
        })
        run.gitFilesCache?.markOutputsChanged(w.projectDir, rels)
      }
      if (wsRels.length > 0) {
        await cleanOutputPaths({
          projectDir: run.workspaceRoot,
          rels: wsRels,
          outputs: w.config.outputs?.workspaceFiles ?? [],
          committed: committedFiles(run.gitFilesCache, run.workspaceRoot),
        })
        run.gitFilesCache?.markWorkspaceOutputsChanged(run.workspaceRoot, wsRels)
      }
    }
  }

  /**
   * Before an additive task's first attempt: removes what an earlier run of
   * it, or of a task adding to it, left under its outputs, as an exclusive
   * task's clean does. What its upstreams hold stays, and all of it where the
   * task keeps its outputs whole.
   */
  private async clearEarlierRun(
    held?: ReadonlyMap<string, string>,
    /** A page its dependant's record names still (`sparedPages`). */
    spared: (abs: string) => boolean = () => false,
  ): Promise<void> {
    const { args, cleanArgs, wsCleanArgs } = this
    const { node, run } = args
    const { outputs, wsOutputs, keepOutputs } = this.policy
    const mayGo = addedMayGo(run.workspaceRoot, node.id)
    const was = (this.unknownBefore = lastUnknown(run.workspaceRoot, node.id))
    if (was !== undefined && isLocalExecutor(args.executor)) {
      for (const f of stillUnknown(run.workspaceRoot, was)) this.unknownBeside.add(f)
      // Until its command ended and noted them anew.
      noteUnknown(run.workspaceRoot, node.id, { ...was, running: true })
    }
    const gone = (run.overlapping?.get(node.id) ?? [])
      .flatMap((w) => [...tookAs(run.workspaceRoot, w.id).keys()])
      .filter((f) => heldStat(f) === undefined)
    // Steps after this one that made some of those: one makes them again once all it made goes here.
    const makers =
      gone.length === 0
        ? []
        : (run.overlapping?.get(node.id) ?? [])
            .map((w) => wroteLast(run, w))
            .filter((wrote) => gone.some((f) => wrote(f) === true))
    let lost = false
    const fresh = keepOutputs && this.lacksTaken()
    if (node.config.cache === true) {
      const makes = gone.length > 0 ? await makesStill(args, node) : NO_PAGE
      this.lacks = gone.filter(makes)
      lost = fresh || (makers.length > 0 && (node.addsToOutputsOf?.length ?? 0) > 0)
    }
    if (
      keepOutputs &&
      // Git's versions went back (`prepare`).
      (held?.size ?? 0) === 0 &&
      !leftHalfWay(args) &&
      !this.owesClean &&
      !additionsTaken(args) &&
      !lost &&
      !(node.config.cache === true ? this.partGone() : await this.halfGone()) &&
      !(await this.cutShort())
    )
      return
    let taken = await this.madeOnce()
    // Its own go where it is cached and makes them of its sources: its entry lacks each a later step
    // took, so it makes all again. Not what it made of pages it took itself.
    const own =
      node.config.cache === true || !keepOutputs ? await renamedBy(args, node, true) : undefined
    const makes = node.config.cache === true ? await makesStill(args, node) : NO_PAGE
    let compiles = false
    const renamed = (f: string): boolean =>
      taken(f) && !(compiles && own?.(f) !== true && ownLast(f))
    const asked = upstreamOwns(args)
    if (asked === undefined) return
    // Asked of each page several times, and nothing is written till they are cleared.
    const once = (ask: (f: string) => boolean): ((f: string) => boolean) => {
      const answers = new Map<string, boolean>()
      return (f) => {
        let is = answers.get(f)
        if (is === undefined) answers.set(f, (is = ask(f)))
        return is
      }
    }
    const upstreams = once(asked)
    // The globs of one that ran name this task's files too: those lie as an
    // entry of this task left them.
    const mine = once(entriesHold(args, node))
    const doubts = upstreamUnsure(args)
    const unsure = doubts && once((f) => doubts(f))
    // Also one a dependant wrote again since: its row there lies no longer.
    const named = entriesHold(args, node, false)
    const above = notUpstreams(args)
    // One that owes a clean start has lost a later step's pages (`clearAway`): with its own record
    // left, nobody would make those that are its own by now.
    const made = this.owesClean ? lastMade(run.workspaceRoot, node.id)?.made : undefined
    // One that was the first step of the folder till now noted them by its work alone.
    const whose = this.owesClean ? madeBy(args) : undefined
    const noted = lastAdded(run.workspaceRoot, node.id)
    // Of one that was the first, with only the order changed, its note tells.
    const asNow = !keepOutputs ? once(madeAsNow(run, node, sharers(args))) : NO_PAGE
    let added = mayGo
      ? addedLast(args)
      : (f: string) => made?.has(f) === true || whose?.(f) === 'own' || asNow(f)
    // A task above that kept it without writing it cannot tell either.
    const doubted = (node.addsToOutputsOf ?? []).flatMap((id) => {
      const up = run.laterWriters?.node(id)
      return up === undefined ? [] : [doubtedOwn({ ...args, node: up })]
    })
    // While one lies there that nothing names, so do its own beside the folder that nothing
    // names, a record that tells of all: then all of them stay.
    let unclear = false
    // One its note or a later step's names is in no doubt, though a run left it alone since.
    const notes = [node, ...(run.overlapping?.get(node.id) ?? [])].map((w) =>
      wroteLast(run, w, true),
    )
    const told = (f: string): boolean => notes.some((wrote) => wrote(f) === true)
    const look = (f: string): void => {
      if (mine(f)) this.namedBeside.add(f)
      if (unsure?.(f) !== true && !doubted.some((d) => d.has(f))) return
      if (!mine(f) && !named(f) && !added(f) && !told(f)) unclear = true
      if (noted.has(f)) this.notedBeside.add(f)
      else if (was === undefined && !mine(f) && !named(f)) this.unknownBeside.add(f)
    }
    // An entry of this task holds each page it wrote again too. One a task above made stays:
    // that one's record says it is done, and nobody would write it again.
    const keepers = (node.addsToOutputsOf ?? []).flatMap((id): Keeper[] => {
      const up = run.laterWriters?.node(id)
      if (up === undefined || !keepsOutputs(up, run.cleanOutputs)) return []
      if (up.config.cache !== true) {
        const last = lastMade(run.workspaceRoot, id)
        return [
          {
            made: (f) => last?.made.has(f) === true,
            unknown: (f) => last === undefined || last.running || last.unknown.has(f),
          },
        ]
      }
      // Its note tells, and with none its entries: an old one may name a page it gave up.
      const left = lastOwnFiles({ ...args, node: up })
      const holds = keptAsOwn(args, up)
      const told = left !== undefined || taskEntryHashes(run.cache, id).length > 0
      // One of a build that did not add to that task (both were one step) may be either's.
      const alone = this.notBeside(node, this.command, id)
      const unknown = (f: string): boolean => !told || alone?.(f) === true
      return [{ made: (f) => left?.has(f) ?? holds(f), unknown }]
    })
    const madeAbove = (f: string): boolean => keepers.some((k) => k.made(f))
    // One this task noted as its own, written since (a dependant's stamp), but by none above.
    const below = (run.overlapping?.get(node.id) ?? [])
      .filter((a) => a.config.cache === true)
      .map((a) => once(entriesHold(args, a)))
    const stamped = (f: string): boolean =>
      mayGo && noted.has(f) && (unsure?.(f) === true || below.some((left) => left(f)))
    // Nobody knows who made it: gone, it may be lost, and with it kept no entry is made.
    const anyones = (f: string): boolean =>
      whose?.(f) !== 'own' &&
      !asNow(f) &&
      // One a step behind wrote again as well is as unsure.
      (unsure?.(f) === true || below.some((left) => left(f))) &&
      (mine(f) || named(f) || noted.has(f)) &&
      // What this task wrote again in a run that was not saved is in doubt still.
      (doubted.some((d) => d.has(f)) || (!noted.has(f) && keepers.some((k) => k.unknown(f))))
    // One it wrote last goes with the rest, its record among them, though a task above left it too.
    let by: ReturnType<typeof madeBy> | undefined
    const ownLast = (f: string): boolean => (by ??= madeBy(args))(f) === 'own'
    const owned = (f: string): boolean => {
      if (madeAbove(f)) return true
      if (anyones(f)) {
        this.anyones ??= f
        return true
      }
      return (
        upstreams(f) &&
        !(unsure?.(f) === true && mine(f)) &&
        !((named(f) || added(f) || stamped(f) || (lost && told(f))) && above?.(f) === true) &&
        !(added(f) && ownLast(f))
      )
    }
    // Cleared in part, a tool's state file stays and tells of files that went.
    if (keepOutputs && (await this.strayRecord(held))) return
    const tree = outputs.length > 0 ? await resolveOutputTree(cleanArgs) : undefined
    const wsTree = wsOutputs.length > 0 ? await resolveWorkspaceOutputTree(wsCleanArgs) : undefined
    const all = [...(tree?.files ?? []), ...(wsTree?.files ?? [])]
    // Or one that starts clean lacks one a later step took: with its record left, it stays unsaved.
    compiles =
      fresh ||
      (!keepOutputs && this.lacks.length > 0) ||
      // The first step till now, with only the order changed: all it made goes.
      all.some((f) => asNow(f) && ownLast(f)) ||
      all.some((f) => makes(f) && own?.(f) !== true && ownLast(f))
    const whole = !this.owesClean && !additionsTaken(args)
    if (keepOutputs && whole && all.some((f) => unsure?.(f) === true && !mine(f) && !told(f)))
      return
    this.lookedBeside = true
    // An empty folder is an earlier run's too, but for one a task above made.
    const keep = upstreamFolders(args)
    const aboveIs = folderAbove(args)
    const emptyOf = (root: string, dirs: readonly string[]): string[] =>
      dirs.filter((d) => aboveIs?.(d) === false).map((d) => relPosix(root, d))
    for (const f of all) look(f)
    // A task above took some, so a record beside the folder goes: this one's pages go with it,
    // but where one of the files in it may be the record.
    if (!mayGo && additionsTaken(args) && was === undefined) {
      const exact = addedLast(args)
      const asNoted = [...noted.keys()].every((f) => exact(f) || heldStat(f) === undefined)
      if (asNoted && allNamed(run.workspaceRoot, node.id)) added = (f) => exact(f) || asNow(f)
    }
    const nameless = (f: string): boolean =>
      !upstreams(f) && !mine(f) && !named(f) && !added(f) && !told(f)
    const left = unclear && !additionsTaken(args) ? all.find(nameless) : undefined
    if (left !== undefined) {
      // Of an earlier build perhaps: no entry is made of it.
      this.unsure ??= left
      return
    }
    // Pages of a task that adds to this one go too: its next run is told. Not those of an
    // uncached one, whose tool may go by a record nobody sees (`keptBeside`).
    const beside = keepOutputs ? keptBeside(args) : undefined
    const away = keepOutputs ? this.awayStays() : undefined
    // One a step above may make by now, whose tool found it up to date, would be lost.
    const moved = await mayBeMovedUp(args)
    // One a step above wrote since, that found it up to date in this run: its record tells of it.
    const theirs = await wroteAbove(args)
    const stays = (f: string): boolean =>
      ((beside?.(f) === true || away?.(f) === true) && !named(f) && !noted.has(f)) ||
      moved(f) ||
      theirs?.(f) === true
    // One a later step makes since: its record tells of it, and nobody would write it again.
    const given = this.given('both')
    const untold = keepOutputs ? await mayBeUntold(args, async () => all) : undefined
    let goes = all.filter(
      (f) => !owned(f) && !spared(f) && !stays(f) && !given(f) && untold?.(f) !== true,
    )
    // Its own go all or none: a record that stays would call those that went done.
    const ownTogether = async (): Promise<void> => {
      const stay = goes.some(ownLast) ? all.filter((f) => !owned(f) && ownLast(f)) : []
      if (stay.some(moved)) {
        // One a banner marked since is its own by the note of its work alone.
        const wrote = wroteLast(run, node, true)
        goes = goes.filter((f) => !ownLast(f) && wrote(f) !== true)
      } else if (stay.some(renamed)) {
        // Made of pages that are gone, and named after one perhaps: those of a deleted source go.
        const read = keepOutputs ? undefined : await sourcesWithAbove(args)
        const there = read !== undefined && sourcesThere(run.workspaceRoot, node.id, read)
        // One of a page that a step above wrote again is made anew all the same.
        const others = [node.id, ...(run.overlapping?.get(node.id) ?? []).map((a) => a.id)]
        const took = others.flatMap((id) => [...tookBack(run.workspaceRoot, id)])
        const back = new Set(took.map(stemOf))
        const [makes, above] = [await makesStill(args, node), await sourcesAbove(args, node)]
        const names = lastSources(run.workspaceRoot, node.id)
        const gone = (f: string): boolean =>
          (!there || renamed(f) || back.has(stemOf(f))) &&
          (names.size === 0 || names.has(stemOf(f))) &&
          (!makes(f) || above?.has(stemOf(f)) === false)
        goes = goes.filter((f) => !ownLast(f) || gone(f))
      }
    }
    await ownTogether()
    // Those of a later step go all together: with its record left, it makes none again.
    const later = goes.length === 0 ? [] : (run.overlapping?.get(node.id) ?? [])
    const wrote = later.map((w) => wroteLast(run, w))
    const takers = [
      ...wrote.map((by) => all.filter((f) => by(f) === true && !ownLast(f))),
      ...this.gave(true, 'both').map((to) => all.filter(to)),
    ]
    const together = (): void => {
      for (let kept = -1; kept !== goes.length;) {
        kept = goes.length
        const go = new Set(goes.filter((f) => !renamed(f)))
        const stay = new Set(takers.filter((lie) => !lie.every((f) => go.has(f))).flat())
        if (stay.size > 0) goes = goes.filter((f) => !stay.has(f))
      }
    }
    together()
    // One of them keeps its own: nobody makes again what it made, nor what was made of that.
    const go = new Set(goes)
    if (makers.some((wrote) => all.some((f) => wrote(f) === true && !go.has(f)))) {
      taken = await this.madeOnce(undefined, () => false)
      await ownTogether()
      together()
    }
    const going = new Set(goes.filter((f) => !renamed(f)))
    // Its own still, though a later step wrote into it and this command leaves it alone.
    if (going.size < goes.length && !this.lastWasAnother())
      for (const f of goes) if (!going.has(f) && named(f)) this.putBack.add(f)
    noteTakenFrom(args, [...going])
    if (tree !== undefined) {
      const rels = tree.files.filter((f) => going.has(f)).map((f) => relPosix(node.projectDir, f))
      const emptyDirs = emptyOf(node.projectDir, tree.emptyDirs)
      if (rels.length + emptyDirs.length > 0)
        await cleanOutputPaths({
          projectDir: node.projectDir,
          rels,
          outputs,
          committed: cleanArgs.committed,
          emptyDirs,
          keep,
        })
      run.gitFilesCache?.markOutputsChanged(node.projectDir, rels)
    }
    if (wsTree !== undefined) {
      const rels = wsTree.files
        .filter((f) => going.has(f))
        .map((f) => relPosix(run.workspaceRoot, f))
      const emptyDirs = emptyOf(run.workspaceRoot, wsTree.emptyDirs)
      if (rels.length + emptyDirs.length > 0)
        await cleanOutputPaths({
          projectDir: run.workspaceRoot,
          rels,
          outputs: wsOutputs,
          committed: wsCleanArgs.committed,
          emptyDirs,
          keep,
        })
      run.gitFilesCache?.markWorkspaceOutputsChanged(run.workspaceRoot, rels)
    }
    takenMadeGood(args)
  }

  /**
   * What an additive run saves as its own, or undefined when it removed a
   * file it found: no entry replays a removal (`ownOutputsSince`), so the
   * task saves nothing and runs again. Undefined too for any task whose run
   * removed a committed file its clean left (`committedKept`).
   */
  async own(key: string): Promise<OwnOutputs | undefined> {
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
        `${relPosix(this.args.run.workspaceRoot, lying)} ${
          this.unknown || this.doubts
            ? 'was there before this build, and no note tells which task makes it now: delete the outputs, with any record their tools keep of them, to save'
            : this.joined
              ? 'was there before this build, and a task that is new here may make it now: the next build tells'
              : 'is of an earlier build: the next one starts clean'
        }`,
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
    const mine: OwnOutputs = {}
    for (const f of this.over) return this.unsaved(this.wroteInto(f))
    // One that keeps its folder finds what a dependant added there last time:
    // the dependant's, or a hit put it back after its source was gone.
    const keeps = this.policy.keepOutputs && !this.policy.additive
    const kept = keeps && this.foundAt !== undefined ? keptBeside(this.args) : undefined
    const theirs = keeps
      ? (heldByAdders(this.args) ?? (kept === undefined ? undefined : () => false))
      : undefined
    if (theirs !== undefined) {
      const [files, wsFiles] = [await this.outputsNow(), await this.wsOutputsNow()]
      // One a dependant wrote again is still this task's: an entry of its own names it.
      const ours = keptAsOwn(this.args, this.args.node)
      // One popped with the record that names it is in step with that.
      const found = this.popped ? () => false : leftForAdders(this.args)
      // One this command wrote is its own all the same.
      const beside = (f: string): boolean => {
        const at = kept?.(f) === true ? this.foundAt?.get(f) : this.spared.get(f)
        return at !== undefined && at === heldStat(f)?.ctimeMs
      }
      const pre = preRunOf(this.args, this.args.node.id)
      const whose = this.madeBy()
      // One it left as it lay and a later step makes since, though an entry of its names it still.
      const [byUncached, since] = [this.given(), this.givenSince()]
      const gave = (f: string): boolean => byUncached(f) || since(f)
      const lay = (f: string): boolean =>
        (this.foundAt?.get(f) ?? this.spared.get(f)) === heldStat(f)?.ctimeMs
      const given = (f: string): boolean => gave(f) && lay(f)
      const made = this.madeByLater()
      const byLater = (f: string): boolean => lay(f) && made(f)
      const added = (f: string): boolean =>
        whose(f) !== 'own' &&
        (given(f) || (!ours(f) && (theirs(f) || found(f) || beside(f) || byLater(f))))
      const moved = [...files, ...wsFiles].find(
        (f) => added(f) && liesAs(f, pre?.get(f)) && whose(f) === 'none',
      )
      if (moved !== undefined) return this.unsaved(this.foundUnsure(moved))
      const { beside: uncached, later } = this.ofOtherWork
      const lies = (f: string): boolean => !added(f) && heldStat(f) !== undefined
      const old =
        [...(kept === undefined ? [] : uncached), ...later].find(lies) ??
        // An entry of its own may name a page that a later step makes since, too.
        (await olderThanSource(
          this.args,
          [...uncached, ...files.filter(byLater), ...wsFiles.filter(byLater)].filter(lies),
        ))
      if (old !== undefined) return this.unsaved(this.madeLaterPerhaps(old))
      const below = addersFolders(this.args, () => false)
      const named = foldersNamed(this.args)
      const folders = (dirs: readonly string[]): string[] =>
        dirs.filter((d) => named.has(d) || !below(d))
      if (files.some(added)) {
        mine.ownOutputFiles = files.filter((f) => !added(f))
        mine.ownOutputDirs = folders((await resolveOutputTree(this.cleanArgs)).emptyDirs)
      }
      if (wsFiles.some(added)) {
        mine.ownWsOutputFiles = wsFiles.filter((f) => !added(f))
        mine.ownWsOutputDirs = folders(
          (await resolveWorkspaceOutputTree(this.wsCleanArgs)).emptyDirs,
        )
      }
      return mine
    }
    const lost = this.lacks.find((f) => heldStat(f) === undefined)
    if (lost !== undefined) {
      noteStartsClean(this.args, this.args.node, true, 'took')
      return this.unsaved(
        `a task after it took ${relPosix(this.args.run.workspaceRoot, lost)}, and it did not make that again: the next run starts clean`,
      )
    }
    // Nor is a page its clean spared for a dependant its own.
    if (this.spared.size > 0) {
      const whose = this.madeBy()
      // Nor one a later step makes, that lay here before this command and does still.
      const [given, byLater] = [this.given(), this.madeByLater()]
      const lay = (f: string): number | undefined =>
        this.spared.get(f) ??
        this.foundAt?.get(f) ??
        (this.stampedBefore?.get(f) ?? this.wsStampedBefore?.get(f))?.ctimeMs
      const spared = (f: string): boolean =>
        (this.spared.has(f) || given(f) || byLater(f)) &&
        lay(f) === heldStat(f)?.ctimeMs &&
        whose(f) !== 'own'
      // Set for the side that holds one alone: the save checks the other as a whole.
      const [files, wsFiles] = [await this.outputsNow(), await this.wsOutputsNow()]
      const nobodys = [...files, ...wsFiles].find((f) => spared(f) && whose(f) === 'none')
      if (nobodys !== undefined) return this.unsaved(this.foundUnsure(nobodys))
      const { beside } = this.ofOtherWork
      const old = await olderThanSource(
        this.args,
        beside.filter((f) => !spared(f)),
      )
      if (old !== undefined) return this.unsaved(this.madeLaterPerhaps(old))
      if (files.some(spared)) {
        mine.ownOutputFiles = files.filter((f) => !spared(f))
        mine.ownOutputDirs = (await resolveOutputTree(this.cleanArgs)).emptyDirs
      }
      if (wsFiles.some(spared)) {
        mine.ownWsOutputFiles = wsFiles.filter((f) => !spared(f))
        mine.ownWsOutputDirs = (await resolveWorkspaceOutputTree(this.wsCleanArgs)).emptyDirs
      }
      return mine
    }
    const above = this.andAbove().slice(1)
    const once = await Promise.all(above.map((a) => renamedBy(this.args, a, true)))
    const left = this.leftByOwnEntries(await madeHere(this.args, this.keyedBy), (abs) =>
      once.some((made) => made(abs)),
    )
    // One found empty is its own where it keeps its folder and an entry of its
    // names it, or no task above or below can have made it.
    const made = (now: ReadonlySet<string>, before: ReadonlySet<string>): string[] =>
      [...now].filter((d) => !before.has(d) || isOwn(d)).sort()
    let isOwn = (_d: string): boolean => false
    if (this.policy.keepOutputs && this.emptyBefore.size + this.wsEmptyBefore.size > 0) {
      const [rows, above] = [upstreamRows(this.args), folderAbove(this.args)]
      const [named, below] = [foldersNamed(this.args), addersFolders(this.args, () => true)]
      isOwn = (d) => (named.has(d) ? rows?.(d) !== true : above?.(d) === false && !below(d))
    }
    const removed = 'it removed a file it found under its outputs, which no hit puts back'
    if (this.stampedBefore !== undefined) {
      const empty = new Set<string>()
      const files = await ownOutputsSince(
        this.cleanArgs,
        this.stampedBefore,
        left.left,
        left.wasLeft,
        empty,
      )
      if (files === undefined) return this.unsaved(removed)
      mine.ownOutputFiles = files
      mine.ownOutputDirs = made(empty, this.emptyBefore)
    }
    if (this.wsStampedBefore !== undefined) {
      const empty = new Set<string>()
      const files = await ownWorkspaceOutputsSince(
        this.wsCleanArgs,
        this.wsStampedBefore,
        left.left,
        left.wasLeft,
        empty,
      )
      if (files === undefined) return this.unsaved(removed)
      mine.ownWsOutputFiles = files
      mine.ownWsOutputDirs = made(empty, this.wsEmptyBefore)
    }
    const folder = this.folderChanged(mine, isOwn)
    if (folder !== undefined) return this.unsaved(folder)
    // Once it is one step with those above it, all it leaves is in its own hands.
    const took = this.policy.additive
      ? tookOfUncached(this.args, this.args.node).keys().next().value
      : undefined
    if (took !== undefined)
      return this.unsaved(
        `an earlier run of it removed ${relPosix(this.args.run.workspaceRoot, took)}, which a task before it made and no hit takes away: once it makes that no more, delete the outputs of both to save`,
      )
    // Saved without it, the entry would hold too little: a hit over a wiped
    // tree restored none of it, green (2026-12-03).
    await this.doubtFirst()
    // Its entry is right: nothing is saved over it.
    if (this.forHit !== undefined) {
      const page = relPosix(this.args.run.workspaceRoot, this.forHit.page)
      return this.unsaved(
        this.forHit.left
          ? `${page} is of an earlier build: the next one starts clean`
          : `it ran as its cached result would take ${page} away, which a task before it made: that result is kept`,
      )
    }
    if (this.anyones !== undefined)
      return this.unsaved(
        `it wrote into ${relPosix(this.args.run.workspaceRoot, this.anyones)}, and nothing tells whether a task before it made that file: delete the outputs of both, with any record their tools keep of them, to save`,
      )
    if (this.unsure !== undefined) return this.unsaved(this.foundUnsure(this.unsure))
    const its = new Set([...(mine.ownOutputFiles ?? []), ...(mine.ownWsOutputFiles ?? [])])
    const { beside, later, marked } = this.ofOtherWork
    const old =
      later.find((f) => its.has(f)) ??
      (await olderThanSource(
        this.args,
        [...marked, ...beside].filter((f) => its.has(f)),
      ))
    if (old !== undefined) return this.unsaved(this.madeLaterPerhaps(old))
    // One it made in a run that was not saved, by its note alone: this entry would lack it.
    const lacks = await this.madeUnsaved(mine)
    if (lacks !== undefined) return this.unsaved(this.foundUnsure(lacks))
    // One a step above left alone and is not saved: with this one saved, no entry would hold it.
    const either = [...(inDoubtNow.get(this.args.run) ?? [])].find(
      (f) => !its.has(f) && (this.stampedBefore?.has(f) || this.wsStampedBefore?.has(f)),
    )
    if (either !== undefined) return this.unsaved(this.foundUnsure(either))
    return mine
  }

  /** A page beside those of `mine` that this task made last, a banner's marks aside. */
  private async madeUnsaved(mine: OwnOutputs): Promise<string | undefined> {
    const { run, node } = this.args
    if (sharers(this.args).length === 0 || everBanner(run.workspaceRoot, node)) return undefined
    // With no list of its own files, all that lie there are saved.
    const { ownOutputFiles: files, ownWsOutputFiles: wsFiles } = mine
    if (files === undefined && wsFiles === undefined) return undefined
    const its = new Set([...(files ?? []), ...(wsFiles ?? [])])
    const last = wroteLast(run, node, true)
    const old = [
      ...(files === undefined ? [] : await this.outputsNow()),
      ...(wsFiles === undefined ? [] : await this.wsOutputsNow()),
    ].filter(
      (f) =>
        !its.has(f) && last(f) === true && writtenIn(run, f) === undefined && !this.committed(f),
    )
    if (old.length === 0) return undefined
    const makes = await makesStill(this.args, node)
    const others = sharers(this.args).map((t) => wroteLast(run, t, true))
    return old.find((f) => makes(f) && !others.some((made) => made(f) === true))
  }

  /** The next run of a later step would not write over what a hit of this one lays. */
  private madeLaterPerhaps(page: string): string {
    return `${relPosix(this.args.run.workspaceRoot, page)} was there before this build, and a task after it may make it now: the next build tells`
  }

  private noteFolders(root: string, files: Iterable<string>, empty: Iterable<string>): void {
    const note = (dir: string): void => {
      for (let d = dir; d.length > root.length && !this.foldersBefore.has(d); d = path.dirname(d)) {
        const st = lstatOrAbsent(d)
        if (st?.isDirectory() === true) this.foldersBefore.set(d, st.mode & 0o777)
      }
      this.found.noteWay(dir)
    }
    for (const f of files) note(path.dirname(f))
    for (const d of empty) note(d)
  }

  /**
   * Its entry holds the files it wrote: another task's empty folder it removed,
   * or a folder whose rights it changed (`chmod 700 dist/keys`), came back from
   * a hit as the task before it left it. The rights of a folder an own file
   * lies in are in the entry, and one that held files went with those.
   */
  private folderChanged(mine: OwnOutputs, isOwn: (dir: string) => boolean): string | undefined {
    if (this.foldersBefore.size === 0) return undefined
    const said = (did: string, d: string): string =>
      `it ${did} ${relPosix(this.args.run.workspaceRoot, d)}, a folder it found under its outputs, which no hit puts back`
    const saved = new Set<string>()
    const save = (at: string): void => {
      for (let d = at; !saved.has(d) && d !== path.dirname(d); d = path.dirname(d)) saved.add(d)
    }
    for (const f of [...(mine.ownOutputFiles ?? []), ...(mine.ownWsOutputFiles ?? [])])
      save(path.dirname(f))
    for (const d of [...(mine.ownOutputDirs ?? []), ...(mine.ownWsOutputDirs ?? [])]) save(d)
    for (const [d, mode] of this.foldersBefore) {
      const st = lstatOrAbsent(d)
      if (st === undefined) {
        if ((this.emptyBefore.has(d) || this.wsEmptyBefore.has(d)) && !isOwn(d))
          return said('removed', d)
      } else if (st.isDirectory() && ((st.mode ^ mode) & 0o755) !== 0 && !saved.has(d))
        return said('changed the rights of', d)
    }
    return undefined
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
    if (file === undefined) {
      for (const f of this.over) {
        warnOf(this.args.log)(
          `[vx] ${this.args.node.id}: ${this.wroteInto(f)}, and nothing built on it is saved`,
        )
        return false
      }
      const doubted = this.anyones ?? this.unsure ?? this.stillAnyones()
      if (doubted === undefined) return true
      warnOf(this.args.log)(
        `[vx] ${this.args.node.id}: ` +
          `nothing tells which task made ${relPosix(this.args.run.workspaceRoot, doubted)}` +
          ' — the result stands, but nothing built on it is saved: delete the outputs of both to save',
      )
      return false
    }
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
      [
        ...went,
        // A worker's removals of what it shares with another task: this machine
        // keeps no list of the committed ones for a task that ran elsewhere.
        ...[...(this.stampedBefore?.keys() ?? []), ...(this.wsStampedBefore?.keys() ?? [])].filter(
          (f) => lstatOrAbsent(f) === undefined,
        ),
      ].map((f) => relPosix(workspaceRoot, f)),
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
  private unsaved(why: string): undefined {
    const { all } = this.ofOtherWork
    if (all.length > 0) {
      const doubt = inDoubtNow.get(this.args.run) ?? new Set()
      for (const f of all) doubt.add(f)
      inDoubtNow.set(this.args.run, doubt)
    }
    warnOf(this.args.log)(`[vx] ${this.args.node.id}: ${why} — the result stands, but is not saved`)
    return undefined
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

  /** `madeBy`. One that started clean on a worker made what it brought: what it left here is another's. */
  private madeBy(): ReturnType<typeof madeBy> {
    const whose = madeBy(this.args, () => this.writesAll())
    if (this.policy.keepOutputs || this.args.executor.capabilities?.remote !== true) return whose
    return (abs) => {
      const by = whose(abs)
      return by === 'none' ? 'other' : by
    }
  }

  /** Whether its command wrote again each page its entries name: one it found is none of its own. */
  private writesAll(): boolean {
    if (this.wroteAll !== undefined) return this.wroteAll
    const named = entriesHold(this.args, this.args.node, false)
    const start = new Map([...(this.stampedBefore ?? []), ...(this.wsStampedBefore ?? [])])
    const found = preRunOf(this.args, this.args.node.id) ?? start
    const its = [...found].filter(([f]) => named(f))
    const same = ([f, st]: (typeof its)[number]): boolean => this.look(f)?.size === st.size
    return (this.wroteAll = its.some(same) && !its.some(([f, st]) => liesAs(f, st, this.look)))
  }
  private wroteAll: boolean | undefined

  private foundUnsure(page: string): string {
    return `it found ${relPosix(this.args.run.workspaceRoot, page)} under its outputs and left it alone, and no entry tells whose it is (its own, an upstream's that ran here and left it too, or a dependant's): delete the outputs of these tasks, with any record their tools keep of them, to save`
  }

  /**
   * Whether a file the additive run found and left alone is one a save or
   * restore of this task left there: the proof a hit trusts
   * (`isOutputsCurrent`) against the rows of any of its entries. Read on
   * the first such file only; the upstream's files have no row of this
   * task's and stay the upstream's, and one no entry holds is its own
   * (`upstreamHeld`). `wasLeft` asks the
   * same of a file the run removed, by the stamp it had before the run: a
   * hit takes such a file away too (`ownLeftovers`), so the removal is one
   * an entry reproduces.
   */
  private leftByOwnEntries(
    onceHere: (abs: string) => boolean,
    onceAbove: (abs: string) => boolean,
  ): {
    left: (abs: string) => boolean
    wasLeft: (abs: string, was: OutputStamp) => boolean
  } {
    const { args } = this
    const { node } = args
    let byPath: Map<string, Array<[root: string, row: OutputFileRow]>> | undefined
    let named: ((abs: string) => boolean) | undefined
    const rowsAt = (abs: string): Array<[root: string, row: OutputFileRow]> => {
      // Most asked are pages of the steps above.
      if (byPath === undefined && !(named ??= entriesName(args, node))(abs)) return []
      if (byPath === undefined) {
        byPath = new Map()
        const hashes = taskEntryHashes(args.run.cache, node.id)
        for (const rows of args.run.cache.memo.loadOutputFilesBatch(hashes).values()) {
          for (const row of rows) {
            if (row.ino === undefined) continue
            const ws = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
            const root = ws ? args.run.workspaceRoot : node.projectDir
            const rel = ws ? row.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : row.path
            const at = path.join(root, rel)
            const list = byPath.get(at)
            const entry: [string, OutputFileRow] = [root, { ...row, path: rel }]
            if (list === undefined) byPath.set(at, [entry])
            else list.push(entry)
          }
        }
      }
      return byPath.get(abs) ?? []
    }
    let upstream:
      | {
          has: ((abs: string) => boolean) | undefined
          unsure: ((abs: string) => boolean) | undefined
        }
      | undefined
    // A later step wrote it again, so no stamp vouches: the notes tell who made it, or it is unsure.
    const root = args.run.workspaceRoot
    let mine: ReadonlyMap<string, string> | undefined
    const notedHere = (abs: string): boolean => (mine ??= lastAdded(root, node.id)).has(abs)
    let theirs: ((abs: string) => boolean)[] | undefined
    const madeAbove = (abs: string): boolean =>
      onceAbove(abs) ||
      (theirs ??= (node.addsToOutputsOf ?? []).flatMap((id) => {
        if (args.run.laterWriters?.node(id)?.config.cache !== true) return []
        const added = lastAdded(root, id)
        return [(f: string) => added.has(f)]
      })).some((has) => has(abs))
    let makers: ((abs: string) => boolean)[] | undefined
    const madeLater = (abs: string): boolean =>
      whose(abs) === 'other' &&
      (makers ??= (args.run.overlapping?.get(node.id) ?? []).map((a) => {
        const wrote = wroteLast(args.run, a, true)
        return (f: string) => wrote(f) === true
      })).some((is) => is(abs))
    const noUpstreams = (abs: string): boolean => {
      upstream ??= { has: upstreamHeld(this.args), unsure: upstreamUnsure(this.args) }
      if (upstream.unsure?.(abs) === true) {
        if (madeAbove(abs) && !notedHere(abs) && rowsAt(abs).length === 0) return false
        // One a later step makes since, by its note, is in no doubt.
        if (!onceHere(abs) && !madeLater(abs)) this.unsure ??= abs
      }
      return upstream.has !== undefined && !upstream.has(abs)
    }
    // One a dependant wrote again is still this task's (`own`), and so is one
    // laid back in a folder that was gone, which the command had no need to write.
    // Nor had it where git's version was not laid (`leftAsIs`).
    const asIs = leftAsIs.get(args.run)?.has(node.id) === true
    const added = addedLast(args)
    // By its last note where that run saved nothing: no entry names what it made then.
    let noted: ReadonlySet<string> | undefined
    const own = (abs: string): boolean =>
      this.policy.keepOutputs && (noted ??= lastOwnFiles(args) ?? new Set()).has(abs)
    // A page it wrote into in an earlier run, as that one left it or as a later step wrote it
    // again since: this command had no need to write it, and its entry must hold it.
    let stamps: ReadonlyMap<string, string> | undefined
    const stampedStill = (abs: string): boolean => {
      const was = (stamps ??= lastStamped(args.run.workspaceRoot, node.id)).get(abs)
      if (was === undefined || heldStat(abs) === undefined) return false
      return holdsBytesOf(was, abs) || lateStamp(args, abs, was)
    }
    // Not one a later task made anew since, though an old entry of this one names it.
    let later: ReadonlyMap<string, string>[] | undefined
    const madeBelow = (abs: string): boolean =>
      (later ??= (args.run.overlapping?.get(node.id) ?? []).map((a) =>
        lastAdded(args.run.workspaceRoot, a.id),
      )).some((files) => files.has(abs))
    // Nor one a later task may make now: the save waits till this one writes it again.
    let doubted: ReadonlySet<string> | undefined
    const inDoubt = (abs: string): boolean => {
      if (!(doubted ??= doubtedOwn(args)).has(abs)) return false
      this.unsure ??= abs
      return true
    }
    // Nor one whose making moved to a later step since, by the notes of both: in no doubt either.
    let gave: ((abs: string) => boolean)[] | undefined
    const makesNoMore = (abs: string): boolean =>
      heldStat(abs) !== undefined &&
      (gave ??= (args.run.overlapping?.get(node.id) ?? []).map((a) =>
        gaveAway(args.run, node, a),
      )).some((to) => to(abs))
    const rewritten = (abs: string): boolean =>
      (rowsAt(abs).length > 0 || own(abs)) &&
      !madeBelow(abs) &&
      !makesNoMore(abs) &&
      (this.putBack.has(abs) ||
        (this.policy.keepOutputs && notUpstreams(args, asIs)?.(abs) === true)) &&
      !inDoubt(abs)
    const [whose, given] = [this.madeBy(), this.given()]
    return {
      left: (abs) =>
        (rowsAt(abs).some(([root, row]) => args.run.cache.memo.isOutputsCurrent(root, [row])) ||
          rewritten(abs) ||
          // One a run that saved nothing made, and its tool has no need to write again.
          (this.policy.keepOutputs && added(abs)) ||
          stampedStill(abs) ||
          noUpstreams(abs) ||
          // Left out only where another made it: a tool that finds its page up to date does not tell.
          whose(abs) === 'own' ||
          (whose(abs) === 'none' && ((this.unsure ??= abs), false))) &&
        // One a later step makes since, though an entry of this one names it still. Asked last: the
        // doubts of the others count.
        !(given(abs) && (whose(abs) !== 'none' || ((this.unsure ??= abs), true))),
      wasLeft: (abs, was) =>
        // A hit takes no committed file away, whoever wrote it. Run on another
        // machine, the task has no `starts` to say so.
        (this.removedBefore.has(abs) ||
          !(this.cleanArgs.committed(abs) || this.wsCleanArgs.committed(abs))) &&
        (sweptAway(args, abs) ||
          rewritten(abs) ||
          rowsAt(abs).some(([, row]) => {
            // `isOutputsCurrent`'s proof, on the stamp: a link's row holds no mtime.
            const stamped = (row as OutputFileRow & { stampMtimeMs?: number }).stampMtimeMs
            return (
              row.mode !== LINK_MODE &&
              !row.path.endsWith('/') &&
              was.size === row.size &&
              Math.abs(was.mtimeMs - (stamped ?? row.mtimeMs)) < 1 &&
              was.ino === row.ino &&
              Math.floor(was.ctimeMs) === row.ctimeMs
            )
          })),
    }
  }

  /**
   * Before an additive task's retry: remove what the failed attempt added
   * against the first stamp, as an exclusive task's clean removes it, so
   * the stamp still tells the retry's work from what the task found (each
   * put back by now: `putBackFound`). Returns the removed paths, `root`-relative.
   */
  private async dropFailedAdditions(
    root: string,
    outs: readonly string[],
    before: ReadonlyMap<string, OutputStamp>,
    committed: (abs: string) => boolean,
    changed: string[] | undefined,
    empty: { now: ReadonlySet<string>; before: ReadonlySet<string> },
    walk: () => Promise<string[]>,
  ): Promise<string[]> {
    const added = (changed ?? (await walk())).filter((f) => !before.has(f))
    const rels = added.map((f) => relPosix(root, f))
    // Left there, an empty folder it made had `cp -r a dist/b` land in `dist/b/a`.
    const emptyDirs = [...empty.now]
      .filter((d) => !empty.before.has(d))
      .map((d) => relPosix(root, d))
    if (rels.length + emptyDirs.length > 0)
      await cleanOutputPaths({
        projectDir: root,
        rels,
        outputs: outs,
        committed,
        emptyDirs,
        keep: empty.before,
      })
    // A page git holds that was gone (`rm -rf dist`) and the failed attempt made:
    // left there, a tool's record names pages the clean above took.
    this.checkCommitted(root, rels, committed, before)
    return rels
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

/**
 * Whether a file under `dir` awaits a commit: git neither holds nor ignores it,
 * and holds others in its top folder there (one in no folder awaits it as it
 * is). A file outside `dir` is asked from the workspace root.
 */
function uncommittedPages(run: ExecuteArgs['run']): (dir: string, abs: string) => boolean {
  const git = run.gitFilesCache
  if (git === undefined) return () => false
  const ignored = ignoredBy(run.workspaceRoot, git.listedAtStart?.ignored ?? [])
  const inGit = new Map<string, boolean>()
  return (dir, abs) => {
    if (ignored(abs)) return false
    const root = abs.startsWith(dir + path.sep) ? dir : run.workspaceRoot
    const top = path.join(root, path.relative(root, abs).split(path.sep)[0]!)
    let held = inGit.get(top)
    if (held === undefined) {
      const committed = committedFiles(git, root)
      held =
        top === abs ||
        readdirSync(top, { recursive: true, encoding: 'utf8' }).some((f) =>
          committed(path.join(top, f)),
        )
      inGit.set(top, held)
    }
    return held
  }
}
