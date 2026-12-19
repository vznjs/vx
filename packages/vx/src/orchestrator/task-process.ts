// What a task's process runs with (its env, its timeout) and what an
// undeclared write costs the run's memos. Shared by the one-shot path
// (execute-task.ts) and the server path (persistent-task.ts).

import path from 'node:path'
import type { ExecConfig } from '../config.js'
import type { GitFilesCache } from '../cache/index.js'
import {
  buildIsolatedEnv,
  VX_RUN_TASK_ENV,
  VX_RUN_WORKSPACE_ENV,
  type ServerSpec,
} from '../exec/index.js'
import type { TaskNode } from '../graph/index.js'
import { grantedWriteGlobs, toRealPath } from '../sandbox/index.js'
import { expandEnvNames, parseDuration, taskEnvSource } from '../util/index.js'

/**
 * Drop the run's facts about files a task may have written without declaring
 * them (`undeclaredWriteReach`): the project's git snapshot and its index OIDs.
 * The next reader re-enumerates the project (one `git ls-files`) and hashes its
 * files by content; the per-declaration file-list memos are keyed on the
 * snapshot array, so they miss with it. `ran`: the reach is the command's own
 * (its write grants bound it), not an input a check found moved.
 */
export function forgetUndeclaredWrites(
  node: TaskNode,
  gitFilesCache: GitFilesCache | undefined,
  reach: 'none' | 'project' | 'workspace',
  ran = false,
): void {
  if (gitFilesCache === undefined || reach === 'none') return
  if (reach === 'workspace') {
    gitFilesCache.clear()
    return
  }
  if (ran && writesOnlyIgnored(node, gitFilesCache)) return
  gitFilesCache.delete(node.projectDir)
  gitFilesCache.invalidateWorkspacePartition()
}

/**
 * Whether a sandbox lets the command write only in folders git ignores
 * whole, each named without a link (the sandbox binds a grant's real
 * path): no listing moves. `writeRoot` writes anywhere in the root.
 */
function writesOnlyIgnored(node: TaskNode, gitFilesCache: GitFilesCache): boolean {
  const sandbox = node.config.exec?.sandbox
  if (sandbox === undefined || sandbox.allow?.writeRoot === true) return false
  const granted = grantedWriteGlobs(node)
  if (granted === undefined || granted.length === 0) return false
  const dirs = granted.map((g) => g.slice(0, -'/**'.length))
  const real = toRealPath(node.projectDir)
  if (dirs.some((d) => toRealPath(path.join(node.projectDir, d)) !== path.join(real, d)))
    return false
  return gitFilesCache.writesOnlyIgnored(node.projectDir, dirs)
}

/** The two bin directories a task's PATH starts with: its own, then the root's (once when they coincide). */
export function taskBinDirs(node: TaskNode, workspaceRoot: string): string[] {
  const bins = [path.join(node.projectDir, 'node_modules', '.bin')]
  const rootBin = path.join(workspaceRoot, 'node_modules', '.bin')
  // Identical when the root is itself a project — dedupe rather than list it
  // twice, so PATH reads the same either way.
  if (rootBin !== bins[0]) bins.push(rootBin)
  return bins
}

/**
 * Build the child-process env for one task. Same arguments at every call site
 * (persistent + cached). Two `node_modules/.bin` directories are prepended to
 * PATH: the project's own, then the WORKSPACE ROOT's. Never a sibling
 * project's, and never an arbitrary ancestor — that is the project-isolation
 * rule, and the root is not a sibling.
 *
 * The root entry is where a monorepo's shared tooling actually lives: declare
 * `oxlint` once as a root devDependency and every member's `.bin` is empty of
 * it. Without the root on PATH such a task exits 127, which is what this
 * repo's own gate did the moment core stopped BEING the root and the two
 * paths stopped coinciding. It also removes a divergence that mattered more:
 * the REAPI executor already rebuilds both entries in the action's command,
 * so a task that resolved on a worker failed on the machine that submitted
 * it. npm/pnpm/yarn all put the ancestor chain on PATH for the same reason.
 */
export function taskEnv(
  node: TaskNode,
  step: ExecConfig,
  workspaceRoot: string,
): NodeJS.ProcessEnv {
  const bins = taskBinDirs(node, workspaceRoot)
  const env = buildIsolatedEnv({
    // `inputs.env` is seen and keyed, `passThrough` seen only (Turbo's `env`
    // and `passThroughEnv`).
    passThrough: expandEnvNames([
      ...(step.env?.passThrough ?? []),
      ...(node.config.inputs?.env ?? []),
    ]),
    define: step.env?.define ?? {},
    source: taskEnvSource(),
    binPaths: bins,
    workspaceRoot,
  })
  env[VX_RUN_WORKSPACE_ENV] = workspaceRoot
  env[VX_RUN_TASK_ENV] = node.id
  return env
}

/** A task's own `exec.timeout` in ms; the schema has checked its form. */
export function taskTimeoutMs(step: ExecConfig): number | undefined {
  return step.timeout === undefined ? undefined : parseDuration(step.timeout)!
}

/**
 * Whose limit a timeout was and how to raise it, after the line that says it
 * fired: "after 120000ms" alone sent the user looking for where it came from.
 */
export function timeoutOwner(fromTask: boolean): string {
  return fromTask
    ? "; the task's exec.timeout; raise it to give it longer"
    : "; the run's timeout (--timeout, VX_RUN_TIMEOUT or run.timeout); raise it, or set the task's exec.timeout"
}

/**
 * Persistent task `node` as a `servers` executor starts it: no forwarded args,
 * which a dependency never gets. Its readiness wait is bounded as on one
 * machine, by `exec.timeout` else the run's: with the task's alone, a server
 * whose ready line never came held a distributed run until CI's limit.
 */
export function serverSpec(
  node: TaskNode,
  workspaceRoot: string,
  runTimeoutMs: number | undefined,
): ServerSpec {
  const step = node.config.exec!
  const timeoutMs = taskTimeoutMs(step) ?? runTimeoutMs
  const readyWhen = step.persistent?.readyWhen
  return {
    taskId: node.id,
    command: step.command,
    cwd: node.projectDir,
    env: taskEnv(node, step, workspaceRoot),
    ...(readyWhen === undefined ? {} : { readyWhen }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}
