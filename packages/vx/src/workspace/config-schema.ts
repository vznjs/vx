// What a config may say: the validators for `vx.config.*` and
// `.vx/workspace.*`, apart from the loader (how a file is evaluated). Every
// object level refuses an unknown key, every message names the level and
// what it accepts, and `validateProjectConfig` is the one boundary the
// loader, the lockfile's frozen path and the plugin `project` stage all
// cross.

import { skewNote } from './plugin-skew.js'
import { validateExternal } from './external.js'
import path from 'node:path'
import {
  PLATFORMS,
  PLUGIN_FUNCTION_HOOKS,
  PLUGIN_HOOKS,
  PLUGIN_PACKAGE,
  type InputStability,
  type Plugin,
  type ProjectConfig,
  type TaskConfig,
  type WorkspaceConfig,
} from '../config.js'
import {
  CORE_VERBS,
  nearest,
  normalizeGlob,
  UserError,
  BUN_GLOB_WILDCARDS,
  EXTGLOB,
  braceAlternatives,
  braceExpansionCount,
  braceRange,
  BRACE_RANGE_LIMIT,
  anyTaskGlob,
  asTrees,
  isLiteralPattern,
  taskGlob,
  GLOB_WILDCARDS,
  hasControl,
  parseDependencySpec,
  DependencySpecError,
  envExclusions,
  envPatternProblem,
  ESSENTIAL_ENV,
} from '../util/index.js'
import {
  envName,
  parseSettingValue,
  setting,
  SETTING_GROUPS,
  SETTINGS,
  settingEnv,
  settingRefusal,
} from '../settings.js'
import { compileNameGlob, parseFilter } from './filter.js'
import { nonJsonMessage, nonJsonPaths } from './json-data.js'
import { PIPELINE_FLAGS } from './pipeline.js'
import { projectNameProblem, ROOT_NAME } from './workspace.js'

// Mirrors `WorkspaceConfig` in src/config.ts. Unknown keys are REJECTED for
// the same reason the task levels reject them: `plugin: [...]` (singular)
// declared no plugins and ran the workspace bare, `cacheDirectory` left the
// cache where it was — a config that loads and quietly does nothing it says.
const CACHE_SCOPE_RULE =
  "must be a scope name of letters, digits and . _ - / @ : (at most 128), like 'vznjs/vx:feat-x'"

/** A cache scope's rule, for `VX_CACHE_SCOPE` and a plugin's `setBranch`. */
export function isCacheScope(v: unknown): v is string {
  return typeof v === 'string' && /^[\w.@/:-]{1,128}$/.test(v)
}

const BASE_BRANCH_RULE = "must be a branch name like 'main'"

/**
 * A branch name git takes after `origin/` (`git check-ref-format --branch`):
 * a leading '-' would reach git as an option, and whitespace, `..`,
 * `~^:?*[\\` are no ref's. A ref spelling (`origin/main`,
 * `refs/heads/main`) is no branch either: vx looked for
 * `origin/origin/main`, found no base, and a run on main took a branch's
 * cache scope. `@{u}`, `main.lock`, `a/.b`, `main/` or `HEAD` loaded and
 * every `--affected` run then refused with "no base here: set baseBranch".
 */
function isBaseBranch(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[^-\s~^:?*[\\][^\s~^:?*[\\]*$/.test(value) &&
    !hasControl(value) &&
    !value.includes('..') &&
    !value.includes('@{') &&
    value !== '@' &&
    value !== 'HEAD' &&
    !value.endsWith('.') &&
    value.split('/').every((c) => c !== '' && !c.startsWith('.') && !c.endsWith('.lock')) &&
    !/^(?:origin|refs)\//.test(value)
  )
}

/**
 * A branch's cache scope, `<owner>/<repo>:<branch>`: what CI writes for a
 * branch and a laptop on it reads. The repository's
 * identity, not a remote's local name, so a clone whose `origin` is a fork
 * names the fork. A name may hold characters a scope may not; each
 * becomes `_`.
 */
export function branchCacheScope(repo: string, branch: string): string {
  return `${repo.toLowerCase()}:${branch}`.replace(/[^\w.@/:-]/g, '_').slice(0, 128)
}

/** Why a `VX_CACHE_SCOPE` value is refused. */
export function cacheScopeError(source = 'VX_CACHE_SCOPE'): string {
  return `${source} ${CACHE_SCOPE_RULE}`
}

/** Why `VX_CACHE_SCOPE` (`got`) is refused, as the run's error: usage, as every `VX_*` value is. */
export function cacheScopeEnvError(got: string): UserError {
  return new UserError(`${cacheScopeError()} (got ${got})`, 'VX_E_USAGE')
}

/** Why a run refuses this `VX_BASE_BRANCH`, or null. */
export function baseBranchEnvRefusal(value: string): string | null {
  return isBaseBranch(value) ? null : `VX_BASE_BRANCH ${BASE_BRANCH_RULE} (got ${String(value)})`
}

/** `baseBranch`: `VX_BASE_BRANCH`, else the workspace's; undefined lets git name it. */
export function configuredBaseBranch(workspace: WorkspaceConfig | null): string | undefined {
  const env = settingEnv('baseBranch')
  const refusal = env === undefined ? null : baseBranchEnvRefusal(env as string)
  if (refusal !== null) throw new UserError(refusal, 'VX_E_USAGE')
  return (env as string | undefined) ?? workspace?.baseBranch
}

const STRATEGIES = ['immutable', 'mutable', 'unchecked'] as const
const SEVERITIES = ['warn', 'error'] as const
const INPUT_STABILITY_FIELDS = new Set(['strategy', 'severity'])
const oneOf = (values: readonly string[]): string =>
  `must be ${values
    .map((v) => `'${v}'`)
    .join(', ')
    .replace(/, ([^,]*)$/, ' or $1')}`

function validateInputStability(stability: unknown, at: string): void {
  if (typeof stability !== 'object' || stability === null || Array.isArray(stability)) {
    throw new UserError(`${at} must be an object — \`stability: { strategy: 'mutable' }\``)
  }
  assertKnownFields(stability, INPUT_STABILITY_FIELDS, at)
  const { strategy, severity } = stability as Record<string, unknown>
  if (strategy !== undefined && !STRATEGIES.includes(strategy as never)) {
    throw new UserError(`${at}.strategy ${oneOf(STRATEGIES)}`)
  }
  if (severity !== undefined && !SEVERITIES.includes(severity as never)) {
    throw new UserError(`${at}.severity ${oneOf(SEVERITIES)}`)
  }
}

/**
 * `VX_INPUTS_STABILITY_STRATEGY` and `_SEVERITY`, which override every
 * task's `inputs.stability` for the run: each undefined when unset or
 * empty, refused when it names no value.
 */
export function inputStabilityEnv(): InputStability {
  const strategy = settingEnv('inputs.stability.strategy') as InputStability['strategy']
  const severity = settingEnv('inputs.stability.severity') as InputStability['severity']
  return {
    ...(strategy !== undefined ? { strategy } : {}),
    ...(severity !== undefined ? { severity } : {}),
  }
}

const WORKSPACE_FIELDS = new Set<string>([...SETTING_GROUPS, 'baseBranch', 'pipelines', 'plugins'])

/**
 * `.vx/workspace`'s settings, as `src/settings.ts` lists them: each group's
 * fields, and the nested objects (`run.rules`) with theirs.
 */
const GROUP_FIELDS = new Map<string, Set<string>>()
for (const s of SETTINGS) {
  if (s.config === false) continue
  const parts = s.path.split('.')
  for (let i = 1; i < parts.length; i++) {
    const at = parts.slice(0, i).join('.')
    if (!GROUP_FIELDS.has(at)) GROUP_FIELDS.set(at, new Set())
    GROUP_FIELDS.get(at)!.add(parts[i]!)
  }
}
// A list of objects, so no setting: no variable or flag can say it.
GROUP_FIELDS.get('run.rules')!.add('dependencies')

/** A setting's value or the level holding it, held to the schema. */
function validateSettingsAt(value: unknown, at: string, configPath: string): void {
  const where = `${configPath}: \`${at}\``
  const fields = GROUP_FIELDS.get(at)
  if (fields !== undefined) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      if (at === 'cache')
        // Turbo's and Nx's workspace `cache: true` is a task's own `cache` in vx.
        throw new UserError(
          `${where} must be an object like { dir, policy }; a task caches through its own \`cache\` in its project's vx.config`,
        )
      throw new UserError(`${where} must be an object (fields: ${[...fields].join(', ')})`)
    }
    assertKnownFields(value, fields, where)
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) validateSettingsAt(v, `${at}.${k}`, configPath)
    }
    return
  }
  if (at === 'run.rules.dependencies') validateDependencyRules(value, where, configPath)
  else validateSettingValue(value, at, where)
}

const RULE_FIELDS = new Set(['from', 'allow', 'deny'])

function validateDependencyRules(value: unknown, where: string, configPath: string): void {
  const shape = `an array of { from, allow?, deny? }, each a selector like 'tag:app' or '@acme/*'`
  if (!Array.isArray(value)) throw new UserError(`${where} must be ${shape}`)
  // The whole path inside one code span, as the frame reads a setting.
  const at = (i: number, rest = '') => `${configPath}: \`run.rules.dependencies[${i}]${rest}\``
  const selector = (v: unknown) => typeof v === 'string' && v.trim() !== '' && v !== 'tag:'
  const matchable = (v: string, field: string) => {
    const why = ruleSelectorProblem(v)
    if (why !== null)
      throw new UserError(
        `${field} ${JSON.stringify(v)} ${why}; a selector is 'tag:<tag>' or a project name, ` +
          `either may hold '*' (like 'tag:app' or '@acme/*')`,
      )
  }
  for (const [i, rule] of (value as unknown[]).entries()) {
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule))
      throw new UserError(`${at(i)} must be { from, allow?, deny? }`)
    assertKnownFields(rule, RULE_FIELDS, at(i))
    const { from, allow, deny } = rule as Record<string, unknown>
    if (!selector(from)) throw new UserError(`${at(i, '.from')} must be a selector like 'tag:app'`)
    matchable(from as string, at(i, '.from'))
    for (const [k, list] of [
      ['allow', allow],
      ['deny', deny],
    ] as const) {
      const field = at(i, `.${k}`)
      if (list !== undefined && (!Array.isArray(list) || !list.every(selector)))
        throw new UserError(`${field} must be an array of selectors like 'tag:lib'`)
      for (const [j, v] of ((list ?? []) as string[]).entries()) matchable(v, at(i, `.${k}[${j}]`))
    }
    // A rule that says nothing reads as a constraint and checks nothing.
    if (allow === undefined && deny === undefined)
      throw new UserError(
        `${at(i)} names neither \`allow\` nor \`deny\`: add one, or drop the rule`,
      )
    if (allow === undefined && (deny as unknown[]).length === 0)
      throw new UserError(
        `${at(i, '.deny')} is empty and there is no \`allow\`: the rule checks nothing; add a selector, or drop the rule`,
      )
  }
}

/**
 * Why a rule selector can match no project, or null. The checker reads a
 * selector as a tag or name glob only, so a `--filter` form loaded and
 * matched nothing, and a `deny` of it passed every edge. Asked of the
 * filter parser itself, as `tagProblem`.
 */
function ruleSelectorProblem(s: string): string | null {
  const glob = s.startsWith('tag:') ? s.slice(4) : s
  if (s.trim() !== s || glob.trim() !== glob) return 'has surrounding whitespace'
  // The root's own name, which the filter reads as the root's directory.
  if (s === ROOT_NAME) return null
  if (s.startsWith('!')) return "starts with '!', which a filter reads as an exclusion"
  // The filter parser refuses one, which the catch below would read as a walk.
  if (hasControl(s)) return 'holds a control character'
  const walk = "starts or ends with '...', which a filter reads as a dependency walk"
  let f: ReturnType<typeof parseFilter>
  try {
    f = parseFilter(s, '/')
  } catch {
    // `...` alone: the walk with no project between.
    return wholeRange(glob) ?? walk
  }
  if (f.withDeps || f.withDependents || f.onlyDeps || f.onlyDependents) return walk
  if (f.gitSince !== undefined)
    return `ends in "[${f.gitSince}]", which a filter reads as a git range`
  if (f.isPath) return 'reads as a directory to a filter'
  return null
}

/** `value` as the setting at `path` takes it, refused in `where`'s words. */
function validateSettingValue(value: unknown, path: string, where: string): void {
  const { kind } = setting(path)
  // A file's values are typed: a count or a switch is no string (only a
  // share of the cores is), as a variable's or a flag's must be.
  const untyped =
    (kind.type === 'concurrency' && typeof value === 'string' && !value.endsWith('%')) ||
    (kind.type === 'int' && typeof value !== 'number') ||
    (kind.type === 'bool' && typeof value !== 'boolean') ||
    (kind.type === 'size' && value === 'false')
  if (untyped || parseSettingValue(kind, value) === null) {
    throw new UserError(settingRefusal(path, where, value, shown(value)))
  }
}

const PIPELINE_FIELDS = new Set(['tasks', 'env', ...Object.keys(PIPELINE_FLAGS)])

const plainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const words = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((w) => typeof w === 'string' && w.trim() !== '' && !hasControl(w))

/**
 * `pipelines`: each a saved `vx run` whose values the run's own parser
 * reads, so each is held to its flag's type here, where the file is named.
 */
function validatePipelines(value: unknown, configPath: string): void {
  if (!plainObject(value))
    throw new UserError(
      `${configPath}: \`pipelines\` must be an object of named pipelines, like { pr: { tasks: ['lint', 'test'] } }`,
    )
  assertOneForm(
    Object.keys(value),
    (name, other) =>
      `${configPath}: pipeline name ${JSON.stringify(name)} is ${JSON.stringify(other)} written in ` +
      `another Unicode form — vx pipeline reaches only the one typed the same way. Rename one.`,
  )
  for (const [name, p] of Object.entries(value)) {
    const at = `${configPath}: \`pipelines.${name}\``
    if (name.trim() === '' || name.startsWith('-') || /\s/.test(name) || hasControl(name))
      throw new UserError(
        `${configPath}: pipeline name ${shown(name)} must be a word with no space that does not start with -`,
      )
    if (!plainObject(p))
      throw new UserError(`${at} must be an object like { tasks: ['lint', 'test'] }`)
    assertKnownFields(p, PIPELINE_FIELDS, at)
    const field = (k: string) => `${configPath}: \`pipelines.${name}.${k}\``
    if (!words(p['tasks']))
      throw new UserError(
        `${field('tasks')} must be a non-empty array of task names, like ['lint', 'test']`,
      )
    // Each is a typed task: `--force` was read as the flag, `^build` refused
    // only at the run.
    for (const t of p['tasks']) {
      const why = pipelineTaskProblem(t)
      if (why !== null)
        throw new UserError(
          `${field('tasks')} names ${JSON.stringify(t)}: it ${why}; name a task, or 'pkg#task'`,
        )
    }
    // A variable its `env` sets for a key's setting silently beat the key
    // (an empty value sets nothing).
    for (const n of Object.keys(plainObject(p['env']) ? p['env'] : {})) {
      const key = Object.entries(PIPELINE_FLAGS).find(
        ([k, f]) =>
          f.setting !== undefined &&
          p[k] !== undefined &&
          envName(f.setting) === n &&
          (p['env'] as Record<string, unknown>)[n] !== '',
      )?.[0]
      if (key !== undefined)
        throw new UserError(
          `${field(`env.${n}`)} sets what \`pipelines.${name}.${key}\` sets: drop one`,
        )
    }
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || k === 'tasks') continue
      const where = field(k)
      const setting = PIPELINE_FLAGS[k as keyof typeof PIPELINE_FLAGS]?.setting
      if (setting !== undefined) {
        validateSettingValue(v, setting, where)
        continue
      }
      const bad = (shape: string) => new UserError(`${where} must be ${shape} (got ${shown(v)})`)
      switch (k) {
        case 'env':
          if (
            !plainObject(v) ||
            Object.entries(v).some(([n, x]) => !isEnvName(n) || typeof x !== 'string')
          )
            throw bad("an object of variable names to strings, like { VX_DTE_RUN: '…' }")
          // `$VX_DTE_RELAY` set a variable no plugin reads, and the switch stayed off.
          for (const n of Object.keys(v)) assertBareName(n, where)
          break
        case 'filter':
          if (!words(v)) throw bad("a non-empty array of filters, like ['@acme/*']")
          // Parsed as the run parses it: `...` or `tag:` passed the lock and
          // was refused only when the pipeline ran.
          for (const f of v)
            try {
              parseFilter(f, '/')
            } catch (err) {
              throw new UserError(`${where}: ${(err as Error).message}`)
            }
          break
        case 'affected':
          if (
            typeof v !== 'boolean' &&
            !(typeof v === 'string' && v.trim() !== '' && !hasControl(v))
          )
            throw bad('true, false or a base ref')
          break
        case 'excludeDependencies':
          if (v !== true && !words(v)) throw bad('true or a non-empty array of task names')
          break
        case 'noCache':
        case 'force':
          if (typeof v !== 'boolean') throw bad('true or false')
          break
        case 'verbosity':
          if (!Number.isInteger(v) || (v as number) < 0) throw bad('a non-negative integer')
          break
        case 'profile':
          if (
            typeof v !== 'boolean' &&
            !(typeof v === 'string' && v.trim() !== '' && !hasControl(v))
          )
            throw bad('true, false or a file path')
          break
        case 'dry':
          if (typeof v !== 'boolean') throw bad('true or false')
          break
        case 'format':
          if (v !== 'pretty' && v !== 'json') throw bad("'pretty' or 'json'")
          if (p['dry'] !== true)
            throw new UserError(`${where} formats the plan, so it needs dry: true`)
          break
      }
    }
    if ((p['dry'] ?? false) !== false && (p['profile'] ?? false) !== false)
      throw new UserError(`${at} sets dry and profile: a dry run writes no profile; drop one`)
  }
}

/** The rules a setting's kind cannot say. */
function validateSettingsExtra(config: WorkspaceConfig, configPath: string): void {
  const dir = config.cache?.dir
  if (dir !== undefined && dir.includes('\0')) {
    // No path can carry one: the mkdir's argument error was reported as an
    // unwritable workspace.
    throw new UserError(`${configPath}: \`cache.dir\` holds a NUL, which no path can carry`)
  }
  const base = config.baseBranch
  if (base !== undefined && !isBaseBranch(base)) {
    throw new UserError(`${configPath}: \`baseBranch\` ${BASE_BRANCH_RULE}`)
  }
  // `policy`'s grammar is the cache module's (`parseCachePolicy`), which
  // this module may not import: the run parses it before any task (prepare.ts).
}

/**
 * A refused value as a message quotes it. A workspace file is evaluated
 * in-process and no JSON rule precedes its schema, so a value here may be
 * one `JSON.stringify` throws on (`30n`), drops (a symbol) or misnames
 * (`Infinity` as null): the refusal became a TypeError with a stack.
 */
function shown(v: unknown): string {
  if (typeof v === 'bigint') return `${v}n`
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v)
  // A proxy whose trap throws threw out of the quote: vx's own stack.
  try {
    return JSON.stringify(v) ?? String(v)
  } catch (err) {
    let why = 'a throw'
    try {
      why = err instanceof Error ? err.message : String(err)
    } catch {
      // A thrown value whose own conversion throws: named generically.
    }
    return `a value that threw when read (${why})`
  }
}

/** A `plugins` entry that stands for no plugin: `undefined`, `null` or `false`. */
export function isSkippedPlugin(p: unknown): p is undefined | null | false {
  return p === undefined || p === null || p === false
}

/**
 * `['a', , 'b']`: the array checks skip a hole, and the code past them reads
 * it. A project config's is refused by the JSON rule.
 */
function assertNoHole(value: unknown, where: string, configPath: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value))
        throw new UserError(
          `${configPath}: \`${where}[${i}]\` is empty: remove the comma that leaves it out`,
        )
      assertNoHole(value[i], `${where}[${i}]`, configPath)
    }
  } else if (plainObject(value)) {
    let fields: [string, unknown][] = []
    try {
      fields = Object.entries(value)
    } catch {
      // quiet: a proxy's trap; the field's own check says so
    }
    for (const [k, v] of fields) assertNoHole(v, `${where}.${k}`, configPath)
  }
}

export function validateWorkspace(config: WorkspaceConfig, configPath: string): void {
  // No JSON-data rule here, unlike `validateProjectConfig`: `plugins` holds
  // objects of functions by design, the file is evaluated in-process on
  // every load (never through the config worker), and no key folds its JSON.
  assertKnownFields(config, WORKSPACE_FIELDS, configPath)
  for (const [key, value] of Object.entries(config))
    if (key !== 'plugins') assertNoHole(value, key, configPath)
  for (const group of SETTING_GROUPS) {
    if (config[group] !== undefined) validateSettingsAt(config[group], group, configPath)
  }
  validateSettingsExtra(config, configPath)
  if (config.pipelines !== undefined) validatePipelines(config.pipelines, configPath)
  if (config.plugins !== undefined) {
    if (!Array.isArray(config.plugins)) {
      throw new UserError(`${configPath}: \`plugins\` must be an array of plugin objects`)
    }
    const verbOwners = new Map<string, string>()
    const fileClaimants = new Map<string, { name: string; at: number }>()
    let sandboxOwner: string | undefined
    const seenAt = new Map<object, number>()
    for (const [i, p] of (config.plugins as readonly unknown[]).entries()) {
      // A factory that declines returns nothing, and `cond && plugin()` is
      // false: both are skipped, as Vite skips them.
      if (isSkippedPlugin(p)) continue
      if (p === null || typeof p !== 'object') {
        // Nx's nx.json lists plugins by module name (`'@nx/vite/plugin'`);
        // a vx plugin is the value its package's function returns, and
        // `plugins: [otel]` is that function, not called.
        throw new UserError(
          `${configPath}: \`plugins[${i}]\` must be an object` +
            (typeof p === 'string'
              ? ` — a plugin is what its package's function returns, not a module name`
              : typeof p === 'function'
                ? p.name === ''
                  ? ' — it is a function; call the factory that returns the plugin'
                  : ` — it is the function '${p.name}'; call it: ${p.name}()`
                : ''),
        )
      }
      // The loose schema's shape (unknown-typed hooks) plus the one retired
      // key this loader still refuses by name.
      const plug = p as Partial<Plugin> & { name?: unknown }
      // A plugin's name is its package name and nothing else. `definePlugin`
      // reads it and stamps it under a registry symbol; a plain object, or
      // one whose `name` was overwritten after the stamp, is refused here —
      // the one boundary every plugin crosses.
      const pkg = (p as Record<symbol, unknown>)[PLUGIN_PACKAGE]
      // An async factory called without `await` was told its plugin did not
      // come from definePlugin — it had.
      if (pkg === undefined && typeof (p as { then?: unknown }).then === 'function') {
        throw new UserError(
          `${configPath}: \`plugins[${i}]\` is a Promise — await the factory that returns the plugin`,
        )
      }
      if (typeof pkg !== 'string' || pkg.length === 0) {
        throw new UserError(
          `${configPath}: \`plugins[${i}]\` must come from definePlugin(import.meta, { … }) — a plugin's name is its package name`,
        )
      }
      if (plug.name !== pkg) {
        throw new UserError(
          `${configPath}: \`plugins[${i}].name\` overrides the package name ('${String(plug.name)}' over '${pkg}') — a plugin's name is its package name; drop the field`,
        )
      }
      // One instance twice (two presets sharing it) ran its setup, its
      // handlers and its telemetry sinks twice. Two instances stay two.
      const first = seenAt.get(p)
      if (first !== undefined) {
        throw new UserError(
          `${configPath}: \`plugins[${i}]\` is \`plugins[${first}]\` again (plugin '${pkg}') — declare a plugin once`,
        )
      }
      seenAt.set(p, i)
      // A misspelled hook (`excutor`, `setUp`) was never called and never said:
      // tasks ran here with the plugin's executor unheard.
      for (const key of Object.keys(plug)) {
        if (key === 'name' || (PLUGIN_HOOKS as readonly string[]).includes(key)) continue
        const near = nearest(key, PLUGIN_HOOKS)
        const hint =
          near === undefined ? ` (hooks: ${PLUGIN_HOOKS.join(', ')})` : ` — did you mean '${near}'?`
        throw new UserError(
          `${configPath}: plugin '${pkg}' declares '${key}', which is no plugin hook${skewNote(pkg) || hint}`,
        )
      }
      for (const cap of PLUGIN_FUNCTION_HOOKS) {
        if (plug[cap] !== undefined && typeof plug[cap] !== 'function') {
          throw new UserError(
            `${configPath}: \`plugins[${i}].${cap}\` of plugin '${pkg}' must be a function`,
          )
        }
      }
      if (plug.commands !== undefined) {
        if (plug.commands === null || typeof plug.commands !== 'object') {
          throw new UserError(
            `${configPath}: \`plugins[${i}].commands\` of plugin '${pkg}' must be an object`,
          )
        }
        // A list of commands loaded as the verbs `0`, `1`, … that help listed.
        if (Array.isArray(plug.commands)) {
          throw new UserError(
            `${configPath}: \`plugins[${i}].commands\` must be an object keyed by verb, not an array`,
          )
        }
        for (const [verb, cmd] of Object.entries(plug.commands as Record<string, unknown>)) {
          const c = cmd as { description?: unknown; run?: unknown } | null
          if (
            c === null ||
            typeof c !== 'object' ||
            typeof c.run !== 'function' ||
            typeof c.description !== 'string'
          ) {
            throw new UserError(
              `${configPath}: \`plugins[${i}].commands.${verb}\` of plugin '${pkg}' must be { description: string, run: function }`,
            )
          }
          // A verb the dispatcher would never reach is refused, not left
          // dead: core verbs match first, and two plugins on one verb would
          // hide the second. Checked in the schema so every loader refuses
          // alike. The owner is the package: two plugins one package exports
          // (`bun()` and `pnpm()` both carry `prune`) are one owner, the
          // first declared runs. A flag and an empty word never reach a
          // plugin. `vx completions` writes verbs unquoted into a shell
          // script, so a space or `$(` would break or inject into the user's
          // rc.
          if (!/^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(verb)) {
            throw new UserError(
              `${configPath}: plugin '${plug.name}' declares command '${verb}', which is not a word — a verb is a letter or digit, then letters, digits, ':', '.', '_' or '-'`,
            )
          }
          if ((CORE_VERBS as readonly string[]).includes(verb)) {
            throw new UserError(
              `${configPath}: plugin '${plug.name}' declares command '${verb}', a core verb — core verbs cannot be shadowed`,
            )
          }
          const owner = verbOwners.get(verb)
          if (owner !== undefined && owner !== plug.name) {
            throw new UserError(
              `${configPath}: plugins '${owner}' and '${plug.name}' both declare command '${verb}' — a verb has one owner`,
            )
          }
          verbOwners.set(verb, plug.name)
        }
      }
      if (plug.fingerprint !== undefined) {
        const claim = plug.fingerprint as {
          files?: unknown
          affected?: unknown
          extraFiles?: unknown
          digests?: unknown
        } | null
        if (
          claim === null ||
          typeof claim !== 'object' ||
          !Array.isArray(claim.files) ||
          claim.files.length === 0 ||
          typeof claim.affected !== 'function' ||
          (claim.extraFiles !== undefined && typeof claim.extraFiles !== 'function') ||
          (claim.digests !== undefined && typeof claim.digests !== 'function')
        ) {
          throw new UserError(
            `${configPath}: \`plugins[${i}].fingerprint\` of plugin '${pkg}' must be { files: [name, …], affected: function, extraFiles?: function, digests?: function }`,
          )
        }
        for (const file of claim.files as unknown[]) {
          // A bare name at the workspace root the plugin reads: a lockfile it
          // folds, or a file its stages read (`turbo.json`; `--affected` and
          // `vx watch` ask the claimant about it). A path is
          // refused: the root arm `vx watch` keeps is not recursive.
          if (
            typeof file !== 'string' ||
            file === '' ||
            file === '.' ||
            file === '..' ||
            /[/\\]/.test(file)
          ) {
            throw new UserError(
              `${configPath}: plugin '${plug.name}' claims fingerprint file ${shown(file)}, which is not a file name at the workspace root`,
            )
          }
          const owner = fileClaimants.get(file)
          // One package twice (`plugins: [bun(), bun()]`) read "plugins 'x'
          // and 'x' both claim".
          if (owner !== undefined && owner.name === plug.name) {
            throw new UserError(
              `${configPath}: plugin '${plug.name}' claims fingerprint file '${file}' twice (plugins[${owner.at}] and plugins[${i}]) — a file has one claimant; declare the plugin once`,
            )
          }
          if (owner !== undefined) {
            throw new UserError(
              `${configPath}: plugins '${owner.name}' and '${plug.name}' both claim fingerprint file '${file}' — a file has one claimant`,
            )
          }
          fileClaimants.set(file, { name: plug.name, at: i })
        }
      }
      if (plug.sandbox !== undefined) {
        if (typeof plug.sandbox !== 'object' || plug.sandbox === null) {
          throw new UserError(
            `${configPath}: \`plugins[${i}].sandbox\` of plugin '${pkg}' must be a sandbox runtime object`,
          )
        }
        if (sandboxOwner !== undefined) {
          throw new UserError(
            `${configPath}: plugins '${sandboxOwner}' and '${plug.name}' both run the sandbox — a workspace has one sandbox plugin`,
          )
        }
        sandboxOwner = plug.name
      }
      // A plugin must contribute at least one capability or lifecycle hook
      // — an empty `{ name }` object is a no-op authoring mistake.
      if (PLUGIN_HOOKS.every((hook) => plug[hook] === undefined)) {
        throw new UserError(
          `${configPath}: \`plugins[${i}]\` (plugin '${pkg}') must contribute at least one of ${PLUGIN_HOOKS.join('/')}`,
        )
      }
    }
  }
}

/**
 * Runtime validation of the user's config: `vx run` may load configs never
 * typechecked (plain JS, TS with errors ignored), so the worst shape
 * problems get a clear message instead of a crash deeper in. Also applied to
 * configs read back from `.vx/projects.lock` (hand-editable).
 * `ownConfig` is the config file outputs may not cover (null: none), apart
 * from `configPath` when that is a label (`<path> (after plugin 'x')`).
 */
export function validateProjectConfig(
  config: ProjectConfig,
  configPath: string,
  ownConfig: string | null = configPath,
  /** The caller refused non-JSON values already and passes a JSON copy (project-loader.ts). */
  jsonCopy = false,
): void {
  // Before the schema, on the object as it stands: the key folds its JSON,
  // so a value JSON cannot carry is refused here and in the config worker
  // alike (json-data.ts). A plugin's `project` edit and a lock entry cross
  // this line too.
  const [nonJson] = jsonCopy ? [] : nonJsonPaths(config)
  if (nonJson !== undefined) throw new UserError(nonJsonMessage(configPath, nonJson))
  // The top level too: `task:` (singular) loaded as a project with no
  // tasks and every request against it said "no projects declare".
  assertKnownFields(config, PROJECT_FIELDS, configPath)
  const name: unknown = config.name
  if (name !== undefined) {
    // A task is `<project>#<task>`, split at the first `#`.
    if (typeof name !== 'string' || name === '' || name.trim() !== name || name.includes('#')) {
      throw new UserError(
        `${configPath}: \`name\` must be a non-empty string with no surrounding whitespace and no "#" (a task is <name>#<task>)`,
      )
    }
    // Printed raw by the status line and summary: `ESC ]0;` retitled the terminal.
    if (hasControl(name)) {
      throw new UserError(
        `${configPath}: \`name\` ${JSON.stringify(name)} holds a control character — rename the project`,
      )
    }
    const why = projectNameProblem(name)
    if (why !== null) {
      throw new UserError(
        `${configPath}: \`name\` ${JSON.stringify(name)} ${why} — dependsOn, --filter and the CLI could not name the project. Rename it.`,
      )
    }
  }
  const tags: unknown = config.tags
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string' || t.trim() === ''))
  ) {
    throw new UserError(`${configPath}: \`tags\` must be an array of non-empty strings`)
  }
  if (tags !== undefined) assertOnce(tags as string[], `${configPath}: \`tags\``)
  assertOneForm(
    (tags ?? []) as string[],
    (name, other) =>
      `${configPath}: tag ${JSON.stringify(name)} is ${JSON.stringify(other)} written in another ` +
      `Unicode form — --filter tag: and run.rules reach only the one typed the same way. Drop one.`,
  )
  for (const tag of (tags ?? []) as string[]) {
    const why = tagProblem(tag)
    if (why !== null) {
      throw new UserError(
        `${configPath}: tag ${JSON.stringify(tag)} ${why} — \`--filter tag:<name>\` could not ` +
          `name it. Rename the tag.`,
      )
    }
    // Printed raw by `vx show`, as a name is.
    if (hasControl(tag)) {
      throw new UserError(
        `${configPath}: tag ${JSON.stringify(tag)} holds a control character — rename the tag`,
      )
    }
  }
  const tasks = config.tasks
  if (tasks === undefined) return
  if (typeof tasks !== 'object' || tasks === null || Array.isArray(tasks)) {
    // An ARRAY of task objects reads as valid to `typeof`, and
    // `Object.entries` then yields a task literally named "0" — a config
    // that loads, runs nothing the author asked for, and never says why.
    throw new UserError(`${configPath}: \`tasks\` must be an object keyed by task name`)
  }
  for (const [name, task] of Object.entries(tasks)) validateTask(name, task, configPath, ownConfig)
  assertOneForm(
    Object.keys(tasks),
    (name, other) =>
      `${configPath}: task name ${JSON.stringify(name)} is ${JSON.stringify(other)} written in another ` +
      `Unicode form — dependsOn, inputs.tasks and the CLI reach only the one typed the same way. Rename one.`,
  )
}

/** One task's fields, in the order a config states them: the first problem is the one said. */
function validateTask(
  name: string,
  task: TaskConfig,
  configPath: string,
  ownConfig: string | null,
): void {
  const where = `${configPath}: tasks.${name}`
  assertTaskName(name, configPath)
  if (!task || typeof task !== 'object') {
    // package.json's shape, `name: 'command'`, was refused without the
    // object that holds the command.
    const raw: unknown = task
    throw new UserError(
      typeof raw === 'string' && raw.trim() !== ''
        ? `${where} must be an object — a command is { exec: { command: ${JSON.stringify(raw)} } }`
        : `${where} must be an object`,
    )
  }
  assertKnownFields(task, TASK_FIELDS, where)
  const exec = (task as { exec?: unknown }).exec
  const dependsOn = (task as { dependsOn?: unknown }).dependsOn
  const cache = (task as { cache?: unknown }).cache
  if (cache !== undefined && typeof cache !== 'boolean') {
    throw new UserError(`${where}.cache must be true or false`)
  }
  if (exec !== undefined) validateExec(exec, where, cache)
  else {
    // A group: no exec, just dependencies. Only an ABSENT `dependsOn` is
    // refused (neither is a typo). An EMPTY one is deliberate: `build: {
    // dependsOn: [] }` is how a package consumed as source says it has
    // nothing to build, so a dependant's `^build` waits on nothing. A no-op
    // task (`inputs`, no `exec`) is a declaration on its own: a key
    // dependants fold, with no process.
    if (dependsOn === undefined && (task as { inputs?: unknown }).inputs === undefined) {
      throw new UserError(
        `${where}: a task with no \`exec\` must declare \`dependsOn\` (a group) ` +
          `or \`inputs\` (a no-op task, a key its dependants fold)`,
      )
    }
  }
  const description = (task as { description?: unknown }).description
  if (description !== undefined && typeof description !== 'string') {
    throw new UserError(`${where}.description must be a string`)
  }
  if (dependsOn !== undefined) {
    if (!Array.isArray(dependsOn) || dependsOn.some((s) => typeof s !== 'string')) {
      // One name, not in a list: the fix is that list.
      throw new UserError(
        typeof dependsOn === 'string'
          ? `${where}.dependsOn must be an array — write dependsOn: [${JSON.stringify(dependsOn)}]`
          : `${where}.dependsOn must be an array of strings ` + `('name', '^name', 'pkg#name')`,
      )
    }
  }
  const inputs = (task as { inputs?: unknown }).inputs
  if (inputs !== undefined) {
    validateInputs(inputs, task, where)
    // A no-op task is its inputs: with none it is a group that reads as a
    // key (M, 2026-11-25).
    if (exec === undefined && NO_OP_MATERIAL.every((f) => !hasEntries(inputs as object, f))) {
      throw new UserError(
        `${where}: a task with no \`exec\` needs non-empty \`inputs\` — ` +
          `add \`exec\`, or drop \`inputs\` to make it a group`,
      )
    }
  }
  const outputs = (task as { outputs?: unknown }).outputs
  // A persistent task's run never cleans, checks or saves its outputs: a
  // setup step that exited 0 without its literal output passed green.
  if (
    plainObject(exec) &&
    exec['persistent'] !== undefined &&
    plainObject(outputs) &&
    ['files', 'workspaceFiles'].some((f) => Array.isArray(outputs[f]) && outputs[f].length > 0)
  ) {
    throw new UserError(
      `${where}: \`outputs\` is not allowed on a persistent task — vx never cleans, checks ` +
        `or saves what a persistent task writes; let a one-shot task it depends on write them`,
    )
  }
  if (cache === true) {
    // The key is the task's inputs, and a group runs nothing to cache.
    if (exec === undefined) {
      throw new UserError(
        `${where}: \`cache\` needs \`exec\` — a task with no command produces nothing to cache`,
      )
    }
    if (inputs === undefined) {
      throw new UserError(
        `${where}: \`cache\` needs \`inputs\` — the key is the task's inputs, \`inputs: { files: [...] }\``,
      )
    }
    if (outputs === undefined) {
      throw new UserError(
        `${where}: \`cache\` needs \`outputs\` — what the task produces, \`outputs: { files: [...] }\` (\`[]\` for none)`,
      )
    }
  }
  const stability = (inputs as { stability?: unknown } | undefined)?.stability
  if (stability !== undefined) {
    validateInputStability(stability, `${where}.inputs.stability`)
    if (exec === undefined) {
      throw new UserError(
        `${where}.inputs.stability needs \`exec\` — a task with no command runs nothing that could write its inputs`,
      )
    }
  }
  if (outputs !== undefined) validateOutputs(outputs, where, exec, ownConfig)
}

/** A task's `exec`: the command and how it runs. */
function validateExec(exec: unknown, where: string, cache: unknown): void {
  if (typeof exec !== 'object' || exec === null) {
    // A command written as the exec itself, as the task-as-a-string
    // refusal above spells its fix.
    throw new UserError(
      typeof exec === 'string'
        ? `${where}.exec must be an object — a command is { exec: { command: ${JSON.stringify(exec)} } }`
        : `${where}.exec must be an object with a \`command\` string`,
    )
  }
  assertKnownFields(exec, EXEC_FIELDS, `${where}.exec`)
  const sandbox = (exec as { sandbox?: unknown }).sandbox
  if (sandbox !== undefined) validateSandbox(sandbox, `${where}.exec`)
  const command = (exec as { command?: unknown }).command
  // Whitespace alone ran as a shell no-op, green and cached.
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new UserError(`${where}.exec.command must be a non-empty string`)
  }
  // No argv can carry a NUL: the spawn refused it and the task failed
  // as exit 127, "not on this task's PATH", with the NUL printed as a
  // space, as an env name with one did.
  if (command.includes('\0')) {
    throw new UserError(`${where}.exec.command holds a NUL, which no command line can carry`)
  }
  assertUtf8(command, `${where}.exec.command`)
  const timeout = (exec as { timeout?: unknown }).timeout
  if (timeout !== undefined) {
    validateSettingValue(timeout, 'run.timeout', `${where}.exec.timeout`)
  }
  const retries = (exec as { retries?: unknown }).retries
  if (retries !== undefined) {
    validateSettingValue(retries, 'run.retries', `${where}.exec.retries`)
  }
  const allowFailures = (exec as { allowFailures?: unknown }).allowFailures
  if (allowFailures !== undefined) validateAllowFailures(allowFailures, where)
  const remote = (exec as { remote?: unknown }).remote
  if (remote !== undefined && typeof remote !== 'boolean' && remote !== 'only') {
    throw new UserError(`${where}.exec.remote must be a boolean or 'only' (or omitted)`)
  }
  // Documented and never held: an uncached 'only' task loaded, and the
  // REAPI executor refused it at run time for want of described inputs.
  if (remote === 'only' && cache !== true) {
    throw new UserError(
      `${where}.exec.remote 'only' needs \`cache: true\`: its inputs are what a worker reproduces ` +
        `and its key is the address of its remote record`,
    )
  }
  const platforms = (exec as { platforms?: unknown }).platforms
  if (platforms !== undefined) {
    const known = PLATFORMS as readonly unknown[]
    if (
      !Array.isArray(platforms) ||
      platforms.length === 0 ||
      !platforms.every((p) => known.includes(p)) ||
      new Set(platforms).size !== platforms.length
    ) {
      throw new UserError(
        `${where}.exec.platforms must be a non-empty array of distinct platforms, each one of ${PLATFORMS.join(', ')}`,
      )
    }
  }
  const worker = (exec as { worker?: unknown }).worker
  if (worker !== undefined && (typeof worker !== 'string' || worker.trim().length === 0)) {
    throw new UserError(`${where}.exec.worker must be a worker type's name (or omitted)`)
  }
  const env = (exec as { env?: unknown }).env
  if (env !== undefined) validateExecEnv(env, where)
  validateLongRunning(exec, where, cache, retries)
}

/**
 * `exec.allowFailures`: `'*'` or an exit code 1-255, each optionally `!`
 * to exclude it. Exclusions alone allow nothing, so one names the `'*'`
 * they need.
 */
function validateAllowFailures(list: unknown, where: string): void {
  const at = `${where}.exec.allowFailures`
  const shape = `an array of exit codes as strings: '*' for any, '2' for one, '!1' to leave one out`
  if (!Array.isArray(list)) throw new UserError(`${at} must be ${shape}`)
  for (const entry of list as unknown[]) {
    if (typeof entry !== 'string' || !/^!?(\*|[1-9]\d{0,2})$/.test(entry))
      throw new UserError(`${at} must be ${shape} (got ${JSON.stringify(entry)})`)
    const code = entry.replace('!', '')
    if (code !== '*' && Number(code) > 255)
      throw new UserError(`${at}: ${entry} is no exit code, which runs 1 to 255`)
    if (entry === '!*') throw new UserError(`${at}: '!*' leaves out every code; drop the list`)
  }
  if (list.length > 0 && list.every((e) => (e as string).startsWith('!'))) {
    const kept = list.map((e) => `'${e as string}'`).join(', ')
    throw new UserError(
      `${at} only leaves codes out, so it allows nothing: add '*' to allow the rest (['*', ${kept}])`,
    )
  }
}

/** `exec.env`: what a task's process is given, by name. */
function validateExecEnv(env: unknown, where: string): void {
  if (typeof env !== 'object' || env === null) {
    throw new UserError(`${where}.exec.env must be an object (or omitted)`)
  }
  // `env: { NODE_ENV: 'production' }` (Turbo's and Nx's shape): name
  // the level the variable belongs at, not only the allowed fields.
  const plain = Array.isArray(env)
    ? undefined
    : Object.entries(env).find(
        ([k, v]) =>
          !ENV_FIELDS.has(k) &&
          // `passthrough` is a typo of a field, not a variable.
          nearest(k, ENV_FIELDS) === undefined &&
          ['string', 'number', 'boolean'].includes(typeof v),
      )
  if (plain !== undefined) {
    throw new UserError(
      `${where}.exec.env has unknown field "${plain[0]}" ` +
        `(allowed: ${[...ENV_FIELDS].sort().join(', ')}) — vx spells it ` +
        `exec.env.define: { ${plain[0]}: ${JSON.stringify(String(plain[1]))} }`,
    )
  }
  // `env: { set: {...} }` loaded and defined nothing — the one level
  // without this check once (tests/schema-unknown-keys).
  assertKnownFields(env, ENV_FIELDS, `${where}.exec.env`)
  const passThrough = (env as { passThrough?: unknown }).passThrough
  if (passThrough !== undefined) {
    // A non-array here reaches `buildIsolatedEnv`'s `for (const name of
    // passThrough)` — a number throws "not iterable" mid-run, a string
    // silently char-iterates. Fail loud at load with a config pointer.
    if (!Array.isArray(passThrough) || passThrough.some((n) => !isEnvName(n))) {
      throw new UserError(
        `${where}.exec.env.passThrough must be an array of env var names (non-empty, no '=' or NUL)`,
      )
    }
    // `VITE_*` passed nothing through and loaded clean (Turbo's
    // passThroughEnv expands it), where `inputs.env` refused the
    // same text below: one refusal for the class.
    const excluded = envExclusions(passThrough as string[])
    assertEnvNegations(
      passThrough as string[],
      `${where}.exec.env.passThrough`,
      ESSENTIAL_ENV.some((n) => n !== 'PATH' && excluded(n)),
    )
    assertOnce(passThrough as string[], `${where}.exec.env.passThrough`)
    for (const entry of passThrough as string[]) {
      const n = entry.startsWith('!') ? entry.slice(1) : entry
      if (assertEnvPattern(n, `${where}.exec.env.passThrough`)) continue
      assertShellName(n, `${where}.exec.env.passThrough`)
    }
  }
  const secret = (env as { secret?: unknown }).secret
  if (
    secret !== undefined &&
    (!Array.isArray(secret) || secret.some((n) => !isEnvName(n) || BUN_GLOB_WILDCARDS.test(n)))
  ) {
    throw new UserError(
      `${where}.exec.env.secret must be an array of env var names (non-empty, no '=', NUL or wildcard)`,
    )
  }
  if (secret !== undefined) {
    const neg = (secret as string[]).find((n) => n.startsWith('!'))
    if (neg !== undefined) {
      throw new UserError(
        `${where}.exec.env.secret: "${neg}" takes nothing back: this list holds exact names — leave ${neg.slice(1)} out`,
      )
    }
    assertOnce(secret as string[], `${where}.exec.env.secret`)
    // `$TOKEN` masked a variable no environment sets, and TOKEN's value printed.
    for (const n of secret as string[]) assertEnvPattern(n, `${where}.exec.env.secret`)
  }
  const define = (env as { define?: unknown }).define
  if (define !== undefined) {
    if (typeof define !== 'object' || define === null || Array.isArray(define)) {
      throw new UserError(`${where}.exec.env.define must be an object of name:value string pairs`)
    }
    for (const [k, val] of Object.entries(define as Record<string, unknown>)) {
      if (!isEnvName(k)) {
        throw new UserError(
          `${where}.exec.env.define: ${JSON.stringify(k)} is not an env var name (non-empty, no '=' or NUL)`,
        )
      }
      assertShellName(k, `${where}.exec.env.define`)
      if (VX_SETS.has(k)) {
        throw new UserError(
          `${where}.exec.env.define: vx sets ${k} for every task, over any define, so this value never reaches it`,
        )
      }
      if (typeof val !== 'string' || val.includes('\0')) {
        throw new UserError(`${where}.exec.env.define.${k} must be a string with no NUL`)
      }
      assertUtf8(val, `${where}.exec.env.define.${k}`)
      // `PATH: '$PATH:./bin'` set PATH to that text: every tool off
      // node_modules/.bin was gone, and only "command not found" said so.
      if (new RegExp(`\\$(?:${k}\\b|\\{${k}\\})`).test(val)) {
        throw new UserError(
          `${where}.exec.env.define.${k}: ${JSON.stringify(val)} names $${k}, which vx does not expand — ` +
            `a define is the value itself; extend it in the command instead (\`${k}="$${k}:…" cmd\`)`,
        )
      }
    }
  }
}

/** `exec.interactive` and `exec.persistent`: a task that holds the terminal or never exits. */
function validateLongRunning(exec: object, where: string, cache: unknown, retries: unknown): void {
  const interactive = (exec as { interactive?: unknown }).interactive
  if (interactive !== undefined && typeof interactive !== 'boolean') {
    throw new UserError(`${where}.exec.interactive must be a boolean (or omitted)`)
  }
  if (interactive === true) {
    if (cache === true) {
      throw new UserError(
        `${where}: \`cache\` is not allowed on an interactive task — what it does ` +
          `depends on what is typed, which no key holds`,
      )
    }
    // bwrap's --new-session keeps the terminal usable (probed), but the
    // sandboxed spawn pipes the task's streams: its stderr is read for
    // the tracer's own errors (sandbox/trace.ts).
    if ((exec as { sandbox?: unknown }).sandbox !== undefined) {
      throw new UserError(
        `${where}: \`sandbox\` is not allowed on an interactive task — a sandboxed ` +
          `task's output passes through vx, and an interactive one writes to the terminal`,
      )
    }
    const ready = (exec as { persistent?: { readyWhen?: unknown } }).persistent
    if (typeof ready === 'object' && ready !== null && ready.readyWhen !== undefined) {
      throw new UserError(
        `${where}: \`persistent.readyWhen\` is not allowed on an interactive task — ` +
          `its output goes to the terminal, so vx reads none of it; it is ready once spawned`,
      )
    }
  }
  const persistent = (exec as { persistent?: unknown }).persistent
  if (persistent !== undefined) {
    if (typeof persistent !== 'object' || persistent === null) {
      throw new UserError(
        `${where}.exec.persistent must be an object (or omitted) — \`persistent: {}\`, or \`{ readyWhen: '<regex>' }\` to wait for a line`,
      )
    }
    // Unknown keys refused here too: `readWhen` (typo) leaves `readyWhen`
    // undefined, so the task is ready on spawn instead of when its server
    // listens, and dependents that start early fail pointing at the user's
    // code, not the config.

    assertKnownFields(persistent, PERSISTENT_FIELDS, `${where}.exec.persistent`)
    // A server never exits, so its sandbox could report nothing and judge
    // nothing: persistent tasks are never sandboxed (M 2026-12-13).
    if ((exec as { sandbox?: unknown }).sandbox !== undefined) {
      throw new UserError(
        `${where}: \`sandbox\` is not allowed on a persistent task — a task that never ` +
          `exits is never judged, so its sandbox would report nothing; drop \`exec.sandbox\``,
      )
    }
    const readyWhen = (persistent as { readyWhen?: unknown }).readyWhen
    if (readyWhen !== undefined && typeof readyWhen !== 'string') {
      throw new UserError(`${where}.exec.persistent.readyWhen must be a string regex`)
    }
    // An empty pattern matches the first line: the server read ready on
    // whatever it printed first.
    if (typeof readyWhen === 'string' && readyWhen.trim() === '') {
      throw new UserError(
        `${where}.exec.persistent.readyWhen is blank, which matches any line: omit it to be ready on spawn`,
      )
    }
    // `'/Local/i'` is a JS literal written as a string: as a pattern it
    // wants the slashes and the flag in the line, so the server never read
    // ready and the run waited on it, saying nothing.
    const literal = typeof readyWhen === 'string' ? /^\/(.+)\/([dgimsuvy]+)$/.exec(readyWhen) : null
    if (literal !== null) {
      throw new UserError(
        `${where}.exec.persistent.readyWhen ${JSON.stringify(readyWhen)} is a regex literal written as a string, ` +
          `so it waits for the slashes and flags in the line — write the pattern alone: ${JSON.stringify(literal[1])}`,
      )
    }
    // Compiled here as the runner compiles it: an unbalanced `(` loaded
    // and then failed the task as "internal error".
    if (readyWhen !== undefined) {
      try {
        new RegExp(readyWhen)
      } catch (err) {
        throw new UserError(
          `${where}.exec.persistent.readyWhen is not a valid regex (${(err as Error).message})`,
        )
      }
    }
    if (cache === true) {
      throw new UserError(
        `${where}: \`cache\` is not allowed on a persistent task — persistent tasks ` +
          `don't terminate, so there's no exit to cache`,
      )
    }
    if (retries !== undefined) {
      throw new UserError(
        `${where}: \`retries\` is not allowed on a persistent task — persistent tasks ` +
          `don't terminate, so there's no failed exit to retry`,
      )
    }
    if ((exec as { allowFailures?: unknown }).allowFailures !== undefined) {
      throw new UserError(
        `${where}: \`allowFailures\` is not allowed on a persistent task — persistent tasks ` +
          `don't terminate, so there's no exit code to allow`,
      )
    }
  }
}

/** A task's `inputs`: what its key reads. */
function validateInputs(inputs: unknown, task: TaskConfig, where: string): void {
  if (typeof inputs !== 'object' || inputs === null) {
    throw new UserError(`${where}.inputs must be an object — \`inputs: { files: [...] }\``)
  }
  assertKnownFields(inputs, INPUT_FIELDS, `${where}.inputs`)
  const files = (inputs as { files?: unknown }).files
  // `inputs: { env: [...] }` alone is the usual slip: name the missing field.
  if (files === undefined) {
    throw new UserError(
      `${where}.inputs needs \`files\` — the project files its key reads, \`inputs: { files: [...] }\` (\`[]\` for none)`,
    )
  }
  if (!Array.isArray(files)) {
    throw new UserError(`${where}.inputs.files must be an array of glob strings`)
  }
  const envList = (inputs as { env?: unknown }).env
  if (envList !== undefined) {
    if (
      !Array.isArray(envList) ||
      // A NUL can be in no env name, and the key fold's delimiter is one.
      envList.some((s) => !isEnvName(s))
    ) {
      throw new UserError(
        `${where}.inputs.env must be an array of env var names (non-empty, no '=' or NUL)`,
      )
    }
    assertEnvNegations(envList as string[], `${where}.inputs.env`)
    assertOnce(envList as string[], `${where}.inputs.env`)
    for (const name of envList as string[])
      assertEnvPattern(name.startsWith('!') ? name.slice(1) : name, `${where}.inputs.env`)
  }
  // Same for inputs.files.
  for (const g of (inputs as { files: unknown[] }).files) {
    if (typeof g !== 'string' || g.length === 0) {
      throw new UserError(`${where}.inputs.files must be an array of non-empty strings`)
    }
    assertGlobText(g, `${where}.inputs.files`)
    if (!g.startsWith('!/') && isAbsoluteGlob(g)) {
      throw new UserError(
        `${where}.inputs.files: absolute paths are not allowed (got "${g}") — ` +
          `inputs must be project-relative globs`,
      )
    }
    assertNoHomeGlob(g, `${where}.inputs.files`, 'project')
    if (hasParentSegment(g)) {
      throw new UserError(
        `${where}.inputs.files: '..' path segments are not allowed (got "${g}") — ` +
          `inputs must be project-relative (a '..' glob silently matches nothing; ` +
          `use inputs.workspaceFiles for workspace-root-relative inputs)`,
      )
    }
    assertPosixGlob(g, `${where}.inputs.files`, 'project')
    assertNoForeignToken(g, `${where}.inputs.files`)
    assertInputGlob(g, `${where}.inputs.files`)
    if (namesDirItself(g)) {
      throw new UserError(
        `${where}.inputs.files: "${g}" names the project directory itself and selects nothing — use "**" for everything under it`,
      )
    }
    // A negated absolute path subtracts nothing (the positive globs are
    // project-relative), so it would sit in the config as a silent no-op;
    // `workspaceFiles` refuses both spellings the same way.
    if (g.startsWith('!/')) {
      throw new UserError(
        `${where}.inputs.files: absolute paths are not allowed (got "${g}") — ` +
          `inputs must be project-relative globs`,
      )
    }
    assertNotDoubleNegated(g, `${where}.inputs.files`)
  }
  // A list of ONLY negations selects nothing: the file set comes from the
  // positive globs and `!` only subtracts, so the task folds zero files and
  // its key stops moving with its source, a stale hit waiting. A
  // gitignore-trained reader parses `['!**/*.spec.ts']` as everything except
  // specs. Refusing changes no working key.
  assertNotNegationOnly((inputs as { files: string[] }).files, `${where}.inputs.files`)
  assertNoLiteralTakenBack((inputs as { files: string[] }).files, `${where}.inputs.files`)
  // The only InputsConfig field that reached the run unvalidated: a
  // non-string entry crashes deep in `filterUpstreamHashes` /
  // `parseDependencySpec` with a raw TypeError naming neither the task
  // nor the config. Each entry's syntax too: a malformed one (`^`,
  // `a#`) passed `vx lock` and failed the task at hash time, after its
  // upstream ran.
  const taskFilters = (inputs as { tasks?: unknown }).tasks
  if (taskFilters !== undefined) {
    if (
      !Array.isArray(taskFilters) ||
      taskFilters.some((s) => typeof s !== 'string' || s.length === 0)
    ) {
      throw new UserError(
        `${where}.inputs.tasks must be an array of non-empty strings ` +
          `('name', '^name', 'pkg#name', '*', '^*', '!name')`,
      )
    }
    for (const raw of taskFilters as string[]) {
      try {
        parseDependencySpec(raw, 'inputs.tasks')
      } catch (err) {
        if (err instanceof DependencySpecError) throw new UserError(`${where}: ${err.message}`)
        throw err
      }
    }
    // The selection starts empty and a `!` entry only subtracts, so a
    // list of negations folded no dependency and the key stopped moving
    // with every upstream, as a negation-only inputs.files does.
    assertTaskFiltersNotNegationOnly(taskFilters, `${where}.inputs.tasks`)
    assertFilterNamesDeclaredDeps(taskFilters, task.dependsOn, where)
  }
  const external = (inputs as { external?: unknown }).external
  if (external !== undefined) validateExternal(external, where)
  for (const field of ['runtime', 'workspaceRuntime'] as const) {
    const list = (inputs as Record<string, unknown>)[field]
    if (list !== undefined) {
      if (
        !Array.isArray(list) ||
        // Whitespace alone ran as a no-op probe that folds nothing, as a blank
        // `exec.command` did.
        list.some((s) => typeof s !== 'string' || s.trim() === '' || s.includes('\0'))
      ) {
        throw new UserError(
          `${where}.inputs.${field} must be an array of non-empty shell command strings with no NUL`,
        )
      }
      for (const s of list as string[]) assertUtf8(s, `${where}.inputs.${field}`)
    }
  }
  // workspaceFiles mirror the files validation: non-empty strings,
  // never absolute (they're workspace-root-relative by definition).
  const wsInputs = (inputs as { workspaceFiles?: unknown }).workspaceFiles
  if (wsInputs !== undefined) {
    validateWorkspaceGlobs(wsInputs, `${where}.inputs.workspaceFiles`, true)
  }
}

/** A task's `outputs`: what a run cleans, saves and restores. */
function validateOutputs(
  outputs: unknown,
  where: string,
  exec: unknown,
  ownConfig: string | null,
): void {
  if (outputs === null || typeof outputs !== 'object') {
    throw new UserError(`${where}.outputs must be an object — \`outputs: { files: [...] }\``)
  }
  assertKnownFields(outputs, OUTPUT_FIELDS, `${where}.outputs`)
  if (exec === undefined) {
    throw new UserError(`${where}.outputs needs \`exec\` — a task with no command writes nothing`)
  }
  const clean = (outputs as { clean?: unknown }).clean
  if (clean !== undefined && typeof clean !== 'boolean') {
    throw new UserError(`${where}.outputs.clean must be true or false`)
  }
  const outFiles = (outputs as { files?: unknown }).files
  if (outFiles === undefined) {
    throw new UserError(
      `${where}.outputs needs \`files\` — what the task writes, \`outputs: { files: [...] }\` (\`[]\` for none)`,
    )
  }
  if (!Array.isArray(outFiles)) {
    throw new UserError(`${where}.outputs.files must be an array of glob strings`)
  }
  // Reject zero-length strings and absolute paths up front.
  // Both reach `resolveOutputs` as undefined behavior; the error
  // surfaces deep inside the glob resolver with no line pointing
  // at the user's config. Fail loud at load time.
  for (const g of outFiles as unknown[]) {
    if (typeof g !== 'string' || g.length === 0) {
      throw new UserError(`${where}.outputs.files must be an array of non-empty strings`)
    }
    assertGlobText(g, `${where}.outputs.files`)
    if (isAbsoluteGlob(g)) {
      throw new UserError(
        `${where}.outputs.files: absolute paths are not allowed (got "${g}") — ` +
          `outputs must be project-relative globs`,
      )
    }
    assertNoHomeGlob(g, `${where}.outputs.files`, 'project')
    if (hasParentSegment(g)) {
      throw new UserError(
        `${where}.outputs.files: '..' path segments are not allowed (got "${g}") — ` +
          `outputs must stay within the project (vx clears a task's outputs before it runs, ` +
          `so a glob that escapes the project would delete files outside it; ` +
          `use outputs.workspaceFiles for workspace-root-relative outputs)`,
      )
    }
    assertPosixGlob(g, `${where}.outputs.files`, 'project')
    assertNoForeignToken(g, `${where}.outputs.files`)
    if (namesDirItself(g)) {
      throw new UserError(
        `${where}.outputs.files: "${g}" names the project directory itself and selects nothing — ` +
          `name the directory the task writes, such as "dist/**"`,
      )
    }
    // An artifact stores workspace outputs under `workspace-outputs/`,
    // and its index read a project output there as one: every hit was
    // a "corrupt artifact", dropped and run again.
    if (
      !g.startsWith('!') &&
      braceAlternatives(g).some((alt) => normalizeGlob(alt).split('/')[0] === 'workspace-outputs')
    ) {
      throw new UserError(
        `${where}.outputs.files: "${g}" is under workspace-outputs/, a name vx's ` +
          `artifacts reserve for outputs.workspaceFiles — write the task's files to another directory`,
      )
    }
    assertNotVxOwned(g, `${where}.outputs.files`, 'project')
    // A `!` entry takes a path back from the outputs: it is not cleaned, saved
    // or restored, and it stays an input.
    assertNotDoubleNegated(g, `${where}.outputs.files`)
    // Taken back by a `!`, the file is never cleaned or restored.
    const own = g.startsWith('!')
      ? undefined
      : ownFilesCovered(g, ownConfig).find((f) => !takenBack(outFiles as unknown[], f))
    if (own !== undefined) {
      throw new UserError(
        `${where}.outputs.files: "${g}" covers the project's own ${own} — vx deletes a ` +
          `task's outputs before it runs and restores them on a hit, so the project would lose ` +
          `its config. Name the directory the task writes, such as "dist/**", ` +
          `or take the file back with "!${own}".`,
      )
    }
  }
  assertOutputsNotNegationOnly(outFiles as string[], `${where}.outputs.files`)
  assertNoLiteralTakenBack(outFiles as string[], `${where}.outputs.files`, OUTPUT_LOST)
  const wsOutputs = (outputs as { workspaceFiles?: unknown }).workspaceFiles
  if (wsOutputs !== undefined) {
    validateWorkspaceGlobs(wsOutputs, `${where}.outputs.workspaceFiles`, false)
  }
}

// Known fields per config level, mirroring src/config.ts. Unknown keys are
// REJECTED, not dropped: a typo in a key field (`workspaceFile`, `task`,
// `timeoutMs`) would hash as if never written and serve a stale artifact. A
// new field is added here deliberately. `tasks` first: `nearest` breaks a
// tie by order, and `taks` is one edit from both.
const PROJECT_FIELDS = new Set(['name', 'tasks', 'tags'])
const TASK_FIELDS = new Set(['description', 'exec', 'dependsOn', 'inputs', 'outputs', 'cache'])
const EXEC_FIELDS = new Set([
  'command',
  'env',
  'timeout',
  'retries',
  'allowFailures',
  'persistent',
  'interactive',
  'remote',
  'sandbox',
  'platforms',
  'worker',
])
const PERSISTENT_FIELDS = new Set(['readyWhen'])
const ENV_FIELDS = new Set(['passThrough', 'define', 'secret'])
const INPUT_FIELDS = new Set([
  'files',
  'workspaceFiles',
  'env',
  'tasks',
  'external',
  'runtime',
  'workspaceRuntime',
  'stability',
])
const OUTPUT_FIELDS = new Set(['files', 'workspaceFiles', 'clean'])
/** The inputs a no-op task keys on: one needs at least one entry. */
const NO_OP_MATERIAL = [
  'files',
  'workspaceFiles',
  'env',
  'external',
  'runtime',
  'workspaceRuntime',
] as const
const hasEntries = (inputs: object, field: string): boolean => {
  const v = (inputs as Record<string, unknown>)[field]
  return Array.isArray(v) && v.length > 0
}

/**
 * Another runner's spelling of a field vx has under another name, by the
 * level that meets it: a Turbo `outputs: [...]` or Nx `command` on
 * a task was refused as an unknown field that named neither the field
 * nor where vx keeps it.
 */
const FOREIGN_FIELDS: ReadonlyMap<ReadonlySet<string>, Readonly<Record<string, string>>> = new Map<
  ReadonlySet<string>,
  Readonly<Record<string, string>>
>([
  [
    TASK_FIELDS,
    {
      env: '`inputs.env` (to key the task on a variable) or `exec.env` (to pass one)',
      // wireit's script keys.
      output: '`outputs.files`',
      dependencies: "`dependsOn` (an upstream's key goes into this one)",
      passThroughEnv: '`exec.env.passThrough`',
      command: '`exec.command`',
      cmd: '`exec.command`',
      script: '`exec.command`',
      persistent: '`exec.persistent: {}`',
      // Nx's target keys (project.json) and Turbo's `outputLogs`.
      continuous: '`exec.persistent: {}`',
      executor: '`exec.command`: vx runs one shell command',
      options: '`exec.command` (a run-commands `options.command`) and `exec.env`',
      outputLogs: 'the `--output-logs` flag of `vx run`',
      // Turbo's `interactive` / `with`, Nx's `cwd` / `parallelism` /
      // `configurations`: refused with no word on where they went.
      interactive: '`exec.interactive: true`',
      with: '`dependsOn` on each task it runs beside: a persistent one stays up, and this task starts once it is ready',
      cwd: '`cd <dir> && …` in `exec.command`: a task runs in its project directory',
      parallelism:
        '`run.concurrency: 1` in .vx/workspace or `--concurrency 1` on the run: no task runs alone beside others',
      configurations:
        'one task per configuration (`build:production`, with its own `exec.command`)',
    },
  ],
  [
    EXEC_FIELDS,
    {
      cmd: '`command`',
      script: '`command`',
      // Nx run-commands' options and shell-runner habits, refused with no
      // word on where they go.
      cwd: '`cd <dir> && …` in `command`: a task runs in its project directory',
      args: 'the arguments written into `command`, or after `--` on `vx run`',
      commands: 'one `command` (`a && b`, or `a & b; wait` to run them at once), or one task each',
      parallel: 'one task each, which vx runs at once, or `a & b; wait` in `command`',
      shell: 'no field: `command` always runs in a shell',
    },
  ],
  [
    INPUT_FIELDS,
    {
      globs: '`files`',
      include: '`files`',
      patterns: '`files`',
      exclude: "`files` with a `!` entry (`'!**/*.test.ts'`)",
      ignore: "`files` with a `!` entry (`'!**/*.test.ts'`)",
    },
  ],
  [
    OUTPUT_FIELDS,
    {
      globs: '`files`',
      include: '`files`',
      exclude: "`files` with a `!` entry (`'!dist/cache/**'`)",
    },
  ],
  // A package's turbo.json and Nx's project.json keys, written into a
  // project's vx.config.
  [
    PROJECT_FIELDS,
    {
      targets: '`tasks` (a target is a task: `exec.command`, `dependsOn`, `cache`)',
      extends: 'an imported module spread into `tasks` (a vx.config is code; nothing is inherited)',
      implicitDependencies: 'a `dependsOn` entry `pkg#task`, or a package.json dependency',
      // A package.json's, turbo.json's and project.json's keys, and a
      // task's fields one level too high.
      scripts:
        "`tasks` (a script is a task's `exec.command`; `vx init` writes them from package.json)",
      pipeline: '`tasks`',
      namedInputs: 'a module the vx.config imports, spread into `inputs.files`',
      root: "no field: a project's directory is where its vx.config sits",
      sourceRoot: "a task's `inputs.files`",
      projectType: 'no field: vx runs every project alike',
      ...Object.fromEntries(
        ['dependsOn', 'inputs', 'outputs', 'cache', 'exec', 'description'].map((k) => [
          k,
          `\`tasks.<name>.${k}\`: a project holds tasks, and each task its own \`${k}\``,
        ]),
      ),
      env: '`tasks.<name>.inputs.env` (to key a task on it) or `tasks.<name>.exec.env`',
    },
  ],
  // Turbo's turbo.json and Nx's nx.json keys, written into.vx/workspace.
  [
    WORKSPACE_FIELDS,
    {
      pipeline: "each package's `vx.config` `tasks`",
      tasks: "each package's `vx.config` `tasks`",
      targetDefaults:
        "each package's `vx.config` `tasks`, sharing defaults through an imported module",
      namedInputs: 'a module each `vx.config` imports, spread into `inputs.files`',
      globalEnv: '`inputs.env` on the tasks it keys',
      globalDependencies: '`inputs.workspaceFiles` on the tasks it keys',
      remoteCache:
        'a cache plugin in `plugins` (`turboCache()` or `nxCache()` from `@vzn/vx-migrate`)',
      parallel: '`run.concurrency`',
      cacheDirectory: '`cache.dir`',
      defaultBase: '`baseBranch`',
      tasksRunnerOptions: 'a cache plugin in `plugins` (`nxCache()` from `@vzn/vx-migrate`)',
      globalPassThroughEnv: '`exec.env.passThrough` on the tasks it passes to',
      // pnpm-workspace.yaml's, Lerna's and the package.json's own keys pasted
      // into.vx/workspace: refused with no word on where vx reads them.
      packages: 'a `vx.config` in each project directory: a project is a directory holding one',
      workspaces: 'a `vx.config` in each project directory: a project is a directory holding one',
      projects: 'a `vx.config` in each project directory: a project is a directory holding one',
      ignore:
        "no field: a directory with no `vx.config` is no project, and git's ignore rules apply",
      catalog:
        "pnpm-workspace.yaml's or package.json's `catalog`, where the package manager reads it",
      npmClient: "no field: a task's command runs as written, with no package manager in between",
      remote: 'a cache plugin in `plugins`',
      env: '`inputs.env` on the tasks it keys, or `exec.env` on the tasks it passes to',
    },
  ],
])

/**
 * A top-level typo of a grouped setting, as its path: by its last name
 * (`concurency`) or its path run together (`cachedir`).
 */
function nearestSetting(key: string): string | undefined {
  const byName = new Map<string, string>()
  for (const s of SETTINGS) {
    if (s.config === false) continue
    const parts = s.path.split('.')
    byName.set(parts.at(-1)!, s.path)
    byName.set(
      parts.map((p, i) => (i === 0 ? p : p[0]!.toUpperCase() + p.slice(1))).join(''),
      s.path,
    )
  }
  const name = nearest(key, byName.keys())
  return name === undefined ? undefined : `\`${byName.get(name)}\``
}

/**
 * Where a field one level down lives: `retries`, `timeout` or `sandbox` on
 * a task, beside `exec` rather than in it, was refused with the task's
 * fields alone, none of which is it.
 */
function nestedHome(allowed: ReadonlySet<string>, key: string): string | undefined {
  if (allowed !== TASK_FIELDS) return undefined
  for (const [field, own] of [
    ['exec', EXEC_FIELDS],
    ['inputs', INPUT_FIELDS],
    ['outputs', OUTPUT_FIELDS],
  ] as const) {
    if (own.has(key)) return `\`${field}.${key}\``
  }
  return undefined
}

function assertKnownFields(value: object, allowed: ReadonlySet<string>, where: string): void {
  // `typeof [] === 'object'`, so an array reaches here and its indices read
  // as fields: `outputs: ['dist/**']` (Turbo's spelling) was refused as
  // `unknown field "0"`. Name the shape instead, and the one meant.
  if (Array.isArray(value)) {
    throw new UserError(
      `${where} must be an object (fields: ${[...allowed].sort().join(', ')}), not an array` +
        (allowed.has('files') ? ' — did you mean `{ files: [...] }`?' : ''),
    )
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      // The nearest accepted spelling first: the list says what the level
      // takes, the hint says which one was meant.
      // Own keys only: `constructor` read Object's and printed its source.
      const spellings = FOREIGN_FIELDS.get(allowed)
      const foreign =
        (spellings !== undefined && Object.hasOwn(spellings, key) ? spellings[key] : undefined) ??
        nestedHome(allowed, key)
      const near =
        nearest(key, allowed) ?? (allowed === WORKSPACE_FIELDS ? nearestSetting(key) : undefined)
      throw new UserError(
        `${where} has unknown field "${key}" (allowed: ${[...allowed].sort().join(', ')})` +
          (foreign !== undefined
            ? ` — vx spells it ${foreign}`
            : near === undefined
              ? ''
              : ` — did you mean ${near}?`),
      )
    }
  }
}

/**
 * The project's config file if an output glob would take it. `outputs:
 * ['**']` loaded, and the clean before the run deleted the project's
 * source and `vx.config` while the run reported success; the
 * message for `'.'` had even suggested `**`. Core names no other project
 * file: a file a plugin keys on is an input, and an output takes it out of
 * the input set like any other.
 */
export function ownFilesCovered(glob: string, ownConfig: string | null): string[] {
  if (ownConfig === null) return []
  const own = path.basename(ownConfig)
  // Read as the clean reads it: raw, `{./vx.config.ts,dist}` matched nothing
  // here and the clean deleted the config.
  return anyTaskGlob(asTrees([glob]))(own) ? [own] : []
}

function takenBack(globs: readonly unknown[], file: string): boolean {
  return globs.some(
    (n) => typeof n === 'string' && n.startsWith('!') && anyTaskGlob(asTrees([n.slice(1)]))(file),
  )
}

/**
 * A glob no file name the task means can match, refused before anything
 * reads it: each loaded with one "matched no files" warning, and then the
 * task keyed nothing for it, so an edit replayed a stale hit. A brace
 * product past the limit is counted, not expanded: a million alternatives
 * took `vx lock` seconds and a run gigabytes.
 */
function assertGlobText(glob: string, where: string): void {
  const shown = JSON.stringify(glob)
  if (hasControl(glob)) {
    throw new UserError(
      `${where}: ${shown} holds a control character, which no file name the task means holds`,
    )
  }
  const trimmed = glob.trim()
  const neg = trimmed.startsWith('!') ? '!' : ''
  const write = neg + trimmed.slice(neg.length).trim()
  if (write !== glob) {
    throw new UserError(
      `${where}: ${shown} has surrounding whitespace, which the glob reads as part of a name — write "${write}"`,
    )
  }
  const back = backwardClassRange(glob)
  if (back !== null) {
    const [at, from, to] = back
    throw new UserError(
      `${where}: ${shown} holds the class range ${from}-${to}, which runs backwards and matches ` +
        `no character — write "${glob.slice(0, at)}${to}-${from}${glob.slice(at + 3)}"`,
    )
  }
  if (braceExpansionCount(glob, BRACE_RANGE_LIMIT) > BRACE_RANGE_LIMIT) {
    throw new UserError(
      `${where}: ${shown} expands to more than ${BRACE_RANGE_LIMIT} globs, each one vx compiles ` +
        `and matches files against — write a wildcard in place of the braces, or split the entry`,
    )
  }
}

/**
 * The first `x-y` range in a `[`…`]` class whose `x` sorts after `y`, as
 * [its index, x, y], or null. `Bun.Glob` reads one as matching nothing, so
 * `[z-a]` alone matched no name at all. A class is read as `classEnd` in
 * util/paths.ts reads one; an escaped member is left alone.
 */
function backwardClassRange(glob: string): [number, string, string] | null {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '\\') {
      i++
      continue
    }
    if (glob[i] !== '[') continue
    const end = glob.indexOf(']', i + 2)
    if (end === -1) continue
    let j = i + 1
    if (glob[j] === '!' || glob[j] === '^') j++
    for (; j < end; j++) {
      if (glob[j] === '\\') {
        j++
        continue
      }
      if (glob[j + 1] !== '-' || j + 2 >= end || glob[j + 2] === '\\') continue
      if (glob[j]! > glob[j + 2]!) return [j, glob[j]!, glob[j + 2]!]
      // `[a-c-b]`: the dash after a range is a member, not a range from `c`.
      j += 2
    }
    i = end
  }
  return null
}

function assertNoForeignToken(glob: string, where: string): void {
  // `^` opens a dependency in `dependsOn` (`^build`); no file name starts
  // with it in practice, so here it is a dependency written where files go.
  if ((glob.startsWith('!') ? glob.slice(1) : glob).startsWith('^')) {
    throw new UserError(
      `${where}: "${glob}" starts with ^, which names dependencies in \`dependsOn\` (\`^build\`), not files — list this project's files here`,
    )
  }
  // A leading `!` is vx's negation, so `!(group)/**` takes back a route group.
  const body = glob.startsWith('!') ? glob.slice(1) : glob
  const at = body.search(EXTGLOB)
  if (at !== -1) {
    // `@(a|b)` of plain names is exactly `{a,b}`, and `@(a)` is `a`.
    const group =
      body[at - 1] === '\\' ? null : /^@\(([^()|]+(?:\|[^()|]+)*)\)/.exec(body.slice(at))
    const names = group === null ? [] : group[1]!.split('|')
    const rewrite =
      group === null || BUN_GLOB_WILDCARDS.test(group[1]!)
        ? 'braces ("{a,b}") or one entry per alternative'
        : `"${glob.replace(group[0], names.length === 1 ? names[0]! : `{${names.join(',')}}`)}"`
    throw new UserError(
      `${where}: "${glob}" is an extglob, which vx's glob engine reads as literal text or a ` +
        `plain wildcard, never as the alternatives it lists, so the cache key would miss the ` +
        `files it names. Write ${rewrite} instead.`,
    )
  }
  assertNoBareGroup(glob, body, where)
  assertNoBraceRange(glob, where)
  assertNoGluedGlobstar(glob, where)
}

/**
 * `Bun.Glob` reads `**` glued to other text (`src/**.ts`, `a**`) as `*`, one
 * level: deeper inputs left the key and deeper outputs were never saved.
 * Turbo rewrites it to the deep reading (vercel/turborepo#5431); vx refuses
 * and names both.
 */
function assertNoGluedGlobstar(glob: string, where: string): void {
  if (gluesGlobstar(glob)) throw gluedGlobstar(glob, `"${glob}"`, where)
  // Split on `{` `}` `,` alone, `src/{a,**}.ts` passed and expanded to
  // `src/**.ts`, one level.
  const alt = braceAlternatives(glob).find(gluesGlobstar)
  if (alt !== undefined) throw gluedGlobstar(alt, `"${glob}" expands to "${alt}": that`, where)
}

function gluesGlobstar(glob: string): boolean {
  const body = glob.startsWith('!') ? glob.slice(1) : glob
  return body.split(/[/{},]/).some((seg) => seg.includes('**') && /[^*]/.test(seg))
}

function gluedGlobstar(glob: string, subject: string, where: string): UserError {
  const deep = glob.replace(/\*\*([^*/{},]+)/g, '**/*$1').replace(/([^*/{},]+)\*\*/g, '$1*/**')
  const one = glob.replace(/\*{2,}/g, (run, at: number) =>
    /[^*/{},]/.test(glob[at - 1] ?? '') || /[^*/{},]/.test(glob[at + run.length] ?? '') ? '*' : run,
  )
  return new UserError(
    `${where}: ${subject} glues ** to other text in one path segment, which vx's glob engine ` +
      `reads as one *, a single directory level. Write "${deep}" for every depth, or "${one}" ` +
      `for one level.`,
  )
}

/** `(a|b)` with no extglob sigil: `Bun.Glob` reads parens and `|` as literal text. */
const BARE_GROUP = /(?<!\\)\(([^()|]*(?:\|[^()|]*)+)\)/

function assertNoBareGroup(glob: string, body: string, where: string): void {
  const group = BARE_GROUP.exec(body)
  if (group === null) return
  const names = group[1]!.split('|')
  const rewrite = BUN_GLOB_WILDCARDS.test(group[1]!)
    ? 'braces ("{a,b}") or one entry per alternative'
    : `"${glob.replace(group[0], `{${names.join(',')}}`)}"`
  throw new UserError(
    `${where}: "${glob}" holds a bare (…|…) group, which vx's glob engine reads as literal ` +
      `text, never as the alternatives it lists, so the cache key would miss the files it ` +
      `names. Write ${rewrite} instead.`,
  )
}

const BRACE_RANGE = /(?<!\\)\{(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(\.\.-?\d+)?\}/g

/**
 * A range vx expands is any task glob's (`braceRange`). One it does not —
 * mixed case, or past the limit — `Bun.Glob` would still read, so the
 * readings would differ by engine: refused.
 */
function assertNoBraceRange(glob: string, where: string): void {
  // Every range, not the first: `a{1..2}{A..c}` held one vx reads past.
  const m = [...glob.matchAll(BRACE_RANGE)].find((r) => braceRange(r[0].slice(1, -1)) === null)
  if (m === undefined) return
  throw new UserError(
    `${where}: "${glob}" holds the brace range ${m[0]}, which vx expands only within one case ` +
      `and up to ${BRACE_RANGE_LIMIT} names. Write a smaller range or a comma brace.`,
  )
}

/**
 * Two names that are one name in two Unicode forms: both loaded, printed
 * alike, and the CLI reached only the one typed the same way.
 */
function assertOneForm(
  names: Iterable<string>,
  said: (name: string, other: string) => string,
): void {
  const forms = new Map<string, string>()
  for (const name of names) {
    const other = forms.get(name.normalize('NFC'))
    if (other !== undefined && other !== name) throw new UserError(said(name, other))
    forms.set(name.normalize('NFC'), name)
  }
}

/**
 * A list whose names each count once (a set): a repeat loaded clean and keyed
 * the task apart from the list without it.
 */
function assertOnce(names: readonly string[], where: string): void {
  const seen = new Set<string>()
  for (const n of names) {
    if (seen.has(n)) throw new UserError(`${where} lists ${JSON.stringify(n)} twice`)
    seen.add(n)
  }
}

/**
 * `!NAME` and `!PREFIX_*` take names back from their list. One that names
 * nothing (`!`, `!!X`), and a list of nothing else, which takes them from no
 * name, are refused; `essential`, one takes back a name every task gets.
 */
function assertEnvNegations(names: readonly string[], where: string, essential = false): void {
  const bad = names.find((n) => n === '!' || n.startsWith('!!'))
  if (bad !== undefined) {
    throw new UserError(
      `${where}: ${JSON.stringify(bad)} is no exclusion: write ! and one name or pattern (!NAME, !PREFIX_*)`,
    )
  }
  if (!essential && names.length > 0 && names.every((n) => n.startsWith('!'))) {
    throw new UserError(
      `${where} only takes names back ("${names[0]}"), so it lists none — add the names or patterns they come from, or drop the list`,
    )
  }
}

/**
 * `.`, `./`, `././` (with or without a `!`) name the directory itself, which
 * no matcher expands: the entry selected nothing and said so nowhere.
 * `./src/**` is fine — the resolver strips the `./` (`normalizeGlob`).
 */
function namesDirItself(glob: string): boolean {
  const g = normalizeGlob(glob.startsWith('!') ? glob.slice(1) : glob)
  return g === '' || g === '/'
}

/**
 * True when a glob has a `..` PATH SEGMENT (`../x`, `a/../b`, `x/..`);
 * `foo..bar` is fine. A leading `!` is stripped first. Keeps output globs in
 * the project and workspace globs in the root: `cleanOutputs` removes
 * resolved outputs before every run and `Bun.Glob.scan` follows `..` out of
 * its cwd, so a `..` glob could delete files outside.
 */
function hasParentSegment(glob: string): boolean {
  const g = glob.startsWith('!') ? glob.slice(1) : glob
  // A brace alternative is a segment too: `{../shared,src}/**` splits on `/`
  // into `{..`, so it passed, and its `..` arm matched nothing — an input that
  // silently left the key.
  return g.split(/[/{},]/).some((seg) => seg === '..')
}

/**
 * True when a glob is absolute, or a brace alternative in it is:
 * `{/etc,dist}/*` matched nothing outside and said so nowhere.
 */
function isAbsoluteGlob(glob: string): boolean {
  const g = glob.startsWith('!') ? glob.slice(1) : glob
  // An escaped brace or comma opens no alternative: `\{/x`, the fix line's
  // key for a file under a folder named `{`, was refused as absolute.
  const bare = g.replace(/\\[^]/g, '__')
  return g.startsWith('/') || (bare.includes('{') && /[{,]\//.test(bare))
}

/**
 * Refuses a glob that starts at `~` (or a brace alternative at its start
 * does): `allow.read: ['~/.npmrc']` is the home file, but in a glob it is a
 * folder named `~` in the project, so an input keyed nothing, silently.
 */
function assertNoHomeGlob(glob: string, where: string, root: string): void {
  const g = glob.startsWith('!') ? glob.slice(1) : glob
  if (/^~(\/|$)/.test(g) || /^\{(?:[^{}]*,)?~(\/|[,}])/.test(g))
    throw new UserError(
      `${where}: "${glob}" starts at "~", which vx does not expand — ` +
        `globs are ${root}-relative, so it names a folder called "~" there (write "[~]" for that folder)`,
    )
  // `$HOME/.npmrc` and `${XDG_CONFIG_HOME}/x` likewise: no shell reads a glob.
  const v = /^(?:\{(?:[^{}]*,)?)?(\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*))(?:\/|$|(?<=\{.*)[,}])/.exec(
    g,
  )?.[1]
  if (v === undefined) return
  throw new UserError(
    `${where}: "${glob}" starts at "${v}", which vx does not expand — ` +
      `globs are ${root}-relative, so it names a folder called "${v}" there (write "[$]${v.slice(1)}" for that folder)`,
  )
}

const DRIVE = /(^|[{,])[A-Za-z]:[\\/]+/g

/**
 * What each backslash in a glob that is no escape reads as. One before a
 * bracket, a brace, a `!` or a backslash is an escape (`app/\[id\]`,
 * `\{b\}`), and so is any one inside a class (`[x\-]`: a class matches one
 * character, never a separator) or before a comma inside a brace
 * (`{a\,b,c}`). One that starts a name before `*` or `?` (`src/\*x`)
 * separates nothing: it meant the character. Any other is a separator:
 * `a\*b` reads as `a/*b` on Windows far more often than as a file named
 * with a star, so that one is refused naming both readings.
 */
function backslashRoles(body: string): Map<number, 'sep' | 'start'> {
  const roles = new Map<number, 'sep' | 'start'>()
  let classAt = -1
  let braces = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!
    if (classAt !== -1) {
      if (c === '\\') i++
      else if (c === ']' && i > classAt + 1 && !(i === classAt + 2 && body[classAt + 1] === '!'))
        classAt = -1
      continue
    }
    if (c === '[') classAt = i
    else if (c === '{') braces++
    else if (c === '}' && braces > 0) braces--
    else if (c === '\\') {
      const next = body[i + 1] ?? '/'
      if ('[]{}!\\'.includes(next) || (next === ',' && braces > 0)) {
        i++
        continue
      }
      const atName = i === 0 || '/{,'.includes(body[i - 1]!)
      roles.set(i, atName && (next === '*' || next === '?') ? 'start' : 'sep')
    }
  }
  return roles
}

/**
 * The glob with each non-escape backslash rewritten: a separator as `/`, a
 * wildcard it escaped as its class (`[*]`). `literal` reads a separator
 * before a `*` or `?` as that escape too.
 */
function rewriteBackslashes(
  body: string,
  roles: Map<number, 'sep' | 'start'>,
  literal: boolean,
): string {
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const role = roles.get(i)
    const next = body[i + 1]
    if (role === undefined) out += body[i]
    else if (role === 'start' || (literal && (next === '*' || next === '?')))
      out += `[${body[++i]}]`
    else out += '/'
  }
  return out
}

/**
 * A Windows spelling (`src\**`, `C:/src/**`) loaded with only a "matched no
 * files" warning, and a task keyed on it never saw its source.
 */
function assertPosixGlob(glob: string, where: string, base: string): void {
  const neg = glob.startsWith('!') ? '!' : ''
  const body = glob.slice(neg.length)
  DRIVE.lastIndex = 0
  const drive = DRIVE.test(body)
  const bare = body.replace(DRIVE, '$1')
  const roles = backslashRoles(bare)
  if (!drive && roles.size === 0) return
  const seps = [...roles].filter(([, r]) => r === 'sep').map(([i]) => i)
  // `src/\*x` was told to write `src//*x`, a wildcard and a doubled slash.
  const write = neg + rewriteBackslashes(bare, roles, false)
  if (!drive && seps.length === 0) {
    throw new UserError(
      `${where}: "${glob}" escapes a wildcard with a backslash, which task globs read as a ` +
        `path separator: write "${write}" for the character itself`,
    )
  }
  const starred = !drive && seps.some((i) => bare[i + 1] === '*' || bare[i + 1] === '?')
  throw new UserError(
    `${where}: "${glob}" ${drive ? 'starts with a Windows drive' : 'uses a backslash as a path separator'} — ` +
      `task globs are ${base}-relative with forward slashes: write "${write}"` +
      (starred
        ? `, or ${JSON.stringify(neg + rewriteBackslashes(bare, roles, true))} for the character itself`
        : ''),
  )
}

const ONE_ALTERNATIVE_BRACE = /(?<!\\)\{[^{},]*\}/g

/**
 * What every run would refuse, or silently key nothing for, refused at
 * `vx lock` instead. `Bun.Glob` reads `{b}` as a brace of one alternative,
 * so `src/{b}.ts` matches `src/b.ts` and never a file named `{b}.ts`:
 * neither reading is sure to be the one meant, so both spellings are
 * named. A path under `.git` is never listed by git, so it keyed nothing.
 */
function assertInputGlob(glob: string, where: string): void {
  // A range is a brace vx expands (`braceRange`), not one alternative.
  const m = [...glob.matchAll(ONE_ALTERNATIVE_BRACE)].find(
    (b) => braceRange(b[0].slice(1, -1)) === null,
  )
  if (m !== undefined) {
    const inner = m[0].slice(1, -1)
    throw new UserError(
      `${where}: "${glob}" holds a brace with one alternative, which matches ` +
        `"${inner}" and never a name holding "${m[0]}". Write "${glob.replace(m[0], inner)}", ` +
        `or ${JSON.stringify(glob.replace(m[0], `\\{${inner}\\}`))} for the braces themselves.`,
    )
  }
  // `!.git` asks for what git does already.
  if (!glob.startsWith('!') && glob.split('/').includes('.git')) {
    throw new UserError(
      `${where}: "${glob}" names a path under .git, which git never lists, so it keys nothing — ` +
        `inputs are the workspace's files`,
    )
  }
}

/**
 * `!!x` is refused: no reading of it is coherent. Negation in vx subtracts
 * from what a positive glob matched, not gitignore's ordered re-inclusion,
 * so a second `!` has nothing to undo. `new Bun.Glob()` applies its own
 * leading `!`, so a resolver stripping one turned `!!vendor/**` into
 * everything but vendor's, a permanent stale hit; it escapes the remainder
 * now, and this guard keeps the spelling away. Neither neighbour catches it:
 * `assertNotNegationOnly` sees the positive glob, and `hasParentSegment`
 * strips one `!` so `!!../x` shows no `..`.
 */
function assertNotDoubleNegated(glob: string, where: string): void {
  if (!glob.startsWith('!!')) return
  const inner = glob.slice(2)
  throw new UserError(
    `${where}: '!!' is not a double negation (got "${glob}") — it INVERTS the set. ` +
      `One '!' is stripped and the remainder is compiled as a glob, which applies its own ` +
      `leading-'!' negation, so this excludes everything EXCEPT ${JSON.stringify(inner)} and ` +
      `keeps only that. Use ${JSON.stringify(`!${inner}`)} to subtract it, or ` +
      `${JSON.stringify(inner)} to include it.`,
  )
}

/**
 * An exact `inputs.tasks` entry no `dependsOn` entry names folds no upstream
 * hash: the task silently decoupled, a stale hit at the next upstream change
 * (`['buidl']`). Patterns, wildcards and negations stay silent (a preset's
 * pattern may match nothing). The form matters: `build` selects this
 * project's `build`, `^build` only other projects', so `['build']` against
 * `dependsOn: ['^build']` folded nothing. A `pkg#task` entry may name this
 * project or a dependency, which the schema cannot tell apart, so it pairs
 * with any form whose task half matches. `[]` is the explicit way to
 * decouple.
 */
function assertFilterNamesDeclaredDeps(
  filters: readonly string[],
  dependsOn: readonly string[] | undefined,
  where: string,
): void {
  const declared = (dependsOn ?? []).map(specForm)
  const matches = (pattern: string, name: string): boolean =>
    pattern.includes('*') ? compileNameGlob(pattern).test(name) : pattern === name
  const named = (f: SpecForm): boolean =>
    declared.some((d) => {
      if (!matches(d.task, f.task)) return false
      if (d.form === 'cross' && f.form === 'cross') {
        return f.project.includes('*') || matches(d.project, f.project)
      }
      return d.form === f.form || d.form === 'cross' || f.form === 'cross'
    })
  for (const raw of filters) {
    // `*` and `^*` need no arm of their own: their task half is `*`, which
    // the wildcard skip below takes.
    if (raw.startsWith('!')) continue
    const f = specForm(raw)
    if (f.task.includes('*') || named(f)) continue
    // `where` opens with the config's path; the message names it once.
    const task = where.slice(where.lastIndexOf(': tasks.') + 2)
    // Printed alike, `"café" names no task in dependsOn ('café')` read as nonsense.
    const look = (dependsOn ?? []).find(
      (d) => d !== raw && d.normalize('NFC') === raw.normalize('NFC'),
    )
    throw new UserError(
      `${where}.inputs.tasks: "${raw}" names no task in ${task}.dependsOn ` +
        `(${declared.length === 0 ? 'none declared' : dependsOn!.map((d) => `'${d}'`).join(', ')}) — ` +
        (look === undefined
          ? ''
          : `'${look}' looks the same, but the two are written in different Unicode forms (NFC and NFD): retype one so both match — `) +
        `it would match nothing and fold no upstream hash, decoupling the task from its ` +
        `dependencies. \`name\` is this project's task, \`^name\` its dependencies', ` +
        `\`pkg#name\` one project's. Fix the name, or use [] to decouple on purpose.`,
    )
  }
}

type SpecForm =
  | { form: 'self' | 'deps'; task: string }
  | { form: 'cross'; project: string; task: string }

/** A `dependsOn` / filter entry's form, as `parseDependencySpec` splits it. */
function specForm(spec: string): SpecForm {
  if (spec.startsWith('^')) return { form: 'deps', task: spec.slice(1) }
  const hash = spec.indexOf('#')
  if (hash === -1) return { form: 'self', task: spec }
  return { form: 'cross', project: spec.slice(0, hash), task: spec.slice(hash + 1) }
}

/** `$NODE_ENV` keyed a variable no environment sets, and NODE_ENV not at all. */
function assertBareName(name: string, field: string): void {
  const bare = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*\*?))$/.exec(name)
  if (bare !== null) {
    throw new UserError(
      `${field}: ${JSON.stringify(name)} starts with '$' — an env name is written bare: ${JSON.stringify(bare[1] ?? bare[2])}`,
    )
  }
}

/**
 * True when `name` is a `*` pattern, which it refuses unless sound. Every other
 * glob character stays refused: `?`, `[]` and `{}` match nothing here, and a
 * name holding one would key '' for a literal no variable has.
 */
function assertEnvPattern(name: string, field: string): boolean {
  assertBareName(name, field)
  if (/[?[\]{}]/.test(name)) {
    throw new UserError(
      `${field}: ${JSON.stringify(name)} — \`*\` is the only wildcard in env names`,
    )
  }
  if (!name.includes('*')) return false
  const why = envPatternProblem(name)
  if (why !== null) throw new UserError(`${field}: ${JSON.stringify(name)} ${why}`)
  return true
}

/**
 * What vx sets in every task's environment after the config's layers
 * (`taskEnv`, the runner's tree token): a define of one was keyed and
 * never seen.
 */
const VX_SETS = new Set(['VX_RUN_WORKSPACE', 'VX_RUN_TASK', 'VX_RUN_TREE'])

/**
 * A name an environment can hold. An `=` splits at the first one (`'A=B':
 * 'x'` gave `A` the value `B=x`), `''` was dropped, a NUL failed the spawn.
 * The task runs under `sh -c`, and dash (Linux) drops a name that is no
 * shell identifier: `my.var` reached a task under macOS's bash and not on
 * Linux. Refused at load, where the config is named.
 */
function assertShellName(name: string, field: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new UserError(
      `${field}: ${JSON.stringify(name)} is not a shell variable name ([A-Za-z_][A-Za-z0-9_]*); sh would drop it before the task runs`,
    )
  }
}

/**
 * A lone surrogate has no UTF-8 form: the spawn wrote U+FFFD in its place,
 * so the task ran other bytes than its config, and its key, said.
 */
function assertUtf8(text: string, field: string): void {
  if (!(text as string & { isWellFormed(): boolean }).isWellFormed()) {
    throw new UserError(
      `${field} holds a lone surrogate, which UTF-8 cannot carry: the task would run U+FFFD in its place`,
    )
  }
}

function isEnvName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && !name.includes('=') && !name.includes('\0')
}

/**
 * A task name `dependsOn`, `inputs.tasks` and the CLI can name. Each
 * refused shape loaded and could not be referenced: `x#y` read as project
 * `x`, `^gen` as every dependency's `gen`, a `*` as a pattern, `''` ran
 * under `--all` as `a#` and `vx run a#` refused it, `-x` as a flag, and a
 * padded name was trimmed away by the reader.
 */
function assertTaskName(name: string, configPath: string): void {
  const why = taskNameProblem(name)
  if (why === null) return
  throw new UserError(
    `${configPath}: task name ${JSON.stringify(name)} ${why} — dependsOn, inputs.tasks and ` +
      `the CLI could not name it. Rename the task.`,
  )
}

/** Why a pipeline's task, a name or `pkg#task`, is none a run takes, or null. */
function pipelineTaskProblem(spec: string): string | null {
  const at = spec.indexOf('#')
  if (at === 0) return "has no project before '#'"
  if (at > 0) {
    const project = spec.slice(0, at)
    const why =
      project.trim() !== project
        ? 'has surrounding whitespace'
        : project.startsWith('-')
          ? "starts with '-', which the CLI reads as a flag"
          : projectNameProblem(project)
    if (why !== null) return `has a project that ${why}`
  }
  const why = taskNameProblem(spec.slice(at + 1))
  return why === null ? null : at === -1 ? why : `has a task that ${why}`
}

/** Why `name` cannot be a task name, or null; `vx init` skips such a script. */
export function taskNameProblem(name: string): string | null {
  return name.trim().length === 0
    ? 'is empty'
    : name.trim() !== name
      ? 'has surrounding whitespace'
      : name.includes('#')
        ? "holds '#', which separates a project from its task"
        : name.includes('*')
          ? "holds '*', which makes it a pattern"
          : name.includes(',')
            ? "holds ',', which --exclude-dependencies reads as a list"
            : name.startsWith('^') || name.startsWith('!')
              ? `starts with '${name[0]}', which names dependencies' tasks or negates`
              : name.startsWith('-')
                ? "starts with '-', which the CLI reads as a flag"
                : hasControl(name)
                  ? 'holds a control character'
                  : null
}

/** A filter's refusal of `[<ref>]` that leaves no name before it, said as the range it is. */
function wholeRange(s: string): string | null {
  return /^\[[^\]]*\]$/.test(s) ? 'is a git range to a filter, with no name before it' : null
}

/**
 * Why `--filter tag:<tag>` cannot name `tag`, or null. Asked of the filter
 * parser itself, so a suffix it learns to read is refused here too: `v1...`
 * read as a dependency walk from `v1`, `v[2]` as `v` changed since ref `2`.
 */
function tagProblem(tag: string): string | null {
  if (tag.trim() !== tag) return 'has surrounding whitespace'
  if (tag.includes('*')) return "holds '*', which makes it a pattern"
  // Refused by the caller in its own words; the filter parser refuses one
  // too, which the catch below would read as a walk.
  if (hasControl(tag)) return null
  const walk = "ends in '...', which a filter reads as a dependency walk"
  let f: ReturnType<typeof parseFilter>
  try {
    f = parseFilter(`tag:${tag}`, '/')
  } catch {
    // `...` alone: the walk leaves the filter no tag, and its refusal
    // named neither the config nor the tag. `[main]` alone is all git
    // range, and was refused as a walk.
    return wholeRange(tag) ?? walk
  }
  if (f.gitSince !== undefined) {
    return `ends in "[${f.gitSince}]", which a filter reads as a git range`
  }
  if (f.withDeps || f.onlyDeps) return walk
  return null
}

/**
 * Refuse a non-empty glob list made only of negations: it selects nothing,
 * so the key stops moving with the source, silently. Such a config already
 * selected nothing, so no working key changes and no CACHE_VERSION bump is
 * owed.
 */
function assertNotNegationOnly(globs: readonly string[], where: string): void {
  if (globs.length === 0) return
  if (globs.some((g) => !g.startsWith('!'))) return
  throw new UserError(
    `${where}: every entry is a negation, which selects NOTHING (got ${JSON.stringify(globs)}) — ` +
      `negations only subtract from the files a positive glob already matched, so this task ` +
      `would fold zero file inputs and its cache key would stop tracking its source. ` +
      `Add the positive glob you meant, e.g. ${withPositive('**/*', globs[0]!, 'src/**', '!src/**/*.test.ts')}.`,
  )
}

function assertTaskFiltersNotNegationOnly(filters: readonly string[], where: string): void {
  if (filters.length === 0) return
  if (filters.some((f) => !f.startsWith('!'))) return
  throw new UserError(
    `${where}: every entry is a negation, which selects NOTHING (got ${JSON.stringify(filters)}) — ` +
      `negations only subtract from the dependencies a positive entry already selected, so this ` +
      `task would fold no upstream hash and its cache key would stop tracking its dependencies. ` +
      `Add the positive entry you meant, e.g. ['*', '^*', ${JSON.stringify(filters[0])}], ` +
      `or use [] to decouple on purpose.`,
  )
}

/**
 * A `!` entry subtracts wherever it sits in the list, so a file named
 * outright after it (`['src/**', '!src/gen/**', 'src/gen/keep.ts']`) never
 * entered the key, and an edit to it replayed the old output. Refusing is
 * free: the literal already selected nothing. So does a glob every path of
 * which a `!` entry matches (`src/gen/*.ts` there, or after `!src/gen/*`),
 * a folder literal whose tree one does (`src/gen/`), and a brace
 * alternative alone (`{src/gen,lib}/*.ts`), which counts on its own.
 */
function assertNoLiteralTakenBack(
  globs: readonly string[],
  where: string,
  // An output's literal is never saved: a hit left it missing and said up-to-date.
  lost = 'the file never enters the key',
): void {
  const negative = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  if (negative.length === 0) return
  const takenBy = takenBackBy(negative)
  for (const g of globs) {
    if (g.startsWith('!')) continue
    const found = takenBy(g)
    if (found === undefined) continue
    const { by, part } = found
    const whole = isLiteralPattern(normalizeGlob(g).replace(/\/+$/, ''))
    const what = whole ? lost : lost.replace('the file', 'a file it matches')
    // One alternative of a brace is named: the rest of the glob is keyed,
    // and "leave the glob" read as if all of it were taken back.
    const alone = part === g ? '' : ` in its alternative "${part}"`
    throw new UserError(
      `${where}: "${g}" is taken back by "!${by}"${alone} — a \`!\` entry subtracts wherever it sits in ` +
        `the list, so ${what}. Narrow the negation so it leaves "${part}"${alone === '' ? '' : ', or drop that alternative'}.`,
    )
  }
}

/**
 * Do `!` entries `negatives` (written without their `!`) take back `glob` as
 * a config refuses (`assertNoLiteralTakenBack`): every brace alternative
 * (`'whole'`), only some (`'part'`), or none (null)? On the façade so
 * `@vzn/vx-migrate` writes no `!` beside a glob it cancels.
 */
export function globTakenBack(glob: string, negatives: readonly string[]): 'whole' | 'part' | null {
  if (negatives.length === 0) return null
  const takenBy = takenBackBy(negatives)
  const alts = glob.includes('{') ? braceAlternatives(glob) : [glob]
  const taken = alts.filter((a) => takenBy(a) !== undefined).length
  return taken === 0 ? null : taken === alts.length ? 'whole' : 'part'
}

/** The negation taking back a positive glob (or one of its brace alternatives). */
function takenBackBy(
  negative: readonly string[],
): (g: string) => { by: string; part: string } | undefined {
  const taken = anyTaskGlob(asTrees(negative))
  const segs = (g: string) => (g === '' ? [] : g.split('/'))
  const back = negative.map((n) => ({ n, trees: asTrees([n]).map((t) => tailAsTree(segs(t))) }))
  const takenBy = (p: string[]) => back.find((b) => b.trees.some((t) => coversAll(t, p)))?.n
  return (g) => {
    for (const alt of g.includes('{') ? braceAlternatives(g) : [g]) {
      const lit = normalizeGlob(alt).replace(/\/+$/, '')
      if (lit === '') continue
      const by = isLiteralPattern(lit)
        ? taken(lit)
          ? negative.find((n) => anyTaskGlob(asTrees([n]))(lit))
          : takenBy([...segs(lit), '**'])
        : takenBy(segs(lit))
      if (by !== undefined) return { by, part: alt }
    }
    return undefined
  }
}

/**
 * A trailing `**` then `*` as the trailing `**` it equals, one segment or
 * more: read as two, `!**\/*` took nothing back from `**`, and a task over
 * `['**', '!**\/*']` loaded keying no file.
 */
function tailAsTree(t: string[]): string[] {
  while (t.length >= 2 && t.at(-1) === '*' && t.at(-2) === '**') t.pop()
  return t
}

/**
 * Whether every path the glob `p` matches, the negation `n` matches too, read
 * segment by segment (both split on `/`). Sound, not complete: `*` covers any
 * one segment, `**` any run of them (at least one at the end, as `x/**`
 * leaves `x`), and a segment otherwise only itself or a literal it matches.
 * `!src/*` takes `src/gen` but not the files in it.
 */
function coversAll(n: readonly string[], p: readonly string[]): boolean {
  if (n.length === 0) return p.length === 0
  if (n[0] === '**') {
    if (n.length === 1) return p.length > 0
    for (let i = 0; i <= p.length; i++) if (coversAll(n.slice(1), p.slice(i))) return true
    return false
  }
  if (p.length === 0 || p[0] === '**') return false
  const s = n[0]!
  const q = p[0]!
  const one = s === q || s === '*' || (!GLOB_WILDCARDS.test(q) && taskGlob(s).match(q))
  return one && coversAll(n.slice(1), p.slice(1))
}

/**
 * `negation: false` for OUTPUT globs: a `!` entry takes a path back, and a list
 * of only negations selects nothing and is refused.
 */
function validateWorkspaceGlobs(v: unknown, where: string, negation: boolean): void {
  if (!Array.isArray(v)) {
    throw new UserError(`${where} must be an array of glob strings`)
  }
  for (const g of v as unknown[]) {
    if (typeof g !== 'string' || g.length === 0) {
      throw new UserError(`${where} must be an array of non-empty strings`)
    }
    assertGlobText(g, where)
    if (isAbsoluteGlob(g)) {
      throw new UserError(
        `${where}: absolute paths are not allowed (got "${g}") — ` +
          `entries are workspace-root-relative globs`,
      )
    }
    assertNoHomeGlob(g, where, 'workspace-root')
    if (hasParentSegment(g)) {
      throw new UserError(
        `${where}: '..' path segments are not allowed (got "${g}") — ` +
          `entries are workspace-root-relative and must stay within the workspace root`,
      )
    }
    assertPosixGlob(g, where, 'workspace-root')
    assertNoForeignToken(g, where)
    if (negation) assertInputGlob(g, where)
    else assertNotVxOwned(g, where, 'workspace')
    if (namesDirItself(g)) {
      throw new UserError(
        `${where}: "${g}" names the workspace root itself and selects nothing — use "**" for everything under it`,
      )
    }
    assertNotDoubleNegated(g, where)
  }
  if (negation) {
    assertNotNegationOnly(v as string[], where)
    assertNoLiteralTakenBack(v as string[], where)
  } else {
    assertOutputsNotNegationOnly(v as string[], where)
    assertNoLiteralTakenBack(v as string[], where, OUTPUT_LOST)
  }
}

const OUTPUT_LOST = 'the file is never saved or restored'

/**
 * Refuse an output rooted where vx never saves, cleans or restores
 * (`OUTPUT_NEVER` in util/paths.ts): `.vx/x` loaded, the command wrote it,
 * and the task passed saving an empty entry; `vx.lock.json` overwrote the
 * lock's review copy. A workspace output reaches every project's lock.
 */
function assertNotVxOwned(g: string, where: string, scope: 'project' | 'workspace'): void {
  if (g.startsWith('!')) return
  const own = braceAlternatives(normalizeGlob(g))
    .map((alt) => {
      const segs = alt.replace(/^\.\//, '').split('/')
      if (segs[0] === '.vx' || segs[0]!.toLowerCase() === '.git') return `under ${segs[0]}/`
      return segs.at(-1) === 'vx.lock.json' && (scope === 'workspace' || segs.length === 1)
        ? "vx.lock.json, the lock's review copy"
        : undefined
    })
    .find((o) => o !== undefined)
  if (own === undefined) return
  throw new UserError(
    `${where}: "${g}" is ${own}, which vx never saves, cleans or restores, so the task would ` +
      `save nothing — write its files to another directory`,
  )
}

/**
 * An output list of only `!` entries selects nothing: the task saves and
 * restores nothing while it reads as if it declared outputs.
 */
function assertOutputsNotNegationOnly(globs: readonly string[], where: string): void {
  if (globs.length === 0 || globs.some((g) => !g.startsWith('!'))) return
  throw new UserError(
    `${where}: every entry is a negation, which selects NOTHING (got ${JSON.stringify(globs)}) — ` +
      `a '!' entry only takes back what a positive glob selected. Add the outputs the task ` +
      `produces, e.g. ${withPositive('dist/**', globs[0]!, 'dist/**', '!dist/**/*.map')}, or declare [] for none.`,
  )
}

/**
 * The fix a negation-only list is offered: `positive` beside the user's own
 * negation, or a fixed pair where that negation takes `positive` back (`!**`
 * after `**\/*`, `!dist` after `dist/**`), which the load refuses in turn.
 */
function withPositive(positive: string, negation: string, fallback: string, back: string): string {
  try {
    assertNoLiteralTakenBack([positive, negation], '')
    return `['${positive}', ${JSON.stringify(negation)}]`
  } catch {
    return `['${fallback}', '${back}']`
  }
}

const SANDBOX_FIELDS = new Set([
  'allow',
  'deny',
  'ignore',
  'weakerWhenNested',
  'weakerNetworkIsolation',
  'hermetic',
])
const GRANT_PATH_FIELDS = ['read', 'write'] as const
const GRANT_NAME_FIELDS = ['systemInfo', 'machLookup', 'machRegister'] as const
const GRANT_BOOL_FIELDS = ['pty', 'gitConfig', 'writeRoot'] as const
const GRANT_FIELDS = new Set<string>([
  ...GRANT_PATH_FIELDS,
  ...GRANT_NAME_FIELDS,
  ...GRANT_BOOL_FIELDS,
  'localBinding',
  'network',
  'unixSockets',
])
const DENY_FIELDS = new Set(['network'])
const IGNORE_FIELDS = new Set([
  'read',
  'write',
  'systemInfo',
  'network',
  'machLookup',
  'operations',
])

function assertStringArray(v: unknown, where: string): void {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || s.length === 0)) {
    throw new UserError(`${where} must be an array of non-empty strings`)
  }
  // No path, host or name holds a NUL; a write grant with one ended
  // as an internal error.
  const nul = (v as string[]).find((s) => s.includes('\0'))
  if (nul !== undefined) {
    throw new UserError(`${where}: ${JSON.stringify(nul)} holds a NUL byte`)
  }
}

/**
 * Only `~` and `~/…` mean the home: `~root/x/` was read as `$HOME/root/x`,
 * and vx created that directory on the host.
 */
function assertOwnHome(v: readonly string[], where: string): void {
  const other = v.find((p) => p.startsWith('~') && p !== '~' && !p.startsWith('~/'))
  if (other !== undefined)
    throw new UserError(
      `${where}: ${JSON.stringify(other)} names a user's home, which vx does not expand — ` +
        `write '~/…' for your own home, or an absolute path`,
    )
  // `$HOME/.npmrc` granted a project folder named `$HOME`, and the denied
  // read was reported as walled on purpose, with no grant to suggest.
  for (const p of v) {
    const name = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))(?:\/|$)/.exec(p)
    if (name === null) continue
    throw new UserError(
      `${where}: ${JSON.stringify(p)} starts at $${name[1] ?? name[2]}, which vx does not expand — ` +
        `write '~/…' for your own home, or an absolute path`,
    )
  }
}

/**
 * Validate a `sandbox: {...}` block — one capability shape, whatever the
 * platform ends up doing with it. Unknown keys are refused rather than
 * dropped: a silently-ignored `allow.reads` would confine a task more than
 * its author believed, and the failure reads as a broken build.
 */
function validateSandbox(sandbox: unknown, where: string): void {
  if (typeof sandbox !== 'object' || sandbox === null || Array.isArray(sandbox)) {
    throw new UserError(
      `${where}.sandbox must be an object (e.g. \`{}\` for the baseline, or ` +
        `\`{ allow: { read: [...] } }\`)`,
    )
  }
  assertKnownFields(sandbox, SANDBOX_FIELDS, `${where}.sandbox`)
  const obj = sandbox as Record<string, unknown>

  for (const flag of ['weakerWhenNested', 'weakerNetworkIsolation', 'hermetic']) {
    if (obj[flag] !== undefined && typeof obj[flag] !== 'boolean') {
      throw new UserError(`${where}.sandbox.${flag} must be a boolean`)
    }
  }

  const allow = obj['allow']
  if (allow !== undefined) {
    if (typeof allow !== 'object' || allow === null || Array.isArray(allow)) {
      throw new UserError(`${where}.sandbox.allow must be an object`)
    }
    assertKnownFields(allow, GRANT_FIELDS, `${where}.sandbox.allow`)
    const g = allow as Record<string, unknown>
    for (const f of GRANT_PATH_FIELDS) {
      // Patterns are allowed here: macOS matches them natively, Linux
      // expands them against the filesystem at resolve time.
      if (g[f] === undefined) continue
      assertStringArray(g[f], `${where}.sandbox.allow.${f}`)
      assertOwnHome(g[f] as string[], `${where}.sandbox.allow.${f}`)
      // A task glob's `!` takes back; a grant has no exclusion, so
      // `['d/**', '!d/x']` granted all of `d` and a path named `!d/x`,
      // and inputs beside it that took `d/x` back replayed it stale.
      const neg = (g[f] as string[]).find((p) => p.startsWith('!'))
      if (neg !== undefined) {
        throw new UserError(
          `${where}.sandbox.allow.${f}: ${JSON.stringify(neg)} starts with '!', but a grant ` +
            `excludes nothing: grant only what the task reads`,
        )
      }
    }
    // SRT's Linux observer reports a write's path with each control
    // character turned into a space, so a write a grant holding one covers
    // read as a violation of the path spelled with a space, and a real
    // write there reads the same: no match passes one and not the other.
    // Reads are traced by strace, which escapes them.
    const ctl = ((g['write'] as string[] | undefined) ?? []).find(hasControl)
    if (ctl !== undefined) {
      throw new UserError(
        `${where}.sandbox.allow.write: ${JSON.stringify(ctl)} holds a control character, ` +
          `which the Linux sandbox's report of a write does not keep (it spells a tab as a ` +
          `space), so a write under it cannot be told from a refused one — rename it`,
      )
    }
    for (const f of GRANT_NAME_FIELDS) {
      if (g[f] !== undefined) assertStringArray(g[f], `${where}.sandbox.allow.${f}`)
    }
    for (const f of GRANT_BOOL_FIELDS) {
      if (g[f] !== undefined && typeof g[f] !== 'boolean') {
        throw new UserError(`${where}.sandbox.allow.${f} must be a boolean`)
      }
    }
    // `true` (everything) or an explicit list — nothing in between.
    for (const f of ['network', 'unixSockets']) {
      if (g[f] !== undefined && g[f] !== true) {
        assertStringArray(g[f], `${where}.sandbox.allow.${f}`)
        if (f === 'unixSockets') assertOwnHome(g[f] as string[], `${where}.sandbox.allow.${f}`)
      }
    }
    // A boolean, or the ports to bridge out of the sandbox: a non-empty
    // list of integers in the TCP range. An empty list would read as "no
    // port" while granting loopback, which is `true` with extra steps.
    const lb = g['localBinding']
    if (lb !== undefined && typeof lb !== 'boolean') {
      if (
        !Array.isArray(lb) ||
        lb.length === 0 ||
        lb.some((p) => !Number.isInteger(p) || (p as number) < 1 || (p as number) > 65535)
      ) {
        throw new UserError(
          `${where}.sandbox.allow.localBinding must be a boolean or a non-empty list of ports (1–65535)`,
        )
      }
    }
  }

  const deny = obj['deny']
  if (deny !== undefined) {
    if (typeof deny !== 'object' || deny === null || Array.isArray(deny)) {
      throw new UserError(`${where}.sandbox.deny must be an object`)
    }
    assertKnownFields(deny, DENY_FIELDS, `${where}.sandbox.deny`)
    const d = deny as Record<string, unknown>
    if (d['network'] !== undefined) assertStringArray(d['network'], `${where}.sandbox.deny.network`)
  }

  const ignore = obj['ignore']
  if (ignore !== undefined) {
    if (typeof ignore !== 'object' || ignore === null || Array.isArray(ignore)) {
      throw new UserError(`${where}.sandbox.ignore must be an object`)
    }
    // Only these reach the report's filter (`matchesIgnore`): every grant
    // name loaded here once, and one it does not read silenced nothing and
    // said so nowhere.
    assertKnownFields(ignore, IGNORE_FIELDS, `${where}.sandbox.ignore`)
    const g = ignore as Record<string, unknown>
    // Patterns, not prefixes — `ignore` is vx's own filter over lines it
    // already holds, so a glob costs nothing and works on every platform.
    for (const f of IGNORE_FIELDS) {
      if (g[f] === undefined) continue
      assertStringArray(g[f], `${where}.sandbox.ignore.${f}`)
      if (f === 'read' || f === 'write')
        assertOwnHome(g[f] as string[], `${where}.sandbox.ignore.${f}`)
      const neg = (g[f] as string[]).find((p) => p.startsWith('!'))
      if (neg !== undefined)
        throw new UserError(
          `${where}.sandbox.ignore.${f}: ${JSON.stringify(neg)} starts with '!', but \`ignore\` ` +
            `excludes nothing: list only what the report should leave out`,
        )
    }
  }
}
