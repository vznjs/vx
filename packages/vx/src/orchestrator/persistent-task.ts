// A persistent task (a dev server, a watcher): keyed like an uncached task,
// spawned, and held until `readyWhen` matches. Never cached and never routed
// through an executor.

import { tagged } from '../ui/index.js'
import type { ExecConfig } from '../config.js'
import {
  BoundedCapture,
  exitSignal,
  lineEnds,
  PersistentReadyError,
  runPersistent,
  signalExitCode,
  withForwardArgs,
} from '../exec/index.js'
import { releaseBridges, sandboxReads, wrapSandboxedCommand } from '../sandbox/index.js'
import type { OutcomeTiming, TaskOutcome } from '../graph/index.js'
import { maskedStreams, secretMask, testTimerMs } from '../util/index.js'
import { warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs } from './execute-task.js'
import {
  commandWriteReach,
  dependencyReads,
  mayWriteFingerprint,
  type Placeholder,
  placeholderSweeper,
  sandboxRequestFor,
  sweepPlaceholders,
  undeclaredWriteReach,
  untouchedPlaceholderLine,
} from '../sandbox/index.js'
import { encodeOutputLog, failedOutputHead, failedOutputTail } from './output-log.js'
import { explainServerExit, timeServer } from './persistent.js'
import { shellVerdict } from './shell-verdict.js'
import { forwardedSignal, terminateChildren } from './signals.js'
import { computeTaskHash, keyOf } from './task-hash.js'
import { keylessOf } from './task-policy.js'
import {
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
  const { keylessBy } = keylessOf(node, args.upstream)
  const keyless = keylessBy === undefined ? {} : { cache: { keylessBy } }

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
  // A persistent task declaring `exec.sandbox` runs inside it like any
  // other: the same grants, the same walls. What it cannot have is the
  // violation REPORT — that reads the trace after the child exits, and a
  // server exits when the run tears it down. Enforced, not reported.
  let command = plainCommand
  let bridgeTag: string | undefined
  let signalChannel = false
  // The empty files the request pre-created for a literal write grant; a
  // server that never writes one gets it taken back when it exits, and a
  // server that dies before readiness is told the directory spelling — the
  // same trap and the same answer as a one-shot task's (sandbox/request.ts).
  let placeholders: Placeholder[] = []
  let serverSandbox: Awaited<ReturnType<typeof sandboxRequestFor>>['sandbox'] | undefined
  if (step.sandbox !== undefined) {
    await args.run.armSandbox?.()
    // A persistent task never declares `cache`, but one with inputs is keyed:
    // a cached dependant (an e2e) folds that key, so it is held to it.
    const deps = await dependencyReads(args.run.readableDeps?.(node) ?? [], args.run.workspaceRoot)
    const sb = await sandboxRequestFor(
      node,
      step.sandbox,
      args.run.workspaceRoot,
      node.config.inputs !== undefined ? args.run.keyedProjects(node) : undefined,
      args.nestedProjectDirs,
      args.run.cacheDir,
      deps.reads,
      deps.reported,
      args.run.nestedDirsOf,
    )
    placeholders = sb.placeholders
    serverSandbox = sb.sandbox
    // A wrap that refuses (a port the host holds) leaves the server unspawned
    // and the placeholders vx made for it in the project for every later run.
    const wrapped = await wrapSandboxedCommand({
      command: plainCommand,
      cwd: node.projectDir,
      env,
      ...sb.sandbox,
      server: true,
    }).catch(async (err: unknown) => {
      await sweepPlaceholders(placeholders)
      throw err
    })
    command = wrapped.wrapped
    bridgeTag = wrapped.tag
    signalChannel = wrapped.forwardsSignals
  }
  // A server's output masked as a one-shot task's is; `readyWhen` is matched on
  // the raw chunks, before this. Its held tail is flushed by the idle timer: a
  // server never ends on the way to a flush.
  const serverSecrets = secretMask([process.env, env, step.env?.define], step.env?.secret)
  // A server writes until the run stops it: its window stays open.
  args.run.commandWindows?.open(
    node.id,
    node.projectDir,
    commandWriteReach(node, args.run.workspaceRoot),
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
  const keptNow = (): string => {
    keptMasked?.end()
    return encodeOutputLog(kept.chunks())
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
    ...(signalChannel ? { signalChannel } : {}),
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

  // A stop that landed during the awaits above (the key, the sandbox's
  // arming, request and wrap) leaves nothing to kill yet: spawned now, the
  // server came up after the teardown and held the run's exit 7 s.
  if (args.run.stopSignal?.aborted === true) {
    if (bridgeTag !== undefined) releaseBridges(bridgeTag)
    await placeholderSweeper(placeholders)()
    // The signal a spawned server would have been sent (a hang-up forwards SIGTERM).
    return aborted(signalExitCode(forwardedSignal(args.run.stopSignal.reason)), 0)
  }
  // A server's 127, 126 or signal death needs the line a one-shot task's gets
  // (execute-task.ts): a dev server whose tool sits in a sibling's bin said
  // only "exit 127". Before ready or after it: `persistent: {}` is ready at its
  // spawn, so its "not found" came after. A server is never traced, so the
  // sandbox's refusals reach no report: a dev server that died on a file
  // outside its grants read only as the tool's own "not found". Said for a
  // sandboxed server that exited failing, which is the shape a refusal takes;
  // a signal death (`kill -9`, the OOM killer) is not.
  const exitNotes = (code: number | undefined, signal: string | number | undefined): string[] => {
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
            hidden: serverSandbox && ((f: string) => !sandboxReads(serverSandbox, f)),
            definedPath: step.env?.define?.['PATH'],
          })
    if (verdict !== undefined) lines.push(serverSecrets?.mask(verdict) ?? verdict)
    const killed = signal !== undefined || (code !== undefined && exitSignal(code) !== undefined)
    if (step.sandbox !== undefined && code !== 0 && !killed) {
      lines.push(
        `[vx] ${node.id} ran in the sandbox, which reports nothing for a server: a path outside ` +
          `its grants reads as missing (ENOENT), a refused write as read-only (EROFS). Check ` +
          `exec.sandbox.allow, or run the command as a one-shot sandboxed task to see what it was refused.`,
      )
    }
    return lines
  }
  const spawn = runPersistent(persistentOpts)
  // The host side of a port bridge lives exactly as long as the server:
  // released on the child's exit, whether the run tore it down or it died. A
  // placeholder the server never wrote goes back the same way. ONE sweep,
  // shared by the exit handler and the readiness failure below: whichever asks
  // second must get the SAME list, and a second sweep finds the files already
  // gone and reports none.
  const sweptUntouched = placeholderSweeper(placeholders)
  if (bridgeTag !== undefined || placeholders.length > 0) {
    const tag = bridgeTag
    const onExit = async (): Promise<void> => {
      if (tag !== undefined) releaseBridges(tag)
      await sweptUntouched()
    }
    // A spawn that failed has no child to wait on: release now, or the
    // tag would hold the sandbox's reset for the rest of the process.
    if (spawn.child === undefined) void onExit()
    else void spawn.child.exited.then(onExit, onExit)
  }
  // Said once if readiness is slow: a dependency's output is hidden unless
  // it fails, and with no `exec.timeout` the wait never ends, so a run
  // whose `readyWhen` never matched showed nothing at all.
  const readyWhen = step.persistent.readyWhen
  const noticeMs = testTimerMs('READY_NOTICE', READY_NOTICE_MS)
  const notice =
    readyWhen === undefined
      ? undefined
      : setTimeout(() => {
          // A server that traps SIGTERM runs out the kill grace after the
          // timeout gave up; the wait is over, and its failure says so.
          if (isAborted(args.run.stopSignal) || spawn.gaveUp()) return
          const after = noticeMs < 1000 ? `${noticeMs} ms` : `${noticeMs / 1000} s`
          const unbounded = effectiveTimeout === undefined ? ', with no exec.timeout' : ''
          warnOf(log)(
            `vx: ${node.id} not ready after ${after}: waiting for a line matching /${serverSecrets?.mask(readyWhen) ?? readyWhen}/ (readyWhen)${unbounded}`,
          )
        }, noticeMs)
  if (notice !== undefined) {
    const quiet = (): void => clearTimeout(notice)
    void spawn.ready.then(quiet, quiet)
  }
  try {
    await spawn.ready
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
    const message = err instanceof Error ? err.message : String(err)
    // The task's OWN stream, not the process's: the frame is where a
    // reader looks for why a task failed, and a run with a custom logger
    // (an embedder) never saw a bare stderr write at all. What waited on
    // an open line goes first.
    ends.end()
    const paint = args.run.colors ?? { enabled: false }
    note(
      ends.own(
        `${tagged('warn', `[vx] ${node.id}: not ready: ${message}${err instanceof PersistentReadyError && err.reason === 'timeout' ? timeoutOwner(taskTimeoutMs(step) !== undefined) : ''}`, paint)}\n`,
      ),
    )
    if (err instanceof PersistentReadyError && err.reason === 'exited')
      for (const line of exitNotes(err.exitCode, spawn.child?.signalCode ?? undefined))
        note(`${tagged('warn', line, paint)}\n`)
    // The server is dead or being torn down, so the sweep on its exit may
    // already be running: ask the shared one rather than starting a second.
    for (const p of await sweptUntouched()) {
      note(`${untouchedPlaceholderLine(node.projectDir, p)}\n`)
    }
    // The reason rides the outcome (every label reads it), and a child that
    // exited before ready keeps its own exit code rather than a made-up 1. One
    // the readiness timeout is killing reports the signal's, as an ordinary
    // timeout does. A readiness timeout rejects once the group is gone
    // (runner.ts), so a server that ignored the TERM holds no port into the
    // next `vx watch` cycle, and a second signal here would cut a one-shot
    // handler short.
    const ready = err instanceof PersistentReadyError ? err : undefined
    return {
      node,
      status: 'failed',
      // A server that traps the TERM and exits 0 still timed out, as a one-shot
      // task that does so reports 143.
      exitCode:
        ready?.reason === 'timeout' && spawn.child !== undefined
          ? (await spawn.child.exited) || signalExitCode('SIGTERM')
          : (ready?.exitCode ?? 1),
      durationMs: spawn.readyMs(),
      ...(ready !== undefined ? { notReady: ready.reason } : {}),
      // Its key, as a failed one-shot keeps its own: hash-only and `vx last` read it.
      ...(hash !== undefined ? { hash } : {}),
      failedOutput: keptNow(),
      timing: timing(),
    }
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
  timeServer(child, spawn.liveMs, keptNow)
  args.run.persistentRegistry?.set(node.id, child)
  forgetUndeclaredWrites(
    args.node,
    args.run.gitFilesCache,
    undeclaredWriteReach(node, args.run.workspaceRoot),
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
