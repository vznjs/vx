// The `graph` stage as a run applies it, shared by `prepareRun` and the
// CLI's `--affected` task selection (`vx show <task> --affected`), so both
// select over the graph the hooks leave.

import path from 'node:path'
import {
  setStandIns,
  standInsOf,
  type GraphRules,
  type StandIns,
  type TaskNode,
} from '../graph/index.js'
import { relPosix, UserError } from '../util/index.js'
import { type ProjectMeta, validateProjectConfig } from '../workspace/index.js'
import { applyGraphHooks } from './plugin-host.js'
import { freezeDeep } from './read-only.js'
import type { VxPlugin } from './plugin.js'
import { isDefaultBuild } from '../graph/index.js'

export async function applyGraphStage(
  plugins: readonly VxPlugin[],
  nodes: Map<string, TaskNode>,
  args: {
    workspaceRoot: string
    cacheDir: string
    projectMetas: readonly ProjectMeta[]
    warn: (message: string) => void
    rules?: GraphRules | undefined
    /** A run's graph, which a hook may not clear (`applyGraphHooks`). */
    refuseEmpty?: boolean
  },
): Promise<void> {
  // A hook edits each node's config in place, as `project` does, so the
  // edit is held to what the loader accepts from a user: a misspelled
  // `exec` field ran as an empty command and failed with no reason.
  const configPaths = new Map(args.projectMetas.map((m) => [m.name, m.configPath]))
  // A node under a directory no project owns, or another project's, ran,
  // keyed and cleaned its outputs there: past the hard project boundary.
  const dirs = new Map(args.projectMetas.map((m) => [m.name, path.resolve(m.dir)]))
  const shown = (dir: string): string => relPosix(args.workspaceRoot, dir) || '.'
  // The lock shares a task config two tasks declare alike: an edit in place
  // works on this node's own copy.
  if (!plugins.some((p) => p.graph !== undefined)) return
  for (const n of nodes.values())
    if (!isDefaultBuild(n.config)) n.config = structuredClone(n.config)
  const standIns = new Map<string, StandIns>()
  for (const n of nodes.values()) {
    const s = standInsOf(n)
    if (s !== undefined) standIns.set(n.id, s)
  }
  await applyGraphHooks(
    plugins,
    nodes,
    {
      workspaceRoot: args.workspaceRoot,
      cacheDir: args.cacheDir,
      warn: args.warn,
      requested: [...nodes.values()].filter((n) => n.requested).map((n) => n.id),
    },
    (plugin) => {
      for (const n of nodes.values()) {
        const dir = dirs.get(n.projectName)
        if (dir === undefined) {
          throw new UserError(
            `plugin '${plugin.name}' failed in graph: ${n.id}'s project ${n.projectName} is not a project in this workspace`,
          )
        }
        if (path.resolve(n.projectDir) !== dir) {
          throw new UserError(
            `plugin '${plugin.name}' failed in graph: ${n.id}'s projectDir is ${shown(n.projectDir)}, not project ${n.projectName}'s directory ${shown(dir)}`,
          )
        }
        if (isDefaultBuild(n.config)) continue
        const own = configPaths.get(n.projectName) ?? null
        validateProjectConfig(
          { tasks: { [n.taskName]: n.config } },
          `${own ?? `${n.projectName} (no config file)`} (after plugin '${plugin.name}')`,
          own,
        )
      }
    },
    args.rules,
    args.refuseEmpty,
    args.projectMetas,
  )
  // The last stage that edits a task config is over: a plugin that kept a
  // node wrote its config after the key read it, and ran a command the key
  // never saw. Frozen, not copied as the project stage's is: the plugin
  // holds the node, so a copy is what it reads next. Core sets neither
  // from here. ~2 us a node, beside the clone above.
  for (const n of nodes.values()) {
    freezeDeep(n.config)
    Object.defineProperty(n, 'config', { writable: false })
  }
  // A hook may rebuild a node, which drops what its edges stand in for, or
  // remove an edge a record names: re-attach each by id, less what is gone.
  // Past a removed edge, a record names what that one stood in for.
  for (const [id, before] of standIns) {
    const n = nodes.get(id)
    if (n === undefined) continue
    const deps = new Set(n.deps)
    const kept: Record<string, string[]> = {}
    for (const [edge, past] of Object.entries(before)) {
      if (!deps.has(edge)) continue
      const still = new Set<string>()
      const seen = new Set<string>()
      const open = [...past]
      while (open.length > 0) {
        const p = open.pop()!
        if (seen.has(p)) continue
        seen.add(p)
        if (deps.has(p)) still.add(p)
        else open.push(...(before[p] ?? []))
      }
      if (still.size > 0) kept[edge] = [...still]
    }
    setStandIns(n, kept)
  }
}
