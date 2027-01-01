// `vx watch` runs a task again only when the change can reach it. A cached
// task had that from its key: a hit. An uncached one (no entry to hit) and a
// cached one that failed (nothing saved) ran on every cycle, whatever the
// edit: editing the app re-ran the uncached generator it builds on
// (turborepo#13347), and an edit to one project re-ran another's failing
// lint. The loop hands each cycle the last result of such a task in this
// watch (`RunHandoff.kept`), and the task keeps it when its key is the one
// it ran under and no path in its project changed since (the loop leaves
// those out): the same inputs, the same command, the same files on disk.

import {
  isGroupTask,
  isKeyFailed,
  outputsFailedOf,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import { lstatOrAbsent } from '../util/index.js'
import { missingOutputs } from './attempt-outputs.js'
import { resolveUnsaved } from './miss-save.js'
import { decodeOutputLog } from './output-log.js'
import type { ExecuteArgs } from './execute-task.js'
import { keyBlind } from './persistent.js'
import { isKeyless } from './task-hash.js'
import type { TaskPolicy } from './task-policy.js'
import { expandGroupUpstream } from './upstream.js'

const unsaved = new WeakSet<TaskOutcome>()

/** Mark a pass the run's cache policy saves nowhere on this machine: no later cycle hits it. */
export function noteUnsavedPass(o: TaskOutcome): void {
  unsaved.add(o)
}

/**
 * Whether a cycle's outcome may stand for the next cycles while its key
 * holds: a pass that saved no entry, or a command's failure. Not a result
 * its key does not vouch for (moved, keyless or tainted inputs), a timeout
 * or a proven flake (the next run may differ), nor one vx's own step failed.
 */
export function keepsOutcome(o: TaskOutcome): boolean {
  const { node } = o
  if (isGroupTask(node) || node.config.exec?.persistent !== undefined) return false
  const outrun = o.serverOutrun === true
  if (
    o.hash === undefined ||
    isKeyless(node.config) ||
    (o.taintedBy !== undefined && !outrun) ||
    o.attempts?.flaky !== undefined
  )
    return false
  const c = o.cache
  if (c?.unkeyed === true || c?.keylessBy !== undefined || c?.driftedInput !== undefined)
    return false
  if (o.status === 'success')
    return node.config.cache !== true || c?.off === true || unsaved.has(o) || outrun
  return (
    o.status === 'failed' &&
    o.timedOut !== true &&
    o.inputMoved === undefined &&
    o.restoreFailed !== true &&
    o.executorFailed !== true &&
    o.sandbox === undefined &&
    !isKeyFailed(o) &&
    outputsFailedOf(o) === undefined
  )
}

/** A cached pass not saved only because the server it met is older than its key: its key alone says when it runs. */
export function keptByKey(o: TaskOutcome): boolean {
  return o.serverOutrun === true && o.status === 'success' && o.node.config.cache === true
}

/**
 * A dependency ran its command this cycle: an uncached one may have rewritten
 * what its dependant reads under the same key (a key folds input keys, never
 * outputs), so nothing built on it is kept. Nor on a server left up whose key
 * sees no edit to what it serves.
 */
function ranHere(o: TaskOutcome): boolean {
  return (
    (o.status === 'success' || o.status === 'failed') &&
    (o.cache?.kept !== true || (o.node.config.exec?.persistent !== undefined && keyBlind(o.node)))
  )
}

/** Each file a pass left under its outputs, with its stamp, by the node that ran. */
const left = new WeakMap<TaskNode, ReadonlyMap<string, string>>()

function stampOf(abs: string): string {
  const s = lstatOrAbsent(abs)
  return s === undefined ? '' : `${s.ino} ${s.size} ${s.mtimeMs} ${s.ctimeMs}`
}

/** Remember the output `files` (absolute) `node` leaves, as its command ended. */
export function noteLeft(node: TaskNode, files: readonly string[]): void {
  left.set(node, new Map(files.map((f) => [f, stampOf(f)])))
}

/**
 * Whether the outputs `from`'s pass left are the ones on disk. One edited or
 * deleted since is not that result, though the key is the same: a dependant
 * built over it was saved. With none noted (they stayed on another machine)
 * they are not. One that shares
 * them with another task runs again.
 */
async function leftHeld(args: ExecuteArgs, policy: TaskPolicy, from: TaskNode): Promise<boolean> {
  const was = left.get(from)
  if (was === undefined) return false
  if (args.node.sharesOutputs !== undefined) return false
  const now = await resolveUnsaved({
    node: args.node,
    workspaceRoot: args.run.workspaceRoot,
    nestedProjectDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
    outputs: policy.outputs,
    wsOutputs: policy.wsOutputs,
  })
  const files = [...now.outputFiles, ...now.wsOutputFiles]
  return files.length === was.size && files.every((f) => was.get(f) === stampOf(f))
}

const stood = new WeakMap<TaskOutcome, number>()

/** The cycle that left `o` has ended: its outputs are on disk as it left them. */
export function noteStood(o: TaskOutcome): void {
  stood.set(o, Date.now())
}

/** Whether an output of `args`'s task was written since the cycle that left `last` ended: another run's files. */
async function writtenSince(
  args: ExecuteArgs,
  policy: TaskPolicy,
  last: TaskOutcome,
): Promise<boolean> {
  const at = stood.get(last)
  if (at === undefined || policy.outputs.length + policy.wsOutputs.length === 0) return false
  const now = await resolveUnsaved({
    node: args.node,
    workspaceRoot: args.run.workspaceRoot,
    nestedProjectDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
    outputs: policy.outputs,
    wsOutputs: policy.wsOutputs,
  })
  return [...now.outputFiles, ...now.wsOutputFiles].some(
    (f) => (lstatOrAbsent(f)?.ctimeMs ?? 0) > at,
  )
}

/** The task's kept result from an earlier cycle when its key is the same, else undefined: it runs. */
export async function keptOutcome(
  args: ExecuteArgs,
  policy: TaskPolicy,
  hash: string,
  startNs: bigint,
): Promise<TaskOutcome | undefined> {
  const last = args.run.kept?.get(args.node.id)
  if (last === undefined || last.hash !== hash) return undefined
  let upstream = expandGroupUpstream(args.upstream)
  if (keptByKey(last)) {
    // Saved, it would be a hit whatever uncached task ran again below it. Not
    // once the server it met is replaced, nor when a cached one below it ran.
    if (args.taintedUpstream !== true) return undefined
    upstream = upstream.filter(
      ({ node: { config } }) => config.cache === true || config.exec?.persistent !== undefined,
    )
  }
  if (upstream.some(ranHere)) return undefined
  // A pass whose outputs were deleted since is not the same files on disk:
  // kept, it left them gone and its dependant read nothing.
  if (last.status === 'success' && policy.outputs.length + policy.wsOutputs.length > 0) {
    if (args.noDependants === true) {
      if (outputsGone(args, policy) || (await writtenSince(args, policy, last))) return undefined
    } else {
      if (!(await leftHeld(args, policy, last.node))) return undefined
      left.set(args.node, left.get(last.node)!)
    }
  }
  if (last.status === 'failed' && (await writtenSince(args, policy, last))) return undefined
  const timing = { startNs, endNs: startNs }
  const cache = { ...last.cache, kept: true as const }
  if (last.status === 'failed') {
    // Its frame is drawn from what the task printed: a kept failure printed
    // nothing, and the cycle showed `failed` with no reason under it.
    if (last.failedOutput !== undefined)
      for (const c of decodeOutputLog(last.failedOutput))
        if (c.err) args.log.taskStderr(args.node, c.text)
        else args.log.taskStdout(args.node, c.text)
    return {
      node: args.node,
      status: 'failed',
      exitCode: last.exitCode,
      durationMs: 0,
      hash,
      timing,
      cache,
      ...(last.failedOutput !== undefined ? { failedOutput: last.failedOutput } : {}),
    }
  }
  const made = last.made === undefined ? {} : { made: last.made }
  return {
    node: args.node,
    status: 'success',
    exitCode: 0,
    durationMs: 0,
    hash,
    ...made,
    timing,
    cache,
  }
}

function outputsGone(args: ExecuteArgs, policy: TaskPolicy): boolean {
  if (policy.deferred || args.executor.capabilities?.remote === true) return false
  const nested = args.outputNestedDirs ?? args.nestedProjectDirs
  return (
    missingOutputs([
      { base: args.node.projectDir, globs: policy.outputs, nestedDirs: nested },
      { base: args.run.workspaceRoot, globs: policy.wsOutputs, nestedDirs: [], scope: 'workspace' },
    ]).length > 0
  )
}
