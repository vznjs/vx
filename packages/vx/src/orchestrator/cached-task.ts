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

import { noteElsewhere, noteLaidBeside, noteStampedKey } from './added-notes.js'
import { keepNote, noteEnded, noteDatedBack, noteKept, noteLater } from './kept-notes.js'
import { tagged } from '../ui/index.js'
import path from 'node:path'
import { bothClocksNow, fsClockNow, runClockDir, WORKSPACE_OUTPUT_PREFIX } from '../memo/index.js'
import {
  ArtifactVanishedError,
  type CacheEntry,
  committedFiles,
  FULL_CACHE_POLICY,
  type TaskInputComponent,
} from '../cache/index.js'
import { signalExitCode, warmSpares } from '../exec/index.js'
import { RestoreDemoted, RestoreFailed, type TaskOutcome } from '../graph/index.js'
import { span } from '../util/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs } from './execute-task.js'
import { OutputGuard } from './attempt-outputs.js'
import { upstreamOutputsHere } from './attempt-request.js'
import { GivenBack, runAttempts } from './attempt.js'
import { forgetLaid } from './laid-rows.js'
import {
  laidByCleanAbove,
  laysMoved,
  noteAsAdder,
  notePagesThere,
  noteSourcesOf,
  restoreHit,
  sweepLanded,
  takesFromAbove,
} from './hit-restore.js'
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
import { missOutcome } from './miss-outcome.js'
import { type SaveFacts, withCheckFacts } from './miss-save.js'
import { AttemptSignal, AttemptStream, type MissRun, TaskSecrets } from './miss-run.js'
import { getContext } from './remote-prefetch.js'
import { forwardedSignal } from './signals.js'
import {
  computeTaskHash,
  describeTaskInputs,
  keepsOutputs,
  keyOf,
  keyOrDescribe,
  offerKeyRows,
} from './task-hash.js'
import { type TaskPolicy, taskPolicy } from './task-policy.js'
import { isLocalExecutor, localExecutor } from './local-executor.js'
import { isAborted, taskEnv } from './task-process.js'
import { applySave, saveVerdict } from './task-save.js'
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

/**
 * A hit restored, or null when its artifact was removed after the probe (a
 * `vx cache clean`, here or for a workspace sharing the cache directory): a
 * miss. The restore has wiped the declared outputs by then; the run path
 * cleans them again and the task writes them. Any other throw fails the
 * task as a failed restore (`RestoreFailed`), never as a miss.
 */
export async function restoreOrMiss(
  args: ExecuteArgs,
  hash: string,
  hit: CacheEntry,
  cacheOpStart: number,
  taskStartNs: bigint,
  /** Its command ran and failed: nothing runs in the hit's place. */
  ranHere = false,
): Promise<TaskOutcome | null> {
  if (!ranHere) {
    if (takesFromAbove(args, hash, hit) || laysMoved(args, hash)) return null
    if (await keeperMoved(args)) return null
  }
  const describing = performance.now()
  const inputs = hit.source === 'remote' ? await remoteHitInputs(args, hash, hit) : undefined
  // The re-derivation is not the restore's time.
  const opStart = cacheOpStart + (performance.now() - describing)
  try {
    const restored = await restoreHit({ args, hash, hit, cacheOpStart: opStart, taskStartNs })
    if (inputs !== undefined) recordHitInputs(args, hash, inputs)
    return restored
  } catch (err) {
    if (!(err instanceof ArtifactVanishedError)) throw new RestoreFailed(err)
    warnOf(args.log)(`[vx] ${args.node.id}: ${err.message} — running it`)
    return null
  }
}

/**
 * Whether an uncached step above that keeps its outputs built here from a source saved after
 * its key was taken, its own or of a task under it: the hit's key names the old one, and its
 * entry would lay the old page over the new one, which that step takes for made. The command
 * runs on the new pages instead, and saves nothing (`upstreamInputsHeld`).
 */
async function keeperMoved(args: ExecuteArgs): Promise<boolean> {
  const { node, run } = args
  if (run.keyedTasks === undefined || !isLocalExecutor(args.executor)) return false
  const keeps = (node.addsToOutputsOf ?? []).some((id) => {
    const up = run.laterWriters?.node(id)
    return up !== undefined && up.config.cache !== true && keepsOutputs(up, run.cleanOutputs)
  })
  return keeps && (await run.keyedTasks.moved(args)) !== undefined
}

function recordHitInputs(args: ExecuteArgs, hash: string, inputs: TaskInputComponent[]): void {
  try {
    args.run.cache.recordInputs?.(hash, inputs)
  } catch (err) {
    // Proof only: the hit stands, and the next run keys the file by its bytes.
    warnOf(args.log)(
      `[vx] ${args.node.id}: the remote hit's inputs were not recorded (${err instanceof Error ? err.message : String(err)}); its committed outputs key by their bytes`,
    )
  }
}

/**
 * The rows this machine derives a remote hit's key from, taken before the
 * restore rewrites its outputs: an ingest records none, and without them a
 * committed output the hit rewrote is never proved, so the next run keys it
 * by the restored bytes and misses. None when this derivation is not the
 * hit's key (an up-front key taken ahead of its deps), and not asked when
 * the hit restores no file git tracks: only such a file is keyed by git's
 * version, and most hits' outputs are ignored.
 */
async function remoteHitInputs(
  args: ExecuteArgs,
  hash: string,
  hit: CacheEntry,
): Promise<TaskInputComponent[] | undefined> {
  if (args.run.gitFilesCache === undefined || args.run.cache.recordInputs === undefined)
    return undefined
  if (!restoresCommitted(args, hit)) return undefined
  try {
    const captured: TaskInputComponent[] = []
    const hashArgs = { ...hashArgsOf(args), probesAfterWrites: args.run.probesAfterWrites }
    // Described, never the fold memo's answer: a remembered key captures no rows.
    const { hash: derived } = await describeTaskInputs({ ...hashArgs, captureInto: captured })
    return derived === hash ? captured : undefined
  } catch {
    // Proof only: without it the next run keys the file by its bytes.
    return undefined
  }
}

/**
 * Whether the hit restores a file git tracks (or git is unknown): its entry's
 * rows then prove such a file's bytes (`foldedStamps`), so only rows taken
 * before the restore may be kept with it.
 */
function restoresCommitted(args: ExecuteArgs, hit: CacheEntry): boolean {
  const git = args.run.gitFilesCache
  if (git === undefined) return true
  const { projectDir } = args.node
  const tracked = committedFiles(git, projectDir)
  return hit.outputFiles.some(
    (rel) => !rel.startsWith(WORKSPACE_OUTPUT_PREFIX) && tracked(path.join(projectDir, rel)),
  )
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
  const restored = await restoreOrMiss(args, hash, entry, opStart, taskStartNs, true)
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
    guard:
      (back?.soFar?.attempt ?? 0) > 0
        ? back!.from.guard
        : new OutputGuard(args, policy, secrets.text(policy.exec.command)),
    sandbox: {
      violations: [],
      made: [],
      withheld: [],
      upstreamOutputs: [],
      writes: undefined,
    },
    load: {},
    attempt: 0,
  }
  // A stop that landed during the awaits above (the key, the probe, the
  // input description): the first attempt would wipe the last build and
  // hand the executor a request after the run had stopped.
  if (isAborted(args.run.stopSignal)) {
    return {
      node,
      status: 'aborted',
      exitCode: signalExitCode(forwardedSignal(args.run.stopSignal?.reason)),
      durationMs: 0,
      hash,
      timing: {
        startNs: wallclockStartNs,
        endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs,
      },
    }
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
  forgetLaid(args.run.cache, args.node.id)
  // An uncached task's dependants judge the hits it folds by what it finds:
  // only for one that may save. Each start looks at every task under it that
  // no save found unmoved, so a run that saves nothing was tasks².
  const writes = args.run.cachePolicy ?? FULL_CACHE_POLICY
  // One over a task whose key names other bytes saves nothing, nor does any
  // task above it: after an edit of a shared file every start looked.
  const seen =
    keyedTasks !== undefined &&
    policy.unkeyedUpstream === undefined &&
    (policy.save ||
      (wantsFacts && (writes.localWrite || writes.remoteWrite) && keyedTasks.isUnderSave(node.id)))
      ? await keyedTasks.starting(args)
      : undefined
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
  if (isLocalExecutor(args.executor)) await noteKept(args, hash, false, laidByCleanAbove)
  // Its files land after its command is over.
  const farAway = !isLocalExecutor(args.executor)
  let ran: Awaited<ReturnType<typeof runAttempts>>
  try {
    ran = await runAttempts(m, wallclockStartNs, back?.soFar)
  } catch (err) {
    if (farAway) m.guard.writing(false)
    // The try here after a failed one far away starts from the same copies.
    if (!(err instanceof GivenBack)) {
      m.guard.dropFound()
      noteLater(args, false)
      // A command that never began (no sandbox here) was not killed: with its
      // note left, the next run took every save since for that command's work.
      // Judged under the watch: what git laid meanwhile is no work of it either.
      await m.guard.noteLeft(false).catch(() => {})
      m.guard.unwatch()
    } else if ((err.soFar?.attempt ?? 0) === 0) {
      m.guard.unwatch()
      m.guard.dropFound()
    }
    throw err
  }
  m.guard.dropFound(farAway)
  const passed = 'exitCode' in ran && ran.exitCode === 0
  const outs = 'outcome' in ran ? undefined : ran.result.outputs
  // Files still on their way are judged once here: before, the last build's
  // were taken for this one's, and its own then for an edit.
  const landed =
    outs?.kind === 'trailing'
      ? outs.landed
          .finally(() => {
            if (farAway) m.guard.writing(false)
            return m.guard.noteLeft(passed)
          })
          .then(() => m.guard.noteLanded(passed))
          .then(() => (policy.save ? undefined : backdateUnsaved(m)))
      : undefined
  if (landed === undefined && farAway) m.guard.writing(false)
  // In doubt it stays new here: the task before it is told apart from it no sooner.
  if (!policy.additive || !(await m.guard.doubtFirst(passed))) noteAsAdder(args)
  if (node.config.cache === true) noteLaidBeside(args, hash)
  else if (farAway && node.addsToOutputsOf !== undefined)
    noteElsewhere(args.run.workspaceRoot, node.id)
  if (landed === undefined) await m.guard.noteLeft(passed)
  // A throw before anything waits for it is said by its waiter, not by the process.
  landed?.catch(() => {})
  if (landed === undefined) await m.guard.noteOwn(passed)
  // Killed mid-command (`--fail-fast`, Ctrl-C), it kept what it wrote, maybe from bytes an edit
  // has since replaced (task-save.ts). Once noted: `noteOwn` takes a new date for a write.
  if ('outcome' in ran && ran.outcome.status === 'aborted') await backdateUnsaved(m)
  if (policy.additive && node.config.cache === true)
    noteStampedKey(args.run.workspaceRoot, node.id, passed && !farAway ? hash : undefined)
  if (policy.additive && node.config.cache === true && passed && !farAway)
    notePagesThere(args, hash)
  const facts = inputs.described ?? unsavedFacts?.described
  if (!farAway && (facts !== undefined || !passed))
    await noteSourcesOf(
      args,
      facts?.inputs.files.map((f) => f.path),
      passed,
    )
  noteEnded(args)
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
      // Read through a task its key folds, too: nothing it saves withholds.
      m.addedBefore ?? seen,
    )
  }
  if (ran.exitCode === 0 && (ran.result.changed?.length ?? 0) > 0)
    keyedTasks?.changedElsewhere(node, ran.result.changed!, args.run.gitFilesCache?.readerLinks)
  // Run on another machine, its entry laid here (now, or `landed`): what
  // that machine's tree never held goes before the save reads this disk.
  const sweeps =
    (node.addsToOutputsOf?.length ?? 0) > 0 &&
    args.executor.capabilities?.remote === true &&
    ran.exitCode === 0 &&
    ran.result.outputs?.kind !== 'deferred'
  // Unsaved, it sweeps as its files come, its dependants not held for them.
  const sweepsTrailing = sweeps && landed !== undefined && !policy.save
  if (landed !== undefined)
    args.run.trailing?.add(node.id, sweepsTrailing ? landed.then(() => sweepLanded(args)) : landed)
  const wallclockEndNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
  const check: KeyCheck = {
    unkeyed: back !== undefined && args.belowRemoteOnly === true,
  }
  if (unsavedFrom !== undefined && ran.exitCode === 0)
    await uncachedInputHeld(m, ran.result, unsavedFacts?.described, unsavedFrom, check)
  // Swept once its files are here; a landing that never came lays nothing.
  const sweep = async (): Promise<void> => {
    if (!sweeps || sweepsTrailing) return
    if (
      landed === undefined ||
      (await landed.then(
        () => true,
        () => false,
      ))
    )
      await sweepLanded(args)
  }
  const saveBy = async (c: KeyCheck): Promise<{ saved: boolean; unsavedBytes?: number }> => {
    await sweep()
    return applySave(m, ran, await saveVerdict(m, ran, c), c)
  }
  let save: { saved: boolean; unsavedBytes?: number }
  const saves = args.run.deferredSaves
  if (
    landed === undefined &&
    saves !== undefined &&
    policy.save &&
    ran.exitCode === 0 &&
    // A moved input fails the task: decided before it is done.
    policy.stability.severity !== 'error' &&
    // The sandbox's fix reads what the save leaves: built with the outcome.
    !(m.sandbox.listedThere === true && m.sandbox.violations.length > 0)
  ) {
    // The command is done: its slot goes to the next task, and the re-checks
    // and the save run after it. Its dependants still wait for them
    // (`settledOf`); what they find rides the outcome when it settles.
    const settled: Promise<SaveFacts> = new Promise<void>((r) => setImmediate(r)).then(async () => {
      const now = await saveBy(check)
      // A save withheld dates the outputs back.
      if (!now.saved) noteDatedBack(args, hash)
      // A save on the run's lane parked its own settling here.
      const lane = saves.get(node.id)
      const facts: SaveFacts =
        lane !== undefined && lane !== settled ? await lane : now.saved ? { saved: true } : {}
      return withCheckFacts(facts, check, now.unsavedBytes)
    })
    saves.set(node.id, settled)
    save = { saved: false }
  } else if (landed === undefined || !policy.save || ran.exitCode !== 0) save = await saveBy(check)
  else if (
    saves === undefined ||
    // A moved input fails the task: decided before it is done.
    policy.stability.severity === 'error' ||
    (await saveVerdict(sayOnce(m), ran, check)).kind !== 'save'
  ) {
    // Nothing to save, or no one to settle it later: once its files are here,
    // every check made again on them.
    await landed.catch(() => {})
    keyedTasks?.landed(node.id)
    await sweep()
    save = await applySave(m, ran, await saveVerdict(sayOnce(m), ran, check), check)
  } else {
    // Its files are still on their way: it is done, its dependants on other
    // machines start (`trailingSaves`), and it is saved from this disk once
    // the files are here, every check a save makes made again then. Files
    // that never come fail the run (`TrailingOutputs.lost`); nothing is saved.
    const settled: Promise<SaveFacts> = landed.then(
      async () => {
        keyedTasks?.landed(node.id)
        const now = await saveBy({ unkeyed: false })
        // A save on the run's lane parked its own settling here.
        const lane = saves.get(node.id)
        if (lane !== undefined && lane !== settled) return lane
        return now.saved ? { saved: true as const } : {}
      },
      () => ({}),
    )
    saves.set(node.id, settled)
    args.run.trailingSaves?.add(node.id)
    save = { saved: false }
  }
  if (m.sandbox.listedThere === true && m.sandbox.violations.length > 0)
    m.sandbox.upstreamOutputs = await upstreamOutputsHere(m)
  if (m.sandbox.violations.length > 0)
    m.sandbox.owners = (await args.run.outputOwners?.(node)) ?? []
  return missOutcome(m, ran, check, save, { startNs: wallclockStartNs, endNs: wallclockEndNs })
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
function addedOf(described: {
  added: (quick?: boolean) => string | undefined
}): (quick?: boolean) => string | undefined {
  return (quick) => described.added(quick)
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

/**
 * `m` whose warnings say each line once for the task: a trailing task's save
 * verdict is taken before its files land and again after, and each check
 * that failed said why twice ("changed after its key was taken").
 */
function sayOnce(m: MissRun): MissRun {
  const said = (saidOnce.get(m) ?? saidOnce.set(m, new Set()).get(m))!
  const log = m.args.log
  const warn = (line: string): void => {
    if (said.has(line)) return
    said.add(line)
    warnOf(log)(line)
  }
  const once = new Proxy(log, {
    get: (t, k) => {
      if (k === 'warn') return warn
      const v: unknown = Reflect.get(t, k)
      return typeof v === 'function' ? v.bind(t) : v
    },
  }) as Logger
  return { ...m, args: { ...m.args, log: once } }
}
const saidOnce = new WeakMap<MissRun, Set<string>>()
