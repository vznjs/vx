// The one shape both adoption plugins have: a `project`-stage plugin over a
// mapping of the whole workspace, computed once per pass on the first package
// the stage visits and shared by the rest (turbo.json and the Nx graph are one
// source for every package, and a `dependsOn` is only valid against all of them
// at once). Only `vx lock` runs the stage: the lock records what it maps, and a
// run reads that and maps nothing. `turbo()` and `nx()` share this
// skeleton; what differs is only how the mapping is made.

import path from 'node:path'
import { definePlugin, type ProjectHookContext, type VxPlugin, type WorkspaceConfig } from '@vzn/vx'
import { type AdoptionMapping, cachedMapping, codeId } from './mapping-cache.js'
import { warnGaps } from './plugin-gaps.js'
import { exclusiveOutputs, sharedCheck, type SharedCheck } from './refused-outputs.js'
import { headStamp, spareTrackedOutputs, trackedFiles } from './tracked-outputs.js'

async function spare(
  ctx: ProjectHookContext,
  mapping: AdoptionMapping,
  tracked: readonly string[] | null,
): Promise<AdoptionMapping> {
  if (tracked === null) return mapping
  const dirs = new Map(ctx.projects.map((p) => [p.name, p.dir]))
  const projects = [...mapping.byName].flatMap(([name, p]) => {
    const dir = dirs.get(name)
    return dir === undefined ? [] : [{ name, dir, tasks: p.tasks }]
  })
  const added = spareTrackedOutputs(ctx.workspaceRoot, projects, tracked)
  if (added.length === 0) return mapping
  const todos = new Map([...mapping.gaps.todos].map(([k, v]) => [k, [...v]]))
  for (const [id, todo] of added) {
    let ids = todos.get(todo)
    if (ids === undefined) todos.set(todo, (ids = []))
    ids.push(id)
  }
  return { ...mapping, gaps: { ...mapping.gaps, todos } }
}

/**
 * What a plugin hands the skeleton for one run: every input its mapping
 * reads, as text (the cache key, `mapping-cache.ts`), and the mapping
 * itself, made only when the key has none kept.
 */
export interface AdoptionRun {
  /** The kept mapping's file name: `nx`, `turbo`. */
  readonly name: string
  readonly reads: readonly string[]
  /** `tracked` is the workspace's `git ls-files`, read once a mapping (null without git). */
  readonly map: (tracked: () => Promise<readonly string[] | null>) => Promise<AdoptionMapping>
  /**
   * The adopted tool never cleans an output (Turbo, Nx), so a committed
   * file under one is taken back (`tracked-outputs.ts`).
   */
  readonly spareTracked?: boolean
  /**
   * Further files a project's mapping was made from (Nx's inferred targets'
   * `vite.config.ts`), named to core as `own` is.
   */
  readonly madeFrom?: (dir: string) => readonly string[]
}

/**
 * `mapRun` sees the first visit's context: the workspace root, the cache dir
 * and every package core discovered (`ctx.projects` — walking the workspace
 * again cost a 1,000-package run a second discovery).
 */
export function adoptionPlugin(
  meta: ImportMeta,
  mapRun: (ctx: ProjectHookContext) => Promise<AdoptionRun>,
  reads: readonly string[] = [],
  // `config`: a workspace-wide key of the adopted tool's (nx.json `parallel`,
  // Turbo's `concurrency`) that the workspace itself leaves unset.
  // `discover`: a project the tool has that no member glob lists.
  stages: Pick<VxPlugin, 'config' | 'discover'> = {},
  // Each package's own files the mapping reads (`package.json`'s scripts,
  // `project.json`), named to core (`ProjectHookContext.read`) so `vx lock`
  // scans them as committed text.
  own: readonly string[] = [],
): VxPlugin {
  // One mapping per pass (`vx lock`, `--check`), not per process: the workspace
  // module — and so this plugin instance — can outlive a pass, and a mapping
  // memoized for the process mapped a package.json script edit to the old
  // command. `ctx.projects` is one array per pass, so its identity is the
  // pass's.
  let mappedFor: ProjectHookContext['projects'] | undefined
  let run: Promise<AdoptionRun> | undefined
  let mapping: Promise<AdoptionMapping> | undefined
  let warned = false
  let check: SharedCheck | undefined
  // Held, not read: a later plugin's `config` hook may set the rule.
  let workspace: WorkspaceConfig | undefined
  const plugin = definePlugin(meta, {
    async project(config, ctx) {
      // A run reads the lock, never these, and runs no hook: an edit runs
      // the locked command until `vx lock` maps it.
      for (const f of reads) ctx.read(path.join(ctx.workspaceRoot, f))
      for (const f of own) ctx.read(path.join(ctx.dir, f))
      if (mappedFor !== ctx.projects) {
        mappedFor = ctx.projects
        // The key's other reads overlap the plugin's own.
        void codeId()
        const stamp = headStamp(ctx.workspaceRoot)
        run = mapRun(ctx)
        mapping = run.then(async (r) =>
          r.spareTracked === true
            ? cachedMapping(ctx.cacheDir, r.name, [...r.reads, await stamp], async () => {
                let read: Promise<readonly string[] | null> | undefined
                const tracked = () => (read ??= trackedFiles(ctx.workspaceRoot))
                return spare(ctx, await r.map(tracked), await tracked())
              })
            : cachedMapping(ctx.cacheDir, r.name, r.reads, () =>
                r.map(() => trackedFiles(ctx.workspaceRoot)),
              ),
        )
        warned = false
        check = undefined
      }
      const mapped = await mapping!
      // Before the gaps: a refused pair is not also warned of as uncached.
      if (exclusiveOutputs(workspace)) {
        check ??= sharedCheck(mapped.shared, ctx.projects)
        for (const todo of check.visit(ctx.name, config.tasks ?? {}))
          ctx.warn(`[vx] ${plugin.name.replace(/^@vzn\//, '')}: ${todo}`)
      }
      for (const f of (await run!).madeFrom?.(ctx.dir) ?? []) ctx.read(f)
      if (!warned) {
        warned = true
        warnGaps(ctx.warn, plugin.name, check?.gaps(mapped.gaps) ?? mapped.gaps, ctx.lock)
      }
      const project = mapped.byName.get(ctx.name)
      if (project === undefined) return
      if (project.tags !== undefined) config.tags ??= project.tags
      config.tasks ??= {}
      for (const t of project.tasks) {
        if (t.task === null) continue
        // The user's own declaration wins — the plugin fills, never overwrites.
        // The mapping's own object, not a copy: the mapping is made per pass
        // (above), so nothing outlives the pass that fills from it.
        if (!Object.hasOwn(config.tasks, t.name)) config.tasks[t.name] = t.task
      }
    },
    // The root files the mapping reads (`turbo.json`, `nx.json`) shape every
    // task and belong to no project: claimed, so `--affected` selects every
    // project on an edit. Which tasks an edit moved would take mapping both
    // sides; every project is the answer a claimant gives when it cannot tell.
    ...(reads.length > 0 ? { fingerprint: { files: reads, affected: () => undefined } } : {}),
    ...stages,
    config(w, ctx) {
      workspace = w
      return stages.config?.(w, ctx)
    },
  })
  return plugin
}
