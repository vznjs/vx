// What the dependants of an uncached task fold. Its key names its inputs and
// vouches for no output: it ran again, and may have written something else. So
// where it declares outputs, the files it left speak for it.

import path from 'node:path'
import type { TaskInputComponent } from '../cache/index.js'
import { idOfTask, standInsOf } from '../graph/index.js'
import { VERSION } from '../version.js'
import type { ExecuteArgs } from './execute-task.js'
import { outputsLeft } from './run-report.js'
import { hashTaskConfig, isKeyless } from './task-hash.js'
import { filterUpstreamHashes } from './upstream.js'

/**
 * `TaskOutcome.made` of a task that just ran under key `hash`: the files its
 * outputs match now, over that key. One with no `inputs` has a key of this run
 * alone; what its dependencies fold stands in.
 */
export async function madeKey(
  args: Pick<ExecuteArgs, 'node' | 'upstream' | 'nestedProjectDirs' | 'outputNestedDirs'> & {
    readonly run: Pick<ExecuteArgs['run'], 'workspaceRoot' | 'cache' | 'hashCache'>
  },
  hash: string,
  rows?: TaskInputComponent[],
): Promise<string> {
  const { node, run } = args
  const { workspaceRoot } = run
  const nested = args.outputNestedDirs ?? args.nestedProjectDirs
  const files = (await outputsLeft(node, workspaceRoot, nested)).map((f) =>
    path.join(workspaceRoot, f),
  )
  const folded: [id: string, hash: string][] = isKeyless(node.config)
    ? filterUpstreamHashes(args.upstream, undefined, node.projectName, node.id, standInsOf(node))
    : [[idOfTask(node), hash]]
  return run.cache.key({
    taskId: idOfTask(node),
    vxVersion: VERSION,
    taskConfigHash: hashTaskConfig(node.config, run.hashCache),
    envValues: [],
    inputFiles: files,
    workspaceRoot,
    upstreamHashes: folded.map(([, h]) => h),
    upstreamIds: new Map(folded.map(([id, h]) => [h, id])),
    ...(rows === undefined ? {} : { captureInto: rows }),
  })
}
