// A task with a command that is not persistent: the common case. Each step
// is its own file with a typed input and output:
//
//   policy    task-policy.ts     what it may do (read, write, plan a save)
//   key       here               its key, taken mid-run
//   probe     here               a hit restored, or a miss
//   describe  miss-inputs.ts     the miss's input set, once
//   attempts  attempt.ts         the retry loop and each attempt
//   recheck   input-recheck.ts   do the key's inputs still hold
//   save      task-save.ts       the one save verdict, carried out
//   outcome   miss-outcome.ts    what it all adds up to

import { keepNote, noteDatedBack, noteKept } from './kept-notes.js'
import { tagged } from '../ui/index.js'
import { bothClocksNow, fsClockNow, runClockDir } from '../memo/index.js'
import { type CacheEntry, FULL_CACHE_POLICY, type TaskInputComponent } from '../cache/index.js'
import type { LookForAdded } from './upstream-inputs.js'
import { type KeyFact, signalExitCode, warmSpares } from '../exec/index.js'
import { RestoreDemoted, type TaskOutcome } from '../graph/index.js'
import { printable, relPosix, span } from '../util/index.js'
import { warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs } from './execute-task.js'
import { OutputGuard } from './attempt-outputs.js'
import { GivenBack, runAttempts } from './attempt.js'
import {
  addedInputOf,
  backdateUnsaved,
  fingerprintMoved,
  type KeyCheck,
  uncachedInputHeld,
} from './input-recheck.js'
import {
  commandStart,
  describeMiss,
  markSecretRows,
  type PreDescribed,
  sayInputDeclarations,
} from './miss-inputs.js'
import { madeKey } from './made-key.js'
import { missOutcome } from './miss-outcome.js'
import { type SaveFacts, withCheckFacts } from './miss-save.js'
import { AttemptSignal, AttemptStream, type MissRun, TaskSecrets } from './miss-run.js'
import { getContext } from './remote-prefetch.js'
import { forwardedSignal } from './signals.js'
import {
  computeTaskHash,
  describeTaskInputs,
  probeAnswers,
  keyOf,
  keyOrDescribe,
  offerKeyRows,
} from './task-hash.js'
import { type TaskPolicy, taskPolicy } from './task-policy.js'
import { isLocalExecutor, localExecutor } from './local-executor.js'
import { isAborted, stopOf, taskEnv } from './task-process.js'
import { applySave, saveVerdict } from './task-save.js'
import { restoreOrMiss } from './restore-or-miss.js'
import { takeSettled } from './settled-elsewhere.js'
import { keyedByOutputs } from './upstream.js'
import { keptOutcome } from './watch-kept.js'

/** Whether this task reads the cache: a cached, not remote-only task with a read axis on. */
export function readsCache(args: ExecuteArgs): boolean {
  const policy = args.run.cachePolicy ?? FULL_CACHE_POLICY
  return (
    args.remoteOnly !== true &&
    args.node.config.cache === true &&
    (policy.localRead || policy.remoteRead)
  )
}

/**
 * Restore the up-front probe's hit, or demote it. A key taken before a task
 * rewrote the lockfile names an install the tree no longer holds, and the
 * lazy path never probes one: demoted like a vanished hit, it runs
 * dep-gated. The hit may be restoring AHEAD of this task's deps, and a
 * command run now would build from outputs they have not written yet and
 * save that under the good key: the scheduler runs it again once they are
 * done (admission drops the probe).
 */
export async function restoreProbed(
  args: ExecuteArgs,
  hash: string,
  hit: CacheEntry,
  taskStartNs: bigint,
): Promise<TaskOutcome> {
  const cacheOpStart = performance.now()
  const restored = fingerprintMoved(args)
    ? null
    : await restoreOrMiss(args, hash, hit, cacheOpStart, taskStartNs)
  if (restored !== null) return restored
  throw new RestoreDemoted(args.node.id)
}

export async function executeCachedTask(args: ExecuteArgs): Promise<TaskOutcome> {
  const { node } = args
  // A task that runs may write anywhere (`warmOutputs`).
  args.run.cache.memo.dropWarm?.()
  const policy = taskPolicy(args)
  // When the task started, as an offset from run start, for EVERY outcome
  // (hits included), so the timeline shows when each task actually ran.
  const taskStartNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
  const { hash, pre, got, miss } = await keyFor(args, policy)
  // Another key than the leader's: not run, or its result lay under the wrong one.
  const { expects } = args.led ?? {}
  if (expects !== undefined && expects !== hash) throw new OtherKey(hash, await keyFacts(args))

  // The local no-op half of `exec.remote: 'only'`: no remote executor took
  // the task, so it succeeds without running. The hash was still computed:
  // dependents fold it.
  if (args.remoteOnlyNoop === true) {
    return {
      node,
      status: 'success',
      exitCode: 0,
      durationMs: 0,
      hash,
      timing: { startNs: taskStartNs, endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs },
    }
  }

  const kept = await keptOutcome(args, policy, hash, taskStartNs)
  if (kept !== undefined) return kept
  const hit = await probe(args, policy, hash, taskStartNs, got)
  // Any remote copy is in by now: the rows its ingest would keep go.
  args.run.dropKeyRows?.(hash)
  if (hit !== null) return hit
  const from = { hash, taskStartNs, pre, ready: miss?.() }
  try {
    const out = await runMiss(args, policy, from)
    keepNote(args, hash, out)
    return (await fetchedAfterAll(args, policy, hash, taskStartNs, out)) ?? out
  } catch (err) {
    if (!(err instanceof GivenBack)) throw err
    const { download: _elsewhere, ...rest } = args
    const here: ExecuteArgs = { ...rest, executor: localExecutor() }
    if (args.belowRemoteOnly === true) here.belowNoop = true
    const out = await runMiss(here, taskPolicy(here), { hash, taskStartNs, back: err })
    keepNote(here, hash, out)
    return out
  }
}

/**
 * A task run only because its download was slower failed here (a secret or a
 * tool this machine lacks): its cached result is fetched after all, or a slow
 * line turned a hit into a red run.
 */
async function fetchedAfterAll(
  args: ExecuteArgs,
  policy: TaskPolicy,
  hash: string,
  taskStartNs: bigint,
  ran: TaskOutcome,
): Promise<TaskOutcome | null> {
  const { cache } = args.run
  if (ran.status !== 'failed') return null
  const opStart = performance.now()
  const entry = await cache.getGivenUp?.(hash, getContext(args.node, policy.exec.command))
  if (!entry) return null
  const restored = await restoreOrMiss(args, hash, entry, opStart, taskStartNs, ran)
  if (restored !== null)
    warnOf(args.log)(
      `[vx] ${args.node.id}: failed here, run instead of a slow download; its cached result was fetched after all`,
    )
  return restored
}

/** Runs the command of a task no cache answered, and saves what it left. */
async function runMiss(
  args: ExecuteArgs,
  policy: TaskPolicy,
  from: {
    readonly hash: string
    readonly taskStartNs: bigint
    readonly pre?: PreDescribed | undefined
    readonly ready?: PreparedMiss | undefined
    /** A remote gave it back: its inputs are described, and what they say is said. */
    readonly back?: GivenBack
  },
): Promise<TaskOutcome> {
  const { node } = args
  const { hash, taskStartNs, pre, ready, back } = from
  // It will spawn: the first such task starts the spare shells.
  if (isLocalExecutor(args.executor) && node.config.exec?.sandbox === undefined) warmSpares()

  // Built while it waited for its slot, once the lookup it awaited missed;
  // a secret held since then (a sandbox's proxy token) joins its mask.
  ready?.secrets.refresh()
  const env = ready?.env ?? taskEnv(node, policy.exec, args.run.workspaceRoot)
  const wallclockStartNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
  const { inputs, secrets } =
    back === undefined
      ? await describeMiss(args, policy, env, pre, ready?.secrets)
      : {
          inputs: { ...back.from.inputs, commandFrom: commandStart(args, policy) },
          secrets: back.from.secrets,
        }

  const fetched = await fetchDeferredUpstream(args, hash, taskStartNs)
  if (fetched !== undefined) return fetched

  const m: MissRun = {
    args,
    policy,
    hash,
    inputs,
    env,
    secrets,
    storedCommand: secrets.text(policy.exec.command),
    stream: new AttemptStream(node, args.log),
    signal: new AttemptSignal(args, policy.timeout),
    // The one the attempts before it had: it knows what they found and changed.
    guard: (back?.soFar?.attempt ?? 0) > 0 ? back!.from.guard : new OutputGuard(args, policy),
    sandbox: {
      violations: [],
      made: [],
      withheld: [],
      upstreamOutputs: [],
      writes: undefined,
    },
    load: {},
    attempt: 0,
    startedMs: 0,
    endedMs: 0,
  }
  // A stop that landed during the awaits above (the key, the probe, the
  // input description): the first attempt would wipe the last build and
  // hand the executor a request after the run had stopped.
  if (isAborted(stopOf(args))) {
    return {
      node,
      status: 'aborted',
      exitCode: signalExitCode(forwardedSignal(stopOf(args)?.reason)),
      durationMs: 0,
      hash,
      timing: {
        startNs: wallclockStartNs,
        endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs,
      },
    }
  }
  if (args.executor.capabilities?.settles === true) {
    const ran = await runAttempts(m, wallclockStartNs, back?.soFar)
    if ('outcome' in ran) return ran.outcome
    const endNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
    return takeSettled(m, ran, { startNs: wallclockStartNs, endNs })
  }
  const keyedTasks = args.run.keyedTasks
  // An uncached task describes no inputs, yet a dependant's key may fold
  // its key, and nothing re-checks it: its inputs' facts before its command
  // let that dependant's save judge an edit made while it ran (by bytes only
  // under a strategy other than 'immutable', which then passes over the
  // command's own rewrite of the same bytes). A describe that keys
  // otherwise (bytes moved since its key) or fails leaves it to its ctimes.
  // Its rows are kept too, so `vx why` names the input that moved its key
  // (inputs are a task's own, cached or not, M 2026-12-05): described for
  // them only when the history holds no rows for this key yet, so a run
  // whose uncached keys did not move describes nothing more. Under
  // `severity: 'error'` it needs its facts for itself too: a write to its
  // inputs while it ran fails it, as it fails a cached task.
  const keyRows: TaskInputComponent[] = []
  const failsOnMove =
    policy.stability.severity === 'error' && policy.stability.strategy !== 'unchecked'
  // Run elsewhere, its executor says what moved there: only its rows are wanted.
  const elsewhere = args.executor.capabilities?.remote === true
  const wantsFacts = !elsewhere && (keyedTasks?.isFolded(node.id) === true || failsOnMove)
  const newKey =
    inputs.described === undefined &&
    node.config.inputs !== undefined &&
    node.config.exec?.persistent === undefined &&
    args.run.keyRowsKept?.(hash) === false
  const unsavedFacts =
    inputs.described === undefined &&
    node.config.inputs !== undefined &&
    node.config.exec?.persistent === undefined &&
    (wantsFacts || newKey)
      ? await describeTaskInputs({
          ...hashArgsOf(args),
          probesAfterWrites: args.run.probesAfterWrites,
          captureInto: keyRows,
        }).then(
          (d) => {
            if (d.hash !== hash) return undefined
            markSecretRows(keyRows, node.config.exec?.env?.secret, secrets)
            args.run.keepKeyRows?.(hash, keyRows)
            // Said once per key, as a cached task's are once per miss.
            if (newKey) sayInputDeclarations(args, policy, d.inputs)
            return wantsFacts
              ? {
                  facts: inputs.keyed(d.facts),
                  added: addedOf(d),
                  described: d,
                }
              : undefined
          },
          () => undefined,
        )
      : undefined
  const unsavedFrom =
    failsOnMove &&
    node.config.inputs !== undefined &&
    node.config.exec?.persistent === undefined &&
    inputs.described === undefined
      ? fsClockNow(runClockDir(args.run.cacheDir, args.run.workspaceRoot))
      : undefined
  // One over a task whose key names other bytes saves nothing, nor does any task above it.
  const writes = args.run.cachePolicy ?? FULL_CACHE_POLICY
  if (
    keyedTasks !== undefined &&
    policy.unkeyedUpstream === undefined &&
    (policy.save ||
      (wantsFacts && (writes.localWrite || writes.remoteWrite) && keyedTasks.isUnderSave(node.id)))
  )
    await keyedTasks.starting(args)
  // Last before the attempts, reading only the listed folders that moved
  // (one lstat each when none did). Another machine runs from the key's inputs.
  // An uncached task saves nothing: what it found is its dependants' to judge.
  const before = inputs.described ?? unsavedFacts?.described
  if (before !== undefined && isLocalExecutor(args.executor)) {
    try {
      m.addedBefore = addedInputOf(m, before, true)
    } catch {
      // Unreadable or git refused: moved, so nothing saves over it.
      m.addedBefore = node.projectDir
    }
  }
  // It may act on what is under it (a deploy), and nothing takes that back.
  const moved = policy.cacheable ? undefined : await keyedTasks?.builtOverMoved(args)
  if (moved !== undefined) {
    const inputMoved = printable(relPosix(args.run.workspaceRoot, moved.file))
    warnOf(args.log)(
      `[vx] ${node.id}: \`${inputMoved}\`, an input of ${moved.task}, changed after that task's key was taken, and ` +
        `${moved.by} ran over it — inputs.stability.severity is 'error', so the task does not run`,
    )
    const at = process.hrtime.bigint() - args.run.runStartHrTimeNs
    return {
      node,
      status: 'failed',
      exitCode: 1,
      durationMs: 0,
      hash,
      inputMoved,
      timing: { startNs: at, endNs: at },
    }
  }
  if (isLocalExecutor(args.executor)) await noteKept(args, hash)
  // Its files land after its command is over.
  const farAway = !isLocalExecutor(args.executor)
  let ran: Awaited<ReturnType<typeof runAttempts>>
  try {
    m.startedMs = Date.now()
    ran = await runAttempts(m, wallclockStartNs, back?.soFar)
  } catch (err) {
    if (farAway) m.guard.writing(false)
    throw err
  }
  const passed = 'exitCode' in ran && ran.exitCode === 0
  if (farAway) m.guard.writing(false)
  await m.guard.noteOwn(passed)
  // Killed mid-command (`--fail-fast`, Ctrl-C), it kept what it wrote, maybe from bytes an edit
  // has since replaced (task-save.ts). Once noted: `noteOwn` takes a new date for a write.
  if ('outcome' in ran && ran.outcome.status === 'aborted') await backdateUnsaved(m)

  // A failure saves no entry: its key's rows are kept as an uncached task's,
  // so `vx why` names what moved its key, on it and on the run after it.
  // Each run's of a task that keeps its outputs too, saved or not: they tell whether
  // what a stopped one wrote still holds (`putCutBack`).
  // Rows a describe after the key took (a fold memo's) describe it only when
  // they derive it: an edit in between kept another key's rows under it.
  if (
    (policy.keepOutputs || ('exitCode' in ran && ran.exitCode !== 0)) &&
    inputs.captured.length > 0 &&
    inputs.described?.hash === hash &&
    args.run.keyRowsKept?.(hash) === false
  )
    args.run.keepKeyRows?.(hash, inputs.captured)
  if ('outcome' in ran) return ran.outcome
  m.endedMs = Date.now()
  if (keyedTasks !== undefined) {
    m.endedAt = fsClockNow(runClockDir(args.run.cacheDir, args.run.workspaceRoot))
    const described = inputs.described
    keyedTasks.ran(
      args,
      described === undefined
        ? unsavedFacts
        : {
            facts: inputs.keyed(described.facts),
            added: addedOf(described),
          },
      policy.save ? m.endedAt : undefined,
      m.addedBefore,
    )
    // It fails over a move under it as a saved one does.
    if (failsOnMove && !policy.save && ran.exitCode === 0)
      keyedTasks.saved(args, undefined, m.startedMs, m.endedMs)
  }
  const wallclockEndNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
  const check: KeyCheck = {
    unkeyed: back !== undefined && args.belowRemoteOnly === true,
  }
  if (unsavedFrom !== undefined && ran.exitCode === 0)
    await uncachedInputHeld(m, unsavedFacts?.described, unsavedFrom, check)
  const saveBy = async (c: KeyCheck): Promise<{ saved: boolean; unsavedBytes?: number }> =>
    applySave(m, ran, await saveVerdict(m, ran, c), c)
  let save: { saved: boolean; unsavedBytes?: number }
  const saves = args.run.deferredSaves
  if (saves !== undefined && policy.save && ran.exitCode === 0) {
    // A moved input fails the task: decided before it is done.
    const verdict = failsOnMove ? await saveVerdict(m, ran, check) : undefined
    if (verdict !== undefined && verdict.kind !== 'save')
      save = await applySave(m, ran, verdict, check)
    else {
      // The command is done: its slot goes to the next task, and the save
      // runs after it. Its dependants still wait for it (`settledOf`); what
      // it finds rides the outcome when it settles.
      const settled: Promise<SaveFacts> = new Promise<void>((r) => setImmediate(r)).then(
        async () => {
          const now =
            verdict === undefined ? await saveBy(check) : await applySave(m, ran, verdict, check)
          // A save withheld dates the outputs back.
          if (!now.saved) noteDatedBack(args, hash)
          // A save on the run's lane parked its own settling here.
          const lane = saves.get(node.id)
          const facts: SaveFacts =
            lane !== undefined && lane !== settled ? await lane : now.saved ? { saved: true } : {}
          return withCheckFacts(facts, check, now.unsavedBytes)
        },
      )
      saves.set(node.id, settled)
      save = { saved: false }
    }
  } else save = await saveBy(check)
  if (m.sandbox.violations.length > 0)
    m.sandbox.owners = (await args.run.outputOwners?.(node)) ?? []
  const out = missOutcome(m, ran, check, save, { startNs: wallclockStartNs, endNs: wallclockEndNs })
  // Read by a saved task's key alone: nothing else pays for the look.
  if (
    out.status === 'success' &&
    keyedByOutputs(node) &&
    keyedTasks?.isUnderSave(node.id) === true
  ) {
    // Its files are not here to read: no key above it says what it made.
    if (out.cache?.deferred === true) out.cache.keylessBy ??= node.id
    else {
      const rows: TaskInputComponent[] = []
      out.made = await madeKey(args, hash, rows)
      if (args.run.keyRowsKept?.(out.made) === false) args.run.keepKeyRows?.(out.made, rows)
    }
  }
  return out
}

/** A key taken before the task's dispatch, and when (`KeyedTasks.keyedAt`). */
export interface PreparedKey {
  readonly key: { hash: string; pre?: PreDescribed }
  readonly at: number
  readonly atMs: number
  /** When its project's listing was last dropped before `at` (`droppedAtMs`). */
  readonly listedMs?: number | undefined
  /** Taken as the run began (`earlyKey`), not at `at`. */
  readonly early?: boolean
  /** The local-first lookup under it, asked while the task waited. */
  readonly got?: Promise<CacheEntry | null>
  /** What its command needs, built while it waited once that lookup missed; none before. */
  readonly miss?: () => PreparedMiss | undefined
}

interface PreparedMiss {
  readonly env: NodeJS.ProcessEnv
  readonly secrets: TaskSecrets
}

/**
 * Take a ready task's key while it waits for a slot (`SchedulerOptions.prepare`),
 * for its dispatch to read back: the key and the description it folds were
 * most of what a cold miss did in its slot before its command. Their facts
 * are dated now, so the re-check after the command sees any write since.
 */
export function prepareKey(args: ExecuteArgs): void {
  const prepared = args.run.preparedKeys
  if (prepared === undefined || args.preProbed !== undefined || args.upfrontKey !== undefined)
    return
  const policy = taskPolicy(args)
  if (!policy.cacheable) return
  const { at, atMs } = bothClocksNow(runClockDir(args.run.cacheDir, args.run.workspaceRoot))
  const listedMs = args.run.gitFilesCache?.droppedAtMs(args.node.projectDir)
  const taken = earlyKey(args, policy).then(async (hash): Promise<PreparedKey> => {
    if (hash !== undefined) return { key: { hash }, at, atMs, early: true }
    const key = await derivedKey(args, policy)
    if (!policy.read) return { key, at, atMs, listedMs }
    const got = args.run.cache.get(key.hash, getContext(args.node, policy.exec.command))
    got.catch(() => {})
    // A miss's env and secret mask were ~0.07 ms of its slot before its
    // command (8,002 tasks: 0.5 slot-seconds); a hit never builds them.
    // Read, never awaited: a task that skips the lookup does not wait on it.
    let ready: PreparedMiss | undefined
    got.then(
      (hit) => {
        if (hit === null) ready = prepareMiss(args, policy)
      },
      () => {},
    )
    return { key, at, atMs, listedMs, got, miss: () => ready }
  })
  // Read by its dispatch, which rethrows it; a run that stops first never asks.
  taken.catch(() => {})
  prepared.set(args.node.id, taken)
}

/**
 * An input file added since the key, asked through `described`. Built here,
 * not in `executeCachedTask`: a closure there keeps that function's scope,
 * the attempt's output with it, and the run keeps this one to its end
 * (its kept log: up to 16 Mi characters a task).
 */
function addedOf(described: { added: LookForAdded }): LookForAdded {
  return (...asked) => described.added(...asked)
}

function prepareMiss(args: ExecuteArgs, policy: TaskPolicy): PreparedMiss {
  const env = taskEnv(args.node, policy.exec, args.run.workspaceRoot)
  return { env, secrets: new TaskSecrets(env, policy.exec, args.run.processSecrets?.()) }
}

/**
 * The key, taken mid-run (once the task is ready: `prepareKey`), not at
 * prepare time: a task whose `inputs.files`
 * matches a sibling's outputs (`'**\/*'` after a `codegen` step) needs those
 * on disk first. Taken WITHOUT capture, so a warm all-hit run allocates no
 * component array; a miss's rows are captured by the describe. An up-front
 * key is used verbatim: a restore-tier task may run before its deps finish,
 * so its live `upstream` is incomplete.
 */
async function keyFor(
  args: ExecuteArgs,
  policy: TaskPolicy,
): Promise<{
  hash: string
  pre?: PreDescribed
  got?: Promise<CacheEntry | null>
  miss?: () => PreparedMiss | undefined
}> {
  const known = args.preProbed?.hash ?? args.upfrontKey
  if (known !== undefined) return { hash: known }
  const prepared = args.run.preparedKeys?.get(args.node.id)
  if (prepared !== undefined) {
    args.run.preparedKeys!.delete(args.node.id)
    // Its key waits for a download only here (`earlyKey`).
    if (args.run.probesAfterWrites?.has(args.node.id) === true)
      await args.run.waitsWithSlot?.(args.node.id)
    const { key, at, atMs, listedMs, early, got, miss } = await prepared
    if (early !== true) args.run.keyedTasks?.keyedAt(args, at, atMs, listedMs)
    return got === undefined ? key : { ...key, got, ...(miss !== undefined ? { miss } : {}) }
  }
  // Taken as the run began, it answers from there: no `keyedNow`.
  const early = await earlyKey(args, policy)
  if (early !== undefined) return { hash: early }
  args.run.keyedTasks?.keyedNow(args)
  return derivedKey(args, policy)
}

/** The key a remote answered for before the writers below ran (`RunContext.earlyHeld`), its entry here now. */
async function earlyKey(args: ExecuteArgs, policy: TaskPolicy): Promise<string | undefined> {
  if (!policy.read || args.run.probesAfterWrites?.has(args.node.id) !== true) return undefined
  const early = (await args.run.earlyHeld)?.get(args.node.id)
  if (early === undefined) return undefined
  const hit = await args.run.cache.get(early, getContext(args.node, policy.exec.command))
  return hit === null ? undefined : early
}

/** Thrown for a task whose key here is not the one the machine that leads the run holds. */
export class OtherKey extends Error {
  constructor(
    readonly key: string,
    readonly facts: readonly KeyFact[],
  ) {
    super('its key here is another')
  }
}

async function keyFacts(args: ExecuteArgs): Promise<readonly KeyFact[]> {
  const captured: TaskInputComponent[] = []
  const { inputs } = await describeTaskInputs({
    ...hashArgsOf(args),
    probesAfterWrites: args.run.probesAfterWrites,
    captureInto: captured,
  })
  const says = probeAnswers(inputs)
  return captured.map((c) => {
    const said = says(c)
    return said === undefined ? c : { ...c, says: said }
  })
}

async function derivedKey(
  args: ExecuteArgs,
  policy: TaskPolicy,
): Promise<{ hash: string; pre?: PreDescribed }> {
  const hashArgs = { ...hashArgsOf(args), probesAfterWrites: args.run.probesAfterWrites }
  if (!policy.cacheable) return { hash: await keyOf(computeTaskHash(hashArgs)) }
  const captured: TaskInputComponent[] = []
  const { hash, described } = await keyOf(keyOrDescribe({ ...hashArgs, captureInto: captured }))
  if (described === undefined) return { hash }
  offerKeyRows(hashArgs, hash, captured)
  return { hash, pre: { described, captured } }
}

/**
 * A hit restored, or null for a miss. An up-front probe is reused: its hit
 * is restored, its null is a confirmed stable miss. No second `cache.get`.
 * The restore is timed as the user sees it (clean, restore, log replay).
 */
async function probe(
  args: ExecuteArgs,
  policy: TaskPolicy,
  hash: string,
  taskStartNs: bigint,
  /** A lookup made while the task waited for its slot (`prepareKey`). */
  got?: Promise<CacheEntry | null>,
): Promise<TaskOutcome | null> {
  if (!policy.read) return null
  const preProbed = args.preProbed
  if (preProbed !== undefined) {
    return preProbed.hit === null ? null : restoreProbed(args, hash, preProbed.hit, taskStartNs)
  }
  if (fingerprintMoved(args)) return null
  const cacheOpStart = performance.now()
  const endProbe = span('cache.get')
  if (got !== undefined) await args.run.waitsWithSlot?.(args.node.id)
  const hit = await (got ?? args.run.cache.get(hash, getContext(args.node, policy.exec.command)))
  endProbe()
  return hit ? restoreOrMiss(args, hash, hit, cacheOpStart, taskStartNs) : null
}

/**
 * The task runs a command HERE and missed, so what its dependency closure
 * produced has to be on disk: producers left deferred are fetched now, once
 * per run, on this task's own slot, since they are its critical path. A
 * remote-placed task needs nothing: its worker grafts the upstream bytes by
 * reference. The failed outcome when a fetch failed.
 */
async function fetchDeferredUpstream(
  args: ExecuteArgs,
  hash: string,
  taskStartNs: bigint,
): Promise<TaskOutcome | undefined> {
  if (args.executor.capabilities?.remote === true) return undefined
  // A command here may read what another machine's task left: once it is here.
  await args.run.trailing?.settle()
  if (args.run.deferred === undefined) return undefined
  try {
    await args.run.deferred.materializeFor(args.node)
    return undefined
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Nothing ran: the note is the frame's first line.
    args.log.taskStderr(
      args.node,
      `${tagged('warn', `[vx] ${msg}`, args.run.colors ?? { enabled: false })}\n`,
    )
    return {
      node: args.node,
      status: 'failed',
      exitCode: 1,
      durationMs: 0,
      hash,
      fetchFailed: true,
      timing: { startNs: taskStartNs, endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs },
    }
  }
}
