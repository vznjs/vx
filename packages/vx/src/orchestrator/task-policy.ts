// What a cached task may do, decided once from its config, the run's cache
// policy and its upstream, before any key is taken or command run.

import type { ExecConfig, InputsConfig, InputStability } from '../config.js'
import { type CachePolicy, FULL_CACHE_POLICY } from '../cache/index.js'
import { standInsOf, type TaskOutcome } from '../graph/index.js'
import type { ExecuteArgs, RunContext } from './execute-task.js'
import { isKeyless, keepsOutputs } from './task-hash.js'
import { expandGroupUpstream, filterUpstreamHashes, keyedByOutputs } from './upstream.js'
import { taskTimeoutMs } from './task-process.js'

export interface TaskPolicy {
  readonly exec: ExecConfig
  readonly cache: CachePolicy
  /** `cache: true` in the task's config. */
  readonly cacheable: boolean
  /** `exec.remote: 'only'` placed remotely: this machine's disk is untouched. */
  readonly remoteOnly: boolean
  /** The task whose missing `inputs` leaves this key the run's alone (`isKeyless`). */
  readonly keylessBy: string | undefined
  /** A folded upstream that ran over inputs its key no longer describes. */
  readonly unkeyedUpstream: TaskOutcome | undefined
  /** Probe the cache before running. */
  readonly read: boolean
  /** A cached task's outputs are managed for the cache: a write axis is on. */
  readonly write: boolean
  /**
   * Clean the declared outputs before each attempt, cached or not and
   * whatever the cache policy: clearing is running, not caching (M
   * 2026-12-05, 2026-12-21). Only a remote-only task keeps this disk's.
   */
  readonly cleans: boolean
  /** A passing run is planned to be saved; the save gate decides after it. */
  readonly save: boolean
  /** `--cache-download` deferred this task: no save here. */
  readonly deferred: boolean
  readonly outputs: readonly string[]
  readonly wsOutputs: readonly string[]
  readonly forwardArgs: readonly string[]
  readonly timeout: number | undefined
  /** Whose `timeout` it is: the task's `exec.timeout`, else the run's. */
  readonly timeoutFromTask: boolean
  /** `outputs.clean: false`: the first attempt finds its last outputs. */
  readonly keepOutputs: boolean
  /** It does, and vx notes what its runs left there: never where tasks share outputs. */
  readonly remembers: boolean
  /** Its outputs are cleared before it runs, and no other task writes there. */
  readonly clearsAlone: boolean
  readonly sandboxed: boolean
  /** `retries` set by the task or the run, an explicit 0 included. */
  readonly retriesSet: boolean
  readonly maxAttempts: number
  /** A retry may follow the first attempt (configured, or a known flake's). */
  readonly retryCanFollow: boolean
  readonly stability: Required<InputStability>
  /** The request's `unsaved`: an executor's own record keeps nothing of it. */
  readonly unsaved: boolean
  /** The request's `refresh`: an executor's own record is not replayed. */
  readonly refresh: boolean
}

interface Verdict {
  keylessBy: string | undefined
  unkeyed: TaskOutcome | undefined
}

/** A group's verdict, once a run: each dependant walked every group below it, tasks times groups. */
let groupVerdicts = new WeakMap<TaskOutcome, Verdict>()

/** A task's outcome changed after it ended (a save that failed late): a group over it is looked through anew. */
export function forgetGroupVerdicts(): void {
  groupVerdicts = new WeakMap()
}

/** Whether nothing stands for what `node` made: no `inputs`, and no outputs its dependants fold. */
const leavesKeyless = (node: TaskOutcome['node']): boolean =>
  isKeyless(node.config) && !keyedByOutputs(node)

/** The first keyless and the first unkeyed task among `outcomes`, groups looked through. */
function verdictOf(outcomes: readonly TaskOutcome[]): Verdict {
  const sum = (members: readonly TaskOutcome[]): Verdict => {
    const v: Verdict = { keylessBy: undefined, unkeyed: undefined }
    for (const u of members) {
      const g = u.groupUpstream === undefined ? undefined : groupVerdicts.get(u)
      v.keylessBy ??=
        g !== undefined
          ? g.keylessBy
          : (u.cache?.keylessBy ?? (leavesKeyless(u.node) ? u.node.id : undefined))
      v.unkeyed ??= g !== undefined ? g.unkeyed : u.cache?.unkeyed === true ? u : undefined
    }
    return v
  }
  // Its own stack: a chain of groups may be 50,000 deep.
  const stack = outcomes.filter((u) => u.groupUpstream !== undefined && !groupVerdicts.has(u))
  while (stack.length > 0) {
    const u = stack.at(-1)!
    const open = groupVerdicts.has(u)
      ? []
      : u.groupUpstream!.filter((m) => m.groupUpstream !== undefined && !groupVerdicts.has(m))
    if (open.length > 0) {
      stack.push(...open)
      continue
    }
    if (!groupVerdicts.has(u)) groupVerdicts.set(u, sum(u.groupUpstream!))
    stack.pop()
  }
  return sum(outcomes)
}

/**
 * The task with no `inputs` that `node`'s key folds, itself included: such
 * a key is this run's alone. Also the upstream outcomes that key folds.
 */
export function keylessOf(
  node: ExecuteArgs['node'],
  upstream: ExecuteArgs['upstream'],
): {
  foldedTasks: () => TaskOutcome[]
  keylessBy: string | undefined
  unkeyed: TaskOutcome | undefined
} {
  const cfg = node.config
  const present = upstream.filter((u): u is TaskOutcome => u !== undefined)
  const folded = new Set(
    filterUpstreamHashes(
      present,
      cfg.inputs?.tasks,
      node.projectName,
      node.id,
      standInsOf(node),
    ).map(([id]) => id),
  )
  const chosen = present.filter((u) => folded.has(u.node.id))
  const first = verdictOf(chosen)
  return {
    foldedTasks: () => expandGroupUpstream(chosen),
    keylessBy: leavesKeyless(node) ? node.id : first.keylessBy,
    unkeyed: first.unkeyed,
  }
}

/**
 * What `args` runs under. Whether it reads and saves asks each task its key folds,
 * so that is judged on the first look and then stands: most callers ask of the outputs.
 */
export function taskPolicy(args: ExecuteArgs): TaskPolicy {
  const { node, upstream } = args
  const { cache } = args.run
  const cfg = node.config
  const exec = cfg.exec as ExecConfig // the dispatcher guarantees exec is present
  const cfgOut = cfg.outputs
  const policy = args.run.cachePolicy ?? FULL_CACHE_POLICY
  const cacheable = cfg.cache === true
  // A remote-only task never touches this machine's disk: restoring
  // node_modules onto a dev machine is what the field exists to prevent.
  const remoteOnly = args.remoteOnly === true
  let key: ReturnType<typeof keylessOf> | undefined
  const keyed = () => (key ??= keylessOf(node, upstream))
  const keyless = (): boolean => keyed().keylessBy !== undefined
  // Asked now, before the command: a yes marks the task for those that fold its key.
  const mayRead =
    // Sent here to run: the leader looked already, but for the key it knew.
    args.led === undefined ? policy.localRead || policy.remoteRead : args.led.reads === true
  const reads =
    mayRead &&
    args.run.keyedTasks?.keyedElsewhere(
      node,
      () => keyed().foldedTasks(),
      args.run.workspaceRoot,
    ) !== true
  const willRead = (): boolean => !remoteOnly && cacheable && !keyless() && reads
  const willWrite = !remoteOnly && cacheable && (policy.localWrite || policy.remoteWrite)
  // This key folds the key of an upstream that ran over moved inputs, while
  // the bytes on disk are not the ones that key names. With `a.txt` edited
  // while `gen` ran, `gen` withheld its save, `use` saved over the edit
  // under a key folding `gen`'s, and once `a.txt` was put back `use` hit
  // the edit's output. Only an upstream whose key this one folds: one read
  // by content (`tasks: []` and a file input) is judged by its bytes.
  const willSave = (): boolean =>
    willWrite &&
    args.taintedUpstream !== true &&
    keyed().unkeyed === undefined &&
    !keyless() &&
    args.belowNoop !== true
  // An executor's own record of executions is a remote store: a run whose
  // policy turns the remote's read or write off keeps it off that record
  // too. Only with a remote layer: a worker that shares this machine's
  // store (`@vzn/vx-dte`'s `docker()`) is no remote.
  const remoteOff = (axis: 'remoteRead' | 'remoteWrite'): boolean =>
    cache.hasRemote === true && !policy[axis]
  const keepOutputs = keepsOutputs(args.node, args.run.cleanOutputs)
  const retriesSet = exec.retries !== undefined || args.run.retries !== undefined
  const maxAttempts = args.run.hosted === true ? 1 : 1 + (exec.retries ?? args.run.retries ?? 0)
  return {
    exec,
    cache: policy,
    cacheable,
    remoteOnly,
    get keylessBy() {
      return keyed().keylessBy
    },
    get unkeyedUpstream() {
      return keyed().unkeyed
    },
    get read() {
      return willRead()
    },
    write: willWrite,
    cleans: !remoteOnly,
    get save() {
      return willSave()
    },
    deferred: args.download === 'deferred',
    outputs: cfgOut?.files ?? [],
    wsOutputs: cfgOut?.workspaceFiles ?? [],
    forwardArgs: node.requested ? (args.run.forwardArgs ?? []) : [],
    // `exec.timeout` beats `run.timeout` (flag, variable, workspace).
    timeout: taskTimeoutMs(exec) ?? args.run.timeout,
    timeoutFromTask: taskTimeoutMs(exec) !== undefined,
    // `outputs.clean: false` leaves the outputs to the first attempt's
    // command and saves whatever they hold after it: the user opted out of
    // the clean-tree guarantee.
    keepOutputs,
    remembers: keepOutputs && node.sharesOutputs === undefined,
    clearsAlone: !keepOutputs && node.sharesOutputs === undefined,
    sandboxed: exec.sandbox !== undefined,
    retriesSet,
    maxAttempts,
    get retryCanFollow() {
      return (
        maxAttempts > 1 ||
        (!retriesSet && cacheable && args.run.knownFlaky !== undefined && !keyless())
      )
    },
    stability: inputStabilityOf(cfg.inputs, args.run),
    get unsaved() {
      return cacheable && ((!remoteOnly && !willSave()) || remoteOff('remoteWrite'))
    },
    get refresh() {
      // A machine that takes the key itself may read under it, where this one may not.
      const there = args.executor.capabilities?.settles === true
      return cacheable && (!(there ? mayRead : reads) || remoteOff('remoteRead'))
    },
  }
}

/**
 * What a write to an input during the command means, each field highest
 * first: the env var (`layers.run`), the task's `inputs.stability`, the
 * workspace's, then `'immutable'` and `'error'`: by default any such write
 * fails the task, so nothing after it (a deploy) runs on a result built from
 * bytes no key names. The default is `'warn'` under `vx watch`, whose next
 * cycle builds it again, and for a task with no `inputs`, which names nothing
 * that could move.
 */
export function inputStabilityOf(
  inputs: InputsConfig | undefined,
  run: Pick<RunContext, 'inputStability' | 'watch'>,
): Required<InputStability> {
  const task = inputs?.stability
  const layers = run.inputStability
  return {
    strategy: layers?.run.strategy ?? task?.strategy ?? layers?.workspace?.strategy ?? 'immutable',
    severity:
      layers?.run.severity ??
      task?.severity ??
      layers?.workspace?.severity ??
      (run.watch === true || inputs === undefined ? 'warn' : 'error'),
  }
}
