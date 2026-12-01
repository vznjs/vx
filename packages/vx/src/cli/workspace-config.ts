// The workspace as every verb must see it: the config with the plugin
// `config` stage applied, and the cache dir derived from THAT. The stage
// is documented to shape `cacheDir`; a verb that read the file raw opened
// a directory the run never used — `vx last` found no runs, `vx cache
// prune` pruned nothing, `vx watch` ignored the wrong path.

import path from 'node:path'
import type { WorkspaceConfig } from '../config.js'
import type { LazyGitEnumeration } from '../cache/index.js'
import { statOrAbsent, UserError } from '../util/index.js'
import { sayLine } from '../ui/index.js'
import {
  discoverProjects,
  discoveryOf,
  loadProjects,
  loadWorkspacePlugins,
  lockReader,
} from '../orchestrator/index.js'
import type { BranchFacts, SparseLeft, VxPlugin } from '../orchestrator/index.js'
import {
  buildPackageGraph,
  expandHome,
  type ProjectEntry,
  type ProjectMeta,
  resolveCacheDir,
  resolveStoreRoot,
} from '../workspace/index.js'

interface CliWorkspace {
  workspaceConfig: WorkspaceConfig | null
  plugins: readonly VxPlugin[]
  /** What a plugin's `config` stage said of the branch: its cache scope and base commit. */
  branch: BranchFacts
  /** Setting path → the last plugin whose `config` hook changed it. */
  settingPlugins: ReadonlyMap<string, string>
  /** The plugin that named `branch.base`. */
  basePlugin?: string
  cacheDir: string
  /**
   * The shared store a run opens `cacheDir` with (`resolveStoreRoot`), asked
   * on first call: with no remote, the answer is a git spawn, and a verb that
   * never opens the store (help, show, last) paid it.
   */
  storeRoot: () => Promise<string | null>
}

export const warnToStderr = (message: string): void => {
  sayLine('warn', message)
}

export async function loadCliWorkspace(
  workspaceRoot: string,
  warn: (message: string) => void = warnToStderr,
  /** `vx lock`'s load (`ConfigContext.lock`). */
  lock = false,
): Promise<CliWorkspace> {
  const { workspaceConfig, plugins, branch, settingPlugins, basePlugin } =
    await loadWorkspacePlugins(workspaceRoot, warn, lock)
  return {
    workspaceConfig,
    plugins,
    branch,
    settingPlugins,
    ...(basePlugin !== undefined ? { basePlugin } : {}),
    cacheDir: resolveCacheDir(workspaceRoot, workspaceConfig),
    storeRoot: () => resolveStoreRoot(workspaceRoot, workspaceConfig),
  }
}

/**
 * The workspace's projects as a run discovers them: the lock's, with the
 * plugin `discover` stage it records. No lock is `NO_LOCK`.
 */
export async function discoverCliProjects(
  root: string,
  load: CliLoadOptions = {},
  /** The whole-tree enumeration the caller started; the run reuses it with the discovery. */
  git?: LazyGitEnumeration,
  /** The workspace the verb already loaded: its `config` stage runs once. */
  loaded?: CliWorkspace,
): Promise<ProjectMeta[]> {
  const ws = loaded ?? (await loadCliWorkspace(root, load.warn ?? warnToStderr))
  const projects = await discoverProjects(root, lockReader(root), git)
  discoveredWorkspaces.set(projects, ws)
  discoveryOf(projects).workspace = ws
  return projects
}

/**
 * One reading verb's workspace, each part loaded on first ask and once:
 * the `config` stage, then the discovery over it. A verb whose helpers
 * each loaded their own ran the stage per helper (`vx why`: five times).
 */
export interface VerbWorkspace {
  readonly root: string
  workspace(): Promise<CliWorkspace>
  projects(): Promise<ProjectMeta[]>
}

export function verbWorkspace(root: string): VerbWorkspace {
  let ws: Promise<CliWorkspace> | undefined
  let projects: Promise<ProjectMeta[]> | undefined
  const workspace = (): Promise<CliWorkspace> => (ws ??= loadCliWorkspace(root))
  return {
    root,
    workspace,
    projects: () =>
      (projects ??= workspace().then((loaded) => discoverCliProjects(root, {}, undefined, loaded))),
  }
}

/**
 * The workspace a discovery loaded, by the array it returned: `--affected` asks
 * every run for the claims, and loading the workspace again read its file again
 * (1.5-3.7 ms with no plugin).
 */
const discoveredWorkspaces = new WeakMap<readonly ProjectMeta[], CliWorkspace>()

export function workspaceOfDiscovery(projects: readonly ProjectMeta[]): CliWorkspace | undefined {
  return discoveredWorkspaces.get(projects)
}

/**
 * The cache dir a plugin stage is told: `--cache-dir` resolved against the
 * working directory as the run resolves it (prepare.ts), else the
 * workspace's. The run reuses what these stages answered.
 */
export function stageCacheDir(ws: { cacheDir: string }, load: CliLoadOptions): string {
  return load.cacheDir === undefined ? ws.cacheDir : path.resolve(process.cwd(), load.cacheDir)
}

/**
 * `//#task`, Turbo's root package, as the root project's id: the name discovery
 * gives it, for a verb that reads history by task id.
 */
export async function rootSpelled(at: VerbWorkspace, target: string): Promise<string> {
  if (!target.startsWith('//#')) return target
  const name = await at.projects().then(
    (metas) => metas.find((m) => m.dir === at.root)?.name,
    () => undefined,
  )
  return name === undefined ? target : `${name}#${target.slice(3)}`
}

/**
 * `--cache-dir <path>` / `--cache-dir=<path>` for a verb that reads the
 * cache a run wrote — `why`, `last`, `info`, `cache clean`. Same rules as
 * `vx run`'s: a value is required, and the space form refuses a value
 * that looks like a flag (an unquoted empty shell variable would otherwise
 * swallow the next flag as the path). Returns null when `args[i]` is not
 * this flag; `next` is the index of the last argv slot consumed.
 */
export function parseCacheDirFlag(
  args: readonly string[],
  i: number,
): { cacheDir: string; next: number } | { error: string } | null {
  const a = args[i]!
  if (a !== '--cache-dir' && !a.startsWith('--cache-dir=')) return null
  const v = a === '--cache-dir' ? args[i + 1] : a.slice('--cache-dir='.length)
  if (v === undefined || v === '') return { error: '--cache-dir requires a path' }
  if (a === '--cache-dir' && v.startsWith('-')) {
    return {
      error: `--cache-dir requires a path (got flag ${v}; a path that starts with - needs --cache-dir=${v})`,
    }
  }
  return { cacheDir: expandHome(v), next: a === '--cache-dir' ? i + 1 : i }
}

/**
 * A reading verb's `--cache-dir`, resolved against the working directory. Named
 * explicitly, a directory that is not there is a typo to report, not an empty
 * cache to read.
 */
export function namedCacheDir(override: string): string {
  const dir = path.resolve(process.cwd(), override)
  let st
  try {
    st = statOrAbsent(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ELOOP') throw err
    throw new UserError(
      `--cache-dir ${override}: ${dir} loops back through links and never ends — check the path, or drop --cache-dir to read the workspace's own cache`,
      'VX_E_USAGE',
    )
  }
  if (st === undefined) {
    throw new UserError(
      `--cache-dir ${override}: no such directory (${dir}) — check the path, or drop --cache-dir to read the workspace's own cache`,
      'VX_E_USAGE',
    )
  }
  // A file read as a cache with nothing in it: `no runs yet`.
  if (!st.isDirectory()) {
    throw new UserError(
      `--cache-dir ${override}: ${dir} is a file, not a directory — check the path, or drop --cache-dir to read the workspace's own cache`,
      'VX_E_USAGE',
    )
  }
  return dir
}

/**
 * The cache directory a reading verb opens: `--cache-dir` resolved against
 * cwd exactly as `vx run` resolves it (prepare.ts), else the workspace's —
 * so `vx run --cache-dir X` and `vx last --cache-dir X` read one history.
 */
export async function cliCacheDir(
  at: VerbWorkspace,
  override: string | undefined,
): Promise<string> {
  if (override !== undefined) return namedCacheDir(override)
  return (await at.workspace()).cacheDir
}

/** The run flags a verb's staged load must honour to see what the run sees. */
export interface CliLoadOptions {
  /** `--cache-dir`: the cache dir a plugin's `project` stage is told. */
  cacheDir?: string
  /**
   * Load what each seed's package closure reaches too, as a run does: a
   * config-less package a configured one depends on gets the default
   * `build` there, and a reader that skipped it showed less than a run.
   */
  closure?: boolean
  /**
   * Where a plugin's warning goes, stderr by default. `vx watch` re-reads
   * the configs around every cycle, and the cycle's run says each warning
   * itself: printed per read, one cycle said it seven times.
   */
  warn?: (message: string) => void
  /**
   * Given, a project a sparse checkout left out loads from the lock instead
   * of refusing, and is added here (`LoadProjectsArgs.sparseLater`).
   */
  sparseLeft?: Map<string, SparseLeft>
}

/**
 * The run path's project-config load (`loadProjects`) for a verb that only
 * reads: configs from the lock, the plugin `project` stage applied. `scope`
 * is every project or a list of names; their closure only with `closure`.
 * No lock is `NO_LOCK`, whatever the scope: only `vx lock` evaluates.
 * The workspace a discovery of `metas` loaded is reused: its `config`
 * stage runs once per verb.
 */
export async function loadCliProjects(
  workspaceRoot: string,
  metas: readonly ProjectMeta[],
  scope: 'all' | readonly string[] = 'all',
  opts: CliLoadOptions = {},
): Promise<Map<string, ProjectEntry>> {
  const warn = opts.warn ?? warnToStderr
  const ws = workspaceOfDiscovery(metas) ?? (await loadCliWorkspace(workspaceRoot, warn))
  const { plugins } = ws
  const cacheDir = stageCacheDir(ws, opts)
  const loaded = await loadProjects({
    workspaceRoot,
    cacheDir,
    plugins,
    projectMetas: metas,
    seeds: scope,
    ...(opts.closure === true
      ? { closure: true as const, packageGraph: buildPackageGraph([...metas]) }
      : { closure: false as const }),
    configs: discoveryOf(metas).lock ?? lockReader(workspaceRoot),
    warn,
    ...(opts.sparseLeft !== undefined ? { sparseLater: true } : {}),
  })
  for (const [name, left] of loaded.sparseLeft ?? []) opts.sparseLeft?.set(name, left)
  return loaded.projects
}
