// A miss's attempts: up to `1 + retries`, one more for a known flake, none
// after the run stopped or fail-fast tripped. Each attempt cleans, builds the
// request, executes, and classifies the exit (a sandbox violation on a 0 exit
// fails it; a timeout is said and fails it; the shell's 126/127/128+n get
// their verdict line), so every attempt of the retry loop takes one path.

import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  assertExecuteResult,
  type ExecuteRequest,
  type ExecuteResult,
  isExecutorFallback,
  maskCaptured,
  type SandboxViolation,
  signalExitCode,
} from '../exec/index.js'
import {
  atOrUnder,
  inputFolders,
  keyedOutsideGrants,
  outputsOutsideWrites,
  sandboxReads,
} from '../sandbox/index.js'
import { isLocalExecutor } from './local-executor.js'
import { inputFilesOf } from './task-hash.js'
import { hashArgsOf } from './execute-args.js'
import { stopOf } from './task-process.js'
import {
  asTrees,
  outputMatcher,
  braceAlternatives,
  normalizeGlob,
  printable,
  relPosix,
  span,
  splitNegations,
  staticPrefix,
  envExclusions,
  taskEnvSource,
  UserError,
  runTime,
} from '../util/index.js'
import { warnOf } from '../report/index.js'
import { tagged } from '../ui/index.js'
import {
  folderWrittenAsFile,
  missingOutputs,
  nestedOutputMatches,
  outputsStep,
  specialOutputs,
  unsavedOutputMatches,
  writtenUnderGrants,
} from './attempt-outputs.js'
import { buildRequest } from './attempt-request.js'
import { dropCut, lacksCut, putCutBack, startsCleanNow } from './kept-notes.js'
import { bracketLiteralHint, reachedFolders, unicodeFormHint, wholeTreeOf } from './miss-save.js'
import { type MissRun, type PriorAttempt, TaskSecrets } from './miss-run.js'
import {
  executorFailedOn,
  executorLabel,
  nameExecutorFailure,
  watchedExecute,
} from './plugin-host.js'
import { lockedDirGone } from './projects.js'
import {
  commandWriteReach,
  reachedWithheld,
  namedTaskOutputs,
  sweepMadeFolders,
  withheldLinkLine,
} from '../sandbox/index.js'
import { sandboxFix } from '../sandbox/index.js'
import { programMissing, shellVerdict, unpassedEnv } from './shell-verdict.js'
import { forgetReach, forgetUndeclaredWrites, taskBinDirs, timeoutOwner } from './task-process.js'
import { failServer } from './persistent.js'
import type { OutcomeSandbox, OutcomeTiming, TaskOutcome } from '../graph/index.js'
import { encodeOutputLog, failedOutputLog } from './output-log.js'
import { expandGroupUpstream } from './upstream.js'
import { mayWriteFingerprint } from '../sandbox/index.js'

export interface FailedAttempt {
  endedAt: number
  exitCode: number
  timedOut?: true
}

export interface Attempts {
  /** The attempt that stands: the last, or the one before a withdrawn retry. */
  readonly result: ExecuteResult
  readonly exitCode: number
  readonly attempts: number
  /** What THIS run spent on the task, every attempt. */
  readonly spentMs: number
  /** What the executor held it before a machine took it, every attempt (`ExecuteResult.queuedMs`). */
  readonly queuedMs: number
  /** Of `queuedMs`, the first attempt's: the span starts after it. */
  readonly firstQueuedMs: number
  readonly failedAttempts: FailedAttempt[]
  /** Each failed attempt's output, beside `failedAttempts`: kept for `vx last --log`. */
  readonly attemptOutputs: string[]
  /** Any attempt's shell left a process running, not only the last one's. */
  readonly leftRunning: boolean
}

/**
 * A task's span and queue time once an executor said how long it held the
 * task before a machine took it: the span starts after its first wait, and
 * every wait is queue time, not run time.
 */
export function queuedTiming(
  wallclock: { startNs: bigint; endNs: bigint },
  firstMs: number,
  totalMs: number,
): OutcomeTiming {
  if (totalMs <= 0) return { startNs: wallclock.startNs, endNs: wallclock.endNs }
  const shifted = wallclock.startNs + BigInt(Math.round(firstMs * 1e6))
  return {
    startNs: shifted < wallclock.endNs ? shifted : wallclock.endNs,
    endNs: wallclock.endNs,
    queuedMs: Math.round(totalMs),
  }
}

/** What a task's attempts came to before the one a remote gave back. */
export interface AttemptsSoFar {
  readonly attempt: number
  readonly prior: { result: ExecuteResult; exitCode: number } | undefined
  readonly spentMs: number
  readonly queuedMs: number
  readonly firstQueuedMs: number | undefined
  readonly failedAttempts: FailedAttempt[]
  readonly attemptOutputs: string[]
  readonly leftRunning: boolean
}

/**
 * A remote gave the task back unrun. Thrown out of the miss, which begins
 * again as this machine's own: what it cleans, fetches, checks and saves was
 * decided for a task that runs elsewhere.
 */
export class GivenBack extends Error {
  soFar: AttemptsSoFar | undefined
  constructor(readonly from: MissRun) {
    super(`${from.args.node.id} was given back`)
  }
}

/** The attempts that ran, or the outcome when the task ends without one standing. */
export async function runAttempts(
  m: MissRun,
  wallclockStartNs: bigint,
  soFar?: AttemptsSoFar,
): Promise<Attempts | { outcome: TaskOutcome }> {
  const { args, policy, hash, stream, secrets } = m
  const { node, log } = args
  // Pass or fail, the command may have written where its project's run-start
  // facts describe; a remote executor wrote on its own disk.
  const settles = args.executor.capabilities?.settles === true
  const writeReach =
    args.executor.capabilities?.remote === true
      ? 'none'
      : forgetReach(node, args.run.workspaceRoot, args.nestedProjectDirs)
  const writesFingerprint =
    args.executor.capabilities?.remote !== true &&
    mayWriteFingerprint(node, args.run.workspaceRoot, args.run.fingerprintWatch?.names ?? [])
  let maxAttempts = policy.maxAttempts
  let prior = soFar?.prior
  let spentMs = soFar?.spentMs ?? 0
  let queuedMs = soFar?.queuedMs ?? 0
  let firstQueuedMs = soFar?.firstQueuedMs
  let leftRunning = soFar?.leftRunning ?? false
  const failedAttempts: FailedAttempt[] = soFar?.failedAttempts ?? []
  const attemptOutputs: string[] = soFar?.attemptOutputs ?? []
  m.attempt = soFar?.attempt ?? 0
  const timing = (): OutcomeTiming =>
    queuedTiming(
      { startNs: wallclockStartNs, endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs },
      firstQueuedMs ?? 0,
      queuedMs,
    )
  /** Whether it began anew after a passing attempt (`lacksCut`): no retry, and none counted. */
  let restarted = false
  for (;;) {
    m.attempt++
    const begun = runTime()
    const a = await runAttempt(m, prior, spentMs).catch((err: unknown) => {
      if (err instanceof GivenBack)
        err.soFar = {
          attempt: m.attempt - 1,
          prior,
          spentMs,
          queuedMs,
          firstQueuedMs,
          failedAttempts,
          attemptOutputs,
          leftRunning,
        }
      const failure = executorFailedOn(err)
      if (failure !== undefined) {
        failure.hash = hash
        failure.durationMs = spentMs + Math.round(runTime() - begun)
        failure.timing = timing()
      }
      throw err
    })
    // Never started: skipped, as fail-fast skips a task not yet dispatched;
    // on the run's stop, not run, as the scheduler ends one it never dispatched.
    if (a.unbegun)
      return {
        outcome:
          a.unbegun === 'stop'
            ? { node, status: 'aborted', exitCode: 1, durationMs: 0, hash }
            : { node, status: 'skipped', durationMs: 0, hash, timing: timing() },
      }
    const result = a.result
    if (args.led !== undefined) args.led.result = a.unserved ?? result
    // A server carried to the machine that ran it died there: its row fails,
    // a dependant it left unbegun is skipped behind it, and one that ran
    // against it is not saved, nor what builds on it, as here.
    const served = a.unserved ?? result
    // A standing attempt's own servers were said when it ended.
    if (args.executor.capabilities?.servers === true && (args.servers?.length ?? 0) > 0)
      args.run.carriedRan?.(args.servers!.map((s) => s.id))
    if (served.deadServers !== undefined && (a.withdrawn !== true || a.unserved !== undefined)) {
      for (const d of served.deadServers) {
        const output = failCarried(args.upstream, d)
        args.run.carriedDied?.(d.taskId)
        // A pass shows no frame: said as a server here says it, once.
        if (d.began && !settles)
          warnOf(log)(
            `[vx] ${d.taskId}, which ${node.id} depends on, exited with code ${d.exitCode} while it ran${output === '' ? '' : `; its output:\n${output}`}`,
          )
      }
      const first = served.deadServers.find((d) => !d.began)
      // A skip shows no output: the why, which a server here says in its own frame, is said here.
      if (first !== undefined) {
        if (served.stderr.trim() !== '') warnOf(log)(`[vx] ${served.stderr.trimEnd()}`)
        if (a.unserved === undefined)
          return {
            outcome: {
              node,
              status: 'skipped',
              durationMs: 0,
              hash,
              blockedBy: first.taskId,
              timing: timing(),
            },
          }
      }
    }
    prior = { result, exitCode: a.exitCode }
    // The outputs the attempt before it passed with are gone, or lack a file.
    const notBegun = (): { outcome: TaskOutcome } => ({
      outcome: { node, status: 'skipped', durationMs: spentMs, hash, timing: timing() },
    })
    if (a.withdrawn && restarted) return notBegun()
    if (a.withdrawn) {
      m.attempt--
      failedAttempts.pop()
      attemptOutputs.pop()
      break
    }
    // A failed attempt's leftover may write into the retry's outputs too. It
    // is not killed, as a passing attempt's is not: only the save is
    // withheld (`nothingLeftRunning`), and its dependents' (`args.leftRunning`).
    if (result.leftRunning === true && !leftRunning) {
      leftRunning = true
      args.run.leftRunning?.(node)
    }
    forgetUndeclaredWrites(args.node, args.run.gitFilesCache, writeReach)
    if (writesFingerprint) args.run.fingerprintWatch?.wrote()
    spentMs += result.durationMs
    queuedMs += result.queuedMs ?? 0
    firstQueuedMs ??= result.queuedMs ?? 0

    // An attempt that ended in a shutdown never finished on its own terms:
    // it is aborted, so it is neither cached, counted, shown, nor RETRIED.
    // The RUN stopping is what says so: a child that traps the forwarded
    // SIGINT and exits 0 was cached as a success with its partial outputs.
    // A child that died of SIGINT / SIGTERM while the run was NOT stopping
    // (a supervisor, a `kill` from another shell) is a failure. A terminal's
    // Ctrl-C reaches the child and vx together, and the child's exit can be
    // seen before vx's own handler has run, so a signal death waits one
    // event-loop turn for a pending handler before it is judged; a
    // timeout's SIGTERM is our own deadline and judged now.
    // A command that exited before `--fail-fast`'s stop landed ended on its
    // own: its exit is judged as any other, never the stop's abort.
    const stopped = (): boolean =>
      stopOf(args)?.aborted === true &&
      !(args.run.failFast?.aborted === true && result.exitedBeforeStop === true)
    let shutdown = stopped()
    if (
      !shutdown &&
      (result.signal === 'SIGINT' || result.signal === 'SIGTERM') &&
      !result.timedOut
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      shutdown = stopped()
    }
    if (shutdown) {
      args.run.keyedTasks?.killed(args)
      const outcome: TaskOutcome = {
        node,
        status: 'aborted',
        exitCode: a.exitCode,
        durationMs: spentMs,
        hash,
        timing: timing(),
      }
      if (result.where !== undefined) outcome.placement = { where: result.where }
      return { outcome }
    }

    // Files another machine made may be on their way.
    const cut = policy.keepOutputs && isLocalExecutor(args.executor)
    const lacks = a.exitCode === 0 && !restarted && cut ? lacksCut(args) : undefined
    if (lacks !== undefined) {
      if (args.run.failFast?.aborted === true) return notBegun()
      restarted = true
      maxAttempts++
      startsCleanNow(args)
      log.taskStderr(
        node,
        `${stream.nl()}vx: ${node.id} runs again from clean outputs: a stopped run had cut ${relPosix(args.run.workspaceRoot, lacks)} short, and it was not written again\n`,
      )
      continue
    }
    if (a.exitCode === 0 && cut) dropCut(args)
    // A known flake gets the one retry its config did not ask for; a
    // timeout always fails, a program that is not there still is not, and a task whose key names nothing (no cache
    // block, or keyed on a keyless upstream) has no record to know it by.
    // None over a committed file it changed: that would save nothing.
    if (
      a.exitCode !== 0 &&
      m.attempt === (restarted ? 2 : 1) &&
      !policy.retriesSet &&
      result.timedOut !== true &&
      policy.cacheable &&
      policy.keylessBy === undefined &&
      m.unstarted !== true &&
      args.run.failFast?.aborted !== true &&
      args.run.knownFlaky?.(node, hash) === true &&
      m.guard.foundIntact()
    )
      maxAttempts = m.attempt + 1
    if (
      a.exitCode === 0 ||
      m.refusedUnrun === true ||
      deniedThere(result) ||
      // A violation is a missing grant, not a flake: a tool that reads
      // differently each time (Next's own `src/package.json`) passed its
      // retry and was cached green, the grant never named.
      m.sandbox.violations.some((v) => v.hint !== true || v.final === true || v.landed === true) ||
      m.attempt >= maxAttempts ||
      args.run.failFast?.aborted === true
    )
      break
    failedAttempts.push({
      endedAt: Date.now(),
      exitCode: a.exitCode,
      ...(result.timedOut === true ? { timedOut: true as const } : {}),
    })
    // A retried attempt's sandbox notes (a violation is never retried) go
    // into its own output, kept for `vx last --log`.
    const notes = [...new Set(m.sandbox.violations.map((v) => printable(secrets.text(v.line))))]
    if (notes.length > 0 && stream.output !== undefined) {
      const section = `${stream.nl()}SANDBOX\n${notes.join('\n')}\n`
      stream.output.push(section, true)
      log.taskStderr(node, section)
      stream.midLine = false
    }
    attemptOutputs.push(
      stream.output === undefined
        ? ''
        : failedOutputLog(stream.output, true, secrets.mask ?? undefined),
    )
    // The shell's own exit 0 failed only on the refusal or on outputs it
    // never wrote: `exit 1` named nothing that happened.
    const why =
      result.timedOut === true
        ? 'a timeout'
        : result.exitCode === 0 && m.outputsMissing !== undefined
          ? 'exit 0 with outputs it never wrote'
          : `exit ${a.exitCode}`
    log.taskStderr(
      node,
      `${stream.nl()}vx: retrying ${node.id} (attempt ${m.attempt + 1}/${maxAttempts}) after ${why}\n`,
    )
  }
  return {
    result: prior.result,
    exitCode: prior.exitCode,
    attempts: m.attempt - (restarted ? 1 : 0),
    spentMs,
    queuedMs,
    firstQueuedMs: firstQueuedMs ?? 0,
    failedAttempts,
    attemptOutputs,
    leftRunning,
  }
}

/** A denial where it ran is a missing grant, not a flake, as one here. */
function deniedThere(res: ExecuteResult): boolean {
  const sandbox = res.settled?.facts['sandbox'] as OutcomeSandbox | undefined
  return (sandbox?.violations ?? 0) > 0
}

export interface AttemptResult {
  readonly result: ExecuteResult
  readonly exitCode: number
  /** A retry fail-fast withdrew: `result` is the attempt before it, which stands. */
  readonly withdrawn?: true
  /** A withdrawn retry's own result, whose server had died before it began. */
  readonly unserved?: ExecuteResult
  /** Fail-fast or the run's stop withdrew the first attempt before its executor began it. */
  readonly unbegun?: 'stop' | 'failFast'
}

async function runAttempt(
  m: MissRun,
  prior: PriorAttempt | undefined,
  spentMs: number,
): Promise<AttemptResult> {
  const { args, policy, stream, secrets, signal, sandbox } = m
  const { node, log } = args
  const cfg = node.config
  const described = m.inputs.described
  // Its throw (a name vx cannot clear) fails the task before this attempt's
  // command: no exit of its own to name.
  const settles = args.executor.capabilities?.settles === true
  if (!settles)
    await outputsStep('clean', m.attempt > 1 ? prior!.exitCode : 1, spentMs, async () => {
      // It clears the outputs, as a command would: with no window of its own, `vx watch` took a committed output gone
      // while the sandbox started for the user's deletion, and ran for ever.
      const writes = policy.outputs.length > 0 || policy.wsOutputs.length > 0
      const closeWindow = writes
        ? args.run.commandWindows?.open(
            node.id,
            node.projectDir,
            policy.outputs.length > 0 ? 'project' : 'none',
            rootOutputDirs(args.run.workspaceRoot, cfg.outputs?.workspaceFiles),
          )
        : undefined
      try {
        await m.guard.prepare(m.attempt)
      } finally {
        closeWindow?.()
      }
    })
  // What the attempt before this one left, put back if this one is
  // withdrawn: it stands, with its output and its refusals.
  const standing = { stream: stream.snapshot(), violations: sandbox.violations }
  const withdrawn = (): AttemptResult => {
    stream.restore(standing.stream)
    sandbox.violations = standing.violations
    return { result: prior!.result, exitCode: prior!.exitCode, withdrawn: true }
  }
  sandbox.violations = []
  const endReq = span('miss: build request')
  const req = await buildRequest(m, isLocalExecutor(args.executor))
  endReq()
  // A sibling's failure under --fail-fast can land while a retry
  // cleans or builds its request, after the loop's own check: the retry is
  // withdrawn and the attempt before it stands.
  if (m.attempt > 1 && args.run.failFast?.aborted === true) {
    const back = withdrawn()
    signal.settle()
    sweepMade(m)
    return back
  }
  // An executor that THROWS produces no captured output. Rethrown: the
  // scheduler classifies it and prints its one line into the task's own
  // stream (run()'s onError), where the frame reads it.
  const endExec = span('miss: execute')
  // A plugin's execute may throw before returning or return a bare result:
  // the throw is its rejection, the value its resolution, so both reach the
  // naming catch and the cleanup in finally below.
  let running: Promise<unknown>
  // A task's inputs must lie in its read grants and its outputs in its
  // write grants (M 2026-12-13): one that cannot hold is refused, its
  // command never spawned, and the line names the grant. Known from the
  // request: a stat-first tool leaves no record, and a build that falls
  // back on a hidden root `tsconfig.base.json` emits other code. An
  // uncached task's inputs are listed here (globs, no hashing), whatever
  // the executor; one that cannot be listed is let through.
  const inputFiles =
    req.sandbox === undefined || cfg.inputs === undefined
      ? []
      : described !== undefined
        ? described.inputs.files.map((f) => f.path)
        : (await inputFilesOf(hashArgsOf(args)).catch((): readonly string[] => [])).map((f) =>
            path.relative(args.run.workspaceRoot, f),
          )
  const unseen =
    req.sandbox === undefined
      ? []
      : keyedOutsideGrants(req.sandbox, args.run.workspaceRoot, inputFiles)
  const allow = cfg.exec?.sandbox?.allow
  const unwritable =
    req.sandbox === undefined
      ? []
      : outputsOutsideWrites(
          // `writeRoot` grants the workspace root (sandbox/request.ts).
          [...(allow?.write ?? []), ...(allow?.writeRoot === true ? [args.run.workspaceRoot] : [])],
          [
            { base: node.projectDir, globs: policy.outputs },
            { base: args.run.workspaceRoot, globs: policy.wsOutputs },
          ],
          node.projectDir,
        )
  // Never a folder holding another project (`packages/`): the next run refuses it.
  const grantable = unwritable.filter(
    ({ grant }) =>
      !braceAlternatives(grant)
        .map((g) => path.resolve(node.projectDir, g))
        .some((g) => args.nestedProjectDirs.some((d) => atOrUnder(d, g))),
  )
  // A write grant shows what it covers: a committed output the key holds
  // (`dist/o`) asks the write grant alone, not a read grant beside it.
  const writeHeads = grantable.map((u) => path.resolve(node.projectDir, u.grant))
  const unread = unseen.filter((p) => !writeHeads.some((h) => atOrUnder(p, h)))
  const refused = unseen.length > 0 || unwritable.length > 0
  if (refused) m.refusedUnrun = true
  const suggested = [...new Set(grantable.map((u) => u.grant))]
  m.refusedWrites = suggested.length > 0 ? suggested : undefined
  // Its declared workspace outputs land outside its project: without the
  // wide reach, `vx watch` took each run's own write there for the user's
  // and ran one more cycle after every edit.
  const closeWindow = refused
    ? () => {}
    : (args.run.commandWindows?.open(
        node.id,
        node.projectDir,
        commandWriteReach(node, args.run.workspaceRoot, args.nestedProjectDirs),
        rootOutputDirs(args.run.workspaceRoot, cfg.outputs?.workspaceFiles),
        cfg.cache === true,
      ) ?? (() => {}))
  if (!refused) {
    args.run.executing?.(node.id)
    m.guard.writing(true)
  }
  try {
    running = Promise.resolve(
      refused
        ? refusedResult(
            unread,
            unwritable,
            grantable,
            node.projectDir,
            args.run.workspaceRoot,
            [
              { base: node.projectDir, globs: cfg.inputs?.files ?? [] },
              { base: args.run.workspaceRoot, globs: cfg.inputs?.workspaceFiles ?? [] },
            ],
            args.nestedProjectDirs,
          )
        : watchedExecute(args.executor, args.executor.execute(req)),
    )
  } catch (thrown) {
    running = Promise.reject(thrown)
  }
  if (args.run.failFast?.aborted === true) signal.withdraw()
  let res = await signal
    .bound(running, req.signal, (line) => log.taskStderr(node, `${stream.nl()}${line}`))
    .then((r: unknown) => {
      assertExecuteResult(args.executor.name, node.id, r)
      return r
    })
    .catch(async (thrown: unknown) => {
      let raw = thrown
      // A remote that gives the task back (it never started it): run it on
      // the local floor with a request of its own, so its timeout counts
      // from now. `remote: 'only'` keeps it off this machine: refused.
      if (isExecutorFallback(raw) && args.executor.capabilities?.remote === true) {
        const why = secrets.text(raw.message)
        if (policy.remoteOnly) {
          raw = new UserError(`${why}, and remote: 'only' keeps it off this machine`)
        } else if (args.executor.capabilities?.exclusive === true) {
          raw = new UserError(`${why}, and ${args.executor.name} runs no task on this machine`)
        } else {
          warnOf(log)(
            `[vx] ${node.id}: ${executorLabel(args.executor)} gave it back: ${why} — running it here`,
          )
          sweepMade(m)
          throw new GivenBack(m)
        }
      } else if (isExecutorFallback(raw)) {
        // The bare reason failed the task, and its author read no word of
        // why it did not run here.
        raw = new UserError(
          `${secrets.text(raw.message)}, but only an executor with capabilities.remote can give a task back`,
        )
      }
      const err = nameExecutorFailure(args.executor, raw)
      // A remote executor's message carries the server's own text, which may
      // echo the env it was sent: masked on the error the scheduler prints
      // with its cause.
      if (secrets.mask !== null) {
        for (const e of [err, err instanceof Error ? err.cause : undefined])
          if (e instanceof Error) e.message = secrets.mask.mask(e.message)
      }
      sweepMade(m)
      throw err
    })
    .finally(() => {
      closeWindow()
      // From elsewhere, files land after the command is over (`runMiss`).
      if (!refused && isLocalExecutor(args.executor)) m.guard.writing(false)
      signal.settle()
      stream.flushMasked()
      m.load.seen = m.load.untrack?.() ?? m.load.seen
      m.load.untrack = undefined
    })
    .catch((thrown: unknown) => {
      // The scheduler prints the throw's line into the task's stream, after
      // the masked tail the finally above flushed.
      if (stream.midLine) log.taskStderr(node, '\n')
      throw thrown
    })
  endExec()
  // A locked directory moved away after `vx lock`: the spawn's "working
  // directory does not exist" named no way out. Asked only here.
  if (res.spawnFailed === true && !existsSync(node.projectDir)) {
    sweepMade(m)
    throw new UserError(
      lockedDirGone(args.run.workspaceRoot, node.projectName, node.projectDir),
      'VX_E_LOCK',
    )
  }
  // A retry the run's stop withdrew is a stopped task, as any attempt the
  // stop ends: aborted, not the failure before it.
  if (signal.unbegun && (m.attempt === 1 || signal.unbegunBy === 'failFast')) {
    sweepMade(m)
    if (m.attempt === 1)
      return { result: res, exitCode: res.exitCode, unbegun: signal.unbegunBy ?? 'failFast' }
    // A retry withdrawn: the attempt before it stands, as above.
    return withdrawn()
  }
  // So does a retry whose server was dead before it began: read as skipped,
  // a failed test lost its output and its exit, and the run said it never ran.
  if (m.attempt > 1 && res.deadServers?.some((d) => !d.began) === true) {
    sweepMade(m)
    return { ...withdrawn(), unserved: res }
  }
  if (res.settled !== undefined) {
    for (const line of res.settled.said ?? []) warnOf(log)(line)
    return { result: res, exitCode: res.exitCode }
  }
  if (secrets.mask !== null)
    res = {
      ...res,
      stdout: maskCaptured(res.stdout, secrets.mask),
      stderr: maskCaptured(res.stderr, secrets.mask),
    }
  // An executor that stopped on the timeout's abort timed out, whatever its
  // exit: a child that traps the TERM and exits 0 left partial outputs a
  // pass would save, as the local runner's own `timedOut` says. A local
  // request carries no timer, so the runner alone decides there.
  if (signal.timeoutFired && res.timedOut !== true) res = { ...res, timedOut: true }
  return { result: res, exitCode: await classifyExit(m, res, req.sandbox) }
}

/** Takes back the folders made for the attempt's grants that its named outputs left untouched. */
function sweepMade(m: MissRun): void {
  if (m.sandbox.made.length === 0) return
  const { node } = m.args
  sweepMadeFolders(
    m.sandbox.made,
    namedTaskOutputs(node.projectDir, m.args.run.workspaceRoot, node.config.outputs),
  )
}

/**
 * The attempt's exit as vx counts it, with its refusals and vx's own lines
 * said: a sandboxed task that tripped fails, so does one that timed out
 * (even a child that trapped the SIGTERM and exited 0), and the shell's
 * own codes get their verdict.
 */
async function classifyExit(
  m: MissRun,
  res: ExecuteResult,
  sandbox: ExecuteRequest['sandbox'],
): Promise<number> {
  const { args, policy, stream, secrets } = m
  const { node, log } = args
  const violations = (m.sandbox.violations = [...res.violations])
  // A denial under a dependency the key does not answer for says only
  // ENOENT; the line beside it names the package and how to key it. Only
  // with a denial there, so it never reddens a pass.
  const reached = reachedWithheld(m.sandbox.withheld, violations)
  // A task of that project behind a dependency its own `inputs.tasks`
  // leaves out (`outputOwners`' `here`): that dependency is the one to count.
  const owners = reached.length === 0 ? [] : ((await args.run.outputOwners?.(node)) ?? [])
  for (const w of reached) {
    const at = await args.run.projectAt?.(w.target)
    const project = at?.name
    const here = owners.find((o) => o.unkeyed === 'here' && o.id.startsWith(`${project}#`))
    const cut = project === undefined ? undefined : (here?.via ?? here?.id)
    violations.push({
      timestamp: new Date(),
      hint: true,
      line: withheldLinkLine(node.id, w, project, at?.keying, cut, node.config.dependsOn),
    })
  }
  // A folder vx made and the task never touched is not its output.
  // An executor elsewhere put its outputs here itself, an empty folder too.
  if (isLocalExecutor(args.executor) || res.exitCode !== 0) sweepMade(m)
  let code = res.exitCode
  // ANY violation fails a sandboxed task, on both platforms. A sandboxed
  // task declares what it touches; a denial means it touched something
  // else, and an artifact built while reading (or failing to read)
  // something the key never folded is not a safe thing to replay. A task
  // that survives the denial is the dangerous case: the run that succeeds
  // and caches a wrong result.
  m.sandboxFailed = undefined
  if (policy.sandboxed && violations.some((v) => v.hint !== true) && code === 0) {
    code = 1
    m.sandboxFailed = true
  }
  // A child SIGTERMed for exceeding the timeout is a genuine failure: a line
  // says so. One that outlived the grace died of the SIGKILL, and the line
  // names that.
  if (res.timedOut) {
    // A plugin executor's child is its own: core only aborted its request,
    // or, on the executor's own clock, aborted nothing.
    // One that reports the signal it stopped the child with (a DTE worker)
    // is said as a run here is.
    const killed =
      res.signal === 'SIGKILL' || res.killedAfterGrace === true
        ? 'killed (SIGKILL after the SIGTERM grace)'
        : 'killed (SIGTERM)'
    const how =
      isLocalExecutor(args.executor) || res.signal === 'SIGTERM' || res.signal === 'SIGKILL'
        ? killed
        : m.signal.timeoutFired
          ? 'its executor was aborted'
          : 'as its executor reported'
    const after = policy.timeout === undefined ? '' : ` after ${policy.timeout}ms`
    const whose = policy.timeout === undefined ? '' : timeoutOwner(policy.timeoutFromTask)
    log.taskStderr(node, `${stream.nl()}${vxLine(m, `[vx] timed out${after} — ${how}${whose}`)}\n`)
    // Non-zero even if the child TRAPPED SIGTERM and exited 0 (`trap 'exit
    // 0' TERM`): classified a success, its PARTIAL outputs were cached and
    // replayed forever. A genuinely killed child already reports 143.
    if (code === 0) code = signalExitCode('SIGTERM')
  }
  m.outputsMissing = undefined
  if (code === 0 && m.refusedUnrun !== true && stopOf(args)?.aborted !== true) {
    // One still lacking runs again from clean outputs (`runAttempts`): none is missed yet.
    const lacks =
      policy.keepOutputs &&
      isLocalExecutor(args.executor) &&
      lacksCut(args) !== undefined &&
      !putCutBack(args, m.hash, m.inputs.captured)
    if (!lacks) m.outputsMissing = await outputsMissing(m, res)
    if (m.outputsMissing !== undefined) code = 1
  }
  // The shell's 127 and 126 name the word and nothing about why (the PATH
  // vx built, or a `#!` line the file carries), and an exit above 128 is a
  // signal's number and nothing about what sent it. One frame line names
  // the rule. A spawn that threw ran no shell: its 127 is vx's. A run's
  // stop killed it itself. A SIGINT/SIGTERM death waits a turn for a
  // pending handler first, as the shutdown check does: a Ctrl-C reaches the
  // child and vx together.
  if (
    !res.timedOut &&
    (res.signal === 'SIGINT' || res.signal === 'SIGTERM') &&
    stopOf(args)?.aborted !== true
  )
    await new Promise((resolve) => setTimeout(resolve, 0))
  m.unstarted = res.spawnFailed === true ? true : undefined
  if (!res.timedOut && res.spawnFailed !== true && stopOf(args)?.aborted !== true) {
    const shell = {
      code,
      command: policy.exec.command,
      cwd: node.projectDir,
      bins: taskBinDirs(node, args.run.workspaceRoot),
      signal: res.signal,
      hidden: sandbox && ((f: string) => !sandboxReads(sandbox, f)),
      definedPath: policy.exec.env?.define?.['PATH'],
    }
    const verdict = shellVerdict(shell)
    // Elsewhere the program is looked up on that machine, not here.
    if (args.executor.capabilities?.remote !== true && programMissing(shell)) m.unstarted = true
    // The line quotes the command's first word, which a config may have
    // built from a secret: masked as the task's own output is.
    if (verdict !== undefined)
      log.taskStderr(node, `${stream.nl()}${vxLine(m, secrets.text(verdict))}\n`)
    // A pipeline's `env` is vx's alone: no passThrough gives it to a task.
    const unpassed =
      code === 0
        ? undefined
        : unpassedEnv(
            stream.tail,
            m.env,
            taskEnvSource(),
            policy.exec.command,
            sandbox !== undefined,
            envExclusions([
              ...(policy.exec.env?.passThrough ?? []),
              ...(node.config.inputs?.env ?? []),
            ]),
          )
    if (unpassed !== undefined)
      log.taskStderr(node, `${stream.nl()}${vxLine(m, secrets.text(unpassed))}\n`)
  }
  return code
}

/**
 * One of vx's own lines in the task's stream, tagged and coloured as a
 * `[vx]` warning is: written plain, it read as the task's own white text.
 */
function vxLine(m: MissRun, line: string): string {
  return tagged('warn', line, m.args.run.colors ?? { enabled: false })
}

/**
 * The result of a task not run because its declarations cannot hold in its
 * sandbox: input files no grant reaches (`keyedOutsideGrants`), outputs no
 * write grant covers (`outputsOutsideWrites`). One violation per path,
 * which `sandboxFix` turns into its grant, and a line for each kind.
 */
function refusedResult(
  unseen: readonly string[],
  unwritable: readonly { readonly shown: string; readonly grant: string }[],
  /** Those whose grant would hold no other project. */
  grantable: readonly { readonly shown: string; readonly grant: string }[],
  projectDir: string,
  workspaceRoot: string,
  inputs: readonly { readonly base: string; readonly globs: readonly string[] }[] = [],
  nested: readonly string[] = [],
): ExecuteResult {
  const timestamp = new Date()
  const listed = (paths: readonly string[]): string =>
    paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` and ${paths.length - 5} more` : '')
  const quoted = (grants: readonly string[]): string =>
    grants
      .map((g) => (g.includes("'") ? JSON.stringify(g) : `'${g.replaceAll('\\', '\\\\')}'`))
      .join(', ')
  // Said from the project, as the config spells its grants.
  const shown = (abs: string): string => {
    const rel = path.relative(projectDir, abs)
    return rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel || '.'
  }
  // A folder an input glob names whole (`src/**`) is granted as one: a
  // grant per file failed the next run again on the next new file.
  const folders = inputFolders(unseen, inputs, projectDir, nested)
  const inFolder = new Set([...folders.values()].flat())
  const denied: SandboxViolation[] = [
    ...[...folders].map(([dir, files]) => ({
      line: `vx: inputs outside the read grants: ${shown(dir)}/ (${files.length} ${files.length === 1 ? 'file' : 'files'})`,
      timestamp,
      target: dir,
      path: dir,
      ignorable: ['read'] as const,
    })),
    ...unseen
      .filter((p) => !inFolder.has(p))
      .map((p) => ({
        line: `vx: an input outside the read grants: ${shown(p)}`,
        timestamp,
        target: p,
        path: p,
        ignorable: ['read'] as const,
      })),
  ]
  const unwrote: SandboxViolation[] = unwritable.map(({ shown }) => ({
    line: `vx: an output outside the write grants: ${shown}`,
    timestamp,
    target: shown,
    ignorable: ['write'],
  }))
  const lines: SandboxViolation[] = []
  if (unseen.length > 0) {
    // Walls given: a grant above a nested project covers none of it.
    const grants =
      sandboxFix(denied, projectDir, workspaceRoot, undefined, undefined, [], undefined, nested)
        ?.read ?? []
    const said = `vx: this task's inputs hold files its sandbox grants no read of, so it was not run: ${listed(unseen.map(shown))}.`
    // A credential store is walled on purpose and never suggested (sandbox/fix.ts).
    lines.push({
      timestamp,
      hint: true,
      line:
        grants.length === 0
          ? `${said} It is walled on purpose, so vx suggests no grant for it: drop it from the inputs.`
          : `${said} Grant it, e.g. \`allow: { read: [${quoted(grants)}] }\`.`,
    })
  }
  if (unwritable.length > 0) {
    const grants = [...new Set(grantable.map((u) => u.grant))]
    const others = unwritable.filter((u) => !grantable.includes(u)).map((u) => u.shown)
    lines.push({
      timestamp,
      hint: true,
      line:
        `vx: this task's outputs lie outside its sandbox's write grants, so it was not run: ` +
        `${listed(unwritable.map((u) => u.shown))}.` +
        (grants.length > 0 ? ` Grant them, e.g. \`allow: { write: [${quoted(grants)}] }\`.` : '') +
        (others.length > 0
          ? ` No one grant covers ${listed(others)}, as other projects lie there: name each ` +
            `folder, in the outputs and in \`allow: { write }\`.`
          : ''),
    })
  }
  return {
    exitCode: 0,
    durationMs: 0,
    stdout: '',
    stderr: '',
    violations: [...denied, ...unwrote, ...lines],
  }
}

/**
 * A pass whose literal outputs did not all land here fails, said by the
 * paths that matched nothing; so does one that wrote no output at all.
 * Outputs that land elsewhere (a remote executor, a deferred download) are
 * that executor's to check, and it says which matched nothing
 * (`ExecuteResult.outputsMissing`). Said as a
 * warning, as the save's own output warnings are, not into the task's
 * stream: there it printed uncoloured, or red in a frame.
 */
async function outputsMissing(m: MissRun, res: ExecuteResult): Promise<string[] | undefined> {
  const { args, policy, secrets } = m
  const { node, log } = args
  if (policy.outputs.length + policy.wsOutputs.length === 0) return undefined
  const elsewhere =
    policy.deferred ||
    res.outputs?.kind === 'deferred' ||
    args.executor.capabilities?.remote === true
  const nested = args.outputNestedDirs ?? args.nestedProjectDirs
  const cfg = node.config
  // A grant only inside the project (`tsconfig.json`, `src/a.ts`) lists the
  // folder as those alone: `tsc -b` found no source, wrote nothing and
  // exited 0.
  const unlisted =
    cfg.exec?.sandbox !== undefined &&
    !(cfg.exec.sandbox.allow?.read ?? []).some((g) => {
      const abs = path.resolve(node.projectDir, g.replace(/(?:\/?\*\*?)?\/*$/, '') || '.')
      return abs === node.projectDir || node.projectDir.startsWith(`${abs}${path.sep}`)
    })
  // What something else put there is no output of this task.
  const theirs = res.foreignOutputs ?? []
  let missing: string[]
  if (elsewhere) missing = [...(res.outputsMissing ?? [])]
  else {
    missing = missingOutputs([
      { base: node.projectDir, globs: policy.outputs, nestedDirs: [...nested, ...theirs] },
      {
        base: args.run.workspaceRoot,
        globs: policy.wsOutputs,
        nestedDirs: theirs,
        scope: 'workspace',
      },
    ])
  }
  if (missing.length === 0) return undefined
  // Run elsewhere, this disk lacks what the command wrote, and keeps the one
  // hint it can give: a bracketed path is most often a source folder,
  // checked out here too.
  const facts: OutputsMissingFacts = elsewhere
    ? bracketOnly(policy, node.projectDir, args.run.workspaceRoot)
    : outputsMissingFacts(missing, [
        { base: node.projectDir, globs: policy.outputs },
        { base: args.run.workspaceRoot, globs: policy.wsOutputs },
      ])
  const files = facts.folderAsFile ?? []
  const inNested = elsewhere
    ? []
    : nestedOutputMatches(node.projectDir, withTakeBacks(missing, policy.outputs), nested)
  const unsaved = elsewhere
    ? []
    : [
        ...unsavedOutputMatches(node.projectDir, withTakeBacks(missing, policy.outputs), 'project'),
        ...unsavedOutputMatches(
          args.run.workspaceRoot,
          withTakeBacks(missing, policy.wsOutputs),
          'workspace',
        ),
      ]
  const special = elsewhere
    ? []
    : [
        ...specialOutputs(node.projectDir, withTakeBacks(missing, policy.outputs)),
        ...specialOutputs(args.run.workspaceRoot, withTakeBacks(missing, policy.wsOutputs)),
      ]
  // `deep/*` over `deep/a/f` alone: it wrote, and the save takes a
  // folder a wildcard reaches only while empty.
  const reached = elsewhere
    ? []
    : [
        ...reachedFolders(
          {
            base: node.projectDir,
            globs: withTakeBacks(missing, policy.outputs),
            nestedDirs: nested,
          },
          null,
        ),
        ...reachedFolders(
          {
            base: args.run.workspaceRoot,
            globs: withTakeBacks(missing, policy.wsOutputs),
            nestedDirs: [],
            scope: 'workspace',
          },
          null,
        ),
      ]
  // Where its writes went instead: a mistyped output folder (`build/**`
  // for `dist/`) was told only that it "wrote none of its outputs". Not
  // beside a clause that names the declared output's own cause.
  const wrote =
    elsewhere ||
    cfg.exec?.sandbox === undefined ||
    files.length + inNested.length + unsaved.length + special.length + reached.length > 0 ||
    facts.bracket !== undefined ||
    // Some matched: a file it wrote may be one of those.
    [...policy.outputs, ...policy.wsOutputs].some((g) => !g.startsWith('!') && !missing.includes(g))
      ? { files: [], more: false }
      : writtenUnderGrants(
          node.projectDir,
          cfg.exec.sandbox.allow?.write ?? [],
          // A coarse filesystem clock stamps a write up to a second early.
          Date.now() - res.durationMs - 2000,
        )
  // Under a shared grant, a file another task declares is that task's.
  const owned =
    wrote.files.length === 0
      ? []
      : ((await args.run.outputOwners?.(node)) ?? []).map((o) => outputMatcher(asTrees(o.files)))
  const wroteFiles = wrote.files.filter((f) => {
    const abs = path.resolve(node.projectDir, f)
    const rel = relPosix(args.run.workspaceRoot, abs)
    return !theirs.some((t) => atOrUnder(abs, t)) && !owned.some((declares) => declares(rel))
  })
  const line =
    `[vx] ${node.id}: outputs matched no files (${missing.join(', ')}) — the command exited 0 ` +
    `but never wrote ${missing.length === 1 ? 'it' : 'them'}, so the task fails${policy.cacheable ? ' and nothing is cached' : ''}: ` +
    `write ${missing.length === 1 ? 'it' : 'them'}, or fix the pattern` +
    (wroteFiles.length > 0
      ? ` — it wrote ${wroteFiles.slice(0, 3).map(printable).join(', ')}` +
        `${wroteFiles.length > 3 || wrote.more ? ' and more' : ''} under its write grants: ` +
        `if that is its output, declare it in outputs`
      : '') +
    (unlisted
      ? ` — the sandbox grants no read of the project's folder, only what exec.sandbox.allow.read ` +
        `names, so a command that lists it (a build's include, a test runner) found nothing else: ` +
        `grant read: ['.'], or what it lists`
      : '') +
    // Nx and Turbo cache whichever outputs exist, so an Nx test target's
    // coverage dir, written only with coverage on, failed every other run.
    (!unlisted &&
    facts.wroteNone === true &&
    // A look-alike glob's hint is the cause, not a sometimes-written output.
    facts.bracket === undefined &&
    inNested.length === 0 &&
    unsaved.length === 0 &&
    special.length === 0 &&
    reached.length === 0
      ? ` — it wrote none of its outputs: one written only sometimes (test coverage, written only with coverage on) cannot be declared, so drop it from outputs or run the command so it writes it`
      : '') +
    (files.length > 0 ? ` — a folder was declared, a file was written: ${files.join(', ')}` : '') +
    nestedClause(inNested, node.projectDir, nested, args.run.workspaceRoot) +
    (special.length > 0
      ? ` — ${special.map(printable).join(', ')} ${special.length === 1 ? 'is' : 'are'} a FIFO, ` +
        `socket or device, which no output holds`
      : '') +
    (unsaved.length > 0
      ? ` — it matched only ${unsaved.map(printable).join(', ')}, which an output never takes: vx's own ` +
        `files never, and node_modules only when the glob names it (node_modules/**)`
      : '') +
    (reached.length > 0
      ? ` — ${reached[0]!.glob} reached ${reached.length === 1 ? 'the folder' : 'the folders'} ` +
        `${reached.map((r) => printable(r.folder)).join(', ')}, which a wildcard saves only while ` +
        `empty: write ${wholeTreeOf(reached[0]!.glob, reached[0]!.folder)}`
      : '') +
    (facts.bracket ?? '')
  warnOf(log)(secrets.text(line))
  return missing
}

/** The missing globs of `globs`, with its `!` entries: a path one takes back is never named. */
function withTakeBacks(missing: readonly string[], globs: readonly string[]): string[] {
  return globs.filter((g) => g.startsWith('!') || missing.includes(g))
}

/** What a glob matched only inside a nested project: where it lies, and the two ways out. */
function nestedClause(
  hits: readonly string[],
  projectDir: string,
  nestedDirs: readonly string[],
  root: string,
): string {
  if (hits.length === 0) return ''
  const owners = new Set(
    hits.map((h) => {
      const abs = path.join(projectDir, h)
      const dir = nestedDirs.find((d) => abs === d || abs.startsWith(`${d}${path.sep}`))
      return path.relative(root, dir ?? abs)
    }),
  )
  const one = hits.length === 1
  return (
    ` — it wrote ${hits.map(printable).join(', ')}, which ${one ? 'lies' : 'lie'} inside the ` +
    `project${owners.size === 1 ? '' : 's'} at ${[...owners].map(printable).join(', ')}, and a project's ` +
    `globs never reach another project's files: let a task of that project write ` +
    `${one ? 'it' : 'them'}, or name ${one ? 'it' : 'them'} in outputs.workspaceFiles`
  )
}

/** What a disk shows about outputs that matched nothing: the reasons the refusal names. */
interface OutputsMissingFacts {
  /** No positive output's top folder is there: the command wrote nowhere near them. */
  readonly wroteNone?: true
  /** Trailing-slash outputs that name a file, not the folder they declare. */
  readonly folderAsFile?: readonly string[]
  /** A `[` that starts a character class where that literal path exists (the hint text). */
  readonly bracket?: string
}

function bracketOnly(
  policy: MissRun['policy'],
  projectDir: string,
  root: string,
): OutputsMissingFacts {
  const pairs = [
    ...policy.outputs.map((g) => [projectDir, g] as const),
    ...policy.wsOutputs.map((g) => [root, g] as const),
  ]
  // The look-alike hints ride with the bracket one: each names a glob that
  // reads as right but is not.
  const bracket = bracketLiteralHint(pairs) + unicodeFormHint(pairs)
  return bracket === '' ? {} : { bracket }
}

/**
 * Why outputs `missing` matched nothing, as this disk shows it: what a
 * refusal names beside them.
 */
function outputsMissingFacts(
  missing: readonly string[],
  sets: readonly { readonly base: string; readonly globs: readonly string[] }[],
): OutputsMissingFacts {
  const pairs = sets.flatMap((s) => s.globs.map((g) => [s.base, g] as const))
  const folderAsFile = sets.flatMap((s) =>
    folderWrittenAsFile(
      s.base,
      missing.filter((g) => s.globs.includes(g)),
    ),
  )
  const bracket = bracketLiteralHint(pairs) + unicodeFormHint(pairs)
  return {
    ...(wroteNone(missing, pairs) ? { wroteNone: true as const } : {}),
    ...(folderAsFile.length > 0 ? { folderAsFile: [...new Set(folderAsFile)] } : {}),
    ...(bracket !== '' ? { bracket } : {}),
  }
}

/** Fails server `id`'s outcome among `upstream`, through groups: a dependant's view of it. */
function failCarried(
  upstream: readonly TaskOutcome[],
  dead: NonNullable<ExecuteResult['deadServers']>[number],
): string {
  let said = ''
  for (const o of expandGroupUpstream(upstream))
    if (o.node.id === dead.taskId) {
      failServer(new Map([[dead.taskId, o]]), dead.taskId, dead.exitCode)
      if (dead.notReady !== undefined) Object.assign(o, { notReady: dead.notReady })
      // Kept once: each dependant it had there tells of it.
      if (dead.output === undefined || o.failedOutput !== undefined) continue
      const text = new TaskSecrets(process.env, o.node.config.exec!).text(dead.output)
      o.failedOutput = encodeOutputLog([{ text, err: false }])
      said = text.trimEnd()
    }
  return said
}

/**
 * Every positive output matched nothing and its top folder is not there:
 * the command wrote nowhere near them (a coverage dir with coverage off),
 * not to a neighbour of a mistyped path (`dist/main.js` beside `dist/index.js`).
 */
function wroteNone(
  missing: readonly string[],
  outputs: readonly (readonly [string, string])[],
): boolean {
  const named = new Set(missing)
  // Each alternative's top folder as the key spells it: raw, `./cov/**` asked of `.`.
  const top = (base: string, g: string) =>
    braceAlternatives(g).every(
      (alt) => !existsSync(path.join(base, normalizeGlob(alt).split('/')[0]!)),
    )
  return outputs.every(([base, g]) => g.startsWith('!') || (named.has(g) && top(base, g)))
}

/** The folders `outputs.workspaceFiles` can write in; the root itself for a glob with no fixed start. */
function rootOutputDirs(root: string, globs: readonly string[] | undefined): string[] {
  return splitNegations(globs ?? []).positive.flatMap((g) =>
    asTrees([g]).map((t) => path.resolve(root, staticPrefix(t))),
  )
}
