// Shared setup for `run()` and `planRun()`: discovery, config load, graph
// build, cache open. The caller owns `cache.close()`.

import { realpathSync } from 'node:fs'
import path from 'node:path'
import type { InputStability, WorkspaceConfig } from '../config.js'
import {
  beginRun,
  forgetEnvMatches,
  mark,
  nearest,
  OWN_DIR_HINT,
  owedIfStranded,
  relPosix,
  restorableOutput,
  setNestedWorktrees,
  setProjectRels,
  splitTaskId,
  rootedGlob,
  type SecretBroker,
  thrownMessage,
  UserError,
} from '../util/index.js'
import {
  indexDb,
  Cache,
  type CacheLayer,
  applyCacheFlags,
  type CachePolicy,
  FULL_CACHE_POLICY,
  parseCachePolicy,
  GitFilesCache,
  LayeredCache,
  absentPluginCache,
  pluginCache,
  putRunEntry,
  writesRunStore,
  type PluginCache,
  type ResolvedRemote,
  applyGitEnumeration,
  gitPathspecs,
  rootOutputHeads,
  committedPackages,
  MAX_SCOPED_PATHSPECS,
  startGitEnumeration,
  checkBlobSizes,
  lazyGitEnumeration,
  DEFAULT_STORE,
  setLinkBounds,
  setLinkedOutputClash,
} from '../cache/index.js'
import { clockDir, measureFsClockLag } from '../memo/index.js'
import {
  buildPackageGraph,
  computeNestedProjectDirs,
  workspaceMembers,
  findWorkspaceRoot,
  configuredBaseBranch,
  DEPENDENCIES_LOCK_NAME,
  type LoadReads,
  lockDigest,
  readClaimedFiles,
  lockedDependencies,
  resolveCacheDir,
  resolveStoreRoot,
  type ProjectEntry,
} from '../workspace/index.js'
import {
  buildTaskGraph,
  excludeDependencies,
  expandRequested,
  type GraphRules,
  foldedDeps,
  isDefaultBuild,
  isGroupTask,
  markOutsideAdditions,
  outputsOverlap,
  refuseFiltersThroughGroups,
  type TaskNode,
  type TaskOutcome,
  undeclaredDepsError,
  unresolvedRequests,
  foldReach,
} from '../graph/index.js'
import {
  applyKeyHooks,
  applyScheduleHooks,
  claimedDigests,
  fingerprintClaims,
  hasHook,
  resolveCache,
  teardownPlugins,
  type ScheduleRun,
} from './plugin-host.js'
import { lockedFiles } from './locked-digests.js'
import { withExtraHashes, withRecordedExtras } from './lockfile-claim.js'
import {
  discoverProjects,
  discoveryOf,
  loadProjects,
  loadWorkspacePlugins,
  lockReader,
  type LoadedProjects,
  type SparseLeft,
  sparseRefusal,
} from './projects.js'
import { keptByAffected } from './affected-tasks.js'
import { applyGraphStage } from './graph-stage.js'
import { keyExcludedDependencies } from './excluded-keys.js'
import { orderDefaultBuilds } from './default-build-order.js'
import { FingerprintWatch } from './fingerprint-watch.js'
import type { VxPlugin } from './plugin.js'
import { graphCounts, memoGraph, type GraphMemo } from './graph-memo.js'
import {
  askIgnoredOutputs,
  gatedOutputs,
  readerLinks,
  rootOutputLinks,
  workspaceInputsReach,
} from './stable-keys.js'
import { cacheRefs, currentBranch, resolveCacheScope } from './run-context.js'
import { unkeyedWriters } from './unkeyed-outputs.js'
import { createHashCache, type HashCache, setUnkeyedWriters } from './task-hash.js'
import { type Logger, warnOf } from '../report/index.js'
import type { CoreRunOptions, RunOptions } from './options.js'
import { resolveSetting, runRules, settingEnv } from '../settings.js'
import { worktreeWalls } from './worktree-walls.js'

export interface PreparedRun {
  workspaceRoot: string
  workspaceConfig: WorkspaceConfig | null
  /** The workspace's declared plugins, in declaration order. Nothing is added. */
  plugins: readonly VxPlugin[]
  cacheDir: string
  cache: CacheLayer
  /**
   * The bare local Cache; `cache` may wrap it. Subsystems needing the raw
   * SQLite (history) read it here.
   */
  localCache: Cache
  /**
   * True when `cache` has a remote layer. Only then do the policy's remote axes
   * mean anything: a `remote:w` policy over a bare local cache writes nowhere.
   */
  hasRemoteLayer: boolean
  /** `--cache-policy` with the workspace's `cacheScope` applied: what the layers were built under. */
  cachePolicy: CachePolicy
  /** The scope this run's cache reads and writes, when one is set; named on the summary's `info` row. */
  cacheScope: string | undefined
  /** The run's remotes in declared order, as the policy gates each; `openRemotes` turns one off. */
  remotes: ResolvedRemote[]
  /** The refs the run reads, in order (`CacheContext.refs`). */
  cacheRefs: readonly string[]
  /**
   * Plugins' `schedule` weights (task id → weight), merged over the baseline by
   * the scheduler. Asked only by a run with a task to start: the stage reads
   * history (148 ms at 8,002 tasks) a nothing-changed run never needs. Runs
   * once; `run` times each plugin's call and hears its later `ctx.refine` sets.
   */
  priorities: (run?: ScheduleRun) => Promise<ReadonlyMap<string, number>>
  /**
   * The run's branch (`run.branch`, else git's, else the CI provider's):
   * what its history records and the timings a forecast reads first.
   * Learned on first ask, once per run.
   */
  branch: () => string | null
  /** Each plugin's `ctx.cache`: the run's local store and remotes, under its policy and scope. */
  cacheFor: (plugin: string) => PluginCache
  /**
   * Keep `bytes` of this run under `name` (run-store.ts); undefined when no
   * remote takes the run's writes, and so core keeps nothing.
   */
  keepRunEntry: ((name: string, body: Blob) => Promise<boolean>) | undefined
  nodes: Map<string, TaskNode>
  /**
   * The tasks `--exclude-dependencies` took out of the schedule: keyed as a
   * full run keys them, never run. Empty without the flag.
   */
  keyOnly: ReadonlyMap<string, TaskNode>
  /**
   * The graph of the tasks outside the run that add to its tasks' outputs, with
   * all they depend on. Absent when there are none.
   */
  outsideWriters?: () => ReadonlyMap<string, TaskNode>
  /** Whether a config of the workspace has a task, in the run or not, where outputs may overlap. */
  configured?: (id: string) => boolean
  /** Of those, the ones some key of the run folds, each with its own key. */
  excluded: ReadonlyMap<string, TaskOutcome>
  /**
   * Requested specs that matched no project (a typo, or a stray positional):
   * callers must fail rather than run the rest silently.
   */
  unresolvedTasks: readonly string[]
  /**
   * The bare names in `unresolvedTasks` a project outside a scoped run's
   * selection (the cwd's project, a `--filter`) declares: no typo, a scope.
   */
  declaredElsewhere: readonly string[]
  /** The loaded projects: the whole workspace, or a scoped run's closure. */
  projects: ReadonlyMap<string, ProjectEntry>
  /** What a typo is measured against: `projects`, or every project when a `pkg#task` named none loaded. */
  hintProjects: ReadonlyMap<string, ProjectEntry>
  /**
   * True if any package has a `vx.config.*`, whatever the scope, so a
   * `--filter` matching nothing is not taken for an unconfigured workspace.
   */
  anyProjectConfig: boolean
  /** A workspace project that declares no task: no config, and nothing configured reaches it. */
  taskless: (name: string) => boolean
  /** The claimed root files, and whether a task has since rewritten one (fingerprint-watch.ts). */
  fingerprintWatch: FingerprintWatch
  nestedDirsByProject: Map<string, string[]>
  /**
   * Per-run memo of `git ls-files` per project dir, or every task re-spawned
   * git to enumerate its inputs.
   */
  gitFilesCache: GitFilesCache
  /** Every project discovery found, in or out of scope — header scope bar. */
  workspaceProjectCount: number
  /**
   * Per-run memo of derived hashes (config hash by object identity, resolved
   * file lists), shared by every `computeTaskHash`.
   */
  hashCache: HashCache
  /**
   * Each task's downstream count, when nothing after the build edits `nodes`:
   * counted while git's blob-size check runs.
   */
  dependents?: ReadonlyMap<string, number>
  /**
   * Why `nodes` is empty; `null` when ready:
   * - `'no-tasks-declared'`: no requested name resolved, typically a typo;
   *   `run()` fails.
   * - `'none-affected'`: the scope came from a diff and every name is declared
   *   elsewhere, or the diff reaches no requested task's `dependsOn` closure: a
   *   clean outcome.
   * - `'empty-graph'`: defensive, unreachable today.
   */
  empty: null | 'no-tasks-declared' | 'none-affected' | 'empty-graph'
}

/**
 * Build the prepared run: discovery, config load, package and task graph, and
 * the cache handle (local, maybe layered). Caller owns `cache.close()`.
 *
 * Never throws on "no tasks": `empty` says why, and each caller decides.
 */
export async function prepareRun(options: RunOptions, log: Logger): Promise<PreparedRun> {
  return prepareRunLocked(options, log)
}

/**
 * `prepareRun`, with `beforeOpen` run once the root is known and before the
 * cache opens: a run takes its lock there, so it never holds the store while
 * waiting for a `vx cache clean` holding the lock. `countDependents`: a run's,
 * which schedules by them. `planning`: a `--dry` plan, which with no remote
 * opens the cache read-only and makes no directory, index, `.gitignore` or row.
 */
export async function prepareRunLocked(
  options: CoreRunOptions,
  log: Logger,
  beforeOpen?: (workspaceRoot: string, sharedCacheDir: string | undefined) => Promise<void>,
  countDependents = false,
  planning = false,
): Promise<PreparedRun> {
  beginRun()
  forgetEnvMatches()
  mark('startup')
  const ws = await startWorkspace(options, log, planning)
  const scope = scopeOf(options, ws)
  const store = await openStore(options, log, ws, beforeOpen, planning)
  const load = await loadScope(options, log, ws, scope, store.localCache)
  const asked = await judgeRequests(options, ws, scope, load)
  const layer = await openLayer(options, log, ws, store)
  const { workspaceRoot, workspaceConfig, plugins, cacheDir, projectMetas } = ws
  const { localCache, policy } = store
  const { cache } = layer
  // The plugins' factories have run and the cache is open: a throw here must
  // close and tear down both, or each failed `vx watch` cycle leaked them.
  // run() owns both only once this returns.
  const unowe = owedIfStranded(() => teardownPlugins(plugins, warnOf(log)))
  try {
    const hashCache = createHashCache(
      localCache.memo.folds,
      resolveSetting('outputs.clean', workspaceConfig).value as boolean | undefined,
      {
        run: settingEnv('inputs.stability.strategy') as InputStability['strategy'],
        workspace: workspaceConfig?.inputs?.stability?.strategy,
      },
    )
    const fingerprintWatch = new FingerprintWatch(
      workspaceRoot,
      store.claimed,
      store.claimedBytes,
      store.fingerprintsAt,
      store.keyedExtras,
      discoveryOf(ws.projectMetas).hashes,
    )
    // What a run holds whether or not it has tasks: an empty run still
    // carries the cache and watch, so the caller closes them uniformly.
    const held = {
      workspaceRoot,
      workspaceConfig,
      plugins,
      cacheDir,
      cache,
      localCache,
      hasRemoteLayer: layer.hasRemoteLayer,
      cachePolicy: policy,
      cacheScope: ws.cacheScope,
      remotes: layer.remotes,
      cacheRefs: layer.refs,
      branch: ws.branch,
      unresolvedTasks: asked.unresolvedTasks,
      declaredElsewhere: asked.declaredElsewhere,
      projects: load.projects,
      hintProjects: asked.hintProjects,
      anyProjectConfig: load.projectsWithConfigs.length > 0,
      taskless: asked.taskless,
      fingerprintWatch,
      nestedDirsByProject: asked.nestedDirsByProject,
      hashCache,
      workspaceProjectCount: projectMetas.length,
    }
    const emptyRun = (reason?: 'none-affected'): PreparedRun => ({
      ...held,
      keepRunEntry: undefined,
      priorities: () => Promise.resolve(new Map()),
      cacheFor: () => absentPluginCache,
      nodes: new Map(),
      keyOnly: new Map(),
      excluded: new Map(),
      gitFilesCache: new GitFilesCache(),
      empty:
        reason ??
        (options.handoff?.selectedByDiff === true && asked.unresolvedTasks.length === 0
          ? 'none-affected'
          : 'no-tasks-declared'),
    })
    if (asked.requested.length === 0) return emptyRun()

    const graph = await buildGraph(options, log, ws, scope, load, asked, hashCache, cache)
    if (graph === 'none-affected') return emptyRun('none-affected')
    const { nodes } = graph
    // A link input into another project needs a path of folded keys there,
    // and one to an upstream output in its own project keys through them
    // (linked-inputs.ts): `inputs.tasks: []` folds none, so its links are followed.
    let keyedOnly: ReadonlyMap<string, TaskNode> | undefined
    const nodeOf = (id: string): TaskNode | undefined => nodes.get(id) ?? keyedOnly?.get(id)
    const folds = new Map<string, readonly string[]>()
    setLinkBounds(workspaceRoot, projectMetas, (id) => {
      const node = nodeOf(id)
      if (node === undefined) return undefined
      let deps = folds.get(id)
      if (deps === undefined)
        folds.set(id, (deps = foldedDeps(node, (d) => nodeOf(d)!).map((c) => c.node.id)))
      return {
        projectDir: node.projectDir,
        config: node.config,
        deps,
        order: node.deps,
        defaultBuild: isDefaultBuild(node.config),
      }
    })
    // A root link may land a workspaceFiles output in a project this run left
    // unloaded: only a run that writes there loads them all.
    const everyLoaded =
      asked.partialLoad &&
      [...nodes.values()].some((n) => (n.config.outputs?.workspaceFiles?.length ?? 0) > 0)
        ? (await load.everyProject()).projects
        : load.projects
    const projectRels = [...everyLoaded.values()].map((p) => relPosix(workspaceRoot, p.dir))
    setProjectRels(workspaceRoot, projectRels)
    setLinkedOutputClash(workspaceRoot, {
      tasks: (projectDir) => {
        for (const p of load.projects.values()) {
          if (p.dir !== projectDir) continue
          return Object.entries(p.config.tasks ?? {}).map(([t, c]) => ({
            id: `${p.name}#${t}`,
            files: c.outputs?.files ?? [],
          }))
        }
        return []
      },
      everyTask: () =>
        [...everyLoaded.values()].flatMap((p) => {
          const rel = relPosix(workspaceRoot, p.dir)
          return Object.entries(p.config.tasks ?? {}).map(([t, c]) => ({
            id: `${p.name}#${t}`,
            files: [
              ...(c.outputs?.files ?? []).map((g) => rootedGlob(rel, g)),
              ...(c.outputs?.workspaceFiles ?? []),
            ],
          }))
        }),
      overlap: outputsOverlap,
    })
    setUnkeyedWriters(hashCache, unkeyedWriters(nodes, workspaceRoot))
    const git = await enumerateGit(options, ws, store, asked, graph, hashCache, countDependents)
    const kept = committedPackages(
      [...nodes.values()].map((n) => n.config),
      workspaceRoot,
      git.gitFilesCache,
      workspaceMembers,
    )
    if (kept.length > 0) setProjectRels(workspaceRoot, [...projectRels, ...kept])
    const { keyOnly, excluded, outsideWriters, configured } = await applyKeyStages(
      options,
      log,
      ws,
      store,
      load,
      asked,
      graph,
      git,
      hashCache,
      cache,
    )
    keyedOnly = keyOnly
    const access = pluginAccess(log, ws, store, layer, nodes)
    return {
      ...held,
      priorities: access.priorities,
      cacheFor: access.cacheFor,
      keepRunEntry: writesRunStore(layer.remotes)
        ? (name, body) => putRunEntry(layer.remotes, ws.cacheScope, name, body)
        : undefined,
      nodes,
      keyOnly,
      ...(outsideWriters !== undefined ? { outsideWriters } : {}),
      ...(configured !== undefined ? { configured } : {}),
      excluded,
      gitFilesCache: git.gitFilesCache,
      ...(git.dependents !== undefined ? { dependents: git.dependents } : {}),
      empty: nodes.size === 0 ? 'empty-graph' : null,
    }
  } catch (err) {
    await teardownPlugins(plugins, warnOf(log))
    cache.close()
    throw err
  } finally {
    unowe()
  }
}

/**
 * The workspace a run starts from: its root, its declared plugins, where
 * its cache lives, and its projects, with the lock read and git's walk
 * started as early as they can be.
 */
async function startWorkspace(options: CoreRunOptions, log: Logger, planning: boolean) {
  // A claimed root file is read once. A watch cycle is a new run and reads
  // them afresh.
  const reads: LoadReads = new Map()
  const workspaceRoot = await findWorkspaceRoot(options.cwd)
  // The lock is where a run's projects come from: its read (1.1 MB, ~10 ms at
  // 1,000 projects) starts here, overlapping the workspace config's evaluation.
  // A missing or malformed lock refuses at discovery.
  const reused =
    options.handoff?.discovered?.root === workspaceRoot ? options.handoff?.discovered : undefined
  const readLock =
    (reused !== undefined ? discoveryOf(reused.projects).lock : undefined) ??
    lockReader(workspaceRoot)
  if (reused === undefined) void readLock().catch(() => {})
  // An unscoped run (bare task names, no scope) enumerates the whole tree
  // whatever the configs say, so git starts here, needing only the root, and
  // overlaps discovery, the cache open and config evaluation: its ~60 ms is a
  // warm 1,000-project run's floor. A scoped run waits for its pathspecs,
  // unless it already names more projects than pathspecs scope.
  const wholeTree =
    (options.projects === undefined || options.projects.length > MAX_SCOPED_PATHSPECS) &&
    options.tasks.some((spec) => spec.indexOf('#') <= 0)
  // A `discover` hook that reads the worktree (nx()'s graph key) starts the
  // whole-tree enumeration here; the run reuses it instead of walking twice.
  const git =
    (reused !== undefined ? discoveryOf(reused.projects).git : undefined) ??
    lazyGitEnumeration(workspaceRoot)
  if (wholeTree) void git.start()
  const {
    workspaceConfig,
    plugins,
    branch: branchFacts,
  } = (reused !== undefined ? discoveryOf(reused.projects).workspace : undefined) ??
  (await loadWorkspacePlugins(workspaceRoot, warnOf(log)))
  mark('workspace config')
  const baseBranch = configuredBaseBranch(workspaceConfig)
  const cacheScope =
    options.cacheScope ??
    resolveCacheScope(
      workspaceRoot,
      branchFacts.trusted === true ? null : branchFacts.scope,
      plugins.some((p) => p.cache !== undefined),
      baseBranch,
    )
  let learnedBranch: string | null | undefined
  const branch = (): string | null =>
    learnedBranch === undefined
      ? (learnedBranch = currentBranch(workspaceRoot, workspaceConfig, options.branch))
      : learnedBranch
  // `--cache-dir` overrides the workspace `cache.dir` and the `.vx/cache`
  // default, relative to cwd. A named dir holds everything; the default shares
  // entries through the user's store.
  const cacheDir = options.cacheDir
    ? path.resolve(options.cwd, options.cacheDir)
    : resolveCacheDir(workspaceRoot, workspaceConfig)
  // Before any racy window is judged: a file system behind this process's clock
  // dated a mid-command edit before the command (fs-clock.ts). A plan makes
  // no cache dir.
  measureFsClockLag(
    planning ? clockDir(cacheDir, workspaceRoot) : cacheDir,
    path.join(workspaceRoot, '.vx'),
  )
  // Asked now, read when the cache opens: a repository with no remote is
  // named by its root commit, a git spawn the discovery below overlaps.
  const storeRoot = options.cacheDir ? null : resolveStoreRoot(workspaceRoot, workspaceConfig)
  const discovering =
    reused !== undefined
      ? Promise.resolve(reused.projects)
      : discoverProjects(workspaceRoot, readLock, git)
  const projectMetas = await discovering
  mark('discover projects')
  return {
    reads,
    workspaceRoot,
    reused,
    readLock,
    git,
    workspaceConfig,
    plugins,
    branchFacts,
    baseBranch,
    cacheScope,
    branch,
    cacheDir,
    storeRoot,
    projectMetas,
  }
}
type Workspace = Awaited<ReturnType<typeof startWorkspace>>

/** The package graph and which projects' configs the run's task specs need. */
function scopeOf(options: CoreRunOptions, ws: Workspace) {
  const { reused, projectMetas } = ws
  // Scoped config loading: evaluating 1,090 configs costs ~200 ms, the dominant
  // fixed cost of small runs. Only in-scope projects, their dependency closure
  // (which bounds `^task`) and projects a `pkg#task` names can add nodes, so
  // only those are evaluated. Like Turbo, a broken config elsewhere fails a
  // scoped run only once it enters scope.
  const packageGraph =
    (reused !== undefined ? discoveryOf(reused.projects).graph : undefined) ??
    buildPackageGraph(projectMetas)
  // Seeds: the explicit scope plus anchored `pkg#task` targets. With no scope,
  // bare names fan out across the workspace; when every spec is anchored, the
  // anchors are the scope. `vx run //#lint` is Turbo's root-project task.
  const root = path.resolve(ws.workspaceRoot)
  const rootName = projectMetas.find((m) => path.resolve(m.dir) === root)?.name
  const tasks =
    rootName === undefined
      ? options.tasks
      : options.tasks.map((t) => (t.startsWith('//#') ? `${rootName}#${t.slice(3)}` : t))
  const anchored: string[] = []
  let hasBare = false
  for (const spec of tasks) {
    const hashIdx = spec.indexOf('#')
    if (hashIdx > 0) anchored.push(spec.slice(0, hashIdx))
    else hasBare = true
  }
  const seeds: 'all' | string[] =
    options.projects !== undefined ? [...options.projects, ...anchored] : hasBare ? 'all' : anchored
  // Its own mark: the package graph (3-8 ms at 1,000 projects) was charged to
  // `open cache` (~1 ms), sending profilers to the wrong code.
  mark('package graph')
  return { packageGraph, tasks, seeds }
}
type Scope = ReturnType<typeof scopeOf>

/**
 * The local cache, opened under the run's policy, and the root files the
 * plugins claim, read before any task can rewrite them.
 */
async function openStore(
  options: CoreRunOptions,
  log: Logger,
  ws: Workspace,
  beforeOpen:
    | ((workspaceRoot: string, sharedCacheDir: string | undefined) => Promise<void>)
    | undefined,
  planning: boolean,
) {
  const { workspaceRoot, workspaceConfig, plugins, cacheDir, git } = ws
  const workspacePolicy = workspaceCachePolicy(workspaceConfig)
  const asked =
    options.cache ?? applyCacheFlags(workspacePolicy ?? FULL_CACHE_POLICY, options.cacheFlags)
  // A laptop reads the shared cache but writes it only when a policy names the
  // remote: a key holds only declared inputs, so a laptop's write could be
  // replayed on CI.
  const readOnly =
    options.handoff?.remoteReadOnlyByDefault === true &&
    !(options.cache === undefined && namesRemote(workspaceConfig?.cache?.policy))
  const wanted: CachePolicy = readOnly ? { ...asked, remoteWrite: false } : asked
  const resolvedStore = await ws.storeRoot
  // A cache directory with no store may be another workspace's too: the
  // run holds it shared (`holdCacheDir`).
  await beforeOpen?.(workspaceRoot, resolvedStore === null ? cacheDir : undefined)
  // A plan with no remote writes nothing: it reads the index as the run would
  // (another schema's as empty, `'preview'`) and upserts no memo. One with a
  // remote keeps the hits it finds, so the next `vx run` GETs them before its
  // own probe answers.
  const planReadOnly =
    planning &&
    (!wanted.remoteRead ||
      (options.remoteCache === undefined && !plugins.some((p) => p.cache !== undefined)))
  const openCache = (): Cache =>
    new Cache(
      cacheDir,
      { read: wanted.localRead, write: wanted.localWrite && !planReadOnly },
      workspaceRoot,
      resolveSetting('cache.artifactCeiling', workspaceConfig).value as number | undefined,
      planReadOnly ? 'preview' : 'open',
      resolvedStore,
      {
        embeddings: (resolveSetting('cache.store.embeddings', workspaceConfig).value ??
          DEFAULT_STORE.embeddings) as number,
        decompress: (resolveSetting('cache.store.decompress', workspaceConfig).value ??
          DEFAULT_STORE.decompress) as boolean,
      },
    )
  // A `vx cache clean` in another checkout holds the shared store until it has
  // deleted it: the run waits its turn, then opens the store.
  let localCache: Cache
  for (let said = false; ; await Bun.sleep(50)) {
    try {
      localCache = openCache()
      break
    } catch (err) {
      if (resolvedStore == null || (err as { code?: unknown }).code !== 'SQLITE_BUSY') throw err
    }
    if (!said) {
      said = true
      warnOf(log)(`[vx] waiting for a vx cache clean of ${resolvedStore} to finish…`)
    }
  }
  for (const line of localCache.replaced) warnOf(log)(`[vx] ${line}`)
  const unwritable = localCache.readOnlyNotice()
  if (unwritable !== null) warnOf(log)(`[vx] ${unwritable}`)
  const policy: CachePolicy = unwritable === null ? wanted : { ...wanted, localWrite: false }
  // The root files the plugins claim (`VxPlugin.fingerprint`), whose bytes
  // their claimants fold: read now so a task that rewrites one is caught.
  const fingerprintsAt = Date.now()
  const claimed = [...fingerprintClaims(plugins).keys()]
  const claimedBytes = await readClaimedFiles(workspaceRoot, claimed, ws.reads)
  // What `vx lock` recorded of them: a run keys from it (locked-digests.ts).
  // The discovery read it beside the lock (`lockedDependencies`).
  const dependenciesLock =
    claimed.length > 0 ? ws.readLock().then((lock) => lockedDependencies(lock)!) : null
  dependenciesLock?.catch(() => {})
  // A whole-tree run's blob-size check starts with the cache, beside config
  // load and graph build: after them, a cold 100-package run waited 40-50 ms
  // before its first task.
  if (git.started !== undefined) {
    localCache.memo.holdBlobSizes()
    git.started.then((e) => checkBlobSizes(e, localCache.memo)).catch(() => {})
  }
  mark('open cache')
  // The extra files (a patch a lockfile names) keys folded, with their hashes:
  // filled when the key stage reads them, checked again at the run's end.
  const keyedExtras = new Map<string, string>()
  return {
    localCache,
    policy,
    fingerprintsAt,
    claimed,
    claimedBytes,
    dependenciesLock,
    keyedExtras,
  }
}
type Store = Awaited<ReturnType<typeof openStore>>

/** The configs in scope, from the lock; `everyProject` loads the rest when a refusal needs them. */
async function loadScope(
  options: CoreRunOptions,
  log: Logger,
  ws: Workspace,
  scope: Scope,
  localCache: Cache,
) {
  const { projectMetas, readLock } = ws
  // Configs load from .vx/projects.lock with no evaluation; only `vx lock`
  // evaluates (docs/design/config-lock-2026-06.md). Read once, and only if
  // needed: the CLI's selection may have staged every config already
  // (`handoff.staged`).
  const staged = options.handoff?.staged
  const allStaged =
    staged !== undefined &&
    projectMetas.every(
      (m) => typeof m.configPath !== 'string' || m.configPath === '' || staged.has(m.name),
    )
  if (!allStaged) await readLock()

  const loadArgs = {
    workspaceRoot: ws.workspaceRoot,
    cacheDir: ws.cacheDir,
    plugins: ws.plugins,
    projectMetas,
    packageGraph: scope.packageGraph,
    configs: readLock,
    warn: warnOf(log),
    sparseLater: true,
  }
  let loaded: LoadedProjects
  try {
    loaded = await loadProjects({
      ...loadArgs,
      seeds: scope.seeds,
      closure: true,
      ...(options.handoff?.staged !== undefined ? { staged: options.handoff?.staged } : {}),
    })
  } catch (err) {
    // The cache opened before the configs loaded; a config error must not
    // leak the handle.
    localCache.close()
    throw err
  }
  const { projects, configured: projectsWithConfigs, sparseLeft } = loaded
  mark('load configs')
  const everyProject = (): Promise<LoadedProjects> =>
    loadProjects({ ...loadArgs, seeds: 'all', closure: false, staged: projects })
  return { allStaged, projects, projectsWithConfigs, everyProject, sparseLeft }
}
type Load = Awaited<ReturnType<typeof loadScope>>

/**
 * What the task specs ask for over the loaded projects, and what is said
 * of a name they cannot find: unresolved, declared elsewhere, or hinted at.
 */
async function judgeRequests(options: CoreRunOptions, ws: Workspace, scope: Scope, load: Load) {
  const { projectMetas } = ws
  const { tasks } = scope
  const { projects, projectsWithConfigs, everyProject } = load
  // A config the load left out may declare what nothing loaded does. Asked by
  // name, never count: a config-less project counts as loaded.
  const partialLoad = projectsWithConfigs.some((m) => !projects.has(m.name))
  // Asked on a refusal only: a scope never loads a config-less project
  // nothing configured reaches.
  const taskless = (name: string): boolean =>
    !projects.has(name) &&
    projectMetas.some((m) => m.name === name) &&
    !projectsWithConfigs.some((m) => m.name === name)

  // Boundaries consider every project, loaded or not: a config-less one keys
  // its files under its default `build`, so a parent's glob that folded or
  // cleaned them crossed a boundary.
  const nestedDirsByProject = computeNestedProjectDirs(projectMetas)
  const worktrees = worktreeWalls(ws.workspaceRoot)
  const nestedWorkspaces = [...(discoveryOf(projectMetas).walls ?? []), ...worktrees]
  setNestedWorktrees(
    ws.workspaceRoot,
    worktrees.map((dir) => relPosix(ws.workspaceRoot, dir)),
  )
  if (nestedWorkspaces.length > 0)
    outputWalls.set(nestedDirsByProject, computeNestedProjectDirs(projectMetas, nestedWorkspaces))

  const candidateProjects = options.projects
    ? options.projects.filter((p) => projects.has(p))
    : [...projects.keys()]

  // A bare name skips the default `build`: it runs nothing, and `vx run build`
  // in a project declaring none ran 0 tasks, exit 0. `^build` and `lib#build`
  // still reach it.
  const requested = expandRequested(tasks, candidateProjects, projects, isDefaultBuild)
  let unresolvedTasks = unresolvedRequests(tasks, candidateProjects, projects, isDefaultBuild)
  // A diff touching only config-less projects loads none: every bare name is
  // still to judge, or a typo ran nothing, exit 0.
  if (options.handoff?.selectedByDiff === true && candidateProjects.length === 0)
    unresolvedTasks = [...new Set([...tasks.filter((t) => !t.includes('#')), ...unresolvedTasks])]
  if (options.handoff?.selectedByDiff === true && unresolvedTasks.some((t) => !t.includes('#'))) {
    // A name a loaded project declares is no typo, even if the load was
    // partial. Only what is still unjudged pays for the rest of the workspace.
    unresolvedTasks = undeclaredIn(unresolvedTasks, projects)
    if (partialLoad && unresolvedTasks.some((t) => !t.includes('#'))) {
      unresolvedTasks = await declaredNowhere(unresolvedTasks, everyProject)
    }
  }
  // Run inside a project lacking the task, the run said no project declares it.
  // Only a failing run pays for the rest of the workspace.
  let declaredElsewhere: string[] = []
  // A scope with no project to ask (a member with no vx config) leaves
  // every requested name unjudged.
  const bare = (candidateProjects.length === 0 ? tasks : unresolvedTasks).filter(
    (t) => !t.includes('#'),
  )
  if (
    options.projects !== undefined &&
    options.handoff?.selectedByDiff !== true &&
    bare.length > 0
  ) {
    let nowhere = undeclaredIn(bare, projects)
    if (nowhere.length > 0 && partialLoad) {
      nowhere = await declaredNowhere(nowhere, everyProject)
    }
    declaredElsewhere = bare.filter((t) => !nowhere.includes(t))
  }
  // A `pkg#task` run loads pkg's closure alone, so a typo'd pkg (or Nx's short
  // name) got no "did you mean". Only a failing run pays for the rest.
  let hintProjects: ReadonlyMap<string, ProjectEntry> = projects
  // Likewise a bare name no project in scope declares: "no project declares it"
  // must be true of the workspace.
  if (
    unresolvedTasks.some((t) => {
      const at = t.indexOf('#')
      return at > 0 && !projects.has(t.slice(0, at))
    }) ||
    (unresolvedTasks.some((t) => !t.includes('#')) && !declaresAny(projects)) ||
    // A typo in a partial load: its nearest name may be declared outside it.
    (partialLoad && unresolvedTasks.some((t) => !t.includes('#') && !declaredElsewhere.includes(t)))
  ) {
    try {
      hintProjects = (await everyProject()).projects
    } catch {
      // A config the scope skipped fails to load: no hint, the run's refusal stands.
    }
  }
  return {
    partialLoad,
    taskless,
    nestedDirsByProject,
    requested,
    unresolvedTasks,
    declaredElsewhere,
    hintProjects,
  }
}
type Asked = Awaited<ReturnType<typeof judgeRequests>>

/** The cache the run reads and writes: the local one, layered over the run's remotes. */
async function openLayer(options: CoreRunOptions, log: Logger, ws: Workspace, store: Store) {
  const { workspaceRoot, plugins } = ws
  const { localCache, policy } = store
  // Cache precedence: an injected remote layer (`RunOptions.remoteCache`, from
  // an agent already holding a client) wins, then a plugin's `cache`, then
  // local alone. Core ships no wire client (docs/patterns.md § Remote cache
  // wire). Injection winning avoids double-wrapping.
  let cache: CacheLayer
  const remotes: ResolvedRemote[] = []
  if (options.remoteCache) {
    remotes.push({
      remote: options.remoteCache,
      read: policy.remoteRead,
      write: policy.remoteWrite,
      onError: (err) => warnOf(log)(`[vx] remote cache: ${err.message}`),
    })
  }
  // An injected remote is no plugin's: nothing reads refs for it.
  const refs = options.remoteCache
    ? []
    : cacheRefs(workspaceRoot, ws.baseBranch, ws.branchFacts.refs)
  // A factory that hangs strands the run, or a signal ends it: the
  // factories that ran are owed their teardown.
  const unowe = owedIfStranded(() => teardownPlugins(plugins, warnOf(log)))
  try {
    // Read here, not with the run's other settings: the lanes are built with it.
    const uploadConcurrency = resolveSetting(
      'cache.concurrency.upload',
      ws.workspaceConfig,
      options.uploadConcurrency,
    ).value as number | undefined
    cache = options.remoteCache
      ? new LayeredCache(localCache, remotes, uploadConcurrency)
      : await resolveCache(plugins, {
          workspaceRoot,
          cacheDir: ws.cacheDir,
          warn: warnOf(log),
          scope: ws.cacheScope,
          refs,
          localCache,
          policy,
          remotes,
          ...(uploadConcurrency !== undefined ? { uploadConcurrency } : {}),
        })
  } catch (err) {
    // A cache plugin that throws or breaks the contract is refused by name,
    // closing the local handle and what other factories opened.
    await teardownPlugins(plugins, warnOf(log))
    localCache.close()
    throw err
  } finally {
    unowe()
  }
  // Ask the layer, don't infer: identity against `localCache` is true for any
  // pass-through decorator with no remote, skipping the clamp below.
  // `hasRemote` is the layer's own answer.
  const hasRemoteLayer = cache.hasRemote === true
  return { cache, remotes, refs, hasRemoteLayer }
}
type Layer = Awaited<ReturnType<typeof openLayer>>

/**
 * The task graph the requests build, narrowed to what `--affected`'s diff
 * reaches; or `'none-affected'` when it reaches no request.
 */
async function buildGraph(
  options: CoreRunOptions,
  log: Logger,
  ws: Workspace,
  scope: Scope,
  load: Load,
  asked: Asked,
  hashCache: HashCache,
  cache: CacheLayer,
) {
  const { workspaceRoot, workspaceConfig, plugins, projectMetas } = ws
  const { projects, everyProject } = load
  const { requested, partialLoad } = asked
  // The whole graph, whatever `--exclude-dependencies` says: dropped tasks are
  // still keyed (excluded-keys.ts). A scoped load is not the whole workspace,
  // so a `^name` nothing loaded declares is handed back, not refused. Graph
  // rules are `vx lock`'s; `exclusiveOutputs: false` still asks for addition
  // marks.
  const graphRules: GraphRules = { ...runRules(workspaceConfig), locked: true }
  const unproven: Array<[taskId: string, name: string]> = []
  // Every config is the lock's when it was read: a `project` plugin's
  // edits are the lock's record too (graph-memo.ts).
  const lock =
    hashCache.folds !== undefined && options.handoff?.staged === undefined && !load.allStaged
      ? lockDigest(await ws.readLock())
      : undefined
  const graphMemo: GraphMemo | undefined =
    lock === undefined
      ? undefined
      : {
          folds: hashCache.folds!,
          lock,
          metas: projectMetas,
          sandbox: plugins.some((p) => p.sandbox !== undefined),
        }
  const graphOf = (req: typeof requested) => {
    const built = memoGraph(
      {
        projects,
        packageGraph: scope.packageGraph,
        requested: req,
        workspaceRoot,
        rules: graphRules,
        ...(partialLoad
          ? { undeclaredDeps: (id: string, name: string) => void unproven.push([id, name]) }
          : {}),
      },
      graphMemo,
    )
    hashCache.graph = built.token
    return built.nodes
  }
  let nodes = graphOf(requested)
  const hasGraphHook = hasHook(plugins, 'graph')
  const graphStage = (of: Map<string, TaskNode>): Promise<void> =>
    applyGraphStage(plugins, of, {
      workspaceRoot,
      cacheDir: ws.cacheDir,
      projectMetas,
      warn: warnOf(log),
      rules: graphRules,
      refuseEmpty: true,
    })
  // `--affected` selects over the final graph: a `graph` hook's edge or input
  // moves a key, so hooks run first over every candidate.
  const hooksFirst = hasGraphHook && options.affected !== undefined
  // `--affected` keeps a bare request only when the diff reaches its
  // closure; a `pkg#task` the user named runs as it always does.
  if (options.affected !== undefined) {
    const before = hooksFirst ? new Set(nodes.keys()) : null
    if (hooksFirst) await graphStage(nodes)
    const kept = keptByAffected(
      nodes,
      requested,
      options.affected,
      projects,
      scope.packageGraph,
      workspaceRoot,
      {
        named: new Set(scope.tasks.filter((t) => t.includes('#'))),
        outright: new Set(options.handoff?.selectedOutright),
        before: options.handoff?.affectedBefore,
      },
      options.handoff?.affectedReasons && { reasons: options.handoff?.affectedReasons },
    )
    if (kept.length === 0) return 'none-affected' as const
    if (before !== null) {
      const askedIds = new Set(requested.map((r) => `${r.project}#${r.task}`))
      // What a hook added or asked for is the plugin's choice, kept as it
      // would be on a run without the diff.
      const roots = [
        ...kept.map((r) => `${r.project}#${r.task}`),
        ...[...nodes.values()]
          .filter((n) => !before.has(n.id) || (n.requested && !askedIds.has(n.id)))
          .map((n) => n.id),
      ]
      pruneToClosure(nodes, new Set(roots))
      for (let i = unproven.length - 1; i >= 0; i--)
        if (!nodes.has(unproven[i]![0])) unproven.splice(i, 1)
    } else if (kept.length < requested.length) {
      unproven.length = 0
      nodes = graphOf(kept)
    }
  }
  // A project a sparse checkout left out is refused only now, when a task
  // the run kept or one it depends on is its.
  const refusal = sparseNeeded(load, nodes, workspaceRoot)
  if (refusal !== undefined) {
    cache.close()
    throw refusal
  }
  if (unproven.length > 0) await refuseUndeclaredDeps(unproven, everyProject)
  // An `--exclude-dependencies` name no project declares is refused like any
  // other typed name (`=biuld` ran the whole chain). After the graph, so a
  // config error is named first.
  const excludeNames = options.excludeDependencies
  if (Array.isArray(excludeNames) && excludeNames.length > 0) {
    const declared = new Set<string>()
    for (const p of projects.values())
      for (const t of Object.keys(p.config.tasks ?? {})) declared.add(t)
    let unknown = excludeNames.filter((n) => !declared.has(n))
    if (unknown.length > 0 && partialLoad) {
      unknown = await declaredNowhere(unknown, everyProject)
    }
    if (unknown.length > 0) {
      cache.close()
      // A `pkg#task` is not a name: the flag drops a name's edges everywhere.
      const hints = new Set<string>()
      for (const n of unknown) {
        const bare = n.slice(n.lastIndexOf('#') + 1)
        const named =
          bare !== n &&
          (declared.has(bare) ||
            (partialLoad && (await declaredNowhere([bare], everyProject)).length === 0))
        const hint = named ? bare : nearest(bare, declared)
        if (hint !== undefined) hints.add(hint)
      }
      const hint = hints.size === 0 ? '' : ` Did you mean ${[...hints].join(', ')}?`
      const ids = unknown.some((n) => n.includes('#'))
        ? ' It takes task names, not project#task.'
        : ''
      throw new UserError(
        `--exclude-dependencies names a task no project declares: ${unknown.join(', ')}.${ids}${hint}`,
      )
    }
  }
  // Git's enumeration, then the plugins' stages, each its own timing row, so a
  // plugin's key stage is not hidden in graph building.
  mark('build graph')
  /** The graph of some tasks alone, over `from`; one whose dependency is not there goes without it. */
  const graphBeside = (from: typeof projects, req: typeof requested): Map<string, TaskNode> =>
    buildTaskGraph({
      projects: from,
      packageGraph: scope.packageGraph,
      requested: req,
      workspaceRoot,
      rules: graphRules,
      refusals: [],
    })
  return { nodes, graphRules, hasGraphHook, hooksFirst, graphStage, graphBeside }
}
type Graph = Exclude<Awaited<ReturnType<typeof buildGraph>>, 'none-affected'>

/** Whether `--exclude-dependencies` names anything to drop. */
function excludes(options: CoreRunOptions): boolean {
  const exclude = options.excludeDependencies
  return exclude !== undefined && (exclude === 'all' || exclude.length > 0)
}

/** The tasks whose hit is proved file by file (`currentHit`), with where their files are. */
function* warmable(nodes: Iterable<TaskNode>): Generator<readonly [string, string]> {
  for (const n of nodes) {
    const { files, workspaceFiles } = n.config.outputs ?? {}
    if (n.config.cache !== true || (files?.length ?? 0) + (workspaceFiles?.length ?? 0) === 0)
      continue
    yield [n.id, n.projectDir]
  }
}

/**
 * Git's file lists for the graph's projects, in one walk, and the
 * dependents count taken while git's blob-size check runs.
 */
async function enumerateGit(
  options: CoreRunOptions,
  ws: Workspace,
  store: Store,
  asked: Asked,
  graph: Graph,
  hashCache: HashCache,
  countDependents: boolean,
) {
  const { workspaceRoot, cacheDir, git, plugins } = ws
  const { localCache } = store
  const { nodes } = graph
  const gitFilesCache = new GitFilesCache()
  gitFilesCache.vxDirs = withinRoot(workspaceRoot, cacheDir)
  // One `git ls-files` at the root, partitioned by project: a spawn per project
  // is the dominant cold-start cost. `inputs.workspaceFiles` makes it unscoped,
  // with a workspace-wide partition. Only over projects that own a task: a
  // scoped run loads its closure for `^`, and walking all of it cost ~60 ms
  // where one pathspec takes ~7. A node a `graph` hook adds elsewhere keys
  // through `resolveFiles`' own spawn.
  const graphDirs = new Set<string>()
  let usesWorkspaceInputs = false
  for (const n of nodes.values()) {
    graphDirs.add(n.projectDir)
    if ((n.config.inputs?.workspaceFiles?.length ?? 0) > 0) usesWorkspaceInputs = true
  }
  const projectDirs = [...graphDirs]
  // A committed file under root outputs is in the key (`resolveInputs`).
  const rootHeads = usesWorkspaceInputs
    ? []
    : rootOutputHeads([...nodes.values()].map((n) => n.config))
  const enumerating =
    git.started ??
    startGitEnumeration(
      workspaceRoot,
      gitPathspecs(
        workspaceRoot,
        projectDirs,
        usesWorkspaceInputs || rootHeads === undefined,
        rootHeads,
      ),
    )
  // While git walks: the gate's pass over every task cost 2-8 ms at
  // 1,000 projects when it ran before the spawn.
  const settleIgnored = askIgnoredOutputs(gatedOutputs(nodes, workspaceRoot), workspaceRoot, nodes)
  // While git walks, too: the rows and stats a warm hit is proved by.
  let answered = false
  const answer = (): void => {
    answered = true
  }
  enumerating.then(answer, answer)
  const warming = localCache.memo.warmOutputs(
    warmable(nodes.values()),
    () => answered,
    workspaceRoot,
  )
  warming.catch(() => {})
  const enumeration = await enumerating
  localCache.memo.holdBlobSizes()
  const applied = applyGitEnumeration(
    enumeration,
    workspaceRoot,
    projectDirs,
    gitFilesCache,
    usesWorkspaceInputs,
    localCache.memo,
  )
  // Count dependents while `cat-file` runs (~80 ms of idle wait on a cold
  // 8,002-task run). Only when nothing below edits the nodes.
  const dependents =
    !countDependents ||
    (graph.hasGraphHook && !graph.hooksFirst) ||
    hasHook(plugins, 'key') ||
    excludes(options)
      ? undefined
      : graphCounts(nodes, hashCache.folds, hashCache.graph)
  await applied
  await settleIgnored(gitFilesCache, enumeration)
  const loose = [...enumeration.edited, ...(enumeration.untracked ?? [])]
  gitFilesCache.listedAtStart = {
    links: enumeration.links,
    loose: enumeration.untracked === null ? undefined : loose,
    ignored: enumeration.ignored,
  }
  gitFilesCache.outputLinks = rootOutputLinks(nodes, workspaceRoot, enumeration.links, loose)
  gitFilesCache.readerLinks = readerLinks(nodes, workspaceRoot, enumeration.links, loose)
  await warming
  mark('git enumeration')
  return { gitFilesCache, dependents, nestedDirsByProject: asked.nestedDirsByProject }
}
type Enumerated = Awaited<ReturnType<typeof enumerateGit>>

/** The refusal of a run whose graph holds a task of a project a sparse checkout left out. */
function sparseNeeded(
  load: Load,
  nodes: ReadonlyMap<string, TaskNode>,
  workspaceRoot: string,
): UserError | undefined {
  if (load.sparseLeft === undefined) return undefined
  const needed = new Map<string, SparseLeft>()
  for (const n of nodes.values()) {
    const left = load.sparseLeft.get(n.projectName)
    if (left !== undefined) needed.set(left.name, left)
  }
  return needed.size > 0 ? sparseRefusal(workspaceRoot, [...needed.values()]) : undefined
}

/**
 * The `graph` and `key` stages, the refusals that read the final nodes, and the
 * `--exclude-dependencies` split.
 */
async function applyKeyStages(
  options: CoreRunOptions,
  log: Logger,
  ws: Workspace,
  store: Store,
  load: Load,
  asked: Asked,
  graph: Graph,
  enumerated: Enumerated,
  hashCache: HashCache,
  cache: CacheLayer,
): Promise<Pick<PreparedRun, 'keyOnly' | 'excluded' | 'outsideWriters' | 'configured'>> {
  const { workspaceRoot, cacheDir, plugins, projectMetas } = ws
  const { nodes, hasGraphHook, hooksFirst } = graph
  const { gitFilesCache } = enumerated
  const { nestedDirsByProject } = asked
  if (hasGraphHook && !hooksFirst) {
    await graph.graphStage(nodes)
    // A hook's task or edge into a left-out project is refused as one the
    // run asked for.
    const refusal = sparseNeeded(load, nodes, workspaceRoot)
    if (refusal !== undefined) throw refusal
  }
  // An upstream run without the dependants that add to its outputs still
  // ignores their additions (`markOutsideAdditions`): over every project, in a
  // workspace that allows it.
  let outsideWriters: PreparedRun['outsideWriters']
  let configured: PreparedRun['configured']
  if (graph.graphRules.exclusiveOutputs === false) {
    const every = asked.partialLoad ? (await load.everyProject()).projects : load.projects
    markOutsideAdditions(nodes, every, workspaceRoot)
    configured = (id) => {
      const [project, task] = splitTaskId(id)
      return Object.hasOwn(every.get(project)?.config.tasks ?? {}, task)
    }
    const adders = new Set([...nodes.values()].flatMap((n) => n.outsideAdders ?? []))
    if (adders.size > 0)
      outsideWriters = () =>
        graph.graphBeside(
          every,
          [...adders].map((n) => ({ project: n.projectName, task: n.taskName })),
        )
  }
  // Args after `--` go to requested commands only; with none among them
  // they reached nothing and the run passed, the `--watch` unheard.
  if ((options.forwardArgs?.length ?? 0) > 0) {
    const requestedNodes = [...nodes.values()].filter((n) => n.requested)
    // One command's args (M, 2026-11-22): a --all or --filter run that asks
    // for the task in several projects cannot say whose they are.
    if (requestedNodes.length > 1) {
      const ids = requestedNodes.map((n) => n.id)
      const named = ids.length > 3 ? `${ids.slice(0, 3).join(', ')}, …` : ids.join(', ')
      throw new UserError(
        `forwarded args (after --) go to one task in one project, and this run asks for ${ids.length}: ${named}; run that task alone, e.g. vx run ${ids[0]} -- …`,
        'VX_E_USAGE',
      )
    }
    if (requestedNodes.length > 0 && requestedNodes.every(isGroupTask)) {
      const ids = requestedNodes.map((n) => n.id)
      const named = ids.length > 3 ? `${ids.slice(0, 3).join(', ')}, …` : ids.join(', ')
      throw new UserError(
        `args after \`--\` reach no task: ${named} ${ids.length === 1 ? 'has' : 'have'} no command (a group); name the task that runs one`,
      )
    }
  }
  // A recorded file no plugin claims now: its claimant was dropped since
  // `vx lock`, and the run keyed no task on what it records, green.
  const unclaimed = await ws.readLock().then(
    (lock) => lockedDependencies(lock)?.files.find((f) => !store.claimed.includes(f)),
    () => undefined,
  )
  if (unclaimed !== undefined)
    throw new UserError(
      `${unclaimed} is in ${DEPENDENCIES_LOCK_NAME} but no plugin claims it: run \`vx lock\``,
      'VX_E_LOCK',
    )
  if (hasHook(plugins, 'key')) {
    const claims = fingerprintClaims(plugins)
    const claimCtx = withExtraHashes(
      {
        workspaceRoot,
        cacheDir,
        warn: warnOf(log),
        projects: projectMetas.map((p) => ({ name: p.name, dir: p.dir })),
      },
      discoveryOf(projectMetas).hashes,
    )
    const locked = await lockedFiles(
      workspaceRoot,
      store.claimed,
      store.claimedBytes,
      await store.dependenciesLock,
      projectMetas,
      async (file, asOf) => {
        if (asOf !== undefined)
          return claimedDigests(claims.get(file)!, file, withRecordedExtras({ ...claimCtx }, asOf))
        const live = await claimedDigests(claims.get(file)!, file, claimCtx)
        for (const [rel, h] of Object.entries(live?.extras ?? {})) store.keyedExtras.set(rel, h)
        return live
      },
    )
    const { hashes } = discoveryOf(projectMetas)
    if (hashes !== undefined) hashes.folds = foldReach(nodes)
    await applyKeyHooks(
      plugins,
      nodes,
      withExtraHashes({ workspaceRoot, cacheDir, warn: warnOf(log), locked }, hashes),
    )
  }
  refuseFiltersThroughGroups(nodes)
  refuseCacheInOutputs(nodes, gitFilesCache.vxDirs, cacheDir, workspaceRoot, nestedDirsByProject)
  // An executor on another machine sees only the run's tasks: told apart by
  // those, a nested project with none in the run was packed with its parent.
  const walls = outputWallsOf(nestedDirsByProject)
  for (const n of nodes.values()) {
    const w = walls.get(n.projectName)
    if (w !== undefined && w.length > 0) n.outputWalls = w
  }
  // The nodes are what the graph token names only while nothing edited them. A
  // `key` hook adds parts alone, which the run's token names (`NODE_PARTS`).
  if (hasGraphHook || excludes(options)) hashCache.graph = undefined
  let keyOnly: ReadonlyMap<string, TaskNode> = new Map()
  let excluded: ReadonlyMap<string, TaskOutcome> = new Map()
  const exclude = options.excludeDependencies
  if (exclude !== undefined && excludes(options)) {
    const split = excludeDependencies(nodes, exclude)
    keyOnly = split.keyOnly
    const dropped = split.dropped
    if (dropped.size > 0) {
      excluded = await keyExcludedDependencies({
        nodes,
        keyOnly,
        dropped,
        cache,
        workspaceRoot,
        forwardArgs: options.forwardArgs,
        nestedDirsByProject,
        gitFilesCache,
        hashCache,
      })
    }
  }
  orderDefaultBuilds(nodes, workspaceRoot, gitFilesCache.ignoredOutputs)
  return {
    keyOnly,
    excluded,
    ...(outsideWriters !== undefined ? { outsideWriters } : {}),
    ...(configured !== undefined ? { configured } : {}),
  }
}

/** Each plugin's `ctx.cache`, and the `schedule` stage's priorities, asked once. */
function pluginAccess(
  log: Logger,
  ws: Workspace,
  store: Store,
  layer: Layer,
  nodes: Map<string, TaskNode>,
) {
  const { localCache, policy } = store
  const pluginCaches = new Map<string, PluginCache>()
  const cacheFor = (plugin: string): PluginCache => {
    let own = pluginCaches.get(plugin)
    if (own === undefined) {
      own = pluginCache(plugin, {
        db: indexDb(localCache),
        policy,
        remotes: layer.remotes,
        scope: ws.cacheScope,
      })
      pluginCaches.set(plugin, own)
    }
    return own
  }
  let scheduled: Promise<ReadonlyMap<string, number>> | undefined
  const priorities = (run?: ScheduleRun): Promise<ReadonlyMap<string, number>> =>
    (scheduled ??= hasHook(ws.plugins, 'schedule')
      ? applyScheduleHooks(
          ws.plugins,
          nodes,
          {
            workspaceRoot: ws.workspaceRoot,
            cacheDir: ws.cacheDir,
            warn: warnOf(log),
            localCache,
            branch: ws.branch(),
            refs: layer.refs,
          },
          cacheFor,
          run,
        )
      : Promise.resolve(new Map()))
  return { cacheFor, priorities }
}

/**
 * The names in `unresolved` no project anywhere declares: anchored `pkg#task`
 * stays; a bare name leaves when an out-of-scope config declares it. A load
 * failure leaves every name, so the guard still speaks.
 */
async function declaredNowhere(
  unresolved: readonly string[],
  load: () => Promise<LoadedProjects>,
): Promise<string[]> {
  let all: LoadedProjects
  try {
    all = await load()
  } catch {
    return [...unresolved]
  }
  return undeclaredIn(unresolved, all.projects)
}

/** Whether any project in `projects` declares a task: its default `build` is none. */
function declaresAny(projects: LoadedProjects['projects']): boolean {
  for (const p of projects.values())
    for (const task of Object.values(p.config.tasks ?? {})) if (!isDefaultBuild(task)) return true
  return false
}

/**
 * The bare names no project in `projects` declares; `a#b` passes through. A
 * bare name never selects a default `build`.
 */
function undeclaredIn(
  unresolved: readonly string[],
  projects: LoadedProjects['projects'],
): string[] {
  const declared = new Set<string>()
  for (const p of projects.values()) {
    for (const [t, task] of Object.entries(p.config.tasks ?? {})) {
      if (!isDefaultBuild(task)) declared.add(t)
    }
  }
  return unresolved.filter((t) => t.includes('#') || !declared.has(t))
}

/**
 * Refuses the first `^name` in `unproven` no project anywhere declares. Reached
 * only when a `^name` found no holder in scope; out-of-scope configs that fail
 * to load leave names unjudged.
 */
async function refuseUndeclaredDeps(
  unproven: ReadonlyArray<readonly [taskId: string, name: string]>,
  load: () => Promise<LoadedProjects>,
): Promise<void> {
  let all: LoadedProjects
  try {
    all = await load()
  } catch {
    return
  }
  const declared = new Set<string>()
  for (const p of all.projects.values()) {
    for (const t of Object.keys(p.config.tasks ?? {})) declared.add(t)
  }
  for (const [id, name] of unproven) {
    if (!declared.has(name)) throw undeclaredDepsError(id, name, declared)
  }
}

/**
 * Drop every node outside the `dependsOn` closure of `roots`, demoting a
 * requested one only a kept task pulls in; `graph` hook edits are kept.
 */
function pruneToClosure(nodes: Map<string, TaskNode>, roots: ReadonlySet<string>): void {
  const keep = new Set<string>()
  const stack = [...roots]
  while (stack.length > 0) {
    const id = stack.pop()!
    // A `pkg#task` the user named is kept, though a hook may have dropped it.
    const node = nodes.get(id)
    if (node === undefined || keep.has(id)) continue
    keep.add(id)
    stack.push(...node.deps)
  }
  for (const [id, n] of nodes) {
    if (!keep.has(id)) nodes.delete(id)
    else if (!roots.has(id)) n.requested = false
  }
}

export const namesRemote = (spec: string | undefined): boolean =>
  spec !== undefined && /remote:[rw]/.test(spec)

/** Each run's output walls, by its `nestedDirsByProject`, when it has a nested workspace. */
const outputWalls = new WeakMap<ReadonlyMap<string, string[]>, ReadonlyMap<string, string[]>>()

/**
 * Where each project's outputs stop: its nested projects and nested workspaces.
 * Its inputs stop at nested projects alone (a worktree under `src/` holds a
 * workspace: folding it costs a miss, leaving it out a stale hit), but cleaning
 * a nested workspace deleted its work.
 */
export function outputWallsOf(
  nestedDirsByProject: ReadonlyMap<string, string[]>,
): ReadonlyMap<string, string[]> {
  return outputWalls.get(nestedDirsByProject) ?? nestedDirsByProject
}

/**
 * The workspace's `cache.policy`, parsed here: the grammar lives in cache,
 * which workspace may not import.
 */
export function workspaceCachePolicy(
  config: WorkspaceConfig | null | undefined,
): CachePolicy | undefined {
  const spec = config?.cache?.policy
  if (spec === undefined) return undefined
  try {
    return parseCachePolicy(spec)
  } catch (err) {
    throw new UserError(
      `.vx/workspace: \`cache.policy\` ${err instanceof Error ? err.message : String(err)}`,
      'VX_E_CONFIG',
    )
  }
}

/**
 * Each remote's `open`, in order, for those the policy lets read or write. One
 * at a time: two terminal prompts must not interleave. A throw warns through
 * its `onError` and turns that remote off. True when no remote is left.
 */
export async function openRemotes(
  remotes: readonly ResolvedRemote[],
  ci: boolean,
  secrets: SecretBroker,
): Promise<boolean> {
  let closed = false
  for (const entry of remotes) {
    if (entry.remote.open === undefined || !(entry.read || entry.write)) continue
    try {
      await entry.remote.open({
        ci,
        warn: (message) => entry.onError?.(new Error(message)),
        ...secrets.for(entry.plugin ?? 'vx'),
      })
    } catch (err) {
      entry.read = false
      entry.write = false
      const e = err instanceof Error ? err : new Error(thrownMessage(err))
      entry.onError?.(e)
      closed = true
    }
  }
  return closed && !remotes.some((r) => r.read || r.write)
}

/**
 * Refuses a cache directory under a task's declared outputs: the output clean
 * deleted the index mid-run, and with `clean: false` saves packed the index
 * into entries that later restored over it. Probed with the walk's matcher, so
 * a `!` take-back keeps the run. Free unless the cache is inside the workspace.
 */
function refuseCacheInOutputs(
  nodes: ReadonlyMap<string, TaskNode>,
  vxDirs: readonly string[],
  cacheDir: string,
  workspaceRoot: string,
  nestedDirsByProject: ReadonlyMap<string, string[]>,
): void {
  const dir = vxDirs[0]
  if (dir === undefined) return
  const under = (base: string) => dir === base || dir.startsWith(base + path.sep)
  const reaches = (globs: readonly string[], base: string, scope: 'project' | 'workspace') => {
    const rel = relPosix(base, dir)
    // By the globs' heads first: a matcher per task was 29 ms of a cached run
    // of 1,000 packages that build into one root folder.
    if (!workspaceInputsReach(globs, [rel])) return false
    const take = restorableOutput(globs, scope)
    return ['cache.db', 'cache.lock'].some((f) => take(rel === '' ? f : `${rel}/${f}`))
  }
  const walls = outputWallsOf(nestedDirsByProject)
  for (const n of nodes.values()) {
    const files = n.config.outputs?.files ?? []
    const ws = n.config.outputs?.workspaceFiles ?? []
    const own =
      files.length > 0 &&
      under(n.projectDir) &&
      !(walls.get(n.projectName) ?? []).some(under) &&
      reaches(files, n.projectDir, 'project')
    if (own || (ws.length > 0 && reaches(ws, workspaceRoot, 'workspace')))
      throw new UserError(
        `cache directory ${cacheDir} lies under the outputs of ${n.id}: its output clean would delete the cache, or its save would pack the cache into its own entry. ${OWN_DIR_HINT}`,
        'VX_E_CONFIG',
      )
  }
}

/**
 * `dir` spelled under `root` as the run spells it, compared through links
 * (macOS `/var/folders`).
 */
function withinRoot(root: string, dir: string): string[] {
  const real = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return path.resolve(p)
    }
  }
  const rel = path.relative(real(root), real(dir))
  const outside = rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)
  return outside ? [] : [path.join(root, rel)]
}
