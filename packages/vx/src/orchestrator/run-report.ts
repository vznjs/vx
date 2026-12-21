// The report every plugin's teardown reads, and the run's own bytes kept in a
// remote that takes its writes: a failed task's log and the files its outputs
// left (`cache.upload.failures`), and the log of a task that saved no entry, on
// every run. Each task's bytes leave when it ends, off its path, like its
// entry's upload; the run only waits for them where it waits for every upload,
// and the footer counts them as the task's remote traffic.

import {
  type RemoteTraffic,
  packRunOutputs,
  resolveOutputTree,
  resolveWorkspaceOutputTree,
  runEntryName,
} from '../cache/index.js'
import type { CiContext } from './run-context.js'
import { isGroupTask, isKeyFailed, type TaskNode, type TaskOutcome } from '../graph/index.js'
import { relPosix } from '../util/index.js'
import { decodeOutputLog } from './output-log.js'
import { freezeDeep } from './read-only.js'
import type { RunReport, RunReportTask } from './plugin.js'

/** Stores one run entry; resolves whether a remote kept it. */
export type KeepRunEntry = (name: string, body: Blob) => Promise<boolean>

export interface RunKeeperArgs {
  readonly runId: string
  readonly workspaceRoot: string
  /** Where each project's outputs stop (prepare.ts `outputWallsOf`). */
  readonly nestedDirsByProject: ReadonlyMap<string, string[]>
  readonly keep: KeepRunEntry
  /** Whether a failed task's log and outputs are kept (`cache.upload.failures`). */
  readonly failures: boolean
  /** The footer's remote traffic: each kept task counts under its id. */
  readonly traffic: RemoteTraffic
}

/** Whether a run on CI or off it keeps failures, by `cache.upload.failures` (default `'ci'`). */
export function keepsFailures(where: unknown, ci: boolean): boolean {
  const at = where ?? 'ci'
  return at === 'always' || (at === 'ci') === ci
}

/** Concurrent run-entry writes; more queue. */
const KEEP_CONCURRENCY = 8

/**
 * The files `node`'s declared outputs match on disk now, workspace-relative and
 * sorted; with `emptyDirs`, the empty folders they match too, as an entry lists.
 */
export async function outputsLeft(
  node: TaskNode,
  workspaceRoot: string,
  nestedProjectDirs: string[],
  emptyDirs = false,
): Promise<string[]> {
  const declared = node.config.outputs
  if (declared === undefined) return []
  const [own, ws] = await Promise.all([
    resolveOutputTree({ projectDir: node.projectDir, outputs: declared.files, nestedProjectDirs }),
    resolveWorkspaceOutputTree({ workspaceRoot, outputs: declared.workspaceFiles ?? [] }),
  ])
  const left = [own, ws].flatMap((t) => (emptyDirs ? [...t.files, ...t.emptyDirs] : t.files))
  return [...new Set(left.map((p) => relPosix(workspaceRoot, p)))].sort()
}

/** Keeps each task's run bytes as it ends, and names them in the run's report. */
export class RunKeeper {
  private readonly kept = new Map<string, { log?: string; outputs?: string }>()
  private readonly queue: (() => Promise<void>)[] = []
  private readonly pending = new Set<Promise<void>>()
  private active = 0
  private stopped = false
  /** Packed outputs not yet sent; a stopped run removes them. */
  private readonly spools = new Set<() => Promise<void>>()

  constructor(private readonly args: RunKeeperArgs) {}

  /** A task ended: queue what of it the run keeps. */
  taskDone(o: TaskOutcome): void {
    if (this.stopped || isGroupTask(o.node)) return
    const { runId, workspaceRoot } = this.args
    const id = o.node.id
    const slot = (): { log?: string; outputs?: string } => {
      let s = this.kept.get(id)
      if (s === undefined) this.kept.set(id, (s = {}))
      return s
    }
    const runLog = o.runLog
    if (runLog !== undefined) {
      const text = decodeOutputLog(runLog)
        .map((c) => c.text)
        .join('')
      if (text.length > 0) {
        const name = runEntryName(runId, id, 'log')
        const body = new Blob([text])
        this.enqueue(id, async () => {
          if (!(await this.args.keep(name, body))) return false
          slot().log = name
          return true
        })
      }
    }
    if (this.args.failures && o.status === 'failed' && o.placement?.where === undefined) {
      // Read now: a later task may write where this one's outputs lie.
      const packed = outputsLeft(
        o.node,
        workspaceRoot,
        this.args.nestedDirsByProject.get(o.node.projectName) ?? [],
      )
        .then((paths) => packRunOutputs(workspaceRoot, paths))
        .then(async (out) => {
          if (out === null || !this.stopped) {
            if (out !== null) this.spools.add(out.release)
            return out
          }
          await out.release()
          return null
        })
      const name = runEntryName(runId, id, 'outputs')
      this.enqueue(id, async () => {
        const out = await packed
        if (out === null) return false
        try {
          if (!(await this.args.keep(name, out.body))) return false
        } finally {
          this.spools.delete(out.release)
          await out.release()
        }
        slot().outputs = name
        return true
      })
    }
  }

  /** Resolves once every queued write has settled, or the run was stopped. */
  async settled(): Promise<void> {
    while (!this.stopped && this.pending.size > 0) await Promise.all(this.pending)
  }

  /** A stopped run starts no more writes and stops waiting on those in flight. */
  stop(): void {
    this.stopped = true
    this.queue.length = 0
    for (const release of this.spools) void release()
    this.spools.clear()
  }

  /** What was kept of each task, by id, for `reportOf`. */
  keptOf(id: string): { log?: string; outputs?: string } | undefined {
    return this.kept.get(id)
  }

  /** Queue `job`, which writes `id`'s bytes; a write that lands counts as `id`'s upload. */
  private enqueue(id: string, job: () => Promise<boolean>): void {
    let done!: () => void
    const p = new Promise<void>((resolve) => (done = resolve))
    this.pending.add(p)
    const { traffic } = this.args
    let key = traffic.keys.get(id)
    if (key === undefined)
      traffic.keys.set(id, (key = { uploading: 0, landed: false, failures: [] }))
    const counted = key
    counted.uploading++
    traffic.inFlight++
    this.queue.push(async () => {
      try {
        if (!this.stopped && (await job())) counted.landed = true
      } catch {
        // a record, never the run's verdict
      } finally {
        counted.uploading--
        traffic.inFlight--
        if (counted.uploading === 0 && !counted.landed && counted.failures.length === 0)
          traffic.keys.delete(id)
        this.pending.delete(p)
        done()
      }
    })
    this.pump()
  }

  private pump(): void {
    while (this.active < KEEP_CONCURRENCY && this.queue.length > 0) {
      const job = this.queue.shift()!
      this.active++
      void job().finally(() => {
        this.active--
        this.pump()
      })
    }
  }
}

/**
 * `reportOf`, frozen, its tasks built on their first read: vx-history's
 * teardown reads none, and building and freezing them cost a cold 8,002-task
 * run ~10 ms at its end.
 */
export function frozenReport(
  final: readonly TaskOutcome[],
  run: { runId: string; commit: string | null; ciRun: CiContext; ok: boolean },
  keeper: RunKeeper | undefined,
): RunReport {
  let tasks: RunReport['tasks'] | undefined
  const report = { runId: run.runId, commit: run.commit, ciRun: freezeDeep(run.ciRun), ok: run.ok }
  Object.defineProperty(report, 'tasks', {
    enumerable: true,
    get: () => (tasks ??= freezeDeep(reportOf(final, run, keeper).tasks)),
  })
  return Object.freeze(report) as RunReport
}

/** The report: every task, with the names of what `keeper` kept of it. */
function reportOf(
  final: readonly TaskOutcome[],
  run: { runId: string; commit: string | null; ciRun: CiContext; ok: boolean },
  keeper: RunKeeper | undefined,
): RunReport {
  const tasks: RunReportTask[] = []
  for (const o of final) {
    if (isGroupTask(o.node) && !isKeyFailed(o)) continue
    const kept = keeper?.keptOf(o.node.id)
    tasks.push({
      id: o.node.id,
      status: o.status,
      durationMs: Math.round(o.durationMs),
      ...(o.hash !== undefined ? { key: o.hash } : {}),
      ...(kept?.log !== undefined ? { log: kept.log } : {}),
      ...(kept?.outputs !== undefined ? { outputs: kept.outputs } : {}),
    })
  }
  return { runId: run.runId, commit: run.commit, ciRun: run.ciRun, ok: run.ok, tasks }
}
