// What core reasons from a task's `exec.sandbox` config alone, with no
// sandbox runtime: where its command may write. A run with no sandboxed
// task needs it too, so it is core's, not the sandbox plugin's.

import { homedir } from 'node:os'
import path from 'node:path'
import type { TaskNode } from '../graph/index.js'
import { BUN_GLOB_WILDCARDS, grantPrefix, relPosix } from '../util/index.js'
import { atOrUnder, namesDirectory } from './paths.js'

/** Where a command may have written: nothing a key reads, its own project, or any project. */
export type WriteReach = 'none' | 'project' | 'workspace'

function expandHome(p: string): string {
  return p.startsWith('~') ? path.join(homedir(), p.slice(1)) : p
}

/**
 * Where a task that ran a command may have written files no declaration
 * names — the files whose run-start facts (the git snapshot, its index
 * OIDs) a later key must not reuse (item 743).
 *
 * A cached task declares its outputs and is held to them: its save checks
 * them. A task with no `cache: true` is held to nothing, even when it
 * declares outputs, so it may have written anywhere `commandWriteReach` says. An unsandboxed write into another project is
 * out of contract, as it is for a cached task.
 */
export function undeclaredWriteReach(
  node: TaskNode,
  workspaceRoot: string,
  nested: readonly string[],
): WriteReach {
  if (node.config.cache === true) return 'none'
  // Its declared workspace outputs are in contract, and no save marks them:
  // a dependant in the project they land in was keyed on the run-start bytes.
  if ((node.config.outputs?.workspaceFiles?.length ?? 0) > 0) return 'workspace'
  return commandWriteReach(node, workspaceRoot, nested)
}

/**
 * Where a task's command may write at all: anywhere in its own project
 * (`'project'`), unless a sandbox bounds it — no write grant writes nothing
 * a key reads (`'none'`), and a grant that leaves the project for elsewhere
 * in the workspace reaches every project (`'workspace'`), one into a project
 * inside its own folder (`nested`, their folders) included: every package
 * lies in the root project's. A grant outside the workspace reaches no input. A cached task's reach is where it may
 * rewrite its own inputs in place (a formatter), which the stability gate
 * reads (stable-keys.ts).
 */
export function commandWriteReach(
  node: Pick<TaskNode, 'projectDir' | 'config'>,
  workspaceRoot: string,
  nested: readonly string[],
): WriteReach {
  const exec = node.config.exec
  if (exec === undefined) return 'none'
  if (exec.sandbox === undefined) return 'project'
  let reach: 'none' | 'project' = 'none'
  for (const grant of exec.sandbox.allow?.write ?? []) {
    const abs = path.resolve(node.projectDir, expandHome(grantPrefix(grant)))
    // A grant above a nested project covers none of it, unless it is a glob
    // that may name a folder in it (`packages/*/gen/`).
    const glob = BUN_GLOB_WILDCARDS.test(grant.replace(/(?:^|\/)\*\*(?:\/\*)?$/, ''))
    if (nested.some((dir) => atOrUnder(abs, dir) || (glob && atOrUnder(dir, abs))))
      return 'workspace'
    if (atOrUnder(abs, node.projectDir)) reach = 'project'
    else if (atOrUnder(abs, workspaceRoot) || atOrUnder(workspaceRoot, abs)) return 'workspace'
  }
  return reach
}

/**
 * Where a sandboxed command's write grants let it write in its own
 * project, as project-relative globs, so a same-project reader is checked
 * against them as against declared outputs (A-20): the server granted
 * `node_modules/.vite/` reaches an e2e reading `e2e/**` nowhere. A literal
 * without a trailing `/` counts as its directory (Linux binds a file
 * grant's whole directory). Undefined when a grant is the project itself:
 * then anywhere. A grant outside the project is not here
 * (`commandWriteReach`).
 */
export function grantedWriteGlobs(node: TaskNode): string[] | undefined {
  const globs: string[] = []
  for (const grant of node.config.exec?.sandbox?.allow?.write ?? []) {
    const prefix = grantPrefix(grant)
    const literal = !BUN_GLOB_WILDCARDS.test(grant) && !namesDirectory(grant)
    const dir = literal ? path.dirname(prefix) : prefix
    const abs = path.resolve(node.projectDir, expandHome(dir))
    if (!atOrUnder(abs, node.projectDir)) continue
    const rel = relPosix(node.projectDir, abs)
    if (rel === '') return undefined
    globs.push(`${rel}/**`)
  }
  return globs
}

/**
 * May this task's command rewrite a root file a plugin claims (`claimed`:
 * a lockfile, `pnpm-workspace.yaml`)? Those sit at the workspace root, so
 * an unsandboxed task may only when the root is its own project (`pnpm
 * install` without `--frozen-lockfile` in a root task); a sandboxed one
 * when a write grant covers one. Anyone else writing there crosses a
 * project boundary, out of contract. With nothing claimed, no key folds a
 * root file this way.
 */
export function mayWriteFingerprint(
  node: TaskNode,
  workspaceRoot: string,
  claimed: readonly string[],
): boolean {
  const exec = node.config.exec
  if (exec === undefined || claimed.length === 0) return false
  if (exec.sandbox === undefined) return node.projectDir === workspaceRoot
  for (const grant of exec.sandbox.allow?.write ?? []) {
    const abs = path.resolve(node.projectDir, expandHome(grantPrefix(grant)))
    for (const f of claimed) {
      if (atOrUnder(path.join(workspaceRoot, f), abs)) return true
    }
  }
  return false
}
