import { realpathSync } from 'node:fs'
import path from 'node:path'
import { isatty } from 'node:tty'
import { expandHome, findWorkspaceRoot } from '../workspace/index.js'
import { AFFECTED_EMPTY, anchoredSpecError, flagHint, refuse, seeHelp } from './help.js'
import {
  planCore,
  runCore as runOrchestrator,
  shellQuote,
  type CoreRunOptions,
  type RunHandoff,
} from '../orchestrator/index.js'
import { isKeyFailed } from '../graph/index.js'
import {
  applyCacheFlags,
  type CacheFlags,
  type CachePolicy,
  cachePolicyEnvRefusal,
  FULL_CACHE_POLICY,
  gitRefusal,
  parseCachePolicy,
} from '../cache/index.js'
import {
  type AffectedFilter,
  affectedFilterFor,
  findAllSelection,
  findCwdSelection,
  noTasksDeclared,
  pickTask,
  resolveFilters,
} from './select.js'
import { projectNameHint, taskNamesHere, undeclaredTasks } from './task-verb.js'
import { ciProvider, hasControl, parseDecimalInt, statOrAbsent, UserError } from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice, sayLine } from '../ui/index.js'
import { kindHint, parseSettingValue, type Setting, SETTINGS, settingRefusal } from '../settings.js'
import { formatPlanJson, planReport } from './plan-format.js'

export interface RunArgs {
  /** `--fail-fast`: the first failure kills the tasks still running and ends the run; `=false` beats the setting. */
  failFast?: boolean
  /**
   * Positional task names: bare (`'build'`) across the resolved scope, or
   * anchored `'pkg#task'`. All run in one invocation with a shared graph.
   */
  tasks: string[]
  filters: string[]
  all: boolean
  /**
   * `'all'` → skip every `dependsOn` edge (run just the requested task). `[]` →
   * no exclusion (default). `[...names]` → drop only these specific dep names.
   */
  excludeDependencies: 'all' | string[]
  /**
   * The settings a flag set, by path (`run.timeout` → ms): each flag
   * src/settings.ts names for the verb, parsed by its kind.
   */
  settings: Record<string, unknown>
  /**
   * Resolved 4-axis cache policy after applying `--cache-policy` / `--no-cache`
   * / `--force` in precedence order. Defaults to all-on.
   */
  cache: CachePolicy
  /**
   * Neither `--cache-policy` nor `VX_CACHE_POLICY` named a spec: the run starts from the
   * workspace's `cache.policy` and applies these on top.
   */
  cacheFlags?: CacheFlags
  /** Which setting named a remote axis (`remote:r`, `:w`, `:rw`): the run says so when no plugin serves one. */
  remoteRequested?: '--cache-policy' | 'VX_CACHE_POLICY'
  /** `--cache-dir <path>`: override the cache directory (cwd-relative). */
  cacheDir: string | undefined
  /** `vx watch --poll` (`watch.poll`). */
  poll?: true
  forwardArgs: string[]
  verbosity: number
  dry: 'pretty' | 'json' | undefined
  profile: string | undefined
  /**
   * `--affected[=<base>]`: undefined when absent; empty means the default base
   * (`defaultAffectedBase`); else a git ref.
   */
  affected: string | undefined
  /**
   * A bare `--affected` or `--profile` followed by a word reads the word as a
   * task; when no project declares it, the refusal names the `=` form meant.
   */
  spaced?: { flag: '--affected' | '--profile'; value: string }
  error?: string
}

// The flag's old camelCase spelling, past the suggester's reach, so named
// outright. A regex, so the doc-drift test does not count it as accepted.
const RETIRED_EXCLUDE_DEPENDENCIES = /^--excludeDependencies(=|$)/

/** Whether `a` is the flag `name`, bare or with `=`. */
const isFlag = (a: string, name: string): boolean => a === name || a.startsWith(`${name}=`)

// The settings parsed by their kind alone; the cache flags, `--fail-fast`
// (bare or `=true` / `=false`) and `--cache-dir` keep their own branches above.
const GENERIC_FLAGS = SETTINGS.filter(
  (s) => s.flag?.verb === 'run' && !['run.failFast', 'cache.dir', 'cache.policy'].includes(s.path),
)

/** The setting a flag names. */
function settingFlagOf(a: string): { s: Setting; name: string } | undefined {
  for (const s of GENERIC_FLAGS) {
    const name = s.flag!.name
    if (isFlag(a, name)) return { s, name }
  }
  return undefined
}

/** Each setting a flag sets, and the CoreRunOptions field it lands in. */
const SETTING_OPTIONS = [
  ['run.concurrency', 'concurrency'],
  ['run.schedule', 'schedule'],
  ['run.branch', 'branch'],
  ['run.timeout', 'timeout'],
  ['run.retries', 'retries'],
  ['run.allowFailures', 'allowFailures'],
  ['run.outputLogs', 'outputLogs'],
  ['cache.download', 'download'],
  ['cache.concurrency.download', 'downloadConcurrency'],
  ['cache.concurrency.upload', 'uploadConcurrency'],
  ['cache.concurrency.restore', 'restoreConcurrency'],
] as const satisfies readonly (readonly [string, keyof CoreRunOptions])[]

/** `verb` is the one being parsed for: `vx watch` reads `vx run`'s flags, and
 * its flag hints named `vx run`. The caller appends the help pointer. */
export function parseRunArgs(args: readonly string[], verb: 'run' | 'watch' = 'run'): RunArgs {
  const { forwarded: _, firstTaskAt: __, ...out } = parse(args, verb)
  return out
}

/** Where in `args` the first task word stands: not a flag's value of the same text. */
export function firstTaskAt(args: readonly string[]): number | undefined {
  return parse(args, 'run').firstTaskAt
}

/**
 * `forwarded` is the line a refused task flag suggests, every task flag
 * behind `--`; `moved` holds the ones an outer call already took, in order.
 */
function parse(
  args: readonly string[],
  verb: 'run' | 'watch',
  moved: readonly string[] = [],
): RunArgs & { forwarded?: readonly string[]; firstTaskAt?: number } {
  const out: RunArgs & { firstTaskAt?: number } = {
    tasks: [],
    filters: [],
    all: false,
    excludeDependencies: [],
    settings: {},
    cache: { ...FULL_CACHE_POLICY },
    cacheDir: undefined,
    forwardArgs: [],
    verbosity: 0,
    dry: undefined,
    profile: undefined,
    affected: undefined,
  }

  const sepIdx = args.indexOf('--')
  const before = sepIdx === -1 ? args : args.slice(0, sepIdx)
  out.forwardArgs = sepIdx === -1 ? [] : args.slice(sepIdx + 1)

  // Cache policy after the loop, in precedence: all on, then each
  // `--cache-policy`, then `--no-cache` (all off), then `--force` (reads off).
  // `--no-cache` beats `--force`; `--cache-policy` is the base.
  let cachePolicy: CachePolicy = { ...FULL_CACHE_POLICY }
  let cacheSpecError: string | undefined
  let cacheFlag = false
  let noCacheFlag = false
  let forceFlag = false
  // `--dry --format json`, as every verb with a plan spells it.
  let dryFlag = false
  let format: 'pretty' | 'json' | undefined

  // Its value optional, the flag cannot take the next word: `--affected
  // main build` reads `main` as a task, so only a refusal of it says why.
  const spacedValue = (flag: '--affected' | '--profile', next: string | undefined): void => {
    if (next !== undefined && !next.startsWith('-')) out.spaced ??= { flag, value: next }
  }

  for (let i = 0; i < before.length; i++) {
    const a = before[i]!
    if (a === '--filter' || a.startsWith('--filter=')) {
      const v = a === '--filter' ? before[++i] : a.slice('--filter='.length)
      // `--filter --dry` took `--dry` as the pattern; no filter opens with
      // `--`.
      if (v === undefined || v === '' || (a === '--filter' && v.startsWith('--')))
        return {
          ...out,
          error: `--filter requires a value: a project name, glob or path, e.g. --filter app`,
        }
      out.filters.push(v)
    } else if (a === '--all') {
      out.all = true
    } else if (RETIRED_EXCLUDE_DEPENDENCIES.test(a)) {
      return {
        ...out,
        error: `unknown flag: ${a} (the flag is --exclude-dependencies)`,
      }
    } else if (a === '--exclude-dependencies') {
      out.excludeDependencies = 'all'
    } else if (a.startsWith('--exclude-dependencies=')) {
      const raw = a.slice('--exclude-dependencies='.length)
      // An empty value is ambiguous (drop every edge, or none), so both
      // explicit forms are named instead, as other value flags reject an empty
      // `=`.
      const names = raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      // `=,` named nothing and ran every edge, as `=` would have.
      if (names.length === 0) {
        return {
          ...out,
          error: `--exclude-dependencies= needs a value — pass bare --exclude-dependencies to drop every dependsOn edge, or omit the flag to keep them`,
        }
      }
      // Repeated, the last list replaced the earlier ones, so their
      // edges ran; `--filter` adds up the same way.
      if (out.excludeDependencies !== 'all')
        out.excludeDependencies = [...new Set([...out.excludeDependencies, ...names])]
    } else if (a === '--cache-dir' || a.startsWith('--cache-dir=')) {
      const v = a === '--cache-dir' ? before[++i] : a.slice('--cache-dir='.length)
      // Whitespace named a directory in spaces; `VX_CACHE_DIR` and `cache.dir` refuse it.
      if (v === undefined || v.trim() === '')
        return { ...out, error: `--cache-dir requires a path` }
      // A cache dir is any string, so nothing rejects a swallowed flag:
      // `--cache-dir $EMPTY --force` made a directory named `--force`. A path
      // starting with `-` needs `=`.
      if (a === '--cache-dir' && v.startsWith('-')) {
        return {
          ...out,
          error: `--cache-dir requires a path (got flag ${v}; a path that starts with - needs --cache-dir=${v})`,
        }
      }
      out.cacheDir = expandHome(v)
    } else if (isFlag(a, '--cache-policy')) {
      cacheFlag = true
      const name = '--cache-policy'
      const v = a === name ? before[++i] : a.slice(name.length + 1)
      if (v === undefined)
        return {
          ...out,
          error: `${name} requires a value: a spec like local:r, local:rw, remote:, or local:,remote:rw`,
        }
      // A spec with no segment applies nothing, so `--cache-policy=` left every
      // axis on, the opposite of the intent. Refused; an empty list for a named
      // layer (`local:`) means that layer off.
      if (!v.split(',').some((seg) => seg.trim().length > 0)) {
        return {
          ...out,
          error: `${name} needs a spec like local:r, local:rw, remote:, or local:,remote:rw — pass --no-cache to disable every axis`,
        }
      }
      try {
        cachePolicy = parseCachePolicy(v, cachePolicy)
        if (/remote:[rw]/.test(v)) out.remoteRequested = '--cache-policy'
      } catch (err) {
        cacheSpecError = `--cache-policy: ${err instanceof Error ? err.message : String(err)}`
      }
    } else if (a === '--no-cache') {
      noCacheFlag = true
    } else if (a === '--force') {
      forceFlag = true
    } else if (a === '--fail-fast' || a === '--fail-fast=true') {
      out.failFast = true
    } else if (a === '--fail-fast=false') {
      out.failFast = false
    } else if (a === '--verbosity' || a.startsWith('--verbosity=')) {
      const v = a === '--verbosity' ? before[++i] : a.slice('--verbosity='.length)
      if (v === undefined || v === '')
        return { ...out, error: `--verbosity requires a value: a non-negative integer` }
      const n = parseDecimalInt(v)
      if (n === null)
        return { ...out, error: `--verbosity must be a non-negative integer (got ${v})` }
      out.verbosity = n
    } else if (a === '--dry') {
      // `--dry json` read `json` as a task, and the run said no project
      // declares it.
      const next = before[i + 1]
      if (next === 'pretty' || next === 'json') {
        return {
          ...out,
          error: `--dry takes no value; the format is --format: --dry --format ${next}`,
        }
      }
      dryFlag = true
    } else if (verb === 'run' && (a === '--format' || a.startsWith('--format='))) {
      const v = a === '--format' ? before[++i] : a.slice('--format='.length)
      if (v === undefined || v === '')
        return { ...out, error: '--format requires a value: pretty or json' }
      if (v !== 'pretty' && v !== 'json')
        return { ...out, error: `--format must be pretty or json (got ${v})` }
      format = v
    } else if (a === '--profile') {
      out.profile = 'profile.json'
      spacedValue('--profile', before[i + 1])
    } else if (a.startsWith('--profile=')) {
      // An empty `=` takes the bare form's default; resolved against cwd it
      // named the cwd directory and failed with EISDIR after the run.
      out.profile = expandHome(a.slice('--profile='.length) || 'profile.json')
    } else if (a === '--affected') {
      out.affected = ''
      spacedValue('--affected', before[i + 1])
    } else if (a.startsWith('--affected=')) {
      out.affected = a.slice('--affected='.length)
      // `--affected=$BASE` with BASE unset diffed from the default base.
      if (out.affected === '') return { ...out, error: AFFECTED_EMPTY }
    } else if (a === '--poll') {
      // The edit-distance hint offered vx run `--all`, a different flag.
      if (verb === 'run')
        return { ...out, error: `unknown flag: --poll (a vx watch flag: vx watch --poll <task>)` }
      out.poll = true
    } else if (settingFlagOf(a) !== undefined) {
      const { s: set, name } = settingFlagOf(a)!
      const v = a === name ? before[++i] : a.slice(name.length + 1)
      if (v === undefined || v === '')
        return { ...out, error: `${name} requires a value: ${kindHint(set.kind)}` }
      // A string's shape rejects nothing, so the space form would swallow
      // the next flag as the value, as `--cache-dir` would above.
      if (set.kind.type === 'string' && a === name && v.startsWith('-'))
        return {
          ...out,
          error: `${name} requires a value (got flag ${v}; a value that starts with - needs ${name}=${v})`,
        }
      const value = parseSettingValue(set.kind, v)
      if (value === null) return { ...out, error: settingRefusal(set.path, name, v) }
      out.settings[set.path] = value
    } else if (a.startsWith('-')) {
      // vx takes no short flag, so one no hint claims (`vx run test -t adds`)
      // is the task's: it goes after `--`. A long one far from any vx flag gets
      // no guess: a vx typo sent to the task would be ignored unseen.
      const own = flagHint(verb, a)
      if (own !== '' || !/^-[^-]/.test(a)) return { ...out, error: `unknown flag: ${a}${own}` }
      // Only the flag and its words move (`-j 1 --all` moved `--all` too). The
      // line is parsed again so a later task flag moves as well, and a refused
      // line is not suggested.
      let end = i + 1
      while (end < before.length && !before[end]!.startsWith('-')) end++
      const rest = [...before.slice(0, i), ...before.slice(end)]
      const taken = [...moved, ...before.slice(i, end)]
      const line = [...rest, '--', ...taken, ...out.forwardArgs]
      const again = parse([...rest, '--', ...out.forwardArgs], verb, taken)
      // The suggested line must run: one of many tasks forwards nothing, and
      // one with no task left has nothing to run.
      const forwarded =
        again.error === undefined
          ? again.tasks.length > 0 && parse(line, verb).error === undefined
            ? line
            : undefined
          : again.forwarded
      const hint =
        forwarded === undefined
          ? ''
          : ` (did you mean vx ${verb} ${forwarded.map(shellQuote).join(' ')}?)`
      return { ...out, error: `unknown flag: ${a}${hint}`, ...(forwarded ? { forwarded } : {}) }
    } else {
      // A config may not declare such a name (`taskNameProblem`); a pasted
      // newline was refused as an unknown task, printed raw.
      if (hasControl(a))
        return {
          ...out,
          error: `task ${JSON.stringify(a)} holds a control character, which no task name may hold — retype it`,
        }
      out.firstTaskAt ??= i
      out.tasks.push(a)
    }
  }

  if (cacheSpecError !== undefined) {
    return { ...out, error: cacheSpecError }
  }
  // `VX_CACHE_POLICY` is the spec a run takes when no flag names one.
  const envSpec = process.env['VX_CACHE_POLICY'] || undefined
  if (!cacheFlag && envSpec !== undefined) {
    const refused = cachePolicyEnvRefusal(envSpec)
    if (refused !== null) return { ...out, error: refused }
    cachePolicy = parseCachePolicy(envSpec, cachePolicy)
    if (/remote:[rw]/.test(envSpec)) out.remoteRequested = 'VX_CACHE_POLICY'
  }
  // --no-cache (all off) beats --force (reads off, writes kept), both
  // layered on top of the spec; with none named, on the workspace's.
  const flags: CacheFlags = {
    ...(noCacheFlag ? { noCache: true } : {}),
    ...(forceFlag ? { force: true } : {}),
  }
  out.cache = applyCacheFlags(cachePolicy, flags)
  if (!cacheFlag && envSpec === undefined) out.cacheFlags = flags

  // Forwarded args are one command's (M, 2026-11-22): a run of several
  // tasks, or of whatever a change reaches, cannot say which. A --all or
  // --filter run is refused once planned, if it asks for more than one.
  if (out.forwardArgs.length > 0) {
    // A name given twice is one task, as the run takes it.
    const names = [...new Set(out.tasks)]
    const many =
      out.affected !== undefined
        ? '--affected'
        : names.length > 1
          ? `${names.length} tasks: ${names.join(', ')}`
          : undefined
    // The example names the run's own task: `app#test -- --watch` was one
    // the workspace may not have.
    if (many !== undefined)
      return {
        ...out,
        error: `forwarded args (after --) go to one task in one project; run that task alone, e.g. vx run ${names[0] ?? 'app#test'} -- … (got ${many})`,
      }
  }
  // A run prints no JSON of its own; `vx last --format json` reads it after.
  if (format !== undefined && !dryFlag) return { ...out, error: FORMAT_NEEDS_DRY }
  if (dryFlag) out.dry = format ?? 'pretty'
  // A profile is about a run: the planning branch returns before it is written.
  if (out.dry !== undefined && out.profile !== undefined) {
    return { ...out, error: '--dry skips execution; --profile needs a real run' }
  }
  return out
}

/** `--format` without `--dry`: a pipeline's saved `dry` may still supply it. */
export const FORMAT_NEEDS_DRY =
  '--format prints the plan, so it needs --dry (the run as JSON is `vx last --format json` after it)'

/**
 * The run's intent from its selection flags: broad iff `--all` / `--filter` /
 * `--affected` (news, not output); else focused ("their" task, shown). Cwd and
 * task count do not matter.
 */
export function detectFlow(
  parsed: Pick<RunArgs, 'all' | 'filters' | 'affected'>,
): 'focused' | 'broad' {
  return parsed.all || parsed.filters.length > 0 || parsed.affected !== undefined
    ? 'broad'
    : 'focused'
}

/** The filters a run's scope comes from: `--filter`s, with `--affected` as its `...[<base>]`. */
async function scopeFilters(
  parsed: RunArgs,
  cwd: string,
  affectedInstead?: string,
): Promise<
  { filterStrings: string[]; affected?: AffectedFilter } | { error: string; code?: string }
> {
  // `--affected[=<base>]` is `--filter '...[<base>]'`: the changed projects and
  // their dependents, what a CI gate must run. `--filter '[<base>]'` is
  // changed-only. One code path for filters, --affected and both.
  // `applyFilters` takes includes before excludes, so `--affected --filter
  // '!app'` drops app either way. First, so messages name it first.
  const filterStrings = [...parsed.filters]
  let affected: AffectedFilter | undefined
  if (parsed.affected !== undefined) {
    // With --all given, "run --all" is advice already taken.
    const f = await affectedFilterFor(
      cwd,
      parsed.affected,
      affectedInstead ??
        (parsed.all
          ? 'drop --affected, --all runs every project (the cache skips what did not change)'
          : undefined),
    )
    if ('error' in f) return f
    affected = f
    filterStrings.unshift(f.filter)
  }
  return { filterStrings, ...(affected !== undefined ? { affected } : {}) }
}

/**
 * Resolve parsed `vx run` argv into `RunOptions`, shared by `run` and `watch`
 * so both select alike.
 *
 * Returns options, an error, or `nothingSelected` (nothing changed since the
 * base: a clean exit). The caller prefixes messages with its verb. Expects
 * `parsed.tasks` filled (the picker, for `vx run`).
 */
export async function resolveRunOptions(
  parsed: RunArgs,
  cwd: string,
  tasks: readonly string[],
  verb: 'run' | 'watch' = 'run',
  /** Given, it learns the ref `--affected` diffed from (`--dry --format json` states it). */
  scopeOut?: { affectedBase?: string },
  /** What to do instead of a bare `--affected` on the base branch (`vx pipeline`'s own advice). */
  affectedInstead?: string,
): Promise<CoreRunOptions | { error: string; code?: string } | { nothingSelected: string }> {
  for (const t of tasks) {
    // A blank name (`vx run --all ''`) otherwise reached the orchestrator,
    // which refuses it in the embedder API's words.
    if (t.trim() === '')
      return { error: `empty task name ${JSON.stringify(t)} (vx show lists the tasks)` }
    // A bare name runs in the cwd project: `--all` is every project.
    const error = anchoredSpecError(
      t,
      (task) => `vx ${verb} ${task} --all runs it in every project`,
    )
    if (error !== undefined) return { error }
    // No config can declare a padded name (taskNameProblem): `'build '` was
    // reported as "no projects declare task(s): build", its space unseen.
    const task = t.slice(t.indexOf('#') + 1)
    if (task.trim() !== task) {
      return {
        error: `task name ${JSON.stringify(task)} has surrounding whitespace (vx show lists the tasks)`,
      }
    }
  }

  const scope = await scopeFilters(parsed, cwd, affectedInstead)
  if ('error' in scope) return scope
  const { filterStrings, affected: affectedFilter } = scope
  // `...[<base>]`: the base alone.
  if (scopeOut !== undefined && affectedFilter !== undefined)
    scopeOut.affectedBase = affectedFilter.filter.slice(4, -1)

  // Project scope applies to bare task names only. Anchored entries
  // (pkg#task) resolve directly to their own project regardless.
  const bareTasks = tasks.filter((t) => !t.includes('#'))
  const anchoredTasks = tasks.filter((t) => t.includes('#'))
  let projects: string[] | undefined
  let staged: RunHandoff['staged']
  let discovered: RunHandoff['discovered']
  let selectedByDiff = false
  let affected: CoreRunOptions['affected']
  let outright: string[] | undefined
  // Resolved even when every task is anchored and the scope goes unused:
  // a filter or ref the user typed is judged, as it is beside a bare task.
  const resolved =
    filterStrings.length > 0
      ? await resolveFilters(
          cwd,
          filterStrings,
          parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {},
          affectedFilter,
          verb,
        )
      : undefined
  if (resolved !== undefined && 'error' in resolved) return resolved
  if (bareTasks.length === 0) {
    projects = undefined
  } else if (resolved !== undefined) {
    if ('empty' in resolved) {
      // "Nothing changed" ends the bare tasks the filter scopes, never an
      // anchored `pkg#task`, which resolves regardless of scope.
      const typo = await undeclaredTasks(bareTasks, cwd, resolved.discovered)
      if (typo !== undefined) return { error: typo, code: 'VX_E_UNKNOWN_TASK' }
      if (anchoredTasks.length === 0) return { nothingSelected: resolved.empty }
      sayNotice('info', 'vx run', `${resolved.empty} — running ${anchoredTasks.join(', ')} only`)
      projects = []
      discovered = resolved.discovered
    } else {
      projects = resolved.names
      selectedByDiff = resolved.byDiff
      // The graph walk staged every config; the run reuses those entries
      // instead of evaluating and staging them a second time.
      staged = resolved.staged
      discovered = resolved.discovered
      affected = resolved.affected
      outright = resolved.outright
    }
  } else if (parsed.all) {
    projects = undefined
    discovered = await findAllSelection(
      cwd,
      parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {},
    ).catch((err: unknown) => {
      // Watch keeps watching a workspace whose lock is missing or behind:
      // its first cycle fails on it, and a `vx lock` re-runs (item 1017).
      if (verb === 'watch' && err instanceof UserError && err.code === 'VX_E_LOCK') return undefined
      throw err
    })
  } else {
    const cwdProject = await findCwdSelection(
      cwd,
      parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {},
    )
    if (!cwdProject) {
      const named = await projectNameHint(tasks, cwd)
      if (named !== null) return { error: `not inside a project: ${named}${seeHelp(verb)}` }
      // `vx run app#build --profile out.json` at the root read `out.json` as
      // a bare task: name the `=` form, not only the project it lacks.
      const spaced = bareTasks.includes(parsed.spaced?.value ?? '')
        ? await spacedHint(parsed, cwd)
        : ''
      return {
        error: `not inside a project: run from a project directory, or pass --all or --filter <pattern>${spaced && `;${spaced}`}${seeHelp(verb)}`,
      }
    }
    projects = [cwdProject.name]
    discovered = cwdProject.discovered
  }

  const handoff: RunHandoff = {
    ...(parsed.remoteRequested ? { remoteRequested: parsed.remoteRequested } : {}),
    // A laptop reads the shared cache and never writes it (owner); naming the
    // remote in `--cache-policy` is asking to.
    ...(!parsed.remoteRequested && ciProvider() === null ? { remoteReadOnlyByDefault: true } : {}),
    ...(parsed.verbosity > 0 ? { summaryTable: true } : {}),
  }
  const opts: CoreRunOptions = {
    cwd,
    tasks: [...tasks],
    ...(parsed.cacheFlags !== undefined
      ? { cacheFlags: parsed.cacheFlags }
      : { cache: parsed.cache }),
    flow: detectFlow(parsed),
    ...(parsed.failFast !== undefined ? { failFast: parsed.failFast } : {}),
    forwardArgs: parsed.forwardArgs,
    // isatty, not process.stdin: touching the stream opens it, and a config
    // that throws then reports an extra native stack frame.
    ...(isatty(0) ? { tty: true } : {}),
    handoff,
  }
  if (parsed.excludeDependencies === 'all') {
    opts.excludeDependencies = 'all'
  } else if (parsed.excludeDependencies.length > 0) {
    opts.excludeDependencies = parsed.excludeDependencies
  }
  if (projects !== undefined) opts.projects = projects
  if (selectedByDiff) handoff.selectedByDiff = true
  if (resolved !== undefined && projects !== undefined) handoff.selectedByFilter = true
  if (affected !== undefined) opts.affected = affected
  if (outright !== undefined) handoff.selectedOutright = outright
  if (staged !== undefined) handoff.staged = staged
  if (discovered !== undefined) handoff.discovered = discovered
  if (parsed.cacheDir !== undefined) opts.cacheDir = parsed.cacheDir
  for (const [path, field] of SETTING_OPTIONS) {
    if (parsed.settings[path] !== undefined) Object.assign(opts, { [field]: parsed.settings[path] })
  }
  if (parsed.profile !== undefined) opts.profile = parsed.profile
  // `--affected`'s base is the branch's for the cache scope too.

  return opts
}

/** How many task names a run with no task names before `and N more`. */
const TASKS_SHOWN = 12

/**
 * `invocation`: the line `vx last` replays, when it is not `vx run <args>`
 * (`vx pipeline pr`). `saved`: each flag a pipeline saved, to the key that
 * holds it. `pipeline`: the pipeline it runs, and its advice for a bare
 * `--affected` on the base branch.
 */
export async function runCmd(
  args: readonly string[],
  invocation?: readonly string[],
  saved: ReadonlyMap<string, string> = new Map(),
  pipeline?: { name: string; affectedInstead: string },
): Promise<number> {
  // `vx pipeline pr` refuses as itself, not as the `vx run` it stands for.
  const verb = invocation?.[1] ?? 'run'
  // A refusal naming a flag nobody typed names the key that saved it.
  const refused = (message: string, code: string): number =>
    refuse(verb, args, `${message}${savedNote(message, saved)}`, code)
  const parsed = parseRunArgs(args)
  if (parsed.error) {
    return refused(`${parsed.error}${seeHelp('run')}`, 'VX_E_USAGE')
  }

  const cwd = process.cwd()
  const unknownTask = async (message: string): Promise<number> =>
    refused(
      // Its tasks are the pipeline's alone: `vx pipeline` takes none typed.
      `${message}${await spacedHint(parsed, cwd)}${pipeline === undefined ? '' : `\n  tasks are \`pipelines.${pipeline.name}.tasks\` in .vx/workspace`}`,
      'VX_E_UNKNOWN_TASK',
    )
  if (parsed.profile !== undefined) {
    const problem = profileProblem(cwd, parsed.profile)
    if (problem !== undefined) return refused(problem, 'VX_E_USAGE')
  }
  let tasks = [...parsed.tasks]
  let picked: string | undefined

  // No positionals: the interactive picker (TTY only), yielding one anchored
  // pkg#task.
  if (tasks.length === 0) {
    const load = parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {}
    // `--filter` / `--affected` scope the menu and the list, as they scope a
    // bare task.
    const selection = async (): Promise<
      { only?: ReadonlySet<string> } | { error: string; code?: string } | { empty: string }
    > => {
      const scope = await scopeFilters(parsed, cwd)
      if ('error' in scope) return scope
      if (scope.filterStrings.length === 0) return {}
      const selected = await resolveFilters(cwd, scope.filterStrings, load, scope.affected)
      if ('error' in selected || 'empty' in selected) return selected
      return { only: new Set(selected.names) }
    }
    // A JSON answer is for a program, which cannot pick from a menu: an
    // agent on a pty waited at the picker forever.
    const forProgram = parsed.dry === 'json'
    if (!process.stdin.isTTY || forProgram) {
      const scoped = await selection()
      if ('error' in scoped) return refused(scoped.error, scoped.code ?? 'VX_E_USAGE')
      const asked =
        'empty' in scoped ? undefined : (scoped.only ?? (parsed.all ? 'all' : undefined))
      const here = 'empty' in scoped ? null : await taskNamesHere(cwd, asked)
      const names = here?.names ?? []
      const shown = names.slice(0, TASKS_SHOWN)
      const more = names.length - shown.length
      const list = `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
      // A workspace with no task yet is told how to declare one, as the
      // picker tells it; the example line is for outside a workspace.
      // Only the cwd project's names were read: another project may have one.
      const elsewhere =
        here !== null && shown.length === 0 && asked === undefined && here.project !== null
          ? ((await taskNamesHere(cwd, 'all'))?.names ?? [])
          : []
      if (
        here !== null &&
        shown.length === 0 &&
        typeof asked !== 'object' &&
        elsewhere.length === 0
      ) {
        return refused(noTasksDeclared(), 'VX_E_USAGE')
      }
      // A root project with none of its own (the one `vx init` writes): the
      // example `vx run build` then refused, as only other projects declare it.
      const others = elsewhere.slice(0, TASKS_SHOWN)
      const othersList = `${others.join(', ')}${elsewhere.length > others.length ? ` and ${elsewhere.length - others.length} more` : ''}`
      // Outside a project a bare name is refused without --all: the list
      // said "tasks here", and `vx run build` then said "not inside a project".
      const tasksHere =
        'empty' in scoped
          ? scoped.empty
          : shown.length === 0
            ? elsewhere.length > 0
              ? `${here!.project} declares none, the workspace's tasks with --all: ${othersList}`
              : 'vx run <task>, e.g. vx run build'
            : asked === 'all'
              ? `every project's tasks: ${list}`
              : asked !== undefined
                ? `the selected projects' tasks: ${list}`
                : here?.project === null
                  ? `not inside a project, the workspace's tasks with --all: ${list}`
                  : `tasks here: ${list}`
      return refuse(
        'run',
        args,
        `missing task name (${forProgram ? 'a JSON answer opens' : 'stdin is not a TTY, so'} no picker; ${tasksHere})${seeHelp('run')}`,
        'VX_E_USAGE',
      )
    }
    // Every run needs git: refused here, not after the user has chosen.
    const refusal = gitRefusal(await findWorkspaceRoot(cwd))
    if (refusal !== undefined) {
      sayLine('error', refusal.message, `vx ${verb}`)
      return 1
    }
    const scoped = await selection()
    if ('error' in scoped) return refused(scoped.error, scoped.code ?? 'VX_E_USAGE')
    if ('empty' in scoped) {
      sayNotice('info', `vx ${verb}`, scoped.empty)
      return 0
    }
    const chosen = await pickTask(cwd, {}, load, scoped.only)
    if (chosen === 'interrupted') return 130
    if (!chosen) return 1
    picked = `${chosen.project}#${chosen.task}`
    tasks = [picked]
  }

  const scopeOut: { affectedBase?: string } = {}
  const resolved = await resolveRunOptions(
    parsed,
    cwd,
    tasks,
    'run',
    scopeOut,
    pipeline?.affectedInstead,
  )
  if ('error' in resolved)
    return resolved.code === 'VX_E_UNKNOWN_TASK'
      ? unknownTask(resolved.error)
      : refused(resolved.error, resolved.code ?? 'VX_E_USAGE')
  // `--dry --format json` prints a plan even when there is nothing to run: a script
  // reading stdout broke exactly then (Growth).
  const nothingToRun = (): 0 => {
    if (parsed.dry === 'json') ui.data('out', formatPlanJson({ tasks: [] }, scopeOut.affectedBase))
    return 0
  }
  if ('nothingSelected' in resolved) {
    sayNotice('info', `vx ${verb}`, resolved.nothingSelected)
    return nothingToRun()
  }
  const opts = resolved
  // The raw invocation for the `invocations` row. `args` is everything after
  // `run`, quoted so `vx last` replays one pasteable line; a picked task is
  // named, or the line would reopen the picker.
  opts.command = (invocation ?? ['vx', 'run', ...(picked !== undefined ? [picked] : []), ...args])
    .map((a, i) => (i < 2 ? a : shellQuote(a)))
    .join(' ')

  // Planning short-circuits execution: the full task graph + a cache probe.
  if (parsed.dry !== undefined) {
    const plan = await planCore(opts)
    // Refused as a run refuses: `--dry --format json` gets the error document.
    if (plan.unresolvedTasks !== undefined && plan.unresolvedTasks.length > 0) {
      return unknownTask(
        `no projects declare task(s): ${plan.unresolvedTasks.join(', ')}.${plan.unresolvedHint ?? ''}`,
      )
    }
    if (plan.tasks.length === 0) {
      // The run's own line: a dry run that guessed from the scope alone said no
      // affected project declared a task one did.
      if (plan.noneAffected !== undefined) {
        sayLine('info', plan.noneAffected, `vx ${verb}`)
        return nothingToRun()
      }
      if (opts.handoff?.selectedByDiff === true) {
        sayNotice('info', `vx ${verb}`, `no affected project declares task(s): ${tasks.join(', ')}`)
        return nothingToRun()
      }
      return unknownTask(`no projects declare task(s): ${tasks.join(', ')}`)
    }
    if (parsed.dry === 'json') {
      ui.data('out', formatPlanJson(plan, scopeOut.affectedBase))
    } else {
      ui.print('out', planReport(plan))
    }
    // The run fails a task whose key cannot be derived; its plan does too.
    return isKeyFailed(plan) ? 1 : 0
  }

  // A run executes in this process. Where each task's command runs is the
  // `executor` capability's; there is no whole-run delegation.
  const summary = await runOrchestrator(opts)
  if (summary.refused !== undefined) {
    return summary.refused.startsWith('no projects declare')
      ? unknownTask(summary.refused)
      : refused(summary.refused, 'VX_E_REFUSED')
  }
  return summary.ok ? 0 : 1
}

/** `\n  --affected is \`pipelines.pr.affected\` in .vx/workspace` for each saved flag `message` names. */
function savedNote(message: string, saved: ReadonlyMap<string, string>): string {
  let out = ''
  for (const [flag, key] of saved)
    if (
      new RegExp(`(?<![\\w-])${flag}(?![\\w-])`).test(message) ||
      // A filter matching no project is refused as `filter(s)`.
      (flag === '--filter' && message.startsWith('no projects matched filter(s)'))
    )
      out += `\n  ${flag} is ${key} in .vx/workspace`
  return out
}

/**
 * The `=` form a refused task name was likely meant as: the word after a
 * bare `--affected` or `--profile`, when no project declares it.
 */
export async function spacedHint(parsed: RunArgs, cwd: string): Promise<string> {
  const s = parsed.spaced
  if (s === undefined || (await undeclaredTasks([s.value], cwd)) === undefined) return ''
  const what = s.flag === '--affected' ? 'base' : 'file'
  return ` \`${s.flag}\` takes its ${what} with '=': ${s.flag}=${s.value}`
}

/**
 * Why `--profile` cannot write `target`, asked before the run (a directory died
 * with EISDIR only after). A missing parent is made by the write.
 */
function profileProblem(cwd: string, target: string): string | undefined {
  let st
  try {
    st = statOrAbsent(path.resolve(cwd, target))
  } catch (err) {
    // A loop of links crashed the run with a raw stack.
    if ((err as NodeJS.ErrnoException).code !== 'ELOOP') throw err
    return `--profile: ${target} loops back through links and never ends — name a file`
  }
  // `--profile=traces/` with no `traces` yet wrote the trace as a file named `traces`.
  if (st?.isDirectory() === true || (st === undefined && target.endsWith('/')))
    return `--profile: ${target} is a directory — name a file, e.g. --profile=${path.join(target, 'profile.json')}`
  // `--profile=.vx/workspace.ts` wrote the trace over the workspace file,
  // and every verb after failed to parse it; a run never writes the locks.
  // Through a link (`--profile=lk/projects.lock`, lk -> .vx) it wrote the lock.
  const at = st === undefined ? undefined : realpathSync(path.resolve(cwd, target))
  if (
    at !== undefined &&
    path.basename(path.dirname(at)) === '.vx' &&
    VX_OWN_FILE.test(path.basename(at))
  )
    return `--profile: ${target} is the workspace's own file, which a run never writes — name another file`
  return undefined
}

const VX_OWN_FILE = /^(?:workspace\.[cm]?[jt]s|[^/]+\.lock|\.git(?:ignore|attributes))$/
