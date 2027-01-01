// Nx → vx mapping over the RESOLVED project graph, shared by the two
// consumers: `bunx @vzn/vx-migrate --from nx` writes it to files, and the
// `nx()` plugin runs it at `vx lock`. Static by design: targets that Nx plugins
// infer at runtime are whatever the graph says. Named inputs expand from
// nx.json when readable; the graph's dependency edges are ignored (vx's
// package edges come from a lockfile plugin, which installs what the
// manifests name) except for one report line counting edges with no
// manifest counterpart.
//
// Executors: `nx:run-commands`, a plain `command` and `nx:run-script` are
// shell; `nx:noop` is a group; an executor the workspace translates
// (`nx({ executors })`) is the command its function returns; every other
// executor runs through this package's `nx-exec` bin with the executor and
// its resolved options on the command line (design:
// docs/design/nx-unchanged-2026-09.md). A
// configuration is a task of its own, `<target>:<configuration>`; the
// default configuration is folded into the base task.

import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  type Duration,
  type GeneratedProject,
  type GeneratedTask,
  isLiteralPattern,
  UserError,
} from '@vzn/vx'
import type { PackageMeta } from '../packages.js'
import { refuseTaskNames } from '../plugin-gaps.js'
import { withoutTakenBackBut } from '../glob-grammar.js'
import { manifestGraph, type ManifestGraph } from '../manifest-graph.js'
import { guardOutputs, mapRunCommands, NX_ENV_READY, shellQuote } from '../nx-command.js'
import {
  inScriptShell,
  pnpmSynced,
  npmConfigVars,
  npmVarsNamed,
  type Owner,
  runByManager,
  runsScriptHooks,
  scriptCommand,
  yarnPnp,
} from '../script-command.js'
import {
  ownFileTakeBacks,
  excludeSiblingOutputs,
  excludeWorkspaceOutputs,
  resolveSharedOutputs,
  declareRewritten,
  uncachedOutputs,
  resolveSharedWorkspaceOutputs,
  wildcardOutput,
  wildcardTodo,
  uncache,
} from '../shared-outputs.js'
import { gitIgnored, type TrackedKinds } from '../tracked-outputs.js'
import { isRecord, packageScripts, relPosix } from '../paths.js'
import { withLernaOrder } from './lerna.js'
import { mapNxDeps, matchNxProjects, type TaskNameFor } from './nx-deps.js'
import {
  committedDotenv,
  dotenvCandidates,
  existingDotenv,
  listDotenv,
  ownerTargetOf,
} from './nx-dotenv.js'
import { emptyNxInputs, expandNxInputs } from './nx-inputs.js'
import { dotenvGlobsProbe } from '../dotenv-probe.js'
import { planNxUpstream, type NxUpstream } from './nx-upstream.js'
import {
  mapNxOutputs,
  nxDefaultOutputs,
  nxOutputOptions,
  nxProjectOutputs,
  nxTargetOutputs,
} from './nx-outputs.js'

const PLACEHOLDER = "echo 'TODO(vx-migrate): fill in' && exit 1"

interface NxTarget {
  executor?: string
  command?: string
  options?: Record<string, unknown>
  configurations?: Record<string, Record<string, unknown>>
  defaultConfiguration?: string
  inputs?: unknown[]
  outputs?: string[]
  dependsOn?: unknown[]
  cache?: boolean
  continuous?: boolean
  /** Nx 24: how a continuous target's waiters tell it is ready. */
  readyWhen?: unknown
  parallelism?: boolean
  syncGenerators?: unknown[]
  metadata?: { nonAtomizedTarget?: unknown }
}

interface NxNode {
  name?: string
  data?: {
    root?: string
    tags?: unknown[]
    namedInputs?: Record<string, unknown[]>
    targets?: Record<string, NxTarget>
    metadata?: { targetGroups?: unknown }
  }
}

type NxEdge = { source?: string; target?: string; type?: string }

/** The two shapes a graph file takes, reduced to the one the mapper reads. */
export interface NxGraph {
  nodes: Record<string, NxNode>
  dependencies: unknown
}

/**
 * Both `{ graph: { nodes, dependencies } }` (`nx graph --file`) and
 * top-level `{ nodes, dependencies }` (Nx's own cache) exist across nx
 * versions. `label` names the source in the error.
 */
export function parseNxGraph(text: string, label: string): NxGraph {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new UserError(`failed to parse ${label}: ${msg}`)
  }
  // `?.`: a file of `null` is JSON, and read as an object it threw a bare
  // TypeError instead of naming the shape it wanted.
  const g = ((parsed as { graph?: unknown } | null)?.graph ?? parsed) as {
    nodes?: unknown
    dependencies?: unknown
  }
  const nodes = g?.nodes
  if (typeof nodes !== 'object' || nodes === null) {
    throw new UserError(
      `${label}: unrecognized shape — expected { graph: { nodes, dependencies } } ` +
        'or { nodes, dependencies }',
    )
  }
  checkNxNodes(nodes as Record<string, unknown>, label)
  for (const node of Object.values(nodes as Record<string, NxNode>)) {
    const targets = node.data?.targets ?? {}
    for (const [name, target] of Object.entries(targets)) {
      const canonical = target.executor === undefined ? undefined : LEGACY[target.executor]
      if (canonical !== undefined) target.executor = canonical
      // Nx's own normalization (`target-normalization`): a target with
      // neither runs its dependencies, or is nothing and is dropped. A graph
      // that skipped it (an older export) wrote a failing placeholder.
      if (target.executor === undefined && target.command === undefined) {
        if ((target.dependsOn ?? []).length > 0) target.executor = 'nx:noop'
        else delete targets[name]
      }
    }
  }
  return { nodes: nodes as Record<string, NxNode>, dependencies: g.dependencies }
}

/**
 * Nx 15–16's names for its own executors, which a graph keeps as the
 * project wrote them: each re-exported `nx:`'s, and a migration read
 * them as unknown executors, a failing placeholder each.
 */
const LEGACY: Readonly<Record<string, string>> = {
  '@nrwl/workspace:run-commands': 'nx:run-commands',
  '@nx/workspace:run-commands': 'nx:run-commands',
  '@nrwl/workspace:run-script': 'nx:run-script',
  '@nx/workspace:run-script': 'nx:run-script',
}

/** Every dependency name the root package.json declares; none without one. */
async function rootDependencies(root: string): Promise<ReadonlySet<string>> {
  const pkg = (await Bun.file(path.join(root, 'package.json'))
    .json()
    .catch(() => null)) as Record<string, unknown> | null
  const names = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = pkg?.[field]
    if (deps && typeof deps === 'object') for (const n of Object.keys(deps)) names.add(n)
  }
  return names
}

/**
 * The shape of every node field the mapper reads, refused by name. A
 * number where the graph holds a list reached the mapper's loops as a
 * TypeError: `"dependsOn": true` threw `true is not iterable`, as
 * turbo.json's reader did.
 */
function checkNxNodes(nodes: Record<string, unknown>, label: string): void {
  const refuse = (at: string, what: string): never => {
    throw new UserError(`${label}: ${at} must be ${what}`)
  }
  const optional = (v: unknown, at: string, ok: (v: unknown) => boolean, what: string): void => {
    if (v !== undefined && !ok(v)) refuse(at, what)
  }
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string')
  const entries = (v: unknown) =>
    Array.isArray(v) && v.every((x) => typeof x === 'string' || isRecord(x))
  for (const [id, node] of Object.entries(nodes)) {
    const at = `nodes.${JSON.stringify(id)}`
    if (!isRecord(node)) refuse(at, 'an object')
    const n = node as Record<string, unknown>
    optional(n['name'], `${at}.name`, (v) => typeof v === 'string', 'a string')
    optional(n['data'], `${at}.data`, isRecord, 'an object')
    const data = (n['data'] ?? {}) as Record<string, unknown>
    optional(data['root'], `${at}.data.root`, (v) => typeof v === 'string', 'a string')
    optional(data['targets'], `${at}.data.targets`, isRecord, 'an object of targets')
    checkNamedInputs(data['namedInputs'], `${at}.data.namedInputs`, label)
    for (const [name, target] of Object.entries((data['targets'] ?? {}) as object)) {
      const t = `${at}.data.targets.${JSON.stringify(name)}`
      if (!isRecord(target)) refuse(t, 'an object')
      const tt = target as Record<string, unknown>
      optional(tt['dependsOn'], `${t}.dependsOn`, entries, 'an array of targets')
      optional(tt['inputs'], `${t}.inputs`, entries, 'an array of inputs')
      optional(tt['outputs'], `${t}.outputs`, strings, 'an array of strings')
      optional(tt['options'], `${t}.options`, isRecord, 'an object')
      for (const k of ['executor', 'command'])
        optional(tt[k], `${t}.${k}`, (v) => typeof v === 'string', 'a string')
    }
  }
}

/**
 * `namedInputs` as the mapper expands them: each name a list of inputs.
 * A name holding an object or a number reached the expansion's loop and
 * printed `TypeError: {} is not iterable` with its stack (fuzzed).
 */
function checkNamedInputs(v: unknown, at: string, label: string): void {
  if (v === undefined) return
  if (!isRecord(v)) throw new UserError(`${label}: ${at} must be an object of named inputs`)
  for (const [name, members] of Object.entries(v))
    if (!Array.isArray(members) || members.some((x) => typeof x !== 'string' && !isRecord(x)))
      throw new UserError(`${label}: ${at}.${JSON.stringify(name)} must be an array of inputs`)
}

export interface MapNxOptions {
  /** nx.json's legacy `cacheableOperations`, for a graph whose targets carry no `cache` field. */
  readonly cacheable: ReadonlySet<string>
  /**
   * The projects whose tasks will exist (the plugin's workspace packages).
   * Absent, every mapped project's do: the CLI writes a config for each.
   */
  readonly attached?: ReadonlySet<string>
  /**
   * What git tracks under a root-relative project directory: a
   * wildcard-first output of a kind it has none of stays cached, as in
   * `turbo()`. Absent, every wildcard-first output runs uncached.
   */
  readonly tracked?: (rel: string) => TrackedKinds
  /**
   * The config file name a root-relative project's mapped tasks live beside
   * (null: none), which core holds an output to. Absent, every spelling.
   */
  readonly ownConfig?: (rel: string) => string | null
  /**
   * A script's `npm_package_name` / `npm_package_version`: `vx-migrate`
   * reads them from the manifest it imports (`{ raw: 'pkg.version' }`), so a
   * bump reaches a written config, as `turbo()`'s mapper does; absent, the
   * values themselves (the plugin re-maps on a manifest edit).
   */
  readonly manifestField?: (path: string, text?: boolean) => unknown
  /** `MapTurboOptions.filesRead`, for a written config. */
  readonly filesRead?: (dir: string) => ReadonlySet<string>
  /**
   * A one-shot migration (`bunx @vzn/vx-migrate`), not the live plugin:
   * `nx-release-publish` is not written, and the notes and TODOs speak to
   * a written config. Executors are `nx-exec` lines either way.
   */
  readonly migration?: boolean
  /**
   * The workspace's own translation of an executor to a command, by
   * executor name; one that returns undefined leaves the target to
   * `nx-exec`. The live plugin's only: a migration writes no function.
   */
  readonly executors?: NxExecutors
  /**
   * The root lockfile when no plugin claims it (the live plugin's only):
   * core keys no lockfile, so an `externalDependencies` input keys the
   * file. Absent, a lockfile plugin keys the dependencies (a migration
   * declares one).
   */
  readonly lockfile?: string
}

/** One target of a translated executor, as the graph resolved it. */
export interface NxExecutorTarget {
  readonly executor: string
  readonly project: string
  /** The project's directory, workspace-root-relative (`.` at the root). */
  readonly projectRoot: string
  readonly target: string
  /** Set for a `<target>:<configuration>` task; the default one is folded into the base task. */
  readonly configuration: string | undefined
  /** The resolved options, the configuration's merged over the target's. */
  readonly options: Readonly<Record<string, unknown>>
}

/** What a translated target runs as. The command runs in the project dir. */
export interface NxExecutorTranslation {
  readonly command: string
  /** `exec.timeout`, a duration with its unit (`'10m'`). */
  readonly timeout?: Duration
  /** Defined in the task's environment, as a run-commands `env` is. */
  readonly env?: Readonly<Record<string, string>>
}

/** Undefined runs the target through `nx-exec`, as an untranslated executor does. */
export type NxExecutorTranslator = (target: NxExecutorTarget) => NxExecutorTranslation | undefined

export type NxExecutors = Readonly<Record<string, NxExecutorTranslator>>

/** Executors the mapper translates itself, which a workspace function may not claim. */
export const BUILTIN_EXECUTORS: ReadonlySet<string> = new Set([
  'nx:noop',
  'nx:run-commands',
  'nx:run-script',
  ...Object.keys(LEGACY),
])

/** The options with what the mapper reads itself: the root's dependency names. */
type MapOpts = MapNxOptions & {
  readonly rootDeps: ReadonlySet<string>
  /** The root TypeScript config Nx folds into every task's hash, if any. */
  readonly rootTsConfig: string | undefined
  readonly pnp: boolean
  /** `pnpmSynced` of a script in a directory. */
  readonly synced: (script: string, dir: string) => string | undefined
  /** `inScriptShell` of a command in a directory. */
  readonly inShell: (command: string, dir: string) => string | undefined
  /** The manager owning a directory, where it runs `pre` / `post` hooks; false where none (`runsScriptHooks`). */
  readonly hooks: (dir: string) => string | false
  /** Tasks per `syncGenerators` list, said once in the notes. */
  readonly syncTasks: Map<string, number>
  /** Root-relative outputs git ignores (`ignoredOutputs`); unknown without git. */
  readonly ignoredOutputs: ReadonlySet<string> | undefined
}

export interface NxMapping {
  readonly projects: GeneratedProject[]
  /** Workspace-wide gaps, one line each. */
  readonly notes: string[]
  /**
   * The Nx target each task came from: `id` (`lib:build`), and `of`, the one
   * target it is a part of. A target's configurations share `of`, and so do
   * the specs an atomizer split it into: nobody wrote those as two targets.
   */
  readonly targets: WeakMap<GeneratedTask, { readonly id: string; readonly of: string }>
}

/** A command that still runs Nx or Lerna (`nx-exec`, `nx-env`, `nx exec`, `lerna run`) or reads what they set. */
const RUNS_NX = /(?:^|[\s;&|('"/])(?:nx(?:-exec|-env)?|lerna)\s|NX_TASK_TARGET_|LERNA_PACKAGE_NAME/

/**
 * A node's tags as vx takes them: a blank one would be refused at load, and
 * `npm:public` / `npm:private` are Nx's own, read off package.json.
 */
export function nxTags(node: NxNode | undefined): string[] {
  const tags = node?.data?.tags
  return Array.isArray(tags)
    ? tags.filter(
        (t): t is string =>
          typeof t === 'string' && t.trim() !== '' && t !== 'npm:public' && t !== 'npm:private',
      )
    : []
}

/**
 * The outputs of every project whose input Nx never hashes: git tracks nothing
 * under it and ignores it, as Nx's file map skips gitignored files (a changed
 * `dist` file is a hit under Nx 23.3). One untracked but not ignored is in Nx's
 * file map, so an input under it is hashed: taken for ignored, `build` keyed on
 * no file and a generated source's edit replayed (stale hit). One `git
 * check-ignore` per mapping.
 */
async function ignoredOutputs(
  root: string,
  nodes: Readonly<Record<string, NxNode>>,
  tracked: (rel: string) => TrackedKinds,
): Promise<ReadonlySet<string>> {
  const untracked = new Set<string>()
  for (const [nodeName, node] of Object.entries(nodes)) {
    const rel = normRel(node?.data?.root ?? '')
    for (const o of nxProjectOutputs(node?.data?.targets, rel || '.', node?.name ?? nodeName)) {
      const dir = path.posix.dirname(o)
      if (
        tracked(o).files.length === 0 &&
        !tracked(dir).files.includes(dir === '.' ? o : o.slice(dir.length + 1))
      )
        untracked.add(o)
    }
  }
  // A missing `dist` matches a `dist/` rule only spelled as a directory.
  // Either spelling counts, whatever is on disk: the answer is locked, and a
  // fresh clone has no `dist` at all.
  const hit = await gitIgnored(
    root,
    [...untracked].flatMap((o) => [o, `${o}/`]),
  )
  return new Set([...untracked].filter((o) => hit.has(o) || hit.has(`${o}/`)))
}

function normRel(p: string): string {
  return p === '' || p === '.' ? '.' : p.replace(/\/$/, '')
}

export async function mapNxWorkspace(
  root: string,
  metas: readonly PackageMeta[],
  graph: NxGraph,
  opts: MapNxOptions,
): Promise<NxMapping> {
  const byRel = new Map(metas.map((m) => [normRel(relPosix(root, m.dir)), m.packageJson]))
  const nodeMap = await withLernaOrder(
    root,
    graph.nodes,
    (await readNxJson(root).catch(() => null))?.json,
    async (rel) =>
      (byRel.get(normRel(rel)) as Record<string, unknown> | undefined) ??
      (await Bun.file(path.join(root, rel, 'package.json'))
        .json()
        .catch(() => undefined)),
  )
  const g = graph

  const { namedInputs, cacheable, globalSync } = await readNxJsonFacts(root)
  const hookMemo = new Map<string, Owner>()
  const mapOpts: MapOpts = {
    ...opts,
    cacheable: new Set([...opts.cacheable, ...cacheable]),
    rootDeps: await rootDependencies(root),
    rootTsConfig: ['tsconfig.base.json', 'tsconfig.json'].find((f) =>
      existsSync(path.join(root, f)),
    ),
    pnp: yarnPnp(root),
    synced: (script, dir) => pnpmSynced(script, dir, hookMemo),
    inShell: (command, dir) => inScriptShell(command, dir, hookMemo),
    hooks: (dir) => runsScriptHooks(dir, hookMemo) ?? false,
    syncTasks: new Map(),
    ignoredOutputs:
      opts.tracked === undefined ? undefined : await ignoredOutputs(root, nodeMap, opts.tracked),
  }

  const metaByRel = new Map<string, PackageMeta>()
  for (const meta of metas) metaByRel.set(normRel(relPosix(root, meta.dir)), meta)
  const metaByNode = new Map<string, PackageMeta>()
  const nodeByMeta = new Map<PackageMeta, NxNode>()
  const nodeNameOf = new Map<PackageMeta, string>()
  for (const [nodeName, node] of Object.entries(nodeMap)) {
    const meta = metaByRel.get(normRel(node?.data?.root ?? ''))
    if (meta) {
      metaByNode.set(nodeName, meta)
      nodeByMeta.set(meta, node)
      nodeNameOf.set(meta, nodeName)
    }
  }

  // Graph nodes with no discovered counterpart: the ROOT project is
  // the common case — `packages/*` discovery never lists the
  // workspace root, but Nx routinely defines root targets. Synthesize
  // a meta for any unmatched node whose root resolves inside the
  // workspace, so its targets migrate too.
  const allMetas: PackageMeta[] = [...metas]
  const taken = new Set(metas.map((m) => m.name))
  for (const [nodeName, node] of Object.entries(nodeMap)) {
    if (metaByNode.has(nodeName)) continue
    const relRoot = normRel(node?.data?.root ?? '')
    if (node?.data?.targets === undefined) continue
    const dir = relRoot === '' || relRoot === '.' ? root : path.join(root, relRoot)
    const rel = path.relative(root, dir)
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue
    let pkg: PackageMeta['packageJson'] = { name: nodeName }
    try {
      pkg = (await Bun.file(path.join(dir, 'package.json')).json()) as PackageMeta['packageJson']
    } catch {
      // No manifest at the node root — keep the synthetic one.
    }
    // A manifest name a package already holds (a root package.json named
    // after its app) replaced that package's tasks with the node's; the
    // Nx name is the node's own.
    const name = [pkg.name, nodeName].find((n) => n && !taken.has(n))
    if (name === undefined) continue
    taken.add(name)
    const synthetic: PackageMeta = {
      name,
      dir,
      packageJson: pkg,
      configPath: null,
    }
    allMetas.push(synthetic)
    metaByNode.set(nodeName, synthetic)
    nodeByMeta.set(synthetic, node)
    nodeNameOf.set(synthetic, nodeName)
  }

  const upstream = planNxUpstream(
    nodeMap,
    g.dependencies,
    namedInputs,
    metaByNode,
    mapOpts.ignoredOutputs,
  )

  const taskNameFor: TaskNameFor = (project, target, configuration) => {
    const t = nodeMap[project]?.data?.targets?.[target]
    if (t === undefined) return null
    const v = variants(target, t).find((x) => x.configuration === configuration)
    if (v === undefined) return null
    // The name another target holds is that target's (see the loop below).
    const others = nodeMap[project]?.data?.targets ?? {}
    return v.name !== target && Object.hasOwn(others, v.name) ? null : v.name
  }

  // Once per project, not per task and variant: `path.relative` was a fifth of
  // the mapping at 1,000 projects.
  const relOf = new Map<PackageMeta, string>()
  for (const meta of allMetas) {
    if (nodeByMeta.get(meta)?.data?.targets) relOf.set(meta, normRel(relPosix(root, meta.dir)))
  }
  // Which `.env` candidates git tracks decides a shell line (nx-dotenv.ts);
  // the disk's listing (~4 ms at 1,000) only names the uncommitted ones a
  // shell line leaves out, in a note, never in a task.
  const projectDirs = [...relOf.values()]
  const committed = committedDotenv(opts.tracked, projectDirs)
  const onDisk = await listDotenv(root, projectDirs)
  const uncommitted = new Set<string>()

  const mapped: Array<{ meta: PackageMeta; tasks: GeneratedTask[] }> = []
  let releasePublish = 0
  // A configuration variant's task (`build:production`) and what it runs.
  const configured = new WeakMap<GeneratedTask, string>()
  const targetsOf: NxMapping['targets'] = new WeakMap()
  // The target an atomizer split (cypress's `e2e`, named by each
  // `e2e-ci--<spec>`'s `nonAtomizedTarget`), each configuration of it too.
  const split = new Set<GeneratedTask>()
  for (const meta of allMetas) {
    const node = nodeByMeta.get(meta)
    const targets = node?.data?.targets
    if (!targets) continue
    const tasks: GeneratedTask[] = []
    const projectName = node?.name ?? meta.name
    const projectRel = relOf.get(meta)!
    const scripts = packageScripts(meta)
    // Relative to the project dir, where vx runs the task.
    const dotenvFor = (targetName: string, configuration: string | undefined) => {
      const [owner, parent] = ownerTargetOf(targetName, targets, node?.data?.metadata?.targetGroups)
      const all = dotenvCandidates(projectRel, owner, configuration, parent)
      const tracked = existingDotenv(all, committed)
      return {
        dotenv: {
          files: [...new Set(all.map((f) => relPosix(projectRel, f)))],
          committed: tracked.length > 0,
        },
        uncommitted: existingDotenv(all, onDisk).filter((f) => !tracked.includes(f)),
      }
    }
    const atomized = new Set(Object.values(targets).map((t) => t.metadata?.nonAtomizedTarget))
    // A target's name wins over a configuration task's (`vite`'s `build`
    // is `vite:build`, which target `vite:build` names), as Nx resolves
    // `a:vite:build` to the target: two keys of one name in the written
    // object kept the last, and the real build was silently `vite --x`.
    const taken = new Set(Object.keys(targets))
    for (const [targetName, target] of Object.entries(targets)) {
      // Nx adds `nx-release-publish` to every package for `nx release
      // publish`, which skips a private package and a published version
      // and rewrites `workspace:` ranges first: no one line is that, and a
      // failing placeholder per package was the migration's loudest gap.
      // Its `^nx-release-publish` closes a loop between two packages that
      // need each other, which Nx's own release ignores: live, `vx lock`
      // refused the repo for a target nobody wrote.
      if (isReleasePublish(target.executor)) {
        releasePublish++
        continue
      }
      const clashes: string[] = []
      let base: GeneratedTask | undefined
      for (const v of variants(targetName, target)) {
        if (v.name !== targetName) {
          if (taken.has(v.name)) {
            clashes.push(v.configuration!)
            continue
          }
          taken.add(v.name)
        }
        const env = dotenvFor(targetName, v.configuration)
        const t = buildTask(
          meta,
          projectRel,
          scripts,
          projectName,
          targetName,
          target,
          v,
          nodeNameOf.get(meta)!,
          upstream,
          metaByNode,
          nodeMap,
          taskNameFor,
          mapOpts,
          env.dotenv,
        )
        const command = (t.task?.['exec'] as { command?: unknown } | undefined)?.command
        if (!env.dotenv.committed && typeof command === 'string' && !command.startsWith('nx-exec '))
          for (const f of env.uncommitted) uncommitted.add(f)
        if (v.name !== targetName) configured.set(t, v.configuration!)
        else base = t
        if (atomized.has(targetName)) split.add(t)
        const whole = target.metadata?.nonAtomizedTarget
        targetsOf.set(t, {
          id: `${projectName}:${targetName}`,
          of: `${projectName}:${typeof whole === 'string' ? whole : targetName}`,
        })
        tasks.push(t)
      }
      for (const c of clashes)
        base?.todos.push(
          `configuration ${JSON.stringify(c)} would be task "${targetName}:${c}", which another target names — not written; give it a task of its own name`,
        )
    }
    mapped.push({ meta, tasks })
  }
  // The `inputs:<name>` twins the `^` inputs above asked for, in every
  // project a graph node owns — one with no targets too.
  const byMeta = new Map(mapped.map((m) => [m.meta, m]))
  for (const [nodeName, list] of upstream.inputTasks()) {
    const meta = metaByNode.get(nodeName)!
    const entry = byMeta.get(meta)
    if (entry !== undefined) entry.tasks.push(...list)
    else mapped.push({ meta, tasks: list })
  }

  // Nx gives `^name` no edges when no project runs the target; core refuses a
  // `^name` no project declares as a typo, so such an edge is dropped before
  // the shared-output rule reads which tasks have a `^` edge. Counted over the
  // projects that will carry tasks: a target only the unattached root declares
  // kept its `^` edge, and core refused the run.
  const emitted = new Set<string>()
  const emittedIds = new Set<string>()
  for (const { meta, tasks } of mapped) {
    if (opts.attached !== undefined && !opts.attached.has(meta.name)) continue
    for (const t of tasks) {
      if (t.task === null) continue
      emitted.add(t.name)
      emittedIds.add(`${meta.name}#${t.name}`)
    }
  }
  const nxDirect = nxDirectDeps(nodeMap, g.dependencies)
  const nxEdges = nxDependencyTargets(nodeMap, nxDirect)
  const nxClosureMemo = new Map<string, ReadonlySet<string>>()
  const nxClosure = (from: string): ReadonlySet<string> => {
    let r = nxClosureMemo.get(from)
    if (r !== undefined) return r
    const seen = new Set<string>()
    const stack = [...(nxDirect.get(from) ?? [])]
    while (stack.length > 0) {
      const n = stack.pop()!
      if (seen.has(n) || n === from) continue
      seen.add(n)
      stack.push(...(nxDirect.get(n) ?? []))
    }
    nxClosureMemo.set(from, (r = seen))
    return r
  }
  // What vx's `^` already reaches: a manifest path (the lockfile plugin's
  // edges), direct or through another project, orders `^x` and folds its key.
  // Built once, on the first `^` edge.
  let pkgGraph: ManifestGraph | undefined
  const packageGraph = () => (pkgGraph ??= manifestGraph(metas))
  let reach: ((name: string) => ReadonlySet<string>) | undefined
  const reached = (name: string): ReadonlySet<string> => {
    if (reach === undefined) {
      const graph = packageGraph()
      const memo = new Map<string, ReadonlySet<string>>()
      reach = (n) => {
        let r = memo.get(n)
        if (r === undefined) memo.set(n, (r = new Set(graph.transitiveDeps(n))))
        return r
      }
    }
    return reach(name)
  }
  const projects: GeneratedProject[] = []
  for (const { meta, tasks } of mapped) {
    const nodeName = nodeNameOf.get(meta)
    for (const t of tasks) {
      const c = configured.get(t)
      if (nodeName !== undefined && c !== undefined)
        passConfiguration(t.task, nodeName, c, nxEdges, metaByNode, emittedIds, taskNameFor)
      if (nodeName !== undefined) {
        narrowToNxGraph(
          t.task,
          nodeName,
          meta.name,
          nxClosure,
          nxEdges,
          metaByNode,
          emittedIds,
          (p) => packageGraph().directDeps(p),
        )
        followNxGraph(t.task, nodeName, meta.name, nxEdges, metaByNode, emittedIds, reached)
      }
      dropUnheldDeps(t, meta.name, emitted, emittedIds)
      const reader = dependentReaders.get(t)
      if (
        reader !== undefined &&
        !reachesProducer(t, meta.name, emittedIds, reached, (target) =>
          nodeName === undefined
            ? undefined
            : nxEdges(nodeName, target).map((n) => metaByNode.get(n)?.name),
        )
      ) {
        uncache(t.task!)
        t.todos.push(orphanReaderTodo(reader.globs, reader.dependsOn))
      }
    }
    const tags = nxTags(nodeName === undefined ? undefined : nodeMap[nodeName])
    projects.push({
      name: meta.name,
      dir: meta.dir,
      importLines: [],
      ...(tags.length > 0 ? { tags } : {}),
      tasks: excludeSiblingOutputs(resolveSharedOutputs(tasks), false, meta.dir),
    })
  }

  resolveAtomizedWorkspaceOutputs(root, projects, split)
  excludeWorkspaceOutputs(root, projects)
  keyUncachedProducerOutputs(projects, reached)
  // A migration leaves Nx behind, so `nx sync` is no advice there: what a
  // generator keeps (the TypeScript one's tsconfig `references`) is the
  // user's to keep. `nx()` runs with Nx installed.
  const syncAdvice =
    opts.migration === true
      ? 'keep what they write (`@nx/js:typescript-sync`: the tsconfig `references`) up to date by hand'
      : 'run `nx sync` when they are out of date'
  const notes: string[] =
    globalSync.length === 0
      ? []
      : [
          `nx.json \`sync.globalGenerators\` (${globalSync.map((g) => JSON.stringify(g)).join(', ')}): ` +
            `Nx runs them before a run, and vx does not — ${syncAdvice}`,
        ]
  if (releasePublish > 0 && opts.migration === true)
    notes.push(
      `\`@nx/js:release-publish\` on ${releasePublish} project${releasePublish === 1 ? '' : 's'} ` +
        '(`nx-release-publish`, Nx release’s publish step) is not written: publish with your ' +
        'package manager (`npm publish`, `pnpm publish -r`, `bun publish`)',
    )
  for (const [gens, n] of mapOpts.syncTasks)
    notes.push(
      `\`syncGenerators\` (${gens}) on ${n} task${n === 1 ? '' : 's'}: ` +
        `Nx runs them before those targets, and vx does not — ${syncAdvice}`,
    )
  // Once, as the plan is written; `nx()` would say it on every `vx lock`,
  // and the run names each task whose pattern matched nothing.
  const optional = opts.migration === true ? optionalOutputsNote(projects) : undefined
  if (optional !== undefined) notes.push(optional)
  const folded = opts.migration === true ? upstreamFoldNote(projects) : undefined
  if (folded !== undefined) notes.push(folded)
  if (uncommitted.size > 0)
    notes.push(
      `${[...uncommitted]
        .sort()
        .map((f) => `\`${f}\``)
        .join(
          ', ',
        )}: Nx loads ${uncommitted.size === 1 ? 'this `.env` file' : 'these `.env` files'}, ` +
        'and a shell-line task loads only committed ones, so the lock is the same on every machine — ' +
        'commit it, or load it in the command',
    )
  declareRewritten(root, projects, opts.tracked)
  refuseTaskNames(projects, 'target')
  return { projects, notes, targets: targetsOf }
}

/**
 * Nx hashes a task's own inputs and not the tasks it depends on; vx folds
 * each one's key (principle 5), so a file only an upstream task reads (a
 * spec under `gen`'s `default`) re-ran `build`, which Nx 24 replayed
 * (2026-11-24). Kept, and said once.
 */
function upstreamFoldNote(projects: readonly GeneratedProject[]): string | undefined {
  const ids: string[] = []
  for (const p of projects)
    for (const t of p.tasks) {
      const deps = t.task?.['dependsOn']
      const tasks = (t.task?.['inputs'] as { tasks?: unknown } | undefined)?.tasks
      if (t.task?.['cache'] !== true || !Array.isArray(deps) || deps.length === 0) continue
      if (Array.isArray(tasks) && tasks.length === 0) continue
      ids.push(`${p.name}#${t.name}`)
    }
  if (ids.length === 0) return undefined
  return (
    'Nx keys a task on its own inputs only; vx also keys it on each task it depends on, ' +
    'so an input only that task reads (a spec file under `default`) re-runs it here, where Nx replays it: ' +
    `${ids.length} task${ids.length === 1 ? '' : 's'} (${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ', …' : ''}) — ` +
    '`inputs.tasks: []` in its vx.config decouples it as Nx does, ' +
    'and a hit may then replay output built from an older upstream'
  )
}

/**
 * Nx caches whichever of a target's outputs exist, and vx fails a task one
 * of whose literal output paths matched nothing (a wildcard may match
 * nothing, M 2026-11-23): TanStack/store's shared
 * `build` outputs (`build`, `dist`) failed every project that writes only
 * `dist` (2026-11-23). Said once, naming the tasks most likely to miss one.
 */
function optionalOutputsNote(projects: readonly GeneratedProject[]): string | undefined {
  const declared: { id: string; n: number }[] = []
  for (const p of projects)
    for (const t of p.tasks) {
      const o = t.task?.['outputs'] as { files?: unknown; workspaceFiles?: unknown } | undefined
      const n = [o?.files, o?.workspaceFiles]
        .flatMap((l) => (Array.isArray(l) ? l : []))
        .filter((g) => typeof g === 'string' && !g.startsWith('!') && isLiteralPattern(g)).length
      if (n > 0) declared.push({ id: `${p.name}#${t.name}`, n })
    }
  if (declared.length === 0) return undefined
  const many = declared.filter((d) => d.n > 1).map((d) => d.id)
  const shown = many.slice(0, 3).join(', ')
  return (
    `Nx caches whichever of a target's outputs exist; vx fails a task when one of its literal output ` +
    `paths matches nothing ("outputs matched no files"; a wildcard may match nothing beside one that matched): ${declared.length} ` +
    `task${declared.length === 1 ? '' : 's'} declare${declared.length === 1 ? 's' : ''} literal outputs` +
    (many.length === 0
      ? ''
      : `, ${many.length} more than one (${shown}${many.length > 3 ? ', …' : ''})`) +
    ' — remove each path its command never writes, or make it a wildcard'
  )
}

/**
 * The shared-workspace-output rule keeps the first task on a path cached.
 * Cypress's atomizer gives `e2e` the whole `videos` dir and each
 * `e2e-ci--<spec>` a subdir of it, so `e2e` first ran every spec's CI task
 * uncached — the tasks atomizing exists to cache and distribute
 * (nx-examples). The split target is tried last too, and the order that
 * leaves more tasks cached wins; on a tie (jest's children share one path)
 * the declared order stands.
 */
function resolveAtomizedWorkspaceOutputs(
  root: string,
  projects: GeneratedProject[],
  split: ReadonlySet<GeneratedTask>,
): void {
  const last = projects.map((p) => ({
    name: p.name,
    dir: p.dir,
    tasks: [...p.tasks.filter((t) => !split.has(t)), ...p.tasks.filter((t) => split.has(t))],
  }))
  const cached = (ps: readonly { name: string; dir: string; tasks: GeneratedTask[] }[]): number => {
    const copy = structuredClone(ps.map((p) => ({ name: p.name, dir: p.dir, tasks: p.tasks })))
    resolveSharedWorkspaceOutputs(root, copy)
    return copy.reduce((n, p) => n + p.tasks.filter((t) => t.task?.['cache'] === true).length, 0)
  }
  const better = split.size > 0 && cached(last) > cached(projects)
  resolveSharedWorkspaceOutputs(root, better ? last : projects)
}

/**
 * One task per configuration: the base task carries the default
 * configuration's options (what `nx run p:t` runs), every other one is
 * `<t>:<c>`. Nx merges a configuration over the options field by field.
 */
interface Variant {
  /** The vx task name. */
  name: string
  configuration: string | undefined
  options: Record<string, unknown>
}

function variants(targetName: string, target: NxTarget): Variant[] {
  const base = target.options ?? {}
  const configs =
    typeof target.configurations === 'object' && target.configurations !== null
      ? target.configurations
      : {}
  const dflt =
    typeof target.defaultConfiguration === 'string' && configs[target.defaultConfiguration]
      ? target.defaultConfiguration
      : undefined
  const out: Variant[] = [
    {
      name: targetName,
      configuration: dflt,
      options: dflt === undefined ? base : { ...base, ...configs[dflt] },
    },
  ]
  for (const [c, over] of Object.entries(configs)) {
    if (c === dflt || typeof over !== 'object' || over === null) continue
    out.push({ name: `${targetName}:${c}`, configuration: c, options: { ...base, ...over } })
  }
  return out
}

/** What the mapper reads from nx.json: the named inputs and the legacy cacheable list. */
interface NxJsonFacts {
  readonly namedInputs: Record<string, unknown[]> | null
  readonly cacheable: ReadonlySet<string>
  /** `sync.globalGenerators`: Nx runs them before a run's tasks. */
  readonly globalSync: readonly string[]
}

/**
 * `nx.json` as Nx reads it: an `extends` base (a path or a package, resolved
 * from the file's directory) merged shallowly under it, the base's own
 * `extends` first. Only the raw file was read, so named inputs a base declared
 * fell back to `{projectRoot}/**` with no word and a `sharedGlobals` edit
 * re-ran nothing. `files` lists every file read, which the graph snapshot's
 * freshness stats. Null when `nx.json` is absent; a file that does not parse
 * throws.
 */
export async function readNxJson(
  root: string,
): Promise<{ json: Record<string, unknown>; files: string[] } | null> {
  const first = path.join(root, 'nx.json')
  if (!(await Bun.file(first).exists())) return null
  const files: string[] = []
  const layers: Record<string, unknown>[] = []
  let at: string | null = first
  while (at !== null && !files.includes(at)) {
    files.push(at)
    const parsed = (Bun.JSONC.parse(await Bun.file(at).text()) ?? {}) as Record<string, unknown>
    layers.unshift(parsed)
    const ext = parsed['extends']
    at = typeof ext === 'string' ? Bun.resolveSync(ext, path.dirname(at)) : null
  }
  const json: Record<string, unknown> = {}
  for (const layer of layers) Object.assign(json, layer)
  delete json['extends']
  return { json, files }
}

export async function readNxJsonFacts(root: string): Promise<NxJsonFacts> {
  const none: NxJsonFacts = { namedInputs: null, cacheable: new Set(), globalSync: [] }
  try {
    const read = await readNxJson(root)
    if (read === null) return none
    const parsed = read.json as {
      namedInputs?: unknown
      tasksRunnerOptions?: { default?: { options?: { cacheableOperations?: unknown } } }
      sync?: { globalGenerators?: unknown }
    }
    const named = parsed?.namedInputs
    checkNamedInputs(named ?? undefined, 'namedInputs', 'nx.json')
    const ops = parsed?.tasksRunnerOptions?.default?.options?.cacheableOperations
    return {
      namedInputs:
        typeof named === 'object' && named !== null ? (named as Record<string, unknown[]>) : null,
      cacheable: new Set(
        Array.isArray(ops) ? ops.filter((o): o is string => typeof o === 'string') : [],
      ),
      globalSync: Array.isArray(parsed?.sync?.globalGenerators)
        ? parsed.sync.globalGenerators.filter((g): g is string => typeof g === 'string')
        : [],
    }
  } catch (err) {
    if (err instanceof UserError) throw err
    // An unreadable nx.json (or base) just degrades named-input refs to TODOs.
    return none
  }
}

function dropUnheldDeps(
  t: GeneratedTask,
  owner: string,
  emitted: ReadonlySet<string>,
  emittedIds: ReadonlySet<string>,
): void {
  const task = t.task
  const deps = task?.['dependsOn']
  if (task === null || !Array.isArray(deps)) return
  // A pattern (`^build-*`, `*` in core's dependency syntax) may match
  // nothing; core takes that, as Nx does.
  const kept = deps.filter((d) => {
    if (typeof d !== 'string' || d.includes('*')) return true
    if (d.startsWith('^')) return emitted.has(d.slice(1))
    // `pkg#task` on a project no package holds (the root project with no
    // vx.config) refused the whole run as "no such project".
    // A same-project target written as no task (an `nx:noop` with nothing
    // to chain) is nothing Nx runs; kept, `vx lock` refused the project.
    if (emittedIds.has(d.includes('#') ? d : `${owner}#${d}`)) return true
    t.todos.push(
      `dependsOn ${JSON.stringify(d)}: no vx project runs it — edge dropped, and the key misses it`,
    )
    return false
  })
  if (kept.length === deps.length) return
  // A group keeps its (now empty) list: `dependsOn` is all a group is.
  if (kept.length > 0 || task['exec'] === undefined) task['dependsOn'] = kept
  else delete task['dependsOn']
}

const targetNamesMemo = new WeakMap<object, string[]>()
/** Every target name in the graph, once per graph: what an Nx target glob expands over. */
function allTargetNames(nodeMap: Readonly<Record<string, NxNode>>): string[] {
  let names = targetNamesMemo.get(nodeMap)
  if (names === undefined) {
    const set = new Set<string>()
    for (const n of Object.values(nodeMap))
      for (const t of Object.keys(n?.data?.targets ?? {})) set.add(t)
    names = [...set]
    targetNamesMemo.set(nodeMap, names)
  }
  return names
}

type MatchedNodes = Parameters<typeof matchNxProjects>[1]
const matchedMemo = new WeakMap<object, MatchedNodes>()
/** The graph's nodes as `matchNxProjects` reads them, once per graph. */
function matchedNodes(nodeMap: Readonly<Record<string, NxNode>>): MatchedNodes {
  let nodes = matchedMemo.get(nodeMap)
  if (nodes === undefined) {
    nodes = Object.entries(nodeMap).map(([name, n]) => ({
      name,
      // Every tag Nx matches, its own `npm:*` too: nxTags is what vx writes.
      tags: Array.isArray(n?.data?.tags)
        ? n.data.tags.filter((t): t is string => typeof t === 'string')
        : [],
      ...(typeof n?.data?.root === 'string' ? { root: n.data.root } : {}),
    }))
    matchedMemo.set(nodeMap, nodes)
  }
  return nodes
}

function buildTask(
  meta: PackageMeta,
  projectRel: string,
  scripts: Record<string, unknown>,
  projectName: string,
  targetName: string,
  target: NxTarget,
  variant: Variant,
  nodeName: string,
  upstream: NxUpstream,
  metaByNode: ReadonlyMap<string, PackageMeta>,
  nodeMap: Readonly<Record<string, NxNode>>,
  taskNameFor: TaskNameFor,
  opts: MapOpts,
  dotenv: TaskDotenv,
): GeneratedTask {
  const todos: string[] = []
  const options = variant.options
  const cacheWanted =
    target.cache === true || (target.cache === undefined && opts.cacheable.has(targetName))

  const mapped = mapCommand(
    targetName,
    target,
    options,
    projectRel,
    projectName,
    variant.configuration,
    scripts,
    todos,
    dotenv,
    opts.pnp,
    (script) => opts.synced(script, meta.dir),
    (command) => opts.inShell(command, meta.dir),
    opts.hooks(meta.dir),
    meta.packageJson,
    opts.manifestField,
    opts.filesRead?.(meta.dir) ?? new Set(),
    opts.executors,
    (p, t) => {
      if ((p === nodeName && t === targetName) || !metaByNode.has(p)) return false
      const targets = nodeMap[p]?.data?.targets ?? {}
      return (
        Object.hasOwn(targets, t) &&
        // Left out below: an edge to it would publish nothing, green.
        !isReleasePublish(targets[t]!.executor) &&
        runsAlikeFirst({ ...target, cache: cacheWanted }, targets[t]!, p === nodeName)
      )
    },
    cacheWanted && !persistentTarget(target) ? outputsOptions(targetName, target, options) : [],
  )

  const inputs = emptyNxInputs()
  const at = {
    rel: projectRel,
    name: projectName,
    outputs: nxProjectOutputs(nodeMap[nodeName]?.data?.targets, projectRel, projectName),
    ...(opts.ignoredOutputs === undefined ? {} : { ignoredOutputs: opts.ignoredOutputs }),
    // Only a cached task declares outputs; one taken back may hold the input.
    ...(!cacheWanted || persistentTarget(target) || target.outputs?.some((o) => o.startsWith('!'))
      ? {}
      : {
          ownOutputs: nxTargetOutputs(targetName, { ...target, options }, projectRel, projectName),
        }),
    rootDeps: opts.rootDeps,
    ...(opts.lockfile === undefined ? {} : { lockfile: opts.lockfile }),
  }
  expandNxInputs(target.inputs ?? [], upstream.namedOf(nodeName), at, inputs, todos)
  // An output only matters to a task vx caches: Nx's default `build` /
  // `public` note sat on every uncached `build` that declares none.
  const outTodos = cacheWanted ? todos : []
  const { outFiles, wsOutFiles } = mapNxOutputs(
    target.outputs ??
      nxDefaultOutputs(targetName, options, projectRel, outTodos, opts.tracked?.(projectRel).tops),
    options,
    projectRel,
    projectName,
    outTodos,
  )
  const deps = mapNxDeps(
    target.dependsOn ?? [],
    metaByNode,
    (t) => Object.hasOwn(nodeMap[nodeName]?.data?.targets ?? {}, t),
    taskNameFor,
    (p, t) => Object.hasOwn(nodeMap[p]?.data?.targets ?? {}, t),
    todos,
    (patterns) => matchNxProjects(patterns, matchedNodes(nodeMap)),
    allTargetNames(nodeMap),
    variant.name === targetName
      ? undefined
      : { node: nodeName, configuration: variant.configuration! },
    options,
  )
  // Nx draws no edge from a task to itself (`task.id !== selfTaskId`): a
  // `projects: "*"` or a tag the project carries named it, and vx refused the
  // workspace as a cycle.
  for (const own of [variant.name, `${meta.name}#${variant.name}`]) {
    for (let i = deps.indexOf(own); i !== -1; i = deps.indexOf(own)) deps.splice(i, 1)
  }
  // A nested `nx <target>` runs the target's default configuration, whatever this one runs.
  for (const c of mapped?.nxCalls ?? []) {
    const edge =
      c.project === nodeName ? c.target : `${metaByNode.get(c.project)!.name}#${c.target}`
    if (!deps.includes(edge)) deps.push(edge)
  }

  // Nx's rule, not a guess: a target is cached when it says `cache: true` (Nx ≥
  // 17 writes it into the graph from `cacheableOperations` too — refine's
  // `build` carries it, its `dev` does not) or its name is in the legacy
  // `cacheableOperations` list. Caching every target with outputs would
  // cache refine's 204 persistent `dev` targets (tsup --watch, outputs `dist`).
  // A run-commands `readyWhen` option ends the line itself; with none, a
  // continuous target's own `readyWhen` says when its waiters may start.
  const ready =
    mapped?.readyWhen === undefined && persistentTarget(target)
      ? targetReadyWhen(target.readyWhen, todos)
      : undefined
  const readyWhen = mapped?.readyWhen ?? ready?.pattern
  const persistent = readyWhen !== undefined || persistentTarget(target)
  // vx cleans outputs before a run and Nx never does. With git's file list
  // known, a wildcard-first output (`**/*.d.ts`) stays cached: core never
  // cleans a committed file, so what the clean removes is what the task writes.
  // Without it, the sources cannot be told apart.
  const wild =
    opts.tracked === undefined
      ? (wildcardOutput(outFiles) ?? wildcardOutput(wsOutFiles))
      : undefined
  if (wild !== undefined && cacheWanted && !persistent) todos.push(wildcardTodo(wild))
  // The manifest or config an output covers is taken back, so core loads it.
  const namedOut = new Set<unknown>([...outFiles, ...wsOutFiles])
  const negOut = new Set([...namedOut].filter((g) => typeof g === 'string' && g.startsWith('!')))
  if (wild === undefined) outFiles.push(...ownFileTakeBacks(outFiles, opts.ownConfig?.(projectRel)))
  // Nx keys the outputs of the tasks this one depends on, and vx their keys
  // through `dependsOn`. With no such edge left (the producer is a project vx
  // did not migrate: nx-examples'.NET ProductsApi), the key saw nothing the
  // task reads, and a changed document replayed the old generated client
  // (Growth).
  // A target with no `dependsOn` has no dependent task: Nx hashes nothing
  // there and caches it (@nx/vitest infers the input on every test target).
  const readsDependents =
    inputs.dependentOutputs.length > 0 &&
    Array.isArray(target.dependsOn) &&
    target.dependsOn.length > 0 &&
    !namesNoTarget(target.dependsOn, nodeMap[nodeName])
  const orphanReader = readsDependents && !deps.some((d) => !d.includes('#inputs:'))
  if (orphanReader && cacheWanted && !persistent) {
    todos.push(orphanReaderTodo(inputs.dependentOutputs, target.dependsOn))
  }
  const cacheEnabled = !persistent && cacheWanted && wild === undefined && !orphanReader
  // Nx caches whichever outputs exist; vx fails a task that wrote none.
  // @nx/vitest's inferred coverage dir is written only with coverage on, so
  // `vtest` failed every run of a real Nx 24 workspace (2026-11-24). Once,
  // as the plan is written; the run's failure line says it too.
  if (opts.migration === true && cacheEnabled) {
    for (const o of [...outFiles, ...wsOutFiles])
      if (!o.startsWith('!') && o.split('/').includes('coverage'))
        todos.push(
          'Nx treats outputs as optional; vx fails a task that writes none of its declared outputs: ' +
            `drop \`${o}\` from ${variant.name}'s outputs or run it with coverage`,
        )
  }
  if (persistent && cacheWanted) {
    todos.push('Nx caches this target, and vx never caches a persistent task — uncached here')
  }
  // Both were dropped in silence: a target Nx runs alone ran beside others.
  if (target.parallelism === false) {
    todos.push(
      '`parallelism: false`: Nx runs this target alone, and vx has no per-task exclusivity — ' +
        'run it with `--concurrency 1` where it must not share the machine',
    )
  }
  // One note, not a todo per task: Nx's TypeScript plugin gives every
  // typecheck target `@nx/js:typescript-sync` (83 on typebot).
  if (Array.isArray(target.syncGenerators) && target.syncGenerators.length > 0) {
    const gens = target.syncGenerators.map((g) => JSON.stringify(g)).join(', ')
    opts.syncTasks.set(gens, (opts.syncTasks.get(gens) ?? 0) + 1)
  }
  // vx keys an uncached task too, and a dependant folds that key. Its own
  // inputs are enough there: Nx never folds a dependency's hash, so what a
  // dependant reads upstream its own `^` inputs already name, and twins
  // for the uncached one's `^` inputs would key nothing new.
  if (mapped !== null) {
    // No `inputs` is every file of the project, and each dependency's
    // `default`. The project's own `default` narrows nothing here, though
    // written out it would: Nx re-ran a test whose edited spec it leaves
    // out, and vx replayed the pass. What it names elsewhere is kept.
    if (target.inputs === undefined)
      expandNxInputs(
        cacheEnabled ? ['default', '^default'] : ['default'],
        upstream.namedOf(nodeName),
        at,
        inputs,
        todos,
      )
    if (target.inputs === undefined) inputs.files.splice(0, Infinity, '**/*')
    // Before the env block: a dependency's `{ env }` passes through too.
    if (cacheEnabled)
      for (const edge of upstream.resolve(nodeName, inputs, todos))
        if (!deps.includes(edge)) deps.push(edge)
  }

  if (mapped === null) {
    // nx:noop → vx group task: dependsOn only, no exec, no cache
    // (vx forbids cache on groups). A noop with nothing to chain has
    // no vx representation — skipped with a report line.
    if (deps.length === 0) {
      todos.push('nx:noop target with no dependsOn — nothing to represent; skipped')
      return { name: variant.name, task: null, todos }
    }
    return { name: variant.name, task: { dependsOn: deps }, todos }
  }
  // The bins read it at run time, as Nx does: passed, and keyed.
  if (mapped.envInputs.length > 0 && !inputs.envNames.includes('NX_LOAD_DOT_ENV_FILES'))
    inputs.envNames.push('NX_LOAD_DOT_ENV_FILES')
  // A `{args.x ?? env.NAME}` fallback reads the variable into the command:
  // keyed, so vx passes it and a new value re-runs the task. One the target's
  // `env` sets is define's, keyed already.
  for (const n of mapped.envReads ?? [])
    if (!Object.hasOwn(mapped.env, n) && !inputs.envNames.includes(n)) inputs.envNames.push(n)
  if (opts.migration === true) {
    const call = nxSelfCall(mapped.command)
    if (call !== undefined) todos.push(call)
  }
  const exec: Record<string, unknown> = {
    command:
      ready?.all === undefined
        ? (mapped.runs ?? mapped.command)
        : `nx-env ${ready.all.map((m) => `--ready-when ${shellQuote(m)}`).join(' ')} -- ${shellQuote(mapped.runs ?? mapped.command)}`,
  }
  // Nx's `{ env }` inputs are core's `inputs.env`, which passes what it keys.
  const env: Record<string, unknown> = {}
  // Nx hands every task its target (`getNxEnvVariablesForTask`), and `nx exec
  // -- <cmd>`, a package script's way to run under Nx, reads it: unset, it
  // booted Nx's own task runner, which ran the target and its dependencies
  // again. `LERNA_PACKAGE_NAME` is the project too: Lerna runs on Nx's runner
  // and documents it to scripts. Only a command that still runs Nx or Lerna
  // gets them: a native task names no other runner. A run-commands `env` still
  // wins, as in Nx.
  const define = {
    ...(RUNS_NX.test(mapped.command)
      ? {
          NX_TASK_TARGET_PROJECT: projectName,
          NX_TASK_TARGET_TARGET: targetName,
          LERNA_PACKAGE_NAME: projectName,
          ...(variant.configuration === undefined
            ? {}
            : { NX_TASK_TARGET_CONFIGURATION: variant.configuration }),
        }
      : {}),
    ...mapped.env,
  }
  if (Object.keys(define).length > 0) env['define'] = define
  if (Object.keys(env).length > 0) exec['env'] = env
  if (mapped.timeout !== undefined) exec['timeout'] = mapped.timeout
  if (readyWhen !== undefined) {
    exec['persistent'] = { readyWhen }
  } else if (persistent) {
    // Nx starts a continuous task's dependents once it has started
    // (tasks-schedule.js `canBeScheduled`, Nx 23): ready on spawn, as here.
    exec['persistent'] = {}
  }
  const task: Record<string, unknown> = { exec }
  if (deps.length > 0) task['dependsOn'] = deps
  // The `.env` files the command loads are literal inputs, keyed present or
  // not and seen though gitignored: the project's own as `files`, the root's
  // as `workspaceFiles`. Only an absolute `envFile` or one outside the
  // workspace is read by a probe.
  // What the project's config names, before this adapter adds its own.
  const namedIn = new Set<unknown>([...inputs.files, ...inputs.wsFiles])
  const negIn = new Set([...namedIn].filter((g) => typeof g === 'string' && g.startsWith('!')))
  const envOutside: string[] = []
  for (const f of mapped.envInputs) {
    const ws = path.posix.normalize(path.posix.join(projectRel, f))
    if (path.posix.isAbsolute(f) || ws === '..' || ws.startsWith('../')) envOutside.push(f)
    else if (f === '..' || f.startsWith('../')) inputs.wsFiles.push(ws)
    else inputs.files.push(f)
  }
  // Nx hashes the script body (nrwl/nx#37704); run by name, only the file holds it.
  if (mapped.runsScript === true && !inputs.files.includes('package.json'))
    inputs.files.push('package.json')
  const keyed: Record<string, unknown> = {
    files: withoutTakenBackBut(inputs.files, namedIn, negIn),
  }
  // Nx hashes the root TypeScript config into every task (its TsConfiguration
  // input, other projects' `paths` left out): a compilerOptions edit re-ran
  // Nx's tests and replayed vx's (Growth). The whole file here: a `paths` edit
  // re-keys every task.
  if (opts.rootTsConfig !== undefined && !inputs.wsFiles.includes(opts.rootTsConfig))
    inputs.wsFiles.push(opts.rootTsConfig)
  // With no `{ externalDependencies }` of its own, Nx 24 hashes every
  // external dependency (`AllExternalDependencies` in `nx show target
  // inputs`), save for an `@nx/` or `@nrwl/` executor, which hashes its own
  // package. Keyed on nothing, a lockfile bump was a hit where Nx re-ran.
  if (
    opts.lockfile !== undefined &&
    !inputs.externalDependencies &&
    !/^@(nx|nrwl)\//.test(target.executor ?? '') &&
    !inputs.wsFiles.includes(opts.lockfile)
  )
    inputs.wsFiles.push(opts.lockfile)
  if (inputs.wsFiles.length > 0)
    keyed['workspaceFiles'] = withoutTakenBackBut(inputs.wsFiles, namedIn, negIn)
  if (inputs.envNames.length > 0) keyed['env'] = inputs.envNames
  if (envOutside.length > 0) keyed['runtime'] = [envProbe(envOutside)]
  if (inputs.runtimeCmds.length > 0) keyed['workspaceRuntime'] = inputs.runtimeCmds
  task['inputs'] = keyed
  if (cacheEnabled) {
    const outputs: Record<string, unknown> = {
      files: withoutTakenBackBut(outFiles, namedOut, negOut),
    }
    if (wsOutFiles.length > 0)
      outputs['workspaceFiles'] = withoutTakenBackBut(wsOutFiles, namedOut, negOut)
    task['outputs'] = outputs
    task['cache'] = true
  } else uncachedOutputs.set(task, { files: outFiles, workspaceFiles: wsOutFiles })

  const generated: GeneratedTask = { name: variant.name, todos, task }
  if (cacheEnabled && readsDependents)
    dependentReaders.set(generated, {
      globs: inputs.dependentOutputs,
      transitive: inputs.transitiveOutputs,
      dependsOn: target.dependsOn,
    })
  const produced = [
    ...outFiles.filter((o) => !o.startsWith('!')).map((o) => path.posix.join(projectRel, o)),
    ...wsOutFiles.filter((o) => !o.startsWith('!')),
  ]
  if (produced.length > 0) producedPaths.set(generated, produced)
  return generated
}

/** Each task's Nx outputs, workspace-relative, cached or not: what a reader of them probes. */
const producedPaths = new WeakMap<GeneratedTask, string[]>()

/**
 * Nx hashes the files a `dependentTasksOutputFiles` reader names in its
 * producers' outputs; vx folds each producer's key, which covers what a
 * cached producer writes and not what an uncached one fetched from outside
 * (a `cache: false` `fetch` writing a gitignored schema): the reader hit
 * and replayed the old schema's code. Those files are keyed by a probe at
 * the root, as `turbo()` keys a `dependencyOutputs` input of an uncached
 * producer, and the producer is left out of the fold (`inputs.tasks`), so
 * core answers the probe after it ran.
 */
function keyUncachedProducerOutputs(
  projects: readonly GeneratedProject[],
  reached: (name: string) => ReadonlySet<string>,
): void {
  const byId = new Map<string, { project: string; task: GeneratedTask }>()
  for (const p of projects)
    for (const t of p.tasks) byId.set(`${p.name}#${t.name}`, { project: p.name, task: t })
  const edgesOf = (project: string, deps: unknown): [id: string, filter: string][] =>
    (Array.isArray(deps) ? deps : []).flatMap((d): [string, string][] => {
      if (typeof d !== 'string' || d.includes('*') || d.includes('#inputs:')) return []
      return d.startsWith('^')
        ? [...reached(project)].map((q) => [`${q}#${d.slice(1)}`, `${q}#${d.slice(1)}`])
        : [[d.includes('#') ? d : `${project}#${d}`, d]]
    })
  for (const p of projects) {
    for (const t of p.tasks) {
      const reader = dependentReaders.get(t)
      if (reader === undefined || t.task?.['cache'] !== true) continue
      const rels: string[] = []
      const unfold: string[] = []
      // The reader cleans its own literal outputs before it runs, so a
      // producer's file there never reaches it; probed, the reader's own
      // files from the run before moved its key, and its second run missed.
      const own = (producedPaths.get(t) ?? []).filter((o) => !/[*?[{]/.test(o))
      const mine = (rel: string): boolean => {
        const head = globHead(rel)
        return own.some((o) => head === o || head.startsWith(`${o}/`))
      }
      const keyOutputs = (producer: GeneratedTask, globs: readonly string[]): void => {
        const before = rels.length
        for (const o of producedPaths.get(producer) ?? [])
          // A glob output (`dist/**/*.{js,d.ts}{,.map}`): every file under
          // its literal head, which the probe can walk.
          if (/[*?[{]/.test(o)) rels.push(`${globHead(o)}/**/*`)
          else
            for (const g of globs)
              // `**/<name>` is a find under the output; any other glob (a brace, a
              // class), every file there.
              rels.push(/^\*\*\/[^/*?[{]*\*?[^/*?[{]*$/.test(g) ? `${o}/${g}` : `${o}/**/*`)
        const added = rels.splice(before).filter((r) => !mine(r))
        rels.push(...added)
      }
      const uncachedWriter = (producer: GeneratedTask | undefined): producer is GeneratedTask =>
        producer?.task?.['exec'] !== undefined &&
        producer.task['cache'] !== true &&
        (producedPaths.get(producer)?.length ?? 0) > 0
      for (const [id, filter] of edgesOf(p.name, t.task['dependsOn'])) {
        const producer = byId.get(id)?.task
        if (producer === undefined) continue
        // `transitive: true` reads the outputs of every task below, not only
        // the direct ones: an uncached `fetch` behind an `nx:noop` `prep` hid
        // its schema, and the reader replayed the old one (hunt). A key folding
        // the edge answers the probe before the fetch ran, so the edge is left
        // out and every output below it, cached or not, is keyed by the probe.
        const below: GeneratedTask[] = []
        if (reader.transitive.length > 0) {
          const seen = new Set<string>([id])
          const stack = edgesOf(byId.get(id)!.project, producer.task?.['dependsOn'])
          while (stack.length > 0) {
            const [next] = stack.pop()!
            const node = byId.get(next)
            if (seen.has(next) || node === undefined) continue
            seen.add(next)
            below.push(node.task)
            stack.push(...edgesOf(node.project, node.task.task?.['dependsOn']))
          }
        }
        if (!uncachedWriter(producer) && !below.some(uncachedWriter)) continue
        unfold.push(`!${filter}`)
        keyOutputs(producer, reader.globs)
        for (const b of below) keyOutputs(b, reader.transitive)
      }
      if (unfold.length === 0) continue
      const probe = rels.length === 0 ? undefined : dotenvGlobsProbe([...new Set(rels)])
      if (probe === null) {
        uncache(t.task)
        t.todos.push(
          `reads ${reader.globs.map((g) => `\`${g}\``).join(', ')} from the outputs of an uncached task it depends on, ` +
            'which vx cannot key by a probe — uncached here; key it in a vx.config to cache it',
        )
        continue
      }
      const inputs = t.task['inputs'] as Record<string, unknown>
      inputs['tasks'] = ['*', '^*', ...unfold]
      if (probe !== undefined)
        inputs['workspaceRuntime'] = [...((inputs['workspaceRuntime'] as unknown[]) ?? []), probe]
    }
  }
}

function globHead(glob: string): string {
  const segs = glob.split('/')
  const i = segs.findIndex((s) => /[*?[{]/.test(s))
  return segs.slice(0, i).join('/')
}

const dependentReaders = new WeakMap<
  GeneratedTask,
  { globs: string[]; transitive: string[]; dependsOn: unknown }
>()

/**
 * Every edge is a bare name the project has no target for: `targetDefaults`
 * says `test` depends on `build`, and this project has nothing to build. Nx
 * links no task there and hashes no output.
 */
function namesNoTarget(dependsOn: readonly unknown[], node: NxNode | undefined): boolean {
  const targets = node?.data?.targets
  return (
    targets !== undefined &&
    dependsOn.every((d) => typeof d === 'string' && !/[:^*]/.test(d) && !Object.hasOwn(targets, d))
  )
}

function orphanReaderTodo(globs: readonly string[], dependsOn: unknown): string {
  return `reads ${globs.map((g) => `\`${g}\``).join(', ')} from the outputs of the tasks it depends on, and no task it depends on is migrated (dependsOn ${JSON.stringify(dependsOn ?? [])}) — uncached here, so it never replays output generated from an older input; migrate the producer and depend on it to cache this task`
}

/**
 * Whether a cached reader of `dependentTasksOutputFiles` still reaches a
 * producer once the graph has its final edges: one of them reaches a task
 * vx runs, or is a `^` edge every project Nx links (`nxLinked`: their vx
 * names) runs it on. A `^build` kept because another project builds, while
 * Nx links a producer vx carries no task for, keyed nothing the task reads
 * (Growth, nx-codegen-dropped-producer.sh). With none linked, Nx hashes
 * nothing there either: a leaf library's inferred `build` (`^build`,
 * @nx/js/typescript) ran uncached every time where Nx caches it.
 */
function reachesProducer(
  t: GeneratedTask,
  project: string,
  emittedIds: ReadonlySet<string>,
  reached: (name: string) => ReadonlySet<string>,
  nxLinked: (target: string) => ReadonlyArray<string | undefined> | undefined,
): boolean {
  const deps = t.task?.['dependsOn']
  if (!Array.isArray(deps)) return false
  return deps.some((d) => {
    if (typeof d !== 'string' || d.includes('*')) return true
    if (d.includes('#inputs:')) return false
    if (d.startsWith('^')) {
      const target = d.slice(1)
      if ([...reached(project)].some((p) => emittedIds.has(`${p}#${target}`))) return true
      return nxLinked(target)?.every((p) => emittedIds.has(`${p}#${target}`)) === true
    }
    return d.includes('#') || emittedIds.has(`${project}#${d}`)
  })
}

/**
 * The `$npm_*` variables a script body reads, which Nx's `<pm> run <name>` sets
 * and an inlined body does not: `echo $npm_package_version` printed nothing
 * under `nx()`. The name and version are the manifest's (a bump re-maps: the
 * mapping keys on every manifest), the event the script's own name, which a
 * folded command sets for each part itself (`foldScriptHooks`); any other is a
 * todo, as core's `vx init` does it.
 */
function npmScriptEnv(
  command: string,
  script: string,
  folded: boolean,
  manifest: { readonly name?: unknown; readonly version?: unknown; readonly config?: unknown },
  manifestField: MapNxOptions['manifestField'],
  todos: string[],
  /** The ones the package's own files read (`npmVarsReadIn`): as if the command named them. */
  filesRead: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const env: Record<string, unknown> = {}
  const unset = new Set<string>()
  const named = npmVarsNamed(command)
  const config = npmConfigVars(manifest)
  for (const v of [...named, ...filesRead]) {
    if (v === 'npm_lifecycle_event' && folded) continue
    const field = config.get(v!)
    if (field !== undefined) {
      env[v!] = manifestField?.(field.path, field.text) ?? field.value
      continue
    }
    const value =
      v === 'npm_package_name'
        ? manifest.name
        : v === 'npm_package_version'
          ? manifest.version
          : v === 'npm_lifecycle_event'
            ? script
            : undefined
    if (typeof value !== 'string') {
      // Only a file read it: unset there too, as under `nx run`; no to-do.
      if (named.includes(v!)) unset.add(v!)
    } else if (manifestField !== undefined && v !== 'npm_lifecycle_event')
      env[v!] = manifestField(v === 'npm_package_name' ? 'name' : 'version')
    else env[v!] = value
  }
  for (const v of unset)
    todos.push(`nx:run-script: \`$${v}\` is set by the package manager's \`run\`, not here — unset`)
  // The live plugin, which writes no manifest import, gives every script the
  // name and version: a file the script runs reads them too
  // (`process.env.npm_package_version` in a Vite config built `undefined`).
  if (manifestField === undefined) {
    // So is the event, as `<pm> run` sets it (a webpack config's
    // `process.env.npm_lifecycle_event`); a folded command sets each part's
    // own (`foldScriptHooks`' `events`).
    if (!folded) env['npm_lifecycle_event'] ??= script
    if (typeof manifest.name === 'string') env['npm_package_name'] ??= manifest.name
    if (typeof manifest.version === 'string' && manifest.version !== '')
      env['npm_package_version'] ??= manifest.version
    for (const [v, f] of config) env[v] ??= f.value
  }
  return env
}

/** What a target runs as; null for `nx:noop`, which is a group task. */
interface MappedCommand {
  readonly command: string
  readonly env: Readonly<Record<string, unknown>>
  readonly readyWhen: string | undefined
  /** The `.env` files the command loads, relative to the project dir: key inputs. */
  readonly envInputs: readonly string[]
  /** A translated executor's `exec.timeout`. */
  readonly timeout?: Duration
  /** The Nx targets a leading `nx <target> <project>` ran: dependency edges (nx-command.ts). */
  readonly nxCalls?: readonly { readonly project: string; readonly target: string }[]
  /** The variables a run-commands `{args.x ?? env.NAME}` reads. */
  readonly envReads?: readonly string[] /** The command runs a package.json script by name (`yarn run x`): its body is in no key. */
  readonly runsScript?: boolean
  /** What runs in place of `command`, whose text says what the task does (`pnpmSynced`). */
  readonly runs?: string
}

/** A task's `.env` candidates, relative to the project dir, and whether git tracks one. */
interface TaskDotenv {
  readonly files: readonly string[]
  readonly committed: boolean
}

/**
 * May the target `caller` opens with run before it instead of inside it?
 * Not when it would start before what `caller` waits for (Nx finishes
 * `dependsOn` first), and not when nothing says where it writes: `caller`'s
 * clean would delete that (ngrx's `build` packs into the folder its undeclared
 * `build-package` filled).
 */
function runsAlikeFirst(caller: NxTarget, called: NxTarget, sameProject: boolean): boolean {
  const waits = new Set((called.dependsOn ?? []).map((d) => JSON.stringify(d)))
  return (
    (caller.dependsOn ?? []).every((d) => sameProject && waits.has(JSON.stringify(d))) &&
    !(caller.cache === true && (caller.outputs?.length ?? 0) > 0 && !called.outputs?.length)
  )
}

/**
 * An executor line hands `nx-exec` every candidate; a shell line runs under
 * `nx-env` with them only when one is committed (or for a run-commands
 * `envFile`). Never what this disk holds: the lock is every machine's.
 */
function mapCommand(
  targetName: string,
  target: NxTarget,
  options: Record<string, unknown>,
  projectRel: string,
  projectName: string,
  configuration: string | undefined,
  scripts: Record<string, unknown>,
  todos: string[],
  dotenv: TaskDotenv,
  pnp: boolean,
  syncedRun: (script: string) => string | undefined,
  inShell: (command: string) => string | undefined,
  hooks: string | false,
  manifest: { readonly name?: unknown; readonly version?: unknown },
  manifestField: MapNxOptions['manifestField'],
  filesRead: ReadonlySet<string>,
  executors: NxExecutors | undefined,
  runsFirst: (project: string, target: string) => boolean,
  outputsOptions: readonly string[],
): MappedCommand | null {
  const executor = target.executor
  if (executor === 'nx:noop') {
    // No command by definition — the vx equivalent is a group task
    // (handled by the caller; nothing to map here).
    return null
  }
  const files = dotenv.files
  const shellFiles = dotenv.committed ? files : []
  const line = (command: string): MappedCommand => ({
    command,
    env: {},
    readyWhen: undefined,
    envInputs: [],
  })
  const shell = (
    command: string,
    envFile: string | undefined,
    rest: Pick<MappedCommand, 'env' | 'readyWhen'> = { env: {}, readyWhen: undefined },
    readyAll: readonly string[] = [],
  ): MappedCommand => {
    if (shellFiles.length === 0 && envFile === undefined && readyAll.length === 0)
      return { ...rest, command, envInputs: [] }
    const flags = shellFiles.flatMap((f) => ['--dotenv', shellQuote(f)])
    if (envFile !== undefined) flags.push('--envFile', shellQuote(envFile))
    if (flags.length > 0)
      for (const [name, v] of Object.entries(rest.env)) if (v === '') flags.push('--empty', name)
    for (const s of readyAll) flags.push('--ready-when', shellQuote(s))
    return {
      ...rest,
      command: `nx-env ${flags.join(' ')} -- ${shellQuote(command)}`,
      envInputs: envFile === undefined ? shellFiles : [...shellFiles, envFile],
    }
  }
  // run-commands, and a plain `command` (its shorthand, over the same
  // options) — see nx-command.ts.
  const plain =
    executor === undefined && typeof target.command === 'string' && target.command.length > 0
  if (executor === 'nx:run-commands' || plain) {
    const rc = mapRunCommands(
      plain ? { ...options, command: target.command } : options,
      { projectRel, projectName, runsFirst, outputsOptions },
      todos,
    )
    if (rc === null) return line(PLACEHOLDER)
    // Nx loads `envFile` from its own working directory, the workspace
    // root, and not at all under NX_LOAD_DOT_ENV_FILES=false (nx-env's check).
    const envFile =
      rc.envFile === undefined
        ? undefined
        : path.posix.isAbsolute(rc.envFile)
          ? rc.envFile
          : relPosix(projectRel, path.posix.normalize(rc.envFile))
    return {
      ...shell(rc.command, envFile, { env: rc.env, readyWhen: rc.readyWhen }, rc.readyAll),
      ...(rc.nxCalls === undefined ? {} : { nxCalls: rc.nxCalls }),
      ...(rc.envReads === undefined ? {} : { envReads: rc.envReads }),
    }
  }
  if (executor === 'nx:run-script') {
    const script = typeof options['script'] === 'string' ? options['script'] : targetName
    // package.json is a boundary: a script value is whatever the file holds.
    // This read used to be typed `Record<string, string>`, so `body.length`
    // type-checked on a value that need not be a string at all.
    const raw = scripts[script]
    const body = typeof raw === 'string' ? raw : undefined
    // An empty script is a target Nx lists and `pnpm run` runs as nothing
    // (novu's `test:watch: ""`); as a command it is a config that refuses to
    // load, so it is the placeholder with its todo.
    if (body !== undefined && body.length > 0) {
      // Nx runs `<pm> run <script>`: the hooks fold only where the manager runs them.
      const command = scriptCommand(
        script,
        body,
        scripts,
        pnp,
        hooks,
        manifestField === undefined || filesRead.has('npm_lifecycle_event'),
      )
      // `yarn run <name>` sets its own.
      const env = runByManager(command, script)
        ? {}
        : npmScriptEnv(command, script, command !== body, manifest, manifestField, todos, filesRead)
      const mapped = shell(guardOutputs(command, outputsOptions), undefined, {
        env,
        readyWhen: undefined,
      })
      const synced = syncedRun(script)
      if (synced !== undefined) {
        const runs = shell(guardOutputs(synced, outputsOptions), undefined).command
        return { ...mapped, env: {}, runs, runsScript: true }
      }
      if (runByManager(command, script)) return { ...mapped, runsScript: true }
      const inOwn = inShell(command)
      return inOwn === undefined
        ? mapped
        : { ...mapped, runs: shell(guardOutputs(inOwn, outputsOptions), undefined).command }
    }
    todos.push(
      body === undefined
        ? `nx:run-script: package.json has no ${JSON.stringify(script)} script`
        : `nx:run-script: package.json script ${JSON.stringify(script)} is empty`,
    )
    return line(PLACEHOLDER)
  }
  if (executor === undefined) {
    todos.push(`target has neither an executor nor a command — options: ${JSON.stringify(options)}`)
    return line(PLACEHOLDER)
  }
  const translate = executors?.[executor]
  if (translate !== undefined) {
    const at = `nx({ executors }): ${JSON.stringify(executor)} for ${projectName}:${targetName}${configuration === undefined ? '' : `:${configuration}`}`
    const t = translate({
      executor,
      project: projectName,
      projectRoot: projectRel,
      target: targetName,
      configuration,
      options,
    }) as unknown
    if (t !== undefined) {
      const mapped = translation(t, at)
      // `.env` files load as they do for a run-commands line: Nx loads
      // them for every executor.
      return {
        ...shell(guardOutputs(mapped.command, outputsOptions, true), undefined, {
          env: mapped.env,
          readyWhen: undefined,
        }),
        ...(mapped.timeout === undefined ? {} : { timeout: mapped.timeout }),
      }
    }
  }
  // Every other executor runs as itself, one process per task, through
  // this package's `nx-exec` bin: the executor and its options are on the
  // command line, so the key sees them and the line pastes into a shell.
  argsTodo(options, todos)
  return {
    ...line(
      nxExecCommand(
        executor,
        projectName,
        targetName,
        configuration,
        options,
        files,
        outputsOptions,
      ),
    ),
    envInputs: files,
  }
}

/** A translator's return, held at the boundary: it is the workspace's code. */
function translation(
  t: unknown,
  at: string,
): { command: string; env: Record<string, unknown>; timeout: Duration | undefined } {
  if (!isRecord(t)) throw new UserError(`${at}: must return { command } or undefined`)
  for (const key of Object.keys(t))
    if (key !== 'command' && key !== 'timeout' && key !== 'env')
      throw new UserError(`${at}: unknown field "${key}" (allowed: command, env, timeout)`)
  if (typeof t['command'] !== 'string' || t['command'].trim() === '')
    throw new UserError(`${at}: command must be a non-empty string`)
  const timeout = t['timeout']
  if (
    timeout !== undefined &&
    !(typeof timeout === 'string' && /^[1-9]\d*(ms|s|m|h|d)$/.test(timeout))
  )
    throw new UserError(`${at}: timeout must be a duration with its unit, like '30s' or '10m'`)
  const env = t['env'] ?? {}
  if (!isRecord(env) || Object.values(env).some((v) => typeof v !== 'string'))
    throw new UserError(`${at}: env must map names to strings`)
  return { command: t['command'], env, timeout: timeout as Duration | undefined }
}

/**
 * A written command that still runs Nx (`nx run app:build`, `npx nx test`,
 * a package script's `nx exec -- tsc`) works only while Nx is installed:
 * the migration's TODO for it. Undefined for a line that does not.
 */
function nxSelfCall(command: string): string | undefined {
  // What `echo` / `printf` print is text, not a call: twenty's lint line
  // ends `echo 'Fix with: npx nx lint --configuration=fix'`, and 21 tasks
  // that never run Nx carried the TODO.
  const said = command.replace(
    /\b(?:echo|printf)\b(?:[ \t]+(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s;&|()'"]+))*/g,
    'echo',
  )
  const m = /(?:^|[\s;&|('"])(?:(?:npx|bunx|pnpm(?: exec)?|yarn)\s+)?nx\s+([a-z][\w:-]*)/.exec(said)
  if (m === null) return undefined
  return m[1] === 'exec'
    ? 'the command runs under `nx exec --`, which needs Nx installed — drop `nx exec --` and keep the command after it'
    : `the command runs \`nx ${m[1]}\`, which needs Nx installed — name that task in dependsOn, or run its command here`
}

/**
 * The options a target's cached outputs are resolved from: each
 * `{options.x}` in its outputs, and with none declared the `outputPath`
 * Nx's default reads (`nxDefaultOutputs`). Nx resolves them again from a
 * run's overrides; vx keeps the mapped outputs, so the line refuses an
 * override of one.
 */
function outputsOptions(
  targetName: string,
  target: NxTarget,
  options: Record<string, unknown>,
): string[] {
  if (target.outputs === undefined)
    return 'outputPath' in options || targetName === 'build' || targetName === 'prepare'
      ? ['outputPath']
      : []
  const names = new Set<string>()
  for (const o of target.outputs) for (const n of nxOutputOptions(o)) names.add(n)
  return [...names]
}

const isReleasePublish = (executor: string | undefined): boolean =>
  executor === '@nx/js:release-publish' || executor === '@nrwl/js:release-publish'

function argsTodo(options: Record<string, unknown>, todos: string[]): void {
  if (/\{args\.[^}]*\}/.test(JSON.stringify(options))) {
    todos.push(
      '`{args.*}` in the options: params forwarding is not supported — put the value in the option',
    )
  }
}

/**
 * Prints each file's name and bytes, for `inputs.runtime`: the name
 * keeps a line moved from one file to the next (a different precedence) a
 * different key.
 */
function envProbe(files: readonly string[]): string {
  return `for f in ${files.map(shellQuote).join(' ')}; do echo "$f"; cat -- "$f" 2>/dev/null; echo; done`
}

/** The `nx-exec` line for one target, shell-quoted; `--options` only when there are any. */
export function nxExecCommand(
  executor: string,
  project: string,
  target: string,
  configuration: string | undefined,
  options: Record<string, unknown>,
  dotenv: readonly string[] = [],
  outputsOptions: readonly string[] = [],
): string {
  const parts = ['nx-exec', executor, '--project', project, '--target', target]
  if (configuration !== undefined) parts.push('--configuration', configuration)
  // JSON's own escapes keep a newline out of the line.
  if (Object.keys(options).length > 0) parts.push('--options', JSON.stringify(options))
  for (const f of dotenv) parts.push('--dotenv', f)
  for (const o of outputsOptions) parts.push('--outputs-option', o)
  return parts.map(shellQuote).join(' ')
}

/**
 * The executors whose LIFETIME is known: a server never exits, a build
 * does. Any executor runs through `nx-exec`; this table only decides
 * `persistent`, and only for a target whose graph says no `continuous`.
 */
const KNOWN_EXECUTORS: Record<string, { persistent: boolean }> = {
  '@nx/vite:build': { persistent: false },
  '@nx/vite:dev-server': { persistent: true },
  '@nx/vite:preview-server': { persistent: true },
  '@nx/vite:test': { persistent: false },
  '@nx/vitest:test': { persistent: false },
  '@nx/jest:jest': { persistent: false },
  '@nx/eslint:lint': { persistent: false },
  '@nx/js:tsc': { persistent: false },
  '@nx/js:node': { persistent: true },
  '@nx/js:verdaccio': { persistent: true },
  '@nx/webpack:webpack': { persistent: false },
  '@nx/webpack:dev-server': { persistent: true },
  '@nx/web:file-server': { persistent: true },
  '@nx/esbuild:esbuild': { persistent: false },
  '@nx/rollup:rollup': { persistent: false },
  '@nx/next:build': { persistent: false },
  '@nx/next:server': { persistent: true },
  '@nx/storybook:storybook': { persistent: true },
  '@nx/storybook:build': { persistent: false },
  '@nx/playwright:playwright': { persistent: false },
  '@nx/cypress:cypress': { persistent: false },
  '@angular-devkit/build-angular:dev-server': { persistent: true },
}

/**
 * Does this target run a server that never exits? Nx's own word first: a
 * target that says `continuous` (Nx ≥ 21 infers it for every serve target)
 * is one, and one that says `continuous: false` is not. A graph from an
 * older Nx says nothing, so a known server executor is one whatever the
 * target is called. The target NAME is never the signal: a cached
 * `nx:run-commands` target named `dev` ran uncached every time while the
 * same target named `gen` cached (nx#32610).
 */
function persistentTarget(target: NxTarget): boolean {
  if (typeof target.continuous === 'boolean') return target.continuous
  const known = target.executor === undefined ? undefined : KNOWN_EXECUTORS[target.executor]
  return known?.persistent ?? false
}

/**
 * A continuous target's Nx 24 `readyWhen` as vx's: `logMatches`, text the
 * output holds (each string of a list, in any order), is the pattern, a
 * list through `nx-env --ready-when`. Read as nothing, the target was ready
 * on spawn and an e2e task Nx held until the server printed its banner
 * started against no server. A probe vx has no twin for (`url`, `port`,
 * `command`, `signal`) is a todo; a `port` of 0 or `auto` is no check in
 * Nx either.
 */
function targetReadyWhen(
  r: unknown,
  todos: string[],
): { pattern: string; all?: string[] } | undefined {
  if (!isRecord(r)) return undefined
  const lm = r['logMatches']
  if (lm !== undefined && lm !== null) {
    const all = (Array.isArray(lm) ? lm : [lm]).filter(
      (m): m is string => typeof m === 'string' && m !== '',
    )
    if (all.length === 0) return undefined
    // vx tests each line on its own, and fills no placeholder.
    const odd = all.find(
      (m) =>
        m.includes('\n') ||
        /\{(?:options|env)\.|\{(?:project|workspace)Root\}|\{projectName\}/.test(m),
    )
    if (odd !== undefined) {
      todos.push(
        `readyWhen.logMatches ${JSON.stringify(odd)}: vx matches one output line, with no placeholder filled — ` +
          'the task is ready once it starts; set exec.persistent.readyWhen',
      )
      return undefined
    }
    return all.length === 1
      ? { pattern: all[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
      : { pattern: NX_ENV_READY, all }
  }
  if (r['port'] === 0 || r['port'] === 'auto') return undefined
  const kind = ['url', 'port', 'command', 'signal'].find((k) => r[k] !== undefined && r[k] !== null)
  if (kind !== undefined)
    todos.push(
      `readyWhen.${kind}: vx has no such check — the task is ready once it starts, so a task waiting for it may start too soon; ` +
        'set exec.persistent.readyWhen to a line it prints once ready',
    )
  return undefined
}

/** Each project node's direct dependencies on the Nx graph, projects only. */
function nxDirectDeps(
  nodeMap: Readonly<Record<string, NxNode>>,
  dependencies: unknown,
): Map<string, string[]> {
  const direct = new Map<string, string[]>()
  if (typeof dependencies === 'object' && dependencies !== null) {
    for (const [source, edges] of Object.entries(dependencies as Record<string, NxEdge[]>)) {
      if (!Array.isArray(edges)) continue
      const to = edges
        .map((e) => e?.target)
        // An `npm:` node has no root: a package, not a project.
        .filter(
          (t): t is string => typeof t === 'string' && typeof nodeMap[t]?.data?.root === 'string',
        )
      direct.set(source, [...new Set(to)])
    }
  }
  return direct
}

/**
 * The projects Nx links a `^target` edge of `from` to
 * (`processTasksForDependencies`): each dependency on the NX graph that
 * has the target, and through one that lacks it, that one's
 * dependencies. vx's `^target` follows package.json alone, so an edge Nx
 * draws from `implicitDependencies` or a tsconfig path (nx-examples'
 * e2e projects → their apps) ordered nothing and folded nothing: an
 * app's source edit left its e2e `typecheck` a hit. It was reported
 * "not representable"; it is an explicit `pkg#target` edge.
 */
function nxDependencyTargets(
  nodeMap: Readonly<Record<string, NxNode>>,
  direct: ReadonlyMap<string, readonly string[]>,
): (from: string, target: string) => readonly string[] {
  const memo = new Map<string, readonly string[]>()
  return (from, target) => {
    const key = `${from}\0${target}`
    const known = memo.get(key)
    if (known !== undefined) return known
    const out: string[] = []
    const seen = new Set<string>([from])
    const stack = [...(direct.get(from) ?? [])].reverse()
    while (stack.length > 0) {
      const n = stack.pop()!
      if (seen.has(n)) continue
      seen.add(n)
      if (Object.hasOwn(nodeMap[n]?.data?.targets ?? {}, target)) out.push(n)
      else stack.push(...[...(direct.get(n) ?? [])].reverse())
    }
    memo.set(key, out)
    return out
  }
}

/**
 * Nx hands a `^name` edge the configuration the run asked for, and each
 * dependency runs it where it declares it, else its default
 * (`resolveConfiguration`). A `^name` beside a configuration task ran
 * every dependency's default (analog: 17 `development` / `production`
 * builds), and both beside each other would race on one `dist`. Where any
 * dependency Nx links declares the configuration, the `^name` becomes an
 * explicit edge per dependency: its configured task, else its base one.
 */
function passConfiguration(
  task: Record<string, unknown> | null,
  nodeName: string,
  configuration: string,
  nxEdges: (from: string, target: string) => readonly string[],
  metaByNode: ReadonlyMap<string, PackageMeta>,
  emittedIds: ReadonlySet<string>,
  taskNameFor: TaskNameFor,
): void {
  const deps = task?.['dependsOn']
  if (task === null || !Array.isArray(deps)) return
  const out: unknown[] = []
  for (const d of deps) {
    if (typeof d !== 'string' || !d.startsWith('^') || d.includes('*')) {
      out.push(d)
      continue
    }
    const name = d.slice(1)
    const nodes = nxEdges(nodeName, name)
    if (!nodes.some((n) => taskNameFor(n, name, configuration) !== null)) {
      out.push(d)
      continue
    }
    for (const n of nodes) {
      const m = metaByNode.get(n)
      if (m === undefined) continue
      const id = `${m.name}#${taskNameFor(n, name, configuration) ?? name}`
      if (emittedIds.has(id) && !out.includes(id)) out.push(id)
    }
  }
  task['dependsOn'] = out
}

/**
 * A `^name` whose manifest reaches a project Nx's graph does not (an
 * `implicitDependencies: ["!a"]` that breaks a manifest cycle) becomes the
 * explicit edges Nx draws for it: vx's `^` follows the manifest, and the
 * edge Nx dropped came back as a task cycle core refused.
 */
function narrowToNxGraph(
  task: Record<string, unknown> | null,
  nodeName: string,
  pkgName: string,
  nxClosure: (node: string) => ReadonlySet<string>,
  nxEdges: (from: string, target: string) => readonly string[],
  metaByNode: ReadonlyMap<string, PackageMeta>,
  emittedIds: ReadonlySet<string>,
  directDeps: (pkg: string) => readonly string[],
): void {
  const deps = task?.['dependsOn']
  if (
    task === null ||
    !Array.isArray(deps) ||
    !deps.some((d) => typeof d === 'string' && d.startsWith('^'))
  )
    return
  const nx = new Set<string>()
  for (const n of nxClosure(nodeName)) {
    const m = metaByNode.get(n)
    if (m !== undefined) nx.add(m.name)
  }
  if (directDeps(pkgName).every((p) => nx.has(p))) return
  const out: unknown[] = []
  for (const d of deps) {
    if (typeof d !== 'string' || !d.startsWith('^') || d.includes('*')) {
      out.push(d)
      continue
    }
    const name = d.slice(1)
    for (const n of nxEdges(nodeName, name)) {
      const m = metaByNode.get(n)
      if (m === undefined) continue
      const id = `${m.name}#${name}`
      if (emittedIds.has(id) && !out.includes(id)) out.push(id)
    }
  }
  // A group keeps its list, as `dropUnheldDeps` keeps one.
  if (out.length > 0 || task['exec'] === undefined) task['dependsOn'] = out
  else delete task['dependsOn']
}

/** Each `^name` of `task` gains the explicit edges Nx's graph draws for it and vx's `^` does not. */
function followNxGraph(
  task: Record<string, unknown> | null,
  nodeName: string,
  pkgName: string,
  nxEdges: (from: string, target: string) => readonly string[],
  metaByNode: ReadonlyMap<string, PackageMeta>,
  emittedIds: ReadonlySet<string>,
  reached: (name: string) => ReadonlySet<string>,
): void {
  const deps = task?.['dependsOn']
  if (!Array.isArray(deps)) return
  for (const d of [...deps]) {
    if (typeof d !== 'string' || !d.startsWith('^')) continue
    const name = d.slice(1)
    for (const n of nxEdges(nodeName, name)) {
      const m = metaByNode.get(n)
      if (m === undefined || reached(pkgName).has(m.name)) continue
      const id = `${m.name}#${name}`
      if (emittedIds.has(id) && !deps.includes(id)) deps.push(id)
    }
  }
}
