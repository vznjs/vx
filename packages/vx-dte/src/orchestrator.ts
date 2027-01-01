// The orchestrator's half of a distributed run: the `vx run` the user
// started. It runs no task itself (only hits restore here) and hands
// every task to the workers online, critical path first (the order core asks in):
// each task to a worker it fits now, by the load that worker last reported
// and what was sent since, preferring the worker that already holds the
// task's dependencies; none waits in a worker's queue. No file travels through the relay: an
// worker restores a dependency's files from the cache by the key its order
// names and saves its own under the task's key, and this machine restores
// them by that key before the task ends, so the run saves and reports it
// as its own.

import { realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  hostPlatform,
  projectFoldersOf,
  ui,
  UserError,
  withForwardArgs,
  type CacheFacts,
  type CapturedChunk,
  type DistributionGraph,
  type DistributionGraphTask,
  type ExecuteRequest,
  type ExecuteResult,
  type SandboxConfig,
  type TaskArtifacts,
  type TaskNode,
  writtenMs,
} from '@vzn/vx'
import {
  SETTINGS,
  bytesOf,
  CHANGED_NAMED,
  HOST_ENV,
  type KeyedFiles,
  PART_LISTS,
  type PartList,
  type FolderChange,
  type WorkerInfo,
  type DepOrder,
  type RunOrder,
  type RuntimeOrder,
  type SentOrder,
  type StartFile,
  type WiredDep,
  type ToWorker,
  type Load,
  type ToOrchestrator,
  type WiredResult,
} from './messages.js'
import { ANY, filesOf, grouped, mayMeet, outright, mayRead, type TaskFiles } from './declared.js'
import { diskNow } from './disk-clock.js'
import { Usage } from './usage.js'
import {
  FEWEST_CORES,
  leaves,
  bound,
  serversOf,
  sharesServer,
  otherCores,
  Planner,
  type Need,
  type PlannerSize,
  type Size,
} from './plan/index.js'
import { RelayError, unsent, type Participant } from './wire.js'
import { ORCHESTRATOR, Trace } from './trace.js'
import {
  leftUnder,
  names,
  outputFiles,
  namesPastLinks,
  pastLinks,
  pruneDirs,
  removeGone,
  layFolders,
  removeLeft,
  trackedPastLinks,
} from './outputs.js'
import { printable } from './printable.js'
import { repoEnv } from './host.js'
import { type Declared, LEARN_MS, type RecordedWorker, RunReport } from './report.js'

interface Job {
  readonly req: ExecuteRequest
  /** Read as it joined the queue, and again while it waits when history changes (`rerank`). */
  need: Need
  /** The cores and memory it holds on its worker: its need, or the whole worker for one that filled its worker. */
  held?: Need
  /** Flexible, given fewer cores than it wants (`flexed`): how many times its history it takes. */
  slower?: number
  readonly resolve: (r: ExecuteResult) => void
  readonly reject: (err: unknown) => void
  worker?: string
  /** When it last joined the run's queue. */
  queuedAt?: number
  /** When core handed it over (`execute`): until its standing send, it waited for a worker. */
  calledAt?: number
  /** The same on the clock files are dated by: a file under its outputs written since is a person's. */
  takenAt?: number
  /** What lay under its kept outputs (`outputs.clean: false`) as core handed it over, by path (`heldAs`). */
  readonly kept?: Promise<ReadonlyMap<string, string>>
  /** What its command starts from that the commit does not hold (`ExecuteRequest.editedOutputs`). */
  starts?: readonly StartFile[]
  /** A file its key names that no worker has (`older`): it read a folder without it. */
  lacks?: string
  /** The cores its worker booked for it. */
  booked?: number
  /** The workers that failed it after beginning it, with why: two faults, or `LOST_LIMIT` losses, fail it. */
  faults?: string[]
  /** How many of `faults` are workers lost under it. */
  losses?: number
  /** Its worker's `end` came: a report naming it no more is not a loss. */
  ended?: true
  /** When it was sent to its worker. */
  sentAt?: number
  /** The batch that sent it, by its worker's count: a report of that batch or later names it. */
  batch?: number
  /** When its worker began it: its send, then the time its worker says. */
  startedAt?: number
  /** When its worker said its command ended: it saves since. */
  ranAt?: number
  /** Where its worker says that time went, ms (`end.spent`): the profile shows it. */
  spent?: { check: number; save: number; upload: number }
  /** A worker's own copy of an uncached task (`kept`), made for its dependants there: no result of the run's. */
  copy?: true
  /** Its uncached upstreams that left files, while it waits (`kept`). */
  reads?: readonly string[]
  /** Dependency keys it ran again for, sent again from this machine (`resend`). */
  reread?: Set<string>
  /** Its upstreams, once the graph named it: walked again at every pump, 8000 queued spent 5 ms a pump on it (2026-10-25). */
  up?: Set<string>
  /** Its direct dependencies, as placing reads them (`Ask.up`). */
  deps?: readonly string[] | undefined
  /** A retry: the worker its last attempt ran on, which it goes elsewhere than while another can take it. */
  avoid?: string
}

/** An uncached task that ran, and where its files are. */
interface Kept {
  readonly workers: Set<string>
  readonly req: ExecuteRequest
  readonly need: Need
  /** How long its run took: what one more copy costs. */
  readonly ms: number
  /** The workers whose copy failed, and why: none is made there again. */
  readonly failed: Map<string, string>
  /** How often a copy failed on each worker: made there as often as the task may be tried. */
  readonly tries: Map<string, number>
  /** The workers a copy it had begun was lost with or faulted on, as a task's `faults`. */
  faults?: string[]
  losses?: number
  /** Why no further copy is made: as many workers let one down as fail a task. */
  dead?: string
  /** Dependency keys a copy ran again for (`Job.reread`). */
  reread?: Set<string>
}

/** An upstream's files, as an order names them (`DepOrder`). */
type DepFiles = Pick<DepOrder, 'project' | 'outputs'>
type DepPlace = Pick<DepOrder, 'project' | 'outputs' | 'nested'>

/** No task began or ended this long: the run says what it waits on, each time again. */
const STALL_MS = 60_000
/** As core's lock wait: a wait shorter than this says nothing. */
const SAY_WAIT_MS = 1_000
/** How long a failed task's retry may take to come (`retrying`): core only clears its outputs first. */
const RETRY_GAP_MS = 2_000

interface Worker extends RecordedWorker {
  readonly id: string
  /** When it was lost (`lose`). */
  lostAt?: number
  /** The id this run started it as (`spawned`), when it did. */
  readonly spawnId?: string
  /** Tasks it finished. */
  ran: number
  /** Sent to it and not finished: running there or in its queue. */
  readonly busy: Map<string, Job>
  /** Batches sent it: each batch's `n`. */
  batches: number
  usedCores: number
  usedMemory: number
  /** Its machine's use as its last frame said, and when this machine heard it. */
  load?: { cpu: number; memory: number; at: number; tasks?: number }
  /** Tasks whose outputs it holds: it ran them, or was sent them. */
  readonly has: Set<string>
  /**
   * The persistent tasks it runs, each with the base it books there
   * (`Need.servers`): booked once, by the first task placed there that
   * needs it, and given back when the run says none needs it.
   */
  readonly serving: Map<string, number>
  /** Each dependency it was sent whole, by the key it was sent under: the next order names it alone. */
  readonly sentDeps: Map<string, string>
  /** Sends to it go out in order: a run's parts before the run. */
  chain: Promise<void>
  /** It was sent the run's sandbox configs. */
  sandboxes: boolean
}

/** How far each frame moves a worker's `other`: a frame read as a task starts lags it. */
const OTHER_WEIGHT = 0.25

/** Which uncached tasks cannot run beside which dependants. */
interface Places {
  readonly root: string
  /** Whether `up` can't run where `dependant` does, by what it names (`exec.worker`, `exec.platforms`). */
  readonly apart?: (up: TaskNode, dependant: TaskNode) => boolean
}

export interface OrchestratorOptions extends Places {
  readonly me: Participant
  /** The tree of the run's tracked files (`tree.ts`). */
  readonly tree: string
  /** The tracked files a sparse checkout left off this disk. */
  readonly absent?: readonly string[]
  readonly nodes: () => ReadonlyMap<string, TaskNode> | undefined
  readonly need: (taskId: string) => Need
  /** Each server's base, cores, as workers fit them: updated in place. */
  readonly bases?: Map<string, number>
  /** Each server's start, ms, as workers measure it: updated in place. */
  readonly starts?: Map<string, number>
  /** The most memory each server held on a worker, bytes: updated in place. */
  readonly memories?: Map<string, number>
  /** The memory a worker running server `id` books for it, bytes; absent, none. */
  readonly serverMemory?: (id: string) => number
  /** A size's warm-up as the plan expects it before any of it joins: an earlier run's, else the default. */
  readonly warmUp?: (size: string) => number | undefined
  /** The run's cache, by key: what workers save to and this machine restores from. */
  readonly artifacts: TaskArtifacts
  /** What workers read the cache under (`ExecutorContext.cacheFacts`). */
  readonly cacheFacts: () => Promise<CacheFacts>
  /** The run id. */
  readonly run: string
  /**
   * What a task's run key is made of. Absent, drawn for this run: `VX_DTE_RUN`
   * exported once names each `vx run` after it, as `vx watch` runs again under
   * one, and a remote keeps the first bytes put under a key.
   */
  readonly keys?: string | undefined
  /** A task's cache key, once the run computed it (a hit's too); undefined when it has none. */
  readonly keyOf: (taskId: string) => string | undefined
  /** Worker `id` (its label) was lost, or never started: room for another. */
  readonly lost?: (id: string) => void
  /** A worker joined: the run plans again. */
  readonly joined?: () => void
  /** A worker failed a task or dropped it: the run plans again, now, so a replacement starts. */
  readonly faulted?: () => void
  /**
   * The run's planner, once it can plan (history read, a task missed):
   * undefined, tasks wait. Absent, one that asks for no worker places
   * every task on those that join, by `need`'s cores.
   */
  readonly planner?: () => Planner | undefined
  /** Start a worker of size `size` the planner asked for: its id. */
  readonly spawn?: (size: string) => string
  /** Workers the planner let go, by id. */
  readonly left?: (ids: readonly string[]) => void
  /** Workers asked and not joined the planner let go, by id: its adapter stops them (`leftRunning` the ones it cannot). */
  readonly cancel?: (ids: readonly string[]) => void
  /** The platform a task naming none runs on (`homeOf`). */
  readonly home?: string | undefined
  /** The place a task's workers are of, as their sizes' `platform` names it: absent, the task's platform or `home`. */
  readonly placeOf?: (node: TaskNode) => string | undefined
  /** A joined worker's place, by its size and the platform it reported: absent, the platform. */
  readonly joinedPlace?: (
    size: string | undefined,
    platform: string | undefined,
  ) => string | undefined
  /** No task began or ended for `stallMs`: what the run waits on, one line a task. */
  readonly stalled?: (waiting: string) => void
  /** A fault the run works around (a message the relay would not take); default stderr. */
  readonly warn?: (message: string) => void
  /** A line the run says that is no fault: a wait (`ExecutorContext.status`). */
  readonly status?: (message: string) => void
  /** An adapter starts the run's workers; without one they join when someone starts them. */
  readonly adapter?: boolean
  /** Default `STALL_MS`. */
  readonly stallMs?: number
}

/**
 * Lent tokens are asked again this long before they end: inside the
 * window a remote exchanges a new one (turboCache's is five minutes).
 */
const RELEND_MS = 4 * 60_000
/**
 * A lent token already inside that window is lent again no sooner: one
 * lent as it ended relent at once, in a loop (vx-cache, 2026-10-25).
 */
const RELEND_FLOOR_MS = 30_000

const NO_REMOTE =
  'this run has no remote cache, and workers hand files back only through one: declare a cache plugin, such as vxCache(), in .vx/workspace.ts'

/** Off CI a machine reads the remote and writes none, a worker too. */
const readsOnly = (label: string): string =>
  `${label} may only read the remote cache, and workers hand files back through it: start each worker with CI set, or with VX_CACHE_POLICY=local:rw,remote:rw`

/**
 * A batch's orders past this go in another: the relay takes a body of
 * 1 MiB at most, and sealing it grows it by a third.
 */
const BATCH_BYTES = 512 * 1024
/** The most a worker's bookings may add up to, in its cores, when tasks use less than their history. */
const OVERBOOK = 1.5
/** Failed starts the run replaces before it calls its setup broken. */
const RESTARTS = 3
/**
 * Workers lost under one task before it fails. A loss is the relay's silence
 * or a worker's job ending, which says nothing of the task: a run whose every
 * task passed failed on two workers the relay lost at once (M 2026-11-27: "If
 * all tasks passed but workers failed, this is not a failed DD"). Bounded, so
 * a task that kills each worker it runs on does not start workers without end.
 */
const LOST_LIMIT = 4

/** `orders` in runs of at most `max` bytes of JSON; one bigger goes alone. */
function parts<T extends { bytes: number }>(orders: readonly T[], max: number): T[][] {
  const out: T[][] = []
  let part: T[] = []
  let bytes = 0
  for (const o of orders) {
    const size = o.bytes
    if (part.length > 0 && bytes + size > max) {
      out.push(part)
      part = []
      bytes = 0
    }
    part.push(o)
    bytes += size
  }
  if (part.length > 0) out.push(part)
  return out
}

/** `items` in runs of at most `max` bytes of JSON. */
function chunks<T>(items: readonly T[], max: number): T[][] {
  const out: T[][] = []
  let piece: T[] = []
  let bytes = 0
  for (const item of items) {
    const size = bytesOf(item) + 1
    if (piece.length > 0 && bytes + size > max) {
      out.push(piece)
      piece = []
      bytes = 0
    }
    piece.push(item)
    bytes += size
  }
  if (piece.length > 0) out.push(piece)
  return out
}

/** The files a person wrote in a task's output folder while a worker ran it, by absolute path. */
type Typed = Map<string, { bytes: Buffer; mode: number }>

/** Past this a kept output is told by its size alone: nobody types there. */
const KEPT_BYTES = 1024 * 1024

const heldAs = (bytes: Buffer): string =>
  bytes.length > KEPT_BYTES ? `size ${bytes.length}` : `hash ${Bun.hash(bytes)}`

/** git's name for a file of `bytes`, in the object format its names of `length` are. */
const blobId = (bytes: Buffer, length: number): string =>
  new Bun.CryptoHasher(length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex')

/** The most of a file one `start` message carries, before base64. */
const START_BYTES = 256 * 1024

/** `files` (absolute) as this disk holds them, for the worker whose command starts from them. */
async function startFiles(root: string, files: readonly string[]): Promise<StartFile[]> {
  const out: StartFile[] = []
  for (const abs of files) {
    const file = path.relative(root, abs)
    const st = await lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined
      throw err
    })
    if (st?.isSymbolicLink() === true) {
      out.push({ file, as: 'link', bytes: Buffer.from(await readlink(abs)).toString('base64') })
      continue
    }
    if (st?.isFile() !== true) {
      out.push({ file, as: 'gone' })
      continue
    }
    const as = (st.mode & 0o100) === 0 ? 'file' : 'exec'
    const bytes = await readFile(abs)
    for (let at = 0; at === 0 || at < bytes.length; at += START_BYTES)
      out.push({ file, as, bytes: bytes.subarray(at, at + START_BYTES).toString('base64') })
  }
  return out
}

/** A task's end when its run stopped it before it began anywhere. */
const stopped = (): ExecuteResult => result({ exitCode: 130, signal: 'SIGTERM', durationMs: 0 }, [])

export class Orchestrator extends RunReport<Worker> {
  /** The run tree's files, workspace-relative, listed when a task first asks. */
  private inTree?: Promise<Tree | undefined>
  /** Waiting tasks, by id. */
  private readonly waiting = new Map<string, Job>()
  /** Handed by core and not yet waiting: held for a machine as the waiting are. */
  private readonly handed = new Set<string>()
  /** Where a worker saved each task it ran: its cache key or its run key. */
  private readonly savedAs = new Map<string, string>()
  /** The worker each task last ran on, which its retry goes elsewhere than. */
  private readonly ranOn = new Map<string, string>()
  /** Tasks whose files come to this disk before a dependant is keyed: not remote-only, deferred or trailing. */
  private readonly homes = new Set<string>()
  /** Keys the run's requests named for their dependencies. */
  private readonly upstreamKeys = new Map<string, string>()
  /** Where each task last ran and its times around its command, for the run's graph. */
  private readonly ranAs = new Map<string, { worker: Worker; restoreMs: number; saveMs: number }>()
  /** How many times each task was sent: its run key is one per send. */
  private readonly sent = new Map<string, number>()
  private readonly keys: string
  /** Each hit's key, once on a remote a worker reads (`TaskArtifacts.share`). */
  private readonly shared = new Map<string, Promise<boolean>>()
  /** The run's own key a hit went up under where the policy writes no remote (`TaskArtifacts.shareAs`). */
  private readonly sharedAs = new Map<string, string>()
  /** The copy of each key the run took, this machine's or its worker's (`DepOrder.copy`). */
  private readonly copies = new Map<string, string>()
  /** No remote: the machines share one store, whose copy each one's save replaces, so no copy is asked by name. */
  private oneStore = false
  /** `readsOnly` was said. */
  private saidReadsOnly = false
  /** Keys a worker could not read, sent again over the remotes' copy: once each, whether one reached a remote. */
  private readonly resent = new Map<string, Promise<boolean>>()
  /** Tasks whose files are still coming to this machine after they ended (`trail`); settled, never rejected. */
  private readonly homing = new Map<string, Promise<void>>()
  /** A long result's lists, by worker and task, until its `end` comes. */
  private readonly parts = new Map<string, Partial<Record<PartList, unknown[]>>>()
  /** The pump at the next planned start (`Placing.next`). */
  private due: { at: number; timer: ReturnType<typeof setTimeout> } | undefined
  /** The planner the run's events reach (`planner`). */
  private bound: Planner | undefined
  /** Of `cancelled`, those that joined anyway and were told to exit. */
  private readonly turnedAway = new Set<string>()
  /** Let go before they joined, and left running by their adapter (`leftRunning`): no plan lets them go again. */
  private readonly unstoppable = new Set<string>()
  /** A failed start was given another worker (`failed`). */
  private restarts = 0
  /**
   * Each uncached task a worker ran, by the workers its files are on: no
   * cache carries them, so a worker that takes a dependant makes its own copy
   * first (`copy`), once.
   */
  private readonly kept = new Map<string, Kept>()
  /** When core first handed over each task: a retry comes as a new job. */
  private readonly firstAt = new Map<string, number>()
  /** The tasks core's probe found in no cache (`demand`): a worker uploads theirs asking nothing first. */
  missed: ReadonlySet<string> = new Set()
  private pumping = false
  private joined = 0
  /**
   * Each size as its first worker to join had it. A size that says 16 cores
   * on a 4-core runner is no bigger than 4: a task that filled a 4-core
   * worker waited for a bigger one, and the run asked that size again and
   * again for good (2026-11-23).
   */
  private readonly sizeHas = new Map<string, { cores: number; memory: number }>()
  /** The run in time, for `--profile` (`profile`). */
  readonly trace = new Trace()
  /** When a task last began, ended or faulted, or the run last said it waits. */
  private movedAt = performance.now()
  /** Says once that the run waits for a worker to join (`enqueue`). */
  private sayWait: ReturnType<typeof setTimeout> | undefined
  private readonly stop = new AbortController()
  private readonly loop: Promise<void>
  private readonly realRoot: string
  /** What workers read the cache under, asked once and again before its lent tokens end. */
  private facts: Promise<CacheFacts> | undefined
  private relend: ReturnType<typeof setTimeout> | undefined
  /** The plugins any of the run's lends lent a token. */
  private readonly lenders = new Set<string>()
  private past?: (file: string) => string | undefined
  /** Each task with a dependency --exclude-dependencies left out that makes files, and that one. */
  private leftOut?: {
    readonly nodes: ReadonlyMap<string, TaskNode>
    readonly by: readonly (readonly [string, string])[]
  }
  /** What each task's run removed under its outputs, for the workers that lay its entry. */
  private readonly removedBy = new Map<string, string[]>()
  /** The same for the folders it changed there. */
  private readonly foldersBy = new Map<string, FolderChange[]>()
  /** Each graph's upstreams as orders name them (`dep`). */
  private readonly deps = new WeakMap<ReadonlyMap<string, TaskNode>, Map<string, DepPlace | null>>()
  /** `made`'s answers, once per graph. */
  private readonly outs = new WeakMap<ReadonlyMap<string, TaskNode>, Map<string, DepFiles | null>>()
  /** What each uncached task left, a digest by worker (`WiredResult.laid`). */
  private readonly laid = new Map<string, Map<string, string>>()
  private readonly readFiles = new WeakMap<
    ReadonlyMap<string, TaskNode>,
    Map<string, KeyedFiles[]>
  >()
  /** What each graph's tasks declare (`declared`). */
  private readonly declares = new WeakMap<
    ReadonlyMap<string, TaskNode>,
    Map<string, TaskFiles | null>
  >()
  /** Each graph's dependants of each task, walked once (`skipped`). */
  private readonly dependants = new WeakMap<ReadonlyMap<string, TaskNode>, Map<string, string[]>>()

  constructor(private readonly o: OrchestratorOptions) {
    super()
    this.keys = o.keys ?? crypto.randomUUID()
    // A root that is gone fails the run's own reads first.
    this.realRoot = (() => {
      try {
        return realpathSync(o.root)
        // quiet: a root that is gone fails the run's own reads first
      } catch {
        return o.root
      }
    })()
    this.loop = this.listen()
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    if (this.lost !== undefined) throw new Error(this.lost)
    this.handed.add(req.taskId)
    clearTimeout(this.retrying.get(req.taskId))
    this.retrying.delete(req.taskId)
    // Asked before a worker joins: a run with no remote says so while no task ran.
    // quiet: a worker that joins asks again, and says what failed
    this.cache().catch(() => {})
    try {
      return await this.take(req)
    } finally {
      this.handed.delete(req.taskId)
    }
  }

  private async take(asked: ExecuteRequest): Promise<ExecuteResult> {
    const calledAt = performance.now()
    // Past this millisecond: core's own writes before it are dated within it.
    const takenAt = diskNow(this.o.root) + 1
    let req = asked
    // Walked once here, for every later read: walked again on the way in,
    // sharing, placing and sending, a run of 8000 tasks spent 17 s of this
    // machine's CPU on it (2026-11-05).
    const nodes = this.o.nodes()
    const up = upstream(nodes, req.taskId)
    // A worker runs a task in its project's directory of the run's tree: a
    // project with no tracked file is not there, and every worker
    // failed to spawn it, exit 127 (2026-11-07).
    const dir = path.relative(this.o.root, req.cwd)
    if (dir !== '' && !dir.startsWith('..')) {
      this.inTree ??= listTree(this.o.root, this.o.tree)
      const tree = await this.inTree
      if (tree !== undefined && !holds(tree, dir))
        throw new UserError(
          `${req.taskId} runs in ${dir}, where git tracks no file, so no worker has it: git add its project (and commit it for workers on CI)`,
        )
      // Nor a project in a submodule: the tree holds its gitlink alone, and a
      // worker ran the task in an empty directory, green on no sources.
      const link = tree?.links.find((l) => dir === l || dir.startsWith(`${l}/`))
      if (link !== undefined)
        throw new UserError(
          `${req.taskId} runs in ${dir}, in submodule ${link}, whose files workers do not check out, so no worker has it`,
        )
    }
    // Listed once for the run: asked of each task's closure, it was walked twice.
    if (nodes !== undefined && nodes !== this.leftOut?.nodes)
      this.leftOut = {
        nodes,
        by: [...nodes.values()].flatMap((n) => {
          const left = n.excludedMakers?.[0]
          return left === undefined ? [] : [[n.id, left] as const]
        }),
      }
    for (const [t, left] of this.leftOut?.by ?? []) {
      if (t === req.taskId || up.has(t))
        throw new UserError(
          `${t} depends on ${left}, which --exclude-dependencies left out, so no worker has its files: run it without the flag, or without dte`,
        )
    }
    // An uncached task's inputs are in its dependants' keys: one no worker has
    // gave a result built without it, saved under them.
    if (req.inputs === undefined && req.describeInputs !== undefined)
      req = { ...req, inputs: await req.describeInputs() }
    let lacks: string | undefined
    const starts =
      req.editedOutputs === undefined ? [] : await startFiles(this.o.root, req.editedOutputs)
    // A worker runs the run's tree: a file its key includes that the tree
    // lacks (untracked) is not there, and the output it saved under that
    // key was a stale hit for the next run (2026-10-24).
    const { inputs } = req
    if (inputs !== undefined && inputs.files.length > 0) {
      this.inTree ??= listTree(this.o.root, this.o.tree)
      const tree = await this.inTree
      // A dependency's output is there before the task runs: a cached one's
      // restored, an uncached one's left where it ran, which its dependants
      // follow. A key that reads an upstream's bytes (`inputs.tasks` leaving
      // it out) was refused (2026-10-25), an uncached one's too (2026-11-10).
      let restored: ((file: string) => boolean)[] | undefined
      const made = (file: string): boolean =>
        (restored ??= [...up].flatMap((id) => {
          const n = nodes?.get(id)
          const outs = n?.config.outputs
          return n === undefined || outs === undefined
            ? []
            : [
                namesPastLinks(this.o.root, path.relative(this.o.root, n.projectDir), {
                  files: outs.files,
                  workspaceFiles: outs.workspaceFiles ?? [],
                }),
              ]
        })).some((m) => m(file))
      // One named through a linked folder: git lists it where it lies.
      this.past ??= pastLinks(this.o.root)
      const past = this.past
      const oidOf = (file: string): string | undefined => {
        const has = tree?.files.get(file)
        if (has !== undefined) return has
        const real = past(file)
        return real === undefined ? undefined : tree?.files.get(real)
      }
      const comes = (file: string): boolean => {
        if (made(file)) return true
        const real = past(file)
        return real !== undefined && made(real)
      }
      const stray =
        tree === undefined
          ? undefined
          : inputs.files.find(
              (f) =>
                oidOf(f.path) === undefined &&
                !comes(f.path) &&
                // Gone from this disk: each worker lays it from git's blob, or
                // starts without it too.
                req.committedOutputs?.has(path.join(this.o.root, f.path)) !== true &&
                req.editedOutputs?.includes(path.join(this.o.root, f.path)) !== true,
            )
      if (stray !== undefined) {
        // A committed submodule's files are not the tree's: its gitlink is.
        const link = tree?.links.find((l) => stray.path.startsWith(`${l}/`))
        throw new UserError(
          link === undefined
            ? `${req.taskId} keys ${stray.path}, which git does not track, so no worker has it: git add it (and commit it for workers on CI), or leave it out of the task's inputs`
            : `${req.taskId} keys ${stray.path}, in submodule ${link}, whose files workers do not check out: leave it out of the task's inputs`,
        )
      }
      // An older run's file in a folder its task keeps (`outputs.clean: false`):
      // no worker has it, so what this one reads there is not what its key names.
      lacks = tree === undefined ? undefined : this.older(inputs.files, tree, up)
      if (lacks !== undefined) req = { ...req, unsaved: true }
      // A worker runs the commit's bytes and modes (`unfilter`): a file on
      // disk otherwise (CRLF a git filter wrote, an expanded ident, an LFS
      // file's content) is not what it builds on, and the output saved
      // under the key of this disk's bytes was a stale hit (2026-11-08).
      // A committed file under the task's own outputs is keyed by its index
      // OID (core, #5570): its build rewrites it on disk, and the commit's
      // bytes are what the key and the worker both see.
      let mine: ((file: string) => boolean) | null | undefined
      const own = (file: string): boolean => {
        if (mine === undefined) {
          const n = nodes?.get(req.taskId)
          const outs = n?.config.outputs
          mine =
            n === undefined || outs === undefined
              ? null
              : names(path.relative(this.o.root, n.projectDir), {
                  files: outs.files,
                  workspaceFiles: outs.workspaceFiles ?? [],
                })
        }
        return mine !== null && mine(file)
      }
      // A file its key read through a link is held to the commit's too. One outside the workspace or
      // installed is the machine's, as the tools are.
      if (tree !== undefined)
        for (const link of inputs.files)
          for (const f of link.behind ?? []) {
            if (f.path.startsWith('../') || /(^|\/)node_modules\//.test(f.path)) continue
            const has = tree.files.get(f.path)
            if (made(f.path) || own(f.path) || (has !== undefined && (f.digest ?? has) === has))
              continue
            throw new UserError(
              has === undefined
                ? `${req.taskId} keys ${f.path} through ${link.path}, and git does not track it, so no worker has it: git add it (and commit it for workers on CI), or leave the link out of the task's inputs`
                : `${req.taskId} keys ${f.path} through ${link.path}, and it is on disk other than the commit workers check out holds it: commit it, or run the task without dte`,
            )
          }
      const off =
        tree === undefined
          ? undefined
          : inputs.files.find((f) => {
              const has = oidOf(f.path)
              return has !== undefined && has !== f.digest && !comes(f.path) && !own(f.path)
            })
      if (off !== undefined)
        throw new UserError(
          `${req.taskId} keys ${off.path}, which is on disk other than the commit workers check out holds it (a git filter's text, eol, ident or LFS bytes, or core.autocrlf): leave it out of the task's inputs, or run the task without dte`,
        )
    }
    for (const u of req.inputs?.upstream ?? []) this.upstreamKeys.set(u.taskId, u.hash)
    await this.share(up, nodes)
    // The run was lost while this one waited above: no worker will take it.
    if (this.lost !== undefined) throw new Error(this.lost)
    return new Promise((resolve, reject) => {
      const need = this.o.need(req.taskId)
      if (!this.firstAt.has(req.taskId)) this.firstAt.set(req.taskId, performance.now())
      const job: Job = {
        req,
        ...(nodes?.has(req.taskId) === true ? { up } : {}),
        need: { ...need, platform: req.platform ?? this.o.home },
        queuedAt: performance.now(),
        calledAt,
        takenAt,
        ...(starts.length === 0 ? {} : { starts }),
        ...(req.keepOutputs === true ? { kept: this.keptAs(req, nodes, takenAt) } : {}),
        ...(lacks === undefined ? {} : { lacks }),
        // Failed or stopped, it hands over none of its dependants: the plan
        // asked a worker for them, idle on arrival.
        resolve: (r) => {
          if (r.exitCode !== 0 || r.outputsMissing !== undefined) this.over(req.taskId)
          resolve(r)
        },
        reject: (err) => {
          this.retrying.delete(req.taskId)
          this.skipped(req.taskId)
          reject(err)
        },
      }
      // A retry runs elsewhere: the worker, or what ran beside it, may be the flake.
      const last = (req.attempt ?? 1) > 1 ? this.ranOn.get(req.taskId) : undefined
      if (last !== undefined) job.avoid = last
      this.handed.delete(req.taskId)
      // A signal aborted already fires no `abort`.
      if (req.signal?.aborted === true) {
        // A retry kept in the plan until now.
        this.bound?.drop(req.taskId, this.clock())
        return job.resolve(stopped())
      }
      req.signal?.addEventListener('abort', () => this.abort(job), { once: true })
      this.enqueue([job])
      this.pumpSoon()
    })
  }

  /** The first of `files` that lies here from an earlier run: git does not track it, and what this run's tasks laid lacks it. */
  private older(
    files: readonly { readonly path: string }[],
    tree: Tree,
    up: ReadonlySet<string>,
  ): string | undefined {
    const { artifacts, root } = this.o
    if (artifacts.laid === undefined) return undefined
    const nodes = this.o.nodes()
    let makers: { n: TaskNode; theirs: (file: string) => boolean }[] | undefined
    return files.find(({ path: file }) => {
      if (tree.files.has(file)) return false
      makers ??= [...up].flatMap((id) => {
        const n = nodes?.get(id)
        const outs = n?.config.outputs
        if (n === undefined || outs === undefined) return []
        const { files: own, workspaceFiles = [] } = outs
        const at = path.relative(root, n.projectDir)
        return [{ n, theirs: names(at, { files: own, workspaceFiles }) }]
      })
      const by = makers.filter((m) => m.theirs(file))
      return by.length > 0 && by.every((m) => artifacts.laid!(m.n, path.join(root, file)) === false)
    })?.path
  }

  /** The failed tasks core may hand over again, each with the timer that gives up on it. */
  private readonly retrying = new Map<string, ReturnType<typeof setTimeout> | undefined>()

  /**
   * `id` failed and core has its result: its retry comes at once or not at
   * all. Until then it stays in the plan with its dependants: its worker,
   * idle for that moment, was sent home and the retry waited for another.
   */
  private over(id: string): void {
    if (!this.retrying.has(id)) return this.skipped(id)
    const timer = setTimeout(() => {
      this.retrying.delete(id)
      if (this.ended) return
      this.bound?.drop(id, this.clock())
      this.skipped(id)
      this.pumpSoon()
    }, RETRY_GAP_MS)
    timer.unref()
    this.retrying.set(id, timer)
  }

  /**
   * `id` failed or stopped: core skips its dependants, so the plan counts
   * them no more. A retry of `id`, or a dependant core hands over after
   * all, is queued again (`enqueue`).
   */
  private skipped(id: string): void {
    const p = this.bound
    const nodes = this.o.nodes()
    if (p === undefined || nodes === undefined) return
    const down = this.down(nodes)
    const now = this.clock()
    const seen = new Set<string>()
    const stack = [...(down.get(id) ?? [])]
    while (stack.length > 0) {
      const t = stack.pop()!
      if (seen.has(t)) continue
      seen.add(t)
      if (this.waiting.has(t) || this.handed.has(t) || this.where(t) !== undefined) continue
      p.drop(t, now)
      stack.push(...(down.get(t) ?? []))
    }
  }

  /** Each task's dependants. */
  private down(nodes: ReadonlyMap<string, TaskNode>): Map<string, string[]> {
    let down = this.dependants.get(nodes)
    if (down === undefined) {
      down = new Map()
      for (const [t, n] of nodes)
        for (const d of n.deps) {
          const list = down.get(d)
          if (list === undefined) down.set(d, [t])
          else list.push(t)
        }
      this.dependants.set(nodes, down)
    }
    return down
  }

  /** Whether a task of the run depends on `id`, itself or through a group. */
  private hasReader(id: string, nodes: ReadonlyMap<string, TaskNode> | undefined): boolean {
    if (nodes === undefined) return true
    const down = this.down(nodes)
    const seen = new Set<string>()
    const stack = [...(down.get(id) ?? [])]
    while (stack.length > 0) {
      const t = stack.pop()!
      if (seen.has(t)) continue
      seen.add(t)
      if (nodes.get(t)?.config.exec?.command !== undefined) return true
      stack.push(...(down.get(t) ?? []))
    }
    return false
  }

  /** A task to come, after `id`, may read its files: one of its dependants has not ended. A group passes it on. */
  private read(id: string, p: Planner, nodes: ReadonlyMap<string, TaskNode> | undefined): boolean {
    if (nodes === undefined) return true
    const down = this.down(nodes)
    const seen = new Set<string>()
    const stack = [...(down.get(id) ?? [])]
    while (stack.length > 0) {
      const t = stack.pop()!
      if (seen.has(t)) continue
      seen.add(t)
      if (
        (p.has(t) ? !p.ended(t) : nodes.get(t)?.config.exec?.command !== undefined) &&
        needed(nodes, t, this.o).has(id)
      )
        return true
      stack.push(...(down.get(t) ?? []))
    }
    return false
  }

  /** The run's cache facts; once they end, every worker is sent them again before then. */
  private cache(): Promise<CacheFacts> {
    this.facts ??= this.lend(undefined)
    return this.facts
  }

  /**
   * The run's cache facts, asked now. A remote whose lend failed this time
   * (core lends it nothing) keeps the token `held` lent it until that ends,
   * and is asked again `RELEND_FLOOR_MS` on: sent without it, workers lost
   * the remote while its token held, and for the rest of the run when it
   * was the one remote whose token ends (no relend came again).
   */
  private lend(held: CacheFacts | undefined): Promise<CacheFacts> {
    let short = false
    const asked = this.o.cacheFacts().then((fresh) => {
      for (const p of Object.keys(fresh.lent)) this.lenders.add(p)
      short = [...this.lenders].some((p) => !(p in fresh.lent))
      const live =
        held !== undefined && (held.expiresAt === undefined || held.expiresAt > Date.now())
      if (!short || !live) return fresh
      const lent = { ...fresh.lent }
      for (const [p, t] of Object.entries(held.lent)) if (!(p in lent)) lent[p] = t
      const expiresAt = Math.min(fresh.expiresAt ?? Infinity, held.expiresAt ?? Infinity)
      return { ...fresh, lent, ...(expiresAt === Infinity ? {} : { expiresAt }) }
    })
    void asked.then(
      (f) => {
        // Said before a worker is waited for: the run found out at its end,
        // once per task, with every task run.
        this.oneStore = f.remote === false
        if (held === undefined && this.oneStore) this.warn(NO_REMOTE)
        if ((f.expiresAt === undefined && !short) || this.ended) return
        const left = (f.expiresAt ?? Infinity) - Date.now()
        this.relend = setTimeout(
          () => {
            const next = this.lend(f)
            this.facts = next
            void next.then(
              (cache) => {
                if (JSON.stringify(cache) === JSON.stringify(f)) return
                for (const a of this.workers.values()) this.post(a, { type: 'cache', cache })
              },
              // quiet: the workers keep what they hold, and the next ask asks again
              () => {},
            )
          },
          short ? RELEND_FLOOR_MS : left > RELEND_MS ? left - RELEND_MS : RELEND_FLOOR_MS,
        )
        this.relend.unref()
      },
      () => {
        if (this.facts === asked) this.facts = undefined
      },
    )
    return asked
  }

  /** Why an entry is not here, once, as the first is missed: the run found out at its end, every task run. */
  private sayReadsOnly(head: WiredResult, label: string): void {
    if (head.unwritten !== true || this.oneStore || this.saidReadsOnly) return
    this.saidReadsOnly = true
    this.warn(readsOnly(label))
  }

  async close(): Promise<void> {
    clearTimeout(this.relend)
    clearTimeout(this.sayWait)
    if (this.due !== undefined) clearTimeout(this.due.timer)
    this.ended = true
    this.endedAt = performance.now()
    this.stop.abort()
    await this.loop
    await this.o.me.leave()
    for (const a of this.workers.values()) this.trace.left(a.label, 'stopped', this.endedAt)
  }

  /** The run's trace events (`TaskExecutor.profile`), once it had workers. */
  profile(): Record<string, unknown>[] {
    if (this.spawnedAt.size + this.workers.size + this.gone.length === 0) return []
    return this.trace.events(this.ended ? this.endedAt : performance.now())
  }

  /**
   * The sizes on offer and the workers asked or joined (`Distribution.graph`):
   * `startupHist` is each size's warm-up as history knew it before the run.
   */
  graph(
    sizes: readonly Size[],
    hist: (size: string) => {
      startupMs?: number | undefined
      joinSpreadMs?: number | undefined
      pace?: number | undefined
      paceSpread?: number | undefined
    },
    tasks: ReadonlyMap<string, Omit<DistributionGraphTask, 'worker' | 'restoreMs' | 'saveMs'>>,
    host: string,
  ): DistributionGraph {
    const index = new Map(sizes.map((s, i) => [s.name, i]))
    const joined = [...this.workers.values(), ...this.gone].sort((a, b) => a.joinedAt - b.joinedAt)
    // The first of each spawn id to join is the one asked; one back after it
    // left joined on its own, its warm-up not a start's.
    const first = new Map<string, Worker>()
    for (const a of joined)
      if (a.spawnId !== undefined && !first.has(a.spawnId)) first.set(a.spawnId, a)
    const warmUps = new Map<string, number[]>()
    for (const a of first.values())
      if (a.declared !== undefined && a.warmUpMs !== undefined)
        (
          warmUps.get(a.declared.size) ?? warmUps.set(a.declared.size, []).get(a.declared.size)!
        ).push(a.warmUpMs)
    const workers: DistributionGraph['workers'][number][] = []
    const row = new Map<Worker, number>()
    for (const [id, { at, declared }] of this.spawnedAt) {
      const a = first.get(id)
      if (a !== undefined) row.set(a, workers.length)
      workers.push({
        size: index.get(declared.size) ?? null,
        askedAt: at,
        joinedAt: a?.joinedAt ?? null,
        lostAt: a?.lostAt ?? null,
      })
    }
    for (const a of joined)
      if (a.spawnId === undefined || first.get(a.spawnId) !== a) {
        row.set(a, workers.length)
        workers.push({
          size: a.declared === undefined ? null : (index.get(a.declared.size) ?? null),
          askedAt: null,
          joinedAt: a.joinedAt,
          lostAt: a.lostAt ?? null,
        })
      }
    const out: Record<string, DistributionGraphTask> = {}
    for (const [id, t] of tasks) out[id] = { ...t }
    for (const [id, r] of this.ranAs) {
      const w = row.get(r.worker)
      out[id] = {
        ...out[id],
        ...(w === undefined ? {} : { worker: w }),
        restoreMs: r.restoreMs,
        saveMs: r.saveMs,
      }
    }
    return {
      // A size with no max has no cap: neither has the run.
      max: sizes.some((s) => !Number.isFinite(s.max)) ? null : sizes.reduce((n, s) => n + s.max, 0),
      sizes: sizes.map((s) => {
        const real = warmUps.get(s.name)
        const h = hist(s.name)
        return {
          cores: s.cpu,
          memoryBytes: s.memory,
          max: Number.isFinite(s.max) ? s.max : null,
          platform: s.platform ?? host,
          startupHistMs: h.startupMs ?? null,
          startupRealMs: real === undefined ? null : real.reduce((x, y) => x + y, 0) / real.length,
          joinSpreadMs: h.joinSpreadMs ?? null,
          pace: h.pace ?? null,
          paceSpread: h.paceSpread ?? null,
        }
      }),
      workers,
      tasks: out,
    }
  }

  /** The servers no task left in the run uses: only a copy still starts one. */
  private readonly unused = new Set<string>()

  /** No task left in the run uses server `task`: each worker that started it stops it. */
  unneeded(task: string): void {
    this.unused.add(task)
    this.stopServers()
  }

  /**
   * Stops each `unused` server where no copy uses it: said over once,
   * one a later copy started stayed up, its cores booked, until the run ended.
   */
  private stopServers(): void {
    for (const task of this.unused)
      for (const a of this.workers.values()) {
        const base = a.serving.get(task)
        if (base === undefined || this.copying(a, task)) continue
        a.serving.delete(task)
        a.usedCores -= base
        this.post(a, { type: 'unserve', task })
      }
  }

  /**
   * Whether a copy on `a` uses `server`, or one to come does that stands on
   * a copy made there: stopped between a migration and the seed after it,
   * the server came back empty.
   */
  private copying(a: Worker, server: string): boolean {
    const uses = (need: Need): boolean => need.servers?.some((sv) => sv.id === server) === true
    for (const job of a.busy.values()) if (uses(job.need)) return true
    const nodes = this.o.nodes()
    for (const id of this.waiting.keys()) {
      let made = false
      let lacks = false
      for (const d of needed(nodes, id, this.o)) {
        const k = this.kept.get(d)
        if (k === undefined || !uses(k.need)) continue
        if (k.workers.has(a.id)) made = true
        else if (k.dead === undefined && !k.failed.has(a.id)) lacks = true
      }
      if (made && lacks) return true
    }
    return false
  }

  private abort(job: Job): void {
    if (this.waiting.get(job.req.taskId) === job) {
      this.waiting.delete(job.req.taskId)
      this.bound?.drop(job.req.taskId, this.clock())
      job.resolve(stopped())
    } else if (job.worker !== undefined) {
      const a = this.workers.get(job.worker)
      if (a !== undefined) this.post(a, { type: 'cancel', task: job.req.taskId })
    }
  }

  /** Tasks core starts in one tick go out as one batch. */
  private pumpSoon(): void {
    if (this.pumping) return
    this.pumping = true
    setImmediate(() => {
      this.pumping = false
      this.pump()
    })
  }

  /**
   * History changed (`need`, `tail`): the waiting book and rank by it. On
   * CI the default branch's timings land a moment after the roots joined
   * the queue, each booked as unmeasured and ranked as an unknown task:
   * shards ready later went first, and test.wire waited 129 s (2026-11-07).
   */
  rerank(): void {
    for (const [id, job] of this.waiting)
      job.need = { ...this.o.need(id), platform: job.need.platform }
    this.bound?.learn()
    this.pumpSoon()
  }

  /** `jobs` wait to be placed: new, or back to run again. */
  private enqueue(jobs: readonly Job[]): void {
    for (const j of jobs) {
      const why = this.unserved(j.need.platform)
      if (why !== undefined) {
        j.reject(new Error(why))
        this.bound?.drop(j.req.taskId, this.clock())
        continue
      }
      this.waiting.set(j.req.taskId, j)
      this.bound?.again(j.req.taskId, j.need.platform)
    }
    if (jobs.length > 0) this.waited = true
    // With no adapter, no worker comes until someone starts one: a pipe sat
    // silent and the footer said this machine's pool (2026-11-23).
    if (jobs.length > 0 && this.o.adapter !== true && this.sayWait === undefined) {
      this.sayWait = setTimeout(() => {
        if (!this.ended && this.workers.size + this.gone.length === 0)
          (this.o.status ?? this.o.warn ?? ((l) => ui.say('info', l)))(
            `[vx] waiting for a worker to join run ${this.o.run} on the relay…`,
          )
      }, SAY_WAIT_MS)
      this.sayWait.unref()
    }
  }

  /** The run's clock for the planner: ms since it began. */
  private clock(): number {
    return performance.now() - this.startedAt
  }

  /**
   * The planner, told what happened before it was made: workers asked or
   * joined, and the tasks already handed over.
   */
  private planner(): Planner | undefined {
    const p = this.o.planner === undefined ? this.joinedOnly() : this.o.planner()
    if (p === undefined || p === this.bound) return p
    this.bound = p
    const t = this.clock()
    for (const [id, { declared }] of this.spawnedAt)
      if (!this.cancelled.has(id) && !this.unstarted.has(id))
        p.adopt(id, declared.size, placeOf(declared), declared.cpu, t)
    for (const a of this.workers.values()) this.adopted(p, a, t)
    for (const id of this.waiting.keys()) p.ready(id)
    return p
  }

  private own: Planner | undefined

  /** The planner of a run with no `planner`: the workers that join, every task expected. */
  private joinedOnly(): Planner | undefined {
    if (this.own !== undefined) return this.own
    const nodes = this.o.nodes()
    if (nodes === undefined) return undefined
    return (this.own = new Planner({
      nodes,
      platform: (n) => n.platform ?? this.o.home ?? '',
      sizes: [],
      known: (id) => {
        const c = this.o.need(id).cores
        return { ms: undefined, cores: Number.isFinite(c) ? c : undefined }
      },
      expected: new Set(nodes.keys()),
    }))
  }

  /** Worker `a` joined: the planner counts it, of its size, else of its platform. */
  private adopted(p: Planner, a: Worker, t: number): void {
    p.adopt(a.label, a.declared?.size, a.platform ?? this.o.home ?? '', a.cores, t)
    p.joined(a.label, t)
  }

  private pump(): void {
    const p = this.planner()
    if (p === undefined) return
    // One that faulted takes no more tasks: its place is another's once its
    // last one ended. One started by hand is nobody's to replace.
    for (const a of [...this.workers.values()])
      if (a.faulty && a.busy.size === 0 && this.spawnedAt.has(a.label)) this.letGo(a)
    this.lacking.clear()
    this.cheapest.clear()
    const byId = this.waiting
    const nodes = this.o.nodes()
    const now = performance.now()
    // The worker each retry goes elsewhere than (`avoiding`).
    const avoids = new Map<string, string>()
    for (const [id, job] of [...byId]) {
      if (nodes?.has(id) === true) job.up ??= upstream(nodes, id)
      job.reads =
        this.kept.size === 0 ? [] : [...needed(nodes, id, this.o)].filter((d) => this.kept.has(d))
      const why = this.uncopied(job)
      if (why !== undefined) {
        // Said on its stream too: a row's frame is what the task wrote, and a
        // result's stderr alone left v0.0.666's release row a bare "failed
        // (exit 1)" when a lost worker's upstream failed being made again.
        job.req.onStderr(`${why}\n`)
        job.resolve(result({ exitCode: 1, durationMs: 0 }, [{ text: `${why}\n`, err: true }]))
        // It ended: the planner lets it go.
        byId.delete(id)
        p.drop(id, this.clock())
        continue
      }
      p.ready(id)
      const avoid = this.avoiding(job)
      if (avoid !== undefined) avoids.set(id, avoid)
    }
    const byLabel = new Map<string, Worker>()
    for (const a of this.workers.values()) byLabel.set(a.label, a)
    // A task that filled its worker goes only to a bigger one, while its platform has or may ask one.
    const roomier = (need: Need, cores: number, memory: number): boolean =>
      need.above === undefined ||
      (memory >= (need.above.least ?? 0) &&
        (cores > need.above.cores || memory > need.above.memory))
    // A size by what its workers of this run really have: declared 4 GB, they had 2 KB less, so a task
    // that filled one was planned on that size again, each worker of it asked and let go without end.
    const roomierSize = (need: Need, name: string, cores: number, memory: number): boolean => {
      const has = this.sizeHas.get(name)
      return roomier(need, has?.cores ?? cores, has?.memory ?? memory)
    }
    const biggers = new Map<string, boolean>()
    const online = new Map<string, number>()
    for (const { declared } of this.workers.values())
      if (declared !== undefined) online.set(declared.size, (online.get(declared.size) ?? 0) + 1)
    const bigger = (job: Job): boolean => {
      const { need } = job
      const reads = (job.reads ?? []).map((d) => this.kept.get(d)!)
      // A copy it needs is made on no worker more: none to come can take it.
      const dead = reads.some((k) => k.dead !== undefined)
      const avoid = avoids.get(job.req.taskId)
      const own =
        dead || avoid !== undefined || reads.some((k) => k.failed.size > 0) ? job.req.taskId : ''
      const key = `${own}\0${need.platform}\0${need.above!.cores}\0${need.above!.memory}\0${need.above!.least}`
      let b = biggers.get(key)
      if (b !== undefined) return b
      const mine = (platform: string | undefined): boolean =>
        need.platform === undefined || platform === need.platform
      b =
        (!dead &&
          p.sizes.some((z) => {
            const has = this.sizeHas.get(z.name)
            return (
              // One more of it may come: those online count below.
              z.max > (online.get(z.name) ?? 0) &&
              mine(z.platform) &&
              // None more is asked for its place (`spent`): a task that waited for it waited for good.
              !(z.platform !== undefined && this.spent.has(z.platform)) &&
              roomier(need, has?.cores ?? z.cores, has?.memory ?? z.memory)
            )
          })) ||
        [...this.workers.values()].some(
          (a) =>
            !a.faulty &&
            // The one a retry leaves takes it no more: waited for, no worker did (2026-12-25).
            a.id !== avoid &&
            this.copyMs(job, a) < Infinity &&
            mine(a.platform) &&
            roomier(need, a.cores, a.memory),
        ) ||
        (!dead &&
          [...this.spawnedAt].some(
            ([id, { declared }]) =>
              // one lost since it joined comes no more
              !byLabel.has(id) &&
              !this.gone.some((a) => a.label === id) &&
              !this.cancelled.has(id) &&
              !this.unstarted.has(id) &&
              mine(declared.place ?? declared.platform) &&
              roomier(
                need,
                this.sizeHas.get(declared.size)?.cores ?? declared.cpu,
                this.sizeHas.get(declared.size)?.memory ?? declared.memory,
              ),
          ))
      biggers.set(key, b)
      return b
    }
    /** Whether `job` may go to worker `a` at all: not the one its retry leaves, nor one it filled while a bigger may come. */
    const may = (job: Job, a: Worker): boolean =>
      takes(a, job) &&
      avoids.get(job.req.taskId) !== a.id &&
      // as declared: measured below that (its machine busy besides), no new one of its size has more
      (roomier(job.need, Math.max(a.cores, a.given), a.memory) || !bigger(job))
    const sizeOf = (name: string): PlannerSize | undefined => p.sizes.find((z) => z.name === name)
    /** When a task that waits for its files' worker has waited long enough for a copy elsewhere. */
    let due = Infinity
    const pending = new Map<Worker, { cores: number; memory: number; servers: Set<string> }>()
    // whether a task to come reads a kept task's files, once a pump
    const read = new Map<string, boolean>()
    const d = p.decide(this.clock(), (size) => this.o.spawn!(size.name), {
      on: (task, worker, at) => {
        const a = byLabel.get(worker)
        const job = byId.get(task)
        // Not handed over yet: what it needs is unknown, so any worker may take it once it is,
        // but one not joined only if no uncached upstream's files will pin it elsewhere.
        if (job === undefined)
          return a === undefined ? !at && !this.pinnedAhead(nodes, task) : !a.faulty
        // Not joined yet: it may wait for it, unless the files it reads are sooner had online.
        if (a === undefined) {
          // Its start failed and none is asked in its place: it never joins.
          if (this.unstarted.has(worker)) return false
          const declared = this.spawnedAt.get(worker)?.declared
          if (at || (declared !== undefined && !this.worthNew(job, sizeOf(declared.size), may)))
            return false
          return (
            declared === undefined ||
            roomierSize(job.need, declared.size, declared.cpu, declared.memory) ||
            !bigger(job)
          )
        }
        if (!may(job, a)) return false
        // It still holds an earlier attempt, cancelled and not yet answered:
        // it drops an order for a task it runs, and that attempt's end would
        // be taken as this one's.
        const held = a.busy.get(task)
        if (held !== undefined && held !== job) return false
        // A copy it needs failed there: it never runs there.
        if (this.copyMs(job, a) === Infinity) return false
        if (!at) return true
        const wait = this.copyWait(job, a, now, may)
        if (wait > 0) {
          if (wait < Infinity) due = Math.min(due, now + wait)
          return false
        }
        // A worker running nothing of the run takes any task: the memory its machine uses itself
        // is no task's. Held to all its memory, a task that filled its worker (booked a whole one)
        // never fit an idle one, and a failed-jobs rerun waited 25 min beside it on
        // @vzn/vx-migrate#test.bun.live (2026-12-08). `admit` keeps a pass to one such.
        if (a.busy.size === 0 && a.usedMemory === 0) return true
        return a.memory - this.used(a).memory >= Math.min(this.memoryOn(a, job.need), a.memory)
      },
      // A worker the CI has not started blocks no ask: no worker is promised, so each the plan needs is asked (2026-11-19).
      size: (task, size) => {
        if (this.spentSizes.has(size.name)) return false
        const job = byId.get(task)
        if (job === undefined) return !this.pinnedAhead(nodes, task)
        if (!this.worthNew(job, size, may)) return false
        const { need } = job
        return roomierSize(need, size.name, size.cores, size.memory) || !bigger(job)
      },
      // A server base a start brings is booked once on its worker: a worker it fills takes no more this pass.
      admit: (task, worker) => {
        const a = byLabel.get(worker)
        const job = byId.get(task)
        if (a === undefined || job === undefined) return true
        let p = pending.get(a)
        if (p === undefined) pending.set(a, (p = { cores: 0, memory: 0, servers: new Set() }))
        // Started this pass beside one already started there: their memory fits together.
        const m = Math.min(this.memoryOn(a, job.need, p.servers), a.memory)
        if (p.memory > 0 && p.memory + m > a.memory - this.used(a).memory) return false
        let base = 0
        for (const sv of job.need.servers ?? [])
          if (!a.serving.has(sv.id) && !p.servers.has(sv.id)) base += sv.cores
        const c = Math.min(this.booking(job.need).cores, a.cores) + base
        // One running no task takes its first whatever its servers use: they stay up, so waiting frees nothing.
        if ((base > 0 || p.servers.size > 0) && (a.busy.size > 0 || p.cores > 0)) {
          const load = this.used(a).cores + p.cores
          if (!(load < a.cores - 1e-9 && load + Math.min(c, a.cores) < a.cores + 1 - 1e-9))
            return false
        }
        p.cores += c
        p.memory += m
        for (const sv of job.need.servers ?? []) p.servers.add(sv.id)
        return true
      },
      // What it uses now: its tasks' measured use and what it books besides (`used`).
      load: (worker) => {
        const a = byLabel.get(worker)
        return a === undefined ? 0 : this.used(a).cores
      },
      // What its tasks use, as measured: their pace (`taskUse`).
      use: (worker) => {
        const a = byLabel.get(worker)
        return a === undefined ? undefined : this.taskUse(a)
      },
      // It holds files no cache has that a task to come reads. Any it holds kept main's small#3 idle 232 s for
      // test.bun.examples' files, which no task reads (2026-11-30).
      stay: (worker) => {
        const a = byLabel.get(worker)
        if (a === undefined) return false
        if (a.busy.size > 0) return true
        for (const [id, k] of this.kept) {
          // One of the workers that hold them stays, not each.
          if (this.holder(k) !== a) continue
          let r = read.get(id)
          if (r === undefined) read.set(id, (r = this.read(id, p, nodes)))
          if (r) return true
        }
        return false
      },
    })
    // the plan's end, said once a decide asks: each ask said 0 s (main a2c25b0, 2026-11-19)
    if (d.ask.length > 0) this.asked(d.ask.length, p.ids.length, p.measured(), d.end - this.clock())
    const batches = new Map<Worker, Job[]>()
    for (const [id, label] of d.start) {
      const job = byId.get(id)
      const a = byLabel.get(label)
      if (job === undefined || a === undefined) {
        p.again(id)
        continue
      }
      // Its own copy of each uncached upstream first; then it goes to
      // whichever worker holds them and has room.
      const lacks = this.lacks(job, a)
      if (lacks.length > 0) {
        p.again(id)
        for (const up of lacks) this.copy(a, up, this.kept.get(up)!, batches)
        continue
      }
      byId.delete(id)
      this.place(a, job, batches)
    }
    this.copyAhead(p, nodes, d.leave, batches)
    for (const [a, jobs] of batches) this.send(a, jobs)
    if (this.unused.size > 0) this.stopServers()
    // Idle workers no forecast task needs leave.
    const leave: string[] = []
    const unjoined: string[] = []
    for (const label of d.leave) {
      const a = byLabel.get(label)
      if (a !== undefined) {
        if (a.busy.size === 0) {
          this.letGo(a)
          leave.push(label)
        }
      } else if (this.spawnedAt.has(label)) unjoined.push(label)
    }
    if (leave.length > 0) this.o.left?.(leave)
    // Asked and not joined, its work gone: cancelled, for its adapter to stop.
    if (unjoined.length > 0) {
      const cancelled = this.release(unjoined)
      if (cancelled.length > 0) this.o.cancel?.(cancelled)
    }
    due = Math.min(due, d.due === Infinity ? Infinity : this.startedAt + d.due)
    this.wake(now, due === Infinity ? undefined : due)
  }

  /** `job` starts on `a`: its cores and memory booked, its order in `batches`. */
  private place(a: Worker, job: Job, batches: Map<Worker, Job[]>): void {
    job.worker = a.id
    job.sentAt = performance.now()
    // The run moved: a stall said as a batch was on its way listed its tasks "sent 0 s ago".
    this.movedAt = job.sentAt
    a.usage.sent(job.sentAt)
    a.busy.set(job.req.taskId, job)
    job.held = {
      cores: Math.min(this.booking(job.need).cores, a.cores),
      memory: Math.min(job.need.memory, a.memory),
    }
    job.booked = job.held.cores
    this.trace.slice({
      track: ORCHESTRATOR,
      name: job.req.taskId,
      cat: 'queue',
      from: job.queuedAt ?? job.sentAt,
      to: job.sentAt,
      args: { to: a.label },
    })
    a.usedCores += job.held.cores
    a.usedMemory += job.held.memory
    // A server it starts there books its base once, while it runs.
    for (const sv of job.need.servers ?? []) {
      if (job.copy !== true) this.unused.delete(sv.id)
      if (!a.serving.has(sv.id)) {
        a.serving.set(sv.id, sv.cores)
        a.usedCores += sv.cores
      }
    }
    const batch = batches.get(a)
    if (batch === undefined) batches.set(a, [job])
    else batch.push(job)
  }

  /** A pump at `at`, when the planner asked to decide again. */
  private wake(now: number, at: number | undefined): void {
    if (at === this.due?.at) return
    if (this.due !== undefined) clearTimeout(this.due.timer)
    this.due = undefined
    if (at === undefined) return
    const timer = setTimeout(
      () => {
        this.due = undefined
        this.pumpSoon()
      },
      Math.max(0, at - now),
    )
    timer.unref?.()
    this.due = { at, timer }
  }

  /** The worker a retry of `job` goes elsewhere than, while another can take it. */
  private avoiding(job: Job): string | undefined {
    if (job.avoid === undefined) return undefined
    const from = this.workers.get(job.avoid)
    const { need } = job
    // Another as big, or big enough as measured, that can have the files it reads: one that never
    // takes it left the retry nowhere to go.
    for (const w of this.workers.values())
      if (
        w.id !== job.avoid &&
        takes(w, job) &&
        this.copyMs(job, w) < Infinity &&
        (from === undefined ||
          (w.given >= from.given && w.memory >= from.memory) ||
          (need.ask === undefined && w.cores >= need.cores && w.memory >= need.memory))
      )
        return job.avoid
    return undefined
  }

  /** The first worker online that holds `k`'s files, and that `may` takes. */
  private holder(k: Kept, may?: (a: Worker) => boolean): Worker | undefined {
    for (const id of k.workers) {
      const a = this.workers.get(id)
      if (a?.faulty === false && may?.(a) !== false) return a
    }
    return undefined
  }

  /** `lacks`, as this pump found it: nothing it reads changes within one. */
  private readonly lacking = new Map<Job, Map<string, string[]>>()

  /** The least time the copies `job` needs take (ms), on a worker with room for it and on any, as this pump found it. */
  private readonly cheapest = new Map<Job, { free: number; any: number }>()

  /** The uncached upstreams `job` reads whose files `a` lacks. */
  private lacks(job: Job, a: Worker): string[] {
    if (job.reads === undefined || job.reads.length === 0) return []
    let by = this.lacking.get(job)
    if (by === undefined) this.lacking.set(job, (by = new Map()))
    let had = by.get(a.id)
    if (had === undefined)
      by.set(a.id, (had = job.reads.filter((d) => !this.kept.get(d)!.workers.has(a.id))))
    return had
  }

  /** What the copies `job` needs on `a` take (ms); Infinity where one failed. */
  private copyMs(job: Job, a: Worker): number {
    let ms = 0
    for (const d of this.lacks(job, a)) {
      const k = this.kept.get(d)!
      ms += k.dead !== undefined || k.failed.has(a.id) ? Infinity : k.ms
    }
    return ms
  }

  /**
   * How long `job` still waits before `a` takes it (ms; Infinity: until
   * something else happens). A worker lacking files of its uncached upstreams
   * makes its own copy, never while one with fewer to make has room, and
   * once the wait for that one has been as long as the copies take.
   */
  private copyWait(
    job: Job,
    a: Worker,
    now: number,
    may: (job: Job, a: Worker) => boolean,
  ): number {
    const lacks = this.lacks(job, a)
    if (lacks.length === 0) return 0
    // On their way: it follows once they are there.
    if (lacks.some((d) => a.busy.has(d))) return Infinity
    const mine = this.copyMs(job, a)
    if (mine === Infinity) return Infinity
    let best = this.cheapest.get(job)
    if (best === undefined) {
      best = { free: Infinity, any: Infinity }
      let widest = 0
      for (const w of this.workers.values()) if (may(job, w)) widest = Math.max(widest, w.cores)
      const wants = Math.min(this.bound?.coresOf(job.req.taskId) ?? job.need.cores, widest)
      for (const w of this.workers.values()) {
        if (!may(job, w)) continue
        // the plan never starts it on a narrower one while one this wide is online: waiting for it has no end
        if (w.cores < wants - 1e-9) continue
        const ms = this.copyMs(job, w)
        if (ms >= best.free) continue
        best.any = Math.min(best.any, ms)
        const used = this.used(w)
        if (
          used.cores + Math.min(this.booking(job.need).cores, w.cores) <= w.cores &&
          used.memory + Math.min(this.memoryOn(w, job.need), w.memory) <= w.memory
        )
          best.free = ms
      }
      this.cheapest.set(job, best)
    }
    if (best.free < mine) return Infinity
    return Math.max(0, mine - Math.min(mine, best.any) - (now - (job.queuedAt ?? now)))
  }

  /**
   * Whether a new worker of `size` is worth asking for `job`: not when one
   * online that `may` take it holds its uncached upstreams' files and a copy
   * of them takes longer than the new one's start.
   */
  private worthNew(
    job: Job,
    size: PlannerSize | undefined,
    may: (job: Job, a: Worker) => boolean,
  ): boolean {
    if (job.reads === undefined || job.reads.length === 0) return true
    // It could never have those files: asked, it left at once, and another was asked, without end.
    if (job.reads.some((d) => this.kept.get(d)!.dead !== undefined)) return false
    // One online makes its copies now: it takes the task as they end.
    for (const a of this.workers.values()) {
      if (!may(job, a)) continue
      const lacks = this.lacks(job, a)
      if (lacks.length > 0 && lacks.every((d) => a.busy.has(d))) return false
    }
    let ms = 0
    for (const d of job.reads) {
      const k = this.kept.get(d)!
      // Held by one where another copy failed, it is no help: neither took the task, and none was asked.
      if (this.holder(k, (a) => may(job, a) && this.copyMs(job, a) < Infinity) === undefined)
        return true
      ms += k.ms
    }
    return ms <= (size?.warmUpMs ?? 0)
  }

  /** Why `job` can run nowhere: a copy of what it reads failed on each worker that could make it. */
  private uncopied(job: Job): string | undefined {
    let why: string | undefined
    for (const d of job.reads ?? []) {
      const k = this.kept.get(d)!
      if (k.dead !== undefined && this.holder(k, (a) => takes(a, job)) === undefined) return k.dead
    }
    for (const w of this.workers.values()) {
      if (!takes(w, job)) continue
      if (this.copyMs(job, w) < Infinity) return undefined
      for (const d of this.lacks(job, w)) why ??= this.kept.get(d)!.failed.get(w.id)
    }
    return why
  }

  /** Worker `a` makes its own copy of uncached `id`, once what that reads is there. */
  private copy(
    a: Worker,
    id: string,
    k: Pick<Kept, 'req' | 'need' | 'reread'>,
    batches: Map<Worker, Job[]>,
  ): boolean {
    const known = this.kept.get(id)
    if (a.busy.has(id) || known?.workers.has(a.id) === true) return false
    // Failed there while the first run goes on: made again at once, it ran ten times a second.
    if (known !== undefined && (known.dead !== undefined || known.failed.has(a.id))) return false
    const up = upstream(this.o.nodes(), id)
    for (const d of needed(this.o.nodes(), id, this.o))
      if (this.kept.get(d)?.workers.has(a.id) === false) return false
    this.place(
      a,
      {
        req: k.req,
        need: k.need,
        up,
        queuedAt: performance.now(),
        copy: true,
        ...(k.reread === undefined ? {} : { reread: k.reread }),
        resolve: () => {},
        reject: () => {},
      },
      batches,
    )
    return true
  }

  /**
   * Idle workers make their copy of an uncached task while it runs, when more
   * of its dependants wait for it alone than its own worker has cores for:
   * made one after the other, each ran it only once the first had ended.
   */
  private copyAhead(
    p: Planner,
    nodes: ReadonlyMap<string, TaskNode> | undefined,
    leaving: readonly string[],
    batches: Map<Worker, Job[]>,
  ): void {
    if (nodes === undefined) return
    const idle = [...this.workers.values()].filter(
      (a) => !a.faulty && a.busy.size === 0 && !leaving.includes(a.label),
    )
    if (idle.length === 0) return
    const running = new Map<string, { a: Worker; job: Job }>()
    for (const a of this.workers.values())
      for (const [id, job] of a.busy) {
        const n = nodes.get(id)
        if (job.copy !== true && n !== undefined && n.config.cache !== true)
          running.set(id, { a, job })
      }
    for (const [id, { a: on, job }] of running) {
      const waiting = this.readers(nodes, id).filter(
        (r) =>
          p.has(r) &&
          !p.ended(r) &&
          needed(nodes, r, this.o).has(id) &&
          [...upstream(nodes, r)].every((d) => running.has(d) || !p.has(d) || p.ended(d)),
      )
      const places = waiting.map((r) => ({
        need: this.o.need(r),
        mine: this.inPlace(nodes.get(r)),
      }))
      for (const a of idle) {
        // A copy where no reader may run is of no use, and its tool may not be there.
        const cores = places.reduce(
          (sum, { need, mine }) =>
            mine(a) ? sum + Math.min(this.booking(need).cores, a.cores) : sum,
          0,
        )
        // What the workers making it already will take.
        let had = 0
        for (const w of this.workers.values())
          if (
            (w === on || w.busy.has(id) || this.kept.get(id)?.workers.has(w.id) === true) &&
            // A machine of another type takes none of the readers that may run here.
            places.some(({ mine }) => mine(a) && mine(w))
          )
            had += w.cores
        if (cores > had && a.usedCores + Math.min(job.need.cores, a.cores) <= a.cores)
          this.copy(a, id, job, batches)
      }
    }
  }

  /** The tasks that run a command after `id`, groups passed through. */
  private readers(nodes: ReadonlyMap<string, TaskNode>, id: string): string[] {
    const down = this.down(nodes)
    const seen = new Set<string>()
    const stack = [...(down.get(id) ?? [])]
    const out: string[] = []
    while (stack.length > 0) {
      const t = stack.pop()!
      if (seen.has(t)) continue
      seen.add(t)
      if (nodes.get(t)?.config.exec?.command !== undefined) out.push(t)
      else stack.push(...(down.get(t) ?? []))
    }
    return out
  }

  /**
   * Whether `id`, not yet handed over, reads files an uncached upstream
   * left on a worker (`kept`): a new worker would make them again. Asked
   * ahead for one, the lull of the local e2e started a worker that ran
   * nothing. An upstream yet to run pins nothing: it may run where its
   * dependant goes (main 4035f14 planned Infinity before any join).
   */
  private pinnedAhead(nodes: ReadonlyMap<string, TaskNode> | undefined, id: string): boolean {
    if (nodes === undefined || this.kept.size === 0) return false
    // A worker of another place never takes it: its files there pin nothing.
    const mine = this.inPlace(nodes.get(id))
    return [...needed(nodes, id, this.o)].some((d) => {
      const k = this.kept.get(d)
      return k !== undefined && this.holder(k, mine) !== undefined
    })
  }

  /** Whether a worker is of the type and platform `node` runs on, not yet handed over. */
  private inPlace(node: TaskNode | undefined): (a: Worker) => boolean {
    const place =
      node === undefined || this.o.placeOf === undefined
        ? (node?.platform ?? this.o.home)
        : this.o.placeOf(node)
    return (a) => place === undefined || a.platform === place
  }

  /** What `need` adds to `a`: its memory, and that of each server it starts there. */
  private memoryOn(a: Worker, need: Need, started?: ReadonlySet<string>): number {
    let m = need.memory
    if (this.o.serverMemory !== undefined)
      for (const sv of need.servers ?? [])
        if (!a.serving.has(sv.id) && started?.has(sv.id) !== true) m += this.o.serverMemory(sv.id)
    return m
  }

  /**
   * What worker `a` has in use: what the run booked there, or more when
   * its last load and what was sent since say more. Never less: load lags
   * a task's start, so placing below the booking sent small#3 38 test
   * shards on 4 cores at once, 28 failed (main bf77a58, 2026-10-23).
   */
  private used(a: Worker): { cores: number; memory: number } {
    let served = 0
    if (this.o.serverMemory !== undefined)
      for (const id of a.serving.keys()) served += this.o.serverMemory(id)
    const booked = { cores: a.usedCores, memory: a.usedMemory + served }
    const l = a.load
    if (l === undefined) return booked
    // Its tasks' own use where it says it: what its machine spends besides is
    // out of its cores (`heard`). The machine's whole reading counted that
    // twice, so a small at 3.7 of 4 cores under 3 shards never took the
    // fourth the plan gave it, and a Mac whose shard's CPU goes unread ran
    // one where the plan placed two (main 12a2f64: 63 s waiting for room, 2026-11-12).
    let cores = l.tasks ?? Math.max(0, l.cpu - this.otherOf(a))
    let memory = l.memory
    for (const j of a.busy.values())
      if (j.held !== undefined && (j.sentAt ?? 0) > l.at) {
        cores += j.held.cores
        memory += j.held.memory
      }
    return { cores: Math.max(booked.cores, cores), memory: Math.max(booked.memory, memory) }
  }

  /**
   * What `a`'s tasks use now, as its last load says, and what was sent since
   * as booked: their pace. `used` floors that at the booking and adds what
   * the machine spends besides, so read as a pace it only ever slowed them.
   */
  private taskUse(a: Worker): number | undefined {
    const l = a.load
    if (l === undefined) return undefined
    let cores = l.tasks ?? Math.max(0, l.cpu - this.otherOf(a))
    for (const j of a.busy.values())
      if (j.held !== undefined && (j.sentAt ?? 0) > l.at) cores += j.held.cores
    return cores
  }

  /** The labels of every worker that joined, online or gone. */
  private joinedLabels(): Set<string> {
    return new Set([...this.workers.values(), ...this.gone].map((a) => a.label))
  }

  /** Whether asked worker `id` is still starting: not joined, failed or cancelled. */
  private starting(id: string, joined: Set<string>): boolean {
    return !joined.has(id) && !this.unstarted.has(id) && !this.cancelled.has(id)
  }

  /** The cores `a`'s machine has past what the run gives it: what it spends besides the run's tasks. */
  private otherOf(a: Worker): number {
    return Math.max(0, a.reported.cores - a.cores)
  }

  /**
   * What a task books: a measured one its need times the share of their
   * history the run's tasks used, once they used `LEARN_MS` of it, and
   * never under `1 / OVERBOOK` of its need nor `FEWEST_CORES`: a need at that
   * floor is no measure to scale. An unmeasured one (`ask`) books what it books.
   */
  booking(need: Need): Need {
    if (need.cores === Infinity || need.ask !== undefined || this.needMs < LEARN_MS) return need
    const used = Math.min(1, Math.max(1 / OVERBOOK, this.usedMs / this.needMs))
    return { ...need, cores: Math.max(Math.min(need.cores, FEWEST_CORES), need.cores * used) }
  }

  /**
   * `job`'s cores and memory go back to its worker, once: its command
   * ended, or it left. Its worker's last load counted it busy, and its
   * save: kept, a Mac read 2.9 cores busy with one 1.1-core task left and
   * the next task waited for the next frame (main 2975e38, 2026-10-24).
   */
  private unhold(a: Worker, job: Job): void {
    delete a.load
    if (job.held === undefined) return
    a.usedCores -= job.held.cores
    a.usedMemory -= job.held.memory
    if (a.started.has(job.req.taskId)) a.usage.book(-job.held.cores)
    delete job.held
  }

  /** What a frame of `a`'s says its machine uses now. */
  private heard(a: Worker, load: Load | undefined): void {
    if (load === undefined) return
    a.load = { cpu: Number(load.cpu) || 0, memory: Number(load.memory) || 0, at: performance.now() }
    const avg = Number(load.avg)
    const self = Number(load.self)
    if (Number.isFinite(avg) && avg >= 0)
      a.usage.machine(avg, Number.isFinite(self) && self >= 0 ? self : undefined, a.load.at)
    // Its servers' bases as it fits them (`server-fit.ts`): what the next
    // task needing one books, and the next run.
    if (typeof load.servers === 'object' && load.servers !== null)
      for (const [id, cores] of Object.entries(load.servers))
        if (typeof cores === 'number' && Number.isFinite(cores) && cores >= 0 && cores <= a.cores)
          this.o.bases?.set(id, cores)
    if (this.o.memories !== undefined && typeof load.held === 'object' && load.held !== null)
      for (const [id, bytes] of Object.entries(load.held))
        if (typeof bytes === 'number' && bytes > (this.o.memories.get(id) ?? 0) && bytes < Infinity)
          this.o.memories.set(id, bytes)
    if (typeof load.starts === 'object' && load.starts !== null)
      for (const [id, ms] of Object.entries(load.starts))
        if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) this.o.starts?.set(id, ms)
    const tasks = Number(load.tasks)
    if (Number.isFinite(tasks) && tasks >= 0) a.load.tasks = tasks
    // What the machine spends besides the run's tasks: GitHub's runner
    // agent alone took 0.2 to 0.6 of a 4-core small's cores, and its
    // machine 0.6 to 1.1 past its tasks, so shards booked on all 4 ran
    // 30% past their history (main 36e410f, 2026-11-10).
    // M (2026-12-08): the user's definition says the cores a worker's tasks have, the system's
    // reserved; never guessed from history. Measured once it runs tasks, its cores follow: its
    // machine's less what it spends besides, more or fewer than declared.
    if (Number.isFinite(tasks) && a.busy.size > 0) {
      const o = Math.max(0, a.load.cpu - tasks)
      // Moved from its definition's reserve, not set by its first frame: that frame, its
      // tasks' setup counted and their commands not yet, read 2 of a small's
      // 4 cores (2026-11-12).
      const was = a.other ?? a.reported.cores - a.given
      a.other = was + (o - was) * OTHER_WEIGHT
      const cores = Math.min(
        a.reported.cores,
        Math.max(a.given / 2, a.reported.cores - otherCores(a.other)),
      )
      if (cores !== a.cores) {
        a.cores = cores
        a.most = Math.max(a.most ?? 0, cores)
        this.bound?.resize(a.label, cores, this.clock())
      }
    }
    this.trace.load(a.label, a.load.cpu, a.load.at, Number.isFinite(tasks) ? tasks : undefined)
  }

  /**
   * This send's number for `task`. A remote keeps the first bytes put
   * under a key, as this machine's store keeps the ones it restored: a
   * retry saved under its first attempt's run key restored that failure's
   * files and output under a green result (2026-10-24).
   */
  private sends(task: string): number {
    const n = this.sent.get(task) ?? 0
    this.sent.set(task, n + 1)
    return n
  }

  /**
   * Each dependency of `id` this machine restored, a hit no worker ran, put
   * on a remote the workers read: a worker reads the remotes alone, and a
   * hit only this cache held (the remote evicted it, or this machine does
   * not write it) failed the dependant there (2026-10-24).
   */
  private async share(
    up: ReadonlySet<string>,
    nodes: ReadonlyMap<string, TaskNode> | undefined,
  ): Promise<void> {
    const keys: string[] = []
    for (const d of up) {
      if (this.savedAs.has(d) || this.dep(nodes, d) === undefined) continue
      const key = this.upstreamKeys.get(d) ?? this.o.keyOf(d)
      if (key !== undefined) keys.push(key)
    }
    await Promise.all(
      keys.map((k) => {
        let got = this.shared.get(k)
        if (got === undefined) {
          const as = runKey(this.keys, k)
          got = this.o.artifacts
            .share(k)
            .then(async (held) => {
              const copy = await this.o.artifacts.copyOf?.(k)
              if (copy !== undefined) this.copies.set(k, copy)
              if (held || (await this.o.artifacts.shareAs?.(k, as)) !== true) return held
              this.sharedAs.set(k, as)
              return true
            })
            // quiet: a key no remote took fails on the worker, by name
            .catch(() => false)
          this.shared.set(k, got)
        }
        return got
      }),
    )
  }

  /**
   * True when `job` has not run again for one of `keys`: each is sent once
   * from this machine and each job runs again once for it. Two dependants
   * failing on one key together, the second found it sent and failed,
   * though the copy it could not read was replaced. A copy no remote took
   * again still runs it again: a worker that could not pull the remote's
   * whole copy in time (a slow cache Worker) failed the distributed run
   * though the copy was sound.
   */
  private async resend(job: Job, keys: readonly string[]): Promise<boolean> {
    // One read under the run's own key is held here under the task's.
    const own = new Map([...this.sharedAs].map(([k, as]) => [as, k]))
    const fresh = [...new Set(keys.map((k) => own.get(k) ?? k))].filter(
      (k) => typeof k === 'string' && job.reread?.has(k) !== true,
    )
    if (fresh.length === 0) return false
    // Sent from this machine's copy: one still on its way is not here yet.
    await Promise.all(this.homing.values())
    job.reread = new Set([...(job.reread ?? []), ...fresh])
    await Promise.all(
      fresh.map((k) => {
        let sent = this.resent.get(k)
        if (sent === undefined) {
          // quiet: a key it cannot read again fails the task, by name
          sent = this.o.artifacts
            .resend(k)
            .then(async (took) => {
              // Under the run's key too: a remote may keep what it holds and
              // not say so, another build of the key. Under a new one where
              // the run's was what did not read back.
              const as = runKey(this.keys, k, this.sharedAs.has(k) ? 1 : 0)
              const moved = (await this.o.artifacts.shareAs?.(k, as)) === true
              if (moved) this.sharedAs.set(k, as)
              // What was sent: a worker beside this machine, on one cache
              // folder, may have put the remote's copy in this one's place.
              const copy = await this.o.artifacts.copyOf?.(k)
              if (copy !== undefined) this.copies.set(k, copy)
              return took || moved
            })
            // quiet: `false` is an entry not sent again, which its worker's miss says.
            .catch(() => false)
          this.resent.set(k, sent)
        }
        return sent
      }),
    )
    return true
  }

  /**
   * Upstream `id` as an order names it, once per graph: its project and
   * outputs. Undefined: it is not in the graph, or leaves no files.
   */
  private dep(nodes: ReadonlyMap<string, TaskNode> | undefined, id: string): DepPlace | undefined {
    if (nodes === undefined) return undefined
    let of = this.deps.get(nodes)
    if (of === undefined) this.deps.set(nodes, (of = new Map()))
    let d = of.get(id)
    if (d === undefined) {
      const n = nodes.get(id)
      const outs = n?.config.cache === true ? n.config.outputs : undefined
      d =
        n === undefined || outs === undefined
          ? null
          : {
              project: path.relative(this.o.root, n.projectDir),
              outputs: { files: [...outs.files], workspaceFiles: [...(outs.workspaceFiles ?? [])] },
              nested: wallsOf(n, this.o.root),
            }
      of.set(id, d)
    }
    return d ?? undefined
  }

  /**
   * What the key of `id` may fold: its declared files and its upstreams',
   * each declaration once with the projects that make it.
   */
  private keyedBy(
    nodes: ReadonlyMap<string, TaskNode> | undefined,
    id: string,
    up: ReadonlySet<string> | undefined,
  ): Pick<RunOrder, 'keyedBy'> {
    if (nodes === undefined) return {}
    const all: TaskFiles[] = []
    for (const t of [id, ...(up ?? upstream(nodes, id))]) {
      const of = this.declared(nodes, t)
      if (of === undefined) return {}
      if (of !== null) all.push(of)
    }
    const keyedBy = grouped(all)
    return keyedBy === undefined ? {} : { keyedBy }
  }

  /** Of `made`, those whose files on worker `a` are other than the ones the run took. */
  private differs(a: Worker, made: readonly string[]): { differs?: string[] } {
    const differs = made.filter((id) => {
      const laid = this.laid.get(id)
      const by = this.ranOn.get(id)
      return laid !== undefined && by !== undefined && laid.get(a.id) !== laid.get(by)
    })
    return differs.length === 0 ? {} : { differs }
  }

  /** What the tasks after uncached `id` declare that its outputs may be, once per graph. */
  private readBy(
    nodes: ReadonlyMap<string, TaskNode> | undefined,
    id: string,
  ): Pick<RunOrder, 'readBy'> {
    const node = nodes?.get(id)
    if (nodes === undefined || node === undefined || node.config.cache === true) return {}
    const { files, workspaceFiles } = filesOf(node.config.outputs ?? {})
    if (files.length + workspaceFiles.length === 0) return {}
    let of = this.readFiles.get(nodes)
    if (of === undefined) this.readFiles.set(nodes, (of = new Map()))
    let by = of.get(id)
    if (by === undefined) {
      const project = path.relative(this.o.root, node.projectDir)
      const down = this.down(nodes)
      const all: TaskFiles[] = []
      const seen = new Set<string>([id])
      for (const t of seen) {
        for (const d of down.get(t) ?? []) seen.add(d)
        const d = t === id ? null : this.declared(nodes, t)
        if (d != null && mayRead(d, project, { files, workspaceFiles })) all.push(d)
      }
      of.set(id, (by = grouped(all) ?? ANY))
    }
    return by.length === 0 ? {} : { readBy: by }
  }

  /** What task `id` declares, once per graph; null for one with no `inputs`, whose files are in no key. */
  private declared(nodes: ReadonlyMap<string, TaskNode>, id: string): TaskFiles | null | undefined {
    let of = this.declares.get(nodes)
    if (of === undefined) this.declares.set(nodes, (of = new Map()))
    const had = of.get(id)
    if (had !== undefined) return had
    const n = nodes.get(id)
    if (n === undefined) return undefined
    const { inputs, outputs } = n.config
    let d: TaskFiles | null = null
    if (inputs !== undefined) {
      const files = {
        inputs: filesOf(inputs),
        ...(outputs === undefined ? {} : { outputs: filesOf(outputs) }),
      }
      d = { project: path.relative(this.o.root, n.projectDir), as: JSON.stringify(files), files }
    }
    of.set(id, d)
    return d
  }

  /**
   * Upstream `id`'s project and declared outputs, or undefined: its files on
   * the worker it ran on are no dependant's stray or edit (`RunOrder.made`).
   */
  private made(nodes: ReadonlyMap<string, TaskNode> | undefined, id: string): DepFiles | undefined {
    if (nodes === undefined) return undefined
    let of = this.outs.get(nodes)
    if (of === undefined) this.outs.set(nodes, (of = new Map()))
    let d = of.get(id)
    if (d === undefined) {
      const n = nodes.get(id)
      const outs = n?.config.outputs
      d =
        n === undefined ||
        outs === undefined ||
        (outs.files.length === 0 && (outs.workspaceFiles?.length ?? 0) === 0)
          ? null
          : {
              project: path.relative(this.o.root, n.projectDir),
              outputs: { files: [...outs.files], workspaceFiles: [...(outs.workspaceFiles ?? [])] },
            }
      of.set(id, d)
    }
    return d ?? undefined
  }

  /** Whether the key of `req` is known and names no file `of` declares. */
  private keyNamesNone(req: ExecuteRequest, of: DepFiles | undefined): boolean {
    if (of === undefined || req.inputs === undefined) return false
    const has = namesPastLinks(this.o.root, of.project, of.outputs)
    const past = (this.past ??= pastLinks(this.o.root))
    return !req.inputs.files.some((f) => {
      const real = has(f.path) ? undefined : past(f.path)
      return real === undefined ? has(f.path) : has(real)
    })
  }

  private send(a: Worker, jobs: readonly Job[]): void {
    const nodes = this.o.nodes()
    const orders = jobs.map((job): { job: Job; order: RunOrder } => {
      const { req } = job
      const deps: DepOrder[] = []
      const made: string[] = []
      // Every one, held there or not: the worker restores each key once, and
      // one it was sent but gave back it never ran or restored.
      for (const id of job.up ?? upstream(nodes, req.taskId)) {
        // Only one whose run the run took ran on this worker: elsewhere its
        // files are not here, and one left by an earlier run is a stray.
        // Nor one whose files stay off this disk: its dependant's key read
        // the checkout's bytes, not the ones it left there.
        const kept = this.kept.get(id)?.workers.has(a.id) === true
        const here = this.homes.has(id)
          ? kept ||
            (this.ranOn.get(id) === a.id &&
              this.savedAs.has(id) &&
              this.savedAs.get(id) === this.o.keyOf(id))
          : // Its own copy there, none of whose files the key names.
            kept && this.keyNamesNone(req, this.made(nodes, id))
        if (here && this.made(nodes, id) !== undefined) made.push(id)
        const d = this.dep(nodes, id)
        const key = this.savedAs.get(id) ?? this.upstreamKeys.get(id) ?? this.o.keyOf(id)
        if (d === undefined || key === undefined) continue
        a.has.add(id)
        const as = this.sharedAs.get(key) ?? key
        const copy = this.oneStore ? undefined : this.copies.get(key)
        deps.push({
          task: id,
          key: as,
          ...(copy === undefined ? {} : { copy }),
          project: d.project,
          outputs: d.outputs,
          nested: d.nested,
          ...(this.removedBy.has(id) ? { removed: this.removedBy.get(id)! } : {}),
          ...(this.foldersBy.has(id) ? { folders: this.foldersBy.get(id)! } : {}),
        })
      }
      // A task sent here leaves its outputs here for its dependants.
      a.has.add(req.taskId)
      const node = nodes?.get(req.taskId)
      const keyed = hostKeyed(req, node?.config.inputs?.env)
      const projects = projectFoldersOf(
        [...deps, req].flatMap((d) => [...d.outputs.workspaceFiles]),
      )
      const env = defined(req.env, req.envDefine, keyed)
      // One a `!` in its passThrough takes back is unset there too.
      const gone = takenBack(node?.config.exec?.env?.passThrough, req.env, req.envDefine)
      const unset = HOST_ENV.filter(
        (k) =>
          gone.includes(k) ||
          (keyed.includes(k) && req.env[k] === undefined && !(k in req.envDefine)),
      )
      const order = {
        task: req.taskId,
        // Unsaved: under the run's own key, as an uncached task's.
        ...(req.cacheKey === undefined || req.unsaved === true ? {} : { key: req.cacheKey }),
        runKey: runKey(this.keys, req.taskId, this.sends(req.taskId)),
        // A held key keeps its entry, and restored here it replaced the
        // forced run's fresh bytes with the ones it bypassed (2026-10-25).
        ...(req.refresh === true ? { fresh: true as const } : {}),
        ...(req.committedOutputs === undefined
          ? {}
          : {
              committed: Object.fromEntries(
                [...req.committedOutputs].map(([f, blob]) => [path.relative(this.o.root, f), blob]),
              ),
            }),
        // A HEAD per upload was the workers' only remote probe: the run
        // already knows the key is in no cache (2026-10-25).
        ...(req.refresh !== true && this.missed.has(req.taskId) ? { absent: true as const } : {}),
        deps,
        ...(made.length === 0 ? {} : { made }),
        ...(req.rewrites === undefined ? {} : { rewrites: req.rewrites }),
        ...this.keyedBy(nodes, req.taskId, job.up),
        ...outright(node),
        ...this.differs(a, made),
        ...this.readBy(nodes, req.taskId),
        nested: node === undefined ? [] : wallsOf(node, this.o.root),
        ...(projects.length === 0 ? {} : { projects }),
        command: withForwardArgs(req.command, req.forwardArgs),
        cwd: path.relative(this.o.root, req.cwd),
        project: node === undefined ? '' : path.relative(this.o.root, node.projectDir),
        env,
        ...(unset.length === 0 ? {} : { unset }),
        ...(req.sandbox === undefined || Object.keys(req.envDefine).length === 0
          ? {}
          : { defined: Object.keys(req.envDefine) }),
        ...('PATH' in req.envDefine || req.inputs?.env.some((e) => e.name === 'PATH') === true
          ? { path: true as const }
          : {}),
        ...(node?.config.exec?.env?.secret === undefined
          ? {}
          : { secret: [...node.config.exec.env.secret] }),
        ...(req.timeoutMs === undefined ? {} : { timeoutMs: req.timeoutMs }),
        ...(req.download === 'trailing' ? { trail: true as const } : {}),
        ...((req.remoteOnly === true || req.download === 'deferred') &&
        // An uncached one's files go to no other worker: each makes its own.
        (node?.config.cache !== true || !this.hasReader(req.taskId, nodes))
          ? { spare: true as const }
          : {}),
        outputs: {
          files: [...req.outputs.files],
          workspaceFiles: [...req.outputs.workspaceFiles],
          ...(req.outputs.shared === true ? { shared: true as const } : {}),
        },
        cores: job.held?.cores ?? 1,
        memory: job.held?.memory ?? 0,
        ...(req.sandbox === undefined || node?.config.exec?.sandbox === undefined
          ? {}
          : {
              sandbox: {
                config: node.config.exec.sandbox,
                ...(req.sandbox.keyed === undefined
                  ? {}
                  : { keyed: req.sandbox.keyed.map((d) => path.relative(this.o.root, d)) }),
                ...(req.sandbox.readableDeps === undefined || req.sandbox.readableDeps.length === 0
                  ? {}
                  : {
                      readable: req.sandbox.readableDeps.map((d) => ({
                        task: d.taskId,
                        project: path.relative(this.o.root, d.projectDir),
                        files: [...d.outputs.files],
                        ...(d.outputs.workspaceFiles.length === 0
                          ? {}
                          : { workspaceFiles: [...d.outputs.workspaceFiles] }),
                      })),
                    }),
              },
            }),
        ...runtimeOrders(req),
        ...(req.servers === undefined || req.servers.length === 0
          ? {}
          : {
              servers: req.servers.map((s) => {
                // Its own `env.define`: a defined HOME or PATH ran as the worker's.
                const own = nodes?.get(s.taskId)?.config.exec?.env
                const define = own?.define ?? {}
                const unset = takenBack(own?.passThrough, s.env, define)
                return {
                  task: s.taskId,
                  command: s.command,
                  cwd: path.relative(this.o.root, s.cwd),
                  env: defined(s.env, define),
                  ...(unset.length === 0 ? {} : { unset }),
                  ...(s.secret === undefined ? {} : { secret: s.secret }),
                  ...('PATH' in define ? { path: true as const } : {}),
                  ...(s.readyWhen === undefined ? {} : { readyWhen: s.readyWhen }),
                  ...(s.timeoutMs === undefined ? {} : { timeoutMs: s.timeoutMs }),
                }
              }),
            }),
      } as RunOrder
      return { job, order }
    })
    const sandboxed = orders.some((o) => o.order.sandbox !== undefined)
    const sandboxes = sandboxed && !a.sandboxes ? sandboxConfigs(nodes) : undefined
    if (sandboxed) a.sandboxes = true
    const pending = new Set(jobs)
    a.chain = a.chain
      .then(async () => {
        // A dependency the worker was sent under the same key goes by name
        // alone: each order named every upstream whole, and 8000 tasks of a
        // deep graph sent 219 MB (2026-11-05). Read here, as sends go in
        // order: one sent before it fails is not counted as sent.
        const fresh = new Map<string, string>()
        const wired = orders.map(({ job, order }) => {
          const intro: [string, string][] = []
          const deps = order.deps.map((d): WiredDep => {
            if ((fresh.get(d.task) ?? a.sentDeps.get(d.task)) === d.key) return d.task
            fresh.set(d.task, d.key)
            intro.push([d.task, d.key])
            return d
          })
          const sent: SentOrder = { ...order, deps }
          // Measured once: a giant repo's were measured three times each (2026-11-05).
          return { job, order: sent, intro, bytes: bytesOf(sent) }
        })
        for (const { req, starts } of jobs)
          for (const files of chunks(starts ?? [], BATCH_BYTES)) {
            const from = { type: 'start', task: req.taskId, files } satisfies ToWorker
            await this.o.me.send(a.id, from)
            a.usage.messagesIn++
            a.usage.bytesIn += bytesOf(from)
          }
        for (const [i, part] of parts(wired, BATCH_BYTES).entries()) {
          // An order too long for a frame (a task of thousands of
          // dependencies was refused, 413) sends its deps ahead.
          const tasks: SentOrder[] = []
          let bytes = 0
          for (const { order, bytes: size } of part) {
            if (size <= BATCH_BYTES) {
              tasks.push(order)
              bytes += size
              continue
            }
            for (const deps of chunks(order.deps, BATCH_BYTES)) {
              const ahead = { type: 'deps', task: order.task, deps } satisfies ToWorker
              await this.o.me.send(a.id, ahead)
              a.usage.messagesIn++
              a.usage.bytesIn += bytesOf(ahead)
            }
            const alone = { ...order, deps: [] }
            tasks.push(alone)
            bytes += bytesOf(alone)
          }
          const n = ++a.batches
          // One its worker's loss put back may be another's by now, under that one's batch.
          for (const { job } of part) if (a.busy.get(job.req.taskId) === job) job.batch = n
          const batch = {
            type: 'batch',
            n,
            root: this.o.root,
            realRoot: this.realRoot,
            tasks,
            ...(sandboxes === undefined || i > 0 ? {} : { sandboxes }),
          } satisfies ToWorker
          await this.o.me.send(a.id, batch)
          a.usage.messagesIn++
          // Its orders' bytes, a comma between each, in the batch's own.
          a.usage.bytesIn += bytesOf({ ...batch, tasks: [] }) + bytes + tasks.length - 1
          for (const { intro } of part) for (const [t, k] of intro) a.sentDeps.set(t, k)
          for (const { order } of part)
            for (const sv of order.servers ?? [])
              if (!a.serving.has(sv.task)) a.serving.set(sv.task, 0)
          for (const { job } of part) {
            pending.delete(job)
            // Sent, it runs: its worker takes only what it has room for.
            this.begun(a, job.req.taskId)
          }
          this.pumpSoon()
        }
      })
      .catch((err: unknown) => {
        // The relay refused the send (the worker is gone): the loss notice
        // puts the tasks back.
        if (err instanceof RelayError && err.status === 404) return
        // One its worker never got leaves its booking there: held with no
        // lease to end it, the worker's cores were gone for the run. One
        // sent before runs there, and ends as any; one its worker's loss
        // put back is the queue's.
        for (const job of pending)
          if (a.busy.get(job.req.taskId) === job && this.retry(a, job, 'not sent') !== undefined) {
            job.reject(err)
            // Failed here: it runs nowhere, so its worker's cores are free in the plan too.
            this.bound?.drop(job.req.taskId, this.clock())
          }
        this.pumpSoon()
      })
  }

  /**
   * Worker `a` let `job` down: lost, its report named it no more, or it could not run
   * it. One it had begun counts, and two workers fail it; one still in its
   * queue goes back free.
   */
  private retry(a: Worker, job: Job, why: string): Job | undefined {
    const now = performance.now()
    this.trace.slice({
      track: a.label,
      name: job.req.taskId,
      cat: 'task',
      from: job.sentAt ?? now,
      to: now,
      args: { failed: why },
    })
    job.queuedAt = now
    if (job.sentAt !== undefined && a.started.has(job.req.taskId))
      a.usage.unfinished(job.sentAt, now)
    a.busy.delete(job.req.taskId)
    // Its outputs are not there to place a dependant by.
    a.has.delete(job.req.taskId)
    this.unhold(a, job)
    delete job.worker
    delete job.sentAt
    delete job.ended
    delete job.ranAt
    delete job.batch
    const begun = a.started.delete(job.req.taskId)
    // Nobody's result: made again there or elsewhere if a dependant still needs one.
    if (job.copy === true) {
      const k = this.kept.get(job.req.taskId)
      if (begun) {
        a.faulty = true
        if (k !== undefined) {
          k.faults = [...(k.faults ?? []), `${a.label} ${why}`]
          if (why === 'lost') k.losses = (k.losses ?? 0) + 1
          const losses = k.losses ?? 0
          if (k.faults.length - losses >= 2 || losses >= LOST_LIMIT)
            k.dead = `${job.req.taskId} ran again for it and failed on ${k.faults.length} workers: ${k.faults.join(', ')}`
        }
      }
      return undefined
    }
    // Stopped, it runs nowhere again; the cancel sent its worker has no one to answer it.
    // Begun there, its row names that worker, as an answered cancel's does.
    if (job.req.signal?.aborted === true) {
      job.resolve(begun ? { ...stopped(), where: a.label } : stopped())
      this.bound?.drop(job.req.taskId, this.clock())
      return undefined
    }
    if (begun) {
      a.faulty = true
      job.faults = [...(job.faults ?? []), `${a.label} ${why}`]
      if (why === 'lost') job.losses = (job.losses ?? 0) + 1
      const losses = job.losses ?? 0
      if (job.faults.length - losses >= 2 || losses >= LOST_LIMIT) {
        job.reject(
          new Error(
            `${job.req.taskId}: failed on ${job.faults.length} workers: ${job.faults.join(', ')}`,
          ),
        )
        this.bound?.drop(job.req.taskId, this.clock())
        return undefined
      }
    }
    return job
  }

  /**
   * Nothing began or ended for `STALL_MS`: each task a worker holds, and
   * whether it runs or saves. Main 32f73ed sat 13 min saying nothing
   * (2026-10-23).
   */
  private stall(): void {
    const now = performance.now()
    if (now - this.movedAt < (this.o.stallMs ?? STALL_MS)) return
    const lines: string[] = []
    for (const a of this.workers.values())
      for (const j of a.busy.values()) {
        const s = (t: number | undefined) => `${Math.round((now - (t ?? now)) / 1000)} s`
        lines.push(
          j.ranAt !== undefined
            ? `${j.req.taskId} on ${a.label}: saving its outputs for ${s(j.ranAt)}`
            : a.started.has(j.req.taskId)
              ? `${j.req.taskId} on ${a.label}: running for ${s(j.startedAt)}`
              : `${j.req.taskId} sent to ${a.label} ${s(j.sentAt)} ago, not begun`,
        )
      }
    // and each waiting task a worker sitting idle could take: one waited 25 min beside an idle worker
    // and the run said nothing (a failed-jobs rerun of PR 6175's CI, 2026-12-08). With none idle,
    // a wait is for workers to start or have room; one just joined is about to be sent its tasks.
    const quiet = this.o.stallMs ?? STALL_MS
    const idle = [...this.workers.values()].filter(
      (a) => !a.faulty && a.busy.size === 0 && now - a.joinedAt >= quiet,
    )
    // With no adapter, no worker comes unless someone starts one: once a
    // worker has joined (before that, `sayWait` speaks), a task no worker
    // here can take (its platform's all left, or none of it ever joined)
    // waited for good and the run said nothing.
    const fits = (a: Worker, j: Job) =>
      j.need.platform === undefined || a.platform === j.need.platform
    const present = [...this.workers.values()].filter((a) => !a.faulty)
    const unstarted = this.o.adapter !== true && this.workers.size + this.gone.length > 0
    for (const [id, j] of this.waiting) {
      const s = `${Math.round((now - (j.queuedAt ?? now)) / 1000)} s`
      if (idle.some((a) => fits(a, j))) lines.push(`${id}: waiting for a worker for ${s}`)
      else if (unstarted && !present.some((a) => fits(a, j)))
        lines.push(
          `${id}: waiting ${s} for a worker${j.need.platform === undefined ? '' : ` of ${j.need.platform}`} to join run ${this.o.run} on the relay`,
        )
    }
    if (lines.length === 0) return
    this.movedAt = now
    this.trace.mark(ORCHESTRATOR, 'stalled', { waiting: lines })
    this.o.stalled?.(lines.join('\n'))
  }

  private post(a: Worker, m: ToWorker): void {
    a.chain = a.chain.then(() => this.o.me.send(a.id, m)).catch(this.unsent(m.type, a.label))
  }

  private unsent(what: string, to: string): (err: unknown) => void {
    return unsent(this.warn, what, to)
  }

  private readonly warn = (m: string): void =>
    (this.o.warn ?? ((l) => ui.say('warn', l)))(`[vx] ${m}`)

  /** Worker `a` began `task`: from now its cores are booked. */
  private begun(a: Worker, task: string): void {
    const job = a.busy.get(task)
    if (job === undefined || a.started.has(task)) return
    a.started.add(task)
    job.startedAt = performance.now()
    // The run moved: a stall said after a wait for a worker listed each task just sent as running for 0 s.
    this.movedAt = job.startedAt
    a.usage.book(job.held?.cores ?? 0)
  }

  /** Worker `a` made its copy of an uncached task, or failed to. */
  private async copied(
    a: Worker,
    job: Job,
    key: string,
    head: WiredResult,
    endAt: number,
  ): Promise<void> {
    const task = job.req.taskId
    a.started.delete(task)
    a.ran++
    a.done.push(task)
    a.usage.record(head, job.sentAt, false)
    const runs = this.madeAgain.get(task)
    const run: [number, number] = [job.queuedAt ?? endAt, endAt]
    if (runs === undefined) this.madeAgain.set(task, [run])
    else runs.push(run)
    // Ended before the run it copies: none of its dependants waits yet.
    let k = this.kept.get(task)
    if (k === undefined)
      this.kept.set(
        task,
        (k = {
          workers: new Set(),
          failed: new Map(),
          tries: new Map(),
          req: job.req,
          need: job.need,
          ms: Math.max(0, head.durationMs),
        }),
      )
    const refused = head.violations?.filter((v) => v.hint !== true).length ?? 0
    const why =
      head.exitCode !== 0
        ? `exit ${head.exitCode}`
        : head.timedOut === true
          ? 'timed out'
          : head.outputsMissing !== undefined
            ? `no file matched ${head.outputsMissing.join(', ')}`
            : refused > 0
              ? `${refused} sandbox violation${refused === 1 ? '' : 's'}`
              : undefined
    if (why === undefined) k.workers.add(a.id)
    else {
      a.has.delete(task)
      // Tried again there as often as the task's own run would be.
      const tries = (k.tries.get(a.id) ?? 0) + 1
      k.tries.set(a.id, tries)
      if (tries < (job.req.attempts ?? 1)) return this.pumpSoon()
      // A failure's log comes along for the reason it gives its dependant:
      // its own row is over, and v0.0.666's publish failed again unseen.
      // quiet: unread, the reason still says it failed, and the cache warns its own faults.
      const log = await this.o.artifacts.output(key).catch(() => null)
      const text = (log ?? []).map((c) => c.text).join('')
      k.failed.set(a.id, `${task} ran again for it and failed (${why})${said(text)}`)
      // Failed on two workers, it would on the next: each was let go and another asked, without end.
      if (k.failed.size >= 2) k.dead ??= k.failed.get(a.id)!
    }
    this.pumpSoon()
  }

  /** Worker `a` ran `task` and saved it under `key`: it is done there, and done here once restored. */
  private async finish(
    a: Worker,
    task: string,
    key: string,
    head: WiredResult,
    endedAt: number | undefined,
    sentLog?: CapturedChunk[],
  ): Promise<void> {
    const job = a.busy.get(task)
    if (job === undefined) return
    // A dependency's remote copy did not read back there (a truncated
    // upload): sent again from this machine, the task runs again. Taken as
    // the task's failure, it failed every run, the remote saying it held the
    // key (2026-10-25).
    if (head.unread !== undefined) {
      const sent = await this.resend(job, head.unread)
      // Its worker was lost meanwhile: the task went back to the queue.
      if (a.busy.get(task) !== job) return
      if (sent) {
        // Its cores back while it still counts as begun, which `unhold` reads;
        // then not begun, so `retry` holds no fault against its worker.
        this.unhold(a, job)
        a.started.delete(task)
        const again = this.retry(a, job, `could not read ${head.unread.join(', ')}`)
        if (again !== undefined) this.enqueue([again])
        const k = job.copy === true ? this.kept.get(task) : undefined
        if (k !== undefined && job.reread !== undefined) k.reread = job.reread
        this.pumpSoon()
        return
      }
    }
    const endAt = endedAt ?? performance.now()
    this.traceTask(a, job, head, endAt)
    a.busy.delete(task)
    const room = job.held?.cores ?? 1
    this.unhold(a, job)
    if (head.laid !== undefined) {
      const by = this.laid.get(task)
      if (by === undefined) this.laid.set(task, new Map([[a.id, head.laid]]))
      else by.set(a.id, head.laid)
    }
    // Its failed run there changed what they left: each makes its files again.
    for (const id of head.spoiled ?? []) {
      this.kept.get(id)?.workers.delete(a.id)
      a.has.delete(id)
    }
    if (job.copy === true) return this.copied(a, job, key, head, endAt)
    if (typeof head.copy === 'string') this.copies.set(key, head.copy)
    // its command's own time, what its `ran` could not say (`Engine.finished`); a failure's says nothing of the run's speed
    this.bound?.finished(
      task,
      endAt - this.startedAt,
      head.exitCode === 0 ? head.durationMs : undefined,
    )
    if (
      job.req.mayRetry === true &&
      job.req.signal?.aborted !== true &&
      (head.exitCode !== 0 || head.outputsMissing !== undefined)
    ) {
      this.retrying.set(task, undefined)
      this.bound?.again(task, job.need.platform)
    }
    a.started.delete(task)
    a.ran++
    a.done.push(task)
    a.usage.record(head, job.sentAt, job.req.signal?.aborted === true)
    // Cancelled: its retry may have run elsewhere meanwhile. Laid, its files
    // lay over the retry's, its key sent dependants its bytes, and its time,
    // a hang's cut by a timeout, taught later runs the task's pace.
    if (job.req.signal?.aborted === true) {
      this.pumpSoon()
      // Begun here: its row names this worker, not the machine that ran vx.
      // Its last lines came in its entry: a run stopped on a timeout or a
      // Ctrl-C showed nothing of what it had printed.
      // quiet: unread, the task still ends as stopped
      const log = sentLog ?? (await this.o.artifacts.output(key).catch(() => null)) ?? []
      for (const c of log) (c.err ? job.req.onStderr : job.req.onStdout)(c.text)
      return job.resolve({ ...result(head, log), where: a.label })
    }
    const share = shareOf(head.cpuShare)
    // At least as long as it ran: begun here once its batch's send resolved,
    // which can be after its worker began it, it was seen for less, and its
    // CPU over that read as more cores than it had (#5036: 1.001 each, so
    // two that ran side by side on 2 cores replayed one after the other).
    const held = Math.max(
      1,
      head.durationMs,
      job.startedAt === undefined ? 0 : endAt - job.startedAt,
    )
    const sent = job.sentAt ?? endAt
    const queued = Math.min(job.queuedAt ?? sent, sent)
    const last = this.timeline.get(task)
    this.timeline.set(task, {
      before: last === undefined ? [] : [...last.before, last],
      first: Math.min(this.firstAt.get(task) ?? queued, queued),
      queued,
      sent,
      began: Math.max(sent, Math.min(endAt, job.startedAt ?? sent)),
      end: endAt,
      joined: a.joinedAt,
    })
    this.took.set(task, {
      ms: held,
      // The cores it held, or used if more, over the time it held: its
      // free cores over its crowded length counted the crowd twice
      // (6a7224f: ideal 127.8 s, real 111.0 s). Never the average it used
      // alone: at their 0.5-core average the ideal placed 7 test shards a
      // 4-core worker, as long as each took at 4 a worker, where 8 a
      // worker ran 146-199 s each for 50-100 s (main c2adbdd); so full
      // runs read 50-60 s past an ideal no placing reaches (2026-11-13).
      cores: Math.min(a.cores, head.cpuMs === undefined ? room : Math.max(room, head.cpuMs / held)),
      memory: head.peakRssBytes ?? job.held?.memory ?? 0,
      platform: a.platform,
    })
    if (
      job.need.cores !== Infinity &&
      job.need.ask === undefined &&
      head.cpuMs !== undefined &&
      head.exitCode === 0
    ) {
      const ms = Math.max(1, head.durationMs)
      // What it would have used with a core free: on a crowded worker its
      // share only, and booking the next tasks by that packed them tighter.
      this.usedMs += Math.min(head.cpuMs / share, a.cores * ms)
      this.needMs += Math.min(job.need.cores, a.cores) * ms
    }
    // An uncached one's go nowhere by design: each worker makes its own.
    if (head.unsent !== undefined && this.o.nodes()?.get(task)?.config.cache === true)
      this.warn(
        `${task}: its files reached no cache: ${head.unsent}. Nothing in this run needs them, so the result stands, but is not saved`,
      )
    this.savedAs.set(task, key)
    if (head.removed === undefined) this.removedBy.delete(task)
    else this.removedBy.set(task, head.removed)
    if (head.folders === undefined) this.foldersBy.delete(task)
    else this.foldersBy.set(task, head.folders)
    this.ranOn.set(task, a.id)
    // Eager only: a trailing one's dependants took their keys up front, from
    // the checkout's bytes.
    if (
      job.req.remoteOnly !== true &&
      job.req.download !== 'deferred' &&
      job.req.download !== 'trailing'
    )
      this.homes.add(task)
    else this.homes.delete(task)
    const node = this.o.nodes()?.get(task)
    if (head.exitCode === 0 && node !== undefined && node.config.cache !== true) {
      const dead = this.kept.get(task)?.dead
      this.kept.set(task, {
        // Beside the copies made while it ran.
        workers: new Set([a.id, ...(this.kept.get(task)?.workers ?? [])]),
        failed: this.kept.get(task)?.failed ?? new Map(),
        tries: this.kept.get(task)?.tries ?? new Map(),
        ...(dead === undefined ? {} : { dead }),
        req: job.req,
        need: job.need,
        ms: Math.max(0, head.durationMs),
      })
    }
    this.pumpSoon()
    const restore = (before?: () => Promise<void>) =>
      this.o.artifacts.restore(key, {
        id: task,
        projectDir: node?.projectDir ?? job.req.cwd,
        command: job.req.command,
        outputs: job.req.outputs,
        env: job.req.env,
        ...(before === undefined ? {} : { before }),
        ...(job.req.keepOutputs === true ? { keep: true } : {}),
        upstreamHolds: job.req.upstreamHolds,
        ...(node?.config.exec?.env?.secret === undefined
          ? {}
          : { secret: node.config.exec.env.secret }),
      })
    // An upstream's files still on their way land first: laid after this
    // task's, they would lie over what it wrote on them.
    const upstream = (): Promise<unknown> =>
      Promise.all((node?.deps ?? []).map((d) => this.homing.get(d)))
    /** Its files laid here as it left them there, but for what a person wrote here meanwhile. */
    const lay = async () => {
      const above = upstream()
      let typed: Typed | undefined
      let laid = false
      try {
        // Once its entry is here: a download takes seconds, and text saved during it is a person's too.
        // Downloaded at once and laid in its turn: one after another, a chain of
        // quick builds came home for as long as all its downloads add up to.
        const log = await restore(async () => {
          await above
          typed = await this.typed(job, node)
          await this.clear(job, node)
          // Before its files are laid: a committed folder the task made a file stood in its way.
          await this.unlay(task, head, job, node)
        })
        laid = log !== null
        return log
      } finally {
        for (const [file, was] of typed ?? []) await this.putTyped(file, was, job)
        // Last: a folder it closed takes no file.
        if (laid) await this.refolder(head, job, node, 'after')
      }
    }
    // A remote-only task's files stay off this disk: an install's
    // node_modules laid over this machine's own (schema: `'only'`). A
    // deferred one's land only if a task here needs them: under
    // `--cache-download=none` every file of the run came home (2026-10-24).
    const deferred = job.req.remoteOnly !== true && job.req.download === 'deferred'
    const eager = job.req.remoteOnly !== true && !deferred
    const where = {
      where: a.label,
      ...(job.lacks === undefined ? {} : { lacked: job.lacks }),
      // Waiting for a worker to join or have room is its queue time: its
      // span read 1.7 s for a 0.4 s task behind a warm-up, queued 1 ms.
      ...(job.calledAt === undefined
        ? {}
        : { queuedMs: Math.max(0, Math.round(sent - job.calledAt)) }),
      machine: {
        cores: a.reported.cores,
        memoryBytes: a.reported.memory,
        ...(share < 1 ? { cpuShare: share } : {}),
      },
    }
    // Done once it ran there, its output in hand: its files come meanwhile,
    // and the run waits for them at its end. Waited for here, the task that
    // needed them on a worker started 2.6 s late behind a 91 MB docs build
    // (main f04866b).
    if (eager && job.req.download === 'trailing' && head.exitCode === 0 && sentLog !== undefined) {
      const landed = (async () => {
        const got = await lay()
        this.trace.slice({
          track: ORCHESTRATOR,
          name: task,
          cat: 'restore',
          from: endAt,
          to: performance.now(),
        })
        if (got === null) {
          this.sayReadsOnly(head, a.label)
          throw new Error(`no cache this machine reads gave its entry ${key}`)
        }
      })()
      const settled: Promise<void> = landed
        .catch(() => {
          // quiet: `landed` is the run's to hear
        })
        .then(() => {
          if (this.homing.get(task) === settled) this.homing.delete(task)
        })
      this.homing.set(task, settled)
      for (const c of sentLog) (c.err ? job.req.onStderr : job.req.onStdout)(c.text)
      job.resolve({ ...result(head, sentLog), outputs: { kind: 'trailing', landed }, ...where })
      return
    }
    // It declares no output and its log came with its end: nothing is left
    // to bring, and core saves its entry here from what it has, as after a
    // restore. Read back first, every test shard and lint ended a download
    // later than its worker said (main 0c7607b: 0.5 s after shard-16, the
    // run's last task).
    if (
      eager &&
      head.exitCode === 0 &&
      sentLog !== undefined &&
      job.req.outputs.files.length === 0 &&
      (job.req.outputs.workspaceFiles ?? []).length === 0
    ) {
      for (const c of sentLog) (c.err ? job.req.onStderr : job.req.onStdout)(c.text)
      // Never read here, it went up a second time as this machine's own.
      if (key === job.req.cacheKey && head.sent === true) this.o.artifacts.savedElsewhere?.(key)
      job.resolve({ ...result(head, sentLog), ...where })
      return
    }
    // Asked once: the cache's `getSaved` asks again past a stalled download
    // and a first "none", within a budget of its own.
    const log = await (eager ? lay() : this.o.artifacts.output(key)).catch((err: unknown) => {
      job.reject(err)
      return undefined
    })
    this.trace.slice({
      track: ORCHESTRATOR,
      name: task,
      cat: 'restore',
      from: endAt,
      to: performance.now(),
    })
    if (log === undefined) return
    if (log === null) {
      this.sayReadsOnly(head, a.label)
      job.reject(
        new Error(
          `${task}: ${a.label} ran it, and no cache this machine reads gave its entry: a download failed (warned above), or the workers and this machine share no remote cache the workers write`,
        ),
      )
      return
    }
    // In the order the task wrote it: replayed a stream at a time, an error
    // line came after the stdout that followed it (2026-10-25).
    for (const c of log) (c.err ? job.req.onStderr : job.req.onStdout)(c.text)
    job.resolve({
      ...result(head, log),
      ...(deferred
        ? {
            outputs: {
              kind: 'deferred' as const,
              materialize: async () => {
                // Its entry holds the log alone.
                if (head.unsent !== undefined)
                  throw new Error(`${task}: its files reached no cache: ${head.unsent}`)
                if ((await restore()) === null)
                  throw new Error(`${task}'s entry ${key} is in no cache this machine reads`)
              },
            },
          }
        : {}),
      ...where,
    })
  }

  /** What the outputs of `job`'s dependencies name. */
  private heldBy(job: Job): ((file: string) => boolean)[] {
    const nodes = this.o.nodes()
    return [...(job.up ?? upstream(nodes, job.req.taskId))].flatMap((id) => {
      const d = this.made(nodes, id)
      return d === undefined ? [] : [names(d.project, d.outputs)]
    })
  }

  /**
   * The files under `job`'s outputs written here since core handed it over, by
   * no dependency's landing: a page typed beside a generated client while a
   * worker made it was cleared, and the commit's laid over it.
   */
  private async typed(job: Job, node: TaskNode | undefined): Promise<Typed> {
    const typed: Typed = new Map()
    const { outputs, cwd } = job.req
    const since = job.takenAt
    if (since === undefined || outputs.files.length + outputs.workspaceFiles.length === 0)
      return typed
    const held = this.heldBy(job)
    const at = path.relative(this.o.root, node?.projectDir ?? cwd)
    for (const f of await outputFiles(this.o.root, at, outputs)) {
      if (held.some((h) => h(f))) continue
      const abs = path.join(this.o.root, f)
      // quiet: gone since the walk, there is nothing to keep.
      const st = await lstat(abs).catch(() => undefined)
      if (st?.isFile() !== true || writtenMs(abs, st) <= since) continue
      // quiet: the same.
      const bytes = await readFile(abs).catch(() => undefined)
      if (bytes === undefined) continue
      // Touched, linked or saved as it was, it is the last build's still.
      if (await this.untouched(job, f, bytes)) continue
      typed.set(abs, { bytes, mode: st.mode })
    }
    return typed
  }

  /** Whether `file` holds what it held as core handed `job` over. */
  private async untouched(job: Job, file: string, bytes: Buffer): Promise<boolean> {
    const start = job.starts?.filter((s) => s.file === file)
    if (start !== undefined && start.length > 0)
      return (
        start.every((s) => s.as === 'file' || s.as === 'exec') &&
        Buffer.concat(start.map((s) => Buffer.from(s.bytes ?? '', 'base64'))).equals(bytes)
      )
    this.inTree ??= listTree(this.o.root, this.o.tree)
    const oid = (await this.inTree)?.files.get(file)
    if (oid !== undefined && oid === blobId(bytes, oid.length)) return true
    const was = (await job.kept)?.get(file)
    return was !== undefined && was === heldAs(bytes)
  }

  /**
   * Read while the worker builds, so the task waits for none of it. A file
   * written before it was read is left out: what it held is not known.
   */
  private async keptAs(
    req: ExecuteRequest,
    nodes: ReadonlyMap<string, TaskNode> | undefined,
    since: number,
  ): Promise<ReadonlyMap<string, string>> {
    const was = new Map<string, string>()
    const at = path.relative(this.o.root, nodes?.get(req.taskId)?.projectDir ?? req.cwd)
    // quiet: unread, each file written meanwhile is kept as typed.
    for (const f of await outputFiles(this.o.root, at, req.outputs).catch(() => [])) {
      const abs = path.join(this.o.root, f)
      try {
        const st = await lstat(abs)
        if (!st.isFile()) continue
        const held = st.size > KEPT_BYTES ? `size ${st.size}` : heldAs(await readFile(abs))
        if (writtenMs(abs, await lstat(abs)) <= since) was.set(f, held)
      } catch {
        // quiet: the same.
      }
    }
    return was
  }

  private async putTyped(
    file: string,
    was: { bytes: Buffer; mode: number },
    job: Job,
  ): Promise<void> {
    // quiet: not laid, it is put back.
    const now = await readFile(file).catch(() => undefined)
    if (now?.equals(was.bytes) === true) return
    try {
      await mkdir(path.dirname(file), { recursive: true })
      // Laid read-only or as a link, it takes no write.
      await rm(file, { force: true })
      await writeFile(file, was.bytes)
      await chmod(file, was.mode)
    } catch (err) {
      return this.warn(
        `dte: ${job.req.taskId}: ${path.relative(this.o.root, file)}, written here while a worker ran it, could not be put back: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    job.req.onKeptEdit?.(file)
  }

  /**
   * Removes here what `task` removed where it ran, before its files are laid.
   */
  private async unlay(
    task: string,
    head: WiredResult,
    job: Job,
    node: TaskNode | undefined,
  ): Promise<void> {
    // An upstream's file the task removed there is gone here too: a restore
    // lays files, never removes one, and this disk is what core saves from.
    const ours = names(path.relative(this.o.root, node?.projectDir ?? job.req.cwd), job.req.outputs)
    if (head.removed !== undefined)
      await removeGone(this.o.root, head.removed, ours, (f) =>
        this.warn(
          `dte: ${task}: kept ${f}, which the worker removed: a link on its path leads elsewhere`,
        ),
      )
    await this.refolder(head, job, node, 'before')
  }

  /** Does here what the task did to the folders it found where it ran. */
  private async refolder(
    head: WiredResult,
    job: Job,
    node: TaskNode | undefined,
    when: 'before' | 'after',
  ): Promise<void> {
    if (head.folders === undefined) return
    const ours = names(path.relative(this.o.root, node?.projectDir ?? job.req.cwd), job.req.outputs)
    await layFolders(this.o.root, head.folders, ours, when)
  }

  /**
   * Clears what its worker cleared before `job`'s task ran: an earlier
   * run's files under its outputs, not committed ones, nested projects' or
   * its dependencies'. A restore lays files and removes none, so a file
   * the task no longer writes, or deleted (an uncached `rm -rf dist`, which
   * core cleans nothing for), stayed beside its new ones (2026-11-10).
   */
  private async clear(job: Job, node: TaskNode | undefined): Promise<void> {
    if (job.req.outputs.files.length + job.req.outputs.workspaceFiles.length === 0) return
    // `outputs.clean: false`: a miss here keeps them too.
    if (job.req.keepOutputs === true) return
    this.inTree ??= listTree(this.o.root, this.o.tree)
    const tree = await this.inTree
    // No list of the committed files: none is told from the rest.
    if (tree === undefined) return
    const held = this.heldBy(job)
    const project = path.relative(this.o.root, node?.projectDir ?? job.req.cwd)
    const nested = node === undefined ? [] : wallsOf(node, this.o.root)
    const empty: string[] = []
    const under = await outputFiles(this.o.root, project, job.req.outputs, empty)
    const { workspaceFiles } = job.req.outputs
    const tracked = trackedPastLinks(this.o.root, tree.files)
    const { cleared } = leftUnder(under, tracked, nested, held, workspaceFiles)
    for (const f of cleared) await removeLeft(path.join(this.o.root, f))
    await pruneDirs(this.o.root, project, job.req.outputs, nested, cleared, empty, (dir) =>
      held.some((h) => h(`${dir}/x`)),
    )
  }

  /**
   * Task `job` ended on `a` at `endAt`: one slice from its send, in its
   * parts (sent, restoring its dependencies, its command, saving), and
   * the cores it booked there and used.
   */
  private traceTask(a: Worker, job: Job, head: WiredResult, endAt: number): void {
    const sent = job.sentAt ?? endAt
    const began = Math.max(sent, job.startedAt ?? sent)
    const ran = Math.min(endAt, Math.max(began, job.ranAt ?? endAt))
    const command = Math.max(began, ran - Math.max(0, head.durationMs))
    this.ranAs.set(job.req.taskId, { worker: a, restoreMs: command - began, saveMs: endAt - ran })
    this.trace.slice({
      track: a.label,
      name: job.req.taskId,
      cat: 'task',
      from: sent,
      to: endAt,
      args: {
        exitCode: head.exitCode,
        durationMs: Math.round(head.durationMs),
        ...(head.cpuMs === undefined ? {} : { cpuMs: Math.round(head.cpuMs) }),
        ...(head.peakRssBytes === undefined ? {} : { peakRssBytes: head.peakRssBytes }),
        bookedCores: job.booked ?? 0,
        ...(head.cpuShare === undefined ? {} : { cpuShare: head.cpuShare }),
        ...(job.spent === undefined
          ? {}
          : { checkMs: job.spent.check, saveMs: job.spent.save, uploadMs: job.spent.upload }),
      },
      parts: [
        { name: 'sent', from: sent, to: began },
        { name: 'restore deps', from: began, to: command },
        { name: 'command', from: command, to: ran },
        { name: 'save', from: ran, to: endAt },
      ],
    })
    this.trace.use({ track: a.label, from: began, to: ran, booked: job.booked ?? 0, used: 0 })
    if (head.cpuMs !== undefined && ran > command)
      this.trace.use({
        track: a.label,
        from: command,
        to: ran,
        booked: 0,
        used: head.cpuMs / Math.max(1, head.durationMs),
      })
  }

  /**
   * Why a worker's tree is not the run's: a project of the run its tree
   * lacks first, the likely cause (a worktree without it, whose install
   * rewrote bun.lock), then the tracked files the worker changed. Two
   * hashes alone sent every worker away with no lead (2026-11-11).
   */
  private async otherTree(tree: unknown, changed: unknown): Promise<string> {
    const why = [`checked out tree ${String(tree)}, the run is on ${this.o.tree}`]
    const nodes = this.o.nodes()
    if (nodes !== undefined) {
      this.inTree ??= listTree(this.o.root, this.o.tree)
      const listed = await this.inTree
      for (const n of listed === undefined ? [] : nodes.values()) {
        const dir = path.relative(this.o.root, n.projectDir)
        if (dir === '' || dir.startsWith('..') || holds(listed!, dir)) continue
        why.push(
          `${dir} is untracked, so no worker has it: git add its project (and commit it for workers on CI)`,
        )
        break
      }
    }
    if (
      Array.isArray(changed) &&
      changed.length > 0 &&
      changed.every((f) => typeof f === 'string')
    ) {
      const named = changed.slice(0, CHANGED_NAMED).join(', ')
      why.push(
        `it changed tracked ${named}${changed.length > CHANGED_NAMED ? ' and more' : ''} after checkout, as a prepare step (an install) can`,
      )
    }
    return why.length === 1 ? why[0]! : `${why[0]}: ${why.slice(1).join('; ')}`
  }

  private onRelay(body: { type?: string; id?: string; info?: unknown }): void {
    if (body.type === 'joined') {
      const info = body.info as Partial<WorkerInfo> | null
      const id = body.id!
      // Only the worker heard why: the run sat silent and its footer said
      // none joined (2026-11-07).
      const refuse = (reason: string): void => {
        this.refused.push(reason)
        this.warn(`dte: refused worker ${typeof info?.id === 'string' ? info.id : id}: ${reason}`)
        void this.o.me
          .send(id, { type: 'refused', reason } satisfies ToWorker)
          .catch(this.unsent('refused', id))
        // One this run started is a failed start, as one that `differs` is:
        // an adapter that watches no job left the run waiting for it.
        if (typeof info?.id === 'string' && this.spawnedAt.has(info.id))
          this.failed(info.id, `refused: ${reason}`)
      }
      if (
        info?.v !== 1 ||
        !(info.id === undefined || typeof info.id === 'string') ||
        !(Number(info.cores) >= 1) ||
        !(Number(info.memory) >= 0)
      ) {
        return refuse('speaks another vx-dte protocol')
      }
      if (info.tree !== this.o.tree) {
        void this.otherTree(info.tree, info.changed).then(refuse)
        return
      }
      const platform = typeof info.platform === 'string' ? info.platform : undefined
      const sized = info.id === undefined ? undefined : this.spawnedAt.get(info.id)?.declared
      if (sized?.platform !== undefined && platform !== sized.platform) {
        return refuse(
          `runs on ${platform ?? 'no platform it names'}, and its size ${sized.size} says ${sized.platform}`,
        )
      }
      if (info.id !== undefined && this.cancelled.has(info.id)) {
        this.turnedAway.add(info.id)
        void this.o.me
          .send(id, { type: 'exit' } satisfies ToWorker)
          .catch(this.unsent('exit', info.id))
        return
      }
      // A worker this run started keeps the name it was started under;
      // one that joined on its own is numbered in the order it joined.
      const spawn = info.id === undefined ? undefined : this.spawnedAt.get(info.id)
      const asked = spawn?.at
      const taken = this.joinedLabels()
      let label = asked === undefined ? undefined : info.id
      while (label === undefined || taken.has(label)) label = `worker#${++this.joined}`
      // Workers of one host (docker()) each report the host: the size it
      // was started as is its share (Growth, 2026-10-21: 16 wide on 4 cores).
      const cores = Math.min(Number(info.cores), spawn?.declared.cpu ?? Infinity)
      const memory = Math.min(Number(info.memory), spawn?.declared.memory ?? Infinity)
      const warmUpMs = asked === undefined ? undefined : performance.now() - asked
      if (spawn !== undefined && !this.sizeHas.has(spawn.declared.size))
        this.sizeHas.set(spawn.declared.size, { cores, memory })
      this.trace.joined(
        label,
        performance.now(),
        asked,
        typeof info.booted === 'number' ? info.booted : undefined,
      )
      this.workers.set(id, {
        id,
        warmUpMs,
        joinedAt: performance.now(),
        declared: spawn?.declared,
        ...(spawn === undefined ? {} : { spawnId: info.id as string }),
        ran: 0,
        done: [],
        usage: new Usage(),
        cores,
        given: cores,
        memory,
        reported: { cores: Number(info.cores), memory: Number(info.memory) },
        platform: this.o.joinedPlace?.(spawn?.declared.size, platform) ?? platform,
        usedCores: 0,
        usedMemory: 0,
        label,
        busy: new Map(),
        started: new Set(),
        batches: 0,
        has: new Set(),
        serving: new Map(),
        sentDeps: new Map(),
        // Its name first, before any batch.
        chain: this.cache()
          .then((cache) =>
            this.o.me.send(id, {
              type: 'welcome',
              name: label,
              cache,
              ...settingsGiven(),
            } satisfies ToWorker),
          )
          .then(async () => {
            for (const files of chunks(this.o.absent ?? [], BATCH_BYTES))
              await this.o.me.send(id, { type: 'absent', files } satisfies ToWorker)
          })
          .catch(this.unsent('welcome', label)),
        sandboxes: false,
        faulty: false,
      })
      if (this.bound !== undefined) this.adopted(this.bound, this.workers.get(id)!, this.clock())
      this.o.joined?.()
    } else if (body.type === 'lost') {
      const a = this.workers.get(body.id!)
      if (a === undefined) return
      this.lose(a)
    } else {
      return
    }
    this.pumpSoon()
  }

  /** Worker `a` is gone without a word: its tasks run again elsewhere. */
  private lose(a: Worker): void {
    this.workers.delete(a.id)
    this.bound?.lost(a.label, this.clock())
    a.usage.to = performance.now()
    a.lostAt = a.usage.to
    this.trace.left(a.label, 'lost', a.usage.to)
    this.gone.push(a)
    // Its results' `end`s never come.
    for (const k of this.parts.keys()) if (k.startsWith(`${a.id}\0`)) this.parts.delete(k)
    // Its tasks run again: first, as they were first to go.
    const back: Job[] = []
    for (const j of [...a.busy.values()]) {
      const again = this.retry(a, j, 'lost')
      if (again !== undefined) back.push(again)
    }
    this.enqueue(back)
    this.o.lost?.(a.label)
    // Now, not a tick later: a worker it asks for in its place keeps the run from stranding.
    this.pump()
    // Workers that join on their own may yet join; ones this run starts
    // are all it gets.
    if (this.spawnedAt.size > 0) this.stranded(`${a.label} was lost and no worker is left`)
  }

  private async listen(): Promise<void> {
    while (!this.stop.signal.aborted) {
      let messages
      try {
        // The client asks again through faults shorter than 10 s.
        messages = await this.o.me.poll(this.stop.signal)
      } catch (err) {
        if (this.stop.signal.aborted) return
        // A relay unreachable longer has lost this run. Its tasks fail, not
        // run here: this machine may be far smaller than the workers. A rerun
        // resumes from what finished and saved.
        this.fail(`the relay is unreachable (${(err as Error).message})`)
        return
      }
      for (const { from, body } of messages) {
        if (from === 'relay') {
          this.onRelay(body as { type?: string })
          continue
        }
        const a = this.workers.get(from)
        if (a === undefined) continue
        const frame = wiredFrame(body)
        if (frame === undefined) {
          this.warn(`dte: dropped a message from ${a.label} that is not its protocol`)
          continue
        }
        // A worker's times, read against its clock as this frame left it:
        // no two machines' clocks agree.
        const now = performance.now()
        let at: number | undefined
        for (const m of frame) if ('load' in m && m.load?.at !== undefined) at = Number(m.load.at)
        const here = (t: unknown): number | undefined =>
          at === undefined || typeof t !== 'number' || !Number.isFinite(at - t)
            ? undefined
            : Math.min(now, now - (at - t))
        for (const m of frame) {
          if ('load' in m && m.load !== undefined) this.heard(a, m.load)
          if (m.type !== 'report') this.movedAt = performance.now()
          if (m.type === 'report') {
            // Every task of the batches it read that has not ended is in its
            // report: one missing it no longer runs, and goes back at once.
            const running = new Set(m.running)
            const read = Number(m.batch) || 0
            const back: Job[] = []
            for (const [t, j] of [...a.busy])
              if (
                a.started.has(t) &&
                j.ended !== true &&
                (j.batch ?? 0) <= read &&
                !running.has(t)
              ) {
                const again = this.retry(a, j, 'not in its report')
                if (again !== undefined) back.push(again)
              }
            if (back.length > 0) {
              this.enqueue(back)
              this.o.faulted?.()
              // Now, as a loss does: a worker the plan asks in its place keeps the run from stranding.
              this.pump()
              if (this.spawnedAt.size > 0)
                this.stranded(`${a.label} no longer runs a task it began and no worker is left`)
            }
            this.pumpSoon()
          } else if (m.type === 'ran') {
            // Its command ended: its cores are the next task's while it saves.
            const j = a.busy.get(m.task)
            if (j === undefined) continue
            this.begun(a, m.task)
            this.unhold(a, j)
            if (j.copy !== true) this.bound?.finished(m.task, this.clock())
            // Its worker still says it holds it while it saves.
            j.startedAt = here(m.startedAt) ?? j.startedAt ?? now
            j.ranAt = here(m.ranAt) ?? now
            this.pumpSoon()
          } else if (m.type === 'differs') {
            // Refused as another tree is: it began nothing, so its tasks go
            // back with no fault, to workers that answer alike. One this run
            // started is a failed start: its replacements are bounded, then
            // the run says no worker could start.
            this.refused.push(m.reason)
            this.warn(`dte: refused worker ${a.label}: ${m.reason}`)
            this.post(a, { type: 'refused', reason: m.reason })
            a.started.clear()
            this.workers.delete(a.id)
            this.bound?.lost(a.label, this.clock())
            a.usage.to = performance.now()
            this.trace.left(a.label, 'refused', a.usage.to)
            for (const k of this.parts.keys()) if (k.startsWith(`${a.id}\0`)) this.parts.delete(k)
            const back: Job[] = []
            for (const j of [...a.busy.values()]) {
              const again = this.retry(a, j, 'refused')
              if (again !== undefined) back.push(again)
            }
            this.enqueue(back)
            if (this.spawnedAt.has(a.label)) this.failed(a.label, `refused: ${m.reason}`)
            else this.pump()
            this.pumpSoon()
            break
          } else if (m.type === 'fault') {
            const j = a.busy.get(m.task)
            if (j === undefined) continue
            // Said at once: a worker started by hand that faulted (a leftover it
            // could not clear) left the run waiting for another worker, the
            // cause only in that worker's own log.
            this.warn(`dte: ${a.label} could not run ${m.task}: ${printable(m.reason)}`)
            // It began it whether or not its `start` came first.
            this.begun(a, m.task)
            if (this.retry(a, j, m.reason) !== undefined) this.enqueue([j])
            if (a.faulty) this.o.faulted?.()
            // Now, as a loss does: a worker the plan asks in its place keeps the run from stranding.
            this.pump()
            if (a.faulty && this.spawnedAt.size > 0)
              this.stranded(
                `${a.label} could not run ${m.task} (${m.reason}) and no worker is left`,
              )
            this.pumpSoon()
          } else if (m.type === 'part') {
            a.usage.messagesOut++
            a.usage.bytesOut += bytesOf(m)
            const k = `${from}\0${m.task}`
            const held = this.parts.get(k) ?? {}
            for (const list of PART_LISTS) {
              const items = m[list] as readonly unknown[] | undefined
              if (items !== undefined) held[list] = [...(held[list] ?? []), ...items]
            }
            this.parts.set(k, held)
          } else if (m.type === 'end') {
            a.usage.messagesOut++
            a.usage.bytesOut += bytesOf(m)
            const k = `${from}\0${m.task}`
            const held = this.parts.get(k)
            this.parts.delete(k)
            const result: Record<string, unknown> = { ...m.result }
            for (const list of PART_LISTS) {
              const items = m.result[list] as readonly unknown[] | undefined
              if (held?.[list] !== undefined) result[list] = [...held[list], ...(items ?? [])]
            }
            // Not awaited: one task's restore holds no other message.
            const j = a.busy.get(m.task)
            if (j !== undefined) {
              j.ended = true
              const sp = m.spent
              if (
                typeof sp === 'object' &&
                sp !== null &&
                [sp.check, sp.save, sp.upload].every((n) => Number.isFinite(n) && n >= 0)
              )
                j.spent = { check: sp.check, save: sp.save, upload: sp.upload }
              const began = here(m.startedAt)
              const ran = here(m.ranAt)
              if (began !== undefined) j.startedAt = began
              if (ran !== undefined) j.ranAt = ran
            }
            void this.finish(
              a,
              m.task,
              m.key,
              result as WiredResult,
              here(m.endedAt),
              wiredLog(m.log),
            )
          }
        }
      }
      this.stall()
    }
  }

  /** A task handed over and not ended, or one still to come. */
  inFlight(): boolean {
    if (this.waiting.size > 0 || this.handed.size > 0) return true
    for (const a of this.workers.values()) if (a.busy.size > 0) return true
    return this.bound !== undefined && !this.bound.over()
  }

  /** The worker running a task; `null` while it waits, here or in a worker's queue, for one to begin it. */
  where(taskId: string): string | null | undefined {
    for (const a of this.workers.values()) {
      const job = a.busy.get(taskId)
      if (job !== undefined && job.copy !== true) return a.started.has(taskId) ? a.label : null
    }
    return this.waiting.has(taskId) || this.handed.has(taskId) ? null : undefined
  }

  /**
   * Core's cache probe answered: `left` placed tasks no cache holds or none
   * answered for, `misses` of them found in none. Said in the footer: main
   * d0cdc2c asked 15 workers for 119 tasks, 91 restored, and no line said
   * what the probe had answered (2026-10-23).
   */
  probed(left: number, misses: number): void {
    if (this.probe !== undefined) return
    this.probe = { at: performance.now() - this.startedAt, left, misses }
    this.trace.mark(ORCHESTRATOR, 'cache probe', { remaining: left, misses })
  }

  /** The run asks for `workers` more for `tasks` it knows miss, its plan ending in `endsInMs`. */
  asked(
    workers: number,
    tasks: number,
    measured: number,
    endsInMs: number,
    unmeasured: readonly string[] = [],
  ): void {
    if (this.asks.length === 0) this.unmeasured = unmeasured
    this.asks.push({ at: performance.now() - this.startedAt, workers, tasks, measured, endsInMs })
    this.trace.mark(ORCHESTRATOR, `ask ${workers} worker${workers === 1 ? '' : 's'}`, {
      tasks,
      measured,
      planEndsInMs: Math.round(endsInMs),
    })
  }

  /**
   * The planner made, in the profile: what history said of each task and
   * each size's warm-up (`input`), from which `scripts/fixture.ts` replays
   * the run in the sim.
   */
  planning(input: {
    readonly tasks: readonly {
      id: string
      ms?: number
      afterMs?: number
      cores: number
      memory: number
    }[]
    readonly warmUps: Readonly<Record<string, number>>
    /** Each size's join spread an earlier run learned (`measures.ts` `spreadId`). */
    readonly spreads?: Readonly<Record<string, number>>
    /** Each size's pace an earlier run learned (`measures.ts` `paceId`). */
    readonly paces?: Readonly<Record<string, number>>
    /** Each size's spread of took / history an earlier run learned (`measures.ts` `paceSpreadId`). */
    readonly paceSpreads?: Readonly<Record<string, number>>
  }): void {
    this.trace.mark(ORCHESTRATOR, 'plan', {
      tasks: input.tasks.length,
      input: JSON.stringify(input),
    })
  }

  /** Planning goes on: something outside the orchestrator changed (history, the run's work). */
  poke(): void {
    this.pumpSoon()
  }

  /** `demand` asked the adapter for worker `id` (`WorkerSpawn.id`). */
  spawned(id: string, declared: Declared): void {
    // No join limit and no ask in its place: a worker asked is waited on
    // until its job ends (`failed`) or the run does. Given up and asked
    // again, a queued job took a runner only to be told to exit (2026-11-19).
    this.spawnedAt.set(id, { at: performance.now(), declared })
  }

  /**
   * Workers `ids` leave (`exit`) if still idle, and each faulty idle one:
   * none comes back. Of `ids`, each started and not joined is cancelled:
   * the ones returned, for the adapter to stop; one that joins anyway is
   * told to exit at once.
   */
  release(ids: Iterable<string>): string[] {
    for (const a of this.workers.values()) if (a.faulty && a.busy.size === 0) this.letGo(a)
    const joined = this.joinedLabels()
    const cancelled: string[] = []
    for (const id of ids) {
      const a = this.workers.get(id)
      if (a !== undefined) {
        if (a.busy.size === 0) this.letGo(a)
      } else if (
        this.spawnedAt.has(id) &&
        !joined.has(id) &&
        !this.unstarted.has(id) &&
        !this.unstoppable.has(id)
      ) {
        this.cancelled.add(id)
        this.cancelledAt.set(id, performance.now())
        cancelled.push(id)
        this.trace.unstarted(id, this.spawnedAt.get(id)!.at, 'cancelled: not needed')
      }
    }
    return cancelled
  }

  /**
   * Of `ids`, let go before they joined, those its adapter could not stop
   * (`DteAdapter.cancel`): each counts as starting again and is taken when
   * it joins. The ones returned; one told to exit already is gone.
   */
  leftRunning(ids: Iterable<string>): string[] {
    const out: string[] = []
    for (const id of ids)
      if (this.cancelled.has(id) && !this.turnedAway.has(id)) {
        this.cancelled.delete(id)
        this.unstoppable.add(id)
        out.push(id)
        // the planner counts it again: its setup is paid
        const declared = this.spawnedAt.get(id)?.declared
        if (declared !== undefined)
          this.bound?.adopt(id, declared.size, placeOf(declared), declared.cpu, this.clock())
      }
    if (out.length > 0) this.pumpSoon()
    return out
  }

  private letGo(a: Worker): void {
    this.workers.delete(a.id)
    this.bound?.lost(a.label, this.clock())
    a.usage.to = performance.now()
    this.trace.left(a.label, 'left', a.usage.to)
    this.gone.push(a)
    this.retired.add(a)
    this.post(a, { type: 'exit' })
    this.dropUnserved()
  }

  /**
   * Worker `id` will not join: its start failed or it exited first. One that
   * joined is lost now, not when the relay stops hearing it (20 s, its tasks
   * waiting).
   */
  failed(id: string, reason: string): void {
    if (this.ended || this.cancelled.has(id)) return
    const live = [...this.workers.values()].find((a) => a.label === id)
    if (live !== undefined) {
      this.lose(live)
      this.pumpSoon()
      return
    }
    // Gone already: its job ending says nothing new.
    if (this.gone.some((a) => a.label === id) || this.unstarted.has(id)) return
    this.unstarted.set(id, reason)
    const asked = this.spawnedAt.get(id)?.at
    if (asked !== undefined) this.trace.unstarted(id, asked, reason)
    // A checkout, an install or a join can fail on the network; a few more
    // workers get a go. Failing that often, the setup is broken: none more.
    if (this.restarts < RESTARTS) {
      this.restarts++
      this.bound?.lost(id, this.clock())
      this.o.lost?.(id)
      this.pump()
    } else {
      const declared = this.spawnedAt.get(id)?.declared
      if (declared !== undefined) {
        this.spent.set(placeOf(declared), `no worker could start: ${id} ${reason}`)
        this.spentSizes.add(declared.size)
      }
      // The plan had it starting for good, and held a wide task for it.
      this.bound?.lost(id, this.clock())
      // A task that waited for a bigger worker may take one it has now, or a new one of a size
      // that does start: asked before `stranded` counts who is left.
      this.pump()
    }
    this.stranded(`no worker could start: ${id} ${reason}`)
  }

  /** Places (a platform or worker type) no further worker is asked for, and why. */
  private readonly spent = new Map<string, string>()

  /** The sizes whose worker was the failed start past `RESTARTS`: none more of one is asked for. */
  private readonly spentSizes = new Set<string>()

  /** Why no worker can take a task of `place` any more; undefined while one can or may. */
  private unserved(place: string | undefined): string | undefined {
    // No place: any worker takes it, and every size is of one platform (`homeOf`).
    const mine = (p: string | undefined): boolean => place === undefined || p === place
    const why = place === undefined ? [...this.spent.values()][0] : this.spent.get(place)
    if (why === undefined) return undefined
    if ([...this.workers.values()].some((a) => !a.faulty && mine(a.platform))) return undefined
    const joined = this.joinedLabels()
    for (const [id, { declared }] of this.spawnedAt)
      if (mine(placeOf(declared)) && this.starting(id, joined)) return undefined
    return why
  }

  /** Nothing online that takes work, none still starting: no task can run. */
  private stranded(reason: string): void {
    const joined = this.joinedLabels()
    const starting = [...this.spawnedAt.keys()].some((s) => this.starting(s, joined))
    const working = [...this.workers.values()].some((a) => !a.faulty || a.busy.size > 0)
    if (!working && !starting) this.fail(reason)
    else this.dropUnserved()
  }

  /** Each waiting task whose place lost its last worker, and gets no other, fails with the reason. */
  private dropUnserved(): void {
    if (this.spent.size === 0) return
    for (const [id, j] of [...this.waiting]) {
      const why = this.unserved(j.need.platform)
      if (why === undefined) continue
      this.waiting.delete(id)
      j.reject(new Error(why))
      this.bound?.drop(id, this.clock())
    }
  }

  /** Every task sent here and not done fails with `reason`; later ones too. */
  private fail(reason: string): void {
    const now = performance.now()
    for (const a of this.workers.values()) {
      for (const j of a.busy.values()) j.reject(new Error(reason))
      // Lost, keeping what it ran: dropped, the footer read it as never joined.
      a.usage.to = now
      this.trace.left(a.label, 'lost', now)
      this.gone.push(a)
    }
    for (const j of this.waiting.values()) j.reject(new Error(reason))
    this.waiting.clear()
    this.workers.clear()
    this.lost = reason
  }

  /** Why the relay was given up on; then every task runs here. */
  lost: string | undefined
}

/**
 * A worker's frame as messages the loop reads without throwing, or undefined:
 * the relay carries it, and a null body or a `part` list that was no array
 * threw out of the loop and ended the run on a TypeError.
 */
function wiredFrame(body: unknown): ToOrchestrator[] | undefined {
  const record = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!record(body)) return undefined
  const frame = body['type'] === 'together' ? body['messages'] : [body]
  if (!Array.isArray(frame)) return undefined
  for (const m of frame as unknown[]) {
    if (!record(m) || typeof m['type'] !== 'string') return undefined
    if (m['load'] !== undefined && !record(m['load'])) return undefined
    if (m['type'] === 'report') {
      if (!Array.isArray(m['running'])) return undefined
    } else if (['ran', 'fault', 'differs', 'part', 'end'].includes(m['type'])) {
      if (typeof m['task'] !== 'string') return undefined
      const lists = m['type'] === 'end' ? m['result'] : m
      if (!record(lists)) return undefined
      if (PART_LISTS.some((l) => lists[l] !== undefined && !Array.isArray(lists[l])))
        return undefined
    }
  }
  return frame as ToOrchestrator[]
}

/** An `end`'s `log` as chunks, or undefined when it is not one: a worker's word, checked. */
function wiredLog(log: unknown): CapturedChunk[] | undefined {
  if (!Array.isArray(log)) return undefined
  const out: CapturedChunk[] = []
  for (const c of log as unknown[]) {
    if (typeof c !== 'object' || c === null) return undefined
    const { text, err } = c as { text?: unknown; err?: unknown }
    if (typeof text !== 'string' || typeof err !== 'boolean') return undefined
    out.push({ text, err })
  }
  return out
}

/** `text` after a colon and a line break, or nothing when there is none. */
function said(text: string): string {
  const t = text.replace(/\n+$/, '')
  return t === '' ? '' : `:\n${t}`
}

function result(r: WiredResult, log: readonly CapturedChunk[]): ExecuteResult {
  const {
    cpuShare: _,
    removed: __,
    unread: ___,
    unsent: ____,
    copy: _____,
    folders: ______,
    unwritten: _______,
    ...rest
  } = r
  const violations = (r.violations ?? []).map((v) => ({ ...v, timestamp: new Date(v.timestamp) }))
  const of = (err: boolean) =>
    log
      .filter((c) => c.err === err)
      .map((c) => c.text)
      .join('')
  return { ...rest, stdout: of(false), stderr: of(true), violations, outputs: { kind: 'disk' } }
}

/**
 * A worker's `cpuShare`, read at the boundary: in (0, 1], else 1. A twentieth
 * at least: a share that small is a misread, and dividing by it would book
 * a task a whole machine.
 */
function shareOf(share: unknown): number {
  return typeof share === 'number' && share > 0 && share <= 1 ? Math.max(0.05, share) : 1
}

/** The `SETTINGS` this run's environment names, for its workers. */
function settingsGiven(): { settings?: Record<string, string> } {
  const set = SETTINGS.flatMap((n) => {
    const v = process.env[n]
    return v === undefined || v === '' ? [] : [[n, v] as const]
  })
  return set.length === 0 ? {} : { settings: Object.fromEntries(set) }
}

/** What a task that is not a cache hit to be is saved under: of this run, task and send, so no lookup ever finds it. */
export function runKey(run: string, task: string, send = 0): string {
  const id = send === 0 ? `vx-dte\0${run}\0${task}` : `vx-dte\0${run}\0${task}\0${send}`
  return Bun.hash.xxHash3(id).toString(16).padStart(16, '0')
}

/** Where `node`'s outputs stop, root-relative: core's own answer, which counts projects this run leaves out. */
export function wallsOf(node: TaskNode, root: string): string[] {
  return (node.outputWalls ?? []).map((d) => path.relative(root, d)).sort()
}

/** A tree's files, each path with its identity as core keys it, and its submodules' (gitlinks); `dirs` once asked. */
type Tree = { files: Map<string, string>; links: string[]; dirs?: Set<string> }

/** Whether `tree` has a file under `dir`, or `dir` in a submodule (checked out or not, its own say). */
function holds(tree: Tree, dir: string): boolean {
  if (tree.dirs === undefined) {
    const dirs = (tree.dirs = new Set<string>())
    const above = (f: string): void => {
      for (let d = path.posix.dirname(f); d !== '.' && !dirs.has(d); d = path.posix.dirname(d))
        dirs.add(d)
    }
    for (const f of tree.files.keys()) above(f)
    for (const l of tree.links) above(l)
  }
  return tree.dirs.has(dir) || tree.links.some((l) => dir === l || dir.startsWith(`${l}/`))
}

/**
 * `tree`'s files and submodules under `root`, relative to it; undefined when
 * git cannot list it. A hook's `GIT_DIR` dropped (`repoEnv`): kept, git took
 * `root` for the checkout's top, listed paths from the repository's, and every
 * task keying a file of a subdirectory workspace was refused as untracked.
 */
export async function listTree(root: string, tree: string): Promise<Tree | undefined> {
  let p
  try {
    p = Bun.spawn(['git', 'ls-tree', '-r', '-z', tree], {
      cwd: root,
      env: repoEnv(root),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
  } catch {
    // quiet: no git, or no root, is git unable to say.
    return undefined
  }
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
  if (code !== 0) return undefined
  const files = new Map<string, string>()
  const links: string[] = []
  for (const e of out.split('\0')) {
    const tab = e.indexOf('\t')
    if (tab === -1) continue
    const name = e.slice(tab + 1)
    // `<mode> <type> <oid>`: core's identity is the OID, the mode before it unless a plain file's.
    const [mode, , oid] = e.slice(0, tab).split(' ')
    if (mode === '160000') links.push(name)
    else files.set(name, mode === '100644' ? oid! : `${mode}:${oid}`)
  }
  return { files, links }
}

/** Each distinct `exec.sandbox` of the run, for a worker's sandbox runtime. */
function sandboxConfigs(nodes: ReadonlyMap<string, TaskNode> | undefined): SandboxConfig[] {
  const seen = new Map<string, SandboxConfig>()
  for (const n of nodes?.values() ?? []) {
    const s = n.config.exec?.sandbox
    if (s !== undefined) seen.set(JSON.stringify(s), s)
  }
  return [...seen.values()]
}

/**
 * A task and an uncached upstream it `needed` where it runs, which `at` says
 * cannot run where the task does (its `exec.worker` or `exec.platforms`):
 * the task runs where the upstream ran, or runs it again where it runs
 * itself. Undefined when none.
 */
export function apart(
  nodes: ReadonlyMap<string, TaskNode>,
  at: Places,
): { upstream: string; dependant: string } | undefined {
  const runs = (n: TaskNode): boolean =>
    n.config.exec?.command !== undefined && n.config.exec.persistent === undefined
  const named = [...nodes.values()].filter(
    (n) => runs(n) && n.config.cache !== true && bound(nodes, n),
  )
  if (named.length === 0) return undefined
  const below = new Map<string, string[]>()
  for (const n of nodes.values())
    for (const d of n.deps) {
      const of = below.get(d)
      if (of === undefined) below.set(d, [n.id])
      else of.push(n.id)
    }
  for (const u of named) {
    const seen = new Set<string>()
    const walk = [...(below.get(u.id) ?? [])]
    for (let id = walk.pop(); id !== undefined; id = walk.pop()) {
      if (seen.has(id)) continue
      seen.add(id)
      const d = nodes.get(id)
      if (d === undefined) continue
      if (runs(d) && needed(nodes, id, at).has(u.id) && at.apart?.(u, d) === true)
        return { upstream: u.id, dependant: id }
      walk.push(...(below.get(id) ?? []))
    }
  }
  return undefined
}

/**
 * Every task `id` depends on, transitively, each after its own
 * dependencies: the order a worker restores them in. Dependant first, an
 * additive task's rewrite of its upstream's file was undone by the
 * upstream's restore, and its dependants read the old bytes (2026-10-25).
 */
function upstream(nodes: ReadonlyMap<string, TaskNode> | undefined, id: string): Set<string> {
  const seen = new Set<string>()
  const out = new Set<string>()
  const walk = (t: string): void => {
    for (const d of nodes?.get(t)?.deps ?? []) {
      if (seen.has(d)) continue
      seen.add(d)
      walk(d)
      out.add(d)
    }
  }
  walk(id)
  return out
}

/** What `id` depends on with no cached task between. */
function uncachedWay(nodes: ReadonlyMap<string, TaskNode>, id: string): ReadonlySet<string> {
  const seen = new Set<string>()
  const stack = [...(nodes.get(id)?.deps ?? [])]
  while (stack.length > 0) {
    const d = stack.pop()!
    if (seen.has(d)) continue
    seen.add(d)
    const n = nodes.get(d)
    if (n?.config.exec?.command === undefined || n.config.cache !== true)
      stack.push(...(n?.deps ?? []))
  }
  return seen
}

/**
 * Whether `reader` may read an output of `up`. Only one that folds no
 * dependency's key (`inputs.tasks: []`) names all it reads: the key of any
 * other answers for the files behind it unnamed, and `vx lock` refuses to
 * name them. Taken for one that read none, a build was saved without the
 * setup's files (2026-12-24).
 */
const mayName = (reader: TaskNode, up: TaskNode, root: string): boolean =>
  reader.config.inputs?.tasks?.length !== 0 ||
  up.config.outputs === undefined ||
  mayMeet(
    root,
    { project: path.relative(root, reader.projectDir), ...reader.config.inputs },
    { project: path.relative(root, up.projectDir), ...up.config.outputs },
  )

/** Each graph's `needed`, walked once a task. */
const neededBy = new WeakMap<ReadonlyMap<string, TaskNode>, Map<string, ReadonlySet<string>>>()

/**
 * The uncached upstreams `id` needs to have run on its own worker (`leaves`),
 * and those they need there, each after its own dependencies. One that
 * `apart` keeps off that worker is not needed behind a cached task, whose
 * files travel: a Linux bundle was refused for the setup of the Mac build
 * before it (2026-12-24).
 */
function needed(
  nodes: ReadonlyMap<string, TaskNode> | undefined,
  id: string,
  at: Places,
): ReadonlySet<string> {
  const node = nodes?.get(id)
  if (nodes === undefined || node === undefined) return new Set()
  let memo = neededBy.get(nodes)
  if (memo === undefined) neededBy.set(nodes, (memo = new Map()))
  let had = memo.get(id)
  if (had === undefined) {
    const up = upstream(nodes, id)
    const want = new Set<string>()
    let near: ReadonlySet<string> | undefined
    for (const d of up) {
      const u = nodes.get(d)!
      if (!leaves(nodes, u, node)) continue
      if (
        at.apart?.(u, node) === true &&
        !(near ??= uncachedWay(nodes, id)).has(d) &&
        !sharesServer(nodes, u, node) &&
        // A server it uses starts beside it, and reads its own inputs there.
        ![node, ...serversOf(nodes, id, true).map((sv) => nodes.get(sv)!)].some((n) =>
          mayName(n, u, at.root),
        )
      )
        continue
      want.add(d)
      for (const n of needed(nodes, d, at)) want.add(n)
    }
    memo.set(id, (had = new Set([...up].filter((d) => want.has(d)))))
  }
  return had
}

/** Whether worker `a` takes tasks of `need`'s platform. */
const takes = (a: Worker, { need }: { need: Need }): boolean =>
  !a.faulty && (need.platform === undefined || a.platform === need.platform)

/** A size naming no platform is this machine's, as `dte()` planned it. */
const placeOf = (d: Declared): string => d.place ?? d.platform ?? hostPlatform()
/** The probes a task's key folds: a worker that answers otherwise fails it (C-2). */
function runtimeOrders(req: ExecuteRequest): { runtime?: RuntimeOrder[] } {
  const inputs = req.inputs
  if (inputs === undefined) return {}
  const runtime: RuntimeOrder[] = [
    ...inputs.runtime.map((r) => ({ command: r.command, output: r.output })),
    ...inputs.workspaceRuntime.map((r) => ({
      command: r.command,
      output: r.output,
      workspace: true as const,
    })),
  ]
  return runtime.length === 0 ? {} : { runtime }
}

/**
 * `env` as it travels: no unset name, and no name whose value is the
 * worker's (`HOST_ENV`) unless `define` sets it or the task keys it
 * (`keyed`). A defined `HOME` ran with the worker's own, saved under a key
 * that folded the defined one (2026-10-24); a keyed `XDG_CONFIG_HOME` did
 * the same (2026-11-07).
 */
function defined(
  env: NodeJS.ProcessEnv,
  define: Readonly<Record<string, string>>,
  keyed: readonly string[] = [],
): Record<string, string> {
  // No prototype: on `{}`, a name `__proto__` hit the setter and was not sent.
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && (!HOST_ENV.includes(k) || k in define || keyed.includes(k))) out[k] = v
  return out
}

/**
 * The `HOST_ENV` names the task's `inputs.env` keys: their value is this
 * machine's, as keyed. A pattern (`TMP*`) keys every name it covers, the ones
 * unset here as unset: the worker's own TMPDIR ran under a key that saw none.
 */
function hostKeyed(req: ExecuteRequest, patterns: readonly string[] = []): string[] {
  const keyed = new Set((req.inputs?.env ?? []).map((e) => e.name))
  const covers = patterns.filter((p) => p.includes('*') && !p.startsWith('!')).map(envPattern)
  const excluded = excludedBy(patterns)
  return HOST_ENV.filter((k) => keyed.has(k) || (covers.some((re) => re.test(k)) && !excluded(k)))
}

/** An env name or pattern; the schema allows letters, digits, `_` and `*`: nothing to escape. */
const envPattern = (p: string): RegExp => new RegExp(`^${p.split(/\*+/).join('[A-Za-z0-9_]*')}$`)

/** The `HOST_ENV` names a task's `passThrough` takes back; never PATH, as on this machine. */
function takenBack(
  passThrough: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>>,
  define: Readonly<Record<string, string>>,
): string[] {
  const excluded = excludedBy(passThrough)
  return HOST_ENV.filter(
    (k) => k !== 'PATH' && excluded(k) && env[k] === undefined && !(k in define),
  )
}

/** Whether a `!` entry of an env list takes a name back. */
function excludedBy(patterns: readonly string[] = []): (name: string) => boolean {
  const taken = patterns.filter((p) => p.startsWith('!')).map((p) => envPattern(p.slice(1)))
  return (name) => taken.some((re) => re.test(name))
}
