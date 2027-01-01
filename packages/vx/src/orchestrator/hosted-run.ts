// A run another machine leads (`@vzn/vx-dte`'s worker). It is an ordinary run
// of this checkout: the same graph, the same keys from the files that lie
// here, the same clear, command, checks and save. Only the scheduler is not
// here: the leader says which task to run next, and under which entry lie the
// files of the tasks it depends on that ran elsewhere.

import path from 'node:path'
import { type CacheLayer } from '../cache/index.js'
import {
  BoundedCapture,
  type CapturedChunk,
  type ExecuteResult,
  type KeyFact,
  type SettledElsewhere,
  type TaskExecutor,
} from '../exec/index.js'
import {
  isCacheHit,
  isGroupTask,
  isPassStatus,
  type ScheduleOptions,
  type TaskNode,
  type TaskOutcome,
  thrownLine,
  thrownOutcome,
} from '../graph/index.js'
import type { Logger } from '../report/index.js'
import { asLeadPrints, restorableOutput, secretMask, UserError } from '../util/index.js'
import { OtherKey } from './cached-task.js'
import { fsClockNow, runClockDir } from '../memo/index.js'
import type { ExecuteArgs, LedTask } from './execute-task.js'
import { reachedFolders, wholeTreeOf } from './miss-save.js'
import { type HeldOutputs, holdOutputs } from './outputs-held.js'
import { decodeOutputLog, maskedOutputLog } from './output-log.js'
import { changedSince, layEntry, settledFacts, watchCommitted } from './settled-elsewhere.js'
import type { SaveSettler } from './settle-unswept.js'
import { taskEnv } from './task-process.js'
import { type CacheFacts, taskArtifacts, type TaskArtifacts } from './task-artifacts.js'

/** How a run is led from elsewhere (`RunHandoff.host`). */
export interface RunHost {
  /** What the leader's cache is read under. */
  readonly facts: () => CacheFacts | undefined
  /** Runs each command here, and the servers it needs. */
  readonly floor: TaskExecutor
  /** The tasks it sent here, while they run. */
  readonly led: Map<string, LedTask>
  /** Each pid a task spawns. */
  readonly onSpawn?: (taskId: string, pid: number) => void
  /** Called once the run is ready; the run ends when it resolves. */
  readonly serve: (run: Omit<HostedRun, 'stop'>) => Promise<void>
}

/** A task the leader wants run here. */
export interface LedOrder {
  /** Its key there; absent while it has none to hold this machine to. */
  readonly key?: string
  /** Nothing it leaves is saved under its key. */
  readonly unsaved?: boolean
  /** No remote held its key when the leader asked: its upload asks none first. */
  readonly absent?: boolean
  /** Its key is this machine's own, which the leader never looked for: a cached result answers it. */
  readonly reads?: boolean
  /** It may run again if it fails: a failed try leaves its outputs as it found them. */
  readonly again?: boolean
  /** Stops it alone. */
  readonly stop?: AbortSignal
}

/** What came of a task run here. */
export interface RanHere {
  /** Its outcome, for the leader (`ExecuteResult.settled`). */
  readonly settled: SettledElsewhere
  /** Its key here. */
  readonly key?: string
  /** It saved its files and output under `key`. */
  readonly saved: boolean
  /** Its output and vx's lines in it, as they were written. */
  readonly output: readonly CapturedChunk[]
  /** Its command's own result: none when it never ran. */
  readonly result?: ExecuteResult
}

/** A task whose key here is not the leader's: not run. */
export interface OtherFacts {
  readonly key: string
  /** What this machine derived it from, for `ExecuteRequest.keyDiffers`. */
  readonly facts: readonly KeyFact[]
}

/** A task that ended on another machine, or needs no machine, as the leader knows it. */
export interface EndedElsewhere {
  /** Its key. */
  readonly key?: string
  /** `TaskOutcome.made`. */
  readonly made?: string
  /** The cache entry its files lie under; absent when it left none to lay. */
  readonly entry?: string
  /** The one build of `entry` the run uses, where it holds several. */
  readonly copy?: string
  /** `SettledElsewhere.gone`. */
  readonly gone?: readonly string[]
  /** Its files are not what its key names: nothing built on them is saved. */
  readonly unkeyed?: boolean
}

export interface HostedRun {
  readonly nodes: ReadonlyMap<string, TaskNode>
  readonly artifacts: TaskArtifacts
  /**
   * Takes the outcome of a task that did not run here, its files laid as a hit
   * lays them, once `after` is done: an entry laid over another's comes
   * second. False when no cache holds its entry.
   */
  ended(id: string, how: EndedElsewhere, after?: Promise<unknown>): Promise<boolean>
  /**
   * Runs task `id` over what its dependencies left here, and saves it under
   * its key if it may be. Not run where its key here is not the leader's.
   */
  run(id: string, order?: LedOrder): Promise<RanHere | OtherFacts>
  /**
   * Keeps what task `id` left here as entry `as`, its files too if `files`: one
   * that is not saved under its key, for the leader alone to read. Its output,
   * as the entry holds it.
   */
  keep(id: string, as: string, ran: RanHere, files: boolean): Promise<readonly CapturedChunk[]>
  /** Stops server `id` if a task here started it. */
  stop(id: string): Promise<void>
}

/** The run's half: what `runGraph` does for a run that schedules itself. */
export async function serveHosted(
  host: RunHost,
  graph: ScheduleOptions,
  run: {
    readonly argsOf: (node: TaskNode, upstream: TaskOutcome[]) => ExecuteArgs
    readonly cache: CacheLayer
    readonly settler: SaveSettler
    readonly workspaceRoot: string
  },
): Promise<Map<string, TaskOutcome>> {
  const { nodes } = graph
  const outcomes = new Map<string, TaskOutcome>()
  // Groups run nothing: each is settled from its members when a task needs it.
  const groups = new Map<string, TaskOutcome>()
  const nodeOf = (id: string): TaskNode => {
    const node = nodes.get(id)
    if (node === undefined)
      throw new Error(
        `${id} is no task of this checkout's run: its projects.lock differs from the leading machine's`,
      )
    return node
  }
  const finish = (o: TaskOutcome): TaskOutcome => {
    outcomes.set(o.node.id, o)
    groups.clear()
    graph.onFinish?.(o)
    return o
  }
  const upstreamOf = async (node: TaskNode): Promise<TaskOutcome[]> => {
    const up: TaskOutcome[] = []
    for (const id of node.deps) {
      const known = outcomes.get(id) ?? groups.get(id)
      up.push(known ?? (await settleGroup(nodeOf(id), node.id)))
    }
    return up
  }
  const settleGroup = async (node: TaskNode, by: string): Promise<TaskOutcome> => {
    // A server: it starts beside the command that needs it.
    if (!isGroupTask(node) && node.config.exec?.persistent === undefined)
      throw new Error(`${by} was sent without the outcome of ${node.id}`)
    const upstream = await upstreamOf(node)
    const o = graph.settleNow?.(node, upstream)?.() ?? (await graph.execute(node, upstream))
    groups.set(node.id, o)
    graph.onFinish?.(o)
    return o
  }
  /** The tasks some cached task waits for, directly or not. */
  const underCached = new Set<string>()
  const walk = [...nodes.values()].flatMap((n) => (n.config.cache === true ? n.deps : []))
  while (walk.length > 0) {
    const id = walk.pop()!
    if (underCached.has(id)) continue
    underCached.add(id)
    walk.push(...(nodes.get(id)?.deps ?? []))
  }
  /** Files git has that `changedSince` found gone. */
  const missing = new Set<string>()
  const envOf = (node: TaskNode) => taskEnv(node, node.config.exec!, run.workspaceRoot)
  const masked = (node: TaskNode, output: readonly CapturedChunk[]): readonly CapturedChunk[] => {
    const mask = secretMask([process.env, envOf(node)], node.config.exec?.env?.secret)
    return mask === null ? output : decodeOutputLog(maskedOutputLog(output, mask))
  }
  const artifacts = taskArtifacts(run.cache, run.workspaceRoot)
  await host.serve({
    nodes,
    artifacts,
    async keep(id, as, ran, withFiles) {
      const node = nodeOf(id)
      const { files = [], workspaceFiles = [] } = withFiles ? (node.config.outputs ?? {}) : {}
      const nestedProjectDirs = run.argsOf(node, []).nestedProjectDirs
      const [reached] = [
        ...leftOut({ base: node.projectDir, globs: files, nestedDirs: nestedProjectDirs }),
        ...leftOut({
          base: run.workspaceRoot,
          globs: workspaceFiles,
          nestedDirs: [],
          scope: 'workspace',
        }),
      ]
      if (reached !== undefined)
        throw new UserError(
          `outputs ${reached.glob} reach the folder ${reached.folder}, which a wildcard saves only while empty, and ` +
            `${reached.file} is in it: it would not come back from this worker. Write ${wholeTreeOf(reached.glob, reached.folder)}`,
        )
      const { result } = ran
      const secret = node.config.exec?.env?.secret
      const kept = await artifacts.save(
        as,
        {
          id,
          projectDir: node.projectDir,
          command: node.config.exec?.command ?? '',
          outputs: { files, workspaceFiles },
          nestedProjectDirs,
          foreign: result?.foreignOutputs,
        },
        {
          output: ran.output,
          durationMs: result?.durationMs ?? 0,
          ...(result?.cpuMs === undefined ? {} : { cpuMs: result.cpuMs }),
          ...(result?.peakRssBytes === undefined ? {} : { peakRssBytes: result.peakRssBytes }),
          env: envOf(node),
          ...(secret === undefined ? {} : { secret }),
          // The run's own key: no remote can hold it yet.
          absent: true,
        },
      )
      run.settler.kept(as)
      return kept ?? ran.output
    },
    async ended(id, { key, made, entry, unkeyed, ...laying }, after) {
      const node = nodeOf(id)
      let o: TaskOutcome
      let args: ExecuteArgs
      for (const f of laying.gone ?? []) missing.add(f)
      if (entry === undefined) {
        await after
        o = { node, status: 'success', exitCode: 0, durationMs: 0 }
        args = run.argsOf(node, await upstreamOf(node))
      } else {
        const laid = await layEntry(node, run.cache, entry, laying, async () => {
          await after
          return (args = run.argsOf(node, await upstreamOf(node)))
        })
        if (laid === null) return false
        o = laid
      }
      // Its inputs are held to from here on, as a hit's: what is built over one that changes names other bytes.
      if (args!.upfrontKey === undefined) args!.run.keyedTasks?.keyedNow(args!)
      if (key === undefined) delete o.hash
      else o.hash = key
      if (made !== undefined) o.made = made
      if (entry !== undefined && entry !== key) (o.cache ??= {}).entry = entry
      if (unkeyed === true) (o.cache ??= {}).unkeyed = true
      finish(o)
      return true
    },
    async run(id, { key, unsaved, absent, reads, again, stop } = {}) {
      const node = nodeOf(id)
      const upstream = await upstreamOf(node)
      const over = graph.signal ?? new AbortController().signal
      const heard = taskLog()
      const led: LedTask = {
        stop: stop === undefined ? over : AbortSignal.any([over, stop]),
        log: heard.log,
        ...(key === undefined ? {} : { expects: key }),
        ...(unsaved === true ? { unsaved } : {}),
        ...(absent === true ? { absent } : {}),
        ...(reads === true ? { reads } : {}),
      }
      host.led.set(id, led)
      graph.onStart?.(node)
      const args = run.argsOf(node, upstream)
      const goneSince = watchCommitted(args)
      let held: HeldOutputs | undefined
      const fromMs = fsClockNow(runClockDir(args.run.cacheDir, run.workspaceRoot))
      let o: TaskOutcome
      try {
        if (again === true) held = await holdOutputs(args)
        o = await graph.execute(node, upstream)
        o = (await graph.settledOf?.(o)) ?? o
      } catch (thrown) {
        if (thrown instanceof OtherKey) {
          held?.drop()
          return { key: thrown.key, facts: thrown.facts }
        }
        o = thrownOutcome(node, thrown, led.stop.aborted)
        if (o.status !== 'aborted') heard.log.taskStderr(node, thrownLine(id, thrown).line)
      } finally {
        host.led.delete(id)
      }
      // What a run asks at its end: the leader hands this result on now.
      if (isPassStatus(o.status) && !isCacheHit(o.status))
        await run.settler.judge(o, outcomes, heard.log)
      finish(o)
      const gone = goneSince()
      if (isPassStatus(o.status)) for (const f of gone) missing.add(f)
      else
        try {
          await held?.back()
        } catch (err) {
          // It put a link where its outputs lay: the next try is refused by name.
          if (!(err instanceof UserError)) throw err
        }
      held?.drop()
      const changed =
        node.config.cache !== true && isPassStatus(o.status) && underCached.has(id)
          ? await changedSince(args, fromMs, missing)
          : []
      const saved = o.hash !== undefined && (o.cache?.saved === true || isCacheHit(o.status))
      const copy = saved ? await run.cache.copyOf?.(o.hash!) : undefined
      return {
        settled: {
          facts: settledFacts(o),
          ...(saved ? { entry: o.hash! } : {}),
          ...(copy === undefined ? {} : { copy }),
          ...(gone.length === 0 ? {} : { gone }),
          ...(changed.length === 0 ? {} : { changed }),
          ...(heard.said.length === 0 ? {} : { said: heard.said.map(asLeadPrints) }),
        },
        ...(o.hash === undefined ? {} : { key: o.hash }),
        saved,
        output: masked(node, heard.output.chunks()),
        ...(led.result === undefined ? {} : { result: led.result }),
      }
    },
  })
  for (const [id, o] of groups) outcomes.set(id, o)
  return outcomes
}

/** What a one-level wildcard of `set` reached and an entry would leave out. */
function leftOut(set: Parameters<typeof reachedFolders>[0]): ReturnType<typeof reachedFolders> {
  const saved = restorableOutput(set.globs, set.scope)
  return reachedFolders(set, { has: (abs) => saved(path.relative(set.base, abs)) })
}

/** Keeps what one task prints, and what vx says of it, for the leader to show. */
function taskLog(): { log: Logger; output: BoundedCapture; said: string[] } {
  const output = new BoundedCapture()
  const said: string[] = []
  const say = (line: string): void => void said.push(line)
  return {
    output,
    said,
    log: {
      status: say,
      warn: say,
      taskStdout: (_node, text) => output.push(text),
      taskStderr: (_node, text) => output.push(text, true),
      taskComplete: () => {},
    },
  }
}
