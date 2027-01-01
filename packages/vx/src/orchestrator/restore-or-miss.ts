// A hit restored, or its task run after all where its artifact is gone.

import path from 'node:path'
import {
  ArtifactVanishedError,
  type CacheEntry,
  committedFiles,
  type TaskInputComponent,
} from '../cache/index.js'
import { RestoreFailed, type TaskOutcome } from '../graph/index.js'
import { WORKSPACE_OUTPUT_PREFIX } from '../memo/index.js'
import { warnOf } from '../report/index.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs } from './execute-task.js'
import { restoreHit } from './hit-restore.js'
import { describeTaskInputs } from './task-hash.js'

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
  failed?: TaskOutcome,
  arriving = false,
  ranSinceMs?: number,
): Promise<TaskOutcome | null> {
  const describing = performance.now()
  const inputs = hit.source === 'remote' ? await remoteHitInputs(args, hash, hit) : undefined
  // The re-derivation is not the restore's time.
  const opStart = cacheOpStart + (performance.now() - describing)
  try {
    const restored = await restoreHit({
      args,
      hash,
      hit,
      cacheOpStart: opStart,
      taskStartNs,
      ...(failed !== undefined ? { failed } : {}),
      arriving,
      ...(ranSinceMs === undefined ? {} : { ranSinceMs }),
    })
    if (inputs !== undefined) recordHitInputs(args, hash, inputs)
    return restored
  } catch (err) {
    if (!(err instanceof ArtifactVanishedError)) throw new RestoreFailed(err)
    // It ran already: what keeps its files from here is the run's to say.
    if (arriving) throw new Error(err.message, { cause: err })
    warnOf(args.log)(`[vx] ${args.node.id}: ${err.message} — running it`)
    return null
  }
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
  const { workspaceRoot } = args.run
  const own = committedFiles(git, projectDir)
  const root = committedFiles(git, workspaceRoot)
  return hit.outputFiles.some((rel) =>
    rel.startsWith(WORKSPACE_OUTPUT_PREFIX)
      ? root(path.join(workspaceRoot, rel.slice(WORKSPACE_OUTPUT_PREFIX.length)))
      : own(path.join(projectDir, rel)),
  )
}
