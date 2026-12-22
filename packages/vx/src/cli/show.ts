// `vx show [target]` — introspect the workspace's resolved configs: what a
// run would see here, now. Configs load through the same path a run uses
// (`loadProjects`): from the lock, with the plugin `config` and `project`
// stages applied, so a package a plugin gives tasks to shows them. No lock
// is `NO_LOCK`. No target: one line per project. `<project>`: every task's
// resolved config. `<pkg>#<task>`: one task. `<task>`: that task in every
// project declaring it.

import path from 'node:path'
import type { InputStability, ProjectConfig, TaskConfig } from '../config.js'
import { declaredTask } from '../graph/index.js'
import { isDefaultBuild } from '../graph/index.js'
import { affectedTaskProjects, projectAtDir, shellQuote } from '../orchestrator/index.js'
import { AFFECTED_EMPTY, flagHint, formatValue, refuse, seeHelp } from './help.js'
import {
  listed,
  nearMatches,
  relPosix,
  secretMask,
  type SecretMask,
  UserError,
} from '../util/index.js'
import * as ui from '../ui/index.js'
import { sayNotice } from '../ui/index.js'
import { type AffectedFilter, affectedFilterFor, resolveFilters } from './select.js'
import {
  discoverCliProjects,
  loadCliProjects,
  workspaceOfDiscovery,
  warnToStderr,
} from './workspace-config.js'
import {
  type AffectedChanges,
  buildPackageGraph,
  EMPTY_LOCK,
  findWorkspaceRoot,
  type ProjectEntry,
  type ProjectMeta,
} from '../workspace/index.js'
import { envName, runRules, settingEnv } from '../settings.js'

interface ShowArgs {
  target?: string
  format: 'pretty' | 'json'
  /** `--filter`, as `vx run` reads it: which projects the list shows. */
  filters: string[]
  /** `--affected[=<base>]`: `''` is the default base. */
  affected?: string
  /** The word after a bare `--affected`, read as the target: the base meant, when nothing is named so. */
  spacedBase?: string
  error?: string
}

export function parseShowArgs(args: readonly string[]): ShowArgs {
  const out: ShowArgs = { format: 'pretty', filters: [] }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--format' || a.startsWith('--format=')) {
      const fv = formatValue(a === '--format' ? args[++i] : a.slice('--format='.length), 'show')
      if (typeof fv === 'object') return { ...out, ...fv }
      out.format = fv
    } else if (a === '--filter' || a.startsWith('--filter=')) {
      const v = a === '--filter' ? args[++i] : a.slice('--filter='.length)
      // `--filter --format json` took `--format` as the pattern; no filter opens with `--`.
      if (v === undefined || v === '' || (a === '--filter' && v.startsWith('--')))
        return {
          ...out,
          error: `--filter requires a value: a project name, glob or path${seeHelp('show')}`,
        }
      out.filters.push(v)
    } else if (a === '--affected') {
      out.affected = ''
      const next = args[i + 1]
      if (next !== undefined && !next.startsWith('-')) out.spacedBase ??= next
    } else if (a.startsWith('--affected=')) {
      out.affected = a.slice('--affected='.length)
      if (out.affected === '') return { ...out, error: `${AFFECTED_EMPTY}${seeHelp('show')}` }
    } else if (a.startsWith('-'))
      return { ...out, error: `unknown flag: ${a}${flagHint('show', a)}${seeHelp('show')}` }
    else if (out.target !== undefined)
      return { ...out, error: `unexpected argument: ${a}${seeHelp('show')}` }
    // An empty name is a part of every name: its "did you mean" listed the
    // whole workspace.
    else if (a === '')
      return { ...out, error: `empty target (omit it to list every project)${seeHelp('show')}` }
    else out.target = a
  }
  return out
}

export async function showCmd(args: readonly string[]): Promise<number> {
  const parsed = parseShowArgs(args)
  if (parsed.error) return refuse('show', args, parsed.error, 'VX_E_USAGE')
  const root = await findWorkspaceRoot(process.cwd())
  const metas = await discoverCliProjects(root)
  const byName = new Map(metas.map((m) => [m.name, m]))

  // `//#task` is Turbo's root package's task: the root project here, and `//`
  // alone is that project, as `--filter //` reads it.
  const rootMeta = metas.find((m) => path.resolve(m.dir) === path.resolve(root))
  if (parsed.target === '//' || parsed.target?.startsWith('//#')) {
    if (rootMeta === undefined) {
      throw new UserError(
        `vx show: "${parsed.target}" names the workspace root's project, and the root is no project here — add a vx.config.ts at the root and run \`vx lock\` to make it one`,
        'VX_E_USAGE',
      )
    }
    parsed.target = `${rootMeta.name}${parsed.target.slice(2)}`
  }
  // A project's directory typed for its name: by edit distance, `p/a`
  // hinted `p/b`, another project.
  const atDir = (typed: string, suffix: string): string | undefined => {
    const name = projectAtDir(typed, root, metas)
    return name === undefined ? undefined : ` — did you mean ${name}${suffix}?`
  }
  const hashAt = parsed.target?.indexOf('#') ?? -1
  const projectName =
    parsed.target === undefined
      ? undefined
      : hashAt === -1
        ? parsed.target
        : parsed.target.slice(0, hashAt)
  const taskName = hashAt === -1 ? undefined : parsed.target!.slice(hashAt + 1)
  if (projectName === '' && taskName !== undefined && taskName !== '') {
    throw new UserError(
      `vx show: missing project name before '#' in "${parsed.target}"${taskName.includes('#') ? '' : ` (vx show ${shellQuote(taskName)} shows it in every project)`}`,
      'VX_E_USAGE',
    )
  }
  if (taskName === '') {
    const list = projectName === '' ? 'vx show' : `vx show ${shellQuote(projectName ?? '')}`
    throw new UserError(
      `vx show: missing task name after '#' in "${parsed.target}" (${list} lists the tasks)`,
      'VX_E_USAGE',
    )
  }
  if (projectName !== undefined && (taskName !== undefined || byName.has(projectName))) {
    if (!byName.has(projectName)) {
      throw new UserError(
        `vx show: unknown project: "${projectName}"${atDir(projectName, `#${taskName}`) ?? suggest(projectName, [...byName.keys()], '', 'projects')}`,
        'VX_E_UNKNOWN_PROJECT',
      )
    }
  }
  // A bare name that is no project is a TASK: shown in every project that
  // declares it, so the whole workspace loads.
  const bareTask = projectName !== undefined && taskName === undefined && !byName.has(projectName)
  const scope = projectName === undefined || bareTask ? 'all' : [projectName]

  // `turbo ls --filter` / `nx show projects --affected`: the list, and a
  // task's projects, narrowed by the selection `vx run` would make.
  let selected: Set<string> | undefined
  // A task's projects under `--affected` are the ones whose task the run
  // keeps: the change reaches another project only along a task edge.
  let byDiff: { changes: AffectedChanges; outright?: readonly string[] | undefined } | undefined
  // The selection's own notice ("nothing affected since …"), said already.
  let saidEmpty = false
  if (parsed.filters.length > 0 || parsed.affected !== undefined) {
    if (scope !== 'all') {
      throw new UserError(
        'vx show: --filter and --affected narrow a list: `vx show` or `vx show <task>`',
        'VX_E_USAGE',
      )
    }
    const raw = [...parsed.filters]
    let affected: AffectedFilter | undefined
    if (parsed.affected !== undefined) {
      const f = await affectedFilterFor(
        process.cwd(),
        parsed.affected,
        'drop --affected to list them all',
        metas,
      )
      if ('error' in f) throw new UserError(`vx show: ${f.error}`, f.code ?? 'VX_E_USAGE')
      affected = f
      raw.unshift(f.filter)
    }
    // The list, with no task, follows the run's per-task verdict too (M,
    // 2026-11-25): a project is listed when one of its tasks is affected, so
    // a workspace config edit no plugin keys on lists none.
    const r = await resolveFilters(process.cwd(), raw, {}, affected, 'show', metas)
    if ('error' in r) throw new UserError(`vx show: ${r.error}`, r.code ?? 'VX_E_USAGE')
    if ('empty' in r) {
      sayNotice('info', 'vx show', r.empty)
      saidEmpty = true
    }
    selected = new Set('empty' in r ? [] : r.names)
    if ('names' in r && r.affected !== undefined)
      byDiff = { changes: r.affected, outright: r.outright }
  }
  const inSelection = (name: string): boolean => selected === undefined || selected.has(name)
  const affectedArgs = (
    diff: NonNullable<typeof byDiff>,
    projects: Map<string, ProjectEntry>,
  ): Omit<Parameters<typeof affectedTaskProjects>[0], 'tasks' | 'candidates'> => {
    const ws = workspaceOfDiscovery(metas)!
    return {
      changes: diff.changes,
      outright: diff.outright,
      projects,
      packageGraph: buildPackageGraph(metas),
      projectMetas: metas,
      plugins: ws.plugins,
      workspaceRoot: root,
      cacheDir: ws.cacheDir,
      rules: runRules(ws.workspaceConfig),
      warn: warnToStderr,
    }
  }

  // A project a sparse checkout left out is shown as the lock holds it: what
  // a run would read once it is checked out.
  const projects = await loadCliProjects(root, metas, scope, {
    closure: true,
    sparseLeft: new Map(),
  })
  const wsConfig = workspaceOfDiscovery(metas)?.workspaceConfig
  const d: Inherited = {
    clean: wsConfig?.outputs?.clean,
    stability: wsConfig?.inputs?.stability,
    env: {
      strategy: settingEnv('inputs.stability.strategy') as InputStability['strategy'],
      severity: settingEnv('inputs.stability.severity') as InputStability['severity'],
    },
  }

  if (parsed.target === undefined) {
    if (metas.length === 0)
      sayNotice(
        'info',
        'vx show',
        `no projects: ${EMPTY_LOCK.charAt(0).toLowerCase()}${EMPTY_LOCK.slice(1)}`,
      )
    let shown = metas.filter((m) => inSelection(m.name))
    if (byDiff !== undefined) {
      const tasks = new Set<string>()
      for (const m of shown)
        for (const [t, task] of Object.entries(projects.get(m.name)?.config.tasks ?? {}))
          if (!isDefaultBuild(task)) tasks.add(t)
      const kept = new Set(
        await affectedTaskProjects({
          ...affectedArgs(byDiff, projects),
          tasks: [...tasks],
          candidates: shown.map((m) => m.name),
        }),
      )
      shown = shown.filter((m) => kept.has(m.name))
      if (shown.length === 0 && parsed.format === 'pretty' && !saidEmpty)
        sayNotice('info', 'vx show', 'nothing affected: the change reaches no task')
    }
    emit(renderList(root, shown, projects, parsed.format))
    return 0
  }

  if (bareTask) {
    // As `vx run <task> --all` takes it: the default build is declared by no
    // one.
    const declares = (task: TaskConfig | undefined): boolean =>
      task !== undefined && !isDefaultBuild(task)
    const declaring = [...projects.values()].filter((p) =>
      declares(declaredTask(p.config, projectName!)),
    )
    if (declaring.length === 0) {
      const names = new Set<string>()
      for (const p of projects.values())
        for (const [t, task] of Object.entries(p.config.tasks ?? {}))
          if (declares(task)) names.add(t)
      const unknown = `vx show: unknown project or task: "${projectName}"${atDir(projectName!, '') ?? suggest(projectName!, [...byName.keys(), ...names], '', 'projects and tasks')}`
      const base =
        parsed.spacedBase === projectName
          ? `${unknown.endsWith('.') ? '' : '.'} \`--affected\` takes its base with '=': --affected=${projectName}`
          : ''
      throw new UserError(`${unknown}${base}`, 'VX_E_UNKNOWN_TASK')
    }
    let shown = declaring.filter((p) => inSelection(p.name))
    if (byDiff !== undefined) {
      const kept = new Set(
        await affectedTaskProjects({
          ...affectedArgs(byDiff, projects),
          tasks: [projectName!],
          candidates: shown.map((p) => p.name),
        }),
      )
      shown = shown.filter((p) => kept.has(p.name))
    }
    // An empty list printed nothing and exited 0, where the run says why.
    if (shown.length === 0 && parsed.format === 'pretty' && !saidEmpty) {
      const n = declaring.length
      sayNotice(
        'info',
        'vx show',
        byDiff !== undefined
          ? `no affected project's ${projectName} runs (${n} declare${n === 1 ? 's' : ''} it)`
          : `no selected project declares ${projectName} (${n} outside the selection ${n === 1 ? 'does' : 'do'})`,
      )
    }
    emit(renderTaskAcross(root, shown, projectName!, parsed.format, d))
    return 0
  }

  const meta = byName.get(projectName!)!
  const entry = projects.get(meta.name)
  const config = entry?.config ?? null
  const dir = projectDir(root, meta)

  if (taskName === undefined) {
    emit(renderProject(meta.name, dir, config, configNote(meta), parsed.format, d))
    return 0
  }

  const task = declaredTask(config, taskName)
  if (task === undefined) {
    throw new UserError(
      `vx show: unknown task: "${meta.name}#${taskName}"${suggest(taskName, Object.keys(config?.tasks ?? {}), `${meta.name}#`, 'its tasks')}`,
      'VX_E_UNKNOWN_TASK',
    )
  }
  emit(renderTask(meta.name, dir, taskName, task, parsed.format, d))
  return 0
}

/**
 * Near misses as every verb finds them (`nearMatches`). `prefix` makes each a
 * spec the user can paste (`app#build`, not `build`). A bare substring both
 * ways offered `app#ci` for `app#pricing` and `a` for any name with an a.
 */
function suggest(
  query: string,
  candidates: readonly string[],
  prefix = '',
  label = 'names',
): string {
  const near = nearMatches(query, candidates)
  if (near.length > 0) return ` — did you mean ${[...near].map((n) => prefix + n).join(', ')}?`
  // Nothing near named nothing to pick from: say what exists.
  return candidates.length === 0 ? '' : `; ${label}: ${listed(candidates.map((c) => prefix + c))}`
}

function projectDir(root: string, meta: ProjectMeta): string {
  const rel = relPosix(root, meta.dir)
  return rel === '' ? '.' : rel
}

/**
 * The workspace `outputs.clean` and `inputs.stability` a task inherits where it
 * sets none, and the stability variables, which beat the task's own: a run
 * folds and obeys them as the task's own.
 */
type Inherited = {
  clean: boolean | undefined
  stability: InputStability | undefined
  env: { [K in keyof InputStability]?: InputStability[K] | undefined }
}

function inheriting(raw: TaskConfig, d: Inherited): TaskConfig {
  let task = raw
  if (d.clean !== undefined && task.outputs && task.outputs.clean === undefined)
    task = { ...task, outputs: { ...task.outputs, clean: d.clean } }
  const inputs = task.inputs
  if (task.exec === undefined || inputs === undefined) return task
  const strategy = d.env.strategy ?? inputs.stability?.strategy ?? d.stability?.strategy
  const severity = d.env.severity ?? inputs.stability?.severity ?? d.stability?.severity
  if (strategy !== undefined || severity !== undefined)
    task = {
      ...task,
      inputs: {
        ...inputs,
        stability: {
          ...(strategy === undefined ? {} : { strategy }),
          ...(severity === undefined ? {} : { severity }),
        },
      },
    }
  return task
}

/**
 * A task as `vx show` prints it: an inherited workspace default filled in, and
 * a secret variable's value masked in every string it holds, where a TS config
 * that builds one from `process.env` put it (the command, `env.define`, a
 * runtime probe, `readyWhen`, the description).
 */
function shownTask(raw: TaskConfig, d: Inherited): TaskConfig {
  const task = inheriting(raw, d)
  const env = task.exec?.env
  const secrets =
    env?.define === undefined && (env?.secret ?? []).length === 0
      ? envMask()
      : secretMask([process.env, env?.define], env?.secret)
  return secrets === null ? task : (maskStrings(task, secrets.mask) as TaskConfig)
}

let envOnly: SecretMask | null | undefined

/**
 * The mask of a task that defines and names no variable: vx's own env's,
 * built once. Built per task, its pattern was 10 of `vx show build`'s
 * 58 ms over 100 projects.
 */
function envMask(): SecretMask | null {
  if (envOnly === undefined) envOnly = secretMask([process.env])
  return envOnly
}

function maskStrings(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === 'string') return mask(value)
  if (Array.isArray(value)) return value.map((v) => maskStrings(v, mask))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskStrings(v, mask)]))
}

/** A project config with each task as `shownTask` prints it. */
function shownConfig(config: ProjectConfig | null, d: Inherited): ProjectConfig | null {
  if (config?.tasks === undefined) return config
  return {
    ...config,
    tasks: Object.fromEntries(Object.entries(config.tasks).map(([n, t]) => [n, shownTask(t, d)])),
  }
}

/** What `vx show` prints: JSON a program reads, or blocks a person does. */
type Shown = string | readonly ui.Block[]

function emit(shown: Shown): void {
  if (typeof shown === 'string') ui.data('out', shown)
  else if (shown.length > 0) ui.print('out', ...shown)
}

/** One block of several, with no blank line between them. */
const joined = (blocks: readonly ui.Block[]): ui.Block => ({
  lines: (c) => blocks.flatMap((b) => b.lines(c)),
})

function renderList(
  root: string,
  metas: readonly ProjectMeta[],
  projects: ReadonlyMap<string, ProjectEntry>,
  format: 'pretty' | 'json',
): Shown {
  const rows = metas.map((meta) => {
    const tasks = projects.get(meta.name)?.config.tasks ?? {}
    return {
      name: meta.name,
      dir: projectDir(root, meta),
      tags: projects.get(meta.name)?.config.tags ?? [],
      tasks: Object.keys(tasks),
      onlyDefault: Object.values(tasks).every((t) => isDefaultBuild(t)),
      hasDefault: Object.values(tasks).some((t) => isDefaultBuild(t)),
      configured: meta.configPath !== null,
      note: configNote(meta),
    }
  })
  if (format === 'json') {
    return `${JSON.stringify(rows.map(({ name, dir, tags, tasks, hasDefault }) => ({ name, dir, tags, tasks, defaultBuild: hasDefault })))}\n`
  }
  if (rows.length === 0) return []
  const cells = rows.map((r) => {
    const n = r.tasks.length
    const count = `${n} task${n === 1 ? '' : 's'}`
    // A package with no config file has only tasks a plugin gave it, or the
    // default `build` a configured dependant's closure gave it.
    const tasks = r.configured
      ? r.tasks.length > 0 && r.hasDefault
        ? `${count}, default build`
        : count
      : r.note !== null && r.note !== 'none'
        ? r.note
        : n === 0
          ? 'no vx config'
          : r.onlyDefault
            ? `${count}, default build (no vx config)`
            : r.hasDefault
              ? `${count}, ${n - 1} from plugins, default build (no vx config)`
              : `${count} from plugins (no vx config)`
    return { name: r.name, dir: r.dir, tasks, tags: r.tags }
  })
  return [ui.section('Projects', String(rows.length), projectTable(cells))]
}

/**
 * The project list's table. On a terminal too narrow for it (78 columns at
 * 60, 2026-11-24) the tags go, then the dir: a project and its tasks stay.
 */
export function projectTable(
  rows: readonly { name: string; dir: string; tasks: string; tags: readonly string[] }[],
): ui.Block {
  const anyTags = rows.some((r) => r.tags.length > 0)
  return ui.table(
    [
      'project',
      { title: 'dir', drop: 2 },
      'tasks',
      ...(anyTags ? [{ title: 'tags', drop: 1 }] : []),
    ],
    rows.map((r) => [ui.id(r.name), r.dir, r.tasks, ...(anyTags ? [r.tags.join(', ')] : [])]),
  )
}

/** Null for a project the lock holds a config for, else `none`. */
function configNote(meta: ProjectMeta): string | null {
  return meta.configPath === null ? 'none' : null
}

function renderProject(
  name: string,
  dir: string,
  config: ProjectConfig | null,
  note: string | null,
  format: 'pretty' | 'json',
  d: Inherited,
): Shown {
  if (format === 'json') {
    // Round-trip so the printed object is exactly the JSON form of the
    // resolved config (drops `undefined` fields).
    const shown = shownConfig(config, d)
    const defaultBuild = Object.values(config?.tasks ?? {}).some((t) => isDefaultBuild(t))
    return `${JSON.stringify({ name, dir, defaultBuild, config: shown })}\n`
  }
  const tags = config?.tags ?? []
  const tasks = Object.entries(config?.tasks ?? {})
  const head: ui.FieldRow[] = [
    ['dir', dir],
    ...(tags.length > 0 ? [['tags', tags.join(', ')] as const] : []),
    // A config-less package a dependant reaches has the default `build`.
    ...(note === null ? [] : [['config', note] as const]),
    ...(tasks.length === 0 && note === null ? [['tasks', 'none declared'] as const] : []),
  ]
  const blocks = tasks.map(([taskName, task]) =>
    joined([
      isDefaultBuild(task)
        ? ui.line('  ', ui.id(`${name}#${taskName}`), ui.dim('  default'))
        : ui.text(ui.id(`${name}#${taskName}`)),
      ui.fields(taskRows(task, d)),
    ]),
  )
  return [ui.section(name, ui.fields(head), ...blocks)]
}

function renderTask(
  name: string,
  dir: string,
  taskName: string,
  task: TaskConfig,
  format: 'pretty' | 'json',
  d: Inherited,
): Shown {
  if (format === 'json') {
    const obj = {
      name,
      dir,
      task: taskName,
      defaultBuild: isDefaultBuild(task),
      config: shownTask(task, d),
    }
    return `${JSON.stringify(obj)}\n`
  }
  return [taskReport(name, dir, taskName, task, d)]
}

function renderTaskAcross(
  root: string,
  declaring: readonly ProjectEntry[],
  taskName: string,
  format: 'pretty' | 'json',
  d: Inherited,
): Shown {
  if (format === 'json') {
    const list = declaring.map((p) => ({
      name: p.name,
      dir: relPosix(root, p.dir) || '.',
      task: taskName,
      defaultBuild: isDefaultBuild(p.config.tasks![taskName]!),
      config: shownTask(p.config.tasks![taskName]!, d),
    }))
    return `${JSON.stringify(list)}\n`
  }
  return declaring.map((p) =>
    taskReport(p.name, relPosix(root, p.dir) || '.', taskName, p.config.tasks![taskName]!, d),
  )
}

/** The `app#build` panel: the project's dir, then every field the run reads. */
function taskReport(
  name: string,
  dir: string,
  taskName: string,
  task: TaskConfig,
  d: Inherited,
): ui.Block {
  const rows = ui.fields([['dir', dir], ...taskRows(task, d)])
  // Marked as the project view marks it: unmarked, it read as declared.
  return isDefaultBuild(task)
    ? ui.section(`${name}#${taskName}`, ui.dim(' default'), rows)
    : ui.section(`${name}#${taskName}`, rows)
}

/** Every field the run reads, in the order the schema declares them. */
function taskRows(raw: TaskConfig, d: Inherited): ui.FieldRow[] {
  const task = shownTask(raw, d)
  const rows: ui.FieldRow[] = []
  // An empty list is a value: a bare label read as a cut-off line.
  const list = (xs: readonly string[] | undefined): string | undefined =>
    xs === undefined ? undefined : xs.length === 0 ? 'none' : xs.join(', ')
  const add = (label: string, value: string | number | boolean | undefined): void => {
    if (value !== undefined) rows.push([label, String(value)])
  }
  add('description', task.description)
  const exec = task.exec
  rows.push(['command', exec?.command ?? (task.inputs === undefined ? '(group)' : '(no-op task)')])
  add('dependsOn', list(task.dependsOn))
  add('timeout', exec?.timeout)
  add('retries', exec?.retries)
  add('allowFailures', list(exec?.allowFailures))
  add('env.passThrough', list(exec?.env?.passThrough))
  add(
    'env.define',
    exec?.env?.define === undefined
      ? undefined
      : Object.entries(exec.env.define)
          .map(([k, v]) => `${k}=${v}`)
          .join(', '),
  )
  add('env.secret', list(exec?.env?.secret))
  add('remote', exec?.remote === undefined ? undefined : String(exec.remote))
  add('platforms', list(exec?.platforms))
  add('worker', exec?.worker)
  add('sandbox', exec?.sandbox === undefined ? undefined : JSON.stringify(exec.sandbox))
  const persistent = exec?.persistent
  if (persistent !== undefined) {
    add(
      'persistent',
      persistent.readyWhen === undefined ? 'yes' : `readyWhen: ${persistent.readyWhen}`,
    )
  }
  add('interactive', exec?.interactive === undefined ? undefined : exec.interactive ? 'yes' : 'no')
  const inputs = task.inputs
  if (inputs !== undefined) {
    add('inputs.files', list(inputs.files))
    add('inputs.workspaceFiles', list(inputs.workspaceFiles))
    add('inputs.env', list(inputs.env))
    add('inputs.tasks', list(inputs.tasks))
    add('inputs.external', list(inputs.external))
    add('inputs.runtime', list(inputs.runtime))
    add('inputs.workspaceRuntime', list(inputs.workspaceRuntime))
    for (const k of ['strategy', 'severity'] as const) {
      const v = inputs.stability?.[k]
      const path = `inputs.stability.${k}`
      add(
        path,
        exec !== undefined && d.env[k] !== undefined
          ? `${v} (${envName(path)})`
          : inherited(v, raw.inputs?.stability?.[k]),
      )
    }
  }
  const outputs = task.outputs
  if (outputs !== undefined) {
    add('outputs.files', list(outputs.files))
    add('outputs.workspaceFiles', list(outputs.workspaceFiles))
    add(
      'outputs.clean',
      inherited(
        outputs.clean === undefined ? undefined : outputs.clean ? 'yes' : 'no',
        raw.outputs?.clean,
      ),
    )
  }
  // The first question `vx why` raises ("declares no `cache: true`"), which
  // only --format json answered.
  if (task.cache === true) add('cache', 'yes')
  return rows
}

function inherited(value: string | undefined, own: unknown): string | undefined {
  return value !== undefined && own === undefined ? `${value} (workspace default)` : value
}
