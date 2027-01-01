import { lstatSync, type Stats } from 'node:fs'
import path from 'node:path'
import {
  digestOf,
  identityOf,
  isFileOrLink,
  keptStart,
  leftAlone,
  notedCommitted,
  removedLast,
  cameBack,
  endedWithout,
  wipedSince,
  wroteLast,
} from './committed-notes.js'
import type { ExecConfig, InputStability, TaskConfig } from '../config.js'
import {
  type FoldMemo,
  FILE_HASH_RACY_MS,
  FileLooks,
  maySettle,
  momentNow,
  noticeClockStep,
  racyWindowMs,
  type StampProbe,
  stampGrainMs,
  WORKSPACE_OUTPUT_PREFIX,
} from '../memo/index.js'
import {
  type ProjectFilesCache,
  type WorkspaceFilesCache,
  ABSENT_INPUT,
  absentOr,
  addedInput,
  behindLink,
  type Reached,
  workspaceSpelling,
  committedOutputOids,
  stagedDeletions,
  listInputsAhead,
  filesToken,
  foldHead,
  hashFileSeen,
  linkedHasher,
  type LinkedHasher,
  hashFilesOf,
  type InputListing,
  type CacheKeyInput,
  type CacheLayer,
  resolveInputs,
  type ResolveInputsArgs,
  type GitFilesCache,
  type OnProbeWait,
  type TaskInputComponent,
  changedNames,
} from '../cache/index.js'
import type { InputFile, TaskInputs } from '../exec/index.js'
import {
  idOfTask,
  isGroupTask,
  KeyFailed,
  standInsOf,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import { GROUP_VIA } from '../history/index.js'
import {
  isUserError,
  keysSorted,
  lstatOrAbsent,
  maskedCommand,
  memoParts,
  outputMatcher,
  printable,
  realPath,
  relPosix,
  secretMask,
  span,
  onNetworkFs,
  taskEnvSource,
  UserError,
  xxh3hex,
  machineParallelism,
  staticPrefix,
} from '../util/index.js'
import { VERSION } from '../version.js'
import { outputsLeft } from './run-report.js'
import { taskTimeoutMs, timeoutOwner } from './task-process.js'
import type { DependencyClosure } from './dependency-closure.js'
import type { TrailingOutputs } from './trailing-outputs.js'
import { writtenInputs } from './unkeyed-outputs.js'
import { closureOf, expandGroupUpstream, filterUpstreamHashes } from './upstream.js'

/**
 * Per-run memos for what does not change across tasks:
 * - `projectFiles`: by project and input declaration (`ProjectFilesCache`).
 * - `taskConfig`: by resolved-config identity; a WeakMap, freed with the run.
 *   Optional: the helpers compute fresh without it.
 */
export interface HashCache {
  taskConfig: WeakMap<TaskConfig, string>
  runtime: Map<string, Promise<string>>
  workspaceRuntime: Map<string, Promise<string>>
  workspaceFiles: WorkspaceFilesCache
  projectFiles: ProjectFilesCache
  /** Each task's last key by its probe, across runs (the local cache's `FoldMemo`). */
  folds?: FoldMemo | undefined
  /**
   * The token of the remembered graph the run's nodes are (graph-memo.ts),
   * while no plugin or flag has edited them since.
   */
  graph?: string | undefined
}

/**
 * Whether a task keeps its outputs (`outputs.clean: false`): its own setting,
 * else the workspace's. Every reader asks here: one that read the task's alone
 * cleared a `dist` the workspace said to keep.
 */
export function keepsOutputs(node: TaskNode, workspaceClean: boolean | undefined): boolean {
  return (node.config.outputs?.clean ?? workspaceClean ?? true) === false
}

/**
 * The workspace `outputs.clean` after the config stage: a task without its own
 * runs under it, so its key folds it (`hashableConfig`). Beside `HashCache`,
 * which is the package's surface.
 */
const workspaceClean = new WeakMap<HashCache, boolean>()

/** The workspace's `outputs.clean` the run's keys were derived under. */
export function workspaceCleanOf(hashCache: HashCache): boolean | undefined {
  return workspaceClean.get(hashCache)
}

/**
 * The `inputs.stability.strategy` from `VX_INPUTS_STABILITY_STRATEGY` (beating
 * the task's) and the workspace (beaten by it): it decides which saves are
 * kept, so a key folds the one the task runs under.
 */
const inputStrategies = new WeakMap<HashCache, InputStrategies>()

type InputStrategy = InputStability['strategy']
type InputStrategies = { run?: InputStrategy; workspace?: InputStrategy }

/** The run-level `inputs.stability.strategy` values the run's keys were derived under. */
export function inputStrategiesOf(hashCache: HashCache): InputStrategies | undefined {
  return inputStrategies.get(hashCache)
}

/** The run's timeout (`run.timeout`), for a task without `exec.timeout`: it bounds probes too. */
const runTimeouts = new WeakMap<HashCache, number>()

/** Where the run says which probe it waits for. */
const probeWarns = new WeakMap<HashCache, (line: string) => void>()

/** Each task's unfolded dependencies whose outputs it reads (`unkeyedWriters`). */
const writersOf = new WeakMap<HashCache, ReadonlyMap<string, readonly TaskNode[]>>()

/** Set once the run's graph is whole, before any key is taken. */
export function setUnkeyedWriters(
  hashCache: HashCache,
  writers: ReadonlyMap<string, readonly TaskNode[]> | undefined,
): void {
  if (writers === undefined) writersOf.delete(hashCache)
  else writersOf.set(hashCache, writers)
}

function unkeyedWritersOf(args: ComputeHashArgs): readonly TaskNode[] | undefined {
  return args.hashCache === undefined ? undefined : writersOf.get(args.hashCache)?.get(args.node.id)
}

/**
 * The token of a task's files, or undefined where git's listing is not all of
 * them: a file an unfolded dependency wrote that git ignores moves no token.
 */
function tokenOf(args: ComputeHashArgs): string | undefined {
  return unkeyedWritersOf(args) === undefined && goneStarts(args) === undefined
    ? filesToken(inputsArgs(args))
    : undefined
}

/** Set once the run's settings are resolved, before any key is taken. */
export function setRunProbes(
  hashCache: HashCache,
  ms: number | undefined,
  warn: (line: string) => void,
): void {
  probeWarns.set(hashCache, warn)
  if (ms === undefined) runTimeouts.delete(hashCache)
  else runTimeouts.set(hashCache, ms)
}

export function createHashCache(
  folds?: FoldMemo,
  cleanOutputs?: boolean,
  strategies?: InputStrategies,
): HashCache {
  const hashCache: HashCache = {
    taskConfig: new WeakMap(),
    runtime: new Map(),
    workspaceRuntime: new Map(),
    workspaceFiles: new Map(),
    projectFiles: new Map(),
    folds,
  }
  if (cleanOutputs !== undefined) workspaceClean.set(hashCache, cleanOutputs)
  if (strategies?.run !== undefined || strategies?.workspace !== undefined)
    inputStrategies.set(hashCache, strategies)
  return hashCache
}

export interface ComputeHashArgs {
  node: TaskNode
  upstream: TaskOutcome[]
  workspaceRoot: string
  cache: CacheLayer
  forwardArgs?: readonly string[] | undefined
  nestedProjectDirs: string[]
  gitFilesCache?: GitFilesCache | undefined
  hashCache?: HashCache | undefined
  /**
   * When provided, each `CacheKeyInput` component is pushed here as
   * `cache.key()` folds it, so the persisted set cannot drift from the key.
   */
  captureInto?: TaskInputComponent[]
  /**
   * The run's tasks whose runtime probes may read an upstream's writes
   * (`probesAfterWrites`): such a task's probes are answered for it alone,
   * after its upstream ran, never from the run's shared memo.
   */
  probesAfterWrites?: ReadonlySet<string> | undefined
  /** The run's tasks below this one, for what an executor is handed; never folded. */
  closure?: DependencyClosure | undefined
  /** The run's files still on their way here, which no key may read half of. */
  trailing?: TrailingOutputs | undefined
}

/** The tasks whose outputs a command here finds on disk. */
const upstreamOf = (args: ComputeHashArgs): TaskOutcome[] =>
  args.closure?.of(args.upstream) ?? closureOf(args.upstream, () => undefined)

/** A key derivation whose throw is the task's `KeyFailed`: its command never ran. */
export async function keyOf<T>(derived: Promise<T>): Promise<T> {
  try {
    return await derived
  } catch (err) {
    throw new KeyFailed(err)
  }
}

/**
 * The git snapshots each task's last key took its files from, by node:
 * references to the run cache's own arrays. A save asks
 * whether a dependency's inputs moved from a listing taken when it first
 * asks. Once the run dropped the snapshot (an unsandboxed command's
 * undeclared writes, a withheld save), that listing is the tree as it is
 * then, and a file the key read and a branch switch deleted in between was
 * in neither it nor its new names (`goneSinceKey`).
 */
const keySnapshots = new WeakMap<TaskNode, readonly string[]>()
const keyWorkspaceSnapshots = new WeakMap<TaskNode, readonly string[]>()

const keyAbsent = new WeakMap<TaskNode, ReadonlySet<string>>()

interface KeySnapshots {
  own: readonly string[] | undefined
  ws: readonly string[] | undefined
  /** Inputs the snapshots name that the key's own listing found absent: it folded none of them. */
  absent?: ReadonlySet<string>
}

function noteKeySnapshots(node: TaskNode, taken: KeySnapshots): void {
  if (taken.own !== undefined) keySnapshots.set(node, taken.own)
  else keySnapshots.delete(node)
  if (taken.ws !== undefined) keyWorkspaceSnapshots.set(node, taken.ws)
  else keyWorkspaceSnapshots.delete(node)
  if (taken.absent !== undefined) keyAbsent.set(node, taken.absent)
  else keyAbsent.delete(node)
}

/**
 * The snapshots a fold memo's files token vouched for, taken with it: a token
 * stands only while the run's snapshot is the one it digested (`filesDigest`).
 */
function tokenSnapshots(args: ComputeHashArgs): KeySnapshots {
  const cache = args.gitFilesCache
  const ws = (args.node.config.inputs?.workspaceFiles?.length ?? 0) > 0
  return {
    own: cache?.get(args.node.projectDir),
    ws: ws ? cache?.get(args.workspaceRoot) : undefined,
  }
}

/** The snapshots the key's own resolution listed its files from. */
function listedSnapshots(args: ComputeHashArgs, listings: readonly InputListing[]): KeySnapshots {
  let own: readonly string[] | undefined
  let ws: readonly string[] | undefined
  let absent: Set<string> | undefined
  for (const l of listings) {
    if (l.root === args.node.projectDir) own = l.listed
    if (l.root === args.workspaceRoot) ws = l.listed
    if (l.missing !== undefined && l.missing.length > 0)
      for (const abs of l.missing) (absent ??= new Set()).add(abs)
  }
  return absent === undefined ? { own, ws } : { own, ws, absent }
}

/** Whether `node`'s last key, listing its own files, found `abs` absent. */
export const keyFoundAbsent = (node: TaskNode, abs: string): boolean =>
  keyAbsent.get(node)?.has(abs) === true

/** The snapshot of `root` that `node`'s last key took its files from, if the run had one. */
export const keySnapshotOf = (node: TaskNode, root: string): readonly string[] | undefined =>
  root === node.projectDir ? keySnapshots.get(node) : keyWorkspaceSnapshots.get(node)

/**
 * Resolve every input the key depends on (files, env, upstream hashes, config,
 * forwardArgs) and have the cache layer combine them. Used by `executeTask` and
 * `plan()`.
 *
 * The caller routes a task with no `exec` through `computeGroupKey`,
 * which comes back here for a no-op task (one with `inputs`).
 */
export async function computeTaskHash(args: ComputeHashArgs): Promise<string> {
  if (isKeyless(args.node.config)) return keylessHash(args.node.id)
  return taskHash(args)
}

async function taskHash(args: ComputeHashArgs): Promise<string> {
  const end = span('task hash')
  try {
    const sink = keyRowsSink(args)
    const derive = async (): Promise<string> => {
      const rows: TaskInputComponent[] | undefined = sink === undefined ? undefined : []
      const a = rows === undefined ? args : { ...args, captureInto: rows }
      const key = await args.cache.key(await knownIdentities(a, (await resolveKeyInput(a)).input))
      if (rows !== undefined && rows.length > 0) sink!(key, rows)
      return key
    }
    const ahead = listAhead(args)
    if (ahead !== undefined) await ahead
    await settleBehind(args)
    const folds = args.captureInto === undefined ? args.hashCache?.folds : undefined
    const token = folds === undefined ? undefined : tokenOf(args)
    if (folds === undefined || token === undefined) return await derive()
    const taken = tokenSnapshots(args)
    // The files fold last, so a fold up to them seeded into their token
    // names the key the whole fold would: the files go unresolved.
    const head = foldHead((await resolveKeyInput(args, true)).input)
    const probe = FOLD_PARTS.token(FOLD_MEMO_VERSION, { head, files: token })!
    const known = folds.get(args.node.id, probe)
    if (known !== undefined) {
      noteKeySnapshots(args.node, taken)
      return known
    }
    const key = await derive()
    if (filesToken(inputsArgs(args)) === token) folds.set(args.node.id, probe, key)
    return key
  } finally {
    end()
  }
}

/**
 * Where a run's key rows go, for `vx why`, taken by the derivation that first
 * finds a key, wherever the run asks it (up front or at its turn): a no-op
 * task's always (a dependant's moved key leads into them), a cached task's
 * when `all` (outside CI, for the entry a remote may serve it). A key a fold
 * memo names was derived, and its rows taken, by an earlier run. Nothing is
 * derived twice for them.
 */
interface KeyRowsSink {
  all: boolean
  take(node: TaskNode, hash: string, rows: TaskInputComponent[]): void
}

const keyRowSinks = new WeakMap<HashCache, KeyRowsSink>()

/** Sends the run's key rows to `sink` (`KeyRowsSink`). */
export function keepKeyRowsOf(hashCache: HashCache, sink: KeyRowsSink): void {
  keyRowSinks.set(hashCache, sink)
}

/** Rows a cached task's own describe captured, for the sink. */
export function offerKeyRows(
  args: ComputeHashArgs,
  hash: string,
  rows: TaskInputComponent[],
): void {
  const sink = args.hashCache === undefined ? undefined : keyRowSinks.get(args.hashCache)
  if (sink?.all === true && rows.length > 0) sink.take(args.node, hash, rows)
}

function keyRowsSink(
  args: ComputeHashArgs,
): ((hash: string, rows: TaskInputComponent[]) => void) | undefined {
  if (args.captureInto !== undefined || args.hashCache === undefined) return undefined
  const sink = keyRowSinks.get(args.hashCache)
  if (sink === undefined) return undefined
  const { config } = args.node
  const noOp = isGroupTask(args.node) && config.inputs !== undefined
  if (!noOp && !(sink.all && config.cache === true)) return undefined
  return (hash, rows) => sink.take(args.node, hash, rows)
}

/**
 * A cacheable task's key at dispatch, its inputs described when no fold names
 * it. Unfolded, the key resolves and hashes every input, and the miss that
 * follows described them again: the same work twice in the task's slot
 * (0.3 ms a task cold). The description's own key is the key, so the
 * re-check's `described.hash === hash` holds by construction; the stats it
 * compares after the command are the ones this key folded.
 */
export async function keyOrDescribe(
  args: ComputeHashArgs,
): Promise<{ hash: string; described?: Awaited<ReturnType<typeof describeTaskInputs>> }> {
  if (isKeyless(args.node.config)) return { hash: keylessHash(args.node.id) }
  const ahead = listAhead(args)
  if (ahead !== undefined) await ahead
  await settleBehind(args)
  const folds = args.hashCache?.folds
  const { captureInto: _rows, ...unrowed } = args
  const token = folds === undefined ? undefined : tokenOf(unrowed)
  const taken = token === undefined ? undefined : tokenSnapshots(args)
  let probe: string | undefined
  // A task with no fold remembered (every task of a first run) resolves
  // nothing apart for its probe: the description's own inputs give the head.
  if (folds !== undefined && token !== undefined && folds.held(args.node.id)) {
    const head = foldHead((await resolveKeyInput(unrowed, true)).input)
    probe = FOLD_PARTS.token(FOLD_MEMO_VERSION, { head, files: token })!
    const known = folds.get(args.node.id, probe)
    if (known !== undefined) {
      noteKeySnapshots(args.node, taken!)
      return { hash: known }
    }
  }
  const end = span('task hash')
  try {
    const described = await describeTaskInputs(args)
    // A listing dropped while a runtime probe ran (a server or a task beside
    // it) had the files read as they are now: the token names what they were.
    if (folds !== undefined && token !== undefined && filesToken(inputsArgs(unrowed)) === token)
      folds.set(
        args.node.id,
        probe ?? FOLD_PARTS.token(FOLD_MEMO_VERSION, { head: described.head(), files: token })!,
        described.hash,
      )
    return { hash: described.hash, described }
  } finally {
    end()
  }
}

/**
 * `input` with each file the index vouches no OID for named by the identity the
 * run already learned (`identityOf`), so a file many tasks read is stat'ed
 * once. A fast path only: each answer is `hashFile`'s own. A file whose hash
 * fails is left for the fold to ask.
 */
async function knownIdentities(
  args: ComputeHashArgs,
  input: CacheKeyInput,
): Promise<CacheKeyInput> {
  const run = args.gitFilesCache
  if (run === undefined) return input
  const provided = input.fileHashes
  let missing = false
  for (const f of input.inputFiles) {
    if (provided?.get(f) === undefined) {
      missing = true
      break
    }
  }
  if (!missing) return input
  const known = new Map<string, string>()
  const ask: string[] = []
  for (const f of input.inputFiles) {
    const id = provided?.get(f) ?? run.identityOf(f)
    if (id !== undefined) known.set(f, id)
    else ask.push(f)
  }
  const epoch = run.factsEpoch
  const learned = await hashFilesOf(args.cache.memo, ask)
  run.learnIdentities(learned, epoch)
  for (const [f, id] of learned) known.set(f, id)
  return { ...input, fileHashes: known }
}

/**
 * Moves every remembered fold: bump it when what a token stands for
 * changes, as when `resolveFiles` picks other files from the same records.
 */
const FOLD_MEMO_VERSION = 'fold-memo-v2'

/** A task's fold up to its files (`foldHead`) and the token of the files it would resolve. */
const FOLD_PARTS = memoParts<{ head: bigint; files: string }>({
  head: (head) => head.toString(36),
  files: (files) => files,
})

/**
 * A task that runs a command and declares no `inputs`: nothing says what it
 * read, so no key can stand for its outputs, and a key that folds it would
 * replay a stale entry.
 */
export function isKeyless(task: TaskConfig): boolean {
  return task.exec !== undefined && task.inputs === undefined
}

/**
 * Drawn once per process, on first use, so no run derives another run's
 * keyless keys.
 */
let keylessSalt: string | undefined

/** A keyless task's key: this run's alone, so every key folding it misses. */
function keylessHash(taskId: string): string {
  keylessSalt ??= crypto.randomUUID()
  return xxh3hex(`keyless\0${keylessSalt}\0${taskId}`)
}

/**
 * One folded file: its digest, and since when (epoch ms) that digest is known
 * to be its content: the enumeration's start for an index OID, the describe's
 * start for a hashed one.
 */
export interface InputFact {
  path: string
  digest: string
  since: number
  /**
   * The ctime of the stat its digest came from, for a file hashed at the
   * describe (an index OID was not stat'ed): a ctime still equal to it is
   * not a write since, though the command's start shares its coarse tick.
   */
  ctimeMs?: number
  /**
   * For a link, the content behind it (`behindLink`), which the key folds
   * after the link's own target string. An edit there leaves the link
   * untouched, so the re-check compares this rather than the link's ctime.
   */
  behind?: string
  /** For a link, the task whose input it is: what `behindLink` bounds it by. */
  task?: string
  /** For a link, the ctime of each path `behindLink` read, as the describe saw it. */
  behindCtimes?: ReadonlyMap<string, number>
}

/**
 * The key and the input set behind it, for the executor seam, miss path only:
 * it re-runs the memoized resolution and keeps the values the key folded (env,
 * runtime output, per-file digests), which `captureInto` reduces to digests.
 * Per-file digests come from the same sources as the fold.
 */
export async function describeTaskInputs(args: ComputeHashArgs): Promise<{
  hash: string
  inputs: TaskInputs
  facts: InputFact[]
  describedAt: number
  /** Lists `inputs.upstream` with a non-cacheable upstream's outputs on disk; before any read of it. */
  readUpstream: () => Promise<void>
  /** `inputs.upstream` of the dependencies alone, for an executor that lists outputs where it runs a task. */
  upstreamKeys: () => TaskInputs['upstream']
  /** An input file the key did not fold that exists now (see `addedInput`). */
  added: (quick?: boolean, skip?: (abs: string) => boolean, anyMove?: boolean) => string | undefined
  /** The fold up to the files (`foldHead`), for a fold memo's probe. */
  head: () => bigint
  /**
   * The committed outputs keyed by what the command starts from while their
   * bytes differ (`heldOutputs`): a miss writes it back before the command
   * (`OutputGuard.prepare`), so the facts and the executor's inputs carry it.
   */
  held?: ReadonlyMap<string, string>
}> {
  const hashedAt = args.gitFilesCache === undefined ? Date.now() : momentNow()
  const { input, listings, held } = await resolveKeyInput(args)
  const known = (f: string): string | undefined => input.fileHashes?.get(f)
  // Resolved files arrive in order: sorting them again was 170 ms of a
  // 9,603-task cold run's thread.
  const sorted = sortedNames(input.inputFiles) ? input.inputFiles : [...input.inputFiles].sort()
  const ctimes = new Map<string, number>()
  const digests = await Promise.all(
    sorted.map(
      (f) => known(f) ?? hashFileSeen(args.cache.memo, f, (c) => ctimes.set(f, c)).catch(absentOr),
    ),
  )
  // Learned BEFORE the key folds it: an edit in between then reads as a
  // move at the re-check (a withheld save), never as content the key
  // did not fold matching it (a stale entry).
  const linkedDigests = new Map<string, string>()
  const hasher = linkedHasher(args.cache.memo)
  const hashFile: LinkedHasher = async (f, seen) => {
    const digest = await hasher(f, seen)
    linkedDigests.set(f, digest)
    return digest
  }
  const behind = new Map<string, string>()
  const behindCtimes = new Map<string, Map<string, number>>()
  await Promise.all(
    sorted.map(async (f, i) => {
      if (!digests[i]!.startsWith('120000:')) return
      const reached: Reached = new Map()
      behind.set(f, await behindLink(f, hashFile, args.node.id, reached))
      behindCtimes.set(f, new Map([...reached].map(([p, st]) => [p, st.ctimeMs])))
    }),
  )
  // The key folds these same digests: asked again, each file was a second
  // lstat and memo lookup per miss (8,002 cold tasks: 160,000 of each), and
  // the key could fold bytes the facts the re-check compares never saw.
  // Likewise what lies behind each link.
  const hash = await args.cache.key({
    ...input,
    fileHashes: new Map(sorted.map((f, i) => [f, digests[i]!])),
    ...(behind.size > 0 ? { linked: behind } : {}),
  })
  // A file gone since the enumeration is no input: the task will not read it.
  // Link targets are real paths, and the workspace may be reached through a link.
  const realRoot = behindCtimes.size === 0 ? '' : realPath(input.workspaceRoot)
  const files: InputFile[] = sorted.flatMap((f, i) => {
    if (digests[i] === ABSENT_INPUT) return []
    const file = { path: relPosix(input.workspaceRoot, f), digest: digests[i]! }
    const reached = behindCtimes.get(f)
    if (reached === undefined || reached.size === 0) return [file]
    const through = [...reached.keys()].map((p) => {
      const digest = linkedDigests.get(p)
      return { path: relPosix(realRoot, p), ...(digest === undefined ? {} : { digest }) }
    })
    return [{ ...file, behind: through }]
  })
  const indexedAt = args.gitFilesCache?.enumeratedAtMs ?? 0
  const facts: InputFact[] = sorted.map((f, i) => {
    const fact: InputFact = {
      path: f,
      digest: digests[i]!,
      since: known(f) !== undefined ? indexedAt : hashedAt,
    }
    const ctimeMs = ctimes.get(f)
    if (ctimeMs !== undefined) fact.ctimeMs = ctimeMs
    const linked = behind.get(f)
    if (linked !== undefined) {
      fact.behind = linked
      fact.task = args.node.id
      fact.behindCtimes = behindCtimes.get(f)!
    }
    return fact
  })
  // Output lists from the local index, one SELECT for every upstream entry. A
  // non-cacheable upstream has no entry: its list is its declared outputs on
  // disk now (`readUpstream`); left empty, a remote executor shipped the
  // dependant without them and saved the result. Read on first access: the
  // local floor never reads it.
  // Every task below, not what `inputs.tasks` selects: that says which keys
  // fold, `dependsOn` what a task may read.
  const listUpstream = (
    below: readonly TaskOutcome[] = upstreamOf(args),
    onDisk?: ReadonlyMap<string, string[]>,
  ): TaskInputs['upstream'] => {
    const graft = below.flatMap((u) =>
      u.hash === undefined
        ? []
        : [{ taskId: u.node.id, hash: u.hash, projectDir: u.node.projectDir }],
    )
    const direct = new Set(expandGroupUpstream(args.upstream).map((u) => u.node.id))
    const rows = args.cache.memo.loadOutputFilesBatch(graft.map((g) => g.hash))
    return graft.map((g) => {
      const found = onDisk?.get(g.taskId)
      const outputs =
        // None found of a task left out of the run: its entry may name some.
        (found !== undefined && (found.length > 0 || !rows.has(g.hash)) ? found : undefined) ??
        // Resolved, as an empty folder's row ends in a slash.
        (rows.get(g.hash) ?? []).map((r) =>
          relPosix(
            input.workspaceRoot,
            r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
              ? path.join(input.workspaceRoot, r.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
              : path.join(g.projectDir, r.path),
          ),
        )
      return {
        taskId: g.taskId,
        hash: g.hash,
        outputs,
        ...(direct.has(g.taskId) ? {} : { indirect: true as const }),
      }
    })
  }
  let upstream: TaskInputs['upstream'] | undefined
  const readUpstream = async (): Promise<void> => {
    if (upstream !== undefined) return
    const below = upstreamOf(args)
    // One left out of the run has its last build here, under whatever key.
    const uncached = below.filter(
      (u) =>
        u.hash !== undefined &&
        (u.node.config.cache !== true || args.closure?.isExcluded(u.node.id) === true),
    )
    // No nested project is cut out: each file found is on this disk, where
    // a local run of the dependant reads it too.
    const onDisk = new Map(
      await Promise.all(
        uncached.map(
          async (u) =>
            [u.node.id, await outputsLeft(u.node, input.workspaceRoot, [], true)] as const,
        ),
      ),
    )
    upstream ??= listUpstream(below, onDisk)
  }
  // A listing from the run's enumeration is as old as it; one listed with
  // no run cache was listed during this describe.
  const listedAt = args.gitFilesCache === undefined ? hashedAt : indexedAt
  let keyFiles: Set<string> | undefined
  return {
    hash,
    facts,
    describedAt: hashedAt,
    ...(held !== undefined ? { held } : {}),
    readUpstream,
    upstreamKeys: () =>
      expandGroupUpstream(args.upstream).flatMap((u) =>
        u.hash === undefined ? [] : [{ taskId: u.node.id, hash: u.hash, outputs: [] }],
      ),
    head: () => {
      const { captureInto: _rows, ...bare } = input
      return foldHead(bare)
    },
    // Built once: every save sweep under the task asks again, a chain's
    // N tasks each asked by the N after it.
    added: (quick, skip, anyMove) =>
      addedInput(
        listings,
        (keyFiles ??= new Set(input.inputFiles)),
        listedAt,
        quick,
        skip,
        anyMove,
        hashedAt,
      ),
    inputs: {
      files,
      env: input.envValues.map(([name, value]) => ({ name, value })),
      runtime: (input.runtimeValues ?? []).map(([command, output]) => ({ command, output })),
      workspaceRuntime: (input.workspaceRuntimeValues ?? []).map(([command, output]) => ({
        command,
        output,
      })),
      get upstream() {
        return (upstream ??= listUpstream())
      },
      configDigest: input.taskConfigHash,
    },
  }
}

/**
 * The first input whose content may no longer be the folded digest, or
 * undefined. One `lstat` per file: a ctime older than its fact (by the racy
 * window, as git judges its index) is unwritten since (no writer can set ctime
 * back); otherwise it is hashed and compared. A gone file has moved. One
 * written after `commandFrom` (the file system's clock) has moved whatever it
 * holds: an input changed and changed back during the command matched its
 * digest, and the entry saved the other content's output. A write before it (an
 * upstream's) is judged by content. A coarse clock's same-tick ctime is the
 * upstream's if the describe already saw it (`InputFact.ctimeMs`), else the
 * command's. `byBytes` (`strategy: 'mutable'`) judges a mid-command write by
 * content when it answers true: the task's own identical rewrite (tsdown's
 * package.json), unless another writer ran until then (command-windows.ts), and
 * so is one an SMB share may have dated by itself (`maySettle`), where `alone`
 * says no other command may have written it. A
 * link's target (`InputFact.behind`) is followed again.
 */
export async function movedInput(
  facts: readonly InputFact[],
  cache: CacheLayer,
  commandFrom?: number,
  byBytes?: (file: string, ctimeMs: number) => boolean,
  alone?: (file: string, ctimeMs: number) => boolean,
  root?: string,
  looks = new FileLooks(root),
): Promise<string | undefined> {
  noticeClockStep()
  const suspects: InputFact[] = []
  for (const f of facts) {
    const look = looks.at(f.path)
    if (look === undefined) {
      // Gone, as the key folded it (`ABSENT_INPUT`): unmoved.
      if (f.digest === ABSENT_INPUT) continue
      return f.path
    }
    // Back since the key folded it gone.
    if (f.digest === ABSENT_INPUT) return f.path
    const { ctimeMs: movedMs, writtenMs: ctimeMs } = look
    // An older file under a folder moved here, which no time of its own tells.
    const under = looks.folderMovedMs(f.path)
    if (commandFrom !== undefined && under > commandFrom) {
      if (byBytes?.(f.path, under) !== true) return f.path
      suspects.push(f)
    } else if (under >= f.since - racyWindowMs(under, FILE_HASH_RACY_MS)) suspects.push(f)
    if (commandFrom !== undefined && writtenDuring(ctimeMs, commandFrom, f.ctimeMs)) {
      const settled = maySettle(f.path, f.ctimeMs, ctimeMs) && alone?.(f.path, ctimeMs) !== false
      if (!settled && byBytes?.(f.path, ctimeMs) !== true) return f.path
      suspects.push(f)
      continue
    }
    // By `movedMs`: a name explains it, and so would bytes written with their date kept.
    if (movedMs >= f.since - racyWindowMs(movedMs, FILE_HASH_RACY_MS)) suspects.push(f)
  }
  for (const f of suspects) {
    const now = await cache.memo.hashFile(f.path).catch(() => undefined)
    if (now !== f.digest) return f.path
  }
  // What a link points to changes without touching the link: each is
  // followed again (links are rare, so a task without one pays nothing).
  // A file behind it written during the command moved too, whatever it
  // holds now: edited and put back, its digest matched and the entry saved
  // the other content's output.
  const hashFile = linkedHasher(cache.memo)
  // A network file system stamps on its server's clock, not the one
  // `commandFrom` is read on: there the digest alone judges. Local mounts
  // share the kernel's.
  for (const f of facts) {
    if (f.behind === undefined) continue
    const reached: Reached | undefined = commandFrom === undefined ? undefined : new Map()
    if ((await behindLink(f.path, hashFile, f.task, reached)) !== f.behind) return f.path
    if (reached === undefined || reached.size === 0) continue
    let linkDev: number
    try {
      linkDev = lstatSync(f.path).dev
    } catch {
      return f.path
    }
    for (const [abs, st] of reached) {
      const under = looks.folderMovedMs(abs)
      if (under > commandFrom! && byBytes?.(abs, under) !== true) return f.path
      if (
        !writtenDuring(st.ctimeMs, commandFrom!, f.behindCtimes?.get(abs)) ||
        networkDev(abs, st.dev, linkDev)
      )
        continue
      // Outside the workspace no check for another writer can place a
      // write: only a fine stamp before the start, or at it and seen so by
      // the describe, is judged by bytes (which matched), and only where
      // `byBytes` would judge one so.
      const spelled = workspaceSpelling(f.path, abs)
      const seen = f.behindCtimes?.get(abs)
      const byStamp =
        spelled !== undefined
          ? byBytes?.(spelled, st.ctimeMs) !== true
          : byBytes === undefined ||
            stampGrainMs(st.ctimeMs) > 0 ||
            st.ctimeMs > commandFrom! ||
            (st.ctimeMs === commandFrom! && seen !== st.ctimeMs)
      if (byStamp) return f.path
    }
  }
  return undefined
}

/**
 * Beside `first`, the other inputs written during the command, or gone since.
 * Under `byBytes` (`strategy: 'mutable'`) one rewritten with its own bytes is
 * none.
 */
export async function movedWith(
  first: InputFact,
  facts: readonly InputFact[],
  cache: CacheLayer,
  commandFrom: number,
  byBytes: boolean,
): Promise<string[]> {
  const out: string[] = []
  for (const f of facts) {
    if (f.path === first.path || f.digest === ABSENT_INPUT) continue
    const ctimeMs = heldStat(f.path)?.ctimeMs
    if (ctimeMs !== undefined) {
      if (!writtenDuring(ctimeMs, commandFrom, f.ctimeMs)) continue
      const byDigest = byBytes || maySettle(f.path, f.ctimeMs, ctimeMs)
      if (byDigest && (await cache.memo.hashFile(f.path).catch(() => undefined)) === f.digest)
        continue
    }
    out.push(f.path)
  }
  return out
}

const networkDevs = new Map<number, boolean>()

/**
 * Whether `abs`, on device `dev`, lies on a network file system: asked once
 * a device. Where no magic tells (macOS), any device but the link's own.
 */
function networkDev(abs: string, dev: number, linkDev: number): boolean {
  if (process.platform !== 'linux') return dev !== linkDev
  let known = networkDevs.get(dev)
  if (known === undefined) {
    // Its folder: a link's own statfs answers for its target's file system.
    known = onNetworkFs(path.dirname(abs))
    networkDevs.set(dev, known)
  }
  return known
}

/**
 * Whether a ctime may stand for a write during the command. A whole-second
 * stamp may stand for any write in its second (two for an even one, FAT's
 * tick), one during the command included. No lag widens it: `commandFrom`
 * is on the file system's clock already. A stamp a whole grain before it
 * ended before the command: that file system stamps the command's start a
 * whole second too, and an edit a second before a run was withheld as moved
 * (ext2, 2026-12-04). `seenMs`, the ctime the describe saw, makes a stamp
 * equal to the start an upstream's write.
 */
function writtenDuring(ctimeMs: number, commandFrom: number, seenMs?: number): boolean {
  const grainMs = stampGrainMs(ctimeMs)
  return (
    ctimeMs > commandFrom ||
    (grainMs > 0 ? ctimeMs > commandFrom - grainMs : ctimeMs === commandFrom && seenMs !== ctimeMs)
  )
}

/**
 * A task's `filesToken`, as its key's fold memo probe takes it: the fields of
 * `inputsArgs` the token reads, and no more. Built through `inputsArgs`, two
 * spread objects per call were ~3 ms of 3,202.
 */
export function taskFilesToken(
  args: Pick<ComputeHashArgs, 'node' | 'workspaceRoot' | 'nestedProjectDirs'> & {
    gitFilesCache: GitFilesCache
  },
): string | undefined {
  const node = args.node
  const out = node.config.outputs
  return filesToken({
    projectDir: node.projectDir,
    workspaceRoot: args.workspaceRoot,
    inputs: node.config.inputs,
    ownOutputs: out?.files ?? [],
    ownWorkspaceOutputs: out?.workspaceFiles ?? [],
    nestedProjectDirs: args.nestedProjectDirs,
    gitFilesCache: args.gitFilesCache,
  })
}

/**
 * The input files a task's key folds, listed again from the run's memos: what
 * a dependant's save re-checks of a task it depends on (upstream-inputs.ts).
 * Env and runtime probes are not asked.
 */
export async function inputFilesOf(args: ComputeHashArgs): Promise<readonly string[]> {
  return (await inputListingOf(args)).files
}

/** `inputFilesOf` with each file's digest, less the task's own outputs. */
export async function describedFiles(args: ComputeHashArgs): Promise<InputFile[]> {
  const files = await inputFilesOf(args)
  const { projectDir, config } = args.node
  const ownOut = outputMatcher(config.outputs?.files ?? [])
  const wsOut = outputMatcher(config.outputs?.workspaceFiles ?? [])
  const oids = args.gitFilesCache?.oidsFor(projectDir)
  const wsOids =
    (config.inputs?.workspaceFiles?.length ?? 0) > 0
      ? args.gitFilesCache?.oidsFor(args.workspaceRoot)
      : undefined
  const kept = files.filter(
    (f) => !ownOut(relPosix(projectDir, f)) && !wsOut(relPosix(args.workspaceRoot, f)),
  )
  const digests = await Promise.all(
    kept.map((f) => oids?.get(f) ?? wsOids?.get(f) ?? args.cache.memo.hashFile(f).catch(absentOr)),
  )
  return kept.flatMap((f, i) =>
    digests[i] === ABSENT_INPUT
      ? []
      : [{ path: relPosix(args.workspaceRoot, f), digest: digests[i]! }],
  )
}

/**
 * `inputFilesOf`, and the first input file its listing did not hold that is
 * on disk now: one a dependant's command may have read that no key folded.
 */
export async function inputListingOf(
  args: ComputeHashArgs,
  /** When the key was taken (ms epoch): with no git listing, files since then are new. */
  keyedAtMs?: number,
): Promise<{
  files: readonly string[]
  added: (quick?: boolean, skip?: (abs: string) => boolean, anyMove?: boolean) => string | undefined
  listings: readonly InputListing[]
}> {
  const cfg = args.node.config.inputs
  if (cfg === undefined) return { files: [], added: () => undefined, listings: [] }
  const ahead = listAhead(args)
  if (ahead !== undefined) await ahead
  const listedAt = args.gitFilesCache?.enumeratedAtMs ?? keyedAtMs ?? Date.now()
  const { files, workspaceFiles } = cfg
  const resolved = await resolveInputs({
    ...inputsArgs(args),
    inputs: { files, ...(workspaceFiles !== undefined ? { workspaceFiles } : {}) },
  })
  let keyFiles: ReadonlySet<string> | undefined
  return {
    files: resolved.files,
    added: (quick, skip, anyMove) =>
      addedInput(
        resolved.listings,
        (keyFiles ??= new Set(resolved.files)),
        listedAt,
        quick,
        skip,
        anyMove,
        keyedAtMs,
      ),
    listings: resolved.listings,
  }
}

/** `listInputsAhead` for a task's key. */
const listAhead = (args: ComputeHashArgs): Promise<unknown> | undefined =>
  listInputsAhead({
    projectDir: args.node.projectDir,
    workspaceRoot: args.workspaceRoot,
    inputs: args.node.config.inputs,
    ownOutputs: args.node.config.outputs?.files ?? [],
    gitFilesCache: args.gitFilesCache,
  })

/** What `resolveInputs` is asked for a task's key. */
function inputsArgs(args: ComputeHashArgs): ResolveInputsArgs {
  const cfg = args.node.config
  const cfgOut = cfg.outputs
  return {
    projectDir: args.node.projectDir,
    workspaceRoot: args.workspaceRoot,
    envSource: taskEnvSource(),
    define: cfg.exec?.env?.define,
    inputs: cfg.inputs,
    ownOutputs: cfgOut?.files ?? [],
    ownWorkspaceOutputs: cfgOut?.workspaceFiles ?? [],
    nestedProjectDirs: args.nestedProjectDirs,
    ...(args.gitFilesCache !== undefined ? { gitFilesCache: args.gitFilesCache } : {}),
    ...(args.probesAfterWrites?.has(args.node.id) === true ? { runtimeScope: args.node.id } : {}),
    runtimeAsker: args.node.id,
    probeTimeout: probeTimeoutOf(cfg, args.hashCache),
    onProbeWait: probeWaitOf(args.node, args.hashCache),
    ...(args.hashCache !== undefined
      ? {
          runtimeCache: args.hashCache.runtime,
          workspaceRuntimeCache: args.hashCache.workspaceRuntime,
          workspaceFilesCache: args.hashCache.workspaceFiles,
          projectFilesCache: args.hashCache.projectFiles,
        }
      : {}),
  }
}

/**
 * Start each task's probes at once, for keys taken one after another: a cached
 * run and a plan waited for one project's command before the next one's began.
 * The answers land in the run's memo; a probe that fails is that key's to say.
 * A task's worth per core: 1,000 packages asking `node -v` each started 1,000.
 */
export function askProbes(
  nodes: Iterable<TaskNode>,
  argsOf: (node: TaskNode) => ComputeHashArgs,
): void {
  const asking = [...nodes].filter(({ config: { inputs } }) =>
    [inputs?.runtime, inputs?.workspaceRuntime].some((c) => (c?.length ?? 0) > 0),
  )
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < asking.length) await ask(asking[next++]!)
  }
  const ask = async (node: TaskNode): Promise<void> => {
    const { runtime, workspaceRuntime } = node.config.inputs!
    await resolveInputs({
      ...inputsArgs(argsOf(node)),
      inputs: {
        files: [],
        ...(runtime !== undefined ? { runtime } : {}),
        ...(workspaceRuntime !== undefined ? { workspaceRuntime } : {}),
      },
    }).catch(() => {})
  }
  for (let i = Math.min(asking.length, machineParallelism()); i > 0; i--) void lane()
}

/** How long a task waits on its probes: its timeout, `exec.timeout` beating the run's. */
function probeTimeoutOf(
  cfg: TaskConfig,
  hashCache: HashCache | undefined,
): { ms: number; whose: string } | undefined {
  const own = cfg.exec === undefined ? undefined : taskTimeoutMs(cfg.exec)
  const ms = own ?? (hashCache === undefined ? undefined : runTimeouts.get(hashCache))
  return ms === undefined ? undefined : { ms, whose: timeoutOwner(own !== undefined) }
}

/** Says, in one line, which `inputs.runtime` command a task waits for (`PROBE_NOTICE_MS`). */
function probeWaitOf(node: TaskNode, hashCache: HashCache | undefined): OnProbeWait | undefined {
  const warn = hashCache === undefined ? undefined : probeWarns.get(hashCache)
  if (warn === undefined) return undefined
  return (field, command) => {
    const shown = maskedCommand(command, node.config.exec?.env)
      .trim()
      .replace(/\s*\n\s*/g, ' ')
    warn(
      `[vx] ${node.id}: inputs.${field} has been running for over 10s, we recommend less than 1s: ${printable(shown)}`,
    )
  }
}

const earlyForks = new WeakMap<HashCache, HashCache>()

/**
 * `hashCache` for keys whose probes are asked before the tasks they read ran
 * (`earlyKeysLate`): what is asked through it answers no later key, and is not
 * asked again at the run's end. One per run.
 */
export function earlyHashCache(hashCache: HashCache): HashCache {
  let fork = earlyForks.get(hashCache)
  if (fork === undefined) earlyForks.set(hashCache, (fork = forkHashCache(hashCache)))
  return fork
}

/** `hashCache` with command answers of its own, the ones it has so far to begin with. */
export function forkHashCache(hashCache: HashCache): HashCache {
  const fork = {
    ...hashCache,
    runtime: new Map(hashCache.runtime),
    workspaceRuntime: new Map(hashCache.workspaceRuntime),
  }
  for (const m of [workspaceClean, inputStrategies, runTimeouts, probeWarns, writersOf] as WeakMap<
    HashCache,
    unknown
  >[])
    if (m.has(hashCache)) m.set(fork, m.get(hashCache))
  return fork
}

/**
 * The files still on their way that this key reads behind a link are here. Before
 * its files token too, which names one that is not there yet as absent.
 */
async function settleBehind(args: ComputeHashArgs): Promise<void> {
  await args.trailing?.settleBehindLinks(args.node, args.workspaceRoot, () => upstreamOf(args))
}

async function resolveKeyInput(
  args: ComputeHashArgs,
  skipFiles = false,
): Promise<{
  input: CacheKeyInput
  listings: InputListing[]
  /** The `fileHashes` that are what git holds, not the bytes (`heldOutputs`). */
  held?: ReadonlyMap<string, string>
}> {
  const cfg = args.node.config
  if (!skipFiles) await settleBehind(args)
  const resolved = await resolveInputs({
    ...inputsArgs(args),
    ...(skipFiles ? { skipFiles } : {}),
  }).catch((err: unknown) => {
    // A failed probe's message quotes its command and output, and the probe
    // runs in vx's own environment: `echo $NPM_TOKEN` printed the token in
    // the task's stream and `--dry`'s stderr.
    if (!isUserError(err)) throw err
    const secrets = secretMask([process.env, cfg.exec?.env?.define], cfg.exec?.env?.secret)
    throw secrets === null ? err : new UserError(secrets.mask(err.message))
  })

  if (!skipFiles) noteKeySnapshots(args.node, listedSnapshots(args, resolved.listings))
  const writers = skipFiles ? undefined : unkeyedWritersOf(args)
  let files = resolved.files
  if (writers !== undefined) {
    const { node, workspaceRoot, nestedProjectDirs } = args
    const listed = new Set(files)
    const unlisted = (await writtenInputs(node, writers, workspaceRoot, nestedProjectDirs)).filter(
      (f) => !listed.has(f),
    )
    if (unlisted.length > 0) files = [...files, ...unlisted].sort()
  }
  const gone = skipFiles ? undefined : goneStarts(args)
  if (gone !== undefined) files = [...new Set([...files, ...gone.keys()])].sort()

  const upstreamPairs = filterUpstreamHashes(
    args.upstream,
    cfg.inputs?.tasks,
    args.node.projectName,
    args.node.id,
    standInsOf(args.node),
  )
  const upstreamHashes = upstreamPairs.map(([, hash]) => hash)
  // hash → upstream task id, for capture-row naming only (not folded).
  const upstreamIds = new Map(upstreamPairs.map(([id, hash]) => [hash, id]))
  // A group keeps no fingerprints, so `vx why` could not see past one: its
  // members are captured as rows named through it. Rows only: the group's hash
  // already folds theirs.
  if (args.captureInto !== undefined) {
    const folded = new Set(upstreamPairs.map(([id]) => id))
    const groups = args.upstream.filter(
      (g) => g.groupUpstream !== undefined && folded.has(g.node.id),
    )
    const sink = args.hashCache === undefined ? undefined : keyRowSinks.get(args.hashCache)
    for (const row of groupRows(groups, sink)) args.captureInto.push(row)
  }
  // This project's trusted index-OID map (the run's bulk `git ls-files -s` +
  // `git status`): mapped files skip hashFile, the rest compute the same blob
  // OID in process. A workspaceFiles task merges the workspace partition's OIDs
  // (by absolute path). A fold that stops short of files reads no OID.
  let fileHashes = skipFiles ? undefined : args.gitFilesCache?.oidsFor(args.node.projectDir)
  if (!skipFiles && (cfg.inputs?.workspaceFiles?.length ?? 0) > 0) {
    const wsOids = args.gitFilesCache?.oidsFor(args.workspaceRoot)
    if (wsOids !== undefined && wsOids !== fileHashes) {
      fileHashes = fileHashes === undefined ? wsOids : layered(wsOids, fileHashes)
    }
  }
  // A link git holds as it lies was there as the run began (`lateKeys`).
  if (!skipFiles) await args.trailing?.settleIfLink(() => files.filter((f) => !fileHashes?.has(f)))
  const taskConfigHash = hashTaskConfig(cfg, args.hashCache)

  // Args after `--` reach a requested command; the default build (a keyed
  // group) runs none, and folded, they moved every key that folds its own.
  const effectiveForwardArgs =
    args.node.requested && !isGroupTask(args.node) ? (args.forwardArgs ?? []) : []

  const input: CacheKeyInput = {
    taskId: idOfTask(args.node),
    vxVersion: VERSION,
    taskConfigHash,
    envValues: resolved.envValues,
    runtimeValues: resolved.runtimeValues,
    workspaceRuntimeValues: resolved.workspaceRuntimeValues,
    inputFiles: files,
    workspaceRoot: args.workspaceRoot,
    upstreamHashes,
    upstreamIds,
    forwardArgs: effectiveForwardArgs,
    ...(fileHashes !== undefined ? { fileHashes } : {}),
    ...(args.node.keyParts !== undefined ? { pluginParts: args.node.keyParts } : {}),
    ...(args.node.platform !== undefined ? { platform: args.node.platform } : {}),
    ...(args.captureInto !== undefined ? { captureInto: args.captureInto } : {}),
  }
  const there = skipFiles ? undefined : await heldOutputs(args, files)
  const held = gone === undefined ? there : new Map([...(there ?? []), ...gone])
  if (held === undefined) return { input, listings: resolved.listings }
  // One the last pass removed is laid back for the command alone: where git's
  // file lies there still, the build is another, whose removal no hit makes.
  const keyed = new Map(held)
  if (gone !== undefined)
    for (const [abs, oid] of gone)
      if (removedLast(args.workspaceRoot, args.node.id, abs)) keyed.set(abs, `${oid}:removed`)
  const merged = fileHashes === undefined ? keyed : layered(fileHashes, keyed)
  return { input: { ...input, fileHashes: merged }, listings: resolved.listings, held }
}

/**
 * The committed outputs no input glob names whose key part is what their
 * command starts from (`committedOutputOids`), or undefined for none: each
 * whose bytes on disk a run or a restore here left (`foldedIdentities`). That
 * is what git holds, or an edit of the user's the run started from. A build that rewrites a committed
 * `dist/index.js.map` with new bytes each run then hits, and a miss first
 * writes that start back (`OutputGuard.prepare`), so the entry under that
 * key is what a clean checkout builds. A hand edit keys by its bytes, as any
 * input does, and is never written over, even once a miss saved it.
 */
async function heldOutputs(
  args: ComputeHashArgs,
  files: readonly string[],
): Promise<ReadonlyMap<string, string> | undefined> {
  const run = args.gitFilesCache
  if (run === undefined || run.stagedOids.size === 0) return undefined
  const found = committedOutputOids(
    args.node.config,
    args.node.projectDir,
    args.workspaceRoot,
    files,
    run.stagedOids,
  )
  if (found === undefined) return undefined
  const held = heldStarts(run, args.cache.memo, args.workspaceRoot, [...found.keys()])
  // A file beside them that no run is known to have left (popped from a stash):
  // a tool that keeps its outputs finds all as they are, or its record names
  // pages of another version than the ones laid. So does one that adds to its.
  const { addsToOutputsOf: above } = args.node
  let left: ReadonlySet<string> | undefined
  const all = args.hashCache === undefined ? undefined : workspaceClean.get(args.hashCache)
  const keeps = (o: TaskOutcome): boolean => above!.includes(o.node.id) && keepsOutputs(o.node, all)
  if (keepsOutputs(args.node, all) || (above !== undefined && upstreamOf(args).some(keeps)))
    for (const abs of found.keys())
      if (
        !held.has(abs) &&
        !run.isFiltered(abs) &&
        heldStat(abs) !== undefined &&
        // A page of theirs, which this task never writes, is no pass's of it.
        !(left ??= leftAlone(args.workspaceRoot, args.node.id) ?? new Set()).has(
          relPosix(args.workspaceRoot, abs),
        )
      ) {
        // A page is gone and its source is not: git's version of it goes back, with
        // the record that is of it.
        if (goneStarts(args) !== undefined && !inputGone(args)) break
        return undefined
      }
  // A person deleted a source and its page, and the source is back: git's version
  // of a tool's record would name that page as built. It starts from what lies there.
  if (
    (above?.length ?? 0) === 0 &&
    (args.node.outputsAddedToBy?.length ?? 0) === 0 &&
    cameBack(args.workspaceRoot, args.node.id, args.gitFilesCache) &&
    pageStaysGone(args, goneStarts(args) ?? new Map(), [])
  )
    return undefined
  return held.size > 0 ? held : undefined
}

interface Gone {
  files: readonly string[]
  /** The folders above them that are not there either: a hit since may have laid one again. */
  folders: ReadonlySet<string>
}
const goneOf = new WeakMap<GitFilesCache, Gone>()

/** The committed files that are gone, as the run first asks: vx's own clean leaves a committed file. */
function goneFrom(run: GitFilesCache): Gone {
  let gone = goneOf.get(run)
  if (gone !== undefined) return gone
  const files = changedNames(run.stagedOids).filter((abs) => heldStat(abs) === undefined)
  const folders = new Set<string>()
  const there = new Set<string>()
  for (const abs of files) {
    let dir = path.dirname(abs)
    for (; !folders.has(dir) && !there.has(dir); dir = path.dirname(dir))
      (heldStat(dir) === undefined ? folders : there).add(dir)
  }
  goneOf.set(run, (gone = { files, folders }))
  return gone
}

/** Git's id of an empty file, SHA-1 and SHA-256. */
const EMPTY_BLOB: ReadonlySet<string> = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
])

/** An empty dotfile (`dist/.gitkeep`) keeps its folder in git. Any other empty file may be a page: a compiler writes one for a module of types. */
export const keepsFolder = (abs: string, oid: string): boolean =>
  EMPTY_BLOB.has(oid) && path.basename(abs).startsWith('.')

/**
 * The task's committed outputs that are not there (`rm -rf dist`, a clean
 * script) though its last pass wrote them, each by what git holds: the command
 * starts from that, as in a clean checkout. Keyed without them the build was
 * saved under a key no later run asks, and the next one built again.
 */
function goneStarts(
  args: ComputeHashArgs,
  uncached = false,
): ReadonlyMap<string, string> | undefined {
  const run = args.gitFilesCache
  const { config } = args.node
  // Before git's index is looked at, a stat after each command: most name no outputs or are cached.
  if (run === undefined || (config.cache !== true && !uncached)) return undefined
  const { files = [], workspaceFiles = [] } = config.outputs ?? {}
  if (files.length + workspaceFiles.length === 0 || config.exec === undefined) return undefined
  if (run.stagedOids.size === 0) return undefined
  const gone = goneFrom(run).files
  if (gone.length === 0) return undefined
  const { projectDir, id } = args.node
  const root = args.workspaceRoot
  const mine = committedOutputOids(config, projectDir, root, gone, run.stagedOids, true)
  const wiped = wipedFolders(run, config, projectDir, root)
  const under = (abs: string): boolean =>
    wiped.some((dir) => abs === dir || abs.startsWith(dir + path.sep))
  // A whole output folder is gone and an incremental tool's state file is
  // not (`rm -rf dist`): it writes only what it thinks changed, and the save held
  // that part. No one deletes a page of theirs that way.
  const beside = outputFolders(config, projectDir, root).some((at) => !under(at))
  // In a folder tasks share, nothing tells whose a missing file is, but for one
  // this task's own pass removed.
  const others = [...(args.node.addsToOutputsOf ?? []), ...(args.node.outputsAddedToBy ?? [])]
  const shared = others.length > 0
  const keeps = keepsOutputs(
    args.node,
    args.hashCache === undefined ? undefined : workspaceClean.get(args.hashCache),
  )
  // Nor once a step it shares the folder with has passed: `dist` is half new.
  const half =
    keeps &&
    wipedSince(root, id) &&
    !others.some((o) => leftAlone(root, o) !== undefined && !wipedSince(root, o))
  // All of it is gone (`rm -rf dist`), as a person asks for who wants a deleted
  // source's page out: the command starts from nothing. Git's version of a part
  // brings a tool's record back without its pages; all of it, and a page the
  // tool had no need to write reads as one whose source is gone.
  const fromNothing =
    !beside && !shared && !wipedSince(root, id) && [...(mine?.keys() ?? [])].every(under)
  // Its build after that failed: git's pages laid now would bring back the one
  // whose source is gone, and an incremental tool removes none it does not know.
  const again = keeps && !shared && wiped.length === 0 && wipedSince(root, id)
  // What it wrote last is gone too, though `dist` is there: another step filled it since.
  // Not one a task it shares the folder with removed, as its source went.
  const partGone =
    shared &&
    [...(mine?.keys() ?? [])].some(
      (abs) =>
        heldStat(abs) === undefined &&
        ![id, ...others].some((o) => removedLast(root, o, abs)) &&
        wroteLast(root, id, abs),
    )
  const stayedGone = staysGone(args)
  const recordStands = onlyWiped(wiped, mine)
  // A person took its page with it, as an incremental tool never does. Told by
  // the name: any other page gone is one to lay, or the tool would leave it out.
  const sources = new Set((shared ? [] : goneInputs(args)).map(stemOf))
  const held = new Map<string, string>()
  for (const [abs, oid] of mine ?? []) {
    if (heldStat(abs) !== undefined) continue
    if (keepsFolder(abs, oid) && under(abs) && !removedLast(root, id, abs)) {
      if (!run.isFiltered(abs)) held.set(abs, oid)
      continue
    }
    if (fromNothing || again) continue
    const back =
      // Not where the shared folder went with it: the tool's record stays gone, and
      // the tool never removes a page it does not know.
      (removedLast(root, id, abs) &&
        !(shared && ((!beside && under(abs)) || partGone || wipedSince(root, id)))) ||
      (beside && under(abs) && !stayedGone(abs)) ||
      (!shared && !sources.has(stemOf(abs)) && !stayedGone(abs) && wroteLast(root, id, abs))
    // Gone with its whole folder and not all this task's to lay: a tool's own
    // record there would name files that are not. It starts from nothing.
    if (!back && keeps && !beside && under(abs)) return undefined
    // No pass since the folder was deleted: the record laid with it names each
    // page git holds. Not one a task it shares the folder with removed.
    if (!back && !(half && !others.some((o) => removedLast(root, o, abs)))) continue
    // It may start from an edit of theirs (`git stash pop`), as this page then does.
    const own = keeps ? keptStart(root, abs) : undefined
    if (own !== undefined) held.set(abs, own)
    else if (!run.isFiltered(abs)) held.set(abs, oid)
  }
  // A tool's record laid without a page it names has the tool leave that page
  // out. With neither it starts from nothing for what is gone, and writes both.
  if (
    !shared &&
    [...(mine?.keys() ?? [])].some(
      (abs) =>
        !held.has(abs) &&
        heldStat(abs) === undefined &&
        !(beside && recordStands && stayedGone(abs)),
    )
  )
    for (const [abs, oid] of held) if (!keepsFolder(abs, oid)) held.delete(abs)
  return held.size > 0 ? held : undefined
}

/**
 * Whether the task's last pass ended without the committed `abs`: a deleted
 * source's page, say. Not once such a source is there again.
 */
function staysGone({
  node: { id, addsToOutputsOf = [], outputsAddedToBy = [] },
  workspaceRoot: root,
  gitFilesCache: run,
}: Pick<ComputeHashArgs, 'node' | 'workspaceRoot' | 'gitFilesCache'>): (abs: string) => boolean {
  if (addsToOutputsOf.length + outputsAddedToBy.length > 0 || cameBack(root, id, run))
    return () => false
  const without = endedWithout(root, id)
  return (abs) => without.has(relPosix(root, abs)) && !removedLast(root, id, abs)
}

/** Whether whole folders are gone (`wiped`) and nothing else of `mine`: a record beside them tells of the last pass. */
const onlyWiped = (
  wiped: readonly string[],
  mine: ReadonlyMap<string, string> | undefined,
): boolean =>
  [...(mine?.keys() ?? [])].every(
    (abs) => heldStat(abs) !== undefined || wiped.some((dir) => abs.startsWith(dir + path.sep)),
  )

/**
 * The task's committed outputs that were gone as the run began and still are.
 * None in a folder tasks share, where nothing tells whose a missing one is.
 */
export function goneOutputs({
  node: { config, projectDir, addsToOutputsOf = [], outputsAddedToBy = [] },
  workspaceRoot,
  gitFilesCache: run,
}: Pick<ComputeHashArgs, 'node' | 'workspaceRoot' | 'gitFilesCache'>): readonly string[] {
  const gone = run === undefined ? [] : goneFrom(run).files
  if (run === undefined || gone.length === 0) return []
  if (addsToOutputsOf.length + outputsAddedToBy.length > 0) return []
  const mine = committedOutputOids(config, projectDir, workspaceRoot, gone, run.stagedOids, true)
  return [...(mine?.keys() ?? [])].filter((abs) => heldStat(abs) === undefined)
}

const stagedGoneOf = new WeakMap<GitFilesCache, readonly string[]>()

/** `stagedDeletions`, asked of git once a run, and only where a task's page is gone. */
function stagedGone(run: GitFilesCache, root: string): readonly string[] {
  let gone = stagedGoneOf.get(run)
  if (gone === undefined) stagedGoneOf.set(run, (gone = stagedDeletions(root)))
  return gone
}

/** The committed files gone from the task's project, its outputs aside: with a page gone, ones whose deletion is staged too. */
export function goneSources({
  node,
  workspaceRoot,
  gitFilesCache: run,
}: Pick<ComputeHashArgs, 'node' | 'workspaceRoot' | 'gitFilesCache'>): readonly string[] {
  if (run === undefined) return []
  const { config, projectDir } = node
  const gone = goneFrom(run).files.filter((f) => f.startsWith(projectDir + path.sep))
  if (gone.length === 0) return gone
  const mine = committedOutputOids(config, projectDir, workspaceRoot, gone, run.stagedOids, true)
  const sources = gone.filter((f) => mine?.has(f) !== true)
  if (mine !== undefined && mine.size > 0) {
    const staged = stagedGone(run, workspaceRoot).filter((f) => f.startsWith(projectDir + path.sep))
    const outputs = committedOutputOids(
      config,
      projectDir,
      workspaceRoot,
      staged,
      new Map(staged.map((f) => [f, ''])),
      true,
    )
    sources.push(...staged.filter((f) => outputs?.has(f) !== true))
  }
  return sources.filter((f) => heldStat(f) === undefined)
}

/** A file's name up to its first dot: `src/two.ts` makes `dist/two.js` and `dist/two.d.ts`. */
export const stemOf = (abs: string): string => path.basename(abs).split('.', 1)[0]!

/** Whether one of `goneSources` is a file the task's inputs name: a page's source. */
export const inputGone = (args: Parameters<typeof goneSources>[0]): boolean =>
  goneInputs(args).length > 0

function goneInputs(args: Parameters<typeof goneSources>[0]): readonly string[] {
  const { config, projectDir } = args.node
  const files = config.inputs?.files ?? []
  const wsFiles = config.inputs?.workspaceFiles ?? []
  const gone = goneSources(args)
  if (gone.length === 0) return gone
  const inProject = outputMatcher(files)
  const inRoot = outputMatcher(wsFiles)
  return gone.filter(
    (abs) => inProject(relPosix(projectDir, abs)) || inRoot(relPosix(args.workspaceRoot, abs)),
  )
}

/** Whether a committed output of the task's is gone that `held` doesn't lay back. */
export function pageStaysGone(
  args: Pick<ComputeHashArgs, 'node' | 'workspaceRoot' | 'gitFilesCache'>,
  held: ReadonlyMap<string, string>,
  /** The tasks that add to its outputs. */
  adders: readonly TaskNode[],
  /** It is not in this run, which so lays no page of its. */
  outside = false,
): boolean {
  const { node, workspaceRoot, gitFilesCache: run } = args
  if (run === undefined) return false
  const gone = goneFrom(run).files
  if (gone.length === 0) return false
  const { config, projectDir } = node
  const mine = committedOutputOids(config, projectDir, workspaceRoot, gone, run.stagedOids, true)
  // One a task's own pass removed has no source: a record that names it is right.
  // An uncached one's comes back with its source, and no start of it is laid
  // (`goneStarts`).
  const own = config.cache === true && !outside ? [node.id] : []
  const tasks = [...own, ...(node.addsToOutputsOf ?? []), ...adders.map((a) => a.id)]
  // `rm -rf dist` after a pass that ended without it: the rest goes back, with the record.
  const wiped = wipedFolders(run, config, projectDir, workspaceRoot)
  const stayed = wiped.length > 0 && onlyWiped(wiped, mine) ? staysGone(args) : () => false
  return [...(mine?.keys() ?? [])].some(
    (abs) =>
      !held.has(abs) &&
      heldStat(abs) === undefined &&
      !stayed(abs) &&
      !tasks.some((id) => removedLast(workspaceRoot, id, abs)),
  )
}

export function outputFolders(config: TaskConfig, projectDir: string, root: string): string[] {
  const under = (globs: readonly string[] | undefined, base: string): string[] =>
    (globs ?? [])
      .filter((g) => !g.startsWith('!'))
      .map(staticPrefix)
      .map((p) => path.resolve(base, p))
  return [
    ...under(config.outputs?.files, projectDir),
    ...under(config.outputs?.workspaceFiles, root),
  ]
}

/** The folders of a task's outputs that were gone whole before any task ran. */
export function wipedFolders(
  run: GitFilesCache,
  config: TaskConfig,
  projectDir: string,
  root: string,
): string[] {
  const { folders } = goneFrom(run)
  return outputFolders(config, projectDir, root).filter((dir) => folders.has(dir))
}

/** The key part of each of `files` a run or a restore here left: what its command starts from. */
export function heldStarts(
  run: GitFilesCache,
  memo: CacheLayer['memo'],
  workspaceRoot: string,
  files: readonly string[],
): Map<string, string> {
  const proven = foldedIdentities(run, memo, workspaceRoot)
  const held = new Map<string, string>()
  for (const abs of files) {
    // Asked now, not at the run's start: a task's write since is no proof.
    const st = heldStat(abs)
    if (st === undefined || !isFileOrLink(st)) continue
    const rel = relPosix(workspaceRoot, abs)
    const id = `${rel}\0${identityOf(st)}`
    // Put back since the run looked (`git stash pop`): its bytes may be the task's.
    if (!proven.has(id) && seenOf.get(run)?.has(id) === false) {
      seenOf.get(run)!.add(id)
      const oid = run.stagedOids.get(abs)
      if (oid !== undefined) {
        // First: a save after the proof is not what was proven.
        noteYoung(run, id, abs, st)
        const again = notedCommitted(
          workspaceRoot,
          [{ ino: st.ino, ctimeMs: st.ctimeMs, rel, oid }],
          new Set(),
        )
        if (again.has(rel)) proven.set(id, again.get(rel))
      }
    }
    if (!proven.has(id)) continue
    // A save later in the same whole second keeps the stamp, not the bytes.
    const young = youngOf.get(run)?.get(id)
    const bytes = young === undefined ? undefined : digestOf(abs)
    if (young !== bytes) {
      const oid = run.stagedOids.get(abs)
      if (oid === undefined) continue
      // By a task of this run that has noted it since, or by a person.
      const now = notedCommitted(
        workspaceRoot,
        [{ ino: st.ino, ctimeMs: st.ctimeMs, rel, oid }],
        new Set(),
      )
      if (!now.has(rel)) continue
      youngOf.get(run)!.set(id, bytes)
      proven.set(id, now.get(rel))
    }
    const own = proven.get(id)
    if (own !== undefined) held.set(abs, own)
    else if (!run.isFiltered(abs)) held.set(abs, run.stagedOids.get(abs)!)
  }
  return held
}

/** By run: the bytes of each changed committed file whose stamp a later save in its whole second would keep. */
const youngOf = new WeakMap<object, Map<string, string | undefined>>()

function noteYoung(run: object, id: string, abs: string, st: { ctimeMs: number }): void {
  if (stampGrainMs(st.ctimeMs) === 0) return
  let of = youngOf.get(run)
  if (of === undefined) youngOf.set(run, (of = new Map()))
  const bytes = digestOf(abs)
  of.set(id, bytes)
  // By its path too, as first seen: a sandbox's link moves the ctime of the id.
  const rel = id.slice(0, id.lastIndexOf('\0'))
  if (!of.has(rel)) of.set(rel, bytes)
}

/** Whether `abs` still holds the bytes the run first saw there, on a disk of whole seconds: whatever its times say. */
export function asFirstSeen(run: GitFilesCache, workspaceRoot: string, abs: string): boolean {
  const seen = youngOf.get(run)?.get(relPosix(workspaceRoot, abs))
  return seen !== undefined && seen === digestOf(abs)
}

/**
 * The ones of `held` that start from what git holds, by the index OID an
 * executor with its own checkout writes back (`writeIndexBlobs`).
 */
export function heldBlobs(
  git: GitFilesCache | undefined,
  held: ReadonlyMap<string, string> | undefined,
): Map<string, string> | undefined {
  if (git === undefined || held === undefined) return undefined
  return new Map(
    [...held].filter(([abs, id]) => git.stagedOids.get(abs) === id && !git.isFiltered(abs)),
  )
}

/**
 * As `heldOutputs`, for a task whose inputs nothing described (uncached, or
 * under `--no-cache`): a clean before a run is the run's, not the cache's.
 */
export async function heldOutputsUnkeyed(
  args: ComputeHashArgs,
): Promise<ReadonlyMap<string, string> | undefined> {
  const staged = args.gitFilesCache?.stagedOids
  if (staged === undefined || staged.size === 0) return undefined
  const held = await heldOutputs(args, changedNames(staged))
  if (args.node.config.cache === true) return held
  // A page its last pass removed goes back with its source, and the record that names it.
  if (!cameBack(args.workspaceRoot, args.node.id, args.gitFilesCache)) return held
  const gone = goneStarts(args, true)
  return gone === undefined ? held : new Map([...gone, ...(held ?? [])])
}

/**
 * A tracked file's lstat, or undefined where none can be: under a folder that
 * became a link to itself (ELOOP) too. A tracked `src/d/e` there failed the
 * key "internal error ... ELOOP" (2026-11-29); it is no proof of anything.
 */
export function heldStat(abs: string): Stats | undefined {
  try {
    return lstatOrAbsent(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') return undefined
    throw err
  }
}

/** `over`'s entries before `base`'s, with neither copied: a base holds every file of the workspace. */
class Layered extends Map<string, string> {
  constructor(
    private readonly base: ReadonlyMap<string, string>,
    private readonly over: ReadonlyMap<string, string>,
  ) {
    super()
  }
  override get(k: string): string | undefined {
    return this.over.get(k) ?? this.base.get(k)
  }
  override has(k: string): boolean {
    return this.over.has(k) || this.base.has(k)
  }
}
const layered = (base: ReadonlyMap<string, string>, over: ReadonlyMap<string, string>) =>
  new Layered(base, over)

/** By identity, the start the task had: a user's edit (`OwnStart`), or undefined for git's. */
type Folded = Map<string, string | undefined>

const foldedOf = new WeakMap<GitFilesCache, Folded>()
/** Each file `foldedIdentities` asked about, as it was then. */
const seenOf = new WeakMap<GitFilesCache, Set<string>>()

/**
 * The `rel\0ino:ctime` of each of the run's changed tracked files, as it first
 * asks that a run noted as a task's (`notedCommitted`), or that a stamp holds
 * under an entry whose key folded their index OID (`foldedStamps`). One read
 * of each per run.
 */
function foldedIdentities(
  run: GitFilesCache,
  memo: CacheLayer['memo'],
  workspaceRoot: string,
): Folded {
  let proven = foldedOf.get(run)
  if (proven !== undefined) return proven
  const probes: StampProbe[] = []
  for (const [abs, oid] of run.stagedOids) {
    const st = heldStat(abs)
    if (st === undefined || !isFileOrLink(st)) continue
    const rel = relPosix(workspaceRoot, abs)
    probes.push({ ino: st.ino, ctimeMs: st.ctimeMs, rel, oid })
    noteYoung(run, `${rel}\0${identityOf(st)}`, abs, st)
  }
  seenOf.set(run, new Set(probes.map((p) => `${p.rel}\0${identityOf(p)}`)))
  const moved = new Set<string>()
  const noted = notedCommitted(workspaceRoot, probes, moved)
  const ids = new Map<string, string | undefined>()
  for (const p of probes)
    if (noted.has(p.rel)) ids.set(`${p.rel}\0${identityOf(p)}`, noted.get(p.rel))
  const unnoted = probes.filter((p) => !noted.has(p.rel) && !moved.has(p.rel))
  for (const id of memo.foldedStamps?.(unnoted) ?? []) ids.set(id, undefined)
  proven = ids
  foldedOf.set(run, proven)
  return proven
}

/** Whether `abs` held a task's result, and no person's edit, when the run first looked: keys name what that started from. */
export function heldAtStart(
  run: GitFilesCache,
  memo: CacheLayer['memo'],
  workspaceRoot: string,
  abs: string,
): boolean {
  const prefix = `${relPosix(workspaceRoot, abs)}\0`
  for (const id of foldedIdentities(run, memo, workspaceRoot).keys())
    if (id.startsWith(prefix)) return true
  return false
}

/**
 * Hash the resolved task config: every config-time decision folds into the key,
 * imported values included (the loader baked them in). Every load path refuses
 * non-JSON values (workspace/json-data.ts), so this JSON is the config as vx
 * reads it. The WeakMap memo skips stringify and xxh3 on a repeat.
 */
export function hashTaskConfig(cfg: TaskConfig, hashCache?: HashCache): string {
  if (hashCache) {
    const cached = hashCache.taskConfig.get(cfg)
    if (cached !== undefined) return cached
    const hash = xxh3hex(JSON.stringify(hashableConfig(asRun(cfg, hashCache))))
    hashCache.taskConfig.set(cfg, hash)
    return hash
  }
  return xxh3hex(JSON.stringify(hashableConfig(cfg)))
}

/**
 * The config as the task runs it, where a run-level value changes what is
 * saved: folded as the task's own field would be, and only then, so keys that
 * never ran under one stay.
 *
 * Workspace `outputs.clean: false` saves leftovers: a key that missed it hit
 * that entry once the clean was back. A non-`'immutable'` strategy keeps a save
 * the check would withhold: unfolded, that entry was hit once the check was
 * back.
 */
function asRun(cfg: TaskConfig, hashCache: HashCache): TaskConfig {
  let out = cfg
  if (workspaceClean.get(hashCache) === false && cfg.outputs && cfg.outputs.clean === undefined) {
    out = { ...out, outputs: { ...cfg.outputs, clean: false } }
  }
  const strategies = inputStrategies.get(hashCache)
  const inputs = cfg.inputs
  if (strategies !== undefined && inputs !== undefined && cfg.exec !== undefined) {
    const own = inputs.stability?.strategy
    const runs = strategies.run ?? own ?? strategies.workspace ?? 'immutable'
    if (runs !== (own ?? 'immutable')) {
      out = { ...out, inputs: { ...inputs, stability: { ...inputs.stability, strategy: runs } } }
    }
  }
  return out
}

/**
 * Project the config for hashing: `exec.remote` and `exec.worker` are placement
 * only, so they are stripped: the same command over the same inputs gives the
 * same outputs wherever it runs, and a key moving with placement would split a
 * laptop from a pool. A config with no `remote` takes the fast path; the spread
 * is byte-identical for any config with an `exec`, and none without one reaches
 * here. `timeout`/`retries` stay folded by design.
 */
function hashableConfig(cfg: TaskConfig): unknown {
  // Keys sorted: moving `cache` above `exec`, or a `define` in another order,
  // missed every key of the task, and a `project` or `graph` plugin writes a
  // config the lock never sorted.
  const env = cfg.inputs?.env
  const pass = cfg.exec?.env?.passThrough
  const secret = cfg.exec?.env?.secret
  const inFiles = cfg.inputs?.files
  const inWs = cfg.inputs?.workspaceFiles
  const outFiles = cfg.outputs?.files
  const outWs = cfg.outputs?.workspaceFiles
  const deps = cfg.dependsOn
  const sandbox = listsSorted(cfg.exec?.sandbox)
  if (
    sandbox === cfg.exec?.sandbox &&
    cfg.exec?.remote === undefined &&
    cfg.exec?.worker === undefined &&
    sortedNames(env) &&
    sortedNames(pass) &&
    sortedNames(secret) &&
    sortedNames(inFiles) &&
    sortedNames(inWs) &&
    sortedNames(outFiles) &&
    sortedNames(outWs) &&
    sortedNames(deps)
  )
    return keysSorted(cfg)
  const {
    remote: _remote,
    worker: _worker,
    ...execRest
  } = cfg.exec ?? ({} as NonNullable<TaskConfig['exec']>)
  // Env names are sets: each value is read by its name, so their order
  // keys nothing (conformance env/declared-order-irrelevant).
  if (!sortedNames(pass)) execRest.env = { ...execRest.env, passThrough: [...pass!].sort() }
  if (!sortedNames(secret)) execRest.env = { ...execRest.env, secret: [...secret!].sort() }
  if (sandbox !== undefined) execRest.sandbox = sandbox
  const out: TaskConfig = cfg.exec === undefined ? { ...cfg } : { ...cfg, exec: execRest }
  if (!sortedNames(env)) out.inputs = { ...out.inputs!, env: [...env!].sort() }
  // Globs are sets too: a `!` subtracts in any order (schema.md), and
  // dependsOn names edges, not a sequence (conformance growth,
  // cache/input-globs-reordered-replays; Turbo replays).
  if (!sortedNames(inFiles)) out.inputs = { ...out.inputs!, files: [...inFiles!].sort() }
  if (!sortedNames(inWs)) out.inputs = { ...out.inputs!, workspaceFiles: [...inWs!].sort() }
  if (!sortedNames(outFiles)) out.outputs = { ...out.outputs!, files: [...outFiles!].sort() }
  if (!sortedNames(outWs)) out.outputs = { ...out.outputs!, workspaceFiles: [...outWs!].sort() }
  if (!sortedNames(deps)) out.dependsOn = [...deps!].sort()
  return keysSorted(out)
}

/** A sandbox's grants, denials and ignores are sets; itself where each is sorted. */
function listsSorted(sandbox: ExecConfig['sandbox']): ExecConfig['sandbox'] {
  if (sandbox === undefined) return sandbox
  let out = sandbox
  for (const kind of ['allow', 'deny', 'ignore'] as const)
    for (const [name, list] of Object.entries(sandbox[kind] ?? {}))
      if (Array.isArray(list) && !sortedNames(list))
        out = {
          ...out,
          [kind]: { ...out[kind], [name]: [...list].sort((a, b) => (a < b ? -1 : 1)) },
        }
  return out
}

function sortedNames(names: readonly string[] | undefined): boolean {
  if (names === undefined) return true
  for (let i = 1; i < names.length; i++) if (names[i - 1]! > names[i]!) return false
  return true
}

/**
 * A group's key: its upstream, and for a no-op task — one with `inputs`,
 * the default `build` (projects.ts) or a config's — its own inputs too,
 * the way a task's key folds them.
 */
export async function computeGroupKey(args: ComputeHashArgs): Promise<string> {
  if (args.node.config.inputs === undefined) return computeGroupHash(args.node, args.upstream)
  return computeTaskHash(args)
}

/**
 * A group's key is `computeGroupHash` of its definition and its
 * upstream, so a live upstream with the same ids and keys in the same order derives these
 * bytes (execute-task's `sameUpstream`).
 */
export interface UpfrontGroupKey {
  key: string
  upstream: TaskOutcome[]
}

/**
 * A group's hash (no `exec`) from its own definition and its upstream
 * outcomes, so a dependent folding the group invalidates when the group is
 * edited (a new task, M 2026-11-25) or anything beneath it changes. Members
 * sorted, order-independent.
 */
export function computeGroupHash(node: TaskNode, upstream: TaskOutcome[]): string {
  const ids = upstream
    .map((u) => `${idOfTask(u.node)}:${u.hash ?? ''}`)
    .sort()
    .join('|')
  return xxh3hex(`group|${hashTaskConfig(node.config)}|${ids}`)
}

/**
 * The rows of a task's dependencies that are groups: a group records no run,
 * so its direct members are named through it, each once per task. What is under
 * those keeps rows of its own: a task's in its entry, a no-op's as key rows,
 * and a group's here, once a run. A row per task below, however deep, was the
 * packages squared, and cubed where they need each other (4.9 GB at 320).
 */
function groupRows(
  groups: readonly TaskOutcome[],
  sink: KeyRowsSink | undefined,
): TaskInputComponent[] {
  const rows: TaskInputComponent[] = []
  const seen = new Set<TaskNode>()
  const nested: TaskOutcome[] = []
  for (const g of groups)
    for (const m of g.groupUpstream!) {
      if (seen.has(m.node) || m.hash === undefined) continue
      seen.add(m.node)
      const name = `${idOfTask(g.node)}${GROUP_VIA}${idOfTask(m.node)}`
      rows.push({ kind: 'upstream', name, hash: m.hash })
      nested.push(m)
    }
  if (sink === undefined) return rows
  const taken = (groupRowsTaken.get(sink) ?? groupRowsTaken.set(sink, new Set()).get(sink))!
  for (let g = nested.pop(); g !== undefined; g = nested.pop()) {
    if (g.groupUpstream === undefined || g.node.config.inputs !== undefined) continue
    if (g.hash === undefined || taken.has(g.hash)) continue
    taken.add(g.hash)
    const own: TaskInputComponent[] = []
    for (const m of g.groupUpstream) {
      if (m.hash !== undefined) own.push({ kind: 'upstream', name: idOfTask(m.node), hash: m.hash })
      nested.push(m)
    }
    if (own.length > 0) sink.take(g.node, g.hash, own)
  }
  return rows
}
const groupRowsTaken = new WeakMap<KeyRowsSink, Set<string>>()
