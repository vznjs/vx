// Turbo → vx mapping, the pure half. Reads turbo.json (`tasks` in turbo 2,
// `pipeline` in turbo 1), per-package turbo.json overlays and each package's
// scripts, and emits one TaskConfig-shaped object per (package, task) — a
// task exists for a package only when the package declares the script,
// turbo's own rule. Two consumers, one mapper, so they cannot drift:
//   - `@vzn/vx-migrate` renders these to vx.config.ts files (`ownOnly`:
//     no task carries turbo's global fields);
//   - `@vzn/vx-migrate` hands them to the `project` stage live, with the
//     global values inlined, so a Turbo repo runs under vx with no file
//     written.
// The consumer decides what a global becomes through `splice`.

import path from 'node:path'
import { isLiteralPattern, outputCovers, pruneOrphanPersistentNotes, UserError } from '@vzn/vx'
import type { PackageMeta } from '../packages.js'
import { refuseTaskNames } from '../plugin-gaps.js'
import {
  apartTakeBacks,
  existingBracketsLiteral,
  literalGlob,
  minimatchToVx,
  negationsAcrossBases,
  withoutTakenBackBut,
} from '../glob-grammar.js'
import { shellQuote } from '../nx-command.js'
import {
  npmConfigVars,
  npmVarsNamed,
  type Owner,
  readsLifecycleEvent,
  inScriptShell,
  pnpmSynced,
  runByManager,
  runsScriptHooks,
  scriptCommand,
  yarnPnp,
} from '../script-command.js'
import {
  dropOwnOutputInputs,
  ownFileTakeBacks,
  excludeSiblingOutputs,
  excludeWorkspaceOutputs,
  addedOutputs,
  resolveSharedOutputs,
  declareRewritten,
  uncachedOutputs,
  resolveSharedWorkspaceOutputs,
  uncache,
  unkey,
  wildcardCleanTodo,
  wildcardOutput,
  wildcardTodo,
} from '../shared-outputs.js'
import { manifestGraph, type ManifestGraph } from '../manifest-graph.js'
import { isRecord, packageScripts, relPosix } from '../paths.js'
import {
  FRAMEWORK_ENV,
  keyable,
  mayOverlap,
  VX_ALWAYS_PASSED,
  microfrontendsConfigs,
  ROOT,
  TURBO_BUILTIN_PASS_THROUGH,
  TURBO_DEFAULT_ENV,
  turboConfigFile,
} from './turbo-reads.js'
import type { TrackedKinds } from '../tracked-outputs.js'
import { keysRootEngines, ROOT_ENGINES_PROBE } from './root-engines.js'
import {
  DOTENV_PROBE,
  DOTENV_PROBE_TOP,
  dotenvGlobsProbe,
  ignoredFilesProbe,
} from '../dotenv-probe.js'

/** `path.relative` with forward slashes — the shape an ESM specifier or a report line needs. */
interface TurboTask {
  dependsOn?: string[]
  inputs?: string[]
  outputs?: string[]
  env?: string[]
  passThroughEnv?: string[]
  cache?: boolean
  persistent?: boolean
  with?: string[]
  [key: string]: unknown
}

interface TurboJson {
  tasks?: Record<string, TurboTask>
  pipeline?: Record<string, TurboTask>
  globalDependencies?: string[]
  globalEnv?: string[]
  globalPassThroughEnv?: string[]
  /** Turbo 1.10–1.13: root-relative `.env` files every task hashes. */
  globalDotEnv?: string[]
  /** A package config's parents: `//` (the root) first, then packages by name. */
  extends?: string[]
  /** Turbo 2.11 `futureFlags.globalConfiguration`: the global lists live here. */
  global?: { inputs?: string[]; env?: string[]; passThroughEnv?: string[]; envMode?: unknown }
  envMode?: unknown
  /** Turbo 2.11.6: the package's labels, which `--filter tag:` selects by. */
  tags?: string[]
}

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A command that runs tshy, which writes the package.json `exports` in place. */
const TSHY = /(?:^|[\s;&|(/])tshy(?=$|[\s;&|)])/

/** A Turbo `*` name core takes as is: letters, digits, `_` and `*`, not `*` alone. */
const VX_PATTERN = /^(?!\*+$)[A-Za-z_*][A-Za-z0-9_*]*$/

/** One Turbo env list in vx's terms: the names and `*` patterns it gives, and its `!` entries' bodies. */
interface EnvList {
  readonly names: readonly string[]
  readonly taken: readonly string[]
}

/** Whether `pattern` (a name, or one with `*`) matches every name `entry` does. */
const envCovers = (pattern: string, entry: string): boolean =>
  new RegExp(`^${pattern.split('*').map(RegExp.escape).join('.*')}$`).test(entry)

/**
 * A Turbo env list as vx env names, read as Turbo reads them
 * (`wildcard_to_regex_pattern`): `*` is the one wildcard, `\*` a literal
 * `*`, a leading `\!` a literal `!`, and every other character (`?`, `[`)
 * itself. A `*` name is kept as written: core matches it each run, as Turbo
 * does. A `!` entry takes the list's own names back, wherever it stands. A
 * literal core cannot key (unkey's `NEXT_PUBLIC_\*`), or a pattern it cannot
 * take, is `gap(entry, literal)`'s.
 */
function explicitEnv(
  entries: readonly string[],
  gap: (entry: string, literal: string | null) => void,
): EnvList {
  const out: string[] = []
  const excluded: RegExp[] = []
  const taken: string[] = []
  // Literal runs split at each unescaped `*`; one run is a literal name.
  const runs = (p: string): string[] => p.split(/(?<!\\)\*/).map((r) => r.replaceAll('\\*', '*'))
  // A name listed twice (assistant-ui's "ASSISTANT_*") is one entry, so one todo.
  for (const e of new Set(entries)) {
    if (e.startsWith('!') && e.length > 1) {
      const body = e.slice(1)
      excluded.push(new RegExp(`^${runs(body).map(RegExp.escape).join('.*')}$`))
      // Any other body matches no shell name, so none a pattern gives.
      if (SHELL_NAME.test(body) || /^[A-Za-z_*][A-Za-z0-9_*]*$/.test(body)) taken.push(body)
      continue
    }
    // Every variable: a list vx refuses, so the task stays written as Turbo's
    // and `vx lock` names it (M 11-29: translate, never drop silently).
    if (/^\*+$/.test(e)) {
      out.push(e)
      continue
    }
    const parts = runs(e.startsWith('\\!') ? e.slice(1) : e)
    if (parts.length === 1) {
      const name = parts[0]!
      if (keyable(name)) out.push(name)
      else gap(e, name)
    } else if (!e.includes('\\') && VX_PATTERN.test(e)) out.push(e)
    else gap(e, null)
  }
  const names = out.filter((n) =>
    n.includes('*') ? !taken.some((t) => envCovers(t, n)) : !excluded.some((re) => re.test(n)),
  )
  return { names, taken }
}

/** `names` with each `!` of `taken` that one of their patterns needs: a dead one is left out. */
const withTaken = (names: readonly string[], taken: readonly string[]): string[] => [
  ...names,
  ...new Set(
    taken.filter((t) => names.some((n) => n.includes('*') && mayOverlap(n, t))).map((t) => `!${t}`),
  ),
]

/**
 * Two Turbo lists as vx's one. Turbo resolves each list alone, so a `!` takes
 * nothing back from the other; in vx's list it would. One that reaches a name
 * the other list gives is dropped: what the other gives back whole is exact,
 * and `gap(entry, name, its list)` reports the rest, where the task gets more than under
 * Turbo, never less (a name missing from the key is a stale hit).
 */
function joinEnv(
  a: readonly string[],
  b: readonly string[],
  gap: (entry: string, name: string, from: 'a' | 'b') => void,
): string[] {
  const split = (list: readonly string[]): EnvList => ({
    names: list.filter((n) => !n.startsWith('!')),
    taken: list.flatMap((n) => (n.startsWith('!') ? [n.slice(1)] : [])),
  })
  const [la, lb] = [split(a), split(b)]
  const kept = (own: EnvList, other: EnvList, from: 'a' | 'b'): string[] =>
    own.taken.filter((t) => {
      if (other.taken.some((o) => envCovers(o, t))) return true
      const given = other.names.filter((n) => mayOverlap(n, t))
      if (given.length === 0) return true
      if (!given.some((n) => envCovers(n, t))) gap(`!${t}`, given[0]!, from)
      return false
    })
  return withTaken([...la.names, ...lb.names], [...kept(la, lb, 'a'), ...kept(lb, la, 'b')])
}

/**
 * Turbo's builtin pass-through list, its `*` names as written: core matches
 * them each run. A name that is no shell variable name (`ProgramFiles(x86)`)
 * is left out: core refuses it there.
 */
const BUILTIN_PASS_THROUGH = TURBO_BUILTIN_PASS_THROUGH.filter(
  (e) => SHELL_NAME.test(e) || VX_PATTERN.test(e),
)

/** A gap's message: a pattern core cannot take, or a literal it cannot key. */
const envGap = (field: string, entry: string, literal: string | null): string =>
  literal === null
    ? `${field} ${JSON.stringify(entry)}: a vx env pattern is letters, digits, _ and * — list ` +
      'the names instead'
    : `${field} ${JSON.stringify(entry)}: Turbo reads this as the one variable ` +
      `${JSON.stringify(literal)} (only \`*\` is a wildcard), a name vx cannot key — dropped`

/** `joinEnv`'s gap: an exclusion that would take a name back from the other list too. */
const joinGap = (field: string, entry: string, name: string): string =>
  `${field} ${JSON.stringify(entry)}: another Turbo list gives this task ${JSON.stringify(name)}, ` +
  `which the exclusion would take back too — dropped, so the task gets every name ` +
  `${JSON.stringify(entry.slice(1))} matches`

const KNOWN_TASK_KEYS = new Set([
  'dependsOn',
  'with',
  'inputs',
  'outputs',
  'env',
  'passThroughEnv',
  'cache',
  'persistent',
  'interactive',
  'extends',
  'outputLogs',
  // `outputLogs` as Turbo 1 spells it (renamed in 2.0; 1.13 still reads it).
  'outputMode',
  'dotEnv',
  'command',
  'description',
  // `turbo watch` restarts a persistent task only when it says so; `vx
  // watch` keeps it up and restarts it only when its config changes or it
  // dies, so either value maps to nothing.
  'interruptible',
  // Turbo 2.11.6 selects a task by them (`--filter tag:`); a vx tag belongs
  // to a project, so only the package-level `tags` map (`packageTags`).
  'tags',
  // Turbo parses it for external CI tooling and acts on nothing.
  'experimentalCI',
])

// Turbo's per-task `outputLogs` against vx's per-run `--output-logs`.
// `new-only` — frames for the tasks that ran, a one-liner per cache hit —
// is what vx's default flow already does, so the most common value in
// the wild (every Vercel template) maps to nothing and warns about
// nothing. The other values have no per-task knob in vx; the todo names
// the run flag that carries them.
const OUTPUT_LOGS_DEFAULT = 'new-only'
const OUTPUT_LOGS_RUN_FLAG = new Set(['full', 'hash-only', 'errors-only', 'none'])

/** The three global fields of turbo.json a task may draw on. */
export type TurboGlobal = 'inputs' | 'env' | 'pass'

export interface TurboMappedTask {
  name: string
  /** What did not map, in the words the migration report prints. */
  todos: string[]
  /** TaskConfig-shaped, with whatever `splice` put in its arrays; null when the
   *  target has no vx representation (the todos say why). */
  task: Record<string, unknown> | null
  /** Which globals `task` draws on — the renderer imports exactly these. */
  uses: ReadonlySet<TurboGlobal>
}

export interface TurboMappedProject {
  name: string
  dir: string
  /** The package's turbo.json `tags`, its vx project tags. */
  tags?: string[]
  tasks: TurboMappedTask[]
}

export interface TurboMapping {
  projects: TurboMappedProject[]
  /** Report lines about what the workspace holds that vx has no place for. */
  notes: string[]
  globals: { inputs: string[]; env: string[]; pass: string[] }
  /** Under `ownOnly`: the global fields turbo.json writes, none of which a task carries. */
  dropped: string[]
}

export interface MapTurboOptions {
  /**
   * What a task's array holds for one global field: the plugin's are the
   * values themselves; a splice may hold an expression instead, which the
   * mapper reads as those values. Called only for a global that is non-empty.
   */
  splice(kind: TurboGlobal, values: readonly string[]): readonly unknown[]
  /**
   * Each task keeps only what its own entry declares (`bunx @vzn/vx-migrate`):
   * turbo.json's global block and Turbo's implicit hash inputs (the root's
   * dependencies and `engines`, its default env) stay out, and `dropped`
   * names the global fields the file writes. Absent (`turbo()`), every task
   * carries them.
   */
  ownOnly?: boolean
  /** The TODO attached to a persistent task, in the consumer's words. */
  persistentTodo: string
  /**
   * A task's `npm_package_name` / `npm_package_version`: `bunx @vzn/vx-migrate` reads
   * them from the manifest it imports (`{ raw: 'pkg.version' }`), so a bump
   * reaches them; absent, the values themselves.
   */
  manifestField?(path: string, text?: boolean): unknown
  /**
   * A written config's: the `$npm_*` a package's own files read
   * (`npmVarsReadIn`), defined as if its scripts named them. The live
   * plugin defines them for every script.
   */
  filesRead?(dir: string): ReadonlySet<string>
  /**
   * The mapping runs where the tasks will (`turbo()`), writing no file.
   * Absent, `bunx @vzn/vx-migrate` writes the configs.
   */
  live?: boolean
  /** `TURBO_ENV_MODE`, when the mapping runs where the tasks will: above turbo.json's, as in Turbo. */
  envMode?: string
  /**
   * What git tracks under a root-relative package directory: a
   * wildcard-first output of a kind it has none of (`*.xml`, `dist` at any depth)
   * stays cached. Absent, every wildcard-first output runs uncached.
   */
  tracked?: (rel: string) => TrackedKinds
  /**
   * The config file name a root-relative package's mapped tasks live beside
   * (null: none), which core holds an output to. Absent, every spelling.
   */
  ownConfig?: (rel: string) => string | null
  /**
   * The `.tsbuildinfo` files a root-relative package's command writes,
   * relative to the package (`tscBuildInfo`). Absent, none.
   */
  buildInfo?: (rel: string, command: string) => readonly string[]
  /**
   * The buildinfo and outDir a root-relative package's own tsconfig.json
   * keeps, relative to the package (`ownBuildInfo`). Absent, none.
   */
  ownBuildInfo?: (rel: string) => { info: string; outDir: string } | null
  /**
   * The TODO for a root-relative package's `command` whose `tsc -b` builds
   * a package it does not depend on (`undeclaredTscTodo`). Absent, none.
   */
  tscReach?: (rel: string, command: string) => string | null
}

/**
 * X for a Turbo glob `X/**` whose X has a wildcard, else null. Turbo's
 * trailing `/**` matches zero segments too (doublestar v4: `**` is zero or
 * more path segments, so `*\/**` matches `tsconfig.tsbuildinfo` at the
 * package root); vx's matches only below X, and medusa's `*\/**` build lost
 * its root `tsconfig.tsbuildinfo` on a restore. A literal X is left as is:
 * it names the output directory, which `X/**` already covers.
 */
function zeroSegments(glob: string): string | null {
  if (!glob.endsWith('/**')) return null
  const head = glob.slice(0, -'/**'.length)
  // An escaped character (`literalGlob`'s `g\{1\}`) is no wildcard.
  return head === '' || isLiteralPattern(head.replace(/\\./g, '_')) ? null : head
}

/**
 * A glob with its `.` and `..` segments collapsed, as Turbo cleans the path
 * before it walks (turborepo-globwalk's `collapse_path`): `src/../../shared/**`
 * is `../shared/**`, `./src/**` is `src/**`. A `$TURBO_ROOT$/` prefix is
 * the root, not a segment.
 */
function collapseDots(glob: string): string {
  if (glob.startsWith('$TURBO_ROOT$/'))
    return '$TURBO_ROOT$/' + collapseDots(glob.slice('$TURBO_ROOT$/'.length))
  return path.posix.normalize(glob)
}

/**
 * A root-relative glob as `inputs.workspaceFiles` takes it: the root itself
 * (`$TURBO_ROOT$/`, which Turbo reads as every file) as every file, null when
 * it leaves the workspace (Turbo matches nothing there). Written as `.` or
 * `../x`, core refused the config and every task in the project with it.
 */
function rootGlob(glob: string): string | null {
  const n = path.posix.normalize(glob)
  if (n === '.' || n === './') return '**/*'
  return n === '..' || n.startsWith('../') ? null : n
}

/**
 * `globalDependencies`' file globs (a Turbo 1 `$NAME` is an env var) as
 * `inputs.workspaceFiles` takes them. Turbo reads `.` as every file and
 * matches nothing at `!` or outside the workspace, where core refused the
 * entry and with it every task.
 */
function globalDepGlobs(deps: readonly string[], notes: string[]): string[] {
  const out: string[] = []
  for (const d of deps) {
    if (envDependency(d) !== null) continue
    const g = turboGlobstar(d)
    const neg = g.startsWith('!') ? '!' : ''
    const body = g.slice(neg.length)
    // Turbo 2 refuses any other `$` entry (`$TURBO_ROOT$/x`, `$TURBO_DEFAULT$`);
    // after a `!` it is a literal path, which matches nothing.
    if (body.startsWith('$') && neg === '')
      throw new UserError(
        `turbo.json: globalDependencies holds ${JSON.stringify(d)}: Turbo refuses a "$" entry there — its paths are root-relative already`,
      )
    const r = body === '' || body.startsWith('$') ? null : rootGlob(body)
    if (r === null)
      notes.push(
        `globalDependencies ${JSON.stringify(d)} matches no workspace file in Turbo — dropped`,
      )
    else out.push(neg + r)
  }
  return out
}

/** `""`, `.` or `./`, the package directory itself, as `all`; any other glob as is. */
function selfDir(glob: string, all: string): string {
  return glob === '.' || glob === './' ? all : glob
}

/** Outputs Turbo reads as every file in the package (checked on turbo 2.11.10). */
const WHOLE_PACKAGE = new Set(['.', './', '**', '**/*', '**/**'])

/** A glob, `!` or not, and the X its `X/**` also matches in Turbo (`zeroSegments`). */
function withZeroSegments(glob: string): string[] {
  const neg = glob.startsWith('!') ? '!' : ''
  const head = zeroSegments(glob.slice(neg.length))
  return head === null ? [glob] : [glob, neg + head]
}

/** Does a positive glob of `globs` take `rel`, and no `!` give it back? */
function covers(globs: readonly string[], rel: string): boolean {
  const hit = (g: string) => new Bun.Glob(g).match(rel)
  return (
    globs.some((g) => !g.startsWith('!') && hit(g)) &&
    !globs.some((g) => g.startsWith('!') && hit(g.slice(1)))
  )
}

/**
 * Turbo reads `**` glued to text as the deep glob: `**x` as `**\/*x`, `x**`
 * as `x*\/**` (vercel/turborepo#5431). Core refuses the glued spelling, so
 * copied verbatim it failed the load.
 */
const turboGlobstar = (glob: string): string =>
  glob.replace(/\*\*([^*/]+)/g, '**/*$1').replace(/(?!^!)([^*/]+)\*\*/g, '$1*/**')

/** No glob syntax: one path. */
const isLiteral = (glob: string): boolean => !/[*?[\]{}()!]/.test(glob)

async function readTurboJson(file: string, root: string): Promise<TurboJson> {
  const text = await Bun.file(file).text()
  let parsed: unknown
  try {
    // turbo.json allows comments + trailing commas.
    parsed = Bun.JSONC.parse(text) ?? {}
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new UserError(`failed to parse ${relPosix(root, file)}: ${msg}`)
  }
  checkTurboShape(parsed, relPosix(root, file))
  return parsed as TurboJson
}

const TOP_LISTS = [
  'globalDependencies',
  'globalEnv',
  'globalPassThroughEnv',
  'globalDotEnv',
  'extends',
  'tags',
]
const GLOBAL_LISTS = ['inputs', 'env', 'passThroughEnv']
const TASK_LISTS = ['dependsOn', 'outputs', 'env', 'passThroughEnv', 'with', 'dotEnv']
const TASK_FLAGS = ['cache', 'persistent', 'interactive', 'interruptible']
const ENV_LISTS = new Set(['globalEnv', 'globalPassThroughEnv', 'env', 'passThroughEnv'])

/**
 * The shape of every field the mapper reads, refused by name. A number where
 * turbo.json holds a list reached the mapper's loops: `"dependsOn": true`
 * printed `TypeError: true is not iterable` with its stack from `bunx
 * @vzn/vx-migrate` (fuzzed). Turbo refuses the same file.
 */
function checkTurboShape(cfg: unknown, label: string): void {
  const refuse = (at: string, what: string): never => {
    throw new UserError(`${label}: ${at} must be ${what}`)
  }
  const list = (v: unknown, at: string): void => {
    if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== 'string')))
      refuse(at, 'an array of strings')
  }
  // Turbo refuses `$NAME` in an env list (`InvalidEnvPrefix`), its own
  // `$TURBO_EXTENDS$` aside; mapped, core keyed a variable literally
  // named `$NAME`, which is never set.
  const envList = (v: unknown, at: string): void => {
    list(v, at)
    const bad = (v as string[] | undefined)?.find(
      (x) => x.startsWith('$') && x !== '$TURBO_EXTENDS$',
    )
    if (bad !== undefined)
      throw new UserError(
        `${label}: ${at} holds ${JSON.stringify(bad)}: Turbo refuses a "$" before an env name — write ${JSON.stringify(bad.slice(1))}`,
      )
  }
  // Turbo refuses an absolute glob (`AbsolutePathInConfig`), read past its
  // `!` and `$TURBO_ROOT$/`; mapped, core refused it naming the project,
  // as if its own config held it.
  const paths = (v: unknown, at: string): void => {
    for (const x of Array.isArray(v) ? v : []) {
      const globs: unknown[] = isRecord(x) && Array.isArray(x['globs']) ? x['globs'] : [x]
      for (const g of globs) {
        if (typeof g !== 'string') continue
        const bare = g.replace(/^!/, '').replace(/^\$TURBO_ROOT\$\//, '')
        if (path.isAbsolute(bare))
          throw new UserError(
            `${label}: ${at} holds ${JSON.stringify(g)}: Turbo refuses an absolute path — name it relative to the package, or to the root with $TURBO_ROOT$/`,
          )
      }
    }
  }
  if (!isRecord(cfg)) refuse('the file', 'a JSON object')
  const c = cfg as Record<string, unknown>
  for (const k of TOP_LISTS) (ENV_LISTS.has(k) ? envList : list)(c[k], k)
  paths(c['globalDependencies'], 'globalDependencies')
  if (c['global'] !== undefined) {
    if (!isRecord(c['global'])) refuse('global', 'an object')
    for (const k of GLOBAL_LISTS)
      (ENV_LISTS.has(k) ? envList : list)(
        (c['global'] as Record<string, unknown>)[k],
        `global.${k}`,
      )
    paths((c['global'] as Record<string, unknown>)['inputs'], 'global.inputs')
  }
  for (const field of ['tasks', 'pipeline']) {
    const tasks = c[field]
    if (tasks === undefined) continue
    if (!isRecord(tasks)) refuse(field, 'an object of tasks')
    for (const [name, def] of Object.entries(tasks as Record<string, unknown>)) {
      const at = `${field}.${JSON.stringify(name)}`
      if (!isRecord(def)) refuse(at, 'an object')
      const d = def as Record<string, unknown>
      for (const k of TASK_LISTS) (ENV_LISTS.has(k) ? envList : list)(d[k], `${at}.${k}`)
      // Turbo 2.11 adds `{ mode, globs, withDefaults }` entries (`flatInputs`).
      const inputs = d['inputs']
      if (
        inputs !== undefined &&
        (!Array.isArray(inputs) || inputs.some((x) => typeof x !== 'string' && !isRecord(x)))
      )
        refuse(`${at}.inputs`, 'an array of globs')
      paths(inputs, `${at}.inputs`)
      paths(d['outputs'], `${at}.outputs`)
      for (const k of TASK_FLAGS)
        if (d[k] !== undefined && typeof d[k] !== 'boolean') refuse(`${at}.${k}`, 'true or false')
      for (const k of ['outputLogs', 'outputMode'])
        if (d[k] !== undefined && typeof d[k] !== 'string') refuse(`${at}.${k}`, 'a string')
    }
  }
}

/**
 * A package's top-level turbo.json `tags`, which Turbo 2.11.6's `--filter
 * tag:<label>` selects every task of the package by, as vx's `tag:` does a
 * project's. Its own file only: Turbo inherits no package tag, and the
 * root's label the root package. Blank ones dropped, as vx refuses them.
 */
function packageTags(cfg: TurboJson | undefined): string[] {
  return [...new Set((cfg?.tags ?? []).filter((t) => t.trim() !== ''))]
}

function tasksOf(cfg: TurboJson): Record<string, TurboTask> {
  return cfg.tasks ?? cfg.pipeline ?? {}
}

/** A turbo.json's own task `key`: a plain index reads `constructor` off Object. */
function taskAt(tasks: Record<string, TurboTask>, key: string): TurboTask | undefined {
  return Object.hasOwn(tasks, key) ? tasks[key] : undefined
}

function declares(meta: PackageMeta, dependency: string): boolean {
  const pj = meta.packageJson as unknown as Record<string, unknown>
  // Turbo counts every kind but a peer in a monorepo.
  return ['dependencies', 'devDependencies', 'optionalDependencies'].some((field) => {
    const deps = pj[field]
    return typeof deps === 'object' && deps !== null && Object.hasOwn(deps, dependency)
  })
}

/** Every name `declares` answers yes to. */
function declaredNames(meta: PackageMeta): string[] {
  const pj = meta.packageJson as unknown as Record<string, unknown>
  return ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((field) => {
    const deps = pj[field]
    return typeof deps === 'object' && deps !== null ? Object.keys(deps) : []
  })
}

/** What a task's `outputs` name, for the checks a task that runs uncached still takes part in. */
function turboWrites(outputs: readonly string[]): { files: string[]; workspaceFiles: string[] } {
  const files: string[] = []
  const workspaceFiles: string[] = []
  for (const raw of outputs) {
    const mapped = minimatchToVx(turboGlobstar(raw), raw.startsWith('!'))
    if (mapped === null) continue
    const neg = mapped.startsWith('!') ? '!' : ''
    const g = collapseDots(mapped.slice(neg.length))
    const root = '$TURBO_ROOT$/'
    if (g.startsWith(root)) workspaceFiles.push(neg + g.slice(root.length))
    else files.push(neg + (WHOLE_PACKAGE.has(g) ? '**' : g))
  }
  return { files, workspaceFiles }
}

/** A script value that can become `exec.command` verbatim. */
function usableScript(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function describeScript(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return 'an empty string'
  if (Array.isArray(value)) return 'an array'
  return `a ${typeof value}`
}

/**
 * Turbo 2.11's task `command` (`futureFlags.experimentalTaskCommand`),
 * which Turbo holds authoritative over the package's script: an argv runs
 * where the package has no script, and `null` or `[]` never runs, even
 * where it has one. A per-toolchain map (`{ "javascript": [...] }`)
 * applies its `javascript` entry (`typescript` is Turbo's alias for it)
 * to a JS package, and without one the script runs as before. Reported
 * as having no vx form, the key was dropped: on turborepo itself four
 * tasks with no script were missing, and the edges to them with them
 * (`docs#build` ran before the schema it copies).
 *
 * `undefined`: the script decides. `null`: no command. A string: the
 * argv as one sh line, each word quoted, run from the package dir as
 * Turbo runs it, with no `pre`/`post` hooks (it is not a script).
 */
function commandOverride(def: TurboTask | undefined): string | null | undefined {
  if (def === undefined || !Object.hasOwn(def, 'command')) return undefined
  const raw = def['command']
  if (raw === null) return null
  const map = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
  const argv = map
    ? ((raw as Record<string, unknown>)['javascript'] ??
      (raw as Record<string, unknown>)['typescript'])
    : raw
  if (!isArgv(argv)) return undefined
  return argv.length === 0 ? null : argv.map(shellQuote).join(' ')
}

function isArgv(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((w) => typeof w === 'string')
}

/** A `command` Turbo would refuse: neither an argv, `null`, nor a toolchain map of them. */
function badCommand(def: TurboTask): boolean {
  if (!Object.hasOwn(def, 'command')) return false
  const raw = def['command']
  if (raw === null || isArgv(raw)) return false
  if (typeof raw !== 'object' || Array.isArray(raw)) return true
  return Object.values(raw as Record<string, unknown>).some((v) => !isArgv(v))
}

/** Declared task names for a package: plain root keys, `pkg#name` keys
 * for this package, and per-package turbo.json keys — in that order. */

/**
 * A package's turbo.json files, root first and its own last, as Turbo's
 * `turbo_json_chain` orders them: a package config may extend another
 * package's (`"extends": ["//", "shared"]`, read by Turbo 2.11, refused by 2.5), and read as
 * root-plus-own the shared file's tasks and fields were gone (a task it
 * adds not emitted, an `inputs` it widens not keyed: a stale hit).
 */
function turboChain(pkgName: string, files: ReadonlyMap<string, TurboJson>): TurboJson[] {
  const out: TurboJson[] = []
  const seen = new Set<string>()
  const stack: { name: string; path: string[]; required: boolean }[] = [
    { name: pkgName, path: [], required: false },
  ]
  while (stack.length > 0) {
    const { name, path, required } = stack.pop()!
    if (path.includes(name)) {
      throw new UserError(`turbo.json extends form a cycle: ${[...path, name].join(' → ')}`)
    }
    if (seen.has(name)) continue
    const cfg = files.get(name)
    if (cfg === undefined) {
      if (required) {
        throw new UserError(`turbo.json of ${path.at(-1)} extends ${name}, which has no turbo.json`)
      }
      // Only the package's own file can be missing unrequired: read as the root's.
      stack.push({ name: ROOT, path, required: false })
      continue
    }
    out.push(cfg)
    seen.add(name)
    if (name === ROOT) continue
    for (const parent of parentsOf(cfg)) {
      stack.push({ name: parent, path: [...path, name], required: true })
    }
  }
  return out.reverse()
}

/** A package config's `extends`; Turbo refuses one that names none, read here as the root's. */
function parentsOf(cfg: TurboJson): string[] {
  return Array.isArray(cfg.extends) && cfg.extends.length > 0 ? cfg.extends : [ROOT]
}

/**
 * Whether `name` is a task of `pkgName`, as Turbo's
 * `has_task_definition_in_run` decides: the package's own entry, else the
 * first parent in `extends` order that has one; an `extends: false` with
 * nothing else is the opt-out, and it holds for every package below it.
 */
function taskDefined(
  pkgName: string,
  name: string,
  files: ReadonlyMap<string, TurboJson>,
  at: string = pkgName,
  seen: Set<string> = new Set(),
): 'found' | 'excluded' | 'none' {
  if (seen.has(at)) return 'none'
  seen.add(at)
  const cfg = files.get(at)
  if (cfg === undefined) return at === ROOT ? 'none' : taskDefined(pkgName, name, files, ROOT, seen)
  const tasks = tasksOf(cfg)
  const def = taskAt(tasks, `${pkgName}#${name}`) ?? taskAt(tasks, name)
  if (def !== undefined) return optedOut(def) ? 'excluded' : 'found'
  if (at === ROOT) return 'none'
  for (const parent of parentsOf(cfg)) {
    const r = taskDefined(pkgName, name, files, parent, seen)
    if (r !== 'none') return r
  }
  return 'none'
}

/** One file's task names in order: those for every package, and each package's own `pkg#task`. */
interface FileNames {
  any: { at: number; name: string }[]
  byPackage: Map<string, { at: number; name: string }[]>
}
const fileNames = new WeakMap<object, FileNames>()

function namesIn(cfg: TurboJson): FileNames {
  let out = fileNames.get(cfg)
  if (out === undefined) {
    out = { any: [], byPackage: new Map() }
    for (const [at, key] of Object.keys(tasksOf(cfg)).entries()) {
      const hash = key.indexOf('#')
      if (hash === -1) {
        out.any.push({ at, name: key })
        continue
      }
      const entry = { at, name: key.slice(hash + 1) }
      const own = out.byPackage.get(key.slice(0, hash))
      if (own === undefined) out.byPackage.set(key.slice(0, hash), [entry])
      else own.push(entry)
    }
    fileNames.set(cfg, out)
  }
  return out
}

/** Every task `pkgName` has, in the order its files name them. */
function taskNamesFor(
  pkgName: string,
  chain: readonly TurboJson[],
  files: ReadonlyMap<string, TurboJson>,
): string[] {
  const names = new Set<string>()
  for (const cfg of chain) {
    const { any, byPackage } = namesIn(cfg)
    const own = byPackage.get(pkgName)
    const all = own === undefined ? any : [...any, ...own].sort((a, b) => a.at - b.at)
    for (const { name } of all) names.add(name)
  }
  return [...names].filter((n) => taskDefined(pkgName, n, files) === 'found')
}

/**
 * The task's definition along the chain, as Turbo's
 * `resolve_task_definitions_from_chain` folds it: the root's (a root `pkg#task`
 * REPLACES `task` for that package, as Turbo's `TurboJson::task` looks it up:
 * merged field by field, the generic task's `inputs` narrowed a `pkg#task` that
 * names none and an edit outside them was a stale hit), then each later file's
 * overlaid on it. The file nearest the package that says `extends: false`
 * starts afresh: its own fields, if any, then the files after it.
 */
function definitionOf(pkgName: string, name: string, chain: readonly TurboJson[]): TurboTask {
  const defs = chain.map((cfg, i) => {
    const tasks = tasksOf(cfg)
    return i === 0
      ? (taskAt(tasks, `${pkgName}#${name}`) ?? taskAt(tasks, name))
      : taskAt(tasks, name)
  })
  let from = 0
  for (let i = defs.length - 1; i > 0; i--) {
    if (defs[i]?.['extends'] === false) {
      from = i
      break
    }
  }
  let def: TurboTask = {}
  let fromDeps: DependencyOutputs | null = null
  for (const d of defs.slice(from)) {
    if (d === undefined) continue
    const own: TurboTask = { ...d }
    delete own['extends']
    if (Array.isArray(own.inputs)) {
      const found = dependencyOutputsOf(own.inputs)
      if (found !== null || !own.inputs.includes(TURBO_EXTENDS)) fromDeps = found
      own.inputs = flatInputs(own.inputs)
    }
    def = withOverlay(def, own)
  }
  if (fromDeps !== null) dependencyOutputs.set(def, fromDeps)
  return def
}

/** `def` with its inputs' existing bracketed paths read literally (`existingBracketsLiteral`). */
function routeInputs(def: TurboTask, dir: string, root: string): TurboTask {
  if (Array.isArray(def.inputs))
    def.inputs = def.inputs.map((i) => {
      if (typeof i !== 'string') return i
      const neg = i.startsWith('!') ? '!' : ''
      const body = i.slice(neg.length)
      return body.startsWith('$TURBO_ROOT$/')
        ? `${neg}$TURBO_ROOT$/${existingBracketsLiteral(body.slice(13), root)}`
        : existingBracketsLiteral(i, dir)
    })
  return def
}

/** A task's `{ mode: "dependencyOutputs" }` input: the producers it names, and which of their files. */
interface DependencyOutputs {
  from: readonly string[] | null
  globs: readonly string[]
}

/** Held beside a resolved definition, out of the keys the unknown-key check reads. */
const dependencyOutputs = new WeakMap<TurboTask, DependencyOutputs>()

function dependencyOutputsOf(inputs: readonly unknown[]): DependencyOutputs | null {
  for (const i of inputs) {
    if (i === null || typeof i !== 'object') continue
    const { mode, from, globs } = i as { mode?: unknown; from?: unknown; globs?: unknown }
    if (mode !== 'dependencyOutputs') continue
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : []
    return { from: Array.isArray(from) ? strings(from) : null, globs: strings(globs) }
  }
  return null
}

/**
 * Turbo 2.11's structured inputs as the strings they stand for: a
 * `startup` or `jit` entry is its globs (and every file with
 * `withDefaults`), keyed as the other inputs are (vx has no separate
 * just-in-time pass). `dependencyOutputs` is nothing: vx folds each
 * dependency's key instead (its outputs follow from it). Read as strings,
 * an object crashed the plugin and failed the whole run.
 *
 * Turbo hashes the startup and jit lists apart, each `!` taking back only
 * its own list's files; vx's one list subtracts every `!` from every
 * glob. Turbo's own example (`"!src/generated/**"` beside a jit
 * `src/generated/**`) then keyed no generated file, and a changed codegen
 * replayed the old build. A `!` that can reach the other list's globs is
 * dropped: the key reads more, never less.
 */
function flatInputs(inputs: readonly unknown[]): string[] {
  const lists = new Map<'startup' | 'jit', string[]>([
    ['startup', []],
    ['jit', []],
  ])
  for (const i of inputs) {
    if (typeof i === 'string') {
      lists.get('startup')!.push(i)
      continue
    }
    if (i === null || typeof i !== 'object') continue
    const { mode, globs, withDefaults } = i as {
      mode?: unknown
      globs?: unknown
      withDefaults?: unknown
    }
    if (mode !== 'startup' && mode !== 'jit') continue
    lists
      .get(mode)!
      .push(
        ...(withDefaults === true ? ['$TURBO_DEFAULT$'] : []),
        ...(Array.isArray(globs) ? globs.filter((g): g is string => typeof g === 'string') : []),
      )
  }
  const startup = lists.get('startup')!
  const jit = lists.get('jit')!
  if (jit.length === 0) return startup
  const reaches = (neg: string, other: readonly string[]): boolean =>
    other.some((g) => !g.startsWith('!') && globsMeet(neg.slice(1), g))
  return [
    ...startup.filter((g) => !g.startsWith('!') || !reaches(g, jit)),
    ...jit.filter((g) => !g.startsWith('!') || !reaches(g, startup)),
  ]
}

/** Can two globs match one path? Their literal leading segments say no only when they part. */
function globsMeet(a: string, b: string): boolean {
  const literal = (g: string): string[] => {
    if (g === '$TURBO_DEFAULT$') return []
    const segs = g.split('/').filter((s) => s !== '' && s !== '.')
    if (segs.includes('..')) return []
    const at = segs.findIndex((s) => /[*?[\]{}!(]/.test(s))
    return at === -1 ? segs : segs.slice(0, at)
  }
  const x = literal(a)
  const y = literal(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return false
  return true
}

/**
 * A glob naming `.env` files: its last segment starts with `.env` or ends
 * with it, the shapes Turbo's docs and create-turbo write (`.env*`,
 * `**\/.env.*local`, `.env.local`).
 */
function isDotenvGlob(glob: string): boolean {
  const last = glob.slice(glob.lastIndexOf('/') + 1)
  return last.startsWith('.env') || last.endsWith('.env')
}

/** Turbo 1's env dependency, `$NAME`, as the name; null for anything else, `$TURBO_…$` tokens included. */
function envDependency(entry: string): string | null {
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(entry)
  return m === null ? null : m[1]!
}

/**
 * A package overlay on the task it inherits. A field the overlay sets replaces
 * the inherited one, except an array holding `$TURBO_EXTENDS$` (Turbo 2.5+):
 * that is the inherited list plus the overlay's other entries. Spread whole,
 * the token stayed as a literal input glob and env name and the root's
 * `inputs`, `env` and `dependsOn` were gone, so a source edit was a hit.
 */
function withOverlay(inherited: TurboTask, overlay: TurboTask | undefined): TurboTask {
  if (overlay === undefined) return inherited
  const out: Record<string, unknown> = { ...inherited, ...overlay }
  for (const [field, value] of Object.entries(overlay)) {
    if (!Array.isArray(value) || !value.includes(TURBO_EXTENDS)) continue
    let base = (inherited as Record<string, unknown>)[field]
    // No inherited `inputs`, or none listed, is Turbo's default, every package
    // file: appended to nothing, a `src` edit replayed the old build (#14902).
    if (field === 'inputs' && (!Array.isArray(base) || base.length === 0))
      base = ['$TURBO_DEFAULT$']
    out[field] = [...(Array.isArray(base) ? base : []), ...value.filter((v) => v !== TURBO_EXTENDS)]
  }
  return out as TurboTask
}

const TURBO_EXTENDS = '$TURBO_EXTENDS$'

/**
 * A per-package `{ "extends": false }` with nothing else is Turbo's opt-out:
 * the package's script exists, the root defines the task, and Turbo 2.9 runs
 * nothing for it (n8n's `@n8n/storybook` on `build` and `test`; probed with
 * `--dry=json`). With any other key the task runs on those keys alone, the root
 * definition not inherited.
 */
function optedOut(def: TurboTask | undefined): boolean {
  return def?.['extends'] === false && Object.keys(def).length === 1
}

/**
 * Turbo 2.11's `global` block (`futureFlags.globalConfiguration`) in the
 * top-level fields it replaces, as Turbo's `resolve_global_config` moves
 * them. Unread, its `inputs` and `env` keyed nothing: an edit to a global
 * file was a hit everywhere.
 */
function withGlobal(cfg: TurboJson): TurboJson {
  const g = cfg.global
  if (g === undefined || g === null || typeof g !== 'object') return cfg
  const { globalDependencies: _d, globalEnv: _e, globalPassThroughEnv: _p, ...rest } = cfg
  return {
    ...rest,
    ...(g.inputs === undefined ? {} : { globalDependencies: g.inputs }),
    ...(g.env === undefined ? {} : { globalEnv: g.env }),
    ...(g.passThroughEnv === undefined ? {} : { globalPassThroughEnv: g.passThroughEnv }),
  }
}

/**
 * The packages the workspace root depends on, transitively, as root-relative
 * `<dir>/**` globs: Turbo hashes their files into its global hash
 * (`root_internal_package_dependencies_paths`), so an edit to one re-keys
 * every task. with-nestjs's root dev-depends on `@repo/eslint-config`, and
 * `api#lint` (`lint: {}`, no edge) lints with it; unread, an edit to the
 * shared rules replayed every lint from the cache.
 */
function rootDependencyGlobs(
  root: string,
  rootPkg: PackageMeta['packageJson'],
  metas: readonly PackageMeta[],
): string[] {
  const byName = new Map(metas.map((m) => [m.name, m]))
  const depsOf = (pkg: PackageMeta['packageJson']): string[] =>
    (['dependencies', 'devDependencies', 'optionalDependencies'] as const).flatMap((f) => {
      const d: unknown = pkg[f]
      return d !== null && typeof d === 'object' ? Object.keys(d) : []
    })
  const seen = new Set<string>()
  const queue = depsOf(rootPkg)
  while (queue.length > 0) {
    const name = queue.pop()!
    const meta = byName.get(name)
    if (meta === undefined || seen.has(name)) continue
    seen.add(name)
    queue.push(...depsOf(meta.packageJson))
  }
  const out: string[] = []
  for (const name of seen) {
    const rel = relPosix(root, byName.get(name)!.dir)
    if (rel !== '' && rel !== '.') out.push(`${literalGlob(rel)}/**`)
  }
  return out.sort()
}

/** The root's manifest; `{}` when it is missing or no object. */
async function rootPackageJson(root: string): Promise<PackageMeta['packageJson']> {
  const pkg = (await Bun.file(path.join(root, 'package.json'))
    .json()
    .catch(() => null)) as unknown
  return (pkg !== null && typeof pkg === 'object' ? pkg : {}) as PackageMeta['packageJson']
}

/**
 * `turboConfigFile`, refusing a directory that holds both files as Turbo
 * does (vercel/turborepo#10083): `turbo.json` shadowed the `.jsonc` beside
 * it in silence, so an edit there keyed and ran nothing.
 */
async function onlyConfigFile(dir: string, root: string): Promise<string | null> {
  const file = await turboConfigFile(dir)
  if (file?.endsWith('.json') === true && (await Bun.file(`${file}c`).exists())) {
    const where = dir === root ? 'the workspace root' : relPosix(root, dir)
    throw new UserError(
      `${where} holds both turbo.json and turbo.jsonc: Turbo refuses this — remove one`,
    )
  }
  return file
}

export async function mapTurboWorkspace(
  root: string,
  metas: readonly PackageMeta[],
  opts: MapTurboOptions,
): Promise<TurboMapping> {
  // A workspace with no Turbo config answered with a bare ENOENT and a stack:
  // turbo() declared in the wrong repo, or its file removed.
  const rootFile = await onlyConfigFile(root, root)
  // Turbo reads its root config from the file TURBO_ROOT_TURBO_JSON names,
  // against the cwd (vercel/turborepo#9087); reading the root's in its
  // place ran another task graph than `turbo run`.
  const named = Bun.env['TURBO_ROOT_TURBO_JSON']
  if (named && (rootFile === null || path.resolve(named) !== rootFile)) {
    throw new UserError(
      `TURBO_ROOT_TURBO_JSON names ${path.resolve(named)}: turbo() reads only the workspace root's turbo.json or turbo.jsonc — unset it, or move that config to the root`,
    )
  }
  if (rootFile === null) {
    throw new UserError(
      `no turbo.json or turbo.jsonc at the workspace root (${root}): turbo() maps a Turbo repo's config — add one, or remove turbo() from .vx/workspace.ts`,
    )
  }
  const rootCfg = withGlobal(await readTurboJson(rootFile, root))
  const metaNamed = new Map(metas.map((m) => [m.name, m]))
  const place = new Map(metas.map((m, i) => [m, i]))
  /** The members `meta` depends on (`declares`), in the workspace's order. */
  const declaredMetas = (meta: PackageMeta): PackageMeta[] =>
    [...new Set(declaredNames(meta))]
      .flatMap((d) => metaNamed.get(d) ?? [])
      .sort((a, b) => place.get(a)! - place.get(b)!)
  const pnp = yarnPnp(root)
  const hookMemo = new Map<string, Owner>()
  const rootTasks = tasksOf(rootCfg)

  // Turbo 1 lists an env var as `$NAME` among `globalDependencies` (and a
  // task's `dependsOn`); read as a file it was a glob that matched nothing, and
  // the var re-keyed nothing.
  const globalDeps = (rootCfg.globalDependencies ?? []).map((g) =>
    typeof g === 'string' ? existingBracketsLiteral(g, root) : g,
  )
  const notes: string[] = []
  // `interruptible: true` maps to nothing (KNOWN_TASK_KEYS): a written
  // config names it; `turbo()` at `vx lock` stays quiet, as it acts the same.
  const interruptible: string[] = []
  // Loose mode hands every task the whole environment; vx's is isolated,
  // so a task that reads an undeclared variable ran without it, and said
  // nothing (a build baking a URL from the env built without one).
  const envMode = opts.envMode || (rootCfg.global?.envMode ?? rootCfg.envMode)
  if (envMode === 'loose') {
    notes.push(
      'envMode "loose": Turbo passes every environment variable to every task; vx passes only ' +
        'the declared ones — list what each task reads in exec.env.passThrough (or inputs.env)',
    )
  } else if (
    !envMode &&
    rootCfg.tasks === undefined &&
    rootCfg.pipeline !== undefined &&
    !('globalPassThroughEnv' in rootCfg)
  ) {
    // Turbo 1's default mode, "infer", runs a task loose unless a
    // pass-through list applies to it (probed on 1.13.4: dub's and
    // trigger.dev's every task), so it read variables nobody declared.
    const loose = Object.entries(rootTasks)
      .filter(([, def]) => def?.passThroughEnv === undefined)
      .map(([name]) => name)
    if (loose.length > 0) {
      notes.push(
        `Turbo 1 runs ${loose.join(', ')} in loose env mode (no passThroughEnv, so its "infer" ` +
          'mode passes every environment variable); vx passes only the declared ones — list what ' +
          'each reads in exec.env.passThrough (or inputs.env)',
      )
    }
  }
  // A global list's gaps are said once, a task's own per task.
  const envNames = (field: string, names: readonly string[], more: readonly string[]): string[] => {
    const own = explicitEnv(names, (e, literal) => notes.push(envGap(field, e, literal)))
    return joinEnv(withTaken(own.names, own.taken), more, (e, name) =>
      notes.push(joinGap(field, e, name)),
    )
  }
  // Turbo 1's `globalDotEnv` files are hashed as `globalDependencies` are. A
  // `.env`-shaped one is gitignored as a rule, and a glob over git's files
  // keyed nothing: the workspace probe keys them. It stays named as a file
  // too: a committed one's edit reaches `--affected` only that way.
  const rootMeta = metas.find((m) => path.resolve(m.dir) === path.resolve(root))
  const rootPkg = rootMeta?.packageJson ?? (await rootPackageJson(root))
  const globalFiles = [
    ...globalDepGlobs(globalDeps, notes),
    ...(rootCfg.globalDotEnv ?? []),
    // Turbo 2 added the root's dependencies to its global hash; 1.13.4's
    // leaves them out (trigger.dev: a Prisma migration re-keyed only the
    // packages that depend on the database package).
    ...(rootCfg.tasks === undefined && rootCfg.pipeline !== undefined
      ? []
      : rootDependencyGlobs(root, rootPkg, metas)),
    ...microfrontendsConfigs(root, [root, ...metas.map((m) => m.dir)]).map((c) => c.rel),
  ]
  const rootDotenv = opts.ownOnly ? [] : globalFiles.filter((f) => isDotenvGlob(f))
  const dropped = opts.ownOnly
    ? (['globalDependencies', 'globalDotEnv', 'globalEnv', 'globalPassThroughEnv'] as const)
        .filter((f) => (rootCfg[f]?.length ?? 0) > 0)
        .map((f) => `${f} ${JSON.stringify(rootCfg[f])}`)
    : []
  const globals = opts.ownOnly
    ? { inputs: [], env: [], pass: [] }
    : {
        inputs: globalFiles,
        // Turbo's defaults are in the user's list, so its `!` takes them back.
        env: envNames(
          'globalEnv',
          [...TURBO_DEFAULT_ENV, ...(rootCfg.globalEnv ?? [])],
          globalDeps.flatMap((d) => envDependency(d) ?? []),
        ),
        pass: envNames(
          'globalPassThroughEnv',
          rootCfg.globalPassThroughEnv ?? [],
          BUILTIN_PASS_THROUGH,
        ),
      }

  // A written config passes only what a task lists; Turbo passes its
  // builtin env to every task.
  if (opts.ownOnly)
    notes.push(
      'Turbo passes its builtin env (HOME, CI, PATH, VERCEL_* and the rest) to each task; vx ' +
        'passes the names a task lists — add the ones a task reads to exec.env.passThrough',
    )

  // The workspace root as a project (a `vx.config` there) holds Turbo's
  // `//#task`s (`rootMeta`, above); Turbo runs no plain task in the root
  // package.
  const files = new Map<string, TurboJson>([[ROOT, rootCfg]])
  for (const meta of metas) {
    if (meta === rootMeta) continue
    const file = await onlyConfigFile(meta.dir, root)
    if (file !== null) files.set(meta.name, await readTurboJson(file, root))
  }

  // Every task name a turbo.json holds a key for (`x`, `pkg#x`), opted out
  // or not: a `dependsOn` naming none of them is one Turbo refuses.
  const turboNames = new Set<string>()
  for (const cfg of files.values())
    for (const key of Object.keys(tasksOf(cfg))) turboNames.add(key.slice(key.indexOf('#') + 1))

  const rootTaskNames = Object.keys(rootTasks)
    .filter((k) => k.startsWith(`${ROOT}#`) && !optedOut(rootTasks[k]!))
    .map((k) => k.slice(ROOT.length + 1))
  if (rootMeta === undefined) {
    for (const name of rootTaskNames) {
      notes.push(
        `note: root task ${ROOT}#${name} not migrated — the workspace root is no project; ` +
          'a root package.json name no package holds makes it one',
      )
    }
  }

  // Turbo's single-package mode: a repo with no workspaces runs turbo.json's
  // plain tasks on its root package (its `non-monorepo` example). As a
  // `//#task` holder only, the root planned nothing: "no projects declare".
  const singlePackage = rootMeta !== undefined && metas.length === 1
  const definitions = (meta: PackageMeta) => {
    if (meta === rootMeta && !singlePackage) {
      const defined = new Set(rootTaskNames)
      const defFor = (name: string): TurboTask | undefined =>
        defined.has(name) ? routeInputs(definitionOf(ROOT, name, [rootCfg]), root, root) : undefined
      return { defined, defFor }
    }
    const chain = turboChain(meta.name, files)
    const defined = new Set(taskNamesFor(meta.name, chain, files))
    const defFor = (name: string): TurboTask | undefined =>
      defined.has(name)
        ? routeInputs(definitionOf(meta.name, name, chain), meta.dir, root)
        : undefined
    return { defined, defFor }
  }

  // First pass: which tasks does each package emit? Needed so dependsOn
  // edges can be validated/dropped against the real emitted set.
  const emitted = new Map<string, Set<string>>()
  // Which of those are persistent: a `with` sidecar maps only onto one.
  const persistentAt = new Map<string, Set<string>>()
  // The tasks with a command: a same-package edge walks through the rest,
  // groups included, so a group never waits on itself.
  const runnable = new Map<string, Set<string>>()
  // Each task's `with` targets as `pkg#task`, to keep one edge of a pair.
  const withOf = new Map<string, readonly string[]>()
  for (const meta of metas) {
    const scripts = packageScripts(meta)
    const { defined, defFor } = definitions(meta)
    const set = new Set<string>()
    const lasting = new Set<string>()
    for (const name of defined) {
      const override = commandOverride(defFor(name))
      if (override === undefined ? usableScript(scripts[name]) : override !== null) {
        set.add(name)
        if (defFor(name)?.persistent === true) lasting.add(name)
        const w = defFor(name)?.with
        if (Array.isArray(w))
          withOf.set(
            `${meta.name}#${name}`,
            w.map((e) => sidecarId(e, meta.name, rootMeta?.name)),
          )
      }
    }
    emitted.set(meta.name, set)
    runnable.set(meta.name, new Set(set))
    persistentAt.set(meta.name, lasting)
  }
  // Which script-less nodes another package's edge can reach: `^name`
  // anywhere, or `pkg#name` for that package's.
  const caretNames = new Set<string>()
  const crossIds = new Set<string>()
  for (const meta of metas) {
    const { defined, defFor } = definitions(meta)
    for (const name of defined) {
      for (const d of defFor(name)?.dependsOn ?? []) {
        if (d.startsWith('^')) caretNames.add(d.slice(1))
        else if (d.includes('#')) crossIds.add(sidecarId(d, meta.name, rootMeta?.name))
      }
    }
  }
  const scripted = new Set<string>()
  for (const set of runnable.values()) for (const name of set) scripted.add(name)
  const entry = new Set<string>()
  // A script-less task is Turbo's no-op node, and it keeps its edges. Its
  // `^` edge to its own name needs nothing (core's `^task` walks past a
  // project without the task to the nearest one with it); a `^` edge to
  // another name (rallly's script-less `build` → `^db:generate`), or an
  // edge to a task of its own package or another (with-tailwind's
  // `ui#build` → `build:styles`), is lost when
  // another package reaches the node, and a persistent `with` sidecar
  // whenever the node is run: such a node is a group task (below). So are
  // the edges of a package nothing depends on: no `^` reaches its `build`,
  // and `turbo run type-check` built ai's 16 examples through their
  // script-less `type-check: [build]` while vx built none. One no other
  // package reaches in a package something depends on stays none (a
  // `test: [build]` in a package with no tests adds nothing its
  // dependants' `^build` does not).
  let graph: ManifestGraph | undefined
  // The root runs only its `//#` tasks, so its dependencies are no reach
  // (ai's root dev-depends on `konsistent-provider`).
  const depended = (pkg: string): boolean =>
    (graph ??= manifestGraph(metas)).transitiveDependents(pkg).some((d) => d !== rootMeta?.name)
  const runs = (id: string, of: ReadonlyMap<string, ReadonlySet<string>>): boolean => {
    const at = id.indexOf('#')
    return of.get(id.slice(0, at))?.has(id.slice(at + 1)) === true
  }
  // Does running `name` reach a `^target` edge? One only some other task has
  // (`test: ["^build"]` while `deploy` runs) brings nothing to this run.
  const caretFrom = (
    name: string,
    target: string,
    defFor: ReturnType<typeof definitions>['defFor'],
  ): boolean => {
    if (!caretNames.has(target)) return false
    const seen = new Set([name])
    for (const n of seen)
      for (const d of defFor(n)?.dependsOn ?? []) {
        if (d === `^${target}`) return true
        if (!d.includes('#')) seen.add(d.startsWith('^') ? d.slice(1) : d)
      }
    return false
  }
  const sidecarGroups = new Set<string>()
  for (const meta of metas) {
    const scripts = packageScripts(meta)
    const own = runnable.get(meta.name)!
    const { defined, defFor } = definitions(meta)
    for (const name of defined) {
      const def = defFor(name)
      if (scripts[name] !== undefined || commandOverride(def) !== undefined) continue
      const sidecar = (def?.with ?? []).some((e) =>
        runs(sidecarId(e, meta.name, rootMeta?.name), persistentAt),
      )
      const local = (def?.dependsOn ?? []).some((d) => {
        if (envDependency(d) !== null || d.includes('$TURBO_ROOT$')) return false
        if (d.startsWith('^')) return d !== `^${name}` && scripted.has(d.slice(1))
        if (!d.includes('#')) return d !== name && (own.has(d) || defined.has(d))
        return runs(sidecarId(d, meta.name, rootMeta?.name), emitted)
      })
      const reached = caretNames.has(name) || crossIds.has(`${meta.name}#${name}`)
      if (sidecar) sidecarGroups.add(`${meta.name}#${name}`)
      // A name no package has a script for is the entry rule's (below).
      const leaf = (): boolean => scripted.has(name) && !depended(meta.name)
      if (sidecar || (local && (reached || leaf()))) emitted.get(meta.name)!.add(name)
      // A name no package has a script for is an entry point of its own:
      // `turbo run ci` over `ci: { dependsOn: ["lint", "build"] }`, or
      // cal.com's `deploy` → `@calcom/web#build`, runs its edges, and vx
      // said no project declares it. With no edge left (documenso's `lint`,
      // shadcn-ui's `check`) Turbo still runs a no-op node per package and
      // exits 0, so a CI step `vx run lint` must too. Its `pkg#task` edges
      // stay in that package alone: core's `--filter`/`--affected` reach
      // follows a task edge across packages, and cal.com's `deploy` in all
      // 116 would have made every package a dependent of web.
      else if (!scripted.has(name)) {
        emitted.get(meta.name)!.add(name)
        entry.add(`${meta.name}#${name}`)
      }
      // Turbo runs a no-op node's edges in every package `turbo run <name>`
      // reaches, depended on or not: `deploy: [build, test, lint]` ran each
      // package's `test` and `lint` where only one package has `deploy`
      // (checked on turbo 2.11.10), and vx ran neither. Left none only when
      // each edge is a task of its own package a `^` edge of this run names, which
      // its dependants' run reaches (`test: [build]` beside `^build`), or a
      // `^` edge in a package that depends on none.
      else if (
        local &&
        (def?.dependsOn ?? []).some(
          (d) =>
            !d.includes('#') &&
            envDependency(d) === null &&
            !d.includes('$TURBO_ROOT$') &&
            d !== name &&
            d !== `^${name}` &&
            (d.startsWith('^')
              ? declaredNames(meta).some((d) => metaNamed.has(d))
              : (own.has(d) || defined.has(d)) && !caretFrom(name, d, defFor)),
        )
      )
        emitted.get(meta.name)!.add(name)
    }
  }
  // Turbo's transit node (its with-vitest example; the docs' pattern for a
  // task that runs in parallel yet re-runs on a dependency's edit):
  // `transit: { dependsOn: ["^transit"] }`, no script anywhere, and
  // `test: { dependsOn: ["transit"] }` (or `["^transit"]`). Turbo hashes the no-op per package,
  // over its files, so `test` keys on its dependencies' sources. Dropped,
  // vx keyed `test` on its own files alone: a dependency's edit was a hit.
  // Each package has it as a key-only task, a no-op task, as nx()'s
  // `inputs:*` twins are.
  const sameRefs = new Set<string>()
  const caretSelf = new Set<string>()
  for (const meta of metas) {
    const { defined, defFor } = definitions(meta)
    for (const name of defined) {
      for (const d of defFor(name)?.dependsOn ?? []) {
        if (d === `^${name}`) caretSelf.add(name)
        // create-t3-turbo reaches its `topo` node only as `^topo`.
        else if (d.startsWith('^')) sameRefs.add(d.slice(1))
        else if (!d.includes('#') && envDependency(d) === null) sameRefs.add(d)
      }
    }
  }
  // The no-op nodes that key what the task naming them does not: another
  // package's files (`app#config`), or, in one package, `inputs` or `env` of
  // its own (`check: ["config"]`, `config` listing a root file).
  const keyed = new Set<string>()
  for (const meta of metas) {
    const { defined, defFor } = definitions(meta)
    for (const from of defined)
      for (const d of defFor(from)?.dependsOn ?? []) {
        if (d.startsWith('^') || d === from || envDependency(d) !== null) continue
        if (d.includes('#')) {
          keyed.add(sidecarId(d, meta.name, rootMeta?.name))
          continue
        }
        const def = defFor(d)
        if (def?.inputs !== undefined || (def?.env?.length ?? 0) > 0) keyed.add(`${meta.name}#${d}`)
      }
  }
  // A `^name` with no `^name` of its own too (`check: ["^build"]` over a bare
  // `build`): Turbo's node still hashes the dependency's files.
  const transit = new Set(
    [...caretSelf, ...caretNames].filter(
      (n) => (sameRefs.has(n) || !caretSelf.has(n)) && !scripted.has(n),
    ),
  )
  if (transit.size > 0) {
    for (const meta of metas) {
      const { defined, defFor } = definitions(meta)
      for (const name of transit)
        if (defined.has(name) && commandOverride(defFor(name)) === undefined) {
          emitted.get(meta.name)!.add(name)
          runnable.get(meta.name)!.add(name)
        }
    }
  }
  // The same no-op node in a package that lacks a script others run:
  // with-vite's `ui` has no `build`, its apps bundle it, and Turbo's
  // `ui#build` hashes ui's files into theirs. Walked past, vx's `^build`
  // folded nothing of ui, and an edit to it replayed both apps (a stale
  // hit). Key-only too, with no outputs: Turbo's no-op cleans nothing.
  // One with edges of its own (with-shell-commands' `tooling-config#build`
  // → `prebuild`) was a group, which keys nothing: Turbo's node still
  // hashes the package's files, so it is key-only with its edges. A node
  // that starts persistent sidecars stays a group. One a `^name` reaches
  // whose own edges lack `^name` (opencode's `build: { dependsOn: [] }`)
  // is key-only too: Turbo's `^build` stops at it, and core's walked past
  // it to the builds below, running and keying ones Turbo never waits on.
  // `cache: false` does not stop it: a key-only node stores nothing, and
  // Turbo's no-op hashes the package's files cached or not. So is one in `keyed`.
  const keyOnly = new Map<string, Set<string>>()
  const declaredBy = new Map<string, Set<string>>()
  for (const m of metas)
    for (const d of declaredNames(m))
      if (d !== m.name) declaredBy.set(d, (declaredBy.get(d) ?? new Set()).add(m.name))
  for (const meta of metas) {
    const scripts = packageScripts(meta)
    const { defined, defFor } = definitions(meta)
    const depended = declaredBy.has(meta.name)
    for (const name of defined) {
      const def = defFor(name)
      const stops = depended && caretNames.has(name) && !(def?.dependsOn ?? []).includes(`^${name}`)
      const walked = scripted.has(name) && (caretSelf.has(name) || stops)
      if (!(walked || keyed.has(`${meta.name}#${name}`)) || transit.has(name)) continue
      if (scripts[name] !== undefined || commandOverride(def) !== undefined) continue
      if (sidecarGroups.has(`${meta.name}#${name}`)) continue
      if (def?.persistent === true) continue
      emitted.get(meta.name)!.add(name)
      runnable.get(meta.name)!.add(name)
      let set = keyOnly.get(meta.name)
      if (set === undefined) keyOnly.set(meta.name, (set = new Set()))
      set.add(name)
    }
  }
  const emittedAnywhere = new Set<string>()
  for (const set of emitted.values()) for (const name of set) emittedAnywhere.add(name)
  const metaByName = new Map(metas.map((m) => [m.name, m]))
  // Whether turbo.json (the root's, or the package's own) defines `task` for `pkg`.
  const turboDefines = (pkg: string, task: string): boolean => {
    const m = metaByName.get(pkg)
    return m !== undefined && definitions(m).defined.has(task)
  }

  // Turbo's framework inference: the framework's names join each task's env
  // list as written, where the task's own `!` entries can take names back. A
  // conditional's names are keyed whatever the condition (Vercel's skew
  // protection), so what is locked is the same on every machine: more
  // misses, never a stale hit.
  const inferredOf = new Map<string, readonly string[]>()
  for (const m of metas) {
    if (emitted.get(m.name)!.size === 0) continue
    const fw = FRAMEWORK_ENV.find((f) =>
      f.all
        ? f.dependencies.every((d) => declares(m, d))
        : f.dependencies.some((d) => declares(m, d)),
    )
    if (fw === undefined) continue
    inferredOf.set(m.name, [...fw.env, ...(fw.conditionals ?? []).flatMap((c) => c.include)])
  }

  const projects: TurboMappedProject[] = []
  // Turbo 2.11's `global.inputs` joins each task's own inputs, where its
  // `!` entries reach them; `globalDependencies` is hashed apart.
  const globalPrepended = new Set(opts.ownOnly ? [] : (rootCfg.global?.inputs ?? []))
  for (const meta of metas) {
    const scripts = packageScripts(meta)
    const own = runnable.get(meta.name)!
    const { defined, defFor } = definitions(meta)
    const tasks: TurboMappedTask[] = []
    for (const name of defined) {
      const override = commandOverride(defFor(name))
      if (override === null) continue
      const script = scripts[name]
      const noop = keyOnly.get(meta.name)?.has(name) === true
      // Core gives a project with no `build` this very node (a group behind
      // `^build`, keyed on the project's files), so writing it is noise:
      // solid's three script-less packages each got a key-only `build`. Written
      // configs only: a bare `build` skips core's node, so under turbo(), which
      // writes nothing, `vx run build` scoped to such a package was refused
      // where Turbo runs its dependencies' builds.
      const noopEdges = defFor(name)!.dependsOn ?? []
      if (
        opts.live !== true &&
        noop &&
        name === 'build' &&
        noopEdges.includes('^build') &&
        noopEdges.every((d) => d === '^build')
      )
        continue
      if (
        override === undefined &&
        script === undefined &&
        ((transit.has(name) && own.has(name)) || noop)
      ) {
        tasks.push(
          keyOnlyGroup(
            buildTask(
              globalPrepended,
              name,
              // Turbo's no-op writes nothing, whatever `outputs` say.
              { ...defFor(name)!, outputs: [] },
              'true',
              own,
              defFor,
              emitted,
              emittedAnywhere,
              turboDefines,
              turboNames,
              globals,
              opts,
              relPosix(root, meta.dir),
              rootDotenv,
              rootMeta?.name,
              { name: meta.name, persistentAt, withOf },
              inferredOf.get(meta.name) ?? [],
            ),
          ),
        )
        continue
      }
      if (override === undefined && script === undefined && emitted.get(meta.name)!.has(name)) {
        // No script, but edges Turbo's no-op node keeps (above): a group
        // task depending on them does the same (with-tailwind's `ui#dev`
        // starts `dev:styles` and `dev:components`; its `ui#build` builds
        // `build:styles` and `build:components`).
        const groupDef = entry.has(`${meta.name}#${name}`)
          ? {
              ...defFor(name)!,
              dependsOn: entryEdges(defFor(name)!.dependsOn ?? [], meta.name, rootMeta?.name),
            }
          : defFor(name)!
        const t = buildTask(
          globalPrepended,
          name,
          groupDef,
          '',
          own,
          defFor,
          emitted,
          emittedAnywhere,
          turboDefines,
          turboNames,
          globals,
          opts,
          relPosix(root, meta.dir),
          rootDotenv,
          rootMeta?.name,
          { name: meta.name, persistentAt, withOf },
          inferredOf.get(meta.name) ?? [],
        )
        // Emitted even when its edges all drop: other packages' edges were
        // validated against it, and `dependsOn: []` is a group that waits
        // on nothing.
        const deps = t.task?.['dependsOn']
        tasks.push({
          name,
          todos: t.todos.filter((x) => x !== opts.persistentTodo),
          task: { dependsOn: Array.isArray(deps) ? deps : [] },
          uses: new Set(),
        })
        continue
      }
      if (override === undefined && !usableScript(script)) {
        // The turbo task exists and so does the script KEY, but its value
        // can't become a command. Report it instead of emitting
        // `command: 42` / `command: null` — the first writes a config that
        // fails to load, the second used to abort the whole migration in
        // the emitter, and both landed AFTER "migrated clean, 0 TODOs".
        // An ABSENT script stays silent: turbo skips the task there too.
        if (script !== undefined) {
          tasks.push({
            name,
            todos: [
              `package.json script ${JSON.stringify(name)} is ${describeScript(script)}, not a ` +
                'non-empty command string — task skipped; write the command by hand',
            ],
            task: null,
            uses: new Set(),
          })
        }
        continue
      }
      // Turbo runs `<pm> run <name>`: the hooks fold only where the manager runs them.
      const command =
        override ??
        scriptCommand(
          name,
          script as string,
          scripts,
          pnp,
          runsScriptHooks(meta.dir, hookMemo) ?? false,
          opts.manifestField === undefined ||
            opts.filesRead?.(meta.dir).has('npm_lifecycle_event') === true,
        )
      if (defFor(name)!['interruptible'] === true) interruptible.push(`${meta.name}#${name}`)
      const mapped = buildTask(
        globalPrepended,
        name,
        defFor(name)!,
        command,
        own,
        defFor,
        emitted,
        emittedAnywhere,
        turboDefines,
        turboNames,
        globals,
        opts,
        relPosix(root, meta.dir),
        rootDotenv,
        rootMeta?.name,
        { name: meta.name, persistentAt, withOf },
        inferredOf.get(meta.name) ?? [],
      )
      const exec = mapped.task?.['exec'] as { command: string } | undefined
      if (override === undefined && exec !== undefined) {
        const synced = pnpmSynced(name, meta.dir, hookMemo)
        exec.command = synced ?? exec.command
        npmScriptEnv(mapped.task!, name, command === script, meta, opts)
        if (synced === undefined)
          exec.command = inScriptShell(exec.command, meta.dir, hookMemo) ?? exec.command
      }
      tasks.push(mapped)
    }
    excludeSiblingOutputs(resolveSharedOutputs(tasks), true, meta.dir)
    const tags = packageTags(meta === rootMeta ? rootCfg : files.get(meta.name))
    projects.push({ name: meta.name, dir: meta.dir, ...(tags.length > 0 ? { tags } : {}), tasks })
  }

  // Turbo 2.11's `dependencyOutputs` input hashes the named files after
  // their producer ran. A cached producer's key already reaches the reader
  // through `dependsOn`, its outputs following from it; an uncached one's
  // (vercel/vercel's `//#generate:cache-keys`, which records the host) do
  // not, and a test cached on one platform hit on another. The reader
  // keys those files by a probe at the workspace root.

  // An entry group's `//#task` edge is the root's, and the root has no
  // group of that name (it runs only `//#` tasks): left to `entryEdges`,
  // `deploy → //#format` ran no format, where `turbo run deploy` runs it.
  // The root gets the group, edges to its own tasks only, unless it
  // declares the name itself.
  const rootProject =
    rootMeta === undefined || singlePackage
      ? undefined
      : projects.find((p) => p.name === rootMeta.name)
  if (rootProject !== undefined) {
    const rootRuns = emitted.get(rootProject.name)!
    const groups = new Map<string, string[]>()
    for (const id of entry) {
      const at = id.indexOf('#')
      const pkg = metaNamed.get(id.slice(0, at))
      const name = id.slice(at + 1)
      if (pkg === undefined || pkg === rootMeta || rootRuns.has(name)) continue
      for (const d of definitions(pkg).defFor(name)?.dependsOn ?? []) {
        const task = d.slice(ROOT.length + 1)
        if (!d.startsWith(`${ROOT}#`) || !rootRuns.has(task)) continue
        const edges = groups.get(name) ?? []
        if (!edges.includes(task)) edges.push(task)
        groups.set(name, edges)
      }
    }
    for (const [name, dependsOn] of groups)
      rootProject.tasks.push({ name, todos: [], task: { dependsOn }, uses: new Set() })
  }
  for (const meta of metas) {
    const { defFor } = definitions(meta)
    for (const t of projects.find((p) => p.name === meta.name)?.tasks ?? []) {
      const def = defFor(t.name)
      const dep = def === undefined ? undefined : dependencyOutputs.get(def)
      const inputs = t.task?.['inputs'] as Record<string, unknown> | undefined
      if (dep === undefined || inputs === undefined) continue
      const rels: string[] = []
      const unfold = new Set<string>()
      for (const sel of dep.from ?? def!.dependsOn ?? []) {
        if (envDependency(sel) !== null) continue
        const hash = sel.indexOf('#')
        const producers: [PackageMeta | undefined, string][] = sel.startsWith('^')
          ? declaredMetas(meta).map((m) => [m, sel.slice(1)])
          : hash === -1
            ? [[meta, sel]]
            : [
                [
                  sel.startsWith(`${ROOT}#`) ? rootMeta : metaNamed.get(sel.slice(0, hash)),
                  sel.slice(hash + 1),
                ],
              ]
        for (const [pm, task] of producers) {
          if (pm === undefined) continue
          const pdef = definitions(pm).defFor(task)
          if (pdef?.cache !== false) continue
          unfold.add(`${pm.name}#${task}`)
          const at = relPosix(root, pm.dir)
          for (const g of dep.globs.length > 0 ? dep.globs : (pdef.outputs ?? []))
            if (!g.startsWith('!')) rels.push(at === '' ? g : `${at}/${g}`)
        }
      }
      if (rels.length === 0) continue
      const probe = rels.every(isLiteral) ? ignoredFilesProbe(rels) : dotenvGlobsProbe(rels)
      if (probe === null) {
        unkey(t.task!)
        t.todos.push(
          `inputs read ${rels.map((r) => JSON.stringify(r)).join(', ')} from an uncached ` +
            'dependency, a glob vx cannot key by a probe — task runs uncached; key it in a vx.config to cache it',
        )
        continue
      }
      const probes = (inputs['workspaceRuntime'] as unknown[] | undefined) ?? []
      inputs['workspaceRuntime'] = [...probes, probe]
      // Folded, the producer's key "covers" what it writes, and core answers
      // the probe before it runs: the previous run's bytes. Left out of the
      // fold, the probe waits for it (core's late probes). A `^gen` edge
      // reaches it too, beside its cached siblings: those stay folded.
      const deps = (t.task!['dependsOn'] as string[] | undefined) ?? []
      const ids = (d: string): string[] =>
        d.startsWith('^')
          ? declaredMetas(meta).map((m) => `${m.name}#${d.slice(1)}`)
          : [d.includes('#') ? d : `${meta.name}#${d}`]
      if (deps.some((d) => ids(d).some((i) => unfold.has(i))))
        inputs['tasks'] = [...deps, ...[...unfold].map((i) => `!${i}`)]
    }
  }

  if (!opts.ownOnly && keysRootEngines(rootPkg))
    for (const p of projects)
      for (const t of p.tasks) {
        const inputs = t.task?.['inputs'] as Record<string, unknown> | undefined
        if (inputs === undefined) continue
        const probes = (inputs['workspaceRuntime'] as unknown[] | undefined) ?? []
        inputs['workspaceRuntime'] = [...probes, ROOT_ENGINES_PROBE]
      }
  nestedInputs(root, projects)
  if (opts.ownOnly && interruptible.length > 0)
    notes.push(
      `interruptible (${interruptible.join(', ')}): maps to nothing; \`vx watch\` keeps a ` +
        'persistent task up across cycles and restarts it only when its config changes or it dies',
    )
  literalEnvGapsOnce(projects, notes)
  nestedOutputs(root, projects)
  resolveSharedWorkspaceOutputs(root, projects)
  // A written config spreads the preset (`...globalInputs`), which the
  // take-back pass must read as its globs: unread, opencode's configs
  // read `packages/plugin/**` with no `!packages/plugin/dist/**` and
  // core refused to load them.
  const opaque = new Map<string, readonly string[]>()
  for (const e of opts.splice('inputs', globals.inputs))
    if (typeof e !== 'string') opaque.set(JSON.stringify(e), globals.inputs)
  excludeWorkspaceOutputs(root, projects, (e) => opaque.get(JSON.stringify(e)) ?? [])
  pruneUnreachedPersistentNotes(projects, metas, opts.persistentTodo)
  pruneOrphanPersistentNotes(projects, opts.persistentTodo)
  refuseTaskNames(projects, 'task')
  declareRewritten(root, projects, opts.tracked)
  sortOrderFree(projects)
  return { projects, notes, globals, dropped }
}

function byText(a: unknown, b: unknown): number {
  const x = typeof a === 'string' ? a : JSON.stringify(a)
  const y = typeof b === 'string' ? b : JSON.stringify(b)
  return x < y ? -1 : x > y ? 1 : 0
}

function negationsLast(a: unknown, b: unknown): number {
  const neg = (g: unknown) => Number(typeof g === 'string' && g.startsWith('!'))
  return neg(a) - neg(b) || byText(a, b)
}

/**
 * Turbo sorts a task's `outputs` and `dependsOn` before hashing, so
 * reordering them in turbo.json keeps the hit (vercel/turborepo#2064).
 * Core keys a config's lists as written, and gives neither list's order a
 * meaning: an edge set, and a `!` output takes back from the positives
 * wherever it stands (`outputMatcher`). Sorted here, negations last, so
 * the reorder keys the same and a written config reads the same.
 */
function sortOrderFree(projects: readonly TurboMappedProject[]): void {
  for (const p of projects)
    for (const t of p.tasks) {
      const task = t.task
      if (task === null) continue
      if (Array.isArray(task['dependsOn'])) task['dependsOn'] = [...task['dependsOn']].sort(byText)
      const outputs = task['outputs'] as Record<string, unknown> | undefined
      if (outputs === undefined) continue
      for (const k of ['files', 'workspaceFiles'])
        if (Array.isArray(outputs[k])) outputs[k] = [...outputs[k]].sort(negationsLast)
    }
}

/**
 * Turbo hashes a package's files as git lists them, nested workspace
 * packages included (probed on 2.11.6: `a#build` keys `n/x.ts` of a
 * package `n` inside `a`). cal.com's `@calcom/app-store` holds ~100 app
 * packages its source imports by relative path; core's file globs stop at
 * a nested project, so an edit to an app replayed `@calcom/web#build`
 * from the cache. Each file glob that reaches a nested package is listed
 * again in `workspaceFiles`, anchored there, or at the package when it
 * opens on `**` (its own files are keyed twice, the same way).
 */
function nestedInputs(root: string, projects: readonly TurboMappedProject[]): void {
  const rels = projects.map((p) => relPosix(root, p.dir))
  projects.forEach((p, i) => {
    const own = rels[i]!
    if (own === '' || own === '.') return
    const inside = rels.filter((r) => r.startsWith(`${own}/`)).map((r) => r.slice(own.length + 1))
    // A package inside a nested one is reached through it.
    const nested = inside.filter((n) => !inside.some((m) => n.startsWith(`${m}/`)))
    if (nested.length === 0) return
    for (const t of p.tasks) {
      const inputs = t.task?.['inputs'] as Record<string, unknown> | undefined
      const files = inputs?.['files']
      if (inputs === undefined || !Array.isArray(files)) continue
      const extra: string[] = []
      // Core refuses a file glob that reaches a nested package unless it opens
      // on `**` (better-auth's smoke `test/**` over its `test/fixtures/*`
      // packages): one wholly inside it moves to workspaceFiles, any other
      // takes the package back.
      const inside = new Set<string>()
      const back = new Set<string>()
      for (const g of files) {
        if (typeof g !== 'string') continue
        const neg = g.startsWith('!')
        const body = neg ? g.slice(1) : g
        // One that opens on `**` reaches them all: listed once, at the package.
        if (body.startsWith('**')) extra.push(`${neg ? '!' : ''}${own}/${body}`)
        else
          for (const n of nested) {
            const under = reanchor(body, n)
            if (under === null) continue
            extra.push(`${neg ? '!' : ''}${own}/${n}/${under}`)
            if (neg) continue
            const lit = body.split('/').slice(0, n.split('/').length)
            if (lit.every(isLiteral) && lit.join('/') === n) inside.add(g)
            else back.add(`!${n}/**`)
          }
      }
      if (!extra.some((g) => !g.startsWith('!'))) continue
      const ws = inputs['workspaceFiles']
      inputs['workspaceFiles'] = uniq([...(Array.isArray(ws) ? ws : []), ...extra])
      inputs['files'] = uniq([...files.filter((g) => !inside.has(g as string)), ...back])
    }
  })
}

/**
 * An output whose literal head lies in a nested package (trpc's
 * `examples-minimal-react#build` outputs `client/dist/**`, its nested
 * `client` package's build) is another project's path, which core's
 * project globs never reach: it refused the written config. Turbo saves
 * it from the package, so it is named from the workspace root.
 */
function nestedOutputs(root: string, projects: readonly TurboMappedProject[]): void {
  const rels = projects.map((p) => relPosix(root, p.dir))
  projects.forEach((p, i) => {
    const own = rels[i]!
    if (own === '' || own === '.') return
    const inside = rels.filter((r) => r.startsWith(`${own}/`))
    if (inside.length === 0) return
    for (const t of p.tasks) {
      const outputs = t.task?.['outputs'] as Record<string, unknown> | undefined
      const files = outputs?.['files']
      if (outputs === undefined || !Array.isArray(files)) continue
      const moved: string[] = []
      const kept = files.filter((g) => {
        if (typeof g !== 'string') return true
        const body = g.startsWith('!') ? g.slice(1) : g
        const segs = body.replace(/^(\.\/)+/, '').split('/')
        const lit: string[] = []
        for (const seg of segs) {
          if (!isLiteral(seg)) break
          lit.push(seg)
        }
        const head = `${own}/${lit.join('/')}`
        if (!inside.some((d) => head === d || head.startsWith(`${d}/`))) return true
        moved.push(`${g.startsWith('!') ? '!' : ''}${own}/${body.replace(/^(\.\/)+/, '')}`)
        return false
      })
      if (moved.length === 0) continue
      outputs['files'] = kept
      const ws = outputs['workspaceFiles']
      outputs['workspaceFiles'] = uniq([...(Array.isArray(ws) ? ws : []), ...moved]).sort(
        negationsLast,
      )
    }
  })
}

/**
 * A literal env name core cannot key (`\\*`, which Turbo reads as the one
 * variable `*`) keys nothing in Turbo either unless the run sets it, so it
 * is no task's to fix: openstatus's root `build` env wrote the same
 * TODO into 45 configs. Reported once, with how many tasks name it.
 */
function literalEnvGapsOnce(projects: readonly TurboMappedProject[], notes: string[]): void {
  const counts = new Map<string, number>()
  for (const p of projects)
    for (const t of p.tasks)
      t.todos = t.todos.filter((todo) => {
        if (!/^(env|passThroughEnv) ".*": Turbo reads this as the one variable /s.test(todo))
          return true
        counts.set(todo, (counts.get(todo) ?? 0) + 1)
        return false
      })
  for (const [todo, n] of counts) notes.push(`${todo} (${n} task${n === 1 ? '' : 's'})`)
}

/**
 * The part of a package-relative glob below `dir`, its nested package's
 * directory: `**\/*.ts` under `n` is `**\/*.ts`, `src/**` under `src/n`
 * is `**`; null when the glob cannot reach a file there.
 */
function reanchor(glob: string, dir: string): string | null {
  const gs = glob.split('/')
  const ds = dir.split('/')
  for (let i = 0; i < ds.length; i++) {
    const seg = gs[i]
    if (seg === undefined) return null
    if (seg === '**') return gs.slice(i).join('/')
    if (!new Bun.Glob(seg).match(ds[i]!)) return null
  }
  return gs.length > ds.length ? gs.slice(ds.length).join('/') : null
}

/**
 * The readiness note on a persistent task is for its dependents. Core's
 * prune matches by name, so any `^dev` kept every persistent `dev`'s note:
 * create-t3-turbo's root `dev` depends on `^dev`, and its three apps, which
 * nothing depends on, each carried a note about dependents. A `^name` edge
 * reaches only the packages its package depends on (transitively, as core
 * walks past one without the task); `name` its own package; `pkg#name` one.
 */
function pruneUnreachedPersistentNotes(
  projects: readonly TurboMappedProject[],
  metas: readonly PackageMeta[],
  note: string,
): void {
  const byName = new Map(metas.map((m) => [m.name, m]))
  const direct = new Map(metas.map((m) => [m.name, declaredNames(m).filter((d) => byName.has(d))]))
  const reached = new Set<string>()
  // One walk per task name, from every package that waits on it: a walk per
  // package and task costs the packages cubed.
  const carets = new Map<string, Set<string>>()
  for (const p of projects)
    for (const t of p.tasks) {
      const deps = t.task?.['dependsOn']
      if (!Array.isArray(deps)) continue
      for (const d of deps) {
        if (typeof d !== 'string') continue
        if (d.startsWith('^')) {
          const task = d.slice(1)
          if (!carets.has(task)) carets.set(task, new Set())
          carets.get(task)!.add(p.name)
        } else reached.add(d.includes('#') ? d : `${p.name}#${d}`)
      }
    }
  for (const [task, from] of carets) {
    const seen = new Set<string>()
    const queue = [...from]
    while (queue.length > 0) {
      const name = queue.pop()!
      for (const d of direct.get(name) ?? [])
        if (d !== name && !seen.has(d)) {
          seen.add(d)
          reached.add(`${d}#${task}`)
          queue.push(d)
        }
    }
  }
  for (const p of projects)
    for (const t of p.tasks) {
      if (reached.has(`${p.name}#${t.name}`)) continue
      const at = t.todos.indexOf(note)
      if (at !== -1) t.todos.splice(at, 1)
    }
}

/**
 * A name both a global list and the task's own list carry — `globalEnv`
 * and a task `env`, `globalDependencies` and a `$TURBO_ROOT$/` input —
 * is listed once, in its first position. `spliced` names the global values
 * an opaque preset spread already holds (`vx-migrate`'s configs): written
 * twice there, a migrated config listed `tsconfig.base.json` twice and
 * keyed apart from the live `turbo()` run, which lists it once.
 */
function uniq(values: readonly unknown[], spliced: readonly string[] = []): unknown[] {
  const seen = new Set<string>(spliced)
  const out: unknown[] = []
  for (const v of values) {
    if (typeof v === 'string') {
      if (seen.has(v)) continue
      seen.add(v)
    }
    out.push(v)
  }
  return out
}

/** A `with` entry as `pkg#task`: bare is the task's own package, `//#` the root. */
function sidecarId(entry: string, own: string, rootName: string | undefined): string {
  const hashAt = entry.indexOf('#')
  if (hashAt === -1) return `${own}#${entry}`
  return entry.startsWith(`${ROOT}#`) ? `${rootName ?? ROOT}${entry.slice(ROOT.length)}` : entry
}

/**
 * The `npm_*` variables Turbo's tasks see: it runs a script through the package
 * manager (`pnpm run build`), which sets them, and vx runs the body itself, so
 * `echo $npm_package_version` printed nothing. The event is the script's own
 * name; a folded command sets each part's own (`foldScriptHooks`).
 */
function npmScriptEnv(
  task: Record<string, unknown>,
  script: string,
  unfolded: boolean,
  meta: PackageMeta,
  opts: MapTurboOptions,
): void {
  const exec = task['exec'] as { command: string; env?: Record<string, unknown> }
  // A written config gets one only when its command or a file of the package
  // names it (`filesRead`), as core's `vx init` does: it reads the manifest
  // through a JSON import, which a user's `tsc` over the package may refuse.
  // The live plugin, which writes
  // no import, gives every script both: a file the script runs reads them too
  // (`process.env.npm_package_version` in a Vite config or a build script
  // built `undefined`).
  const named = new Set([...npmVarsNamed(exec.command), ...(opts.filesRead?.(meta.dir) ?? [])])
  // `yarn run <name>` sets its own.
  const live = opts.manifestField === undefined && !runByManager(exec.command, script)
  const wanted = (v: string) => named.has(v) || live
  const field = (path: string, value: string, text = false): unknown =>
    opts.manifestField?.(path, text) ?? value
  const define: Record<string, unknown> = {}
  const name = meta.packageJson.name
  // A manifest with no name has no `npm_package_name` (`vx lock` refuses a
  // written field it cannot read).
  if (typeof name === 'string' && name !== '' && wanted('npm_package_name'))
    define['npm_package_name'] = field('name', name)
  const version = meta.packageJson.version
  if (typeof version === 'string' && version !== '' && wanted('npm_package_version'))
    define['npm_package_version'] = field('version', version)
  for (const [v, f] of npmConfigVars(meta.packageJson as { config?: unknown }))
    if (wanted(v)) define[v] = field(f.path, f.value, f.text)
  // Live, every script, as `<pm> run` sets it: a file it runs reads it too
  // (a webpack config's `process.env.npm_lifecycle_event`). A folded command
  // sets each part's own (`foldScriptHooks`' `events`).
  if (unfolded && (live || named.has('npm_lifecycle_event') || readsLifecycleEvent(exec.command)))
    define['npm_lifecycle_event'] = script
  if (Object.keys(define).length > 0) exec.env = { ...exec.env, define }
}

/**
 * An entry group's edges in one package: `pkg#task` is that package's own
 * task there and nobody's elsewhere (`//#task` the root's).
 */
function entryEdges(deps: readonly string[], pkg: string, rootName: string | undefined): string[] {
  return deps.flatMap((d) => {
    if (d.startsWith('^') || !d.includes('#') || envDependency(d) !== null) return [d]
    const at = d.indexOf('#')
    const owner = d.slice(0, at) === ROOT ? (rootName ?? ROOT) : d.slice(0, at)
    return owner === pkg ? [d.slice(at + 1)] : []
  })
}

/**
 * A no-op `true` task as a no-op task: dependants fold the same key and
 * nothing spawns. Kept a task when it writes outputs, stays up or takes a
 * terminal, and when it has neither a key nor an edge (a group needs one).
 */
function keyOnlyGroup(t: TurboMappedTask): TurboMappedTask {
  const task = t.task
  if (task === null) return t
  const exec = task['exec'] as Record<string, unknown>
  if (exec['persistent'] !== undefined || exec['interactive'] !== undefined) return t
  const outputs = task['outputs'] as { files: unknown[]; workspaceFiles?: unknown[] } | undefined
  if (task['inputs'] === undefined && task['dependsOn'] === undefined) return t
  if (outputs !== undefined && (outputs.files.length > 0 || outputs.workspaceFiles !== undefined))
    return t
  const { exec: _exec, ...group } = task
  uncache(group)
  // Its pass-through went with the command: an import nothing spreads
  // fails a tsc with noUnusedLocals over the config (astro's `scripts`).
  return { ...t, task: group, uses: new Set([...t.uses].filter((k) => k !== 'pass')) }
}

/** A task some turbo.json names, but not for the package the edge reaches. */
const notDefinedHereTodo = (d: string): string =>
  `dependsOn ${JSON.stringify(d)}: turbo.json defines no "${d.replace(/^\^|^[^#]*#/, '')}" task there — edge dropped`

function buildTask(
  globalPrepended: ReadonlySet<string>,
  name: string,
  def: TurboTask,
  command: string,
  own: ReadonlySet<string>,
  defFor: (name: string) => TurboTask | undefined,
  emitted: ReadonlyMap<string, ReadonlySet<string>>,
  emittedAnywhere: ReadonlySet<string>,
  turboDefines: (pkg: string, task: string) => boolean,
  turboNames: ReadonlySet<string>,
  globals: TurboMapping['globals'],
  opts: MapTurboOptions,
  pkgDir: string,
  rootDotenv: readonly string[],
  rootName: string | undefined,
  sidecars: {
    readonly name: string
    readonly persistentAt: ReadonlyMap<string, ReadonlySet<string>>
    readonly withOf: ReadonlyMap<string, readonly string[]>
  },
  inferred: readonly string[],
): TurboMappedTask {
  const todos: string[] = []
  // A glob that climbs out of the package (`../../packages/app-store/
  // *.generated.ts`, cal.com's app-store-cli) is a workspace-root glob
  // in vx's terms: re-anchor it on the root. One that climbs out of the
  // workspace has no home and is reported.
  const climbed = (glob: string): string | null => {
    const body = glob.startsWith('!') ? glob.slice(1) : glob
    if (body !== '..' && !body.startsWith('../')) return null
    const anchored = rootGlob(path.posix.join(literalGlob(pkgDir), body))
    if (anchored === null) return null
    return (glob.startsWith('!') ? '!' : '') + anchored
  }
  const uses = new Set<TurboGlobal>()
  const global = (kind: TurboGlobal): readonly unknown[] => {
    const values = globals[kind]
    if (values.length === 0) return []
    uses.add(kind)
    return opts.splice(kind, values)
  }
  // The global names a splice holds out of `uniq`'s sight: an opaque
  // preset spread (`vx-migrate`), never the names themselves (`turbo()`).
  const hidden = (...kinds: TurboGlobal[]): string[] =>
    kinds.flatMap((k) =>
      opts.splice(k, globals[k]).some((v) => typeof v !== 'string') ? globals[k] : [],
    )
  const persistent = def.persistent === true
  // Turbo refuses an interactive task that caches; vx refuses `cache` on one.
  const interactive = def['interactive'] === true
  const cacheEnabled = def.cache !== false && !persistent && !interactive

  for (const [key, value] of Object.entries(def)) {
    if (KNOWN_TASK_KEYS.has(key)) continue
    todos.push(
      `turbo key ${JSON.stringify(key)} (${JSON.stringify(value)}) has no vx equivalent — ` +
        'map it manually',
    )
  }
  if (badCommand(def)) {
    todos.push(
      `turbo key "command" (${JSON.stringify(def['command'])}) is not an argv, null or a toolchain map of them — the script runs; write the command by hand`,
    )
  }
  const logsKey =
    (def as { outputLogs?: unknown }).outputLogs !== undefined ? 'outputLogs' : 'outputMode'
  const outputLogs = (def as Record<string, unknown>)[logsKey]
  if (outputLogs !== undefined && outputLogs !== OUTPUT_LOGS_DEFAULT) {
    todos.push(
      typeof outputLogs === 'string' && OUTPUT_LOGS_RUN_FLAG.has(outputLogs)
        ? `turbo key "${logsKey}" (${JSON.stringify(outputLogs)}) is a per-run setting in vx — ` +
            `run with --output-logs ${outputLogs}`
        : `turbo key "${logsKey}" (${JSON.stringify(outputLogs)}) is not a value vx knows — ` +
            'run with --output-logs full|hash-only|errors-only|none',
    )
  }

  const deps: string[] = []
  const envDeps: string[] = []
  // A same-package task Turbo defines but this package has no script for is
  // still a node in Turbo's graph — a no-op that keeps its own edges. Dropping
  // it dropped them too: `test → codegen → ^build` with no `codegen` script
  // lost `^build`, so `test` ran before its dependency's build and its key
  // never folded it. Its edges are followed in its place, once each.
  const through = new Set<string>([name])
  const walk = (dependsOn: readonly string[]): void => {
    for (const d of dependsOn) {
      const envName = envDependency(d)
      if (envName !== null) {
        envDeps.push(envName)
        continue
      }
      if (d.includes('$TURBO_ROOT$')) {
        todos.push(
          `dependsOn ${JSON.stringify(d)} uses $TURBO_ROOT$, which names no task — ` +
            'restructure manually',
        )
        continue
      }
      if (d.startsWith('^')) {
        // A task no package runs gives `^name` no edges under turbo. Passed
        // through, core refuses it as a typo: no project declares the name.
        // A task turbo.json does not define (`^biuld`) is kept too: Turbo
        // refuses it, and so does `vx lock`. Dropped, the typo left the task
        // unordered and its key blind to its dependencies' edits.
        if (emittedAnywhere.has(d.slice(1)) || !turboNames.has(d.slice(1))) {
          if (!deps.includes(d)) deps.push(d)
        } else if (defFor(d.slice(1)) === undefined) todos.push(notDefinedHereTodo(d))
        continue
      }
      const hashAt = d.indexOf('#')
      if (hashAt !== -1) {
        // `//#x` is the root project's `x`, named as vx names it.
        const pkg = d.startsWith(`${ROOT}#`) ? (rootName ?? ROOT) : d.slice(0, hashAt)
        const task = d.slice(hashAt + 1)
        if (emitted.get(pkg)?.has(task)) {
          const edge = `${pkg}#${task}`
          if (!deps.includes(edge)) deps.push(edge)
        } else if (pkg === ROOT)
          todos.push(
            `dependsOn ${JSON.stringify(d)}: the workspace root is no project — edge dropped; ` +
              'a root package.json name no package holds makes it one',
          )
        // A package outside the workspace (highlight's `rrweb`, a submodule
        // not checked out) is no script gap.
        else if (!emitted.has(pkg))
          todos.push(
            `dependsOn ${JSON.stringify(d)}: no workspace package is named ${pkg} — edge dropped`,
          )
        // Turbo runs a root task only when turbo.json names it `//#x`; the
        // script alone is not enough (vercel/turborepo#3592).
        else if (d.startsWith(`${ROOT}#`))
          todos.push(
            `dependsOn ${JSON.stringify(d)}: turbo.json defines no "${d}" task — edge dropped`,
          )
        // Turbo refuses a `pkg#task` turbo.json defines no `task` for, whatever
        // the package's scripts hold: kept, `vx lock` refuses it too.
        else if (!turboNames.has(task)) {
          if (!deps.includes(d)) deps.push(d)
        } else if (!turboDefines(pkg, task)) todos.push(notDefinedHereTodo(d))
        else
          todos.push(
            `dependsOn ${JSON.stringify(d)}: ${pkg} declares no ${task} script — edge dropped`,
          )
        continue
      }
      if (own.has(d)) {
        if (!deps.includes(d)) deps.push(d)
        continue
      }
      if (through.has(d)) continue
      const hop = defFor(d)
      if (hop !== undefined) {
        through.add(d)
        walk(hop.dependsOn ?? [])
      } else if (turboNames.has(d)) todos.push(notDefinedHereTodo(d))
      else if (!deps.includes(d)) deps.push(d)
    }
  }
  walk(def.dependsOn ?? [])

  // `with`: tasks Turbo runs alongside this one (`web#dev` with
  // `api#dev`). An edge to a persistent task is that: vx starts the
  // dependant once the sidecar has spawned, and runs it only when this
  // one runs. An edge to a task that ends would wait for it instead.
  const self = `${sidecars.name}#${name}`
  for (const w of def.with ?? []) {
    const id = sidecarId(w, sidecars.name, rootName)
    const hashAt = id.indexOf('#')
    const pkg = id.slice(0, hashAt)
    const task = id.slice(hashAt + 1)
    if (!sidecars.persistentAt.get(pkg)?.has(task)) {
      todos.push(
        `with ${JSON.stringify(w)}: ${emitted.get(pkg)?.has(task) ? 'not a persistent task' : `${pkg} declares no ${task} script`} — ` +
          'run it beside this one by hand',
      )
      continue
    }
    // Turbo runs a pair that names each other side by side; as two edges
    // they are a cycle core refuses. One edge, the same way round each time.
    if (id === self || (sidecars.withOf.get(id)?.includes(self) && id > self)) continue
    const edge = pkg === sidecars.name ? task : id
    if (!deps.includes(edge)) deps.push(edge)
  }

  const ownEnv = explicitEnv([...inferred, ...envDeps, ...(def.env ?? [])], (e, literal) =>
    todos.push(envGap('env', e, literal)),
  )
  const ownPass = explicitEnv(def.passThroughEnv ?? [], (e, literal) =>
    todos.push(envGap('passThroughEnv', e, literal)),
  )
  // A list with its globals: joined where either takes a name back, else spliced.
  const withGlobals = (kind: 'env' | 'pass', own: readonly string[]): unknown[] => {
    const [field, globalField] =
      kind === 'env' ? ['env', 'globalEnv'] : ['passThroughEnv', 'globalPassThroughEnv']
    const spliced = global(kind)
    if (![...globals[kind], ...own].some((n) => n.startsWith('!')))
      return uniq([...spliced, ...own], hidden(kind))
    const values = hidden(kind).length > 0 ? globals[kind] : (spliced as readonly string[])
    return uniq(
      joinEnv(values, own, (e, name, from) =>
        todos.push(joinGap(from === 'a' ? globalField : field, e, name)),
      ),
    )
  }

  // Turbo's `env` is core's `inputs.env`, passed and keyed; its
  // `passThroughEnv` is `exec.env.passThrough`, passed only. A name that is no
  // shell identifier never reached a task (`sh` drops it) and core refuses it
  // in passThrough.
  const passed = withGlobals('pass', ownPass.names).filter(
    (n) => typeof n !== 'string' || SHELL_NAME.test(n) || /^!?[A-Za-z_*][A-Za-z0-9_*]*$/.test(n),
  )
  // A task's own `!` takes back from its globals and Turbo's builtins too, and
  // from the variables vx gives every task.
  const back = ownPass.taken.filter(
    (t) =>
      VX_ALWAYS_PASSED.some((n) => envCovers(t, n)) ||
      passed.some((n) => typeof n === 'string' && n.includes('*') && mayOverlap(n, t)),
  )
  const passThrough = uniq([
    ...passed.filter((n) => typeof n !== 'string' || !ownPass.taken.some((t) => envCovers(t, n))),
    ...back.map((t) => `!${t}`),
  ])

  const exec: Record<string, unknown> = { command }
  if (passThrough.length > 0) exec['env'] = { passThrough }
  if (persistent) {
    exec['persistent'] = {}
    todos.push(opts.persistentTodo)
  }
  if (interactive) exec['interactive'] = true

  const task: Record<string, unknown> = { exec }
  if (typeof def['description'] === 'string') task['description'] = def['description']
  if (deps.length > 0) task['dependsOn'] = deps

  const files: unknown[] = []
  // `.env` files Turbo hashes although git ignores them; a glob over git's
  // files keyed none of them. Probed too, per package and at the root; named
  // as files, a committed one's edit reaches `--affected`.
  let pkgDotenv = false
  // Any of them below the package root needs the walk.
  let pkgDotenvDeep = false
  const dotenvFiles: string[] = []
  // The root-relative `.env` globs, probed at the workspace root.
  const wsDotenv = [...rootDotenv]
  // The task's own root-relative inputs; globalDependencies, root-relative
  // by definition, join them in inputs.workspaceFiles.
  const wsFiles: string[] = []
  // The positives the task's own `inputs` and `outputs` name: one a `!` takes
  // back stays for `vx lock` to refuse, never dropped as Turbo-ish (M 11-29:
  // turbo() translates to vx and copies no Turbo behaviour). What turbo()
  // adds itself (package.json, global inputs) is dropped as before.
  const named = new Set<unknown>()
  const userNeg = new Set<unknown>()
  const atRoot = pkgDir === '' || pkgDir === '.'
  const asNamed = (neg: boolean, globs: string[]) => {
    for (const g of globs)
      if (neg) userNeg.add(g)
      else named.add(g)
    return globs
  }
  const unlessNamed = <T>(list: readonly T[]): T[] => withoutTakenBackBut(list, named, userNeg)
  if (def.inputs === undefined || def.inputs.length === 0) {
    // Turbo's default input set is every package file, and an empty `inputs` is
    // that default: mapped as no files, it keyed on nothing in the package and
    // an edit replayed a stale build.
    files.push('**/*')
  } else {
    for (const i of def.inputs.map(turboGlobstar)) {
      if (i === '$TURBO_DEFAULT$') {
        files.push('**/*')
        continue
      }
      const neg = i.startsWith('!')
      // Turbo's globs have extglobs and vx's do not, so `src/**/*.@(js|ts)`
      // keyed on nothing and an edit replayed the old build. A positive glob
      // with no safe form widens to every package file; a negation with none is
      // dropped (it would exclude fewer files, never more).
      const vx = minimatchToVx(neg ? i.slice(1) : i, neg)
      if (vx === null) {
        todos.push(`input ${JSON.stringify(i)}: glob syntax vx cannot take — map manually`)
        if (!neg) files.push('**/*')
        continue
      }
      const wax = selfDir(collapseDots(vx), '**/*')
      const translated = (neg ? '!' : '') + wax
      const body = wax
      const up = climbed(translated)
      if (!neg && isDotenvGlob(body)) {
        const atTop = body.startsWith('$TURBO_ROOT$/') ? body.slice('$TURBO_ROOT$/'.length) : up
        if (atTop !== null) {
          wsDotenv.push(atTop)
          const g = body.startsWith('$TURBO_ROOT$/') ? rootGlob(atTop) : atTop
          if (g !== null) wsFiles.push(...asNamed(false, withZeroSegments(g)))
        } else {
          pkgDotenv = true
          if (body.includes('/')) pkgDotenvDeep = true
          dotenvFiles.push(...withZeroSegments(translated))
        }
        continue
      }
      const fromRoot = body.startsWith('$TURBO_ROOT$/')
        ? rootGlob(body.slice('$TURBO_ROOT$/'.length))
        : undefined
      if (typeof fromRoot === 'string') {
        wsFiles.push(...asNamed(neg, withZeroSegments((neg ? '!' : '') + fromRoot)))
      } else if (up !== null) {
        wsFiles.push(...asNamed(neg, withZeroSegments(up)))
      } else if (fromRoot === null || body === '..' || body.startsWith('../')) {
        todos.push(`input ${JSON.stringify(i)}: leaves the workspace — map manually`)
      } else if (i.includes('$TURBO_ROOT$')) {
        todos.push(
          `input ${JSON.stringify(i)}: $TURBO_ROOT$ only maps as a '$TURBO_ROOT$/<path>' ` +
            'prefix (→ inputs.workspaceFiles) — map manually',
        )
      } else {
        // Unkeyed, a root file edit `*\/**` reaches in Turbo replayed a stale hit.
        files.push(...asNamed(neg, withZeroSegments(translated)))
      }
    }
    // Turbo keys the package's own package.json beside any explicit
    // `inputs` (PACKAGE_CONFIG_INPUTS, turborepo#1832), whatever the
    // negations: without it, an edit to its `exports` or `type` replayed
    // the old build. A vx `!` subtracts wherever it sits, so a negation
    // that matches it (`!**/*.json`, `!**`) is dropped: the key widens,
    // which costs hits and never serves a stale one. Exclusions alone
    // narrow nothing in Turbo (turbo 2.11.13 keys package.json alone), and
    // package.json is the positive entry core needs beside them: widened to
    // every package file, an edit Turbo ignores was a miss.
    const pkgJson = (g: string) => new Bun.Glob(g).match('package.json')
    for (let n = files.length - 1; n >= 0; n--) {
      const g = files[n]
      if (typeof g === 'string' && g.startsWith('!') && pkgJson(g.slice(1))) files.splice(n, 1)
    }
    if (!files.some((g) => typeof g === 'string' && !g.startsWith('!') && pkgJson(g)))
      files.push('package.json')
  }
  // Turbo 1's task `dotEnv`: package-relative `.env` files it hashes,
  // gitignored as a rule, so read as files they keyed nothing.
  const dotEnv = (def as { dotEnv?: unknown }).dotEnv
  if (Array.isArray(dotEnv) && dotEnv.some((f) => typeof f === 'string')) {
    pkgDotenv = true
    dotenvFiles.push(...dotEnv.filter((f) => typeof f === 'string' && climbed(f) === null))
  }
  // `**/*` names them already.
  if (!files.includes('**/*')) files.push(...asNamed(false, dotenvFiles))

  const keyEnv = withGlobals('env', withTaken(ownEnv.names, ownEnv.taken))

  // Turbo hashes a root task over the whole repo; core stops a root project's
  // own globs at every member, so as `files` a root `oxlint` over the repo
  // replayed green after a member file broke. A root task's globs are the
  // workspace's, outputs too.
  const head = atRoot ? files.splice(0) : []
  const joined = (g: string) => globalPrepended.has(g)
  const [apartKept, ownKept] = apartTakeBacks<unknown>(
    globals.inputs.filter((g) => !joined(g)),
    [...globals.inputs.filter(joined), ...head, ...wsFiles],
  )
  const kept = new Set([...apartKept, ...ownKept])
  const globalKept = globals.inputs.filter((g) => kept.has(g))
  // A global exclusion dropped for this task cannot leave an opaque
  // preset spread: the task lists the global values itself.
  const inline = globalKept.length !== globals.inputs.length
  const allWs = uniq(
    [
      ...head.filter((e) => typeof e !== 'string' || kept.has(e)),
      ...(inline ? globalKept : global('inputs')),
      ...wsFiles.filter((e) => kept.has(e)),
    ],
    inline ? [] : hidden('inputs'),
  )
  negationsAcrossBases(files, allWs, atRoot ? '' : pkgDir)
  const inputs: Record<string, unknown> = { files: unlessNamed(files) }
  if (allWs.length > 0) inputs['workspaceFiles'] = unlessNamed(allWs)
  if (keyEnv.length > 0) inputs['env'] = keyEnv
  if (pkgDotenv) inputs['runtime'] = [pkgDotenvDeep ? DOTENV_PROBE : DOTENV_PROBE_TOP]
  if (wsDotenv.length > 0) inputs['workspaceRuntime'] = [dotenvGlobsProbe(wsDotenv) ?? DOTENV_PROBE]
  // Turbo keys every task on its inputs, cached or not, and a dependant
  // folds that key: an uncached task's inputs still move its dependants.
  task['inputs'] = inputs
  uncachedOutputs.set(task, turboWrites(def.outputs ?? []))
  if (!cacheEnabled) return { name, todos, task, uses }

  const outFiles: string[] = []
  const zeroed = new Set<string>()
  const wsOutFiles: string[] = []
  // The user's `!` outputs, not the take-backs added below.
  const ownNegated = new Set<string>()
  for (const raw of def.outputs ?? []) {
    // Turbo's grammar: an extglob in `dist/**/*.@(js|mjs)` matched nothing, so
    // a hit restored nothing.
    const mapped = minimatchToVx(turboGlobstar(raw), raw.startsWith('!'))
    if (mapped === null) {
      todos.push(
        `output ${JSON.stringify(raw)}: glob syntax vx cannot take — task runs uncached; ` +
          'declare the exact outputs in a vx.config to cache it',
      )
      return { name, todos, task, uses }
    }
    // A `!` output takes a path back, as Turbo's does: Next's `.next/**` minus
    // `!.next/cache/**` saved the cache and cleaned it before every run while
    // vx outputs could not exclude.
    const neg = mapped.startsWith('!') ? '!' : ''
    // Turbo reads `""`, `"."`, `"./"`, `**` and `**/*` as the whole package
    // and caches every file in it (graphql-hive's `check:build` writes
    // `[""]`). Core refuses `.`, and `**` beside the default `**/*` inputs as
    // the task's own sources; `*/**`, with the `*` its zero segments add,
    // names the same files, which core cleans only where git tracks none.
    const clean = collapseDots(mapped.slice(neg.length))
    const o = WHOLE_PACKAGE.has(clean) ? '*/**' : clean
    const signed = (g: string) => {
      const head = zeroSegments(g)
      const out = head === null ? [neg + g] : [neg + g, neg + head]
      if (head !== null) zeroed.add(neg + head)
      if (neg)
        for (const e of out) {
          ownNegated.add(e)
          userNeg.add(e)
        }
      else for (const e of out) named.add(e)
      return out
    }
    if (o.startsWith('$TURBO_ROOT$/')) {
      wsOutFiles.push(...signed(o.slice('$TURBO_ROOT$/'.length)))
    } else if (climbed(o) !== null) {
      wsOutFiles.push(...signed(climbed(o)!))
    } else if (o.startsWith('../')) {
      todos.push(`output ${JSON.stringify(o)}: leaves the workspace — map manually`)
    } else if (o.includes('$TURBO_ROOT$')) {
      todos.push(
        `output ${JSON.stringify(o)}: $TURBO_ROOT$ only maps as a '$TURBO_ROOT$/<path>' ` +
          'prefix (→ outputs.workspaceFiles) — map manually',
      )
    } else outFiles.push(...signed(o))
  }

  // With git's file list known, a wildcard-first output stays cached as
  // nx() keeps it: core never
  // cleans a committed file. Turbo never cleans, so the untracked files
  // it reaches are named. An X added for `X/**` is judged with it.
  const wild = wildcardOutput(
    outFiles.filter((g) => !zeroed.has(g)),
    opts.tracked?.(pkgDir),
    true,
  )
  if (wild !== undefined && opts.tracked === undefined) {
    todos.push(wildcardTodo(wild))
    return { name, todos, task, uses }
  }
  if (wild !== undefined) todos.push(wildcardCleanTodo(wild))
  const reach = opts.tscReach?.(pkgDir, command)
  if (reach != null) todos.push(reach)
  // tsc re-emits only what its buildinfo calls changed: outside the
  // outputs it survives the clean before a miss, and the miss caches a
  // partial `dist/` (`tsc-buildinfo.ts`).
  if (outFiles.some((g) => !g.startsWith('!'))) {
    const own0 = outFiles.length
    for (const rel of opts.buildInfo?.(pkgDir, command) ?? [])
      if (!covers(outFiles, rel)) outFiles.push(literalGlob(rel))
    addedOutputs.set(task, new Set(outFiles.slice(own0)))
    // A tsc this task runs unseen (a wrapper script) is named, not guessed.
    const own = opts.ownBuildInfo?.(pkgDir)
    // An output names a directory too: `dist` holds `dist/x`.
    const deep = [...outFiles, ...outFiles.map((g) => `${g}/**`)]
    if (
      own != null &&
      !covers(deep, own.info) &&
      (covers(deep, own.outDir) || covers(deep, `${own.outDir}/index.js`))
    )
      todos.push(
        `tsconfig.json keeps tsc's buildinfo at ${own.info}, outside the outputs, and emits into ${own.outDir}, an output: ` +
          'vx empties the outputs before a miss, so a tsc this task runs emits only what its buildinfo calls changed — ' +
          `if it runs tsc, add "${own.info}" to the outputs`,
      )
  }
  // An output over the project's own package.json (trpc's builds list it:
  // tsdown rewrites `exports`) is taken back and keeps the cache, as nx() does.
  // The build rewrites an input the key folds, so its identical rewrite counts
  // as unchanged ('mutable'). tshy rewrites it on every build, listed or not:
  // trigger.dev's 10 tshy builds were never saved, nor their 14 dependants.
  const takeBacks = ownFileTakeBacks(outFiles, opts.ownConfig?.(pkgDir))
  outFiles.push(...takeBacks)
  const rewritesManifest = takeBacks.includes('!package.json') || TSHY.test(command)

  if (atRoot) wsOutFiles.unshift(...outFiles.splice(0))
  const ownBefore = new Set([...outFiles, ...wsOutFiles])
  negationsAcrossBases(outFiles, wsOutFiles, atRoot ? '' : pkgDir)
  for (const g of [...outFiles, ...wsOutFiles])
    if (g.startsWith('!') && !ownBefore.has(g)) ownNegated.add(g)
  // Sorted here, before the passes that take them back from other tasks'
  // inputs, so those `!` entries come in this order too (`sortOrderFree`).
  const outputs: Record<string, unknown> = {
    files: unlessNamed(outFiles).sort(negationsLast),
  }
  const ws = unlessNamed(wsOutFiles).sort(negationsLast)
  if (ws.length > 0) outputs['workspaceFiles'] = ws
  task['outputs'] = outputs
  todos.push(...dropOwnOutputInputs(task, atRoot ? '' : pkgDir, 'Turbo'))
  // A path a `!` output takes back is still written by the task, often
  // not gitignored (`dist/skip`): as its own input it changed after the
  // key was taken, so no run was saved, and no dependant's either. One
  // over a committed file is source (`*/**` minus `!src/**`, medusa's):
  // Turbo keys it, and taken back an edit there replayed the old build.
  // Without git's list, no `!` is known to hold only what the task writes.
  const subtract = (field: 'files' | 'workspaceFiles', from: readonly string[]) => {
    const list = inputs[field] as unknown[] | undefined
    const tracked = opts.tracked?.(field === 'files' ? pkgDir : '').files
    if (tracked === undefined) return
    const negs = from.filter(
      (g) =>
        ownNegated.has(g) &&
        !list?.includes(g) &&
        !tracked.some((f) => outputCovers(g.slice(1), f)),
    )
    if (list !== undefined && negs.length > 0) inputs[field] = unlessNamed([...list, ...negs])
  }
  subtract('files', outputs['files'] as string[])
  subtract('workspaceFiles', ws)
  task['cache'] = true
  // In place: the ignored-path passes hold this object.
  if (rewritesManifest) inputs['stability'] = { strategy: 'mutable' }

  return { name, todos, task, uses }
}
