// The watch loop: the watchers over the workspace, the judgement of what
// they hear, and the cycles it runs. `vx watch` (watch.ts) starts it after
// the initial run.

import fs from 'node:fs'
import path from 'node:path'
import {
  FILE_HASH_RACY_MS,
  clockOffset,
  fsClockNow,
  racyWindowMs,
  sourceClockDir,
} from '../memo/index.js'
import { filesBehind, linkHops, namedIgnoredReach, repoFacts } from '../cache/index.js'
import {
  type CommandWindows,
  forwardedSignal,
  planCore,
  runCore as runOrchestrator,
  type HeldPersistent,
  type CoreRunOptions,
  otherRunEnds,
} from '../orchestrator/index.js'
import {
  type AffectedChanges,
  LOCKFILE_NAME,
  NO_LOCK,
  type ProjectMeta,
  WORKSPACE_CONFIG_FILENAMES,
} from '../workspace/index.js'
import { resolveSetting } from '../settings.js'
import {
  isProjectConfigFile,
  isWorkspaceConfigFile,
  gitDirty,
  gitFiles,
  gitIgnored,
  indexStamp,
  indexWrittenSince,
  isLink,
  gitIgnoredDirs,
  makeFence,
  makeRootEventFilter,
  makeInputMatcher,
  makeWatchIgnore,
  shapesWatchedSet,
} from './watch-filter.js'
import { firstFrom } from './watch-set.js'
import { CLOSED, LOOK_AGAIN_MS, realDir, type WatchHandle, WatcherPool } from './watch-fs.js'
import { ChangeJudge, savedBesideCached } from './watch-judge.js'
import { deepest, type KeptResults } from './watch-kept.js'
import { type WatchCycle, watchCycle } from './watch-cycle.js'
import {
  asTrees,
  limitSetting,
  lstatOrAbsent,
  maskedLine,
  normalizeGlob,
  ownOutputFile,
  printable,
  relPosix,
  restartTimings,
  untimed,
} from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice } from '../ui/index.js'
import { isCacheHit, outputsOverlap, type TaskNode } from '../graph/index.js'
import { type Logger, resolveOutputView } from '../report/index.js'

/** A failed cycle's first timed retry, and the longest wait between two (`retryLater`). */
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000

/** One line for a watcher or re-read the OS refused; the loop goes on without it. */
function sayCannot(what: string, err: unknown): void {
  sayNotice('warn', 'vx watch', `${what}: ${err instanceof Error ? err.message : String(err)}`)
}

/**
 * One line for an all-hit cycle, where hits print no row and watch prints no
 * footer: it said nothing, and the previous cycle's failure stayed the last
 * outcome on screen.
 */
export function sayAllCached(
  opts: CoreRunOptions,
  outcomes: readonly { status: string; node: Pick<TaskNode, 'config'> }[],
): void {
  // A group or no-op task settles `success` without asking the cache.
  const tasks = outcomes.filter((o) => o.node.config.exec !== undefined)
  if (tasks.length === 0 || !tasks.every((o) => isCacheHit(o.status))) return
  const mode = resolveOutputView(opts).mode
  if (mode !== 'broad' && mode !== 'errors-only' && mode !== 'none') return
  const n = tasks.length
  ui.print('out', ui.line(' ', n === 1 ? '1 task' : `${n} tasks`, ' cached, nothing ran'))
}

function isFile(abs: string): boolean {
  try {
    return fs.statSync(abs).isFile()
  } catch {
    return false
  }
}

function isDirectory(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory()
  } catch {
    return false
  }
}

const isIn = (dir: string, p: string): boolean => p.startsWith(dir + path.sep)

/** What a link points to in the end, or undefined for a dangling one. */
function targetOf(link: string): { real: string; dir: boolean } | undefined {
  try {
    const real = fs.realpathSync(link)
    return { real, dir: fs.statSync(real).isDirectory() }
  } catch {
    return undefined
  }
}

/** Where a dangling link leads. */
function awayTarget(link: string): string | undefined {
  try {
    let at = link
    // To a link that dangles in turn, the path's own or one above it
    // (`node_modules/icons/svg`): the last one names what is missing.
    for (let hops = 0; hops < 40; hops++) {
      let on = at
      while (lstatOrAbsent(on) === undefined && path.dirname(on) !== on) on = path.dirname(on)
      if (!isLink(on)) break
      const to = path.resolve(fs.realpathSync(path.dirname(on)), fs.readlinkSync(on))
      at = realDir(path.join(to, path.relative(on, at))) ?? at
    }
    return at
  } catch {
    return undefined
  }
}

/** A plan asked only for its keys asks no store. */
const KEYS_ONLY = { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false }

/** A plan asked only for its keys says nothing. */
const SILENT: Logger = {
  status() {},
  warn() {},
  taskStdout() {},
  taskStderr() {},
  taskComplete() {},
}

/** Wait this long after the last filesystem event before re-running. */
const DEBOUNCE_MS = 150
/**
 * ...but no longer than this after the first: a writer that never pauses (a dev
 * server logging every 50 ms) reset the timer forever.
 */
const DEBOUNCE_MAX_MS = 1_000
/** `watch.debounce`, as set. */
const debounceMs = (): number => limitSetting('VX_WATCH_DEBOUNCE', DEBOUNCE_MS)

/** What the initial run's own writes are told from an edit by: no watcher was armed. */
export interface InitialRun {
  /** Its start, on the mtime clock (`fsClockNow`). */
  readonly from: number
  /** The clock's offset then (`onClockNow`). */
  readonly offset: number
  /** Its commands' windows: a write inside one may be the run's own. */
  readonly windows: CommandWindows
  /** The lock as it read it (`lockStamp`). */
  readonly lock: string
  /** Git's index as it started (`indexStamp`): a commit, checkout or stash rewrites it. */
  readonly index: string
  /** The files git found untracked or modified as it started. */
  readonly dirty: Promise<ReadonlySet<string> | undefined>
  /**
   * The files git ignored as it started, outside the folders it ignores whole
   * (`.env.local`). Listed at the arm, a log the run itself made was among them.
   */
  readonly ignored: Promise<ReadonlySet<string>>
}

/** The initial run, when the loop arms while it is still in flight. */
export interface InitialCycle {
  readonly cycle: WatchCycle
  /** What the run leaves running once it returns. */
  held: Promise<HeldPersistent | undefined>
  /** The loop's readiness hook, once the loop has armed. */
  onWaiting?: () => void
  /** Set once the run returns, for a loop that armed while it ran: `WatchLoopArgs.drifted` and `.keys`. */
  drifted?: string
  keys?: ReadonlyMap<string, string>
  keptDirs?: ReadonlySet<string>
  /** The run's failure, when it threw: `WatchLoopArgs.failed`. */
  failed?: string
}

/** `vx watch --affected`: what the branch and the edits so far reach. */
export interface AffectedScope {
  /** The requested tasks the runs so far kept. */
  readonly ran: Set<string>
  /** `--affected`'s diff of the tree as it is now. */
  readonly now: () => Promise<Pick<CoreRunOptions, 'affected' | 'handoff'>>
}

/** Note the requested tasks a run kept, for the cycles after it. */
export function noteAffected(
  scope: AffectedScope | undefined,
  outcomes: readonly { node: { id: string; requested?: boolean } }[],
): void {
  if (scope === undefined) return
  for (const o of outcomes) if (o.node.requested === true) scope.ran.add(o.node.id)
}

interface WatchLoopArgs {
  opts: CoreRunOptions
  affected?: AffectedScope | undefined
  /** The persistent tasks the initial run left running; the next cycle stops them before it starts. */
  holds: { now: HeldPersistent | undefined }
  /** The initial run, still in flight: the loop's first cycle. */
  initial: InitialCycle | undefined
  initialRun: InitialRun
  /** The initial run's task count, once it has started. */
  tasks: () => number | undefined
  /** A task the initial run left unsaved because its inputs moved under it (`TaskOutcome.cache.unkeyed`). */
  drifted: string | undefined
  /** Each task's key as the initial run took it; none when the loop armed while it ran. */
  keys: ReadonlyMap<string, string> | undefined
  /** The projects of the initial run's failures the loop may keep: nothing checked what they read (`keepsOutcome`). */
  keptDirs: ReadonlySet<string> | undefined
  /** The initial run's failure, when it threw: a later event retries it (`ChangeJudge.failed`). */
  failed?: string
  /** The ends of runs whose uploads outlived them (`watchCycle`). */
  landing: Set<Promise<void>>
  /** Aborted by the SIGINT/SIGTERM handlers `watchCmd` installed; the loop drains its cycle and resolves. */
  stop: AbortSignal
  workspaceRoot: string
  projects: readonly ProjectMeta[]
  workspaceWide: boolean
  /** Every project's directory, in scope or not — under the root watcher an edit there is an edit. */
  projectDirs: readonly string[]
  /** Every declared `inputs.workspaceFiles` glob, root-relative. */
  workspaceInputs: readonly string[]
  /** Absolute, already-resolved — the loop must never re-derive it. */
  cacheDir: string
  /** Declared output globs per directory they are relative to (project dir, or the root for `workspaceFiles`). */
  outputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
  /** Declared input globs per directory: never ignored as another task's output. */
  inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
  /** Dirs a task may read any file in (`ConfigSweep.uncached`): a git-ignored path there is still an edit. */
  uncached: ReadonlySet<string>
  /** Paths a task's inputs name outright: a git-ignored one there is still an edit. */
  namedIgnored: readonly string[]
  /** Files the configs import: an edit to one outside the watched projects is a cycle that re-reads them. */
  configImports: readonly string[]
  /** Files the workspace config imports: loaded once per process, so an edit is named, not run. */
  workspaceConfigImports: readonly string[]
  /**
   * Root files plugins claim (`VxPlugin.fingerprint`): a lockfile, or a file
   * their stages read. The workspace config loads once per process, so the set
   * is fixed.
   */
  claimedRootFiles: ReadonlySet<string>
  /** The files a claimed file's recorded digests read besides it (`lockedExtras`), absolute. */
  extraFiles: ReadonlySet<string>
  /** Every project, in scope or not: a project's key leaves out what lies in one nested under it. */
  fenceDirs: readonly string[]
  /** The watched set again, after a cycle that followed an event which can change it. */
  rediscover: () => Promise<Rediscovered>
  /** `watch.poll`: poll from the start instead of the OS watcher. */
  poll: boolean
  /** Each uncached pass and failure so far, which a cycle the change does not reach keeps. */
  kept: KeptResults
}

export const fenceDirs = (all: readonly ProjectMeta[]): string[] => all.map((p) => p.dir)

/** The input globs that name a `node_modules` segment, per directory: what the tree watcher enters. */
const modulesNamed = (inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>): string =>
  JSON.stringify(
    [...inputs].map(([dir, tasks]) => [
      dir,
      tasks.flat().filter((g) => g.split('/').includes('node_modules')),
    ]),
  )

interface Rediscovered {
  projects: readonly ProjectMeta[]
  cacheDir: string
  claimedRootFiles: ReadonlySet<string>
  extraFiles: ReadonlySet<string>
  workspaceWide: boolean
  workspaceInputs: readonly string[]
  outputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
  inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
  uncached: ReadonlySet<string>
  namedIgnored: readonly string[]
  configImports: readonly string[]
  workspaceConfigImports: readonly string[]
  fenceDirs: readonly string[]
}

export async function runWatchLoop(args: WatchLoopArgs): Promise<void> {
  return new WatchLoop(args).run()
}

/** One project the one stream hands events to, by its real directory. */
interface Streamed {
  proj: ProjectMeta
  real: string
}

/** Whether `abs`, gone now, was already gone at `t`: no folder left above it has changed since. */
function goneBefore(abs: string, t: number): boolean {
  let dir = path.dirname(abs)
  let st = lstatOrAbsent(dir)
  while (st === undefined && path.dirname(dir) !== dir) {
    dir = path.dirname(dir)
    st = lstatOrAbsent(dir)
  }
  return st !== undefined && st.ctimeMs < t
}

/** The loop's state between events, and the steps that arm, judge and run. */
class WatchLoop {
  private readonly opts: CoreRunOptions
  private readonly stop: AbortSignal
  private readonly workspaceRoot: string
  // The watched set as of the last cycle: `rearm` replaces these after an
  // event that can change it, and every filter below reads the current one.
  private cacheDir: string
  /** Where the watch reads the sources' clock (`sourceClockDir`). */
  private readonly clockIn: string
  private workspaceWide: boolean
  private projectDirs: readonly string[]
  private workspaceInputs: readonly string[]
  private outputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
  private inputs: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
  private uncached: ReadonlySet<string>
  private namedIgnored: readonly string[]
  private claimedRootFiles: ReadonlySet<string>
  private extraFiles: ReadonlySet<string>
  /** Where a recorded folder reached through a link lies (`armAncestors`), under the root. */
  private extraTargets: readonly string[] = []
  private configImportFiles: readonly string[]
  private wsConfigImportFiles: readonly string[]
  // A dev server stays up while the loop idles and across cycles; a cycle that
  // must restart it stops it before its graph, so the new one never meets the
  // old one's port.
  private get held(): HeldPersistent | undefined {
    return this.args.holds.now
  }
  private set held(now: HeldPersistent | undefined) {
    this.args.holds.now = now
  }
  /** The watched projects: `rearm` replaces them. */
  private watched: readonly ProjectMeta[]

  // Never two runs in flight. Events landing meanwhile wait in
  // `changes.pending`, judged on settled bytes one debounce window after it
  // ends.
  private running: boolean
  /** The cycle in flight, so the stop path can wait for its teardown before resolving. */
  private inFlight: Promise<void> = Promise.resolve()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  /** The one wait for another vx's run (`othersDone`). */
  private waitingForOthers: Promise<void> | undefined
  /** The last failed cycle's message (`ChangeJudge.failed`). */
  private lastFailure: string | undefined
  /** The failed cycle's next timed retry (`retryLater`), and the wait before the one after. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryDelay = RETRY_FIRST_MS
  /** Files whose change waits before it starts a cycle (`JudgeContext.resumeIn`). */
  private readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** The run in flight, while one is. */
  private current: WatchCycle | undefined
  /** Where the servers of the cycle that ended are, until the next one (`JudgeContext.cycleServerDirs`). */
  private cycleServers: readonly string[] = []
  /** What stopped a cycle that waited on a server's readiness; the loop runs it next. */
  private interruptedBy: string | undefined
  private interruptTimer: ReturnType<typeof setTimeout> | null = null
  /** The server's own writes among the paths that stopped the cycles in a row that waited on readiness. */
  private stoppedLast = new Set<string>()
  /**
   * Writes taken for the server's own, in files git does not ignore: a
   * person's new file, saved twice, looks the same.
   */
  private dropped: { label: string; paths: string[] } | undefined
  /** This cycle runs for `dropped` alone: what it drops in turn starts none. */
  private forDropped = false
  /** Files `heardSinceRun` found inside a command's window, at an arm the initial run was still behind. */
  private inWindowAtArm: string[] = []
  /** Git's index moved between the initial run's start and the arm. */
  private gitMovedAtArm = false
  private windowOpened = 0
  /** The lock as the last cycle found it: a config edit with no re-lock since changes no command. */
  private lockSeen: string

  // Drop events for paths that do not matter: a `node_modules` write under a
  // project fired on every save of `bun install`, and vx's own cache writes
  // would loop.
  /** The folders git ignores whole, and those of them no arm entered (`gitSkips`). */
  private ignoredDirs: Set<string>
  private readonly skippedDirs = new Set<string>()
  /** `InitialRun.ignored`, once read. */
  private ignoredFiles: ReadonlySet<string> = new Set()
  /** The folders links a key reads lead to. */
  private linkedDirs: readonly string[] = []
  /** What existed and was tracked at the arm, so a file born and gone since is no deletion and a tracked one is the user's edit (watch-judge.ts). */
  private readonly atArm: ReturnType<typeof gitFiles>
  private isIgnoredPath: ReturnType<typeof makeWatchIgnore>
  /** A declared output, tracked or not: the cycle notice's advice turns on it. */
  private isOutputPath: ReturnType<typeof makeWatchIgnore>
  private isInputPath: (abs: string) => boolean
  /** The file vx's own output is redirected to (`ownOutputFile`). */
  private readonly isOwnOutput = ownOutputFile()
  private fenced: ReturnType<typeof makeFence>
  /** Every project's directory, in scope or not (`WatchLoopArgs.fenceDirs`). */
  private allDirs: readonly string[]
  private readonly kept: KeptResults
  private matters: ReturnType<typeof makeRootEventFilter>
  /** Since the last cycle, a member came or went, or a file that shapes the watched set changed (`shapesWatchedSet`). */
  private reread = false
  private readonly pool: WatcherPool
  // Only entries a key reads ignored files under: a dev server's ignored
  // `src/dev.log` started ~3 cycles a second. Reckoned per sweep.
  private reachOf: readonly string[] | undefined
  private reach: readonly string[] = []
  /** Which settled paths are changes (watch-judge.ts); `pending` holds what fired since. */
  private readonly changes: ChangeJudge
  /** Per-project arms by directory, so `rearm` can add and drop them. */
  private readonly perProject = new Map<string, WatchHandle>()
  // Each FSEvents stream goes live slower than the last: per project, 751 of
  // 3,000 missed their 2 s proof on macOS CI and fell back to polling (a full
  // core at idle); one root stream went live in 8 ms. Polling keeps per-project
  // walks.
  private readonly oneStream: boolean
  private readonly treeArms: boolean
  /** The projects the one stream hands events to, by their real directory. */
  private streamed: Streamed[] = []
  private readonly realRoot: string
  // An OS watch holds the directory's inode, not its path: one removed and
  // recreated keeps reporting for the deleted one. Each arm notes its
  // directory, and a re-arm replaces any whose path now names another.
  private readonly armedAs = new Map<string, string>()
  /** The ancestor and import directories the one stream serves (`inStream`). */
  private streamedAncestors = new Set<string>()
  private streamedImports = new Set<string>()
  /** The projects the workspace-wide arm names an event by. */
  private wide: readonly ProjectMeta[] = []
  /** The root arm: recursive when workspace-wide or the one stream, else the root's own files only. */
  private rootArm: WatchHandle = CLOSED
  private dotVxArm: WatchHandle = CLOSED
  /** The `.vx` folder `dotVxArm` holds, by inode (`dotVxReplaced`). */
  private dotVxInode: string | undefined
  private readonly importArms = new Map<string, WatchHandle>()
  private importNames = new Map<string, Set<string>>()
  private readonly staleNamed = new Map<string, number>()
  private readonly linkArms = new Map<
    string,
    { link: string; label: string; target: string; held: string; handle: WatchHandle }
  >()
  /** Per folder above a linked one: each child that leads there, as it was, and the links that need it. */
  private aboveLinks: ReadonlyMap<
    string,
    ReadonlyMap<string, { id: string; links: ReadonlyMap<string, string> }>
  > = new Map()
  private readonly aboveLinkArms = new Map<string, WatchHandle>()
  private links: Set<string>
  /** The links the last `armLinks` read; undefined before the first. */
  private knownLinks: ReadonlySet<string> | undefined
  /** Under `--affected`, every path a judgement found changed (`withEdits`). */
  private readonly edits = new Set<string>()
  private readonly extraArms = new Map<string, { at: string; handle: WatchHandle }>()
  /** Recorded files and folders the one stream hears (`oneStream`): no arm opened or closed for them. */
  private streamedExtras = new Map<string, boolean>()
  private readonly excludeFile: string | undefined
  // Said once, at the first arm: a re-arm repeated it between task rows.
  // `debug.watch` reports each arm on stderr.
  private lastTasks: number | undefined
  private readonly debugArms: boolean
  // A project directory (or one a config imports from) removed and recreated is
  // no event to its own watch, which holds the deleted directory, nor to the
  // root arm: silence until a restart. So each is watched from its nearest
  // existing directory for the next name down, and every directory above it to
  // the root too: on macOS FSEvents reports nothing for a watched directory's
  // children when the directory goes with them.
  private readonly ancestorArms = new Map<string, WatchHandle>()
  private ancestorNames = new Map<string, Set<string>>()
  /** Each project directory below the root as these arms first saw it (`inodeOf`). */
  private heldDirs = new Map<string, string>()

  constructor(private readonly args: WatchLoopArgs) {
    this.kept = args.kept
    this.opts = args.opts
    this.stop = args.stop
    const workspaceRoot = args.workspaceRoot
    this.workspaceRoot = workspaceRoot
    this.cacheDir = args.cacheDir
    this.clockIn = sourceClockDir(args.cacheDir, args.workspaceRoot)
    this.workspaceWide = args.workspaceWide
    this.projectDirs = args.projectDirs
    this.workspaceInputs = args.workspaceInputs
    this.outputs = args.outputs
    this.inputs = args.inputs
    this.uncached = args.uncached
    this.namedIgnored = args.namedIgnored
    this.claimedRootFiles = args.claimedRootFiles
    this.extraFiles = args.extraFiles
    this.configImportFiles = args.configImports
    this.wsConfigImportFiles = args.workspaceConfigImports
    this.watched = args.projects
    this.running = args.initial !== undefined
    this.lockSeen = args.initialRun.lock

    this.atArm = gitFiles(workspaceRoot, true)
    this.isIgnoredPath = makeWatchIgnore(
      this.cacheDir,
      this.outputs,
      this.inputs,
      this.atArm?.tracked,
    )
    this.isOutputPath = makeWatchIgnore(this.cacheDir, this.outputs)
    this.isInputPath = makeInputMatcher(this.inputs)
    this.fenced = makeFence(args.fenceDirs)
    this.allDirs = args.fenceDirs
    this.matters = makeRootEventFilter(
      workspaceRoot,
      this.projectDirs,
      this.workspaceInputs,
      this.claimedRootFiles,
      this.fenced,
    )
    // The poller skips what the event filter drops: the fixed segments and this
    // run's output containers. Read through `isIgnoredPath`, since `rearm`
    // replaces the filter.
    const armsEachDir = process.platform !== 'darwin' || args.poll
    this.ignoredDirs = armsEachDir ? gitIgnoredDirs(workspaceRoot, this.atArm?.repos) : new Set()
    this.pool = new WatcherPool(
      (dir, rel) => this.isIgnoredPath(dir, rel, true),
      args.poll,
      (dir, rel) => this.gitSkips(path.join(dir, rel)),
    )
    /** The instant the watchers go live, on the mtime clock (see `fsClockNow`): a path last modified before it is the initial run's, not an edit. */
    const armedAt = fsClockNow(this.clockIn)
    this.changes = new ChangeJudge({
      workspaceRoot,
      armedAt,
      clock: () => fsClockNow(this.clockIn),
      // A server this cycle started is the cycle's too: after a cycle whose
      // server was stopped mid-boot, the next one's boot writes had no server
      // to own them, each started a cycle, and the server restarted forever.
      held: () => this.held !== undefined || (this.current?.startedServerDirs().length ?? 0) > 0,
      serverDirs: () => this.serverDirs(),
      cycleServerDirs: () => this.cycleServers,
      uncached: () => this.uncached,
      namedIgnored: () => {
        const reach = this.namedReach()
        // A recorded extra is keyed though git ignores it: the copy an
        // install makes in `node_modules` (`yarn install` after a `file:`
        // edit) re-keys its readers, and dropped as ignored it built nothing.
        return this.extraFiles.size === 0
          ? reach
          : [...reach, ...this.extraFiles, ...this.extraTargets]
      },
      extras: () => (this.extraFiles.size === 0 ? [] : [...this.extraFiles, ...this.extraTargets]),
      fenced: (ownDir, abs) => this.fenced(ownDir, abs),
      ignoredAtStart: () => this.ignoredFiles,
      awaited: (abs) => this.ancestorNames.get(path.dirname(abs))?.has(path.basename(abs)) === true,
      resumeIn: (abs, label, ms) => this.resumeIn(abs, label, ms),
      ...(this.atArm !== undefined
        ? { existedAtArm: this.atArm.listed, trackedAtArm: this.atArm.tracked }
        : {}),

      rereadPending: () => this.reread,
      declaredOutput: (abs) => this.isDeclaredOutput(abs),
      input: (abs) => this.isInputPath(abs),
    })
    if (args.failed !== undefined) this.failedCycle(args.failed, args.initialRun.from)
    this.oneStream = process.platform === 'darwin' && !args.poll
    this.treeArms = process.platform === 'linux' && !args.poll
    this.realRoot = ((): string => {
      try {
        return fs.realpathSync(workspaceRoot)
      } catch {
        return path.resolve(workspaceRoot)
      }
    })()
    this.links = this.atArm?.links ?? new Set<string>()
    /**
     * `info/exclude` ignores as a `.gitignore` does, and keys are
     * gitignore-aware, so its edit is a cycle; the filter drops everything else
     * under `.git/`. Armed once, from the run's memoised git dir.
     */
    const commonDir = repoFacts(workspaceRoot)?.commonDir
    this.excludeFile =
      commonDir === undefined
        ? undefined
        : path.resolve(workspaceRoot, commonDir, 'info', 'exclude')
    this.debugArms = resolveSetting('debug.watch', undefined).value === true
  }

  async run(): Promise<void> {
    const args = this.args
    const projects = args.projects
    this.armMode(projects)
    this.armAncestors()
    this.armImports()
    this.armLinks()
    this.armExtras()
    this.armExclude()

    // The run's own writes never kick the loop: the ignore closes over the
    // resolved cache dir and the declared outputs.

    // "watching" is a promise that an edit from now on is seen; every
    // watcher has proved (or been given 2 s to prove) delivery first.
    await this.pool.proved()
    // An edit committed during the run is no longer dirty, and a checkout or
    // a stash leaves clean files the run never read: git names none of them,
    // so the keys judge whenever its index moved. Read before "watching": a
    // commit made on that line read as one made during the run, and a
    // committed output (an input once tracked) re-ran the task.
    const repos = this.atArm?.repos ?? []
    const gitMoved =
      indexStamp(this.workspaceRoot) !== args.initialRun.index ||
      repos.some((repo) => indexWrittenSince(repo, args.initialRun.from))
    if (args.initial !== undefined) {
      this.current = args.initial.cycle
      args.initial.onWaiting = this.interruptIfWaiting
      this.inFlight = this.runCycle(undefined, args.initial)
      this.interruptIfWaiting()
    }

    this.lastTasks = args.tasks()
    this.sayWatching(projects.length)
    this.sayArmed(projects.length)
    // An edit made during the initial run predates the arm, so no event finds
    // it, and watch idled over stale output. One to a task the run was running
    // its re-check found; any other is heard here.
    this.ignoredFiles = await args.initialRun.ignored
    const { heard: written, inWindow } = this.heardSinceRun(await args.initialRun.dirty)
    // Git names no file it committed or checked out meanwhile, and no key does
    // for a task with no inputs: their times say it.
    const unnamed = new Set([...(args.keptDirs ?? []), ...(gitMoved ? this.uncached : [])])
    const heard = this.hearPutBack(unnamed, await args.initialRun.dirty) || written
    // Armed while the run waits on a server: its keys come when it returns.
    if (args.initial !== undefined) {
      if (!heard) {
        this.inWindowAtArm = inWindow
        this.gitMovedAtArm = gitMoved
      }
    } else if (args.drifted !== undefined && !heard) void this.cycle(driftLabel(args.drifted))
    // Heard, the cycle keys every task itself.
    else if (
      !heard &&
      (inWindow.length > 0 || gitMoved) &&
      args.keys !== undefined &&
      !this.running
    ) {
      this.running = true
      this.inFlight = this.hearIfKeysMoved(inWindow, args.keys, gitMoved)
    }

    return await new Promise<void>((resolve) => {
      const cleanup = async (): Promise<void> => {
        this.pool.closeAll()
        if (this.debounceTimer) clearTimeout(this.debounceTimer)
        if (this.interruptTimer) clearTimeout(this.interruptTimer)
        if (this.retryTimer) clearTimeout(this.retryTimer)
        for (const timer of this.resumeTimers.values()) clearTimeout(timer)
        // The aborted cycle is tearing its children down; resolve only once
        // it has returned, so the process never exits over a live child.
        await this.inFlight
        await this.held?.stop(forwardedSignal(this.stop.reason))
        await Promise.all(this.args.landing)
        resolve()
      }
      if (this.stop.aborted) {
        void cleanup()
        return
      }
      this.stop.addEventListener('abort', () => void cleanup(), { once: true })
    })
  }

  // Judged on settled state one window later, as an idle edit is, and only
  // if the cycle still waits on readiness alone by then.
  private readonly interruptIfWaiting = (): void => {
    const changes = this.changes
    if (changes.pending.size === 0 || this.current?.waitsOnReadiness() !== true) return
    if (this.interruptTimer) clearTimeout(this.interruptTimer)
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null
      const c = this.current
      if (c === undefined || c.interrupted || !c.waitsOnReadiness() || this.stop.aborted) return
      const label = changes.judge()
      if (label === undefined) return
      // What a server writes in its project as it boots (a timestamped bundle,
      // a pid) is an edit: it stopped the cycle and the loop restarted the
      // server forever. A path that stopped the last such cycle, untracked
      // and in a waiting server's project, is the server's own write; not one
      // a task's inputs name: a new source file saved twice while the server
      // booted was dropped, and the build stayed on the first save. Any
      // server running, not only the ones still booting: a server already up
      // in one project wrote as another still booted, and stopped that boot
      // every cycle.
      const dirs = this.serverDirs()
      const own = changes.changed.filter(
        (p) =>
          dirs.some((d) => p.startsWith(d + path.sep)) &&
          !changes.tracked(p) &&
          !this.isInputPath(p),
      )
      const again =
        own.length === changes.changed.length && own.every((p) => this.stoppedLast.has(p))
      // Every path that stopped one of these cycles in a row, not the last
      // one's alone: two servers booting one after the other, each writing
      // a file of its own with new bytes, stopped each boot by the other's
      // write, and restarted forever.
      for (const p of own) this.stoppedLast.add(p)
      if (again) {
        const ignored = gitIgnored(this.workspaceRoot, own)
        const paths = own.filter((p) => !ignored.has(p))
        if (paths.length > 0)
          this.dropped = { label, paths: [...(this.dropped?.paths ?? []), ...paths] }
        return
      }
      this.interruptedBy = label
      // A server still starting goes on when the edit cannot reach it: the
      // next cycle builds the rest and waits on it. A slow one never came up
      // while its developer kept saving elsewhere.
      c.interrupt(!this.reachesWaiting(c, changes.changed))
    }, debounceMs())
  }

  /** Whether an edit is in a project a server still starting is built from, or in none. */
  private reachesWaiting(c: WatchCycle, changed: readonly string[]): boolean {
    const names = c.waitingProjects()
    const byName = new Map(this.watched.map((p) => [p.name, p]))
    for (const n of names) for (const d of byName.get(n)?.deps ?? []) names.add(d)
    const byDir = new Map(this.watched.map((p) => [p.dir, p.name]))
    const dirs = new Set(byDir.keys())
    return changed.some((f) => {
      const dir = deepest(f, dirs, this.workspaceRoot)
      return dir === undefined || names.has(byDir.get(dir)!)
    })
  }

  /** The project directories of the servers the last cycle left running and of those the cycle under way started. */
  private serverDirs(): string[] {
    const names = new Set(this.held?.ids.map((id) => id.slice(0, id.lastIndexOf('#'))))
    return [
      ...this.watched.filter((p) => names.has(p.name)).map((p) => p.dir),
      ...(this.current?.startedServerDirs() ?? []),
    ]
  }

  private hasWorkspaceFile(): boolean {
    return WORKSPACE_CONFIG_FILENAMES.some((n) => fs.existsSync(path.join(this.workspaceRoot, n)))
  }

  // Every cycle's configs are the lock's, so a config edit alone ran a cycle
  // that printed `changed` and nothing else. A config gone is the run's own
  // refusal.
  private sayUnlocked(paths: readonly string[]): void {
    for (const abs of paths)
      if ((isProjectConfigFile(abs) || this.configImportFiles.includes(abs)) && fs.existsSync(abs))
        sayNotice(
          'warn',
          'vx watch',
          `${printable(path.relative(this.workspaceRoot, abs))} changed; runs read the lock: if its tasks changed, run \`vx lock\` to apply it`,
        )
  }

  private trigger(label: string, abs: string): void {
    if (this.isOwnOutput(abs)) return
    const changes = this.changes
    if (!changes.pending.has(abs)) changes.pending.set(abs, label)
    changes.sawEvent(abs)
    if (this.running) {
      this.current?.edited()
      return this.interruptIfWaiting()
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    } else this.windowOpened = performance.now()
    const wait = debounceMs()
    const left = this.windowOpened + Math.max(DEBOUNCE_MAX_MS, wait) - performance.now()
    this.debounceTimer = setTimeout(
      () => {
        this.debounceTimer = null
        void this.othersDone().then(() => {
          // An edit heard while waiting has a timer of its own.
          if (this.running || this.stop.aborted || this.debounceTimer !== null) return
          const first = changes.judge()
          if (first !== undefined) void this.cycle(first)
        })
      },
      Math.min(wait, left),
    )
  }

  /** Judges `abs` again after `ms`, unless a cycle has built it since (`ChangeJudge.resume`). */
  private resumeIn(abs: string, label: string, ms: number): void {
    clearTimeout(this.resumeTimers.get(abs))
    const fire = (): void => {
      if (this.stop.aborted) return
      // Heard under a cycle, it would stop one that waits on a server.
      if (this.running) return this.resumeIn(abs, label, ms)
      this.resumeTimers.delete(abs)
      if (this.changes.resume(abs)) this.trigger(label, abs)
    }
    this.resumeTimers.set(abs, setTimeout(fire, ms))
  }

  /**
   * A committed output is judged by its bytes, so only once no other vx
   * writes it; a cycle would wait for that run anyway. Read while a second
   * watch built it, its half-way state was an edit here, and this one's
   * there: the two built in turn for ever.
   */
  private async othersDone(): Promise<void> {
    if (!this.changes.committedOutputWaits()) return
    this.waitingForOthers ??= otherRunEnds(this.workspaceRoot, {
      signal: this.stop,
      wait: (line) => ui.say('info', line, 'out'),
    }).finally(() => (this.waitingForOthers = undefined))
    await this.waitingForOthers
  }

  /** A cycle failed: `start` on the mtime clock, its end now. */
  private failedCycle(message: string, start: number): void {
    // A new cause, or one an edit met, starts the waits over.
    if (!this.changes.retry || message !== this.lastFailure) this.retryDelay = RETRY_FIRST_MS
    this.changes.failed = { start, end: fsClockNow(this.clockIn) }
    this.lastFailure = message
    this.retryLater()
  }

  /**
   * Retry a failed cycle on a timer, each wait twice the last up to
   * `RETRY_MAX_MS`: an install can write only where the watch hears nothing
   * (pnpm links a workspace package into an ignored `node_modules`), and
   * the loop stayed idle on the old build until the next save.
   */
  private retryLater(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.stop.aborted) return
    const delay = this.retryDelay
    this.retryDelay = Math.min(delay * 2, RETRY_MAX_MS)
    const fire = (): void => {
      this.retryTimer = null
      if (this.stop.aborted || this.changes.failed === undefined) return
      // Held by the initial run or a keys check, which reschedule nothing
      // when they end: asked again after the same wait.
      if (this.running) {
        this.retryTimer = setTimeout(fire, delay)
        return
      }
      this.changes.begin()
      // The last judgement's paths are not this cycle's: kept, each retry
      // said "changed; run `vx lock`" again.
      this.changes.changed = []
      this.changes.retry = true
      void this.cycle('retry')
    }
    this.retryTimer = setTimeout(fire, delay)
  }

  private succeeded(): void {
    this.changes.failed = undefined
    this.retryDelay = RETRY_FIRST_MS
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private async cycle(label: string): Promise<void> {
    if (this.stop.aborted || this.running) return
    this.running = true
    const done = (this.inFlight = this.runCycle(label))
    await done
  }

  private async runCycle(first: string | undefined, initial?: InitialCycle): Promise<void> {
    const changes = this.changes
    try {
      let label: string | undefined = first
      /** The lock this cycle's run read; none for the initial run. */
      let lockAtRun: string | undefined
      // The initial run is collected even after a stop: its server is the
      // loop's to stop.
      while (initial !== undefined || (label !== undefined && !this.stop.aborted)) {
        /** This cycle's failure, as said: a re-read failing on the same cause says nothing more. */
        let failed: string | undefined
        /** The judged cycle this run is (`ChangeJudge.cycle`): its window closes when the run ends. */
        const judged = changes.cycle
        /** What the initial run built from bytes since moved: its cycle's label, when no edit starts one. */
        let drifted: string | undefined
        if (initial !== undefined) {
          this.held = await initial.held
          // The run the loop armed behind is its first cycle: what it wrote
          // after the arm is its own, as a later cycle's is. Unset, a server
          // booting behind the arm that wrote a git-ignored file beside a task
          // with no inputs ran one more cycle, which restarted the server.
          const { from, offset } = this.args.initialRun
          changes.lastCycle = { start: from, end: Date.now(), offset }
          if (initial.failed !== undefined)
            this.failedCycle(initial.failed, this.args.initialRun.from)
          const { keys } = initial
          this.hearPutBack(initial.keptDirs, await this.args.initialRun.dirty)
          if (initial.drifted !== undefined) drifted = driftLabel(initial.drifted)
          initial = undefined
          const inWindow = this.inWindowAtArm
          const gitMoved = this.gitMovedAtArm
          this.inWindowAtArm = []
          this.gitMovedAtArm = false
          if ((inWindow.length > 0 || gitMoved) && keys !== undefined && !this.stop.aborted)
            if ((await this.hearMoved(inWindow, keys)) && gitMoved) drifted ??= GIT_MOVED
        } else
          try {
            // A member came or went: armed before the run keys it, so an edit
            // in a new package during its first cycle queues; armed after, it
            // fell in the gap. The re-read after the run stays.
            lockAtRun = lockStamp(this.workspaceRoot)
            const relocked = lockAtRun !== this.lockSeen
            this.lockSeen = lockAtRun
            if ((await this.runOnce(label!, relocked, judged)) === 'stopped') break
            this.succeeded()
          } catch (err) {
            // A re-run can fail when the workspace moved out from under us (the
            // dir deleted, the repo gone). Show the message but keep the loop:
            // the next event retries, and dispose() on SIGINT is the exit. A
            // config's throw may quote a secret.
            failed = err instanceof Error ? err.message : String(err)
            this.kept.clear()
            // A retry no edit asked for says only a new cause: an install
            // writing for seconds retried each window, the same line each time.
            if (!(changes.retry && changes.failed !== undefined && failed === this.lastFailure))
              sayNotice('error', 'vx watch', `cycle failed: ${maskedLine(failed)}`)
            this.failedCycle(failed, judged?.from ?? this.changes.lastCycle?.end ?? 0)
          }
        if (judged !== undefined) judged.to = Math.min(judged.to, Date.now())
        await this.afterCycle(failed, lockAtRun)
        // What landed mid-run is judged on settled state, one window
        // after the run, under the label of what actually arrived.
        this.current = undefined
        if (this.stop.aborted) break
        // The next cycle builds them too, one more where no edit starts one.
        const dropped = this.forDropped ? undefined : this.dropped
        this.dropped = undefined
        this.forDropped = false
        const nextLabel = (edit: string | undefined): string | undefined => {
          if (dropped === undefined) return edit
          // Nothing named stands for everything (`KeptResults.forCycle`).
          if (edit === undefined || changes.changed.length > 0)
            changes.changed = [...changes.changed, ...dropped.paths]
          this.forDropped = edit === undefined
          return edit ?? dropped.label
        }
        if (this.interruptedBy === undefined && dropped === undefined) this.stoppedLast = new Set()
        // Only a judgement makes a retry.
        changes.retry = false
        if (this.interruptedBy !== undefined) {
          label = nextLabel(this.interruptedBy)
          this.interruptedBy = undefined
          continue
        }
        if (changes.pending.size === 0) {
          label = nextLabel(drifted)
          if (label === undefined) break
          continue
        }
        await Bun.sleep(debounceMs())
        await this.othersDone()
        if (this.stop.aborted) break
        label = nextLabel(changes.judge())
      }
    } finally {
      this.running = false
      // Anything that landed after the last judgement waits for a timer
      // like any other event.
      const next = pendingAfterCycle(changes.pending, this.stop.aborted)
      if (next !== undefined) this.trigger(next[1], next[0])
    }
  }

  /** One judged cycle's run: `'stopped'` when the stop came before it began. */
  private async runOnce(
    label: string,
    relocked: boolean,
    judged: ChangeJudge['cycle'],
  ): Promise<'stopped' | undefined> {
    const { changes, workspaceRoot, opts } = this
    // They wrote in the last cycle, not in this one: an edit beside them is the user's.
    this.cycleServers = []
    // The file marks the root and `vx run` refuses without it; a cycle ran on
    // with no workspace config and no plugins.
    if (!this.hasWorkspaceFile()) {
      if (!changes.retry) {
        ui.print('out', ui.gap())
        ui.say('info', `changed ${label}`, 'out')
      }
      throw new Error(`no .vx/workspace.ts in ${workspaceRoot}; restore it, or stop vx watch`)
    }
    // A failed re-read is said once, by the re-read after the
    // cycle: said here too, it printed above the cycle's header.
    if (this.reread) await this.rearm(false)
    // A retry after a failed cycle names no edit: its run says what it does.
    if (!changes.retry) {
      ui.print('out', ui.gap())
      ui.say('info', `changed ${label}`, 'out')
    }
    if (!relocked) this.sayUnlocked(changes.changed)
    if (this.stop.aborted) return 'stopped'
    // A file a `.gitignore` edit stops ignoring is an input from now, not on
    // the arm's inventory: its deletion read as born and gone, and ran nothing.
    if (
      this.atArm !== undefined &&
      changes.changed.some((p) => path.basename(p) === '.gitignore' || p === this.excludeFile)
    ) {
      for (const p of gitFiles(workspaceRoot)?.listed ?? []) this.atArm.listed.add(p)
      this.reachOf = undefined
      if (this.ignoredDirs.size > 0)
        this.ignoredDirs = gitIgnoredDirs(workspaceRoot, this.atArm.repos)
      this.armSkipped()
    }
    restartTimings()
    // On the mtime clock, as the arm is: from `Date.now()` the run's own write
    // within a tick read as an edit.
    const start = fsClockNow(this.clockIn)
    const offset = clockOffset()
    // A server whose task is unchanged stays up: the cycle rebuilds its deps
    // and the dev tool reloads. The run stops the others before its graph.
    const before = this.held
    const kept = this.kept.forCycle(changes.changed, this.allDirs, workspaceRoot)
    const scope = this.args.affected
    for (const p of scope === undefined ? [] : changes.changed) this.edits.add(p)
    const diff = scope === undefined ? undefined : await untimed(scope.now)
    const affected = diff?.affected === undefined ? undefined : this.withEdits(diff.affected)
    const current = watchCycle(
      {
        ...opts,
        ...(affected !== undefined ? { affected } : {}),
        handoff: {
          ...opts.handoff,
          ...diff?.handoff,
          ...(scope !== undefined ? { affectedBefore: scope.ran } : {}),
          kept,
          ...(before ? { keep: before } : {}),
          ...(judged ? { commandWindows: judged.windows } : {}),
        },
      },
      this.stop,
      this.interruptIfWaiting,
      this.args.landing,
    )
    this.current = current
    const cycle = await runOrchestrator(current.opts).finally(() => {
      this.cycleServers = current.startedServerDirs()
    })
    this.kept.record(cycle.outcomes)
    noteAffected(scope, cycle.outcomes)
    changes.drifted(
      cycle.outcomes.flatMap((o) =>
        o.cache?.driftedInput === undefined ? [] : [o.cache.driftedInput],
      ),
    )
    sayAllCached(opts, cycle.outcomes)
    this.lastTasks = current.tasks ?? this.lastTasks
    this.current = undefined
    this.held = cycle.persistent
    // What this cycle did not take (a server whose task did not run).
    await before?.stop()
    if (cycle.refused !== undefined) sayNotice('error', 'vx watch', cycle.refused)
    changes.lastCycle = { start, end: Date.now(), offset }
    return undefined
  }

  /**
   * `--affected`'s diff and every edit the watch has heard: git names neither
   * an ignored file a task's inputs do nor one put back since.
   */
  private withEdits(diff: AffectedChanges): AffectedChanges | undefined {
    // What an install wrote lies in no project: any task may key it.
    const installed = [...this.extraFiles, ...this.extraTargets]
    if (this.changes.changed.some((p) => installed.some((e) => p === e || isIn(e, p))))
      return undefined
    const projects = new Set(diff.projects)
    const changed = new Set(diff.changed)
    const paths = new Map([...diff.paths].map(([name, list]) => [name, new Set(list)]))
    for (const p of this.edits) {
      changed.add(relPosix(this.workspaceRoot, p))
      let owner: ProjectMeta | undefined
      for (const proj of this.watched)
        if (isIn(proj.dir, p) && (owner === undefined || proj.dir.length > owner.dir.length))
          owner = proj
      if (owner === undefined) continue
      projects.add(owner.name)
      paths.set(owner.name, (paths.get(owner.name) ?? new Set()).add(relPosix(owner.dir, p)))
    }
    return {
      ...diff,
      projects,
      changed: [...changed],
      paths: new Map([...paths].map(([name, list]) => [name, [...list]])),
    }
  }

  /** After a cycle: re-read the watched set if an event asked, and hear a re-lock made meanwhile. */
  private async afterCycle(
    failed: string | undefined,
    lockAtRun: string | undefined,
  ): Promise<void> {
    // After a failed cycle too: a new package whose config does not load yet
    // fails its cycle, and unarmed, the fix was never an event.
    if (this.reread && !this.stop.aborted && this.hasWorkspaceFile()) {
      this.reread = false
      const err = await this.rearm()
      // No lock is the cycle's own failure to say; said here too, it was two lines.
      const why = err instanceof Error ? err.message : String(err)
      if (err !== undefined && why !== NO_LOCK && why !== failed)
        sayCannot(`cannot re-read the workspace`, err)
    }
    // A re-lock since this cycle began: the re-arm can close the watcher its
    // event was on its way to (FSEvents latency, a poller tick), and a cycle
    // that read a half-written lock failed. Asked after the re-arm: a lock
    // written in between became the new pollers' baseline and was never an
    // event.
    if (lockAtRun !== undefined && lockStamp(this.workspaceRoot) !== lockAtRun)
      this.rootFileEvent(LOCKFILE_NAME)
  }

  private arm(dir: string, recursive: boolean, onEvent: (filename: string) => void): WatchHandle {
    // A folder outside the workspace is not vx's to write a probe in.
    const inside = ((realDir(dir) ?? dir) + path.sep).startsWith(this.realRoot + path.sep)
    return this.pool.arm(dir, recursive, onEvent, inside)
  }

  // The stream names a file by its real place under the root, so a project
  // whose real directory lies outside the root keeps its own arm.
  private toStream(all: readonly ProjectMeta[]): Streamed[] {
    const out: Streamed[] = []
    for (const proj of all) {
      const real = realDir(proj.dir)
      if (real === undefined) continue
      const rel = path.relative(this.realRoot, real)
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue
      out.push({ proj, real })
    }
    return out
  }

  private sortedDirs: { of: readonly string[]; dirs: string[] } | undefined
  private holdsProject(abs: string): boolean {
    if (this.sortedDirs?.of !== this.allDirs)
      this.sortedDirs = { of: this.allDirs, dirs: [...this.allDirs].sort() }
    const { dirs } = this.sortedDirs
    return (
      dirs[firstFrom(dirs, abs)] === abs ||
      dirs[firstFrom(dirs, abs + path.sep)]?.startsWith(abs + path.sep) === true
    )
  }

  /** A folder git ignores whole and nothing reads: no arm enters it. */
  private gitSkips(abs: string): boolean {
    if (!this.ignoredDirs.has(abs)) return false
    const near = (p: string): boolean => p === abs || isIn(abs, p) || isIn(p, abs)
    if (
      this.namedReach().some(near) ||
      this.configImportFiles.some(near) ||
      // Behind a link a key reads every file, ignored or not.
      this.linkedDirs.some((d) => isIn(d, abs)) ||
      this.holdsProject(abs) ||
      // A task with no key reads what it likes in its project.
      [...this.uncached].some((p) => near(p) && !this.fenced(p, abs))
    )
      return false
    this.skippedDirs.add(abs)
    return true
  }

  /** The folders git ignores or a task reads changed: the trees are armed again when one passed over counts now. */
  private armSkipped(): void {
    if (![...this.skippedDirs].some((d) => !this.gitSkips(d))) return
    this.skippedDirs.clear()
    // A poll asks anew each time it looks.
    if (!this.treeArms) return
    this.dropMode()
    this.armMode(this.watched)
  }

  private stale(dir: string): boolean {
    return this.armedAs.get(dir) !== inodeOf(dir)
  }

  // Bun keeps one FSEvents stream per process and rebuilds it from "now" on
  // every watch opened or closed: what lands meanwhile is lost to every watch.
  // A re-arm that swapped `apps/`'s arms lost `apps/` recreated, and the edit
  // after it. So inside the root the one stream serves the ancestor and import
  // arms too, and a re-arm opens or closes none.
  /** Whether the one stream hears `dir`'s children: under the root by its real path. */
  private inStream(dir: string): boolean {
    if (!this.oneStream) return false
    const rel = path.relative(this.workspaceRoot, dir)
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false
    return realDir(dir) === path.join(this.realRoot, rel)
  }

  private heardInStream(filename: string): void {
    const abs = path.join(this.workspaceRoot, filename)
    const dir = path.dirname(abs)
    if (this.streamedAncestors.has(dir)) this.ancestorEvent(dir, path.basename(abs))
    if (this.streamedImports.has(dir)) this.importEvent(dir, path.basename(abs))
    this.aboveLinkEvent(path.dirname(path.join(this.realRoot, filename)), path.basename(abs))
    for (const [extra, isDir] of this.streamedExtras)
      if (abs === extra || (isDir && abs.startsWith(extra + path.sep))) this.extraEvent(extra, abs)
  }

  // The deepest, as a nested project's file is its own.
  private ownerOf(abs: string): ProjectMeta | undefined {
    let best: ProjectMeta | undefined
    for (const proj of this.wide)
      if (
        abs.startsWith(proj.dir + path.sep) &&
        (best === undefined || proj.dir.length > best.dir.length)
      )
        best = proj
    return best
  }

  private projectEvent(proj: ProjectMeta, filename: string): void {
    const abs = path.join(proj.dir, filename)
    if (this.isIgnoredPath(proj.dir, filename) || this.fenced(proj.dir, abs)) return
    // A module the config imports from inside the project is the config
    // too: its edit can add an output or a `workspaceFiles` input.
    if (shapesWatchedSet(filename) || this.configImportFiles.includes(abs) || this.linkChanged(abs))
      this.reread = true
    // Inside a project (any repo whose root is one) no import arm hears it.
    if (this.wsConfigImportFiles.includes(abs)) this.sayStaleImport(abs)
    this.trigger(`${proj.name} ${filename}`, abs)
  }

  private armProject(proj: ProjectMeta): void {
    // Gone for now: its ancestor's arm (`armAncestors`) hears it return.
    if (inodeOf(proj.dir) === undefined) return
    try {
      const handle = this.arm(proj.dir, true, (filename) => this.projectEvent(proj, filename))
      this.perProject.set(proj.dir, handle)
      this.armedAs.set(proj.dir, inodeOf(proj.dir) ?? '')
    } catch (err) {
      sayCannot(`cannot watch ${proj.dir}`, err)
    }
  }

  private rootFileEvent(filename: string): void {
    if (filename === '.vx') return this.dotVxReplaced()
    const claimed = this.claimedRootFiles
    // A task's `inputs.workspaceRuntime` probe may read a root file no glob
    // names (turbo()'s root `.env` probe).
    if (
      !isWorkspaceConfigFile(filename) &&
      filename !== '.gitignore' &&
      !claimed.has(filename) &&
      (!this.uncached.has(this.workspaceRoot) || this.isIgnoredPath(this.workspaceRoot, filename))
    )
      return
    if (shapesWatchedSet(filename) || filename === LOCKFILE_NAME || claimed.has(filename))
      this.reread = true
    this.trigger(`root ${filename}`, path.join(this.workspaceRoot, filename))
  }

  /**
   * `.vx` came or went at the root. An OS watch holds the folder's inode: one
   * removed and put back (a checkout, a stash) kept the old arm, heard none
   * of the new folder's files, and an edit refused while it was gone stayed
   * unbuilt. Armed again, and what the new folder holds is heard, as it
   * came with it.
   */
  private dotVxReplaced(): void {
    if (this.workspaceWide) return
    const dir = path.join(this.workspaceRoot, '.vx')
    const now = inodeOf(dir)
    if (now === this.dotVxInode) return
    this.dotVxInode = now
    // The one stream needs no new arm, but a folder moved or cloned into
    // place (`mv`, macOS `clonefile`) is one event for `.vx` alone.
    if (!this.oneStream) {
      this.dotVxArm.close()
      this.dotVxArm = CLOSED
    }
    if (now === undefined) return
    try {
      if (!this.oneStream)
        this.dotVxArm = this.arm(dir, false, (filename) => this.dotVxEvent(filename))
      for (const name of fs.readdirSync(dir)) this.dotVxEvent(name)
    } catch (err) {
      sayCannot(`cannot watch ${dir}`, err)
    }
  }

  private dotVxEvent(filename: string): void {
    const rel = `.vx/${filename}`
    if (!isWorkspaceConfigFile(rel) && !this.claimedRootFiles.has(rel)) return
    this.reread = true
    this.trigger(`root ${rel}`, path.join(this.workspaceRoot, rel))
  }

  /**
   * The one stream's events, handed out as each per-project arm would have
   * heard them: an event lies in every watched project holding it (a nested
   * project's fence drops it from the outer).
   */
  private streamEvent(filename: string): void {
    this.heardInStream(filename)
    const rel = filename.split(path.sep).join('/')
    if (!rel.includes('/')) this.rootFileEvent(rel)
    else if (rel.startsWith('.vx/') && rel.indexOf('/', 4) < 0) this.dotVxEvent(rel.slice(4))
    const abs = path.join(this.realRoot, filename)
    for (const { proj, real } of this.streamed) {
      if (abs.startsWith(real + path.sep)) this.projectEvent(proj, path.relative(real, abs))
    }
  }

  private wideEvent(filename: string): void {
    // A root file a workspace probe may read matters too (`rootFileEvent`).
    const probedRoot = this.uncached.has(this.workspaceRoot) && !filename.includes(path.sep)
    if (
      (!this.matters(filename) && !probedRoot) ||
      this.isIgnoredPath(this.workspaceRoot, filename)
    )
      return
    const abs = path.join(this.workspaceRoot, filename)
    if (
      shapesWatchedSet(filename) ||
      filename === LOCKFILE_NAME ||
      this.claimedRootFiles.has(filename) ||
      this.configImportFiles.includes(abs)
    )
      this.reread = true
    if (this.wsConfigImportFiles.includes(abs)) this.sayStaleImport(abs)
    const owner = this.ownerOf(abs)
    this.trigger(
      owner === undefined ? `root ${filename}` : `${owner.name} ${path.relative(owner.dir, abs)}`,
      abs,
    )
  }

  private armRoot(): void {
    const workspaceRoot = this.workspaceRoot
    try {
      this.rootArm = this.workspaceWide
        ? // workspaceFiles inputs in play: a root-relative glob can name a
          // file anywhere, so one recursive root watcher replaces the
          // per-project ones (it also covers claimed root files). `matters`
          // keeps the events a key can see — project trees, claimed root files,
          // the declared globs — and drops the rest of the tree; the ignore
          // filter then keeps node_modules /.git /.vx and declared outputs out
          // of what remains.
          this.arm(workspaceRoot, true, (filename) => {
            if (this.oneStream) this.heardInStream(filename)
            this.wideEvent(filename)
          })
        : this.oneStream
          ? this.arm(workspaceRoot, true, (filename) => this.streamEvent(filename))
          : // The root itself, non-recursive, beside the per-project arms, so
            // claimed root files (a lockfile) trigger re-runs even when no
            // project dir saw the change.
            this.arm(workspaceRoot, false, (filename) => this.rootFileEvent(filename))
    } catch (err) {
      sayCannot(`cannot watch workspace root`, err)
    }
    // The workspace config and the lock sit in `.vx/`, which the root's
    // non-recursive arm does not see into.
    this.dotVxInode = inodeOf(path.join(workspaceRoot, '.vx'))
    if (this.workspaceWide || this.oneStream) return
    try {
      this.dotVxArm = this.arm(path.join(workspaceRoot, '.vx'), false, (filename) =>
        this.dotVxEvent(filename),
      )
    } catch (err) {
      sayCannot(`cannot watch ${path.join(workspaceRoot, '.vx')}`, err)
    }
  }

  // One recursive watcher per project, unless workspace-wide; never the root
  // recursively for them (it would cover node_modules and caches). On macOS one
  // root stream stands for all (`oneStream`).
  private armMode(watched: readonly ProjectMeta[]): void {
    this.wide = this.workspaceWide ? watched : []
    if (!this.workspaceWide) {
      this.streamed = this.oneStream ? this.toStream(watched) : []
      const inStream = new Set(this.streamed.map((s) => s.proj))
      for (const proj of watched) if (!inStream.has(proj)) this.armProject(proj)
    }
    this.armRoot()
  }

  private dropMode(): void {
    this.streamed = []
    for (const handle of this.perProject.values()) handle.close()
    this.perProject.clear()
    this.rootArm.close()
    this.rootArm = CLOSED
    this.dotVxArm.close()
    this.dotVxArm = CLOSED
  }

  /**
   * A config's imports from outside watched projects
   * (`../../shared/preset.mjs`): one non-recursive arm per directory holding
   * one. A project config's import re-reads and runs; a workspace config's is
   * loaded once per process, so its edit is named with the restart it needs.
   */
  private sayStaleImport(abs: string): void {
    // One line per save, not per event: a save is often two.
    const now = Date.now()
    if (now - (this.staleNamed.get(abs) ?? 0) < 1_000) return
    this.staleNamed.set(abs, now)
    ui.say(
      'warn',
      `vx watch: ${printable(path.relative(this.workspaceRoot, abs))} changed; the workspace config imports it, and this process loaded it at start — restart vx watch to apply the edit\n`,
      'out',
    )
  }

  private importEvent(dir: string, filename: string): void {
    if (!(this.importNames.get(dir)?.has(filename) ?? false)) return
    const abs = path.join(dir, filename)
    const rel = path.relative(this.workspaceRoot, abs)
    if (this.configImportFiles.includes(abs)) {
      this.reread = true
      this.trigger(`config import ${rel}`, abs)
      return
    }
    this.sayStaleImport(abs)
  }

  private armImports(): void {
    const inProject = (f: string): boolean =>
      this.projectDirs.some((d) => f.startsWith(d + path.sep))
    const want = new Map<string, Set<string>>()
    for (const f of new Set([...this.configImportFiles, ...this.wsConfigImportFiles])) {
      if (inProject(f)) continue
      const names = want.get(path.dirname(f)) ?? new Set<string>()
      names.add(path.basename(f))
      want.set(path.dirname(f), names)
    }
    this.importNames = want
    this.streamedImports = new Set([...want.keys()].filter((d) => this.inStream(d)))
    for (const [dir, handle] of this.importArms) {
      if (want.has(dir) && !this.streamedImports.has(dir) && !this.stale(dir)) continue
      handle.close()
      this.importArms.delete(dir)
    }
    for (const dir of want.keys()) {
      if (this.importArms.has(dir) || this.streamedImports.has(dir)) continue
      // Gone for now: its ancestor's arm (`armAncestors`) hears it return.
      if (inodeOf(dir) === undefined) continue
      try {
        this.importArms.set(
          dir,
          this.arm(dir, false, (filename) => this.importEvent(dir, filename)),
        )
        this.armedAs.set(dir, inodeOf(dir) ?? '')
      } catch (err) {
        sayCannot(`cannot watch ${dir}`, err)
      }
    }
    this.armAncestors()
  }

  /**
   * Records `link` as it stands. One made since the last arm, whose event has
   * not come yet, is an edit: recorded, its event read as nothing changed.
   */
  private seedLink(label: string, link: string, known: ReadonlySet<string> | undefined): void {
    if (this.changes.pending.has(link)) return
    if (known !== undefined && !known.has(link) && !this.changes.saw(link))
      this.trigger(label, link)
    else this.changes.seed(link)
  }

  /** A link came, went or moved: the set `armLinks` reads is stale. */
  private linkChanged(abs: string): boolean {
    return this.links.has(abs) || isLink(abs)
  }

  /** The links a key can read: those git lists, and the ignored ones the inputs name or name a folder of. */
  private keyedLinks(): Set<string> {
    const links = new Set(this.links)
    for (const n of this.namedReach()) {
      if (this.links.has(n) || this.isDeclaredOutput(n)) continue
      if (isLink(n)) links.add(n)
      else if (isDirectory(n)) for (const rel of filesBehind(n, true)) links.add(path.join(n, rel))
    }
    return links
  }

  /** Whether a declared workspace input names `link`, or anything below a link to a folder. */
  private rootInputReaches(link: string, dir: boolean): boolean {
    const at = relPosix(this.workspaceRoot, link).replace(/[\\*?[\]{}!]/g, '\\$&')
    return asTrees(this.workspaceInputs.filter((g) => !normalizeGlob(g).startsWith('!'))).some(
      (g) => outputsOverlap(g, dir ? `${at}/**` : at),
    )
  }

  /** The targets of the links in the folder `real`, and in theirs: the key follows each (`linkedInputs`). */
  private targetsBehind(
    real: string,
    found: Map<string, boolean>,
    away: (target: string) => void,
    passes: (link: string) => void,
  ): void {
    for (const rel of filesBehind(real, true)) {
      const inner = path.join(real, rel)
      if (this.isDeclaredOutput(inner)) continue
      passes(inner)
      const t = targetOf(inner)
      if (t === undefined) {
        const target = awayTarget(inner)
        if (target !== undefined) away(target)
        continue
      }
      if (found.has(t.real)) continue
      found.set(t.real, t.dir)
      if (t.dir) this.targetsBehind(t.real, found, away, passes)
    }
  }

  /**
   * What each symlink under a watched project, or a declared workspace input,
   * points to: the key reads it wherever it lies (cache/linked-inputs.ts), and
   * the project's arm hears only the link. A file target's directory
   * non-recursively, a directory target recursively, with the targets of the
   * links in it; each event names the link. Re-read when a link comes or goes.
   */
  private armLinks(): void {
    const away: { link: string; label: string; target: string }[] = []
    const hops: { link: string; label: string; at: string; id: string }[] = []
    const want = new Map<
      string,
      { link: string; label: string; target: string; dir: boolean; at: string }
    >()
    const known = this.knownLinks
    const links = this.keyedLinks()
    this.knownLinks = links
    for (const link of links) {
      let proj: ProjectMeta | undefined
      for (const p of this.watched)
        if (
          link.startsWith(p.dir + path.sep) &&
          (proj === undefined || p.dir.length > proj.dir.length)
        )
          proj = p
      // Outside every watched project only a declared workspace input keys it:
      // a repository may hold thousands of links no task reads.
      if (proj === undefined && !this.workspaceWide) continue
      if (proj === undefined && !this.rootInputReaches(link, targetOf(link)?.dir ?? true)) continue
      const label =
        proj === undefined
          ? `root ${path.relative(this.workspaceRoot, link)}`
          : `${proj.name} ${path.relative(proj.dir, link)}`
      // Repointed, a link on the way (`cfg -> ../shared/current -> v1`) changes no
      // folder watched for where it led.
      const passes = (through: string): void => {
        for (const { at, target } of linkHops(through))
          if (!this.isDeclaredOutput(at)) hops.push({ link, label, at, id: `link:${target}` })
      }
      passes(link)
      const t = targetOf(link)
      if (t === undefined) {
        // The key reads its target string, until what it leads to is there.
        const target = awayTarget(link)
        if (target !== undefined) away.push({ link, label, target })
        this.seedLink(label, link, known)
        if (this.changes.moved(link)) this.trigger(label, link)
        continue
      }
      const targets = new Map([[t.real, t.dir]])
      if (t.dir && !this.isOwnOutput(link))
        this.targetsBehind(t.real, targets, (target) => away.push({ link, label, target }), passes)
      for (const [target, dir] of targets)
        want.set(`${link}\0${target}`, { link, label, target, dir, at: path.basename(target) })
    }
    this.linkedDirs = [...want.values()].filter((w) => w.dir).map((w) => w.target)
    for (const [key, armed] of this.linkArms) {
      // By its folder too: one removed and put back keeps its path, and the arm on
      // the one that went hears nothing.
      if (want.has(key) && !this.stale(armed.held)) continue
      armed.handle.close()
      this.linkArms.delete(key)
    }
    for (const [key, { link, label, target, dir, at: name }] of want) {
      if (this.linkArms.has(key)) continue
      try {
        const held = dir ? target : path.dirname(target)
        // Before the arm: one replaced between the two is found replaced later.
        const id = inodeOf(held) ?? ''
        const handle = this.arm(held, dir, (filename) => {
          if (!dir && filename !== name) return
          // A declared output behind it is no input (cache/linked-inputs.ts):
          // `www -> dist` re-ran the task on its own write, without end.
          const at = dir ? path.join(target, filename) : target
          if (this.isDeclaredOutput(at)) return
          // A link that came in there points somewhere not watched yet.
          if (dir && isLink(at)) this.reread = true
          this.trigger(label, link)
        })
        this.linkArms.set(key, { link, label, target, held, handle })
        this.armedAs.set(held, id)
        // One heard and not judged yet is an edit: recorded here it read as seen.
        this.seedLink(label, link, known)
        // Moved since it was judged and before this arm: no arm heard it.
        if (this.changes.moved(link)) this.trigger(label, link)
      } catch (err) {
        sayCannot(`cannot watch ${target}`, err)
      }
    }
    this.armAboveLinks(want.values(), away, hops)
  }

  /** Hears a folder a link leads to, one above it, or a link on the way go, come back or move. */
  private armAboveLinks(
    here: Iterable<{ link: string; label: string; target: string; dir: boolean }>,
    away: Iterable<{ link: string; label: string; target: string }>,
    hops: Iterable<{ link: string; label: string; at: string; id: string }>,
  ): void {
    const above = new Map<string, Map<string, { id: string; links: Map<string, string> }>>()
    // `was`: the folder at `from` as the links were read. Asked again here, one
    // that came meanwhile read as known, and nothing armed it.
    const climb = (link: string, label: string, from: string, was: string): void => {
      // Up to the first folder that holds the workspace too: one that moves takes both.
      for (let at = from; !(this.realRoot + path.sep).startsWith(at + path.sep);) {
        const dir = path.dirname(at)
        if (dir === at) return
        const names = above.get(dir) ?? new Map()
        above.set(dir, names)
        const name = path.basename(at)
        const child = names.get(name) ?? { id: standsAs(at), links: new Map<string, string>() }
        if (at === from) child.id = was
        names.set(name, child)
        child.links.set(link, label)
        at = dir
      }
    }
    for (const { link, label, target, dir } of here) {
      const held = dir ? target : path.dirname(target)
      climb(link, label, held, this.armedAs.get(held) ?? '')
    }
    for (const { link, label, target } of away) climb(link, label, target, '')
    for (const { link, label, at, id } of hops) climb(link, label, at, id)
    this.aboveLinks = above
    const streamed = (dir: string): boolean =>
      this.inStream(path.join(this.workspaceRoot, path.relative(this.realRoot, dir)))
    for (const [dir, handle] of this.aboveLinkArms) {
      if (above.has(dir) && !this.stale(dir)) continue
      handle.close()
      this.aboveLinkArms.delete(dir)
    }
    const armed: string[] = []
    for (const dir of above.keys()) {
      const id = inodeOf(dir)
      if (this.aboveLinkArms.has(dir) || id === undefined || streamed(dir)) continue
      try {
        this.aboveLinkArms.set(
          dir,
          this.pool.arm(dir, false, (filename) => this.aboveLinkEvent(dir, filename), false),
        )
        this.armedAs.set(dir, id)
        armed.push(dir)
      } catch (err) {
        sayCannot(`cannot watch ${dir}`, err)
      }
    }
    // One that came or went before its arm was there sent no event.
    for (const dir of armed)
      for (const name of above.get(dir)!.keys()) this.aboveLinkEvent(dir, name)
  }

  private aboveLinkEvent(dir: string, name: string): void {
    const child = this.aboveLinks.get(dir)?.get(name)
    const id = standsAs(path.join(dir, name))
    if (child === undefined || child.id === id || this.stop.aborted) return
    // Made again just after it went sends no second event (`LOOK_AGAIN_MS`).
    if (id === '') setTimeout(() => this.aboveLinkEvent(dir, name), LOOK_AGAIN_MS).unref()
    for (const [link, label] of child.links) this.trigger(label, link)
    // Now, not at the next re-read: an edit in the new folder comes any moment.
    this.armLinks()
  }

  /**
   * The files a claimed file's recorded digests read besides it (a `file:`
   * directory, a patch): keyed, and outside any project arm. Re-armed when a
   * re-lock changes the set.
   */
  private armExtras(): void {
    const want = new Map<string, { at: string; dir: boolean }>()
    for (const abs of this.extraFiles) {
      const dir = isDirectory(abs)
      want.set(abs, { at: dir ? abs : path.dirname(abs), dir })
    }
    // Bun rebuilds the one FSEvents stream from "now" on every arm opened or
    // closed: a recorded folder removed and put back during the re-arm that
    // closed its stale arm was never heard. The stream hears it instead.
    this.streamedExtras = new Map()
    for (const [abs, { dir }] of want)
      if (this.inStream(path.dirname(abs))) {
        this.streamedExtras.set(abs, dir)
        want.delete(abs)
      }
    // A folder replaced again before its new arm went live (an install still
    // writing while the cycle its first change started ran): a poller or a
    // stream takes the new folder as it finds it and reported nothing, so
    // the folder is judged by its state once armed.
    const replaced: string[] = []
    for (const [abs, armed] of this.extraArms) {
      if (want.get(abs)?.at === armed.at && !this.stale(armed.at)) continue
      armed.handle.close()
      this.extraArms.delete(abs)
      if (want.get(abs)?.dir === true) replaced.push(abs)
    }
    for (const [abs, { at, dir }] of want) {
      if (this.extraArms.has(abs) || inodeOf(at) === undefined) continue
      const name = path.basename(abs)
      try {
        const handle = this.arm(at, dir, (filename) => {
          if (!dir && filename !== name) return
          this.extraEvent(abs, dir ? path.join(abs, filename) : abs)
        })
        this.extraArms.set(abs, { at, handle })
        this.armedAs.set(at, inodeOf(at) ?? '')
      } catch (err) {
        sayCannot(`cannot watch ${at}`, err)
      }
    }
    for (const abs of replaced)
      if (this.extraArms.has(abs))
        this.trigger(`root ${path.relative(this.workspaceRoot, abs)}`, abs)
  }

  private extraEvent(extra: string, changed: string): void {
    // A directory made where a file or nothing was armed: armed again, recursively.
    if (changed === extra && isDirectory(extra)) this.reread = true
    this.trigger(`root ${path.relative(this.workspaceRoot, changed)}`, changed)
  }

  private armExclude(): void {
    const excludeFile = this.excludeFile
    if (excludeFile === undefined || inodeOf(path.dirname(excludeFile)) === undefined) return
    try {
      this.arm(path.dirname(excludeFile), false, (filename) => {
        if (filename === 'exclude')
          this.trigger(`root ${path.relative(this.workspaceRoot, excludeFile)}`, excludeFile)
      })
    } catch (err) {
      sayCannot(`cannot watch ${path.dirname(excludeFile)}`, err)
    }
  }

  private sayWatching(count: number): void {
    const tasks = this.lastTasks === undefined ? '' : ` · ${plural(this.lastTasks, 'task')}`
    ui.say('info', `watching ${plural(count, 'project')}${tasks}`, 'out')
  }

  private sayArmed(count: number): void {
    const open = this.pool.open
    if (this.debugArms)
      ui.say(
        'info',
        `vx watch: armed ${plural(count, 'project')} (${open} watch${open === 1 ? '' : 'es'})`,
      )
  }

  /** Re-read the workspace and re-arm on it; a failed re-read is returned, for the caller to say. */
  private async rearm(say = true): Promise<unknown> {
    let next: Rediscovered
    try {
      next = await this.args.rediscover()
    } catch (err) {
      return err
    }
    this.cacheDir = next.cacheDir
    this.projectDirs = next.projects.map((p) => p.dir)
    this.workspaceInputs = next.workspaceInputs
    this.outputs = next.outputs
    // Linux's tree watcher picks the `node_modules` it enters when it arms
    // (watch-fs.ts): an input newly named there needs the trees armed again.
    const modulesRenamed = this.treeArms && modulesNamed(next.inputs) !== modulesNamed(this.inputs)
    this.inputs = next.inputs
    this.uncached = next.uncached
    this.namedIgnored = next.namedIgnored
    this.claimedRootFiles = next.claimedRootFiles
    this.extraFiles = next.extraFiles
    this.configImportFiles = next.configImports
    this.wsConfigImportFiles = next.workspaceConfigImports
    this.armAncestors()
    this.isIgnoredPath = makeWatchIgnore(
      this.cacheDir,
      this.outputs,
      this.inputs,
      this.atArm?.tracked,
    )
    this.isOutputPath = makeWatchIgnore(this.cacheDir, this.outputs)
    this.isInputPath = makeInputMatcher(this.inputs)
    this.fenced = makeFence(next.fenceDirs)
    this.allDirs = next.fenceDirs
    this.matters = makeRootEventFilter(
      this.workspaceRoot,
      this.projectDirs,
      this.workspaceInputs,
      this.claimedRootFiles,
      this.fenced,
    )
    if (next.workspaceWide !== this.workspaceWide || modulesRenamed) {
      // A task started or stopped declaring `workspaceFiles`: the other arm's
      // shape. Chosen once, it left a newly named root file no event.
      this.dropMode()
      this.workspaceWide = next.workspaceWide
      this.armMode(next.projects)
    } else if (this.workspaceWide) this.wide = next.projects
    else this.rearmProjects(next.projects)
    this.watched = next.projects
    this.armSkipped()
    this.armImports()
    const now = gitFiles(this.workspaceRoot)
    this.links = now?.links ?? this.links
    // A project that came since is not on the arm's inventory: the first file
    // deleted in it read as born and gone, and ran nothing.
    for (const p of now?.listed ?? []) this.atArm?.listed.add(p)
    this.armLinks()
    this.armExtras()
    // A new arm proves delivery like the first ones: an edit in the new
    // project right after this cycle is seen, not lost in the gap.
    await this.pool.proved()
    if (say) this.sayArmed(next.projects.length)
    return undefined
  }

  /** The per-project arms for `projects`: a gone or replaced one closed, a new one opened. */
  private rearmProjects(projects: readonly ProjectMeta[]): void {
    this.streamed = this.oneStream ? this.toStream(projects) : []
    const inStream = new Set(this.streamed.map((s) => s.proj))
    const own = projects.filter((p) => !inStream.has(p))
    const keep = new Set(own.map((p) => p.dir))
    for (const [dir, handle] of this.perProject) {
      if (keep.has(dir) && !this.stale(dir)) continue
      handle.close()
      this.perProject.delete(dir)
    }
    for (const proj of own) if (!this.perProject.has(proj.dir)) this.armProject(proj)
  }

  private ancestorEvent(dir: string, filename: string): void {
    // A project's parent's `.gitignore` shapes what its keys read, as the root's does.
    if (!this.ancestorNames.get(dir)?.has(filename) && filename !== '.gitignore') return
    const abs = path.join(dir, filename)
    // A project directory still the one its arm holds is no change: macOS
    // reports its mtime on every top-level write, and a cycle's own write
    // started the next.
    if (this.heldDirs.get(abs) === (inodeOf(abs) ?? '')) return
    this.reread = true
    this.trigger(path.relative(this.workspaceRoot, abs), abs)
  }

  private armAncestors(): void {
    const workspaceRoot = this.workspaceRoot
    const ancestorNames = new Map<string, Set<string>>()
    this.ancestorNames = ancestorNames
    const rootDir = path.resolve(workspaceRoot)
    // A recorded `file:` folder or a patch's folder is armed as a project is,
    // by inode: removed and put back (a checkout), it is heard from above.
    const extraDirs = [...this.extraFiles].map((abs) => (isFile(abs) ? path.dirname(abs) : abs))
    // A recorded folder that is a link (pnpm's `node_modules/dep` into
    // `.pnpm`): an install replaces the folder it points to, not the link,
    // so its arm held the old one and heard nothing after. Its target is
    // held from above as well.
    this.extraTargets = extraDirs.flatMap((d) => {
      const real = realDir(d)
      if (real === undefined) return []
      const rel = path.relative(this.realRoot, real)
      if (rel.startsWith('..') || path.isAbsolute(rel)) return []
      const target = path.join(workspaceRoot, rel)
      return target === path.resolve(d) ? [] : [target]
    })
    const below = [...new Set([...this.projectDirs, ...extraDirs, ...this.extraTargets])].filter(
      (d) => path.resolve(d) !== rootDir,
    )
    const before = this.heldDirs
    this.heldDirs = new Map(
      below.flatMap((d) => {
        const id = inodeOf(d)
        return id === undefined ? [] : [[d, id]]
      }),
    )
    // A recorded folder replaced again since it was held (an install still
    // writing while the cycle its first change started ran): the folder's
    // event can come after this, and against the folder held now it read as
    // no change (macOS's stream delivers late). Judged by its state instead.
    for (const d of [...extraDirs, ...this.extraTargets]) {
      const was = before.get(d)
      if (was !== undefined && was !== this.heldDirs.get(d))
        this.trigger(`root ${path.relative(workspaceRoot, d)}`, d)
    }
    for (const base of [...below, ...this.importNames.keys()]) {
      let dir = path.dirname(base)
      let name = path.basename(base)
      while (inodeOf(dir) === undefined && dir !== workspaceRoot && dir !== path.dirname(dir)) {
        name = path.basename(dir)
        dir = path.dirname(dir)
      }
      for (;;) {
        const names = ancestorNames.get(dir) ?? new Set<string>()
        // A directory already holding this name was climbed from here before.
        const climbed = names.has(name)
        ancestorNames.set(dir, names.add(name))
        // Outside the root (a preset a config imports from `../`) only the nearest arm.
        if (climbed || !dir.startsWith(workspaceRoot + path.sep)) break
        name = path.basename(dir)
        dir = path.dirname(dir)
      }
    }
    this.streamedAncestors = new Set([...ancestorNames.keys()].filter((d) => this.inStream(d)))
    for (const [dir, handle] of this.ancestorArms) {
      if (ancestorNames.has(dir) && !this.streamedAncestors.has(dir) && !this.stale(dir)) continue
      handle.close()
      this.ancestorArms.delete(dir)
    }
    for (const dir of ancestorNames.keys()) {
      if (this.ancestorArms.has(dir) || this.streamedAncestors.has(dir)) continue
      try {
        this.ancestorArms.set(
          dir,
          this.arm(dir, false, (filename) => this.ancestorEvent(dir, filename)),
        )
        this.armedAs.set(dir, inodeOf(dir) ?? '')
      } catch (err) {
        sayCannot(`cannot watch ${dir}`, err)
      }
    }
  }

  /**
   * Files written since the initial run started by none of its commands, each
   * judged a change. Only files git finds untracked or modified qualify:
   * `atArm`'s, and git's answer again now the watchers are armed, since an
   * edit between the two reached neither. An
   * edit before its task keyed it re-runs to a hit. `inWindow` is what the
   * keys must judge: a write inside a command's window, a file gone, and one
   * in `dirtyAtStart` that was put back; less those no key names (`readUnkeyed`).
   */
  private heardSinceRun(dirtyAtStart: ReadonlySet<string> | undefined): {
    heard: boolean
    inWindow: string[]
  } {
    const { initialRun } = this.args
    let heard = false
    const inWindow: string[] = []
    const dirty = new Set(this.atArm?.dirty)
    if (this.atArm !== undefined)
      for (const repo of [this.workspaceRoot, ...this.atArm.repos])
        for (const abs of gitDirty(repo) ?? []) dirty.add(abs)
    for (const abs of this.namedIgnoredFiles()) dirty.add(abs)
    for (const abs of dirty) {
      let t: number
      try {
        const st = fs.lstatSync(abs)
        if (Math.max(st.mtimeMs, st.ctimeMs) < initialRun.from) continue
        t = st.ctimeMs
      } catch {
        // Gone: a deletion has no date. The keys say whether the run saw it.
        // The listing at the start names nothing inside a submodule or clone:
        // a deletion since moved its folder's ctime.
        const before =
          dirtyAtStart === undefined || dirtyAtStart.has(abs) || goneBefore(abs, initialRun.from)
        if (!before && this.readUnkeyed(abs) && this.hear(abs)) heard = true
        else inWindow.push(abs)
        continue
      }
      if (
        initialRun.windows.writerDuring('', abs, t, t + racyWindowMs(t, FILE_HASH_RACY_MS)) !==
        undefined
      ) {
        if (this.readUnkeyed(abs) && this.hear(abs)) {
          this.changes.guess(abs)
          heard = true
        } else inWindow.push(abs)
        continue
      }
      if (this.hear(abs)) heard = true
    }
    // Git calls no ignored file dirty and no key names one, but a task with a
    // command and no inputs may read it: `.env.local`.
    for (const abs of this.ignoredFiles) {
      const st = lstatOrAbsent(abs)
      if (st === undefined || st.ctimeMs < initialRun.from) continue
      if (dirty.has(abs) || !this.inUncached(abs) || this.isDeclaredOutput(abs)) continue
      if (savedBesideCached(abs, initialRun.from, initialRun.windows, true) && this.hear(abs))
        heard = true
    }
    // Modified as the run started and as committed now, it was put back
    // during it: git names it no more, and the keys say what the run read.
    if (this.atArm !== undefined)
      for (const abs of dirtyAtStart ?? []) if (!dirty.has(abs)) inWindow.push(abs)
    return { heard, inWindow }
  }

  /**
   * Files of `dirs` touched since the initial run started: edited and put back
   * while a task that failed may have read them. Git cannot tell and no save
   * checked them; the ctime no undo sets back does. A
   * file the task itself wrote back looks the same, so it runs once more; one
   * that passed (a formatter) does not.
   */
  private hearPutBack(
    dirs: ReadonlySet<string> | undefined,
    dirtyAtStart: ReadonlySet<string> | undefined,
  ): boolean {
    if (dirs === undefined || dirs.size === 0 || this.stop.aborted) return false
    let heard = false
    // Of the files git does not track only a task's inputs, there from the
    // start: a failing task's own report is one as well.
    const own = [...(dirtyAtStart ?? [])].filter((abs) => this.isInputPath(abs))
    for (const abs of new Set([...(this.atArm?.tracked ?? []), ...own])) {
      if (deepest(abs, dirs, this.workspaceRoot) === undefined || this.isDeclaredOutput(abs))
        continue
      const st = lstatOrAbsent(abs)
      if (st === undefined || st.ctimeMs < this.args.initialRun.from) continue
      if (!this.hear(abs)) continue
      this.changes.putBack(abs)
      if (this.readUnkeyed(abs)) this.changes.guess(abs)
      heard = true
    }
    return heard
  }

  /**
   * The git-ignored files a task's inputs name (`.env.local`), which git's
   * listings leave out, less a task's outputs. One not there is named too: it
   * may have been deleted since the run read it.
   */
  private namedIgnoredFiles(): string[] {
    const ignored = gitIgnored(this.workspaceRoot, this.namedIgnored)
    return [...ignored].flatMap((n) => {
      if (this.isDeclaredOutput(n)) return []
      try {
        if (!fs.statSync(n).isDirectory()) return [n]
        return fs
          .readdirSync(n, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => path.join(e.parentPath, e.name))
          .filter((f) => !this.isDeclaredOutput(f))
      } catch {
        return [n]
      }
    })
  }

  /** `namedIgnored`, less what git's listing answers in full (`namedIgnoredReach`). */
  private namedReach(): readonly string[] {
    if (this.reachOf !== this.namedIgnored) {
      this.reachOf = this.namedIgnored
      this.reach =
        this.atArm === undefined
          ? this.namedIgnored
          : namedIgnoredReach(this.workspaceRoot, this.namedIgnored, this.atArm.listed)
    }
    return this.reach
  }

  private isDeclaredOutput(abs: string): boolean {
    return this.isOutputPath(path.dirname(abs), path.basename(abs))
  }

  /**
   * Whether a task with a command and no inputs may have read `abs`, a tracked
   * file no task declares its output: its key names no file, so it never moves
   * and the edit waited for the next save. An untracked one may be what the
   * task itself writes, and is left to the keys.
   */
  private readUnkeyed(abs: string): boolean {
    return this.changes.tracked(abs) && !this.isDeclaredOutput(abs) && this.inUncached(abs)
  }

  /** Whether a task that may read any file there is in the project of `abs`. */
  private inUncached(abs: string): boolean {
    return [...this.uncached].some(
      (dir) => abs.startsWith(dir + path.sep) && !this.fenced(dir, abs),
    )
  }

  /** `abs` as an event no watcher delivered: true when it is pending, a change at its judgement. */
  private hear(abs: string): boolean {
    const rel = path.relative(this.workspaceRoot, abs)
    if (this.workspaceWide) this.wideEvent(rel)
    else {
      if (!rel.includes(path.sep)) this.rootFileEvent(rel)
      else if (rel.startsWith(`.vx${path.sep}`) && !rel.slice(4).includes(path.sep))
        this.dotVxEvent(rel.slice(4))
      for (const proj of this.watched)
        if (abs.startsWith(proj.dir + path.sep))
          this.projectEvent(proj, path.relative(proj.dir, abs))
    }
    // Behind a link a key reads: the event names the link, as its arm's does.
    const real = path.join(this.realRoot, rel)
    const heard = [abs]
    for (const { link, label, target } of this.linkArms.values()) {
      if (real !== target && !real.startsWith(target + path.sep)) continue
      this.trigger(label, link)
      heard.push(link)
    }
    const pending = heard.filter((p) => this.changes.pending.has(p))
    if (pending.length === 0) return false
    this.changes.unseen(pending)
    return true
  }

  /**
   * Files written inside a command's window of the initial run: the
   * command's own, or an edit to another task of its project that had
   * already keyed (a hit, or done). Or a tracked file gone, before the run
   * or during it. The file cannot say which, the keys can:
   * taken again, one that moved is a task built from bytes the tree no
   * longer holds, and the files are heard. Dropped unasked, the edit waited
   * for the next save. Holds `running`, so an event meanwhile queues.
   */
  private async hearIfKeysMoved(
    inWindow: readonly string[],
    keys: ReadonlyMap<string, string>,
    gitMoved: boolean,
  ): Promise<void> {
    let moved = false
    try {
      moved = await this.hearMoved(inWindow, keys)
    } finally {
      this.running = false
      const next = pendingAfterCycle(this.changes.pending, this.stop.aborted)
      if (next !== undefined) this.trigger(next[1], next[0])
      // Git moved the files and names none: the cycle keys every task.
      else if (moved && gitMoved) void this.cycle(GIT_MOVED)
    }
  }

  private async hearMoved(
    inWindow: readonly string[],
    keys: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    try {
      const plan = await untimed(() => planCore({ ...this.opts, log: SILENT, cache: KEYS_ONLY }))
      const moved = plan.tasks.some((t) => {
        const was = keys.get(t.node.id)
        return was !== undefined && was !== t.hash
      })
      if (moved) for (const abs of inWindow) this.hear(abs)
      return moved
    } catch {
      // The cycle an edit starts says what a plan could not.
      return false
    }
  }
}

// Birth time is part of a directory's name: a freed inode number goes straight
// to the next directory made.
function inodeOf(dir: string): string | undefined {
  try {
    const st = fs.statSync(dir)
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`
  } catch {
    return undefined
  }
}

/** What stands at a path links lead through: a link by where it points, `''` for nothing. */
function standsAs(p: string): string {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return `link:${fs.readlinkSync(p)}`
  } catch {
    return ''
  }
  return inodeOf(p) ?? ''
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The lock's identity, `''` when there is none: a re-lock changes it. */
export function lockStamp(workspaceRoot: string): string {
  try {
    const st = fs.statSync(path.join(workspaceRoot, LOCKFILE_NAME))
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return ''
  }
}

const driftLabel = (task: string): string =>
  `${task}, built from files changed during the first run`
const GIT_MOVED = 'files, committed or checked out during the first run'

/**
 * The event a finished cycle hands back to the timer, if any: one landing
 * between the last judgement and idle would sit in `changes.pending` with no
 * timer, and watch idled over an edit. Insertion order: the first label wins
 * and is what the cycle announces. Extracted so the decision can be pinned; no
 * e2e test can hit that instant.
 */
export function pendingAfterCycle(
  pending: ReadonlyMap<string, string>,
  aborted: boolean,
): [abs: string, label: string] | undefined {
  if (aborted || pending.size === 0) return undefined
  const [abs, label] = [...pending][0]!
  return [abs, label]
}
