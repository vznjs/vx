// `@vzn/vx-migrate` — a Turbo repo under vx with nothing written.
//
// Fills the `project` stage: every package the workspace discovers is given
// the tasks turbo.json + its package.json scripts define, mapped by the same
// mapper `bunx @vzn/vx-migrate` renders files from — so what runs here is
// what a migration would have written, plus Turbo's global fields and
// implicit hash inputs, inlined into each task (a written config carries
// none). `vx lock` maps and records it; a run reads the lock. An env
// wildcard stays a pattern, which each run matches.
// A task the package's own vx.config already declares wins; the plugin never
// overwrites a user's hand.

import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { type DependencyRule, turboBoundaryRules } from '../dependency-rules.js'
import type { ProjectMeta, VxPlugin } from '@vzn/vx'
import type { PackageMeta } from '../packages.js'
import { memberProjects, withManifests } from '../manifests.js'
import { refuseUnknownOptions, UserError, type PluginOptionKinds } from '@vzn/vx'
import { type AdoptionRun, adoptionPlugin } from '../adoption-plugin.js'
import type { AdoptionMapping } from '../mapping-cache.js'
import { collectShared } from '../refused-outputs.js'
import { collectGaps } from '../plugin-gaps.js'
import { trackedKinds } from '../tracked-outputs.js'
import { packageScripts, relPosix } from '../paths.js'
import {
  onceReader,
  ownBuildInfo,
  type ReadText,
  tscBuildInfo,
  undeclaredTscTodo,
} from '../tsc-buildinfo.js'
import type * as TurboMap from './turbo-map.js'
import type { TurboMappedProject } from './turbo-map.js'
import { microfrontendsConfigs, rootTaskProject, turboConfigFile } from './turbo-reads.js'
import { pnpmIncludeTexts } from '../script-command.js'

/** The note every persistent task carries; like every gap, reported once per run for all its tasks. */
const PERSISTENT_NOTE =
  'persistent in turbo.json — vx runs them as persistent tasks that are ready on spawn; ' +
  'add `exec.persistent.readyWhen` in a vx.config to gate dependents on their output'

export interface TurboPluginOptions {
  /**
   * Where turbo.json lives. Defaults to the workspace root; a repo whose
   * turbo.json sits elsewhere names the directory here, relative to the workspace
   * root or absolute.
   */
  readonly root?: string
}

/** Each option `TurboPluginOptions` names, with its kind: derived from the type, so the two cannot drift. */
const TURBO_PLUGIN_KEYS: PluginOptionKinds<TurboPluginOptions> = {
  root: 'string',
}

/**
 * The plugin: the adoption skeleton over `mapTurboWorkspace`, one mapping
 * per run (`adoption-plugin.ts` says why).
 */
export function turbo(options: TurboPluginOptions = {}): VxPlugin {
  refuseUnknownOptions('turbo()', options, TURBO_PLUGIN_KEYS)
  if (options.root === '') throw new UserError('turbo() option "root" is a directory, not empty')
  // Against the workspace root, as vx reads every path: against the cwd,
  // `vx run` from a package dir read another directory.
  const rootOf = (workspaceRoot: string): string =>
    options.root === undefined ? workspaceRoot : path.resolve(workspaceRoot, options.root)
  return adoptionPlugin(
    import.meta,
    (ctx) => run(rootOf(ctx.workspaceRoot), ctx.projects),
    // At the workspace root only: a claim is a root name (a `root` elsewhere
    // is not claimed; its edits select as any unowned file does).
    options.root === undefined ? ['turbo.json', 'turbo.jsonc'] : [],
    {
      async config(workspace, ctx) {
        // A run reads no turbo.json (it reads only the locks); `vx lock`
        // reads `boundaries`, the rules it checks.
        if (ctx.lock && workspace.run?.rules?.dependencies === undefined) {
          const rules = await boundaryRules(rootOf(ctx.workspaceRoot))
          if (rules !== undefined)
            workspace.run = {
              ...workspace.run,
              rules: { ...workspace.run?.rules, dependencies: rules },
            }
        }
        // `TURBO_CONCURRENCY` (`10`, `50%` of the cores): Turbo's environment.
        // turbo.json's `concurrency` is not read.
        const concurrency = envConcurrency(Bun.env['TURBO_CONCURRENCY'])
        if (workspace.run?.concurrency === undefined && concurrency !== undefined)
          workspace.run = { ...workspace.run, concurrency }
        // `TURBO_FORCE` (`true` or `1`, as Turbo reads it) is `turbo run --force`.
        const force = Bun.env['TURBO_FORCE']?.trim()
        if (force === 'true' || force === '1')
          workspace.cache = { ...workspace.cache, policy: forcedPolicy(workspace.cache?.policy) }
        // `turbo run --affected` compares with TURBO_SCM_BASE when set, and
        // on GitHub Actions with what the event names.
        const base = Bun.env['TURBO_SCM_BASE']?.trim() || githubActionsBase(ctx.workspaceRoot)
        if (base) ctx.setBranch({ base })
        // ...up to TURBO_SCM_HEAD. vx's head is the checkout (HEAD and its
        // working tree): a head at HEAD's commit is that, any other is said.
        const head = Bun.env['TURBO_SCM_HEAD']?.trim()
        if (head && !atHead(rootOf(ctx.workspaceRoot), head))
          ctx.warn(
            `TURBO_SCM_HEAD (${head}) is not the checked-out commit: --affected compares ` +
              `the base with the checkout, so check out ${head} to compare with it.`,
          )
      },
      // Turbo's packages are the package manager's members, each a project
      // with no vx.config written. `//#task` keys run on the root, as Turbo
      // runs them: named here, the root is a project too (a create-turbo
      // repo's `//#format`). A package that holds the root's name keeps it,
      // and the mapping's note says so.
      async discover(ctx) {
        const members = await memberProjects(ctx.workspaceRoot)
        if (options.root !== undefined) return members
        const named = await rootTaskProject(ctx.workspaceRoot)
        if (named === null) return members
        const rootDir = path.resolve(named.dir)
        const known = [...ctx.projects, ...members.map((m) => ({ name: m.name, dir: m.dir }))]
        const taken = known.some((m) => m.name === named.name && path.resolve(m.dir) !== rootDir)
        return taken ? members : [...members.filter((m) => path.resolve(m.dir) !== rootDir), named]
      },
    },
    ['package.json', 'turbo.json', 'turbo.jsonc'],
  )
}

const UNKNOWN_SHA = '0'.repeat(40)

/** Whether `ref` names HEAD's commit. */
function atHead(root: string, ref: string): boolean {
  // An option is no ref; rev-parse prints `--end-of-options` back (git 2.43).
  if (ref.startsWith('-')) return false
  const proc = Bun.spawnSync(['git', 'rev-parse', 'HEAD', `${ref}^{commit}`], {
    cwd: root,
    stderr: 'ignore',
  })
  const [head, at] = proc.stdout.toString().split('\n')
  return proc.exitCode === 0 && head === at
}

/** HEAD's parents, as its commit lists them: a shallow clone has no `HEAD^1` to resolve. */
function headParents(root: string): string[] {
  const proc = Bun.spawnSync(['git', 'cat-file', 'commit', 'HEAD'], { cwd: root, stderr: 'ignore' })
  const [head = ''] = proc.stdout.toString().split('\n\n', 1)
  return [...head.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]!)
}

/**
 * Turbo's `--affected` base on GitHub Actions when `TURBO_SCM_BASE` is
 * unset (`get_github_base_ref`): a pull request's `GITHUB_BASE_REF` (vx
 * takes the commit its merge checkout is built on, else the event's base
 * commit, else `origin/<ref>`), else
 * the push event's `before`, or the parent of its first commit when the
 * push is new or forced. vx guessed `origin/HEAD`, which on a push to the
 * default branch is the commit itself: nothing was affected where Turbo
 * ran the pushed commits' packages. Turbo's
 * `futureFlags.githubActionsRemoteBaseRefFallback` is turbo.json's, which a
 * run does not read.
 */
function githubActionsBase(root: string): string | undefined {
  if (!Bun.env['GITHUB_ACTIONS']) return undefined
  const ref = Bun.env['GITHUB_BASE_REF']
  const event = actionsEvent()
  // An Actions checkout holds no branch named GITHUB_BASE_REF: the event's
  // base commit is the base, else the remote branch (core fetches it).
  if (ref) {
    const sha = event?.pull_request?.base?.sha
    if (typeof sha !== 'string' || sha === '') return `origin/${ref}`
    // The event's base can be main as it was when the request was opened:
    // everything merged since was affected too.
    const [onto, merged] = headParents(root)
    return onto !== undefined && merged === event?.pull_request?.head?.sha ? onto : sha
  }
  if (event === undefined) return undefined
  const before = typeof event.before === 'string' ? event.before : ''
  if (before === UNKNOWN_SHA || event.forced === true) {
    const commits = Array.isArray(event.commits) ? event.commits : []
    const id = (commits[0] as { id?: unknown } | undefined)?.id
    return commits.length > 0 && commits.length < 2048 && typeof id === 'string'
      ? `${id}^`
      : undefined
  }
  return before === '' ? undefined : before
}

type ActionsEvent = {
  before?: unknown
  forced?: unknown
  commits?: unknown
  pull_request?: { base?: { sha?: unknown }; head?: { sha?: unknown } }
}

function actionsEvent(): ActionsEvent | undefined {
  const eventPath = Bun.env['GITHUB_EVENT_PATH']
  if (!eventPath) return undefined
  try {
    return JSON.parse(readFileSync(eventPath, 'utf8')) as ActionsEvent
  } catch {
    return undefined
  }
}

function envConcurrency(value: string | undefined): number | undefined {
  const c = value?.trim()
  if (c === undefined || c === '' || c === '0') return undefined
  const pct = /^(\d+)%$/.exec(c)
  const n = pct
    ? Math.max(1, Math.floor((availableParallelism() * Number(pct[1])) / 100))
    : Number(c)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

/** turbo.json's `boundaries` as vx dependency rules; none without the file or a rule. */
async function boundaryRules(root: string): Promise<DependencyRule[] | undefined> {
  const file = await turboConfigFile(root)
  if (file === null) return undefined
  let raw: Record<string, unknown>
  try {
    raw = (Bun.JSONC.parse(await Bun.file(file).text()) ?? {}) as Record<string, unknown>
  } catch {
    return undefined // the mapping refuses the file, naming it
  }
  const { rules } = turboBoundaryRules(raw)
  return rules.length > 0 ? rules : undefined
}

/**
 * A policy with every read off, as `--force` is: no hit is replayed. The
 * remote is written only where the workspace's own policy names it, so a
 * laptop's forced run never writes the cache CI reads.
 */
function forcedPolicy(spec = ''): string {
  const flags = new Map([
    ['local', 'w'],
    ['remote', ''],
  ])
  for (const seg of spec.split(',')) {
    if (seg.trim() === '') continue
    const m = /^(local|remote):([rw]*)$/.exec(seg.trim())
    if (m === null) return spec // core refuses it, naming `cache.policy`
    flags.set(m[1]!, m[2]!.replace('r', ''))
  }
  return [...flags].map(([layer, f]) => `${layer}:${f}`).join(',')
}

const textOf = (file: string): Promise<string> =>
  Bun.file(file)
    .text()
    .catch(() => '\0absent')

/**
 * Everything the mapping reads: the root's and each package's
 * `turbo.json` / `turbo.jsonc`, every package manifest, the root's,
 * `.yarnrc.yml`, `.yarnrc`, `.npmrc`, `pnpm-workspace.yaml` and the microfrontends configs.
 */
async function run(root: string, all: readonly ProjectMeta[]): Promise<AdoptionRun> {
  // Turborepo runs no script of a member without a name.
  const metas = (await withManifests(all)).filter(
    (m) => m.packageJson.name || path.resolve(m.dir) === path.resolve(root),
  )
  const dirs = [root, ...metas.map((m) => m.dir)]
  const [configs, yarnrc, rootManifest, hookConfigs] = await Promise.all([
    Promise.all(
      dirs.flatMap((d) => ['turbo.json', 'turbo.jsonc'].map((f) => textOf(path.join(d, f)))),
    ),
    textOf(path.join(root, '.yarnrc.yml')),
    textOf(path.join(root, 'package.json')),
    // Whether the manager runs `pre` / `post` hooks, so whether they fold.
    Promise.all(
      ['.npmrc', '.yarnrc', 'pnpm-workspace.yaml'].map((f) => textOf(path.join(root, f))),
    ),
  ])
  // The tsconfigs a `tsc` script reads are the mapping's inputs too.
  const tsc = onceReader()
  for (const m of metas)
    for (const s of Object.values(packageScripts(m)))
      if (typeof s === 'string' && /\btsc\b/.test(s)) tscBuildInfo(tsc.read, m.dir, s)
  return {
    name: 'turbo',
    spareTracked: true,
    reads: [
      JSON.stringify(dirs),
      process.env['TURBO_ENV_MODE'] ?? '',
      ...configs,
      yarnrc,
      // Whether pnpm or npm runs a script's `pre` / `post` hooks (`runsScriptHooks`).
      ...hookConfigs,
      ...pnpmIncludeTexts(root),
      // Its dependencies are global inputs, a member or not; its `packageManager` names who runs hooks.
      rootManifest,
      JSON.stringify(microfrontendsConfigs(root, dirs)),
      // A config file added beside mapped tasks changes what an output may cover.
      JSON.stringify(metas.map((m) => [m.name, m.dir, m.packageJson, m.configPath])),
      JSON.stringify([...tsc.texts]),
    ],
    map: (tracked) => mapAll(root, metas, tracked, tsc.read),
  }
}

/**
 * The mapping indexed by package name. The stage visits every package and each
 * visit looked its package up with a linear scan over the mapping — a million
 * comparisons on a 1,000-package workspace, a third of the stage's cost there.
 */
async function mapAll(
  root: string,
  metas: readonly PackageMeta[],
  trackedFiles: () => Promise<readonly string[] | null>,
  read: ReadText,
): Promise<AdoptionMapping> {
  const tracked = await trackedFiles()
  const configs = new Map(
    metas.flatMap((m) =>
      m.configPath === null ? [] : [[relPosix(root, m.dir), path.basename(m.configPath)] as const],
    ),
  )
  // Only a mapping the kept one no longer holds loads the mapper.
  const { mapTurboWorkspace } = require('./turbo-map.js') as typeof TurboMap
  const byDir = new Map(metas.map((m) => [m.dir, m]))
  const mapped = await mapTurboWorkspace(root, metas, {
    // Inline: the values themselves.
    splice: (_kind, values) => values,
    persistentTodo: PERSISTENT_NOTE,
    live: true,
    envMode: process.env['TURBO_ENV_MODE'] ?? '',
    ...(tracked === null ? {} : { tracked: trackedKinds(tracked) }),
    ownConfig: (rel) => configs.get(rel === '.' ? '' : rel) ?? null,
    buildInfo: (rel, command) => tscBuildInfo(read, path.join(root, rel), command),
    ownBuildInfo: (rel) => ownBuildInfo(read, path.join(root, rel)),
    tscReach: (rel, command) => {
      const meta = byDir.get(path.join(root, rel))
      return meta === undefined ? null : undeclaredTscTodo(read, meta, metas, command, root)
    },
  })
  const byName = new Map<string, TurboMappedProject>()
  for (const project of mapped.projects) byName.set(project.name, project)
  const rootDir = path.resolve(root)
  const shared = collectShared(mapped.projects, {
    // As turbo.json names them: a root task is `//#task`, one package's a bare name.
    id: (p, t) =>
      metas.length === 1 ? t.name : `${path.resolve(p.dir) === rootDir ? '//' : p.name}#${t.name}`,
    output: (glob, place) => (place === 'workspace' ? `$TURBO_ROOT$/${glob}` : glob),
    fix: 'give each task its own `outputs` in turbo.json, then run `vx lock` again',
  })
  return { byName, gaps: collectGaps(mapped.projects, mapped.notes), shared }
}
