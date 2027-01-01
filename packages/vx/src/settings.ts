// Every vx setting, once: its path is its `.vx/workspace` key, and its
// environment variable and flag are derived from that path. Parsing,
// validation, `vx info`'s settings view and the docs' settings tables all
// read this list (`tests/settings.test.ts` holds src and docs to it).

import {
  machineParallelism,
  setWorkspaceLimits,
  setWorkspaceTimers,
  MAX_TIMEOUT_MS,
  parseDecimalInt,
  parseDuration,
  parseSize,
  UserError,
} from './util/index.js'

export type SettingKind =
  | { readonly type: 'int'; readonly min: number }
  | { readonly type: 'concurrency' }
  // `zero`: `'0ms'` is a value (wait for nothing not already done).
  | { readonly type: 'duration'; readonly timer?: true; readonly zero?: true }
  // `off`: `false` is a value, 0 bytes (the thing the size bounds is off).
  | { readonly type: 'size'; readonly off?: true }
  | { readonly type: 'bool' }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'string' }

export interface Setting {
  /** The `.vx/workspace` path (`run.timeout`); env and flag derive from it. */
  readonly path: string
  readonly kind: SettingKind
  /**
   * The built-in: a value written as `.vx/workspace` takes it (`"'2s'"`,
   * `'true'`, `'6'`), or plain words when vx works it out. A value is the
   * one vx runs with (`tests/settings.test.ts`).
   */
  readonly default: string
  /** One line for the docs table. */
  readonly doc: string
  /** The verb whose flag sets it (`vx run --timeout`); none → env and config only. */
  readonly flag?: { readonly verb: 'run' | 'watch'; readonly name: string }
  /** The task field that overrides it, and beats every run-level source. */
  readonly task?: string
  /** False: read before `.vx/workspace` loads, so flag and env only. */
  readonly config?: false
  /** False: `.vx/workspace` only, no variable. */
  readonly env?: false
}

const SCHEDULES = ['most-work', 'critical-path', 'direct-dependents', 'ready-order'] as const

export const SETTINGS: readonly Setting[] = [
  {
    path: 'baseBranch',
    kind: { type: 'string' },
    default: "`origin/HEAD`'s branch, else `'main'`, else `'master'`",
    doc: 'The default branch: a run on it has no cache scope and a bare `--affected` no base; elsewhere both use the merge base with `origin/<baseBranch>`. Named alone: `main`, not `origin/main`.',
  },
  {
    path: 'affectedBase',
    kind: { type: 'string' },
    default: "a plugin's base commit, else the merge base with `baseBranch`",
    doc: "The commit a bare `--affected` compares with, on the base branch too. `--affected=<base>` beats it; it beats a plugin's base commit. Env only: a committed base would be stale on the next push.",
    config: false,
  },
  {
    path: 'run.concurrency',
    kind: { type: 'concurrency' },
    default: 'the cores this process may use',
    doc: "Tasks at once: a positive integer, or a share of the cores (`'50%'`).",
    flag: { verb: 'run', name: '--concurrency' },
  },
  {
    path: 'run.schedule',
    kind: { type: 'enum', values: SCHEDULES },
    default: "'most-work'",
    doc: 'Which ready task starts first when there are more than workers.',
    flag: { verb: 'run', name: '--schedule' },
  },
  {
    path: 'run.branch',
    kind: { type: 'string' },
    default: "git's branch, then the CI provider's",
    doc: 'The branch a run records in its history and forecasts from. Flag and env only: a committed branch would be wrong on every other branch.',
    flag: { verb: 'run', name: '--branch' },
    config: false,
  },
  {
    path: 'run.timeout',
    kind: { type: 'duration', timer: true },
    default: 'none',
    doc: "A task's time limit, for tasks without their own `exec.timeout` (`'30m'`).",
    flag: { verb: 'run', name: '--timeout' },
    task: 'exec.timeout',
  },
  {
    path: 'run.retries',
    kind: { type: 'int', min: 0 },
    default: '0',
    doc: 'Re-runs of a failed task, for tasks without their own `exec.retries`.',
    flag: { verb: 'run', name: '--retries' },
    task: 'exec.retries',
  },
  {
    path: 'run.failFast',
    kind: { type: 'bool' },
    default: 'false',
    doc: 'Stop the run at the first failure, killing the tasks still running; off, a failure skips only its dependents.',
    flag: { verb: 'run', name: '--fail-fast' },
  },
  {
    path: 'run.allowFailures',
    kind: { type: 'bool' },
    default: 'true',
    doc: "Apply each task's `exec.allowFailures`; `false` makes every failure fail the run.",
    flag: { verb: 'run', name: '--allow-failures' },
  },
  {
    path: 'run.outputLogs',
    kind: { type: 'enum', values: ['full', 'errors-only', 'hash-only', 'none'] },
    default: "`'errors-only'` on CI, else what the run selects",
    doc: 'Which task output the run prints. Chosen before the workspace loads, so flag and env only.',
    flag: { verb: 'run', name: '--output-logs' },
    config: false,
  },
  {
    path: 'run.killGrace',
    kind: { type: 'duration', timer: true },
    default: "'2s'",
    doc: "How long a task, server or plugin's process may take to exit after SIGTERM (a timeout, a stop, the run's end) before vx sends SIGKILL.",
  },
  {
    path: 'run.pluginTimeout',
    kind: { type: 'duration', timer: true, zero: true },
    default: "'3s'",
    doc: "How long one plugin's end-of-run flush or teardown may take before the run ends without it, and how long a remote cache download may wait for its answer or between its bytes before it is a miss; an entry another machine of the run saved is asked again past a stall or a broken-off body for ten of these; `'0ms'` waits for no flush or teardown not already done, and bounds no download.",
  },
  {
    path: 'run.logs.captureHead',
    kind: { type: 'size' },
    default: "'8MiB'",
    doc: "The start of a task's output vx keeps for its cache entry and replay; the live stream is never cut. Counted in characters.",
  },
  {
    path: 'run.logs.captureTail',
    kind: { type: 'size' },
    default: "'8MiB'",
    doc: "The end of a task's output vx keeps for its cache entry and replay. Counted in characters.",
  },
  {
    path: 'run.logs.failedHead',
    kind: { type: 'size' },
    default: "'8KiB'",
    doc: "The start of a failed attempt's output vx keeps when it stores that failure. Counted in characters.",
  },
  {
    path: 'run.logs.failedTail',
    kind: { type: 'size' },
    default: "'56KiB'",
    doc: "The end of a failed attempt's output vx keeps when it stores that failure. Counted in characters.",
  },
  {
    path: 'run.secrets.minLength',
    kind: { type: 'int', min: 1 },
    default: '6',
    doc: 'The shortest secret value vx masks in output; a shorter one (`KEY=1`) would mask every match in every line.',
  },
  {
    path: 'run.rules.exclusiveOutputs',
    kind: { type: 'bool' },
    default: 'true',
    doc: 'Refuse two tasks whose outputs overlap even when an edge orders them. Off, an unsupported hatch: they run every time and are never saved.',
  },
  {
    path: 'cache.dir',
    kind: { type: 'string' },
    default: '`.vx/cache`, with entries in `~/.cache/vx/stores/<id>`',
    doc: "Where the cache lives (`'build/.vx-cache'`), relative to the workspace root; named, it holds the whole cache.",
    flag: { verb: 'run', name: '--cache-dir' },
  },
  {
    path: 'cache.policy',
    kind: { type: 'string' },
    default: 'every layer reads and writes on CI; off CI the remote is read only',
    doc: "Which layers a run reads and writes (`'local:rw,remote:r'`); `--no-cache` and `--force` apply on top.",
    flag: { verb: 'run', name: '--cache-policy' },
  },
  {
    path: 'cache.scope',
    kind: { type: 'string' },
    default: "the branch's, `<owner>/<repo>:<branch>`, with a remote cache off `baseBranch`",
    doc: "The branch scope plugin entries are keyed under (`'vznjs/vx:feat-x'`); task keys never carry it. Empty: no scope.",
    config: false,
  },
  {
    path: 'cache.concurrency.download',
    kind: { type: 'int', min: 1 },
    default: 'min(96, max(cores × 3, 64))',
    doc: 'Remote downloads at once. Without a limit of yours, a task the run reaches first downloads its own beside them.',
    flag: { verb: 'run', name: '--cache-concurrency-download' },
  },
  {
    path: 'cache.concurrency.upload',
    kind: { type: 'int', min: 1 },
    default: 'min(96, max(cores × 3, 64))',
    doc: 'Uploads at once, per remote.',
    flag: { verb: 'run', name: '--cache-concurrency-upload' },
  },
  {
    path: 'cache.concurrency.restore',
    kind: { type: 'int', min: 1 },
    default: 'twice `run.concurrency`',
    doc: 'Local hits restoring outputs at once.',
    flag: { verb: 'run', name: '--cache-concurrency-restore' },
  },
  {
    path: 'cache.download',
    kind: { type: 'enum', values: ['all', 'toplevel', 'none'] },
    default: "'all'",
    doc: "Which outputs of a remotely run task land here: all, only the requested tasks', or none.",
    flag: { verb: 'run', name: '--cache-download' },
  },
  {
    path: 'inputs.stability.strategy',
    kind: { type: 'enum', values: ['immutable', 'mutable', 'unchecked'] },
    default: "'immutable'",
    doc: "What a write to an input during the command means for the save, for tasks without their own; the variable beats a task's own.",
  },
  {
    path: 'inputs.stability.severity',
    kind: { type: 'enum', values: ['warn', 'error'] },
    default: "'error'",
    doc: "Whether an input that changed during its task fails the task or only warns, for tasks without their own; `vx watch` warns unless set; the variable beats a task's own.",
  },
  {
    path: 'outputs.clean',
    kind: { type: 'bool' },
    default: 'true',
    doc: "Remove a task's declared outputs before it runs on a miss, for tasks without their own.",
    task: 'outputs.clean',
    env: false,
  },
  {
    path: 'cache.store.embeddings',
    kind: { type: 'size', off: true },
    default: "'32KiB'",
    doc: 'Keep an entry up to this size inside the cache index, one zstd tar, rather than as files; `false` keeps none.',
  },
  {
    path: 'cache.store.decompress',
    kind: { type: 'bool' },
    default: 'true',
    doc: 'Keep a larger entry as its plain files, which a hit copies or clones out; off, as one `.tar.zst`.',
  },
  {
    path: 'cache.artifactCeiling',
    kind: { type: 'size' },
    default: "'1GiB'",
    doc: 'The largest entry, unpacked, a remote stores or a hit unpacks; a larger one stays on this machine (not with `store.decompress: false`, which is not cached past it). A remote hit past it is a miss, so every machine sharing a remote needs the same value.',
  },
  {
    path: 'cache.upload.failures',
    kind: { type: 'enum', values: ['ci', 'local', 'always'] },
    default: "'ci'",
    doc: "Where a failed task's log and outputs are kept in the remote: CI runs, local runs, or both.",
    env: false,
  },
  {
    path: 'history.retention',
    kind: { type: 'duration' },
    default: "'30d'",
    doc: '`vx cache clean` drops run history and hash memos older than this.',
  },
  {
    path: 'lock.reviewFiles',
    kind: { type: 'bool' },
    default: 'true',
    doc: "`vx lock` writes each project's resolved config, pretty, to `vx.lock.json` beside its `vx.config`, for review; vx never reads it.",
  },
  {
    path: 'watch.poll',
    kind: { type: 'bool' },
    default: 'false',
    doc: 'Poll for changes from the start instead of the OS watcher.',
    flag: { verb: 'watch', name: '--poll' },
  },
  {
    path: 'watch.debounce',
    kind: { type: 'duration', timer: true },
    default: "'150ms'",
    doc: '`vx watch` waits this long after the last change before it re-runs (at most 1 s after the first, or this long where it is more).',
  },
  {
    path: 'watch.pollInterval',
    kind: { type: 'duration', timer: true },
    default: "'250ms'",
    doc: 'How often a polling `vx watch` looks at the watched files; less often where one look is slow.',
  },
  {
    path: 'config.workerTimeout',
    kind: { type: 'duration', timer: true },
    default: "'30s'",
    doc: 'How long one config evaluation may await; at 5 s vx names the config still evaluating. A synchronous loop holds the thread the deadline needs, so vx names it from another thread and stops at the budget (exit 143).',
    config: false,
  },
  {
    path: 'debug.timing',
    kind: { type: 'bool' },
    default: 'false',
    doc: "Print the run's stage timings to stderr.",
    config: false,
  },
  {
    path: 'debug.watch',
    kind: { type: 'bool' },
    default: 'false',
    doc: '`vx watch`: say on stderr each time the loop arms, with the projects it watches.',
    config: false,
  },
  {
    path: 'debug.dumpable',
    kind: { type: 'bool' },
    default: 'false',
    doc: 'Linux: keep vx dumpable, so strace or a debugger can read its memory and `/proc/<pid>/fd`, and an unsandboxed task its env.',
    config: false,
  },
  {
    path: 'debug.strace',
    kind: { type: 'bool' },
    default: 'false',
    doc: "Linux: report a sandboxed task's refused reads with strace, not vx's own observer.",
    config: false,
  },
]

/** The `.vx/workspace` groups that hold settings; `baseBranch` and `plugins` are the other keys. */
export const SETTING_GROUPS = [
  'run',
  'cache',
  'inputs',
  'outputs',
  'lock',
  'watch',
  'history',
] as const

const BY_PATH = new Map(SETTINGS.map((s) => [s.path, s]))

export function setting(path: string): Setting {
  return BY_PATH.get(path)!
}

/** `run.branch` → `VX_RUN_BRANCH`. */
export function envName(path: string): string {
  return `VX_${path
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/\./g, '_')
    .toUpperCase()}`
}

/** What a value of this kind looks like, for an error. */
export function kindHint(kind: SettingKind): string {
  switch (kind.type) {
    case 'int':
      return kind.min === 0 ? 'a non-negative integer' : `an integer ≥ ${kind.min}`
    case 'concurrency':
      return "a positive integer, or a share of the cores like '50%'"
    case 'duration':
      // A timer past 2^31-1 ms fires at once, so "no limit" is no value.
      return kind.timer === true
        ? "a duration like '500ms', '30s' or '5m', at most 24 days"
        : "a duration like '45s', '12h' or '30d'"
    case 'size':
      return kind.off === true
        ? "false, or a size like '32KiB'"
        : "a size like '32KiB', '8MiB' or '1GiB'"
    case 'bool':
      return 'true or false'
    case 'enum':
      return `one of ${kind.values.map((v) => `'${v}'`).join(', ')}`
    case 'string':
      return 'a non-blank string'
  }
}

/**
 * A positive decimal integer, or `<n>%` of the cores this process may use
 * (`50%` on eight cores is 4, never below 1; over 100% is allowed for
 * I/O-bound work; a container's CPU quota caps the count the way it caps
 * the default), resolved here so the run sees one number and the summary
 * says what it ran with.
 */
export function parseConcurrency(v: unknown, cpus = machineParallelism()): number | null {
  if (typeof v !== 'string') return null
  const pct = /^(\d+)%$/.exec(v)
  if (pct) {
    const n = parseDecimalInt(pct[1]!)
    if (n === null || n < 1) return null
    return Math.max(1, Math.round((Math.max(1, cpus) * n) / 100))
  }
  const n = parseDecimalInt(v)
  return n === null || n < 1 ? null : n
}

/**
 * A setting's value, or null when `raw` is not one. Durations come back in
 * ms, sizes in bytes and a share of the cores as a count; the rest as typed.
 */
export function parseSettingValue(kind: SettingKind, raw: unknown): unknown {
  switch (kind.type) {
    case 'int': {
      const n =
        typeof raw === 'number' ? raw : typeof raw === 'string' ? parseDecimalInt(raw) : null
      return n !== null && Number.isSafeInteger(n) && n >= kind.min ? n : null
    }
    case 'concurrency':
      return parseConcurrency(typeof raw === 'number' ? String(raw) : raw)
    case 'duration': {
      const n = typeof raw === 'string' ? parseDuration(raw) : null
      if (n === null || (n === 0 && kind.zero !== true)) return null
      return kind.timer === true && n > MAX_TIMEOUT_MS ? null : n
    }
    case 'size':
      if (kind.off === true && (raw === false || raw === 'false')) return 0
      // A size carries its unit, as a duration does: a bare `32` read as
      // bytes turns the store off without a word.
      if (typeof raw !== 'string' || /^\d+$/.test(raw)) return null
      {
        const n = parseSize(raw)
        // Without `off`, nothing reads 0 as "none": a zero bound refuses everything.
        return n === 0 && kind.off !== true ? null : n
      }
    case 'bool':
      if (typeof raw === 'boolean') return raw
      return raw === 'true' || raw === '1' ? true : raw === 'false' || raw === '0' ? false : null
    case 'enum':
      return typeof raw === 'string' && kind.values.includes(raw) ? raw : null
    case 'string':
      return typeof raw === 'string' && raw.trim() !== '' ? raw : null
  }
}

/**
 * Why `raw` from `where` (a variable, a flag, a config field) is refused
 * for the setting at `path`; `got` is `raw` as the message quotes it. A
 * bare number for a duration names the unit it lacks, and a timer past the
 * platform's range says it would fire at once rather than never.
 */
export function settingRefusal(
  path: string,
  where: string,
  raw: unknown,
  got = String(raw),
): string {
  const { kind } = setting(path)
  // A number with no unit, typed or as digits alone.
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw)
        ? Number(raw)
        : null
  if (kind.type === 'duration') {
    const bare = n !== null && Number.isSafeInteger(n) && n > 0
    // A bare number past the ceiling is past it in either unit it could mean.
    const ms = bare || n === 0 ? n : typeof raw === 'string' ? parseDuration(raw) : null
    if (bare && !(kind.timer === true && n > MAX_TIMEOUT_MS)) {
      // Below a thousand the number most likely meant seconds (`--timeout
      // 5`): that reading leads.
      const like = n < 1000 ? `'${n}s' or '${n}ms'` : `'${n}ms' or '${Math.round(n / 1000)}s'`
      return `${where} takes a duration with its unit, like ${like} (got ${got})`
    }
    // `'0s'` looks like the examples the generic refusal gives.
    const negative = typeof raw === 'string' && raw.startsWith('-') && parseDuration(raw.slice(1))
    if ((ms === 0 && kind.zero !== true) || (negative !== false && negative !== null)) {
      // Only an omitted run.timeout is no limit; the others fall to a default.
      const none = path === 'run.timeout' ? ' — omit it for no limit' : ''
      return `${where} must be more than 0${none} (got ${got})`
    }
    if (kind.timer === true && ms !== null && ms > MAX_TIMEOUT_MS) {
      return (
        `${where} of ${got} exceeds the maximum timer delay (${MAX_TIMEOUT_MS} ms, ~24.8 days): ` +
        'a longer timer fires at once, it does not mean "no limit"' +
        (path === 'run.timeout' ? ' — omit it for no limit' : '')
      )
    }
  }
  if (kind.type === 'size' && n !== null && Number.isSafeInteger(n) && n >= 0) {
    if (n === 0 && kind.off === true) return `${where} is false to keep none (got ${got})`
    if (n === 0) return `${where} must be more than 0 (got ${got})`
    // A small number most likely meant KiB (`32`): that reading leads.
    const like = n < 1024 ? `'${n}KiB' or '${n}B'` : `'${n}B'`
    return `${where} takes a size with its unit, like ${like} (got ${got})`
  }
  if (kind.type === 'size' && kind.off !== true && typeof raw === 'string' && parseSize(raw) === 0)
    return `${where} must be more than 0 (got ${got})`
  return `${where} must be ${kindHint(kind)} (got ${got})`
}

/** A setting's environment value, parsed; undefined when unset or empty. */
export function settingEnv(path: string, env: NodeJS.ProcessEnv = process.env): unknown {
  const { kind, env: read } = setting(path)
  if (read === false) return undefined
  const name = envName(path)
  const raw = env[name]
  if (raw === undefined || raw === '') return undefined
  const v = parseSettingValue(kind, raw)
  if (v === null) throw new UserError(settingRefusal(path, name, raw), 'VX_E_USAGE')
  return v
}

/**
 * Validate every set setting variable once, so a deep reader can trust what
 * it reads. One whose flag `args` holds (before a `--`) is left alone: the
 * flag beats it, so nothing reads it.
 */
export function checkSettingsEnv(
  env: NodeJS.ProcessEnv = process.env,
  args: readonly string[] = [],
): void {
  const end = args.indexOf('--')
  const given = end === -1 ? args : args.slice(0, end)
  for (const s of SETTINGS) {
    const flag = s.flag?.name
    if (flag !== undefined && given.some((a) => a === flag || a.startsWith(`${flag}=`))) continue
    settingEnv(s.path, env)
  }
}

/** Where a resolved setting came from. */
export type SettingSource = 'flag' | 'env' | 'workspace' | 'default'

/** `config` at `path` (`run.timeout` → `config.run?.timeout`). */
export function atPath(config: unknown, path: string): unknown {
  let v: unknown = config
  for (const k of path.split('.')) {
    if (v === null || typeof v !== 'object') return undefined
    v = (v as Record<string, unknown>)[k]
  }
  return v
}

/**
 * A run-level setting: the flag's value, else the environment's, else the
 * workspace's, parsed; undefined with its default. A task override is
 * applied where the task runs, above all three.
 */
export function resolveSetting(
  path: string,
  workspace: unknown,
  flag?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { value: unknown; source: SettingSource } {
  if (flag !== undefined) return { value: flag, source: 'flag' }
  const e = settingEnv(path, env)
  if (e !== undefined) return { value: e, source: 'env' }
  const w = setting(path).config === false ? undefined : atPath(workspace, path)
  if (w !== undefined)
    return { value: parseSettingValue(setting(path).kind, w), source: 'workspace' }
  return { value: undefined, source: 'default' }
}

/** `run.rules`, from its variable, else the workspace; unset stays on. */
export function runRules(workspace: unknown): { exclusiveOutputs?: boolean } {
  const { value } = resolveSetting('run.rules.exclusiveOutputs', workspace)
  return value === undefined ? {} : { exclusiveOutputs: value as boolean }
}

/** The timer settings a run reads where the timer arms (util/settle.ts `timerSettingMs`). */
const WORKSPACE_TIMERS = ['run.killGrace', 'run.pluginTimeout'] as const

/**
 * Hand `.vx/workspace`'s timer settings to the places that arm them, once
 * per workspace load; a variable still beats each where it is read.
 */
export function applyWorkspaceTimers(workspace: unknown): void {
  const values = new Map<string, number>()
  for (const p of WORKSPACE_TIMERS) {
    const v = atPath(workspace, p)
    if (v !== undefined) values.set(envName(p), parseSettingValue(setting(p).kind, v) as number)
  }
  setWorkspaceTimers(values)
}

/** The settings a reader takes once per workspace load (util/settle.ts `limitSetting`). */
const WORKSPACE_LIMITS = [
  'run.logs.captureHead',
  'run.logs.captureTail',
  'run.logs.failedHead',
  'run.logs.failedTail',
  'run.secrets.minLength',
  'watch.debounce',
  'watch.pollInterval',
  'history.retention',
] as const

/**
 * Resolve `.vx/workspace`'s output budgets and counts, each under its
 * variable, for the readers that run per chunk: at the CLI's start with
 * no workspace (a verb that never loads one still honours the variable),
 * then once per workspace load. A refused variable is skipped: the CLI
 * refused it already, and `vx info` reports it.
 */
export function applyWorkspaceLimits(workspace: unknown): void {
  const values = new Map<string, number>()
  for (const p of WORKSPACE_LIMITS) {
    let value: unknown
    try {
      value = resolveSetting(p, workspace).value
    } catch {
      continue
    }
    if (value !== undefined) values.set(envName(p), value as number)
  }
  setWorkspaceLimits(values)
}
