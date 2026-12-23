// A persistent task (a dev server, a watcher): keyed like an uncached task,
// spawned, and held until `readyWhen` matches. Never cached and never routed
// through an executor.

import { tagged } from '../ui/index.js'
import type { ExecConfig } from '../config.js'
import {
  BoundedCapture,
  lineEnds,
  PersistentReadyError,
  runPersistent,
  signalExitCode,
  withForwardArgs,
} from '../exec/index.js'
import {
  markStarting,
  type OutcomeTiming,
  type SucceededOutcome,
  type TaskOutcome,
} from '../graph/index.js'
import { maskedStreams, secretMask, testTimerMs } from '../util/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs } from './execute-task.js'
import { commandWriteReach, mayWriteFingerprint } from '../sandbox/index.js'
import { encodeOutputLog, failedOutputHead, failedOutputTail } from './output-log.js'
import { awaited, type Boot, explainServerExit, starting, timeServer } from './persistent.js'
import { CYCLE_KEEP_STARTING } from './run-stop.js'
import { shellVerdict } from './shell-verdict.js'
import { forwardedSignal, terminateChildren } from './signals.js'
import { computeTaskHash, describeTaskInputs, keyOf } from './task-hash.js'
import type { TaskInputComponent } from '../cache/index.js'
import { markSecretRows } from './miss-inputs.js'
import { keylessOf } from './task-policy.js'
import {
  forgetReach,
  forgetUndeclaredWrites,
  isAborted,
  taskBinDirs,
  taskEnv,
  taskTimeoutMs,
  timeoutOwner,
} from './task-process.js'

/** How long a server may take to match `readyWhen` before vx says it waits. */
const READY_NOTICE_MS = 10_000

/**
 * A server is keyed on its inputs like any task, so a cached dependant behind a
 * dev server re-runs when the server's sources change; with none it has no key
 * and the dependant always runs. A server the watch loop keeps up is keyed too:
 * its dependant folds the key either way.
 */
export function serverKey(args: ExecuteArgs): Promise<string | undefined> | string | undefined {
  if (args.noDependants === true) return undefined
  return args.upfrontKey ?? keyOf(computeTaskHash(hashArgsOf(args)))
}

/**
 * Persistent task: dev server / file watcher / daemon. Spawn, wait
 * for ready (regex match or immediate), stash the subprocess in the
 * orchestrator-owned registry, return success. The orchestrator
 * SIGTERMs the registry at end-of-run.
 *
 * Never reads or writes the cache — the project loader rejects
 * `cache + persistent` at config-load time, so by the time we get
 * here, `cache` is guaranteed undefined.
 *
 * Never routed through an executor: a persistent task is local by
 * construction (its port lives on this machine).
 */
export async function executePersistentTask(args: ExecuteArgs): Promise<TaskOutcome> {
  const { node, log } = args
  // The dispatcher checked `exec.persistent`.
  const step = node.config.exec as ExecConfig & {
    persistent: NonNullable<ExecConfig['persistent']>
  }
  const effectiveForwardArgs = node.requested ? (args.run.forwardArgs ?? []) : []
  const env = taskEnv(node, step, args.run.workspaceRoot)
  const wallclockStartNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
  const timing = (): OutcomeTiming => ({
    startNs: wallclockStartNs,
    endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs,
  })
  const hash = await serverKey(args)
  // Its key, as an aborted one-shot keeps its own.
  const aborted = (exitCode: number, durationMs: number): TaskOutcome => ({
    node,
    status: 'aborted',
    exitCode,
    durationMs,
    ...(hash !== undefined ? { hash } : {}),
    timing: timing(),
  })
  // Carried to what folds this server's key, as a task's outcome carries it:
  // without it a dependant behind a keyed server saved under a key that
  // folds a keyless one, an entry no later run reads.
  const { keylessBy, foldedTasks } = keylessOf(node, args.upstream)
  // Nor may one be saved under the key of a server started on files its key
  // does not describe.
  const unkeyed = foldedTasks.some((u) => u.cache?.unkeyed === true)
  const keyless =
    keylessBy === undefined && !unkeyed
      ? {}
      : {
          cache: {
            ...(keylessBy === undefined ? {} : { keylessBy }),
            ...(unkeyed ? { unkeyed: true as const } : {}),
          },
        }

  // Every dependant starts it where it runs (`ServerSpec`): nothing to spawn
  // here, and nothing that ran (nothing runs on a distributed run's
  // orchestrator).
  if (args.carried === true)
    return {
      node,
      status: 'success',
      exitCode: 0,
      durationMs: 0,
      placement: { carried: true },
      ...keyless,
      ...(hash === undefined ? {} : { hash }),
      timing: { startNs: wallclockStartNs, endNs: wallclockStartNs },
    }

  // A server here may read what another machine's task left: once it is here.
  await args.run.trailing?.settle()
  // The args after `--` reach a server as they reach any task. A readyWhen
  // server once got none — "so the matcher sees the unmodified output", though
  // the args change the command, not what the matcher reads — and `vx run dev
  // -- --port 4000` on the documented Vite task dropped the port in silence.
  const plainCommand = withForwardArgs(step.command, effectiveForwardArgs)
  // A persistent task is never sandboxed (its config is refused at load, M
  // 2026-12-13): a server never exits, so its trace would report nothing.
  const command = plainCommand
  // A server's output masked as a one-shot task's is; `readyWhen` is matched on
  // the raw chunks, before this. Its held tail is flushed by the idle timer: a
  // server never ends on the way to a flush.
  const serverSecrets = secretMask([process.env, env, step.env?.define], step.env?.secret)
  // A server writes until the run stops it: its window stays open.
  args.run.commandWindows?.open(
    node.id,
    node.projectDir,
    commandWriteReach(node, args.run.workspaceRoot, args.nestedProjectDirs),
  )
  // What it wrote, bounded as a one-shot task's failure is: a server that
  // never got ready, or died after, kept no output for `vx last --log`.
  const kept = new BoundedCapture(failedOutputHead(), failedOutputTail())
  const say = {
    out: (t: string): void => log.taskStdout(node, t),
    err: (t: string): void => log.taskStderr(node, t),
  }
  // Whether the server's output ends mid-line, for vx's never-ready note.
  const ends = lineEnds(say.out, say.err)
  // Masked as one: a stream's held tail goes out before the other's next chunk.
  const serverMasked = serverSecrets && maskedStreams(serverSecrets, ends.onStdout!, ends.onStderr!)
  // The capture masks apart, with no timer, as a one-shot task's does
  // (`AttemptStream.open`): a short first piece the live stream let go
  // after a pause stayed in what `vx last --log` shows.
  const keptMasked =
    serverSecrets &&
    maskedStreams(
      serverSecrets,
      (t) => kept.push(t),
      (t) => kept.push(t, true),
      null,
    )
  // vx's own line: kept after what the server wrote, as shown.
  const note = (t: string): void => {
    // Not `end`: a server being killed may still write the rest of a value
    // whose first piece is held, and an end let both pieces out as written.
    keptMasked?.release()
    kept.push(t, true)
    say.err(t)
  }
  const soFar = (): string => encodeOutputLog(kept.chunks())
  const keptNow = (): string => {
    keptMasked?.end()
    return soFar()
  }
  const both = (live: (t: string) => void, keep: (t: string) => void) => (t: string) => {
    keep(t)
    live(t)
  }
  const persistentOpts: Parameters<typeof runPersistent>[0] = {
    command,
    cwd: node.projectDir,
    env,
    onStdout:
      serverMasked && keptMasked
        ? both(serverMasked.out, keptMasked.out)
        : both(ends.onStdout!, (t) => kept.push(t)),
    onStderr:
      serverMasked && keptMasked
        ? both(serverMasked.err, keptMasked.err)
        : both(ends.onStderr!, (t) => kept.push(t, true)),
    ...(args.run.liveChildren !== undefined ? { liveChildren: args.run.liveChildren } : {}),
    ...(args.run.track !== undefined
      ? { onSpawn: (pid: number) => void args.run.track!(node.id, pid) }
      : {}),
    ...(args.terminal === true ? { terminal: true } : {}),
    // What the pre-ready text left held goes out first, so the run can
    // tell it from what the server writes since ready.
    ...(args.run.serverReady !== undefined
      ? {
          onReady: () => {
            serverMasked?.end()
            ends.end()
            args.run.serverReady!(node.id)
          },
        }
      : {}),
  }
  if (step.persistent.readyWhen !== undefined) {
    persistentOpts.readyWhen = step.persistent.readyWhen
  }
  // For a persistent task the timeout bounds the readiness wait. Per-task
  // `exec.timeout` wins; else the run-level default (env/workspace/--timeout).
  const effectiveTimeout = taskTimeoutMs(step) ?? args.run.timeout
  if (effectiveTimeout !== undefined) {
    persistentOpts.timeoutMs = effectiveTimeout
  }

  // Its inputs as it starts, for the saves above it: they judge a write to
  // one by the server's own `inputs.stability`.
  // And its new key's rows, as an uncached task's (cached-task.ts), so `vx why`
  // of a test behind the server follows its key down to the edited file.
  const { keyedTasks } = args.run
  const underSave = keyedTasks?.isUnderSave(node.id) === true
  if (
    hash !== undefined &&
    node.config.inputs !== undefined &&
    (underSave || args.run.keyRowsKept?.(hash) === false)
  ) {
    const keyRows: TaskInputComponent[] = []
    const facts = await describeTaskInputs({
      ...hashArgsOf(args),
      probesAfterWrites: args.run.probesAfterWrites,
      captureInto: keyRows,
    }).then(
      (d) => {
        if (d.hash !== hash) return undefined
        markSecretRows(keyRows, step.env?.secret, { mask: serverSecrets })
        if (args.run.keyRowsKept?.(hash) === false) args.run.keepKeyRows?.(hash, keyRows)
        return { facts: d.facts, added: d.added }
      },
      () => undefined,
    )
    if (underSave) keyedTasks!.ran(args, facts)
  }
  // A stop that landed during the awaits above (the key) leaves nothing to
  // kill yet: spawned now, the
  // server came up after the teardown and held the run's exit 7 s.
  if (args.run.stopSignal?.aborted === true) {
    // The signal a spawned server would have been sent (a hang-up forwards SIGTERM).
    return aborted(signalExitCode(forwardedSignal(args.run.stopSignal.reason)), 0)
  }
  // A server's 127, 126 or signal death needs the line a one-shot task's gets
  // (execute-task.ts): a dev server whose tool sits in a sibling's bin said
  // only "exit 127". Before ready or after it: `persistent: {}` is ready at its
  // spawn, so its "not found" came after.
  const notReady = (err: unknown): string =>
    `[vx] ${node.id}: not ready: ${err instanceof Error ? err.message : String(err)}${err instanceof PersistentReadyError && err.reason === 'timeout' ? timeoutOwner(taskTimeoutMs(step) !== undefined) : ''}`
  const exitNotes = (code: number | undefined, signal: string | number | undefined): string[] => {
    // vx's own kill: the shell's verdict named something outside vx.
    const gaveUp = spawn.gaveUp()
    if (gaveUp !== undefined) return [notReady(gaveUp)]
    const lines: string[] = []
    const verdict =
      code === undefined
        ? undefined
        : shellVerdict({
            code,
            command: step.command,
            cwd: node.projectDir,
            bins: taskBinDirs(node, args.run.workspaceRoot),
            signal,
            definedPath: step.env?.define?.['PATH'],
          })
    if (verdict !== undefined) lines.push(serverSecrets?.mask(verdict) ?? verdict)
    return lines
  }
  const spawn = runPersistent(persistentOpts)
  // Said once if readiness is slow: a dependency's output is hidden unless
  // it fails, and with no `exec.timeout` the wait never ends, so a run
  // whose `readyWhen` never matched showed nothing at all.
  const readyWhen = step.persistent.readyWhen
  const noticeMs = testTimerMs('READY_NOTICE', READY_NOTICE_MS)
  const began = performance.now()
  let said = false
  const boot: Boot = {
    ready: spawn.ready,
    notice: (warn, stopped) => {
      if (readyWhen === undefined || said) return
      const timer = setTimeout(
        () => {
          // A server that traps SIGTERM runs out the kill grace after the
          // timeout gave up; the wait is over, and its failure says so.
          if (stopped() || spawn.gaveUp() !== undefined) return
          said = true
          const after = noticeMs < 1000 ? `${noticeMs} ms` : `${noticeMs / 1000} s`
          const unbounded = effectiveTimeout === undefined ? ', with no exec.timeout' : ''
          warn(
            `vx: ${node.id} not ready after ${after}: waiting for a line matching /${serverSecrets?.mask(readyWhen) ?? readyWhen}/ (readyWhen)${unbounded}`,
          )
        },
        Math.max(noticeMs - (performance.now() - began), 0),
      )
      const quiet = (): void => clearTimeout(timer)
      void spawn.ready.then(quiet, quiet)
    },
    failed: async (err) => {
      // The task's OWN stream, not the process's: the frame is where a
      // reader looks for why a task failed, and a run with a custom logger
      // (an embedder) never saw a bare stderr write at all. What waited on
      // an open line goes first.
      serverMasked?.end()
      ends.end()
      const paint = args.run.colors ?? { enabled: false }
      note(ends.own(`${tagged('warn', notReady(err), paint)}\n`))
      const ready = err instanceof PersistentReadyError ? err : undefined
      if (ready?.reason === 'exited')
        for (const line of exitNotes(ready.exitCode, spawn.child?.signalCode ?? undefined))
          note(`${tagged('warn', line, paint)}\n`)
      // The reason rides the outcome (every label reads it), and a child that
      // exited before ready keeps its own exit code rather than a made-up 1. One
      // the readiness timeout is killing reports the signal's, as an ordinary
      // timeout does. A readiness timeout rejects once the group is gone
      // (runner.ts), so a server that ignored the TERM holds no port into the
      // next `vx watch` cycle, and a second signal here would cut a one-shot
      // handler short.
      return {
        // A server that traps the TERM and exits 0 still timed out, as a one-shot
        // task that does so reports 143.
        exitCode:
          ready?.reason === 'timeout' && spawn.child !== undefined
            ? (await spawn.child.exited) || signalExitCode('SIGTERM')
            : (ready?.exitCode ?? 1),
        ...(ready !== undefined ? { notReady: ready.reason } : {}),
        failedOutput: keptNow(),
      }
    },
  }
  boot.notice(warnOf(log), () => isAborted(args.run.stopSignal))
  // A cycle that ends on an edit that cannot reach the server hands it to the
  // next one still starting.
  const stopSignal = args.run.stopSignal
  const booting = spawn.child
  let handed = false
  try {
    if (booting !== undefined && stopSignal !== undefined && readyWhen !== undefined) {
      starting.set(booting, boot)
      const settled = (): void => void starting.delete(booting)
      void spawn.ready.then(settled, settled)
      await readyOrStopped(spawn.ready, stopSignal, CYCLE_KEEP_STARTING)
      handed = stopSignal.reason === CYCLE_KEEP_STARTING
    } else await spawn.ready
  } catch (err) {
    // A shell that exited before ready can leave its group running
    // (`server & …; exit`): never registered, so no teardown reached it,
    // and it held its port against the next `vx watch` cycle's server.
    if (err instanceof PersistentReadyError && err.reason === 'exited' && spawn.child !== undefined)
      await terminateChildren(() => [spawn.child!])
    // What the masked streams hold back (a tail that could begin a secret)
    // belongs above vx's own line: left to the idle flush, it came after it.
    serverMasked?.end()
    // A server the run's stop killed while it started is aborted, as any task
    // the stop kills: it read `failed (never ready: exited, exit 130)` with a
    // recap after every Ctrl-C. The stop aborts before it kills, so it is set
    // by the time the child is gone. Read through a call: the early return
    // above narrows `aborted` to false, but the stop can land during
    // `spawn.ready`.
    if (isAborted(args.run.stopSignal)) {
      return aborted(err instanceof PersistentReadyError ? (err.exitCode ?? 1) : 1, spawn.readyMs())
    }
    return {
      node,
      status: 'failed',
      durationMs: spawn.readyMs(),
      ...(await boot.failed(err)),
      // Its key, as a failed one-shot keeps its own: hash-only and `vx last` read it.
      ...(hash !== undefined ? { hash } : {}),
      timing: timing(),
    }
  }

  if (handed) {
    explainServerExit(booting!, (code) => exitNotes(code, booting!.signalCode ?? undefined))
    timeServer(booting!, { liveMs: spawn.liveMs, output: keptNow, soFar })
    args.run.persistentRegistry?.set(node.id, booting!)
    return markStarting(aborted(0, spawn.readyMs()))
  }
  // Ready only once the stop had landed: a trap that prints the marker on the
  // way down, or a race with the signal. The stop is killing it (it is in
  // `liveChildren`), and it served nobody, as a one-shot that exits 0 on the
  // stop is aborted.
  if (isAborted(args.run.stopSignal)) {
    return aborted(signalExitCode(forwardedSignal(args.run.stopSignal!.reason)), spawn.readyMs())
  }
  // Ready, so it spawned: only a failed spawn has no child.
  const child = spawn.child!
  explainServerExit(child, (code) => exitNotes(code, child.signalCode ?? undefined))
  timeServer(child, { liveMs: spawn.liveMs, output: keptNow, soFar })
  args.run.persistentRegistry?.set(node.id, child)
  forgetUndeclaredWrites(
    args.node,
    args.run.gitFilesCache,
    forgetReach(node, args.run.workspaceRoot, args.nestedProjectDirs),
  )
  if (mayWriteFingerprint(node, args.run.workspaceRoot, args.run.fingerprintWatch?.names ?? [])) {
    args.run.fingerprintWatch?.wrote()
  }
  // Ready by its clean exit (a setup step): nothing is running any more.
  const exited = child.exitCode
  return {
    node,
    status: 'success',
    exitCode: 0,
    durationMs: spawn.readyMs(),
    ...(exited === null ? {} : { serverExit: exited }),
    ...keyless,
    ...(hash !== undefined ? { hash } : {}),
    timing: timing(),
  }
}

/** Wait for `ready`, or for a stop (with `reason`, when given): true for the stop. */
async function readyOrStopped(
  ready: Promise<void>,
  stop: AbortSignal,
  reason?: string,
): Promise<boolean> {
  let onStop = (): void => {}
  const stopped = new Promise<boolean>((resolve) => {
    onStop = (): void => {
      if (reason === undefined || stop.reason === reason) resolve(true)
    }
    // One already stopped sends no event.
    if (stop.aborted) onStop()
    else stop.addEventListener('abort', onStop, { once: true })
  })
  try {
    return await Promise.race([ready.then(() => false), stopped])
  } finally {
    stop.removeEventListener('abort', onStop)
  }
}

/**
 * The outcome of a server an earlier `vx watch` cycle left starting
 * (`CYCLE_KEEP_STARTING`): `up`, once it is ready, else why it never was.
 */
export async function awaitStarted(
  up: SucceededOutcome,
  child: ReturnType<typeof Bun.spawn>,
  boot: Boot,
  stop: AbortSignal,
  run: { startNs: bigint; log: Logger },
): Promise<TaskOutcome> {
  let failure: unknown
  boot.notice(warnOf(run.log), () => stop.aborted)
  awaited.add(child)
  const stopped = await readyOrStopped(boot.ready, stop).catch((err: unknown) => {
    failure = err
    return false
  })
  if (failure === undefined) awaited.delete(child)
  const timing = { ...up.timing, endNs: process.hrtime.bigint() - run.startNs }
  const durationMs = Number(timing.endNs - (timing.startNs ?? timing.endNs)) / 1e6
  if (stopped || (failure !== undefined && stop.aborted)) {
    const aborted = { ...up, status: 'aborted' as const, exitCode: 0, durationMs, timing }
    return stopped && stop.reason === CYCLE_KEEP_STARTING ? markStarting(aborted) : aborted
  }
  if (failure === undefined) {
    // Ready by its clean exit (a setup step): nothing is running any more.
    const exited = child.exitCode
    return { ...up, durationMs, timing, ...(exited === null ? {} : { serverExit: exited }) }
  }
  await terminateChildren(() => [child])
  return {
    node: up.node,
    ...(up.hash === undefined ? {} : { hash: up.hash }),
    status: 'failed',
    durationMs,
    timing,
    ...(await boot.failed(failure)),
  }
}
