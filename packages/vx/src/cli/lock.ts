// `vx lock` — freeze every resolved vx.config.* into .vx/projects.lock, and
// each one, pretty, into a `vx.lock.json` beside it for review.
// `vx lock --check` — audit the lock against a fresh evaluation in the
// current environment. Design: docs/design/config-lock-2026-06.md.

import { existsSync, readdirSync } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectConfig } from '../config.js'
import { flagHint, formatValue, refuse, refusedWord, seeHelp } from './help.js'
import {
  buildTaskGraph,
  expandRequested,
  isDefaultBuild,
  refuseFiltersThroughGroups,
} from '../graph/index.js'
import {
  acquireRunLock,
  addedByPlugin,
  applyGraphStage,
  claimedDigests,
  declaredOutputs,
  claimedExternal,
  lockDiscovery,
  withExtraHashes,
  withRecordedExtras,
  fingerprintClaims,
  hasHook,
  holdLockFiles,
  ignoredConfigRefusal,
  loadProjects,
  sandboxConfigRefusal,
} from '../orchestrator/index.js'
import { resolveSetting, runRules } from '../settings.js'
import {
  asOtherSideOfCi,
  checkIgnoreSync,
  configErrorFrame,
  configRefusal,
  DOT_VX_GITATTRIBUTES,
  DOT_VX_GITIGNORE,
  fsRefusalHint,
  ignoredByGlobs,
  listedSync,
  ignoredInputLine,
  isFsRefusal,
  isOutOfFds,
  literalPath,
  ConfigsRefused,
  isUserError,
  listed,
  maskedLine,
  outputMatcher,
  relPosix,
  type RefusalParts,
  sparseCheckoutSet,
  sparseLeftDirsSync,
  uncheckedSubmoduleSync,
  UserError,
  errorCode,
  secretMask,
  secretNamed,
  gitEnv,
  type SecretMask,
  refuseSymlink,
  exitOnStop,
  writeAllOrNone,
  writeNoFollow,
} from '../util/index.js'
import { answerRuntime, namedIgnoredReach, refuseLinkedOutputs } from '../cache/index.js'
import * as ui from '../ui/index.js'
import { refusalNotice, sayNotice } from '../ui/index.js'
import {
  configImports,
  findProjectConfigs,
  findWorkspaceRoot,
  REVIEW_FILE,
  PROJECT_CONFIG_FILENAMES,
  loadProjectConfigs,
  LOCKFILE_NAME,
  LOCKFILE_VERSION,
  lockKey,
  readLockfile,
  buildPackageGraph,
  checkBracketLiterals,
  checkDependencyRules,
  computeNestedProjectDirs,
  lockfileWrite,
  DEPENDENCIES_LOCK_NAME,
  dependenciesLock,
  dependenciesLockRefusal,
  sameRecord,
  parseDependenciesLock,
  dependenciesLockWrite,
  type DependenciesLock,
  type LockedProject,
  type Lockfile,
  type ProjectEntry,
  type ProjectMeta,
  pathName,
  deadExternal,
  locateGitDir,
} from '../workspace/index.js'
import { taskEdgesFrom } from './select.js'
import { loadCliWorkspace, warnToStderr } from './workspace-config.js'
import { workspaceFile } from '../handoff.js'

interface LockArgs {
  check: boolean
  format: 'pretty' | 'json'
  error?: string
}

export function parseLockArgs(args: readonly string[]): LockArgs {
  const out: LockArgs = { check: false, format: 'pretty' }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--check') out.check = true
    else if (a === '--format' || a.startsWith('--format=')) {
      const fv = formatValue(a === '--format' ? args[++i] : a.slice(9), 'lock')
      if (typeof fv === 'object') return { ...out, ...fv }
      out.format = fv
    } else
      return {
        ...out,
        error: `${refusedWord(a)}: ${a}${flagHint('lock', a)}${seeHelp('lock')}`,
      }
  }
  return out
}

type ConfiguredMeta = ProjectMeta & { configPath: string }

/**
 * A graph refusal of one task's field (`a#dep: dependsOn a#nope …`,
 * `a#b writes "x" in outputs.files, which …`), said as a schema refusal
 * of that field, so it prints at the config's line with its frame as
 * every other config error does. Undefined when the field is not in the
 * task's file (a plugin's task, the default build).
 */
function placedGraphRefusal(
  err: UserError,
  all: readonly ProjectMeta[],
  root: string,
): string | undefined {
  const said = graphRefusalField(err)
  if (said === undefined) return undefined
  const configPath = all.find((p) => p.name === said.project)?.configPath
  if (configPath === undefined || configPath === null) return undefined
  const placed = `${configPath}: tasks.${said.task}.${said.field}`
  // Exact: a plugin's `project` stage may add the field to a task the
  // file writes, and the task's line framed it as the author's.
  return configErrorFrame(placed, root, true) === undefined ? undefined : placed
}

/** The project, task and `<field> <message>` a graph refusal is about. */
function graphRefusalField(
  err: UserError,
): { project: string; task: string; field: string } | undefined {
  const msg = err.message
  if (err.code === 'VX_E_DEPENDS_ON') {
    // An entry the parser cannot read (`#build`, `^`).
    const bad = /^([^#]+)#(.+?): invalid dependsOn ("(?:[^"\\]|\\.)*"): (.+)$/s.exec(msg)
    if (bad !== null)
      return {
        project: bad[1]!,
        task: bad[2]!,
        field: `dependsOn cannot read ${bad[3]!}: ${bad[4]!}`,
      }
    const m = /^([^#]+)#(.+?): dependsOn (.+)$/s.exec(msg)
    if (m === null) return undefined
    // `does not accept …` reads on from the field; a named dep takes `names`.
    // The frame turns a trailing ` — did you mean X?` into its fix line.
    const said = /^(?:does not|patterns are)\b/.test(m[3]!) ? m[3]! : `names ${m[3]!}`
    return {
      project: m[1]!,
      task: m[2]!,
      field: `dependsOn ${said.replace(/\. Did you mean (.+)\?$/s, ' — did you mean $1?')}`,
    }
  }
  if (err.code === 'VX_E_NESTED_INPUT' || err.code === 'VX_E_NESTED_OUTPUT') {
    const m =
      /^([^#]+)#(.+?) (?:reads|writes) ("(?:[^"\\]|\\.)*") in ((?:inputs|outputs)\.(?:files|workspaceFiles)), which (.+)$/s.exec(
        msg,
      )
    if (m === null) return undefined
    return { project: m[1]!, task: m[2]!, field: `${m[4]!}: ${msg}` }
  }
  if (err.code === 'VX_E_OUTPUT_OVERLAP') {
    const m =
      /^([^#]+)#(.+?) declares the output ("(?:[^"\\]|\\.)*") in (outputs\.workspaceFiles), (.+)$/s.exec(
        msg,
      )
    if (m === null) return undefined
    return { project: m[1]!, task: m[2]!, field: `${m[4]!}: ${msg}` }
  }
  if (err.code === 'VX_E_INPUT_IS_OUTPUT') {
    const m = /^([^#]+)#(.+?): every file ("(?:[^"\\]|\\.)*") in (inputs\.\w+) selects (.+)$/s.exec(
      msg,
    )
    if (m === null) return undefined
    return {
      project: m[1]!,
      task: m[2]!,
      field: `${m[4]!}: ${msg.slice(m[1]!.length + m[2]!.length + 3)}`,
    }
  }
  return undefined
}

export async function lockCmd(args: readonly string[]): Promise<number> {
  const parsed = parseLockArgs(args)
  if (parsed.error) return refuse('lock', args, parsed.error, 'VX_E_USAGE')
  // Writing the lock prints one line; only the audit has an answer to shape.
  if (parsed.format === 'json' && !parsed.check)
    return refuse(
      'lock',
      args,
      `--format json answers --check only${seeHelp('lock')}`,
      'VX_E_USAGE',
    )
  const root = await findWorkspaceRoot(process.cwd())
  if (parsed.check) return await checkLock(root, parsed.format === 'json')
  return await lockWorkspace(root)
}

/**
 * Projects with tasks and no vx.config: a plugin's tasks, which the lock
 * records from its `project` stage, so both verbs name them — `0 project
 * configs` on a turbo() repo read like an audit of nothing (2026-09-16).
 * One with no task is left out: solidjs/solid's solid-ssr, which has no
 * script Turbo runs.
 */
function bareProjects(all: readonly ProjectMeta[], tasked: ReadonlySet<string>): string[] {
  return all.filter((m) => m.configPath === null && tasked.has(m.name)).map((m) => m.name)
}

/**
 * `vx lock`: find and evaluate every config, check the graph rules over
 * every task, and write the lock: the only writer of it.
 */
export async function lockWorkspace(
  root: string,
  warn: (message: string) => void = warnToStderr,
  say: (line: string) => void = (line) => ui.print('out', ui.status('ok', 'vx lock', line)),
): Promise<number> {
  // One writer at a time: two at once left a review copy and the lock from
  // different evaluations. Taken before the evaluation, so the second
  // writes what the configs say after the first.
  const release = await acquireRunLock(root, {
    log: warn,
    // Taking turns is a status line, as a run says it, not a warning.
    wait: (line) => ui.say('info', line),
    of: 'lock',
  })
  try {
    // The evaluation keeps each stop signal's default: a handler runs on the
    // event loop, which a config spinning in a loop never yields, so Ctrl-C
    // and SIGTERM left vx lock running until SIGKILL. A stop there writes
    // nothing, and the next vx reclaims a dead holder's run lock.
    const check = await audit(root, warn)
    if (check.broken !== null) {
      notWritten(check.broken, check.brokenParts, check.alsoBroken)
      return 1
    }
    // A stop ends vx through its exit hooks, which remove the temps it was
    // writing and its run lock's entry.
    return await exitOnStop(() => writeLock(root, check, say))
  } finally {
    await release()
  }
}

/**
 * The lock as `vx lock` would write it, and the graph rules (`run.rules`)
 * checked over every project and task the workspace declares: a run trusts
 * the lock and does not check them (2026-10-13). Every config is
 * found (`findProjectConfigs`) and evaluated once; the projects, names and
 * graph are the ones a run builds from that lock, the `discover` and
 * `graph` stages included.
 */
async function audit(root: string, warn: (message: string) => void): Promise<GraphCheck> {
  const tasked = new Set<string>()
  const resolved = new Map<string, ProjectConfig>()
  const out: GraphCheck = {
    broken: null,
    loaded: false,
    staged: false,
    fresh: { version: LOCKFILE_VERSION, projects: {} },
    all: [],
    tasked,
    resolved,
    reviewFiles: true,
    strayReviews: [],
    shadowed: [],
    unread: [],
    dependencies: null,
  }
  try {
    const { workspaceConfig, plugins, cacheDir } = await loadCliWorkspace(root, warnToStderr, true)
    out.reviewFiles = resolveSetting('lock.reviewFiles', workspaceConfig).value !== false
    out.staged = !hasHook(plugins, 'project')
    const {
      configs: found,
      strayReviews,
      shadowed,
      unread,
      nestedWorkspaces,
      sparse,
    } = await findProjectConfigs(root)
    // Left out, the project would leave the committed lock, as a run refuses it.
    if (sparse.length > 0) {
      const dirs = sparse.map(
        ({ file }) => relPosix(root, path.dirname(file)) || 'the workspace root project',
      )
      const add = `git sparse-checkout add ${[...new Set(sparse.map((s) => s.add))].join(' ')}`
      throw new UserError(
        new Set(dirs).size === 1
          ? `${dirs[0]} is outside this sparse checkout, so vx lock cannot read its ${path.basename(sparse[0]!.file)} — run \`${add}\``
          : `${listed(dirs, 5)} are outside this sparse checkout, so vx lock cannot read their configs — run \`${add}\``,
        'VX_E_LOCK',
      )
    }
    // A submodule a clone skipped: what the lock holds there would leave it,
    // and the committed lock flipped between machines. Asked only of what
    // the lock holds and the worktree lacks, so a full checkout pays nothing.
    const held = await readLockfile(root).catch(() => null)
    if (held !== null && mayHoldSubmodules(root)) {
      const here = new Set([
        ...found.map((f) => lockKey(root, f.dir)),
        ...nestedWorkspaces.map((d) => lockKey(root, d)),
      ])
      const missing = [
        ...Object.entries(held.projects).flatMap(([dir, p]) => (p.file === undefined ? [] : [dir])),
        ...(held.nestedWorkspaces ?? []),
      ].filter((dir) => dir !== '.' && !here.has(dir))
      const unchecked = [
        ...new Set(
          missing.flatMap((dir) => {
            const at = uncheckedSubmoduleSync(root, dir)
            return at === null ? [] : [at]
          }),
        ),
      ].sort()
      if (unchecked.length > 0)
        throw new UserError(
          `${listed(unchecked, 5)} ${unchecked.length === 1 ? 'is a submodule' : 'are submodules'} not checked out, so vx lock cannot read what the lock holds there — run \`git submodule update --init ${unchecked.join(' ')}\``,
          'VX_E_LOCK',
        )
    }
    out.strayReviews = strayReviews
    out.shadowed = shadowed
    out.unread = unread
    // The one load that evaluates: every reader reads the lock this writes.
    const configs = await loadProjectConfigs(
      found.map((f) => f.configPath),
      root,
    )
    // In the lock's form: a field left `undefined` is a key the stored JSON
    // never has. Entries, not assignment: a directory named `__proto__` is
    // a key of its own (D-152).
    out.fresh.projects = Object.fromEntries(
      found.map((f, i) => [
        lockKey(root, f.dir),
        {
          name: configs[i]!.name ?? pathName(root, f.dir),
          file: path.basename(f.configPath),
          config: JSON.parse(JSON.stringify(configs[i])) as ProjectConfig,
        },
      ]),
    )
    if (nestedWorkspaces.length > 0)
      out.fresh.nestedWorkspaces = nestedWorkspaces.map((dir) => lockKey(root, dir))
    // The stages edit what they are handed; the lock keeps what the configs say.
    const view = structuredClone(out.fresh)
    const lock = async (): Promise<Lockfile> => view
    out.all = await lockDiscovery(root, lock, plugins, cacheDir, warn)
    for (const m of out.all) {
      const why = m.configPath === null ? ignoredConfigRefusal(root, m) : undefined
      if (why !== undefined) throw new UserError(why, 'VX_E_LOCK')
      // Its configs are the nested workspace's: locked here, it held none, and
      // every reader said to run the `vx lock` that had just run.
      const by = addedByPlugin(m)
      const wall =
        by === undefined
          ? undefined
          : nestedWorkspaces.find((w) => m.dir === w || m.dir.startsWith(w + path.sep))
      if (wall !== undefined) {
        const [dir, inner] = [relPosix(root, m.dir), relPosix(root, wall)]
        throw new UserError(
          `plugin '${by}' adds project ${dir}, but ${inner}/.vx makes ${inner} a workspace of its own, which this one's lock cannot hold — leave ${dir} out of what the plugin discovers, or delete ${inner}/.vx`,
          'VX_E_LOCK',
        )
      }
    }
    const { projects, stage, reads } = await loadProjects({
      workspaceRoot: root,
      cacheDir,
      plugins,
      projectMetas: out.all,
      seeds: 'all',
      closure: false,
      configs: lock,
      warn,
      lock: true,
    })
    if (reads !== undefined) out.reads = reads
    for (const entry of projects.values()) resolved.set(entry.name, entry.config)
    // Each project as the stages left it, and nothing of the steps there: a
    // run reads its name, its config after the `project` stage and its
    // edges (in the dependencies lock) and runs no hook, so a mapping is made
    // here and nowhere else (2026-11-21).
    out.fresh.projects = finalProjects(root, out.all, out.fresh.projects, stage)
    // A plugin's project (turbo()'s) a sparse checkout left out is not
    // discovered: it would leave the committed lock, as a config does above.
    if (held !== null && sparseCheckoutSet(root)) {
      const gone = Object.entries(held.projects)
        .filter(
          ([dir, p]) =>
            p.file === undefined && dir !== '.' && !Object.hasOwn(out.fresh.projects, dir),
        )
        .map(([dir]) => dir)
      const left = gone.length === 0 ? null : sparseLeftDirsSync(root, gone)
      const dirs = gone.filter((d) => left?.has(d) === true).sort()
      if (dirs.length > 0)
        throw new UserError(
          `${listed(dirs, 5)} ${dirs.length === 1 ? 'is' : 'are'} outside this sparse checkout, so vx lock cannot read what the lock holds there — run \`git sparse-checkout add ${dirs.join(' ')}\``,
          'VX_E_LOCK',
        )
    }
    // So is one in a submodule a clone skipped: it would leave the lock too.
    if (held !== null && mayHoldSubmodules(root)) {
      const unchecked = [
        ...new Set(
          Object.entries(held.projects)
            .filter(
              ([dir, p]) =>
                p.file === undefined && dir !== '.' && !Object.hasOwn(out.fresh.projects, dir),
            )
            .flatMap(([dir]) => {
              const at = uncheckedSubmoduleSync(root, dir)
              return at === null ? [] : [at]
            }),
        ),
      ].sort()
      if (unchecked.length > 0)
        throw new UserError(
          `${listed(unchecked, 5)} ${unchecked.length === 1 ? 'is a submodule' : 'are submodules'} not checked out, so vx lock cannot read what the lock holds there — run \`git submodule update --init ${unchecked.join(' ')}\``,
          'VX_E_LOCK',
        )
    }
    out.staged = true
    out.loaded = true
    out.dependencies = await dependenciesOf(root, out.all, projects, plugins, cacheDir, warn)
    const claims = fingerprintClaims(plugins)
    const metas = out.all.map((p) => ({ name: p.name, dir: p.dir }))
    out.asRecorded = async (file, extras) => {
      const plugin = claims.get(file)
      if (plugin === undefined) return undefined
      const ctx = withRecordedExtras(
        { workspaceRoot: root, cacheDir, warn, projects: metas },
        extras,
      )
      const answer = await claimedDigests(plugin, file, ctx)
      return answer?.asRecorded === true ? answer.projects : undefined
    }
    checkBracketLiterals(root, projects.values())
    await checkExternal(projects.values(), claims, {
      workspaceRoot: root,
      cacheDir,
      warn,
      projects: metas,
    })
    const badNetwork = await sandboxConfigRefusal(
      projects.values(),
      plugins.some((p) => p.sandbox !== undefined),
    )
    if (badNetwork !== undefined) throw new UserError(badNetwork, 'VX_E_LOCK')
    const names = new Set<string>()
    for (const entry of projects.values()) {
      const tasks = Object.entries(entry.config.tasks ?? {})
      // Every project has a `build`; core's default one is nothing to freeze.
      if (tasks.some(([, t]) => !isDefaultBuild(t))) tasked.add(entry.name)
      for (const [t] of tasks) names.add(t)
    }
    const dependencyRules = workspaceConfig?.run?.rules?.dependencies ?? []
    if (dependencyRules.length > 0)
      checkDependencyRules(
        dependencyRules,
        out.all.map((m) => m.name),
        new Map([...projects.values()].map((p) => [p.name, p.config.tags ?? []])),
        buildPackageGraph(out.all, taskEdgesFrom(projects)),
        warn,
      )
    const rules = runRules(workspaceConfig)
    const nameOf = new Map(out.all.map((m) => [m.dir, m.name]))
    const nodes = everyGraphRefusal(
      {
        projects,
        packageGraph: buildPackageGraph(out.all),
        requested: expandRequested([...names], [...projects.keys()], projects, isDefaultBuild),
        workspaceRoot: root,
        rules,
        packages: out.all,
        nestedProjects: new Map(
          [...computeNestedProjectDirs(out.all, nestedWorkspaces)].map(([name, dirs]) => [
            name,
            dirs.map((dir) => {
              const project = nameOf.get(dir)
              return project === undefined
                ? { name: relPosix(root, dir), dir, workspace: true }
                : { name: project, dir }
            }),
          ]),
        ),
        projectConfigs: out.all.flatMap((m) =>
          m.configPath === null ? [] : [{ name: m.name, configPath: m.configPath }],
        ),
      },
      (err) => placedGraphRefusal(err, out.all, root),
    )
    // A dependency's outputs come into a key through that dependency: the graph
    // took them out of the lists of what reads them, and so the lock holds them.
    for (const node of nodes.values()) {
      const entry = projects.get(node.projectName)
      const own = entry?.config.tasks?.[node.taskName]
      if (entry === undefined || own === undefined || own.inputs === node.config.inputs) continue
      const config: ProjectConfig = {
        ...entry.config,
        tasks: { ...entry.config.tasks, [node.taskName]: { ...own, inputs: node.config.inputs! } },
      }
      entry.config = config
      resolved.set(node.projectName, config)
      out.fresh.projects[lockKey(root, entry.dir)]!.config = config
    }
    if (hasHook(plugins, 'graph'))
      await applyGraphStage(plugins, nodes, {
        workspaceRoot: root,
        cacheDir,
        projectMetas: out.all,
        warn,
        rules,
      })
    // A run refuses it after its `graph` stage; the lock, which holds the
    // graph every run trusts, refuses it too.
    refuseFiltersThroughGroups(nodes)
    const nestedDirs = computeNestedProjectDirs(out.all)
    for (const node of nodes.values())
      try {
        refuseLinkedOutputs(node, root, nestedDirs.get(node.projectName) ?? [])
      } catch (err) {
        if (isUserError(err)) throw new UserError(`${node.id}: ${err.message}`, 'VX_E_LOCK')
        throw err
      }
    // A typo in a pipeline's task waited for the CI job that runs it.
    refuseUnknownPipelineTasks(
      workspaceConfig?.pipelines,
      nodes.keys(),
      projects.keys(),
      await workspaceFile(root),
    )
  } catch (err) {
    if (isUserError(err))
      return {
        ...out,
        broken: placedGraphRefusal(err, out.all, root) ?? err.message,
        brokenCode: errorCode(err),
        ...(err.parts ? { brokenParts: err.parts } : {}),
        ...(err instanceof ConfigsRefused ? { alsoBroken: err.all.slice(1) } : {}),
      }
    throw err
  }
  return out
}

/** Each pipeline's task a node of the locked graph, or the lock refused naming it. */
function refuseUnknownPipelineTasks(
  pipelines:
    | Readonly<
        Record<
          string,
          {
            readonly tasks: readonly string[]
            readonly excludeDependencies?: true | readonly string[]
          }
        >
      >
    | undefined,
  ids: Iterable<string>,
  names: Iterable<string>,
  /** `.vx/workspace.*`, which the refusal names so `vx lock` frames its line. */
  file: string | null,
): void {
  if (pipelines === undefined) return
  const at = (name: string, key: string) =>
    file === null ? `pipelines.${name}.${key}` : `${file}: \`pipelines.${name}.${key}\``
  const all = new Set(ids)
  const bare = new Set([...all].map((id) => id.slice(id.lastIndexOf('#') + 1)))
  // Every project has a `build`: core's default one, which the graph leaves
  // out where it has nothing to run.
  const projects = new Set(names)
  const known = (t: string): boolean => {
    const at = t.lastIndexOf('#')
    if (at < 0) return t === 'build' || bare.has(t)
    return all.has(t) || (t.slice(at + 1) === 'build' && projects.has(t.slice(0, at)))
  }
  for (const [name, p] of Object.entries(pipelines)) {
    const unknown = p.tasks.filter((t) => !known(t))
    if (unknown.length > 0)
      throw new UserError(
        `${at(name, 'tasks')} names ${unknown.join(', ')}, which no project declares; tasks: ${[...bare].sort().join(', ')}${lookAlikes(unknown, [...all, ...bare])}`,
        'VX_E_CONFIG',
      )
    // A name, never `pkg#task`, as the run's `--exclude-dependencies` takes it.
    // `true` drops every dependency edge: no names to check.
    const names = Array.isArray(p.excludeDependencies) ? p.excludeDependencies : []
    const ghosts = names.filter((t) => t.includes('#') || (t !== 'build' && !bare.has(t)))
    if (ghosts.length > 0)
      throw new UserError(
        `${at(name, 'excludeDependencies')} names ${ghosts.join(', ')}, which no project declares (it takes task names, not project#task); tasks: ${[...bare].sort().join(', ')}${lookAlikes(ghosts, bare)}`,
        'VX_E_CONFIG',
      )
  }
}

/** Names `typed` holds in the other Unicode form of a known one: printed alike, the list read as nonsense. */
function lookAlikes(typed: readonly string[], known: Iterable<string>): string {
  const byForm = new Map<string, string>()
  for (const k of known) byForm.set(k.normalize('NFC'), k)
  const said: string[] = []
  for (const t of typed) {
    const k = byForm.get(t.normalize('NFC'))
    if (k !== undefined && k !== t) said.push(`${t} is not ${k}`)
  }
  return said.length === 0
    ? ''
    : ` — ${said.join(', ')}, though they look the same: they are written in different Unicode forms (NFC and NFD)`
}

/**
 * The task graph, or every refusal building it meets: the first build stops
 * at one, so a second collects every bad `dependsOn` entry and input overlap
 * to name the rest. A cycle stops that one too: then each requested task is
 * built alone (a cycle named once, whichever task reached it).
 * Only on the refused path.
 */
function everyGraphRefusal(
  options: Parameters<typeof buildTaskGraph>[0],
  placed: (err: UserError) => string | undefined,
): ReturnType<typeof buildTaskGraph> {
  try {
    return buildTaskGraph(options)
  } catch (first) {
    if (!isUserError(first)) throw first
    // One refusal however a build met it: a cycle or a pair of tasks is
    // named from whichever end that task's build started at.
    const keyOf = (err: UserError): string => {
      const ids = err.message.match(/[^\s:'"`,]+#[^\s:'"`,]+/g)
      return ids === null ? err.message : `${err.code}\0${[...new Set(ids)].sort().join('\0')}`
    }
    const all = new Map<string, UserError>([[keyOf(first), first]])
    const note = (refusals: readonly UserError[]): void => {
      for (const err of refusals) {
        const key = keyOf(err)
        if (all.has(key)) continue
        const at = placed(err)
        all.set(key, at === undefined ? err : new UserError(at, err.code))
      }
    }
    // One build collects every bad entry and input overlap. Built per task
    // instead, a 1,500-task chain each reading the one before it rebuilt
    // and rechecked its whole closure per task: 295 s.
    const collected: UserError[] = []
    let whole = true
    try {
      buildTaskGraph({ ...options, refusals: collected })
    } catch (err) {
      if (!isUserError(err)) throw err
      // A refusal no build goes past (a cycle): each task is built alone.
      whole = false
    }
    if (whole) {
      note(collected)
      if (all.size < 2) throw first
      throw new ConfigsRefused([...all.values()])
    }
    const sound = new Set<string>()
    for (const one of options.requested) {
      if (sound.has(`${one.project}#${one.task}`)) continue
      const refusals: UserError[] = []
      try {
        const nodes = buildTaskGraph({ ...options, requested: [one], refusals })
        if (refusals.length === 0) for (const id of nodes.keys()) sound.add(id)
      } catch (err) {
        if (!isUserError(err)) throw err
        refusals.push(err)
      }
      note(refusals)
    }
    if (all.size < 2) throw first
    throw new ConfigsRefused([...all.values()])
  }
}

interface GraphCheck {
  /** A graph rule's refusal, or a config that does not load; null when sound. */
  broken: string | null
  /** `broken`'s error code (`VX_E_CYCLE`, `VX_E_CONFIG`, …). */
  brokenCode?: string
  brokenParts?: RefusalParts
  /** Every config loaded and resolved: `broken`, if set, is a graph rule's refusal. */
  loaded: boolean
  /**
   * `fresh.projects` holds each config as the `project` stage leaves it:
   * the stage ran, or no plugin fills it. A refusal before the stage
   * leaves the configs as written, which no lock entry is.
   */
  staged: boolean
  /** The other configs that do not load, past `broken`. */
  alsoBroken?: readonly UserError[]
  /** The lock the configs evaluate to here. */
  fresh: Lockfile
  /** Every project, as a run discovers them from `fresh`. */
  all: ProjectMeta[]
  /** The projects that have a task. */
  tasked: Set<string>
  /** Each project's config as a run resolves it, plugins applied. */
  resolved: Map<string, ProjectConfig>
  /** `lock.reviewFiles`. */
  reviewFiles: boolean
  /** Review copies in a directory no config is in (`findProjectConfigs`). */
  strayReviews: string[]
  /** Config files a higher-precedence one beside them hides (`findProjectConfigs`). */
  shadowed: { file: string; read: string }[]
  /** `vx.config.*` files by a name vx does not read, where no config is read (`findProjectConfigs`). */
  unread: string[]
  /** What the dependencies resolve to here; null when the configs did not load. */
  dependencies: DependenciesLock | null
  /**
   * The claimant's digests of `file` with each extra file at the hash given
   * (`withRecordedExtras`); undefined when it cannot answer so.
   */
  asRecorded?: (
    file: string,
    extras: Readonly<Record<string, string>>,
  ) => Promise<Readonly<Record<string, string>> | undefined>
  /** The files the `project` stage made each project's config from, by directory. */
  reads?: ReadonlyMap<string, ReadonlySet<string>>
}

/** Each project's edges and each claimed file's digests, as `--affected` reads them back. */
async function dependenciesOf(
  root: string,
  all: readonly ProjectMeta[],
  projects: ReadonlyMap<string, ProjectEntry>,
  plugins: Parameters<typeof fingerprintClaims>[0],
  cacheDir: string,
  warn: (message: string) => void,
): Promise<DependenciesLock> {
  let declared: ReturnType<typeof declaredOutputs> | undefined
  const ctx = withExtraHashes(
    {
      workspaceRoot: root,
      cacheDir,
      warn,
      projects: all.map((p) => ({ name: p.name, dir: p.dir })),
    },
    {
      held: new Map(),
      declared: () =>
        (declared ??= declaredOutputs(
          root,
          all.map((p) => [p.dir, p.name, projects.get(p.name)?.config]),
        )),
    },
  )
  const files = new Map<string, NonNullable<Awaited<ReturnType<typeof claimedDigests>>>>()
  for (const [file, plugin] of fingerprintClaims(plugins)) {
    const answer = await claimedDigests(plugin, file, ctx)
    if (answer !== undefined) files.set(file, answer)
  }
  return dependenciesLock(all, files)
}

/**
 * Each project's lock entry as the stages left it, sorted by directory:
 * its name, its config file, the plugin that
 * added it, and its config after the `project` stage (`evaluated` where no
 * plugin fills it).
 */
function finalProjects(
  root: string,
  all: readonly ProjectMeta[],
  evaluated: Lockfile['projects'],
  stage: ReadonlyMap<string, ProjectConfig> | undefined,
): Lockfile['projects'] {
  const entries = all.map((meta): [string, LockedProject] => {
    const dir = lockKey(root, meta.dir)
    const held = Object.hasOwn(evaluated, dir) ? evaluated[dir] : undefined
    const by = addedByPlugin(meta)
    const config = stage?.get(meta.dir) ?? held?.config
    return [
      dir,
      {
        name: meta.name,
        ...(held?.file !== undefined ? { file: held.file } : {}),
        ...(by !== undefined ? { by } : {}),
        ...(config !== undefined ? { config } : {}),
      },
    ]
  })
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(entries)
}

/** `config` with the lists the key reads as sets sorted: disks list a folder in different orders. */
function setsSorted(config: ProjectConfig): ProjectConfig {
  if (config.tasks === undefined) return config
  const sorted = <T>(o: T, ...sets: (keyof T)[]): T => {
    // A review copy is a file anyone edits: any value may sit here.
    if (o === null || typeof o !== 'object' || Array.isArray(o)) return o
    const out = { ...o }
    for (const k of sets) {
      const v = out[k]
      if (Array.isArray(v) && v.every((x) => typeof x === 'string'))
        out[k] = v.toSorted() as typeof v
    }
    return out
  }
  const tasks = Object.entries(config.tasks).map(([name, t]) => {
    const task = sorted(t, 'dependsOn')
    if (task?.inputs) task.inputs = sorted(task.inputs, 'env', 'files', 'workspaceFiles')
    if (task?.outputs) task.outputs = sorted(task.outputs, 'files', 'workspaceFiles')
    if (task?.exec?.env)
      task.exec = { ...task.exec, env: sorted(task.exec.env, 'passThrough', 'secret') }
    return [name, task] as const
  })
  return { ...config, tasks: Object.fromEntries(tasks) }
}

/** Whether two configs are one to the key. */
function sameConfig(a: ProjectConfig | undefined, b: ProjectConfig | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return Bun.deepEquals(a, b, true) || Bun.deepEquals(setsSorted(a), setsSorted(b), true)
}

const LOCK_PATHSPECS = [`:(exclude,glob)**/${REVIEW_FILE}`, ':(exclude,glob)**/.vx/*.lock']

function configured(all: readonly ProjectMeta[]): ConfiguredMeta[] {
  return all.filter((m): m is ConfiguredMeta => m.configPath !== null)
}

/**
 * `vx init`'s last step: the lock, as `vx lock` writes it, its line
 * returned for the report's `lock` row. A refusal (a graph rule, a config
 * that does not load) is printed and leaves the written configs in place.
 */
export async function lockAfterMigration(root: string): Promise<{ code: number; said: string }> {
  let said = ''
  try {
    const code = await lockWorkspace(root, warnToStderr, (line) => (said = line))
    return { code, said }
  } catch (err) {
    if (!isUserError(err)) throw err
    notWritten(err.message, err.parts, err instanceof ConfigsRefused ? err.all.slice(1) : [])
    return { code: 1, said }
  }
}

/** Refusals shown in full past the first; the rest are counted. */
const ALSO_SHOWN = 4
/** Review copies written at once: well under macOS's default 256 descriptors. */
const REVIEW_WIDTH = 64

/** One refusal `notWritten` prints, and the configs it reaches when it is in a file they import. */
interface Refused {
  message: string
  parts?: RefusalParts
  usedBy: string[]
}

/**
 * The lock refused: the refusal's own parts, or its config line and frame,
 * or its message; then each other config that does not load, so one run
 * names what a repo must fix. A field set in a file several configs import
 * is one refusal, said once with the configs it reaches.
 */
function notWritten(
  message: string,
  parts: RefusalParts | undefined,
  also: readonly UserError[] = [],
): void {
  // Masked: a config's own throw is its author's text, and quotes what
  // it read (L-11). bin.ts masks what reaches it; this is printed here.
  const groups = new Map<string, Refused>()
  for (const [i, e] of [{ message, parts }, ...also].entries()) {
    const masked = maskedLine(e.message)
    const c = e.parts === undefined ? configRefusal(masked, process.cwd()) : undefined
    const key = c?.via === undefined ? `#${i}` : `${c.where}\0${c.problem}`
    const group = groups.get(key)
    if (group !== undefined) group.usedBy.push(c!.via!)
    else
      groups.set(key, {
        message: masked,
        ...(e.parts !== undefined ? { parts: e.parts } : {}),
        usedBy: c?.via === undefined ? [] : [c.via],
      })
  }
  const [first, ...rest] = [...groups.values()]
  const say = (g: Refused, headline: string) =>
    ui.print(
      'err',
      refusalNotice('vx lock', g.message, g.parts, {
        headline,
        ...(g.usedBy.length > 1 ? { usedBy: g.usedBy } : {}),
      }),
    )
  say(first!, 'lock not written')
  for (const g of rest.slice(0, ALSO_SHOWN)) say(g, 'also refused')
  const more = rest.slice(ALSO_SHOWN).reduce((n, g) => n + Math.max(1, g.usedBy.length), 0)
  if (more > 0)
    sayNotice('error', 'vx lock', `${more} more refusals; fix these, then run vx lock again`)
}

/** Names shown per note: a turbo() repo can have hundreds of bare projects. */
const BARE_SHOWN = 5

function bareNames(bare: readonly string[]): string {
  const more = bare.length - BARE_SHOWN
  return more > 0 ? `${bare.slice(0, BARE_SHOWN).join(', ')} and ${more} more` : bare.join(', ')
}

function bareNote(bare: readonly string[]): string {
  return bare.length === 0 ? '' : ` (and the tasks a plugin maps for ${bareNames(bare)})`
}

interface Review {
  name: string
  file: string
  config: ProjectConfig
  text: string
}

/** Each configured project's review copy: its resolved config, pretty. */
function sameJson(text: string, config: ProjectConfig): boolean {
  try {
    return sameConfig(JSON.parse(text), JSON.parse(JSON.stringify(config)))
  } catch {
    return false
  }
}

function reviewsOf(metas: ConfiguredMeta[], resolved: Map<string, ProjectConfig>): Review[] {
  return metas.flatMap((m) => {
    const config = resolved.get(m.name)
    if (config === undefined) return []
    return [
      {
        name: m.name,
        file: path.join(path.dirname(m.configPath), REVIEW_FILE),
        config,
        text: `${JSON.stringify(config, null, 2)}\n`,
      },
    ]
  })
}

/** Writes `text` to `file` unless it exists: one a user edited stays theirs. */
async function writeIfMissing(file: string, text: string): Promise<void> {
  try {
    const fh = await open(file, 'wx')
    await fh.writeFile(text)
    await fh.close()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
}

async function writeLock(
  root: string,
  check: GraphCheck,
  say: (line: string) => void,
): Promise<number> {
  const metas = configured(check.all)
  const bare = bareProjects(check.all, check.tasked)
  // By project name, as the refusal names them.
  const projects: Record<string, ProjectConfig> = Object.fromEntries(
    metas.map((m) => [m.name, check.fresh.projects[lockKey(root, m.dir)]!.config!]),
  )
  const reviews = check.reviewFiles ? reviewsOf(metas, check.resolved) : []
  const leaks = await lockLeaks(root, check, projects, reviews)
  if (leaks.length > 0) {
    notWritten('', {
      headline: 'these configs evaluated to a secret value',
      what: leaks.map((l) => l.at),
      why: 'the lock is committed, so the secret would be too',
      fix: `let the shell expand it ($${leaks[0]!.name} in the command, the name in exec.env.passThrough) instead of reading process.env in the config`,
    })
    return 1
  }
  // The copies first: one that cannot be written leaves the lock as it was,
  // not a new lock beside stale copies and a stack.
  for (const r of reviews) refuseSymlink(r.file, root)
  // `REVIEW_WIDTH` at a time: all at once ran out of macOS's default 256
  // descriptors in a 400-project workspace.
  const results: ({ file: string; err: NodeJS.ErrnoException } | null)[] = []
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < reviews.length) {
      const i = next++
      const r = reviews[i]!
      // A copy a formatter laid out its own way still says the same.
      const held = await Bun.file(r.file)
        .text()
        .catch(() => null)
      if (held !== null && (held === r.text || sameJson(held, r.config))) {
        results[i] = null
        continue
      }
      results[i] = await writeNoFollow(r.file, r.text, root).then(
        () => null,
        (err: unknown): { file: string; err: NodeJS.ErrnoException } => {
          if (typeof (err as NodeJS.ErrnoException).code !== 'string' || isOutOfFds(err)) throw err
          return { file: r.file, err: err as NodeJS.ErrnoException }
        },
      )
    }
  }
  await Promise.all(Array.from({ length: Math.min(REVIEW_WIDTH, reviews.length) }, lane))
  const blocked = results.filter((b) => b !== null)
  if (blocked.length > 0) {
    const first = blocked[0]!
    notWritten('', {
      headline: `${blocked.length === 1 ? 'a review copy' : 'review copies'} could not be written`,
      // The code and the copy's path: the message names the temp the write renames.
      what: blocked.map((b) => `${b.err.code}: ${relPosix(root, b.file)}`),
      fix: isFsRefusal(first.err)
        ? fsRefusalHint(first.err)
        : `remove what stands at ${relPosix(root, first.file)}, then run vx lock again`,
    })
    return 1
  }
  // The lock's own order where only the disk's listing order moved.
  const before = await readLockfile(root).catch(() => null)
  for (const [dir, entry] of Object.entries(check.fresh.projects)) {
    const was = Object.hasOwn(before?.projects ?? {}, dir)
      ? before?.projects[dir]?.config
      : undefined
    if (was !== undefined && sameConfig(was, entry.config)) entry.config = was
  }
  // Both renames under one exclusive hold: a run reads both under a shared one.
  const held = await holdLockFiles(root, 'exclusive')
  try {
    await writeAllOrNone(
      [lockfileWrite(root, check.fresh), dependenciesLockWrite(root, check.dependencies!)],
      root,
      { unchanged: 'kept' },
    )
  } finally {
    held()
  }
  await writeIfMissing(path.join(root, '.vx', '.gitattributes'), DOT_VX_GITATTRIBUTES)
  // Else a workspace set up by hand, committed after its lock, gets an
  // untracked one from its first run's cache: a dirty tree.
  await writeIfMissing(path.join(root, '.vx', '.gitignore'), DOT_VX_GITIGNORE)
  const n = metas.length
  say(
    `${n} project config${n === 1 ? '' : 's'} → ${LOCKFILE_NAME}, ${DEPENDENCIES_LOCK_NAME}${bareNote(bare)}`,
  )
  // A second config beside the one read was edited and nothing changed.
  warnShadowed(root, check, 'vx lock')
  // Named here too: a lock that wrote clean failed the `--check` after it.
  const strays = check.reviewFiles ? await strayCopies(check) : []
  for (const file of strays) sayNotice('warn', 'vx lock', strayLine(root, file))
  warnUnread(root, check, 'vx lock', strays)
  if (!check.reviewFiles) warnUnwrittenCopies(root, metas)
  await warnIgnoredWorkspace(root, 'vx lock', check)
  // `import.meta.dir` in a command locks this checkout's path: another
  // checkout's `--check` fails and its keys differ.
  // `/w/app` is no part of `/w/app-2`; any other character ends the path.
  const at = new RegExp(`${RegExp.escape(root)}(?![\\p{L}\\p{N}_.@+~-])`, 'u')
  for (const [name, config] of Object.entries(projects))
    if (at.test(JSON.stringify(config)))
      sayNotice(
        'warn',
        'vx lock',
        `${name}: its config holds this checkout's path (${root}), so another checkout locks it otherwise and keys it apart — use a path relative to the project, or $VX_RUN_WORKSPACE in the command`,
      )
  for (const line of await unkeyedReads(root, check)) sayNotice('warn', 'vx lock', line)
  return 0
}

/** How long `vx lock` waits on every task's runtime probes, asked at once. */
const PROBE_ANSWER_MS = 5_000

/**
 * What a task reads that its key never sees, said where the lock evaluates
 * every task: an ignored file a glob's last segment matches (a run names it
 * only on a miss, which a stale hit never brings). One git spawn at most,
 * and a task's runtime probes only for a file it would name: a probe that
 * prints the file's path keys it, so that file is not named. A task with
 * no `cache` is told the same: its key still decides for a cached task that
 * folds it, and inputs are a task's own (M 2026-12-05).
 */
async function unkeyedReads(root: string, check: GraphCheck): Promise<string[]> {
  const found: { task: string; ws: string; rel: string; glob: string }[] = []
  const answers = new Map<string, Promise<string>>()
  // One deadline for every probe: a hung one costs its note, never the lock.
  // vx's exit kills the probes still running.
  let probeDeadline: Promise<string> | undefined
  const probedOf = new Map<string, Promise<Set<string>>>()
  type Found = (typeof found)[number]
  // Each task's findings in its own list, merged in task order below: the
  // tasks run at once, so every probe starts before the one deadline counts
  // (one after another, a third 2 s probe got 1 s).
  const steps = check.all.flatMap((m) =>
    Object.entries(check.resolved.get(m.name)?.tasks ?? {}).map(async ([name, t]) => {
      const task = `${m.name}#${name}`
      // A task with no command reads nothing (a project's default `build`).
      if (t.exec === undefined) return { task, found: [] }
      const taskFound: Found[] = []
      // The workspace-relative paths a line of the task's probe output names.
      const probed = (): Promise<Set<string>> => {
        let got = probedOf.get(task)
        if (got !== undefined) return got
        const ask = async (cmd: string, workspace: boolean) => {
          const at = `${workspace ? root : m.dir}\0${cmd}`
          let out = answers.get(at)
          if (out === undefined)
            answers.set(
              at,
              (out = Promise.race([
                answerRuntime(cmd, m.dir, root, workspace).catch(() => ''),
                (probeDeadline ??= new Promise<string>((resolve) => {
                  setTimeout(resolve, PROBE_ANSWER_MS, '').unref()
                })),
              ])),
            )
          const base = workspace ? root : m.dir
          return (await out).split('\n').map((l) => relPosix(root, path.join(base, l)))
        }
        got = Promise.all([
          ...(t.inputs?.runtime ?? []).map((c) => ask(c, false)),
          ...(t.inputs?.workspaceRuntime ?? []).map((c) => ask(c, true)),
        ]).then((all) => new Set(all.flat()))
        probedOf.set(task, got)
        return got
      }
      const hasProbes =
        (t.inputs?.runtime?.length ?? 0) + (t.inputs?.workspaceRuntime?.length ?? 0) > 0
      const own = outputMatcher(t.outputs?.files ?? [])
      const ownWs = outputMatcher(t.outputs?.workspaceFiles ?? [])
      // A literal entry keys the ignored file it names, as a run's walk does.
      const named = (globs: readonly string[] | undefined, base: string) =>
        (globs ?? []).flatMap((g) => {
          const lit = g.startsWith('!') ? null : literalPath(g)
          return lit === null ? [] : [{ path: relPosix(root, path.join(base, lit)) }]
        })
      const literals = [...named(t.inputs?.files, m.dir), ...named(t.inputs?.workspaceFiles, root)]
      for (const [abs, rel, glob] of [
        ...ignoredByGlobs(t.inputs?.files, m.dir, root, literals),
        ...ignoredByGlobs(t.inputs?.workspaceFiles, root, root, literals),
      ]) {
        const ws = relPosix(root, abs)
        if (own(relPosix(m.dir, abs)) || ownWs(ws)) continue
        if (hasProbes && (await probed()).has(ws)) continue
        taskFound.push({ task, ws, rel, glob })
      }
      return { task, found: taskFound }
    }),
  )
  for (const step of await Promise.all(steps)) found.push(...step.found)
  const asked = found.map((f) => f.ws)
  const ignored = asked.length === 0 ? null : checkIgnoreSync(root, [...new Set(asked)])
  const keyedDirs = outrightIgnoredDirs(
    root,
    found.filter((f) => ignored?.has(f.ws) === true && f.rel.includes('/')).map((f) => f.ws),
  )
  return found
    .filter((f) => ignored?.has(f.ws) === true && !keyedDirs.has(path.posix.dirname(f.ws)))
    .map((f) => ignoredInputLine(f.task, f.rel, f.glob))
}

/**
 * The directories of `files` (root-relative) a glob names outright and git
 * lists nothing in, or ignores a new file directly in (`cfg/` ignored
 * whole): a run reads such a directory from disk and keys what the glob
 * matches there (`ignoredReach`), so its files are not left out.
 */
function outrightIgnoredDirs(root: string, files: readonly string[]): Set<string> {
  const dirs = [...new Set(files.map((f) => path.posix.dirname(f)))]
  if (dirs.length === 0) return new Set()
  const listed = listedSync(root, dirs)
  if (listed === null) return new Set()
  const held = new Set(
    dirs.filter((d) => listed.some((p) => p.startsWith(`${d}/`))).map((d) => path.join(root, d)),
  )
  return new Set(
    namedIgnoredReach(
      root,
      dirs.map((d) => path.join(root, d)),
      held,
    ).map((d) => relPosix(root, d)),
  )
}

/**
 * Where the plugins, run here, leave a project otherwise than the lock
 * records: one a `discover` plugin adds, names or no longer finds, or a
 * config-less one a `project` plugin maps. A run follows the record, so an
 * edited turbo.json or `project.json` is drift until `vx lock`. A
 * directory already in `drifted` (its config file's own drift) is named
 * once.
 */
function pluginDrift(lock: Lockfile, fresh: Lockfile, drifted: ReadonlySet<string>): string[] {
  const out: string[] = []
  const what = (dir: string): string => (dir === '.' ? 'the workspace root project' : dir)
  for (const [dir, now] of Object.entries(fresh.projects)) {
    if (drifted.has(dir)) continue
    const held = Object.hasOwn(lock.projects, dir) ? lock.projects[dir] : undefined
    if (held === undefined) {
      if (now.file === undefined) out.push(`${what(dir)} is not in the lock — run 'vx lock'`)
      continue
    }
    // A config deleted where a plugin still adds the package: the names
    // match, and the line read 'names it "a", the plugins here "a"'.
    if (held.name === now.name && held.file !== undefined && now.file === undefined)
      out.push(
        `the lock holds ${what(dir)}, which has no vx.config now ('${now.by}' adds it without one) — run 'vx lock'`,
      )
    else if (held.name !== now.name || held.by !== now.by)
      out.push(
        `${what(dir)}: the lock names it ${JSON.stringify(held.name ?? null)}${held.by === undefined ? '' : ` (added by '${held.by}')`}, the plugins here ${JSON.stringify(now.name ?? null)}${now.by === undefined ? '' : ` (added by '${now.by}')`} — run 'vx lock'`,
      )
    else if (now.file === undefined && !Bun.deepEquals(now.config, held.config, true))
      out.push(
        `${what(dir)}: the plugins map it differently from the lock here — a file ` +
          `a plugin reads, the environment, or the plugin's version changed; run 'vx lock'` +
          configDiff(held.config, now.config)
            .map((d) => `\n  ${maskedLine(d)}`)
            .join(''),
      )
  }
  for (const [dir, held] of Object.entries(lock.projects))
    if (held.file === undefined && !Object.hasOwn(fresh.projects, dir))
      out.push(`the lock holds ${what(dir)}, which no plugin adds now — run 'vx lock'`)
  return out
}

/** The first places (three at most) two evaluated configs differ: `path: locked → now`. */
function configDiff(locked: unknown, now: unknown, at = '', out: string[] = []): string[] {
  if (out.length >= 3 || Bun.deepEquals(locked, now, true)) return out
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'
  if (isObj(locked) && isObj(now) && Array.isArray(locked) === Array.isArray(now)) {
    for (const k of new Set([...Object.keys(locked), ...Object.keys(now)])) {
      const next = Array.isArray(now) ? `${at}[${k}]` : at === '' ? k : `${at}.${k}`
      configDiff(locked[k], now[k], next, out)
    }
    return out
  }
  const [was, is] = [locked, now].map((v) =>
    // Masked before the cut: a value cut short no longer matches whole, and
    // its head showed (`"A_KEY":"sup3rsecre…`).
    v === undefined ? '(none)' : maskedLine(JSON.stringify(v)),
  ) as [string, string]
  // Both cut from where they part: two long values alike in their first 60
  // characters showed the same text on both sides of the arrow.
  let same = 0
  while (same < was.length && was[same] === is[same]) same++
  const from = was.length > 60 || is.length > 60 ? Math.max(0, same - 20) : 0
  out.push(`${at}: ${cut(was, from)} → ${cut(is, from)}`)
  return out
}

function cut(s: string, from: number): string {
  const head = from > 0 ? `…${s.slice(from)}` : s
  return head.length > 60 ? `${head.slice(0, 59)}…` : head
}

/**
 * Review copies with no config beside them, sorted. One left beside a
 * config since deleted shows reviewers tasks nothing runs, and keys the
 * `**` of a project around it. vx never deletes a committed file; it
 * names it. A project kept without a config (a plugin's) is checked on
 * disk; any other directory is what discovery listed.
 */
async function strayCopies(check: GraphCheck): Promise<string[]> {
  const kept = await Promise.all(
    check.all
      .filter((m) => m.configPath === null)
      .map(async (m) => {
        const file = path.join(m.dir, REVIEW_FILE)
        return (await Bun.file(file).exists()) ? file : null
      }),
  )
  return [...new Set([...kept.filter((f) => f !== null), ...check.strayReviews])].sort()
}

/**
 * A copy's config renamed to a name vx does not read (`.json`, `.tsx`)
 * is still there: "delete it" was the wrong advice. Looked for only here,
 * once a copy is already stray.
 */
function strayLine(root: string, file: string): string {
  const copy = `${relPosix(root, file)} has no vx.config beside it`
  let names: string[] = []
  try {
    names = readdirSync(path.dirname(file))
  } catch {
    // gone or unreadable: nothing beside it to name
  }
  const unread = names
    .filter((n) => n.startsWith('vx.config.') && !PROJECT_CONFIG_FILENAMES.includes(n))
    .sort()[0]
  if (unread === undefined) return `${copy} — delete it`
  const exts = PROJECT_CONFIG_FILENAMES.map((n) => n.slice('vx.config.'.length)).join(', ')
  return `${copy}: ${unread} is not a config vx reads (${exts})`
}

/**
 * Where the lock `vx lock` would write holds a secret value here: the
 * configs, the review copies and the `project` stage's record, all
 * committed (a place two hold is named once). A value the config's source,
 * a local module it imports or a file the `project` stage read for it
 * spells is the repo's own text, not one the
 * evaluation read: `docker compose up postgres` beside
 * `DATABASE_URL=postgres://postgres:postgres@…` refused every relock. Read
 * only when some value matched, so the common lock reads nothing more.
 */
async function lockLeaks(
  root: string,
  check: GraphCheck,
  projects: Record<string, ProjectConfig>,
  reviews: readonly Review[],
): Promise<Array<{ at: string; name: string }>> {
  const nameAt = new Map(check.all.map((m) => [lockKey(root, m.dir), m.name]))
  // A config-less project's config is the `project` stage's alone.
  const staged = Object.entries(check.fresh.projects).flatMap(([dir, e]) =>
    e.file === undefined && e.config !== undefined
      ? [[nameAt.get(dir) ?? dir, e.config] as const]
      : [],
  )
  const committed = Object.fromEntries([
    ...reviews.map((r) => [r.name, r.config] as const),
    ...staged,
  ])
  const scan = (spelled: (project: string, value: string) => boolean) => {
    const leaks = secretsIn(projects, spelled)
    const named = new Set(leaks.map((l) => l.at))
    for (const l of secretsIn(committed, spelled)) if (!named.has(l.at)) leaks.push(l)
    return leaks
  }
  if (scan(() => false).length === 0) return []
  // And each file the `project` stage made a config from: a package.json
  // script turbo() maps is committed text, as a config's own is.
  const read = (file: string): Promise<string | null> =>
    Bun.file(file)
      .text()
      .catch(() => null)
  const texts = new Map(
    await Promise.all(
      check.all.map(async (m) => {
        const own = m.configPath === null ? [] : await sourceTexts(m.configPath)
        const mapped = await Promise.all([...(check.reads?.get(m.dir) ?? [])].map(read))
        return [m.name, [...own, ...mapped.filter((t) => t !== null)]] as const
      }),
    ),
  )
  // Text the last commit holds is published already, whichever way the config
  // read it. The working copy's is not: a token pasted there to debug.
  const asked = new Map<string, boolean>()
  const tracked = (value: string): boolean => {
    // git reads each line as a pattern of its own.
    if (value.includes('\n')) return false
    let hit = asked.get(value)
    if (hit === undefined) {
      hit =
        Bun.spawnSync(
          // On stdin: a process list shows arguments. A lock never vouches for itself.
          ['git', 'grep', '-qF', '-f', '-', 'HEAD', '--', '.', ...LOCK_PATHSPECS],
          {
            cwd: root,
            env: gitEnv(),
            stdin: Buffer.from(value),
            stdout: 'ignore',
            stderr: 'ignore',
          },
        ).exitCode === 0
      asked.set(value, hit)
    }
    return hit
  }
  return scan(
    (project, value) =>
      texts.get(project)?.some((t) => t.includes(value)) === true || tracked(value),
  )
}

/** Git lists submodules in a file at the repository's top, which may be above the workspace. */
function mayHoldSubmodules(root: string): boolean {
  const top = locateGitDir(root)?.gitRoot
  return top === undefined || existsSync(path.join(top, '.gitmodules'))
}

/** A config's text and each local module's it imports, as `vx watch` finds them. */
async function sourceTexts(configPath: string): Promise<string[]> {
  const read = (file: string): Promise<string | null> =>
    Bun.file(file)
      .text()
      .catch(() => null)
  const own = await read(configPath)
  if (own === null) return []
  const imported = await Promise.all((await configImports(configPath, own)).map(read))
  return [own, ...imported.filter((t) => t !== null)]
}

/**
 * Each place an evaluated config holds the value of a secret in this
 * environment, by the rule output masking uses (a secret-named variable,
 * one a task lists in `exec.env.secret`, or a define of such a name whose
 * value this environment holds). The lock is committed, so such a value
 * would be published, and masking it would freeze a `***` that every run
 * runs (L-42). A value the project's own source text `spelled` is not
 * one the config evaluated: it is committed already.
 */
function secretsIn(
  projects: Record<string, ProjectConfig>,
  spelled: (project: string, value: string) => boolean,
): Array<{ at: string; name: string }> {
  const named = new Set<string>()
  const defines: Array<[name: string, value: string]> = []
  for (const config of Object.values(projects)) {
    for (const task of Object.values(config.tasks ?? {})) {
      const secret = task?.exec?.env?.secret ?? []
      for (const n of secret) named.add(n)
      for (const [n, v] of Object.entries(task?.exec?.env?.define ?? {}))
        if (secretNamed(n) || secret.includes(n)) defines.push([n, v])
    }
  }
  // Each variable's own mask: what the output masks of it, a URL's
  // password and a key's lines too, not only the whole value.
  const secrets: [mask: SecretMask, name: string][] = []
  for (const [name, value] of Object.entries(process.env)) {
    const mask =
      value === undefined ? null : secretMask([{ [name]: value }], named.has(name) ? [name] : [])
    if (mask !== null) secrets.push([mask, name])
  }
  // The output masks a secret define's value by the define's name, so
  // `API_TOKEN: process.env.MY_CREDS` printed masked and locked in clear.
  // Only a value this environment holds counts: a literal define is the
  // config's own committed text, and npm's `'${NPM_TOKEN}'` is no secret.
  for (const [n, v] of defines) {
    const mask = secretMask([{ [n]: v }], [n])
    if (mask === null) continue
    for (const [name, value] of Object.entries(process.env))
      if (value !== undefined && mask.spans(value).length > 0) secrets.push([mask, name])
  }
  if (secrets.length === 0) return []
  const found: Array<{ at: string; name: string }> = []
  const walk = (project: string, at: string, v: unknown): void => {
    if (typeof v === 'string') {
      for (const [mask, name] of secrets) {
        const place = `${project}: ${at} holds $${name}`
        // A define's mask and its variable's own both find one value.
        if (
          mask.spans(v).some(([s, e]) => !spelled(project, v.slice(s, e))) &&
          !found.some((f) => f.at === place)
        )
          found.push({ at: place, name })
      }
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(project, `${at}[${i}]`, x))
    } else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(project, at === '' ? k : `${at}.${k}`, x)
    }
  }
  for (const [project, config] of Object.entries(projects)) walk(project, '', config)
  return found
}

/** A second config beside the one read: edited, it changes nothing. */
function warnShadowed(root: string, check: GraphCheck, verb: string): void {
  for (const { file, read } of check.shadowed)
    sayNotice(
      'warn',
      verb,
      `${relPosix(root, file)} is not read: ${path.basename(read)} beside it is — delete one`,
    )
}

/**
 * A `vx.config.json` or `.tsx` where no config is read: its directory is no
 * project. A stray review copy's line names it already.
 */
function warnUnread(root: string, check: GraphCheck, verb: string, strays: string[]): void {
  const named = new Set(strays.map((f) => path.dirname(f)))
  const exts = PROJECT_CONFIG_FILENAMES.map((n) => n.slice('vx.config.'.length)).join(', ')
  for (const file of check.unread) {
    const rel = relPosix(root, file)
    if (rel.startsWith('.vx/'))
      sayNotice(
        'warn',
        verb,
        `${rel} is not read: vx reads a .vx/workspace ending in ${exts} — move its settings into .vx/workspace.ts`,
      )
    else if (!named.has(path.dirname(file)))
      sayNotice(
        'warn',
        verb,
        `${rel} is not read: vx reads a vx.config ending in ${exts}, so its directory is no project`,
      )
  }
}

/**
 * The workspace config and the locks git ignores (a `.vx` line, as `.turbo`
 * and `.nx` are ignored): runs here pass, and a clone has no workspace, or no
 * lock, so CI said only "no .vx/workspace.ts". Tracked ones git reports as
 * kept. One `git check-ignore` (~3 ms beside the lock's config evaluation).
 */
async function warnIgnoredWorkspace(root: string, verb: string, check: GraphCheck): Promise<void> {
  const ws = await workspaceFile(root)
  const wsRel = ws === null ? null : relPosix(root, ws)
  const files = [...(wsRel === null ? [] : [wsRel]), LOCKFILE_NAME, DEPENDENCIES_LOCK_NAME]
  const copies = check.reviewFiles
    ? configured(check.all).map((m) => relPosix(root, path.join(m.dir, REVIEW_FILE)))
    : []
  const ignored = checkIgnoreSync(root, [...files, ...copies])
  if (ignored === null || ignored.size === 0) return
  const hidden = copies.filter((f) => ignored.has(f))
  if (hidden.length > 0)
    sayNotice('warn', verb, `git ignores ${listed(hidden, 3)}, so ${CLONE_LACKS_COPIES}`)
  if (!files.some((f) => ignored.has(f))) return
  const what =
    wsRel !== null && ignored.has(wsRel)
      ? 'a clone (CI) finds no workspace'
      : 'a clone (CI) has no lock, so its runs are refused'
  sayNotice(
    'warn',
    verb,
    `git ignores ${listed(
      files.filter((f) => ignored.has(f)),
      3,
    )}, so ${what} — unignore them and commit .vx/; vx keeps .vx/cache ignored itself`,
  )
}

const CLONE_LACKS_COPIES =
  '`vx lock --check` fails in a clone (CI) — unignore and commit them, or set `lock: { reviewFiles: false }`'

/** The review copies `lock.reviewFiles: false` left behind: nothing updates them, and vx deletes no committed file. */
function warnUnwrittenCopies(root: string, metas: readonly ConfiguredMeta[]): void {
  const left = metas
    .map((m) => path.join(m.dir, REVIEW_FILE))
    .filter((f) => existsSync(f))
    .map((f) => relPosix(root, f))
  if (left.length > 0)
    sayNotice(
      'warn',
      'vx lock',
      `${listed(left, 3)} ${left.length === 1 ? 'is a review copy' : 'are review copies'} vx no longer writes (lock.reviewFiles is off) — delete ${left.length === 1 ? 'it' : 'them'}`,
    )
}

/** One `vx lock --check` problem: its code is what an agent branches on. */
interface LockProblem {
  code: string
  message: string
}

/**
 * The drifted configs whose second evaluation differs from the first: a
 * config reading the clock failed every check, which named an edit or the
 * environment nobody had changed. Asked only of drift, so a clean check
 * evaluates nothing twice.
 */
async function unsteadyConfigs(
  root: string,
  lock: Lockfile,
  check: GraphCheck,
): Promise<{ unsteady: Set<string>; byCi: Set<string> }> {
  const none = { unsteady: new Set<string>(), byCi: new Set<string>() }
  if (!check.staged) return none
  const drift = Object.entries(check.fresh.projects).filter(([dir, fresh]) => {
    const locked = Object.hasOwn(lock.projects, dir) ? lock.projects[dir] : undefined
    return (
      fresh.file !== undefined &&
      locked?.file === fresh.file &&
      !sameConfig(fresh.config, locked.config)
    )
  })
  if (drift.length === 0) return none
  // Twice more, alike: the audit's own evaluation went through the plugins'
  // stages. One config at a time, the second round back to front: a counter in
  // a module the configs share gives each the value of its turn.
  const paths = drift.map(([dir, fresh]) => path.join(root, dir, fresh.file!))
  const evaluate = (order = paths) =>
    loadProjectConfigs(order, root, 1).then(
      (configs) => JSON.parse(JSON.stringify(configs)) as unknown[],
      () => null,
    )
  const [one, two] = [await evaluate(), await evaluate(paths.toReversed())]
  if (one === null || two === null) return none
  two.reverse()
  const steady = one.map((c, i) => Bun.deepEquals(c, two[i], true))
  // And once as the other side reads `CI`: told to run `vx lock`, a user wrote
  // the same lock again, and CI failed again.
  const turned = await asOtherSideOfCi(evaluate)
  const dirs = drift.map(([dir]) => dir)
  return {
    unsteady: new Set(dirs.filter((_, i) => !steady[i])),
    byCi: new Set(
      dirs.filter(
        (dir, i) =>
          steady[i] &&
          !Bun.deepEquals(one[i], turned?.[i], true) &&
          sameConfig(turned?.[i] as ProjectConfig | undefined, lock.projects[dir]!.config),
      ),
    ),
  }
}

/** Drift `vx lock` fixes. */
const stale = (message: string): LockProblem => ({ code: 'VX_E_LOCK', message })

/**
 * For each claimed file whose extra files all moved hashes, none added or
 * gone: its digests under the hashes `read` records, which prove the file
 * itself unchanged (`sameRecord`).
 */
async function asRecordedOf(
  check: GraphCheck,
  read: DependenciesLock,
): Promise<Map<string, Readonly<Record<string, string>>>> {
  const out = new Map<string, Readonly<Record<string, string>>>()
  const fresh = check.dependencies
  if (fresh === null || check.asRecorded === undefined) return out
  for (const file of fresh.files) {
    const was = read.extras[file] ?? {}
    const now = fresh.extras[file] ?? {}
    if (Bun.deepEquals(was, now) || !Bun.deepEquals(Object.keys(was), Object.keys(now))) continue
    const digests = await check.asRecorded(file, was)
    if (digests !== undefined) out.set(file, digests)
  }
  return out
}

/**
 * Audit the lock: find and re-evaluate every config in the CURRENT
 * environment and deep-compare it with the locked object. That sees an
 * edit to the config, to a file it imports, and to the environment it
 * reads alike, and a config added or removed since.
 */
async function checkLock(root: string, json: boolean): Promise<number> {
  const check = await audit(root, warnToStderr)
  // A warning, as `vx lock` says it: the CI gate passed beside a hidden
  // config whose edit changed nothing.
  warnShadowed(root, check, 'vx lock --check')
  warnUnread(root, check, 'vx lock --check', check.reviewFiles ? await strayCopies(check) : [])
  await warnIgnoredWorkspace(root, 'vx lock --check', check)
  const { broken } = check
  const metas = configured(check.all)
  const bare = bareProjects(check.all, check.tasked)
  const answer = (problems: LockProblem[]): number => {
    if (json) {
      const out = {
        upToDate: problems.length === 0,
        // A plugin's mapping is audited too (`stageDrift`): none is left out.
        audited: metas.length + bare.length,
        notAudited: 0,
        problems,
      }
      ui.data('out', `${JSON.stringify(out)}\n`)
    }
    return problems.length === 0 ? 0 : 1
  }
  // A lock that does not read is drift `vx lock` fixes, as a missing one
  // is: the audit answers it in its own shape, not as a refusal.
  let lock: Lockfile | null
  try {
    lock = await readLockfile(root)
  } catch (err) {
    if (!isUserError(err)) throw err
    if (!json) sayNotice('error', 'vx lock --check', err.message)
    return answer([{ code: errorCode(err), message: err.message }])
  }
  if (!lock) {
    const problem = `no ${LOCKFILE_NAME} at ${root} — run \`vx lock\` first`
    if (!json) sayNotice('error', 'vx lock --check', problem)
    return answer([stale(problem)])
  }
  const failures: LockProblem[] = []
  const drifted = new Set<string>()
  const { unsteady, byCi } = await unsteadyConfigs(root, lock, check)
  for (const [dir, fresh] of Object.entries(check.fresh.projects)) {
    if (fresh.file === undefined) continue
    const rel = dir === '.' ? fresh.file : `${dir}/${fresh.file}`
    const locked = Object.hasOwn(lock.projects, dir) ? lock.projects[dir] : undefined
    const problem =
      locked?.file === undefined
        ? `${rel} is not in the lock — run 'vx lock'`
        : locked.file !== fresh.file
          ? `${rel} is not the ${locked.file} the lock holds for ${dir === '.' ? 'the workspace root project' : dir} — run 'vx lock'`
          : unsteady.has(dir)
            ? `${rel} evaluates differently each time it is evaluated, with nothing changed — ` +
              `it reads a value of its own moment (the clock, a random number) or one a module ` +
              `counts up from config to config, so no lock ` +
              `holds it; build it from its files and environment alone` +
              configDiff(locked.config, fresh.config)
                .map((d) => `\n  ${maskedLine(d)}`)
                .join('')
            : check.staged && !sameConfig(fresh.config, locked.config)
              ? (byCi.has(dir)
                  ? `${rel} evaluates differently on CI and off it — it reads CI, so no lock ` +
                    `holds both; put what differs in the command, a pipeline or a VX_RUN_* variable`
                  : `${rel} evaluates differently from the lock here — its config, a file ` +
                    `it imports, the environment it reads, or a plugin or vx version changed; run 'vx lock'`) +
                // What changed: a config that reads the environment shows no file diff.
                configDiff(locked.config, fresh.config)
                  .map((d) => `\n  ${maskedLine(d)}`)
                  .join('')
              : null
    if (problem === null) continue
    failures.push(stale(problem))
    drifted.add(dir)
  }
  const lockedWalls = lock.nestedWorkspaces ?? []
  const walls = check.fresh.nestedWorkspaces ?? []
  for (const dir of walls)
    if (!lockedWalls.includes(dir))
      failures.push(stale(`${dir} is a nested workspace the lock does not hold — run 'vx lock'`))
  for (const dir of lockedWalls)
    if (!walls.includes(dir))
      failures.push(
        stale(`the lock holds ${dir} as a nested workspace, which it is not now — run 'vx lock'`),
      )
  if (check.loaded) failures.push(...pluginDrift(lock, check.fresh, drifted).map(stale))
  // Every graph refusal, root-relative as the rest of the audit, by its own
  // code: the lock's audit is the one place an agent reads VX_E_CYCLE.
  if (broken !== null && check.loaded)
    for (const [code, m] of [
      [check.brokenCode ?? 'VX_E_REFUSED', broken] as const,
      ...(check.alsoBroken ?? []).map((e) => [errorCode(e), e.message] as const),
    ])
      failures.push({ code, message: m.startsWith(`${root}/`) ? m.slice(root.length + 1) : m })
  // What `vx lock` refuses to write here fails here too: a lock written
  // where the value was no secret passed in an env where it is one.
  if (check.loaded)
    for (const l of await lockLeaks(
      root,
      check,
      Object.fromEntries(
        metas.map((m) => [m.name, check.fresh.projects[lockKey(root, m.dir)]!.config!]),
      ),
      check.reviewFiles ? reviewsOf(metas, check.resolved) : [],
    ))
      // The config is what changes, as `vx lock` refusing it says.
      failures.push({
        code: 'VX_E_CONFIG',
        message: `${l.at}, a secret value here — the lock is committed, so the secret is too; let the shell expand $${l.name} instead of reading process.env in the config, then run 'vx lock'`,
      })
  // Each config that does not load, as `vx lock` names them: a CI fixing
  // one at a time re-ran the gate once per broken config.
  const refused: { code: string; message: string; parts?: RefusalParts }[] =
    broken === null || check.loaded
      ? []
      : [
          {
            code: check.brokenCode ?? 'VX_E_REFUSED',
            message: broken,
            ...(check.brokenParts ? { parts: check.brokenParts } : {}),
          },
          ...(check.alsoBroken ?? []).map((e) => ({
            code: errorCode(e),
            message: e.message,
            ...(e.parts ? { parts: e.parts } : {}),
          })),
        ]
  if (check.reviewFiles && check.loaded) {
    // A project the lock already fails is named once.
    const copies = await Promise.all(
      reviewsOf(
        metas.filter((m) => !drifted.has(lockKey(root, m.dir))),
        check.resolved,
      ).map(async (r) => {
        // Only a missing copy is "has no": a directory in its place, or one
        // this user cannot read, read as missing too.
        const text = await Bun.file(r.file)
          .text()
          .catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : err))
        // Compared as JSON: a formatter may lay the copy out its own way.
        if (typeof text === 'string' && sameJson(text, r.config)) return null
        const rel = relPosix(root, r.file)
        return text === null
          ? `"${r.name}" has no ${rel} — ${
              checkIgnoreSync(root, [rel])?.has(rel)
                ? 'git ignores it: unignore and commit it, or set `lock: { reviewFiles: false }`'
                : "run 'vx lock'"
            }`
          : typeof text !== 'string'
            ? `"${r.name}" (${rel}) could not be read (${text.code ?? text.message}) — remove it and run 'vx lock'`
            : `"${r.name}" (${rel}) is not what its config resolves to here — run 'vx lock'`
      }),
    )
    for (const f of copies) if (f !== null) failures.push(stale(f))
    for (const file of await strayCopies(check)) failures.push(stale(strayLine(root, file)))
  }
  // A config that does not load evaluated none: every locked project
  // read as gone, the healthy ones too.
  for (const dir of check.loaded ? Object.keys(lock.projects) : []) {
    if (lock.projects[dir]!.file !== undefined && !Object.hasOwn(check.fresh.projects, dir)) {
      const what = dir === '.' ? 'the workspace root project' : dir
      failures.push(stale(`the lock holds ${what}, which has no vx.config now — run 'vx lock'`))
    }
  }
  // Named only over a lock that holds: a config drift moves the record too.
  if (check.dependencies !== null && failures.length === 0) {
    const text = await Bun.file(path.join(root, DEPENDENCIES_LOCK_NAME))
      .bytes()
      .catch(() => null)
    const read = parseDependenciesLock(text)
    if (read === null || !sameRecord(read, check.dependencies, await asRecordedOf(check, read)))
      failures.push(
        stale(
          text === null
            ? `${DEPENDENCIES_LOCK_NAME} is missing — run 'vx lock'`
            : read === null
              ? // As a run refuses it: a merge conflict is named, not called drift.
                dependenciesLockRefusal(new TextDecoder().decode(text))
              : `${DEPENDENCIES_LOCK_NAME} is not what the dependencies resolve to here — run 'vx lock'`,
        ),
      )
  }
  if (json)
    // Root-relative, as every other problem: the loader names the absolute path.
    return answer([
      ...refused.map((r) => ({
        code: r.code,
        message: r.message.split(`${root}${path.sep}`).join(''),
      })),
      ...failures,
    ])
  if (failures.length + refused.length > 0) {
    for (const r of refused) ui.print('err', refusalNotice('vx lock --check', r.message, r.parts))
    for (const f of failures) sayNotice('error', 'vx lock --check', f.message)
    return 1
  }
  const n = metas.length
  const audited = `${n} project${n === 1 ? '' : 's'}`
  const mapped = bare.length === 0 ? '' : `; mapped by a plugin: ${bareNames(bare)}`
  ui.print('out', ui.status('ok', 'vx lock --check', `up to date (${audited}${mapped})`))
  return 0
}

/**
 * Each task's `inputs.external` against what the lockfile claims answer: a
 * task listing it with no claimant that keys names, or an entry that does
 * nothing over the project's declared names (a typo, a transitive package),
 * is refused here, where the config is named, not left to key nothing.
 */
async function checkExternal(
  entries: Iterable<{ name: string; config: ProjectConfig }>,
  claims: ReturnType<typeof fingerprintClaims>,
  ctx: Parameters<typeof claimedExternal>[2],
): Promise<void> {
  const wanting = [...entries].flatMap((e) =>
    Object.entries(e.config.tasks ?? {})
      .filter(([, t]) => t.inputs?.external !== undefined)
      .map(([task, t]) => ({ project: e.name, task, patterns: t.inputs!.external! })),
  )
  if (wanting.length === 0) return
  const answers = (
    await Promise.all([...claims].map(([file, plugin]) => claimedExternal(plugin, file, ctx)))
  ).filter((a) => a !== undefined)
  for (const { project, task, patterns } of wanting) {
    const at = `${project}#${task}.inputs.external`
    if (answers.length === 0)
      throw new UserError(
        claims.size === 0
          ? `${at}: no plugin keys this project's dependencies by name — declare a lockfile plugin that keys each project on its own dependencies, or drop inputs.external`
          : // A claimant that keys no single name (Yarn 1): asking for one
            // there read as if no lockfile plugin were declared.
            `${at}: ${[...new Set([...claims.values()].map((p) => p.name))].join(', ')} keys no single dependency here, only all of them — drop inputs.external, the task keys every dependency already`,
        'VX_E_LOCK',
      )
    const names = [...new Set(answers.flatMap((a) => a.get(project) ?? []))].sort()
    const dead = deadExternal(patterns, names)
    if (dead.length > 0) {
      const shown = names.length > 12 ? `${names.slice(0, 12).join(', ')}, …` : names.join(', ')
      throw new UserError(
        `${at}: ${dead.map((d) => JSON.stringify(d)).join(', ')} ${dead.length === 1 ? 'does' : 'do'} nothing — ` +
          `an entry names a dependency this project or the root declares, and a \`!\` entry takes back one an earlier entry selected ` +
          `(declared: ${shown === '' ? 'none' : shown})`,
        'VX_E_LOCK',
      )
    }
  }
}
