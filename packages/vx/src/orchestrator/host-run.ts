// Joins a run another machine leads: an ordinary run of this checkout that
// `hosted-run.ts` serves in the scheduler's place.

import type { CachePolicy } from '../cache/index.js'
import type { ExecuteResult } from '../exec/index.js'
import type { Logger } from '../report/index.js'
import { type LeadEnv, setLeadEnv } from '../util/index.js'
import type { HostedRun, RunHost } from './hosted-run.js'
import { asLocal } from './local-executor.js'
import { localFloor } from './local-floor.js'
import { runCore } from './run.js'
import { setRunSalt } from './task-hash.js'

export interface HostRunOptions extends Omit<RunHost, 'floor' | 'led' | 'onSpawn' | 'serve'> {
  readonly cwd: string
  /** What the leader was asked to run. */
  readonly tasks: readonly string[]
  readonly forwardArgs?: readonly string[] | undefined
  readonly excludeDependencies?: 'all' | readonly string[] | undefined
  readonly cache?: CachePolicy | undefined
  readonly timeout?: number | undefined
  readonly env: LeadEnv
  /** `LedRequest.salt`. */
  readonly salt: string
  /** Hears vx's own lines about no one task. */
  readonly log: Logger
  readonly signal?: AbortSignal
  readonly serve: (run: HostedRun) => Promise<void>
  /** A task's command is over: its files are still to be looked at and saved. */
  readonly onRan?: (taskId: string, result: ExecuteResult) => void
  readonly onSpawn?: (taskId: string, pid: number) => void
  /** Hears each server's pid as it spawns, and `undefined` as it stops. */
  readonly onServer?: (taskId: string, pid: number | undefined) => void
}

/** Joins the run another machine leads, until `serve` resolves. */
export async function hostRun(opts: HostRunOptions): Promise<void> {
  const floor = localFloor([], opts.onServer)
  setLeadEnv(opts.env)
  setRunSalt(opts.salt)
  try {
    await runCore({
      cwd: opts.cwd,
      tasks: opts.tasks,
      log: opts.log,
      handleSignals: false,
      footer: false,
      ...(opts.forwardArgs === undefined ? {} : { forwardArgs: opts.forwardArgs }),
      ...(opts.excludeDependencies === undefined
        ? {}
        : { excludeDependencies: opts.excludeDependencies }),
      ...(opts.cache === undefined ? {} : { cache: opts.cache }),
      ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      handoff: {
        host: {
          facts: opts.facts,
          // The run holds this task's children only through its signal: the floor ends them.
          floor: asLocal({
            name: 'local',
            capabilities: { servers: true, sandbox: true, runtime: true },
            execute: async ({ liveChildren: _children, ...req }) => {
              const result = await floor.execute(req)
              opts.onRan?.(req.taskId, result)
              return result
            },
          }),
          led: new Map(),
          ...(opts.onSpawn === undefined ? {} : { onSpawn: opts.onSpawn }),
          serve: (run) => opts.serve({ ...run, stop: (id) => floor.stop(id) }),
        },
      },
    })
  } finally {
    setLeadEnv(undefined)
    await floor.close()
  }
}
