// Core's local floor for a plugin that runs tasks itself: `@vzn/vx-dte`'s
// workers, which run tasks another machine placed. A run arms the sandbox
// runtime before it builds a sandboxed request; a worker is no run, so it
// arms here. It starts a request's servers (`ExecuteRequest.servers`) once
// each, before the task, and stops each when
// the run says no task needs it, or when it closes.

import type { ExecConfig } from '../config.js'
import {
  PersistentReadyError,
  runPersistent,
  signalExitCode,
  type ExecuteRequest,
  type ExecuteResult,
  type ServerSpec,
} from '../exec/index.js'
import { resetSandbox } from '../sandbox/index.js'
import { localExecutor } from './local-executor.js'
import { stopServer } from './persistent.js'
import { secretMask } from '../util/index.js'
import { prepareSandbox } from '../sandbox/index.js'
import { forwardedSignal, terminateChildren } from './signals.js'

/** How much of the end of a server's output its death quotes. */
const HEARD_BYTES = 8192

/** A server that never got ready, with the end of what it printed. */
class NotReady extends PersistentReadyError {
  constructor(
    message: string,
    reason: PersistentReadyError['reason'],
    exitCode: PersistentReadyError['exitCode'],
    readonly output: string,
  ) {
    super(message, reason, exitCode)
  }
}

const quoted = (output: string): string =>
  output.trimEnd() === '' ? '' : `; its output:\n${output.trimEnd()}`
const kept = (output: string): { output?: string } => (output === '' ? {} : { output })

export interface LocalFloor {
  execute(req: ExecuteRequest): Promise<ExecuteResult>
  /** Arms the sandbox runtime for `sandboxes` from the next sandboxed task on; its servers keep running. */
  rearm(sandboxes: readonly NonNullable<ExecConfig['sandbox']>[]): Promise<void>
  /** Stops server `taskId` if this started it: no task left needs it. A later task that needs it starts it again. */
  stop(taskId: string): Promise<void>
  /** Stops the servers this started and the sandbox runtime this armed. */
  close(): Promise<void>
}

/**
 * `sandboxes`, in a process that is no run, are the `exec.sandbox` configs
 * of every sandboxed task the run holds: the runtime's proxy and its
 * unix-socket filter are one per process, set from their union before the
 * first sandboxed task (`prepareSandbox`). A request that carries a
 * `signal` but no `liveChildren` has its children stopped here when it
 * aborts, the way a run's stop ends its own. `onServer` hears each
 * server's pid as it spawns, and `undefined` as `stop` ends it: a worker
 * meters what its servers use.
 */
export function localFloor(
  sandboxes: readonly NonNullable<ExecConfig['sandbox']>[] = [],
  onServer?: (taskId: string, pid: number | undefined) => void,
): LocalFloor {
  const local = localExecutor()
  const prepare = (list: typeof sandboxes) =>
    prepareSandbox(list.map((sandbox) => ({ config: { exec: { sandbox } } })))
  let armer = prepare(sandboxes)
  // Each server, by task id: shared by every task here that depends on it.
  const servers = new Map<string, Promise<ReturnType<typeof Bun.spawn>>>()
  const children: ReturnType<typeof Bun.spawn>[] = []
  /** What each server printed last. */
  const outputs = new WeakMap<ReturnType<typeof Bun.spawn>, () => string>()
  // Servers this ended (`stop`, `close`): their SIGTERM is no crash.
  const ended = new WeakSet<ReturnType<typeof Bun.spawn>>()
  const start = async (spec: ServerSpec): Promise<ReturnType<typeof Bun.spawn>> => {
    // The tail of its output: a server that dies says why (`docker run`
    // exiting 125 said nothing on CI; one that died in use left no word).
    let heard = ''
    const hear = (t: string): void => {
      // Twice what is quoted: a secret cut at its start lies before that.
      heard = (heard + t).slice(-2 * HEARD_BYTES)
    }
    // Quoted on a dependant's stream, which masks the dependant's secrets only.
    const tail = (): string =>
      (secretMask([spec.env], spec.secret)?.mask(heard) ?? heard).slice(-HEARD_BYTES)
    const spawn = runPersistent({
      command: spec.command,
      cwd: spec.cwd,
      env: spec.env,
      onStdout: hear,
      onStderr: hear,
      ...(spec.readyWhen === undefined ? {} : { readyWhen: spec.readyWhen }),
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    })
    // A spawn that threw hands back no child, only a rejected `ready`.
    if (spawn.child !== undefined) {
      outputs.set(spawn.child, tail)
      children.push(spawn.child)
      onServer?.(spec.taskId, spawn.child.pid)
    }
    try {
      await spawn.ready
    } catch (err) {
      // A shell that exited before ready can leave its group running
      // (`server & …; exit`), holding the port of the one the next task starts.
      if (
        err instanceof PersistentReadyError &&
        err.reason === 'exited' &&
        spawn.child !== undefined
      )
        await terminateChildren(() => [spawn.child!])
      const why = err instanceof Error ? err.message : String(err)
      // Its exit kept: the run fails the server's row with it.
      throw err instanceof PersistentReadyError
        ? new NotReady(why, err.reason, err.exitCode, tail())
        : new Error(why + quoted(tail()))
    }
    // Ready, so it spawned: only a failed spawn has no child.
    return spawn.child!
  }
  const serve = (spec: ServerSpec): Promise<ReturnType<typeof Bun.spawn>> => {
    let up = servers.get(spec.taskId)
    if (up === undefined) {
      up = start(spec)
      servers.set(spec.taskId, up)
      // One that never became ready is asked again by the next task.
      up.catch(() => servers.delete(spec.taskId))
    }
    return up
  }
  const run = async (req: ExecuteRequest): Promise<ExecuteResult> => {
    const stop = req.signal
    if (stop === undefined || req.liveChildren !== undefined) return local.execute(req)
    // No run holds this task's children (a worker's): its stop is ours to carry out.
    const live = new Set<ReturnType<typeof Bun.spawn>>()
    const end = (): void => void terminateChildren(() => [...live], forwardedSignal(stop.reason))
    stop.addEventListener('abort', end, { once: true })
    try {
      return await local.execute({ ...req, liveChildren: live })
    } finally {
      stop.removeEventListener('abort', end)
    }
  }
  return {
    async execute(req) {
      // A stop while a server is not yet ready ends the wait: one that never
      // prints its `readyWhen` line held the task, and a worker's shutdown
      // waits on its tasks before `close()` stops the servers. The aborted
      // request then reads as one stopped before its spawn.
      const signal = req.signal
      const stopped =
        signal === undefined
          ? undefined
          : new Promise<void>((resolve) => {
              if (signal.aborted) resolve()
              else signal.addEventListener('abort', () => resolve(), { once: true })
            })
      const serving: [string, ReturnType<typeof Bun.spawn>][] = []
      for (const spec of req.servers ?? []) {
        if (signal?.aborted === true) break
        try {
          const up = serve(spec)
          const child = await (stopped === undefined ? up : Promise.race([up, stopped]))
          if (child !== undefined) serving.push([spec.taskId, child])
          // One that crashed after it was ready serves nobody: the task ran
          // against nothing and failed on its own "connection refused". A
          // clean exit is a setup step that did its work (runPersistent).
          const died = child === undefined ? null : (child.exitCode ?? child.signalCode)
          if (died !== null && died !== 0) {
            const code = typeof died === 'number' ? died : signalExitCode(died)
            const output = outputs.get(child!)?.() ?? ''
            const text = `${spec.taskId}, which ${req.taskId} depends on, exited with code ${code} after it was ready${quoted(output)}\n`
            req.onStderr(text)
            return {
              exitCode: 1,
              durationMs: 0,
              stdout: '',
              stderr: text,
              violations: [],
              deadServers: [{ taskId: spec.taskId, exitCode: code, began: false, ...kept(output) }],
            }
          }
        } catch (err) {
          const ready = err instanceof NotReady ? err : undefined
          const why = err instanceof Error ? err.message : String(err)
          const text = `${spec.taskId}, which ${req.taskId} depends on, did not start: ${why}${quoted(ready?.output ?? '')}\n`
          // Through `onStderr` too, as a spawn failure's text goes: a worker
          // ships only what its callbacks heard, and a dependant failed "exit
          // 1, 0ms" with no word of why (CI).
          req.onStderr(text)
          // A timeout's kill reports the signal's, as a server here does.
          const code =
            ready?.reason === 'timeout' ? signalExitCode('SIGTERM') : (ready?.exitCode ?? 1)
          return {
            exitCode: 1,
            durationMs: 0,
            stdout: '',
            stderr: text,
            violations: [],
            deadServers: [
              {
                taskId: spec.taskId,
                exitCode: code,
                began: false,
                ...(ready === undefined ? {} : { notReady: ready.reason, ...kept(ready.output) }),
              },
            ],
          }
        }
      }
      if (req.sandbox !== undefined) await armer?.arm()
      return servedBy(req, serving, ended, outputs, await run(req))
    },
    async rearm(list) {
      if (armer?.armed === true) await resetSandbox()
      armer = prepare(list)
    },
    async stop(taskId) {
      const up = servers.get(taskId)
      if (up === undefined) return
      servers.delete(taskId)
      const child = await up.catch(() => undefined)
      if (child === undefined) return
      const i = children.indexOf(child)
      if (i >= 0) children.splice(i, 1)
      onServer?.(taskId, undefined)
      ended.add(child)
      await stopServer(child)
    },
    async close() {
      for (const child of children) ended.add(child)
      if (children.length > 0) await terminateChildren(() => children)
      if (armer?.armed === true) await resetSandbox()
    },
  }
}

/**
 * `res`, naming each server it ran against that crashed while it ran
 * (`deadServers`). Its server is no task of this machine's run: the
 * orchestrator reported it up and heard nothing more, so the run went green
 * over a dead server and the dependant was saved (2026-11-23). Its own exit
 * stands: as on one machine, the server fails and the dependant is not
 * saved. A crash that lands in the task's own last event-loop turn is heard
 * a turn later. A stopped task's servers, and one this stopped, did not crash.
 */
async function servedBy(
  req: ExecuteRequest,
  serving: readonly [string, ReturnType<typeof Bun.spawn>][],
  ended: WeakSet<ReturnType<typeof Bun.spawn>>,
  outputs: WeakMap<ReturnType<typeof Bun.spawn>, () => string>,
  res: ExecuteResult,
): Promise<ExecuteResult> {
  if (serving.length === 0 || req.signal?.aborted === true) return res
  await new Promise<void>((resolve) => setImmediate(resolve))
  let said = ''
  const dead: { taskId: string; exitCode: number; began: boolean; output?: string }[] = []
  for (const [id, child] of serving) {
    const died = child.exitCode ?? child.signalCode
    if (died === null || died === 0 || ended.has(child)) continue
    const code = typeof died === 'number' ? died : signalExitCode(died)
    said += `${id}, which ${req.taskId} depends on, exited with code ${code} while it ran\n`
    dead.push({ taskId: id, exitCode: code, began: true, ...kept(outputs.get(child)?.() ?? '') })
  }
  if (said === '') return res
  req.onStderr(said)
  return { ...res, stderr: res.stderr + said, deadServers: dead }
}
