// The workspace doctor's facts — what `vx info` prints and its JSON
// returns: versions, the git status cache, the
// workspace's shape, the plugins and the seams each fills, what a run
// will use (workers, memory) and where those come from, the cache's
// versions and state, the flaky tasks, the lock. One collector, so the
// verb and the agent tool cannot disagree; the CLI renders, this gathers.

import os from 'node:os'
import path from 'node:path'
import {
  cachePolicyEnvRefusal,
  indexDb,
  indexError as readError,
  Cache,
  CACHE_VERSION,
} from '../cache/index.js'
import { SCHEMA_VERSION } from '../index-db/index.js'
import { PLUGIN_HOOKS, type WorkspaceConfig } from '../config.js'
import {
  cgroupCpuQuota,
  cgroupMemoryLimitBytes,
  executablePath,
  gitEnv,
  isUnsupportedBun,
  isUserError,
  machineMemoryBytes,
  allowedCores,
  machineParallelism,
  treeBytes,
} from '../util/index.js'
import { isDefaultBuild } from '../graph/index.js'
import * as ui from '../ui/index.js'
import { vxPath } from '../handoff.js'
import { VERSION } from '../version.js'
import {
  probeSandbox,
  tmpUnderDev,
  unmountable,
  resetSandbox,
  toRealPath,
  untracedReason,
} from '../sandbox/index.js'
import {
  baseBranchEnvRefusal,
  buildPackageGraph,
  cacheScopeEnvError,
  findWorkspaceRoot,
  isCacheScope,
  lockedDependencies,
  lockfilePath,
  resolveCacheDir,
  resolveStoreRoot,
} from '../workspace/index.js'
import { flakyTasks, type FlakyTask, keptHitsSince } from '../history/index.js'
import type { VxPlugin } from './plugin.js'
import { discoverProjects, loadProjects, loadWorkspacePlugins, lockReader } from './projects.js'
import {
  atPath,
  envName,
  parseSettingValue,
  resolveSetting,
  settingRefusal,
  SETTINGS,
  type SettingSource,
} from '../settings.js'

const warnToStderr = (message: string): void => {
  ui.say('warn', message)
}

/** The doctor's facts, typed: what `--format json` prints and the pretty rows render. */
export interface InfoFacts {
  vx: string
  /** The file that ran: the compiled binary, or the source entry. */
  vxPath: string
  /** The vx that handed this call to the project's own (`VX_HANDED_OFF`), else null. */
  handedOffFrom: string | null
  bun: string
  /**
   * False when `bun` is below `MIN_BUN`. A separate field on purpose: `bun`
   * is a machine surface (`vx info --format json`, and a test holds it to
   * `Bun.version` exactly), so the verdict is a boolean here and prose only
   * in the rendered row. What an unsupported runtime breaks is measured in
   * `util/bun-version.ts`.
   */
  bunSupported: boolean
  git: string | null
  /** null when git could not answer. */
  gitStatusCache: { fsmonitor: boolean; untrackedCache: boolean } | null
  workspaceRoot: string
  projects: number
  tasks: number
  /** The default builds a run loads beside `tasks`: `vx show` counts both. */
  defaultBuilds: number
  plugins: Array<{ name: string; seams: string[] }>
  /**
   * The worker count a run defaults to and where it comes from:
   * `run.concurrency` (variable, then workspace), else the cores this process may use — the
   * CPU count capped by a cgroup quota (`cpuQuota`, in cores, null when
   * none binds).
   */
  workers: {
    count: number
    source: 'env' | 'workspace' | 'plugin' | 'cgroup' | 'cores'
    /** The plugin whose `config` hook set it, under source `plugin`; else null. */
    plugin: string | null
    cores: number
    cpuQuota: number | null
  }
  /**
   * What a memory-packing policy budgets: the machine's total capped by
   * the cgroup limit (`cgroupLimitBytes`, null when none binds).
   */
  memory: { usableBytes: number; totalBytes: number; cgroupLimitBytes: number | null }
  cacheDir: string
  /** Bytes on disk under `cacheDir`: the index and run history, and the entries when no store holds them. */
  cacheDirBytes: number
  /** The shared store holding the entries, or null when `cacheDir` holds them. */
  cacheStore: string | null
  /** Bytes on disk under `cacheStore`, shared by the repo's checkouts; null with no store. */
  cacheStoreBytes: number | null
  cacheVersion: string
  schemaVersion: string
  cacheEntries: number
  cacheBytes: number
  /**
   * Why the cache index cannot be read (a file SQLite cannot open, and its
   * fix); null when it reads. While set, the counts it holds read zero.
   */
  cacheIndexError: string | null
  /**
   * Every setting (src/settings.ts) as a run with no flags takes it: its
   * variable's value, else the workspace's (after the `config` stage;
   * source `plugin`, naming it, when a plugin's `config` hook set it),
   * else null with source `default` (docs/schema.md names each default).
   */
  settings: Record<
    string,
    {
      value: string | number | boolean | null
      source: 'env' | 'workspace' | 'plugin' | 'default'
      /** The plugin whose `config` hook set it, with source `plugin`. */
      plugin?: string
      /** Why a run refuses this variable's value; absent when it takes it. */
      refused?: string
    }
  >
  orphans: { artifacts: number; bytes: number }
  runs24h: number
  hits24h: number
  /** Of `hits24h`, the hits that restored outputs; the rest were up to date. */
  restored24h: number
  /** Tasks the retained history shows failing again on a key that failed and passed. */
  flakyTasks: FlakyTask[]
  lockfile: boolean
  /** Why a run refuses the lock that is there; null when it reads it (or there is none). */
  lockError: string | null
  /**
   * Why `.vx/workspace` did not load (its code and message: a syntax error,
   * a plugin hook that threw); null when it loads. While set, every fact the
   * file decides (projects, plugins, settings, a `cache.dir`) is left at what
   * a workspace with no file would read, and `vx info` exits 1.
   */
  workspaceError: { code: string; message: string } | null
  /**
   * Whether this host can run a task's `exec.sandbox`, and how many loaded
   * tasks declare one. A declared sandbox whose runtime cannot start is a
   * hard failure at run time, not a downgrade — so the doctor says so
   * first (root inside a container, a missing bubblewrap, a nested
   * seatbelt), with the probe's own reason. `untraced` is why an available
   * Linux sandbox cannot report the reads it denied (no `strace`, or one
   * that may not attach), else null: the sandbox still enforces, and a task
   * that tolerates a denied read passes with no word of it. `plugin` is
   * whether a sandbox plugin is declared: without one a run drops each
   * `exec.sandbox` and runs the task unsandboxed, so `declared` is what
   * the configs say, not what runs sandboxed.
   */
  sandbox: {
    available: boolean
    reason: string
    declared: number
    untraced: string | null
    plugin: boolean
  }
}

export interface CollectInfoOptions {
  /** `--cache-dir`: report on the cache a run with the same flag uses. */
  readonly cacheDir?: string
  /** Where a warning (a schema reset, a plugin's note) goes. Default: stderr. */
  readonly warn?: (message: string) => void
}

export async function collectInfo(cwd: string, opts: CollectInfoOptions = {}): Promise<InfoFacts> {
  // A variable a run refuses is a fact of the report, not a refusal of it:
  // set aside while the workspace loads, so no deep reader throws on it.
  const refused = refusedSettings()
  for (const r of refused.values()) delete process.env[r.name]
  try {
    const facts = await collectInfoChecked(cwd, opts)
    for (const [p, r] of refused)
      facts.settings[p] = { value: r.raw, source: 'env', refused: r.reason }
    return facts
  } finally {
    for (const r of refused.values()) process.env[r.name] = r.raw
  }
}

/** Settings that are any string to the table, and the rule each is read by: why it refuses a value. */
const OWN_GRAMMAR: Readonly<Record<string, (raw: string) => string | null>> = {
  'cache.policy': cachePolicyEnvRefusal,
  baseBranch: baseBranchEnvRefusal,
  'cache.scope': (raw) => (isCacheScope(raw) ? null : cacheScopeEnvError(raw).message),
}

/** Each set setting variable a run refuses, by path: its name, value and why. */
function refusedSettings(): Map<string, { name: string; raw: string; reason: string }> {
  const out = new Map<string, { name: string; raw: string; reason: string }>()
  for (const s of SETTINGS) {
    if (s.env === false) continue
    const name = envName(s.path)
    const raw = process.env[name]
    if (raw === undefined || raw === '') continue
    if (parseSettingValue(s.kind, raw) === null)
      out.set(s.path, { name, raw, reason: settingRefusal(s.path, name, raw) })
    else {
      const reason = OWN_GRAMMAR[s.path]?.(raw) ?? null
      if (reason !== null) out.set(s.path, { name, raw, reason })
    }
  }
  return out
}

async function collectInfoChecked(cwd: string, opts: CollectInfoOptions): Promise<InfoFacts> {
  const warn = opts.warn ?? warnToStderr
  // Both first: outside a workspace the doctor refuses at once, with no
  // probe (~180 ms) ahead.
  const root = await findWorkspaceRoot(cwd)
  // A workspace file that does not load is a fact of the report, not a
  // refusal of it: the doctor is where a broken setup is diagnosed, and it
  // refused before saying which Bun or sandbox this host has.
  let workspaceError: InfoFacts['workspaceError'] = null
  const workspace = await loadWorkspacePlugins(root, warn).catch((err: unknown) => {
    if (!isUserError(err)) throw err
    workspaceError = { code: err.code, message: err.message }
    return { workspaceConfig: null, plugins: [], branch: {}, settingPlugins: new Map() }
  })
  // The sandbox probe asks nothing of the workspace, so it runs under the
  // loads below instead of after them. Awaited on every path: it resets
  // the runtime it brought up, whose sockets would hold the process open.
  const probing = sandboxProbe(declaresSandbox(workspace.plugins))
  // Rejects only if the reset does; awaited below, never unhandled.
  probing.catch(() => {})
  try {
    return await collectWorkspaceInfo(cwd, root, workspace, workspaceError, opts, probing)
  } catch (err) {
    // The workspace's refusal is the error worth reporting.
    await probing.catch(() => {})
    throw err
  }
}

async function collectWorkspaceInfo(
  cwd: string,
  root: string,
  { workspaceConfig, plugins, settingPlugins }: Awaited<ReturnType<typeof loadWorkspacePlugins>>,
  workspaceError: InfoFacts['workspaceError'],
  opts: CollectInfoOptions,
  probing: Promise<Omit<InfoFacts['sandbox'], 'declared' | 'plugin'>>,
): Promise<InfoFacts> {
  const warn = opts.warn ?? warnToStderr
  const cacheDir =
    opts.cacheDir === undefined
      ? resolveCacheDir(root, workspaceConfig)
      : path.resolve(cwd, opts.cacheDir)
  // The lock's projects: none without a lock, or with one a run would
  // refuse, which is `vx lock`'s to report.
  const lock = lockReader(root)
  // A lock a run refuses is said, not swallowed: "projects lock yes" with no
  // task hid why every run failed.
  let refused: string | null = null
  // Under a workspace file that did not load, no plugin discovered or
  // staged the projects: a count from the lock alone would be another
  // workspace's.
  const held =
    workspaceError !== null
      ? false
      : await lock()
          // The graph beside it too: a conflicted dependencies lock refused the whole report.
          .then(lockedDependencies)
          .then(
            () => true,
            (err: unknown) => {
              if (!isUserError(err)) throw err
              refused = err.message
              return false
            },
          )
  const metas = held ? await discoverProjects(root, lock) : []
  const storeRoot =
    opts.cacheDir === undefined ? await resolveStoreRoot(root, workspaceConfig) : null
  // The index is read first and alone: one SQLite cannot read is a fact
  // of the report, with its fix, not a refusal of it — the doctor is where
  // a broken setup is diagnosed.
  let stats: ReturnType<Cache['stats']> = {
    entryCount: 0,
    totalBytes: 0,
    runCountLast24h: 0,
    hitCountLast24h: 0,
    restoredCountLast24h: 0,
  }
  let orphans = { orphans: 0, orphanBytes: 0, missing: 0, missingBytes: 0 }
  let flaky: FlakyTask[] = []
  let indexError: string | null = null
  let indexStore: string | undefined
  try {
    const cache = new Cache(cacheDir, undefined, undefined, undefined, 'inspect', storeRoot)
    try {
      indexStore = cache.storeDir
      stats = cache.stats()
      // Those of 24 hours no reader has written out as `runs` yet: written here,
      // 1,000 runs of 2,000 hits took 16 s and grew the index from 18 to 300 MB.
      const kept = keptHitsSince(indexDb(cache), Date.now() - 24 * 60 * 60 * 1000)
      stats = {
        ...stats,
        runCountLast24h: stats.runCountLast24h + kept.hits,
        hitCountLast24h: stats.hitCountLast24h + kept.hits,
        restoredCountLast24h: stats.restoredCountLast24h + kept.restored,
      }
      orphans = await cache.orphanStats()
      try {
        flaky = flakyTasks(indexDb(cache))
      } catch (err) {
        throw readError(cache, err)
      }
    } finally {
      cache.close()
    }
  } catch (err) {
    // An index of another schema is refused as by every reading verb: this
    // vx reads nothing in it, and the next run resets it.
    if (!isUserError(err) || err.code === 'VX_E_CACHE_VERSION') throw err
    indexError = err.message
  }
  let taskCount = 0
  let defaultBuilds = 0
  let sandboxed = 0
  // The run path's load — the lock, a plugin's `project` stage counted —
  // so the doctor's task count is the number a run would see. No lock, or
  // one a run would refuse, counts zero: broken configs are `vx lock`'s
  // to report.
  if (workspaceError === null)
    try {
      const loaded = await loadProjects({
        workspaceRoot: root,
        cacheDir,
        plugins,
        projectMetas: metas,
        seeds: 'all',
        // As `vx show` loads it: a config-less package a configured one
        // depends on has the default build a run gives it.
        closure: true,
        packageGraph: buildPackageGraph([...metas]),
        configs: lock,
        warn,
        keepSandbox: true,
      })
      for (const p of loaded.projects.values()) {
        const tasks = p.config.tasks ?? {}
        // The default build is no declared task: `vx run build` denies it, and
        // right after `vx init` the doctor said `1 (1 task)` of `tasks: {}`.
        // Named beside it: `vx show` counts it, and two totals read as a bug.
        for (const t of Object.values(tasks)) {
          if (isDefaultBuild(t)) defaultBuilds++
          else taskCount++
        }
        for (const t of Object.values(tasks)) if (t?.exec?.sandbox !== undefined) sandboxed++
      }
    } catch (err) {
      if (!isUserError(err)) throw err
      // A refusal the load meets (a locked project's directory gone, a lock
      // entry that does not decode): every run refuses with it, so it is the
      // lock's error.
      if (refused === null) refused = err.message
      taskCount = 0
      defaultBuilds = 0
      sandboxed = 0
    }

  const lockPresent = await Bun.file(lockfilePath(root)).exists()
  // No lock is its own row, `lockfile`.
  const lockError = lockPresent ? refused : null
  // Asked while the probe runs: each is a synchronous spawn.
  const git = gitVersion()
  const statusCache = gitStatusCache(root)
  const probed = await probing
  // The host's runtime may start, but no sandboxed task runs here (a run
  // refuses each one, sandbox/request.ts).
  const plugin = declaresSandbox(plugins)
  const bad = plugin ? unmountable(toRealPath(root)) : null
  const devTmp = plugin ? tmpUnderDev() : undefined
  const reason =
    bad !== null
      ? `the workspace${bad.why.startsWith('is ') ? '' : ' path'} ${bad.why}`
      : devTmp !== undefined
        ? `the temp directory ${devTmp} is under /dev, which the Linux sandbox replaces with its own`
        : undefined
  const sandbox =
    reason !== undefined
      ? { available: false, reason, untraced: null, declared: sandboxed, plugin: true }
      : { ...probed, declared: sandboxed, plugin }
  // A home the store cannot live in leaves the entries in the cache dir
  // (store-index.ts): no store, not one shared by the checkouts.
  const cacheStore = indexStore === cacheDir ? null : (indexStore ?? storeRoot)
  return {
    vx: VERSION,
    vxPath: vxPath(),
    handedOffFrom: process.env['VX_HANDED_OFF'] || null,
    // An unsupported Bun does not stop a run, it makes the run's ANSWERS
    // wrong (util/bun-version.ts measures which). The row a reader already
    // consults for "is my setup sane" is where that belongs: a warning on
    // every invocation would put a line on stderr that a clean run must not
    // have, which is a property 19 tests hold on purpose.
    bun: Bun.version,
    bunSupported: !isUnsupportedBun(Bun.version),
    git,
    // The one `git status` walk per run is the warm path's critical path on a
    // large tree (~55 ms at 1000 projects, measured). git's own caches make it
    // near-free after the first run, and they are OFF by default — say so,
    // since nothing else in a run would.
    gitStatusCache: statusCache,
    workspaceRoot: root,
    projects: metas.length,
    tasks: taskCount,
    defaultBuilds,
    // Which plugins loaded and which seams each fills, in pipeline order —
    // the answer to "why did this task run there / cache there / not at
    // all" before reading any config. A declined seam still costs nothing;
    // this names the declarations, not what a run consulted.
    plugins: plugins.map((p) => ({ name: p.name, seams: filledSeams(p) })),
    workers: workersFact(
      resolveSetting('run.concurrency', workspaceConfig),
      settingPlugins.get('run.concurrency'),
    ),
    memory: memoryFact(),
    cacheDir,
    // On disk, not the index's sum: the size `vx cache clean` would free.
    cacheDirBytes: treeBytes(cacheDir),
    // The store the index records, else the one a first run would open.
    cacheStore,
    cacheStoreBytes: cacheStore === null ? null : treeBytes(cacheStore),
    // The two versions a bug report needs and the reset notice names: the
    // key prefix (a bump orphans every entry) and the index schema (a
    // mismatch drops every table).
    cacheVersion: CACHE_VERSION,
    schemaVersion: SCHEMA_VERSION,
    // Less a row whose file is gone: no restore reads it.
    cacheEntries: stats.entryCount - orphans.missing,
    cacheBytes: stats.totalBytes - orphans.missingBytes,
    cacheIndexError: indexError,
    settings: settingsFact(workspaceConfig, settingPlugins),
    // A row-less artifact is indexed again only when its task asks for its
    // key; the rest only `vx cache clean` reclaims (after an upgrade's
    // schema reset, most often).
    orphans: { artifacts: orphans.orphans, bytes: orphans.orphanBytes },
    runs24h: stats.runCountLast24h,
    hits24h: stats.hitCountLast24h,
    restored24h: stats.restoredCountLast24h,
    // A key that failed, passed and failed again — the history's definition of flaky, over
    // the 30 days it keeps. A run names its own findings in its footer;
    // this is the workspace's standing list.
    flakyTasks: flaky,
    lockfile: lockPresent,
    lockError,
    workspaceError,
    sandbox,
  }
}

/** Of this workspace's plugins: the process's runtime may be another workspace's. */
const declaresSandbox = (plugins: readonly VxPlugin[]): boolean =>
  plugins.some((p) => p.sandbox !== undefined)

const NO_SANDBOX_PLUGIN = 'no sandbox plugin is declared in .vx/workspace.ts'

/**
 * The runtime probe's verdict — one sandboxed `true` (memoized). The probe
 * initializes the Linux runtime, whose proxy sockets would keep a
 * standalone process alive; reset after asking, since the doctor runs
 * nothing.
 */
async function sandboxProbe(
  plugin: boolean,
): Promise<Omit<InfoFacts['sandbox'], 'declared' | 'plugin'>> {
  if (!plugin) return { available: false, reason: NO_SANDBOX_PLUGIN, untraced: null }
  try {
    const verdict = await probeSandbox()
    const untraced = verdict.available ? await untracedReason() : null
    return { available: verdict.available, reason: stableSandboxReason(verdict.reason), untraced }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { available: false, reason: stableSandboxReason(message), untraced: null }
  } finally {
    await resetSandbox()
  }
}

/**
 * The doctor's output is pasted into bug reports and compared between
 * invocations, so a
 * reason must not carry this process's id. The Linux runtime names its
 * mux socket after the pid (`srt-mux-<pid>-<n>.sock`), and a listen that
 * fails — a nested sandbox, a read-only tmpdir — quotes that path.
 */
export function stableSandboxReason(reason: string): string {
  return reason.replace(/srt-mux-\d+-\d+\.sock/g, 'srt-mux-<pid>.sock')
}

/** The seams a plugin can fill, in pipeline order: the one hook list. */
function filledSeams(p: VxPlugin): string[] {
  return PLUGIN_HOOKS.filter((s) => p[s as keyof VxPlugin] !== undefined)
}

/**
 * Inside a container the CPU count and `os.totalmem()` are the HOST's; the
 * cgroup is what the kernel enforces, and a run that used the host's
 * numbers would be the OOM killer's. The doctor says which one a run
 * reads, because nothing else would.
 */
function workersFact(
  set: { value: unknown; source: SettingSource },
  plugin: string | undefined,
): InfoFacts['workers'] {
  const cores = allowedCores()
  const quota = process.platform === 'linux' ? (cgroupCpuQuota() ?? null) : null
  if (set.source === 'env' || set.source === 'workspace') {
    const count = set.value as number
    const byPlugin = set.source === 'workspace' && plugin !== undefined
    return {
      count,
      source: byPlugin ? 'plugin' : set.source,
      plugin: byPlugin ? plugin : null,
      cores,
      cpuQuota: quota,
    }
  }
  const machine = machineParallelism()
  return {
    count: machine,
    source: machine < cores ? 'cgroup' : 'cores',
    plugin: null,
    cores,
    cpuQuota: quota,
  }
}

function memoryFact(): InfoFacts['memory'] {
  const totalBytes = os.totalmem()
  const limit = process.platform === 'linux' ? (cgroupMemoryLimitBytes() ?? null) : null
  return { usableBytes: machineMemoryBytes(), totalBytes, cgroupLimitBytes: limit }
}

/**
 * Whether git's fsmonitor / untracked cache are on. Reported as a fact,
 * not a remedy: interleaved A/B at 1000 projects measured neither moving
 * the warm run — the
 * status walk's cost is git's own, and vx already overlaps it.
 */
export function gitStatusCache(root: string): InfoFacts['gitStatusCache'] {
  try {
    const p = Bun.spawnSync({
      cmd: [executablePath('git'), 'config', '--get-regexp', '^core\\.(fsmonitor|untrackedcache)$'],
      env: gitEnv(),
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // exit 1 is git's "no key matched": both off, still an answer.
    if (p.exitCode !== 0 && p.exitCode !== 1) return null
    const out = p.exitCode === 0 ? new TextDecoder().decode(p.stdout) : ''
    // The last value set wins, as git reads it (a global `true` under a
    // repo's `false` is off), and a key with no `=` is true.
    const last = new Map<string, string | null>()
    for (const line of out.split('\n')) {
      if (line === '') continue
      const sp = line.indexOf(' ')
      last.set(
        (sp === -1 ? line : line.slice(0, sp)).toLowerCase(),
        sp === -1 ? null : line.slice(sp + 1),
      )
    }
    const on = (key: string, hook: boolean): boolean => {
      const v = last.get(`core.${key}`)
      if (v === undefined) return false
      if (v === null || /^(true|yes|on|1)$/i.test(v)) return true
      // core.fsmonitor may name a hook command instead of a boolean.
      return hook && v !== '' && !/^(false|no|off|0)$/i.test(v)
    }
    return { fsmonitor: on('fsmonitor', true), untrackedCache: on('untrackedcache', false) }
  } catch {
    return null
  }
}

function gitVersion(): string | null {
  try {
    const p = Bun.spawnSync({
      cmd: [executablePath('git'), '--version'],
      env: gitEnv(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (p.exitCode !== 0) return null
    return new TextDecoder()
      .decode(p.stdout)
      .trim()
      .replace(/^git version /, '')
  } catch {
    return null
  }
}

function settingsFact(
  config: WorkspaceConfig | null,
  settingPlugins: ReadonlyMap<string, string>,
): InfoFacts['settings'] {
  const out: InfoFacts['settings'] = {}
  for (const s of SETTINGS) {
    const env = s.env === false ? undefined : process.env[envName(s.path)]
    const declared = s.config === false ? undefined : atPath(config, s.path)
    const plugin = settingPlugins.get(s.path)
    out[s.path] =
      env !== undefined && env !== ''
        ? { value: env, source: 'env' }
        : declared === undefined
          ? { value: null, source: 'default' }
          : plugin !== undefined
            ? { value: declared as string | number | boolean, source: 'plugin', plugin }
            : { value: declared as string | number | boolean, source: 'workspace' }
  }
  return out
}
