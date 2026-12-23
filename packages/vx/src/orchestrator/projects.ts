// The project-config load every reader of "what tasks exist" shares
// (`prepareRun`, `vx show`), so `show` prints what a run sees, including the
// plugin `project` stage. `vx lock` runs that stage and records only what it
// left (`LockedProject.config`); others read the record.

import { existsSync, readdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectConfig } from '../config.js'
import {
  checkProjectNames,
  DEPENDENCIES_LOCK_NAME,
  frozenProjectConfigs,
  LOCKFILE_NAME,
  lockedDependencies,
  lockedProjects,
  NO_LOCK,
  pathName,
  PROJECT_CONFIG_FILENAMES,
  lockKey,
  readLockfile,
  validateProjectConfig,
  type Lockfile,
  type PackageGraph,
  type ProjectEntry,
  type ProjectMeta,
} from '../workspace/index.js'
import type { WorkspaceConfig } from '../config.js'
import { applyWorkspaceLimits, applyWorkspaceTimers, atPath, SETTINGS } from '../settings.js'
import { lazyGitEnumeration, type LazyGitEnumeration, parseCachePolicy } from '../cache/index.js'
import {
  checkIgnoreSync,
  isUserError,
  listed,
  relPosix,
  skipWorktreeSync,
  sparseCheckoutSet,
  sparseLeftDirsSync,
  uncheckedSubmoduleSync,
  UserError,
} from '../util/index.js'
import {
  cacheScopeError,
  isCacheScope,
  loadWorkspaceConfig,
  discoveredProject,
  linkDiscoveredEdges,
  resolveCacheDir,
  validateWorkspace,
} from '../workspace/index.js'
import { DEFAULT_BUILD, parseDependencySpec } from '../graph/index.js'
import { workspaceFile } from '../handoff.js'
import {
  applyConfigHooks,
  applyDiscoverHooks,
  applyProjectHooks,
  hasHook,
  sandboxOf,
} from './plugin-host.js'
import type { BranchFacts, VxPlugin } from './plugin.js'
import { setSandboxRuntime } from '../sandbox/index.js'
import { freezeDeep, readOnly } from './read-only.js'
import { holdLockFiles } from './run-lock.js'
import { declaredOutputs, type ExtraHashes, withExtraHashes } from './lockfile-claim.js'

/**
 * The workspace config with the plugin `config` stage applied — the first
 * stage of the pipeline, run before anything is derived from the config.
 * The plugin list itself is already fixed by then.
 */
export async function loadWorkspacePlugins(
  workspaceRoot: string,
  warn: (message: string) => void,
  /** `vx lock`'s load (`ConfigContext.lock`). */
  lock = false,
): Promise<{
  workspaceConfig: WorkspaceConfig | null
  plugins: readonly VxPlugin[]
  branch: BranchFacts
  /** Setting path → the last plugin whose `config` hook changed it (`vx info`). */
  settingPlugins: ReadonlyMap<string, string>
  /** The last plugin whose `config` hook named `branch.base`. */
  basePlugin?: string
}> {
  const loaded = await loadWorkspaceConfig(workspaceRoot)
  const policy = loaded?.cache?.policy
  if (policy !== undefined) {
    // The grammar is the cache module's, which the schema may not import:
    // checked here, where the file is known, so the refusal is framed.
    try {
      parseCachePolicy(policy)
    } catch (err) {
      const file = await workspaceFile(workspaceRoot)
      if (!isUserError(err) || file === null) throw err
      throw new UserError(`${file}: \`cache.policy\` ${err.message}`, 'VX_E_CONFIG')
    }
  }
  const plugins = (loaded?.plugins ?? []) as readonly VxPlugin[]
  // Set only by a workspace that declares one: a program that runs two at once
  // lost the sandbox of the first as the second, with none, loaded.
  const sandbox = sandboxOf(plugins)
  if (sandbox !== undefined) setSandboxRuntime(sandbox)
  const branch: BranchFacts = {}
  const settingPlugins = new Map<string, string>()
  if (loaded === null || !hasHook(plugins, 'config')) {
    applyWorkspaceTimers(loaded)
    applyWorkspaceLimits(loaded)
    return { workspaceConfig: loaded, plugins, branch, settingPlugins }
  }
  // Bun keeps one module per specifier, so the file's export is one object per
  // process, and each load's hooks edited the last load's result (`concurrency
  // *= 2` doubled per load). The hooks edit a copy.
  const { plugins: list, ...data } = loaded
  const workspaceConfig: WorkspaceConfig = {
    ...structuredClone(data),
    ...(list !== undefined ? { plugins: [...list] } : {}),
  }
  // Re-validated after each plugin, as the `project` stage is: an edit
  // the loader would refuse from a user (`concurrency: -3`) hung the run,
  // and `cacheDir: 42` reached `path.resolve` as a TypeError.
  const setBranch = (facts: BranchFacts): void => {
    if (facts.scope !== undefined && !isCacheScope(facts.scope))
      throw new UserError(`setBranch: ${cacheScopeError('scope')}`)
    if (facts.trusted === true) {
      delete branch.scope
      branch.trusted = true
    }
    if (facts.scope !== undefined) {
      branch.scope = facts.scope
      delete branch.trusted
    }
    if (facts.base !== undefined) {
      // Read into `--affected`'s `...[<base>]` filter.
      if (typeof facts.base !== 'string' || !/^[^\s\0[\]-][^\s\0[\]]*$/.test(facts.base))
        throw new UserError('setBranch: base must be a commit or a ref')
      branch.base = facts.base
    }
    if (facts.refs !== undefined) {
      if (!Array.isArray(facts.refs) || facts.refs.some((r) => !isRef(r)))
        throw new UserError('setBranch: refs must be a list of refs, each starting "refs/"')
      branch.refs = [...new Set(facts.refs)]
    }
  }
  const settingPaths = SETTINGS.filter((s) => s.config !== false).map((s) => s.path)
  const settingValues = new Map(settingPaths.map((p) => [p, atPath(workspaceConfig, p)]))
  let basePlugin: string | undefined
  let base: string | undefined
  await applyConfigHooks(
    plugins,
    workspaceConfig,
    { workspaceRoot, warn, setBranch, lock },
    (plugin) => {
      if (branch.base !== base) {
        base = branch.base
        basePlugin = plugin.name
      }
      const at = `.vx/workspace (after plugin '${plugin.name}')`
      validateWorkspace(workspaceConfig, at)
      for (const p of settingPaths) {
        const v = atPath(workspaceConfig, p)
        if (v === settingValues.get(p)) continue
        settingValues.set(p, v)
        settingPlugins.set(p, plugin.name)
      }
      // The run takes `plugins` from the file: an edited list validated and was dropped.
      const now = workspaceConfig.plugins
      if (now?.length !== list?.length || now?.some((p, i) => p !== list![i])) {
        throw new UserError(
          `${at}: \`plugins\` is fixed before the config stage, so an edit to it would change nothing — declare plugins in .vx/workspace`,
        )
      }
    },
  )
  applyWorkspaceTimers(workspaceConfig)
  applyWorkspaceLimits(workspaceConfig)
  return {
    workspaceConfig,
    plugins,
    branch,
    settingPlugins,
    ...(basePlugin !== undefined ? { basePlugin } : {}),
  }
}

const isRef = (r: unknown): boolean =>
  typeof r === 'string' && r.startsWith('refs/') && !/[\s\0]/.test(r)

type WorkspacePlugins = Awaited<ReturnType<typeof loadWorkspacePlugins>>

/**
 * What a discovery learned, by the array it returned: a run handed that array
 * (`RunHandoff.discovered`, the CLI's `--filter` pass) reuses each part
 * instead of learning it again.
 */
export interface DiscoveryFacts {
  /** The enumeration its `discover` hooks shared: the run walks no second time. */
  git?: LazyGitEnumeration
  /** The lock it read: a later config load reads no second copy. */
  lock?: () => Promise<Lockfile>
  /** The extra-file hashes `discover` took: `--affected`, the `project` stage and the key share them. */
  hashes?: ExtraHashes
  /** The nested workspace roots (absolute) the lock records: where outputs stop besides nested projects. */
  walls?: readonly string[]
  /** The workspace its caller loaded: the `config` stage runs once, a plugin's warning prints once. */
  workspace?: WorkspacePlugins
  /** The package graph a selection pass built over it, when that folded no task edge in. */
  graph?: PackageGraph
}

const discoveries = new WeakMap<readonly ProjectMeta[], DiscoveryFacts>()

/** The facts kept for a discovery's array: empty for an array no discovery made. */
export function discoveryOf(projects: readonly ProjectMeta[]): DiscoveryFacts {
  let facts = discoveries.get(projects)
  if (facts === undefined) discoveries.set(projects, (facts = {}))
  return facts
}

/** A locked project as a refusal names it: its directory, and its name where that differs. */
function lockedProject(root: string, name: string, dir: string): string {
  // `.` read as a sentence's end: the notice cut the line there.
  const rel = relPosix(root, dir) || 'the workspace root project'
  return name === pathName(root, dir) ? rel : `${rel} ("${name}")`
}

/**
 * The refusal for a locked project whose directory is gone: the load stats
 * the config of each project it reads from the lock (its directory once that
 * is missing), or a config-less one's directory; a task whose spawn there
 * failed says it too.
 */
export function lockedDirGone(root: string, name: string, dir: string): string {
  return `${LOCKFILE_NAME} locks ${lockedProject(root, name, dir)}, but its directory is gone — run \`vx lock\``
}

/** The plugin whose `discover` entry made each project the lock does not hold. */
const addedBy = new WeakMap<object, string>()

/**
 * Why a `discover`-added project holds no config while its directory has one
 * git ignores: `vx lock` reads only configs git lists, so "run `vx lock`"
 * cannot fix it. One git spawn, only for a directory holding a config.
 */
export function ignoredConfigRefusal(
  root: string,
  meta: { readonly name: string; readonly dir: string },
  config?: string,
): string | undefined {
  const by = addedBy.get(meta)
  if (by === undefined) return undefined
  const file =
    config ?? PROJECT_CONFIG_FILENAMES.map((n) => path.join(meta.dir, n)).find((f) => existsSync(f))
  if (file === undefined) return undefined
  const rel = relPosix(root, file)
  if (checkIgnoreSync(root, [rel])?.has(rel) !== true) return undefined
  return `plugin '${by}' adds project ${meta.name}, but git ignores ${rel}, so \`vx lock\` cannot read it — unignore it or delete it`
}

/**
 * The workspace's projects: the lock's directories (a run never walks for
 * configs) plus what `discover` added, as `vx lock` recorded it. No hook runs.
 * Sorted by name; duplicate names are refused.
 */
export async function discoverProjects(
  workspaceRoot: string,
  lock: () => Promise<Lockfile>,
  /** The run's enumeration, which an `--affected` selection reads (and starts). */
  git: LazyGitEnumeration = lazyGitEnumeration(workspaceRoot),
): Promise<ProjectMeta[]> {
  const read = await lock()
  const projects = lockedDiscovery(workspaceRoot, read, lock, git)
  const graph = lockedDependencies(read)!
  const byDir = new Map(projects.map((p) => [lockKey(workspaceRoot, p.dir), p]))
  for (const rel of Object.keys(read.projects)) {
    const by = read.projects[rel]!.by
    if (by !== undefined) addedBy.set(byDir.get(rel)!, by)
  }
  // A run follows the locks blindly: `vx lock` writes both from one
  // discovery, so a project one holds and the other does not is a lock
  // `vx lock` never wrote.
  const byName = new Map(projects.map((p) => [p.name, p]))
  if (graph.names.length !== projects.length || graph.names.some((n) => !byName.has(n)))
    throw lockInvalid(`${DEPENDENCIES_LOCK_NAME} holds other projects`)
  for (const name of graph.names) {
    const meta = byName.get(name)!
    const { deps, reach } = graph.edges(name)!
    // With an edge source every project is an edge source's leaf at least.
    if (graph.edgeSource) meta.deps = [...deps]
    if (reach.length > 0) meta.reach = [...reach]
  }
  const names = new Map<string, ProjectMeta>()
  for (const p of projects) {
    const other = names.get(p.name)
    if (other !== undefined) {
      const dirs = [other, p].map((m) => relPosix(workspaceRoot, m.dir) || '.').sort()
      throw lockInvalid(`two projects are named "${p.name}": ${dirs[0]} and ${dirs[1]}`)
    }
    names.set(p.name, p)
  }
  return checkProjectNames(workspaceRoot, projects)
}

function lockInvalid(why: string): UserError {
  return new UserError(`${LOCKFILE_NAME} is invalid: ${why} — run \`vx lock\``, 'VX_E_LOCK')
}

/**
 * `vx lock`'s discovery: the locked projects through the plugin `discover`
 * hooks, with their names and edges, which `vx lock` records (names and
 * `by` in the lock, edges in the dependencies lock). The one place a
 * `discover` hook runs.
 */
export async function lockDiscovery(
  workspaceRoot: string,
  lock: () => Promise<Lockfile>,
  plugins: readonly VxPlugin[],
  cacheDir: string,
  warn: (message: string) => void,
): Promise<ProjectMeta[]> {
  const git = lazyGitEnumeration(workspaceRoot)
  const projects = lockedDiscovery(workspaceRoot, await lock(), lock, git)
  if (!hasHook(plugins, 'discover')) return checkProjectNames(workspaceRoot, projects)
  const worktreeChanges = (): Promise<readonly string[] | null> =>
    git.start().then(
      (e) => e.changed,
      () => null,
    )
  const byDir = new Map(projects.map((p) => [p.dir, p]))
  const edges = await applyDiscoverHooks(
    plugins,
    projects,
    withExtraHashes(
      { workspaceRoot, cacheDir, warn, worktreeChanges },
      discoveryOf(projects).hashes,
    ),
    async (entry, plugin) => {
      const found = await discoveredProject(workspaceRoot, byDir, entry, plugin.name)
      if (found.added) {
        byDir.set(found.meta.dir, found.meta)
        addedBy.set(found.meta, plugin.name)
      }
      return found
    },
  )
  checkProjectNames(workspaceRoot, projects)
  linkDiscoveredEdges(workspaceRoot, projects, edges)
  return projects
}

/** The plugin whose `discover` entry added `meta`, the project's `LockedProject.by`. */
export function addedByPlugin(meta: ProjectMeta): string | undefined {
  return addedBy.get(meta)
}

/** The projects the lock records, registered for the readers keyed on the discovery's array. */
function lockedDiscovery(
  workspaceRoot: string,
  read: Lockfile,
  lock: () => Promise<Lockfile>,
  git: LazyGitEnumeration,
): ProjectMeta[] {
  const projects = lockedProjects(workspaceRoot, read.projects)
  // An `--affected` selection reads its untracked files from `git`, and the
  // run reuses it.
  let declared: ReturnType<typeof declaredOutputs> | undefined
  const facts: DiscoveryFacts = {
    git,
    lock,
    hashes: {
      held: new Map(),
      built: new Map(),
      parts: [],
      declared: () =>
        (declared ??= declaredOutputs(
          workspaceRoot,
          Object.entries(read.projects).map(([rel, p]) => [
            path.join(workspaceRoot, rel),
            p.name,
            p.config,
          ]),
        )),
    },
  }
  if (read.nestedWorkspaces !== undefined)
    facts.walls = read.nestedWorkspaces.map((rel) => path.join(workspaceRoot, rel))
  discoveries.set(projects, facts)
  return projects
}

export type LoadProjectsArgs = LoadProjectsBase &
  // The graph is read only for the closure: a load without one built it
  // for nothing (1,000 projects: ~10 ms, once per CLI selection pass).
  ({ closure: true; packageGraph: PackageGraph } | { closure: false; packageGraph?: PackageGraph })

interface LoadProjectsBase {
  workspaceRoot: string
  cacheDir: string
  plugins: readonly VxPlugin[]
  projectMetas: readonly ProjectMeta[]
  /**
   * Projects whose configs must load: `'all'`, or names (unknown and
   * config-less ones ignored unless a configured project's closure reaches
   * them). With `closure`, each seed's package dependencies load too, bounding
   * `^task`; a `pkg#task` entry pulls its project in either way.
   */
  seeds: 'all' | Iterable<string>
  /**
   * The lock configs come from, asked only when a config is to be read (a
   * run whose every config the CLI's selection pass staged never parses
   * it). `vx lock` hands the one it is about to write.
   */
  configs: () => Promise<Lockfile>
  warn: (message: string) => void
  /**
   * `vx lock`'s audit: the one load that runs the `project` stage's hooks
   * (`ctx.lock`) and returns what they left (`LoadedProjects.stage`).
   * Every other load reads that from the lock.
   */
  lock?: boolean
  /**
   * `vx info`: keep each task's `exec.sandbox` though no sandbox plugin runs
   * it, so the doctor can count what a run would run unsandboxed.
   */
  keepSandbox?: boolean
  /**
   * Entries this process already loaded with the same cache dir and lock (the
   * CLI's selection pass): taken as is instead of evaluated and staged again,
   * so the stage's cost and warnings come once per run. Never across runs.
   */
  staged?: ReadonlyMap<string, ProjectEntry>
  /**
   * A run: a project a sparse checkout left out is not refused at load but
   * named in `LoadedProjects.sparseLeft`, and the run refuses only when its
   * final graph holds one of its tasks (`sparseRefusal`). Refused at load,
   * a run failed when any task of a loaded project named it, or a diff
   * reached none of it.
   */
  sparseLater?: boolean
}

export interface LoadedProjects {
  projects: Map<string, ProjectEntry>
  /**
   * Every project that can carry tasks: it has a config file, or a plugin
   * fills the `project` stage and may give it tasks.
   */
  configured: readonly ProjectMeta[]
  /**
   * With `lock` and a `project` plugin: each loaded project's config as the
   * stage left it, before the default `build`, by directory. What `vx lock`
   * records (`Lockfile.projectStage`).
   */
  stage?: Map<string, ProjectConfig>
  /** With `stage`: the files each project's plugins made it from, absolute, by directory. */
  reads?: Map<string, Set<string>>
  /** With `sparseLater`: each loaded project a sparse checkout left out, and what `git sparse-checkout add` takes for it. */
  sparseLeft?: Map<string, SparseLeft>
}

/** A project a sparse checkout or an unchecked submodule left out, and the path that brings it back. */
export interface SparseLeft {
  name: string
  dir: string
  add: string
  /** In a submodule not checked out: `add` is the submodule's path. */
  submodule?: true
}

/** The refusal of a run that needs projects a sparse checkout (or, with none, an unchecked submodule) left out. */
export function sparseRefusal(workspaceRoot: string, all: readonly SparseLeft[]): UserError {
  const left = all.filter((s) => s.submodule !== true)
  if (left.length === 0) return submoduleRefusal(workspaceRoot, all)
  const add = `git sparse-checkout add ${[...new Set(left.map((s) => s.add))].join(' ')}`
  const one = left.length === 1 ? left[0]! : null
  return new UserError(
    one !== null
      ? `${lockedProject(workspaceRoot, one.name, one.dir)} is outside this sparse checkout, but this run needs it — run \`${add}\``
      : `${listed(
          left.map((s) => lockedProject(workspaceRoot, s.name, s.dir)),
          5,
        )} are outside this sparse checkout, but this run needs them — run \`${add}\``,
  )
}

function submoduleRefusal(workspaceRoot: string, left: readonly SparseLeft[]): UserError {
  const init = `git submodule update --init ${[...new Set(left.map((u) => u.add))].join(' ')}`
  const one = left.length === 1 ? left[0]! : null
  return new UserError(
    one !== null
      ? `${lockedProject(workspaceRoot, one.name, one.dir)} is in submodule ${one.add}, which is not checked out, but this run needs it — run \`${init}\``
      : `${listed(
          left.map((u) => lockedProject(workspaceRoot, u.name, u.dir)),
          5,
        )} are in submodules not checked out, but this run needs them — run \`${init}\``,
  )
}

/**
 * Scoped loading: evaluating 1,090 configs costs ~200 ms. Only seeds, their
 * closure and `pkg#task`-named projects can add nodes. Like Turbo, an unrelated
 * broken config fails a scoped run only once in scope.
 */
export async function loadProjects(args: LoadProjectsArgs): Promise<LoadedProjects> {
  const { plugins, workspaceRoot } = args
  const lock = args.configs
  const graph = args.closure ? args.packageGraph : null
  // A package with no config declares no tasks, unless a `project` plugin may
  // give it some (`turbo.json` or scripts mapped onto packages with no
  // `vx.config.ts`): under `vx lock` it loads as `{ tasks: {} }` and the stage
  // runs on it. Without such a plugin a run never seeds a config-less package,
  // but loads one a loaded closure reaches: its default `build` keys a
  // dependant bundling its source behind `^build` (left out, its edit replayed
  // a stale hit). Only `vx lock` runs the hooks; a run follows what it
  // recorded.
  const hooks = args.lock === true && hasHook(plugins, 'project')
  // M 2026-12-20: core knows no sandbox. `vx lock` refuses `exec.sandbox`
  // with no plugin to run it; a lock taken before the plugin left runs each
  // task as written without it.
  const noSandbox =
    args.lock !== true && args.keepSandbox !== true && !plugins.some((p) => p.sandbox !== undefined)
  const stage = hooks ? new Map<string, ProjectConfig>() : undefined
  // Asked only when a config is to be read: a run whose every project the
  // CLI's selection pass staged never parses the lock.
  // A config-less project's config is the stage's record: read only when one is asked.
  const recorded =
    !hooks &&
    args.projectMetas.some((m) => m.configPath === null && args.staged?.get(m.name) === undefined)
      ? (await lock()).projects
      : undefined
  const recordedOf = (meta: ProjectMeta): ProjectConfig | undefined => {
    if (recorded === undefined || meta.configPath !== null) return undefined
    const dir = lockKey(workspaceRoot, meta.dir)
    return Object.hasOwn(recorded, dir) ? recorded[dir]!.config : undefined
  }
  // A hook that set one project's `dir` to another's moved it there: the
  // graph's directory guard read the moved entry, and its outputs clean
  // emptied the other project's.
  if (hooks) freezeDeep(args.projectMetas)
  const configured = args.projectMetas.filter(
    (m) =>
      hooks ||
      (typeof m.configPath === 'string' && m.configPath.length > 0) ||
      recordedOf(m) !== undefined ||
      args.staged?.get(m.name) !== undefined,
  )
  const metaByName = new Map<string, ProjectMeta>(args.projectMetas.map((m) => [m.name, m]))
  const needed = new Set<string>()
  const pending: ProjectMeta[] = []
  // Counted, not read off `pending`: a round empties `pending`, and a guard on
  // its length let every cross edge after the first round walk its whole
  // closure again (1,500 walks at 300 projects).
  let neededConfigured = 0
  const consider = (name: string): void => {
    if (needed.has(name)) return
    needed.add(name)
    const meta = metaByName.get(name)
    if (meta) {
      pending.push(meta)
      neededConfigured++
    }
  }
  const walked = new Set<string>()
  const considerWithDeps = (packageGraph: PackageGraph, name: string): void => {
    consider(name)
    // Every config-bearing project already considered: the closure can add
    // nothing, and asking would build the package graph's bitsets for nothing.
    if (neededConfigured === metaByName.size || walked.has(name)) return
    walked.add(name)
    for (const dep of packageGraph.transitiveDeps(name)) consider(dep)
  }
  const seedAll = (): Iterable<string> => configured.map((m) => m.name)
  // A named config-less seed loads only where `'all'` would load it: seeded
  // alone it got a default build no run of the workspace had.
  const configuredNames = new Set(configured.map((m) => m.name))
  const seedable = (name: string): boolean =>
    configuredNames.has(name) ||
    (graph !== null &&
      metaByName.has(name) &&
      graph.transitiveDependents(name).some((d) => configuredNames.has(d)))
  const seeds = args.seeds === 'all' ? seedAll() : [...args.seeds].filter(seedable)
  for (const seed of seeds) consider(seed)
  if (graph !== null && pending.length < metaByName.size) {
    // One walk from every seed: each seed's own closure, at 10,000 projects
    // and a 3,334-project `--affected`, was 210 ms of building and listing.
    const all = args.seeds === 'all' ? [...seedAll()] : seeds
    if (neededConfigured < metaByName.size) for (const dep of graph.depsOf(all)) consider(dep)
    for (const seed of all) walked.add(seed)
  }

  // Load in rounds to a fixpoint: a `pkg#task` entry names a project the
  // package graph cannot reach, and its config may name more. Usually one
  // round. Turbo's root spelling `//` (`dependsOn: ['//#lint']`) is rewritten
  // once here to a named root's name, for closure, graph and `inputs.tasks`;
  // with no root project it stays, and the graph refuses it.
  const root = path.resolve(workspaceRoot)
  const rootName = args.projectMetas.find((m) => path.resolve(m.dir) === root)?.name
  const projects = new Map<string, ProjectEntry>()
  const sparseLeft = new Map<string, SparseLeft>()
  // What each project's `project` plugins said they made it from, by
  // directory (`ProjectHookContext.read`): `vx lock` scans them for secrets.
  const reads = hooks ? new Map<string, Set<string>>() : undefined
  while (pending.length > 0) {
    const round = pending.splice(0, pending.length)
    // Only a config FILE is read from the lock; a config-less project in the
    // round starts from an empty task table, and a project the caller
    // already staged is neither.
    const withFile = round.filter(
      (m): m is ProjectMeta & { configPath: string } =>
        typeof m.configPath === 'string' && args.staged?.get(m.name) === undefined,
    )
    // A run reads the lock, never a config, the workspace file or a file a
    // `project` plugin mapped from: an edit runs as locked until `vx lock`
    // (2026-11-25). Only whether each project is still there is asked, one
    // stat each: its config's (its directory's once that is missing), or a
    // config-less project's directory. One deleted with no `vx lock` would
    // have its outputs restored into a directory made for them.
    const bare = hooks
      ? []
      : round.filter((m) => m.configPath === null && args.staged?.get(m.name) === undefined)
    const denied = new Map<ProjectMeta, string>()
    let sparseSet: boolean | undefined
    let hasSubmodules: boolean | undefined
    // A clone that skipped submodules leaves each one's directory standing,
    // empty: a project there whose config is gone ran on no sources where
    // the refusal below names `git submodule update --init`.
    const inUncheckedSubmodule = (m: ProjectMeta): boolean =>
      (hasSubmodules ??= existsSync(path.join(workspaceRoot, '.gitmodules'))) &&
      uncheckedSubmoduleSync(workspaceRoot, relPosix(workspaceRoot, m.dir)) !== null
    const refused = (m: ProjectMeta, err: NodeJS.ErrnoException): boolean => {
      if (err.code === 'EACCES' || err.code === 'EPERM') denied.set(m, err.code)
      return false
    }
    const dirThere = (m: ProjectMeta): Promise<boolean> =>
      stat(m.dir).then(
        (st) => st.isDirectory(),
        (err: NodeJS.ErrnoException) => refused(m, err),
      )
    const there = await Promise.all([
      ...withFile.map((m) =>
        stat(m.configPath).then(
          () => true,
          (err: NodeJS.ErrnoException) =>
            err.code === 'EACCES' || err.code === 'EPERM'
              ? refused(m, err)
              : // A sparse checkout leaves a project's ignored files (its
                // node_modules, its dist) behind: the directory stood, the
                // run read the project as there and ran it on no sources.
                // Git is asked only where a sparse checkout was set.
                dirThere(m).then(
                  (dir) =>
                    dir &&
                    (!(sparseSet ??= sparseCheckoutSet(workspaceRoot)) ||
                      skipWorktreeSync(workspaceRoot, relPosix(workspaceRoot, m.configPath)) ===
                        null) &&
                    !inUncheckedSubmodule(m),
                ),
        ),
      ),
      // A clone that skipped submodules leaves each one's directory empty:
      // a config-less project there read as there and ran on no sources.
      // Asked only of an empty directory in a workspace with submodules.
      ...bare.map((m) =>
        dirThere(m).then(
          (dir) =>
            dir &&
            !(
              (hasSubmodules ??= existsSync(path.join(workspaceRoot, '.gitmodules'))) &&
              emptyDir(m.dir) &&
              inUncheckedSubmodule(m)
            ),
        ),
      ),
    ])
    // A config-less project has no file to miss: the directory a sparse
    // checkout kept for its ignored files (node_modules) read as there, and
    // its tasks ran on no sources. Asked of git only where a sparse checkout
    // was set.
    const standing = bare
      .map((m, i) => [m, withFile.length + i] as const)
      .filter(([m, i]) => there[i] && path.resolve(m.dir) !== path.resolve(workspaceRoot))
    if (standing.length > 0 && (sparseSet ??= sparseCheckoutSet(workspaceRoot))) {
      const rels = standing.map(([m]) => relPosix(workspaceRoot, m.dir))
      const left = sparseLeftDirsSync(workspaceRoot, rels)
      for (const [k, [, i]] of standing.entries())
        if (left?.has(rels[k]!) === true) there[i] = false
    }
    let goneAll = [...withFile, ...bare].filter((_, i) => !there[i])
    if (goneAll.length > 0) {
      // A sparse checkout left it out, not deleted: `vx lock` there
      // refuses too. Asked only on this failure path, of every gone project
      // of the round, so one command brings them all back.
      const sparse = goneAll.flatMap((m): SparseLeft[] => {
        const dir = relPosix(workspaceRoot, m.dir)
        if (m.configPath === null)
          return skipWorktreeSync(workspaceRoot, dir) === null
            ? []
            : [{ name: m.name, dir: m.dir, add: dir }]
        const at = skipWorktreeSync(workspaceRoot, relPosix(workspaceRoot, m.configPath))
        return at === null ? [] : [{ name: m.name, dir: m.dir, add: path.posix.dirname(at) }]
      })
      if (sparse.length > 0 && args.sparseLater !== true) throw sparseRefusal(workspaceRoot, sparse)
      for (const s of sparse) sparseLeft.set(s.name, s)
      goneAll = goneAll.filter((m) => !sparseLeft.has(m.name))
    }
    if (goneAll.length > 0) {
      // A submodule a clone skipped, not deleted either: `vx lock` would
      // drop it, and the committed lock would flip between machines.
      const unchecked = goneAll.flatMap((m) => {
        const at = uncheckedSubmoduleSync(workspaceRoot, relPosix(workspaceRoot, m.dir))
        return at === null ? [] : [{ meta: m, at }]
      })
      if (unchecked.length > 0) {
        const left = unchecked.map((u): SparseLeft => ({
          name: u.meta.name,
          dir: u.meta.dir,
          add: u.at,
          submodule: true,
        }))
        if (args.sparseLater !== true) throw sparseRefusal(workspaceRoot, left)
        for (const l of left) sparseLeft.set(l.name, l)
        goneAll = goneAll.filter((m) => !sparseLeft.has(m.name))
      }
    }
    const gone = goneAll[0]
    if (gone !== undefined) {
      // A directory this user may not search, or one above it, stats EACCES:
      // `vx lock` cannot help.
      const code = denied.get(gone)
      throw code !== undefined
        ? new UserError(
            `${LOCKFILE_NAME} locks ${lockedProject(workspaceRoot, gone.name, gone.dir)}, but this user cannot reach its directory (${code}) — give this user access to it and the directories above it, then re-run`,
            'VX_E_FS',
          )
        : new UserError(lockedDirGone(workspaceRoot, gone.name, gone.dir), 'VX_E_LOCK')
    }
    const fromLock = withFile.filter((m) => recordedOf(m) === undefined)
    const loaded =
      fromLock.length === 0 ? [] : frozenProjectConfigs(await lock(), fromLock, workspaceRoot)
    let next = 0
    for (const meta of round) {
      const pre = args.staged?.get(meta.name)
      if (pre !== undefined) {
        projects.set(meta.name, pre)
        for (const name of crossDepProjects(pre.config)) {
          if (graph !== null) considerWithDeps(graph, name)
          else consider(name)
        }
        continue
      }
      const frozen: ProjectConfig =
        recordedOf(meta) ??
        (meta.configPath === null ? { tasks: {} } : (loaded[next++] as ProjectConfig))
      // The lock shares a task, or a part of one, every place declares alike,
      // in this project too: an edit in place works on a copy that shares
      // nothing. `structuredClone` keeps the sharing; the lock is JSON.
      let config: ProjectConfig = hooks ? JSON.parse(JSON.stringify(frozen)) : frozen
      if (hooks) {
        // The `project` stage edits the validated object in place; core
        // re-validates after each plugin, so a plugin produces only what a user
        // could write, and the refusal names config and plugin.
        const where = meta.configPath ?? `${meta.name} (no config file)`
        const name = config.name
        await applyProjectHooks(
          plugins,
          config,
          withExtraHashes(
            {
              workspaceRoot,
              cacheDir: args.cacheDir,
              warn: args.warn,
              name: meta.name,
              dir: meta.dir,
              // The view `discover` was handed: nx() keys its graph on its identity.
              projects: readOnly(args.projectMetas),
              lock: true,
              read: (file: string) => {
                let set = reads!.get(meta.dir)
                if (set === undefined) reads!.set(meta.dir, (set = new Set()))
                set.add(path.resolve(workspaceRoot, file))
              },
            },
            discoveryOf(args.projectMetas).hashes,
          ),
          (plugin) => {
            const at = `${where} (after plugin '${plugin.name}')`
            validateProjectConfig(config, at, meta.configPath)
            // Projects are named and edged before any config loads: a new
            // `name` here validated, and the project kept its old one.
            if (config.name !== name) {
              throw new UserError(
                `${at}: project "${meta.name}" is named before the project stage, so \`name: ${JSON.stringify(config.name)}\` cannot rename it — a plugin names a project in its \`discover\` hook`,
              )
            }
          },
        )
        // The run takes a copy of what the hooks left: a plugin that kept the
        // object and wrote it later ran a command its key never saw. A copy,
        // not a deep freeze: 1.5 ms against 4.4 at 1,000 projects.
        config = JSON.parse(JSON.stringify(config))
        stage!.set(meta.dir, config)
      }
      const built = withDefaultBuild(noSandbox ? unsandboxed(config) : config)
      const named = rootName === undefined ? built : rootSpelled(built, rootName)
      projects.set(meta.name, { name: meta.name, dir: meta.dir, config: named })
      for (const name of crossDepProjects(named)) {
        if (graph !== null) considerWithDeps(graph, name)
        else consider(name)
      }
    }
  }
  const left = sparseLeft.size > 0 ? { sparseLeft } : {}
  return stage === undefined
    ? { projects, configured, ...left }
    : { projects, configured, stage, reads: reads!, ...left }
}

/** `config` with no task's `exec.sandbox`; the same object when none has one. */
function unsandboxed(config: ProjectConfig): ProjectConfig {
  let tasks: NonNullable<ProjectConfig['tasks']> | undefined
  for (const [name, task] of Object.entries(config.tasks ?? {})) {
    if (task.exec?.sandbox === undefined) continue
    const { sandbox: _, ...exec } = task.exec
    tasks ??= { ...config.tasks }
    tasks[name] = { ...task, exec }
  }
  return tasks === undefined ? config : { ...config, tasks }
}

function withDefaultBuild(config: ProjectConfig): ProjectConfig {
  if (config.tasks?.['build'] !== undefined) return config
  return { ...config, tasks: { ...config.tasks, build: DEFAULT_BUILD } }
}

/**
 * `config` with Turbo's `//#task` (in `dependsOn` and `inputs.tasks`)
 * spelled `<root>#task`; the same object when it holds none. A copy, not
 * an edit: a loaded config may be a cached or a frozen one.
 */
function rootSpelled(config: ProjectConfig, rootName: string): ProjectConfig {
  const fix = (list: readonly string[] | undefined): readonly string[] | undefined =>
    list?.some((e) => e.startsWith('//#') || e.startsWith('!//#'))
      ? list.map((e) => e.replace(/^(!?)\/\/#/, `$1${rootName}#`))
      : list
  let tasks: NonNullable<ProjectConfig['tasks']> | undefined
  for (const [name, task] of Object.entries(config.tasks ?? {})) {
    const dependsOn = fix(task.dependsOn)
    const inputTasks = fix(task.inputs?.tasks)
    if (dependsOn === task.dependsOn && inputTasks === task.inputs?.tasks) continue
    tasks ??= { ...config.tasks }
    tasks[name] = {
      ...task,
      ...(dependsOn !== undefined ? { dependsOn: [...dependsOn] } : {}),
      ...(task.inputs !== undefined && inputTasks !== undefined
        ? { inputs: { ...task.inputs, tasks: [...inputTasks] } }
        : {}),
    }
  }
  return tasks === undefined ? config : { ...config, tasks }
}

/** Project names named by a `pkg#task` dependsOn entry anywhere in `config`. */
function crossDepProjects(config: ProjectConfig): string[] {
  const out: string[] = []
  for (const task of Object.values(config.tasks ?? {})) {
    for (const raw of task.dependsOn ?? []) {
      // A malformed spec is the graph builder's error to report — it names
      // the offending task. Here it just contributes no project.
      if (!raw.includes('#')) continue
      try {
        const spec = parseDependencySpec(raw, 'dependsOn')
        if (spec.kind === 'cross') out.push(spec.project)
      } catch {
        continue
      }
    }
  }
  return out
}

/**
 * The run path's view of a workspace's projects for a reader — a plugin's
 * verb, an embedder: the lock, the plugin `config`, `discover` and
 * `project` stages. `scope` is every project or a list of names; no
 * closure. No lock is `NO_LOCK`. Plugin warnings go to `warn`.
 */
export async function loadResolvedProjects(
  workspaceRoot: string,
  opts: { scope?: 'all' | readonly string[]; warn?: (message: string) => void } = {},
): Promise<Map<string, ProjectEntry>> {
  const warn = opts.warn ?? ((): void => {})
  const { workspaceConfig, plugins } = await loadWorkspacePlugins(workspaceRoot, warn)
  const cacheDir = resolveCacheDir(workspaceRoot, workspaceConfig)
  const lock = lockReader(workspaceRoot)
  const metas = await discoverProjects(workspaceRoot, lock)
  const loaded = await loadProjects({
    workspaceRoot,
    cacheDir,
    plugins,
    projectMetas: metas,
    seeds: opts.scope ?? 'all',
    closure: false,
    configs: lock,
    warn,
  })
  return loaded.projects
}

/**
 * The lock and the dependencies lock beside it, read once on first ask, both
 * under one shared hold so a `vx lock` renaming them cannot land between the
 * two reads; no lock is `NO_LOCK`.
 */
export function lockReader(workspaceRoot: string): () => Promise<Lockfile> {
  let read: Promise<Lockfile> | undefined
  return () =>
    (read ??= holdLockFiles(workspaceRoot, 'shared').then(async (release) => {
      try {
        const lock = await readLockfile(workspaceRoot)
        if (lock === null) throw new UserError(NO_LOCK, 'VX_E_LOCK')
        return lock
      } finally {
        release()
      }
    }))
}

function emptyDir(dir: string): boolean {
  try {
    return readdirSync(dir).length === 0
  } catch {
    return false
  }
}
