// Turborepo: a package.json script per task, turbo.json entries per
// `project#task` (a case may give two projects' tasks different inputs).
import { readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { optionalAsOutputs, pnpmFilter, type Adapter } from '../adapter.ts'
import { projectDir } from '../spec.ts'
import { TURBO_FUTURE_FLAGS } from '../turbo-flags.ts'

/** A workspace-root-relative glob as Turbo spells it; a `!` stays in front. */
function fromRoot(glob: string): string {
  return glob.startsWith('!') ? `!$TURBO_ROOT$/${glob.slice(1)}` : `$TURBO_ROOT$/${glob}`
}

export const turbo: Adapter = {
  name: 'turbo',
  pkg: 'turbo',
  bins: ['turbo'],
  // dependsOn names tasks exactly; a `*` is no pattern. No per-task time
  // limit, no retries, no ready line: a persistent task runs `with` the tasks
  // that need it, which start at once.
  // A task always keys on its dependencies' hashes, and nothing keeps a
  // command from the files, network or home it never declared.
  lacks: {
    'external-dependencies':
      'No turbo.json task key names which installed packages key a task; each package is keyed on all of its own.',
    'folder-output':
      'Turborepo’s `outputs` are globs; its docs give a trailing slash no meaning of its own, so `dist/` is not declared a folder.',
    mutex:
      'No Turborepo setting keeps two tasks from running at the same time; only `--concurrency`.',
    'idle-timeout': 'Turborepo has no limit on how long a task may print nothing.',
    'output-checksum': 'Turborepo has no way to pin an output’s bytes to a checksum.',
    'determinism-check': 'No Turborepo run rebuilds a cached task to compare its bytes.',
    'ready-port': 'Turborepo does not hold a task until a persistent one opens a port.',
    'dependency-bin': 'No Turborepo task puts a directory of programs on its dependants’ PATH.',
    'task-pattern': '`dependsOn` names tasks exactly: no pattern over task names.',
    timeout: 'Turborepo has no per-task time limit.',
    retries: 'Turborepo does not retry a failed task.',
    'allow-failure':
      'No Turborepo task may fail without failing the run; `--continue` only runs the rest.',
    ready: 'Turborepo does not hold a task until a persistent one prints a ready line.',
    'runtime-inputs': 'Turborepo inputs are files and variables, never a command’s output.',
    'dependency-inputs-off':
      'A dependency’s hash always keys its dependants: no task orders a dependency without it.',
    sandbox: 'Turborepo keeps no task from files, network or home it never declared.',
    'report-cpu':
      'The run summary (`--summarize`) gives a task’s start and end, never its CPU time.',
    'report-memory': 'The run summary gives no task’s peak memory.',
    'report-output-bytes': 'The run summary lists a task’s output files, never their size.',
  },
  plain: ['--ui=stream'],
  env: { TURBO_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1', NO_COLOR: '1' },
  async configure(dir, given, command) {
    const ws = optionalAsOutputs(given)
    // Turbo names the root package `//`.
    const rootName = Object.entries(ws.projects).find(([n, p]) => projectDir(n, p) === '.')?.[0]
    // A workspace that is only its root package is Turborepo's single-package
    // mode: tasks there are plain names, never `//#task`.
    const single = rootName !== undefined && Object.keys(ws.projects).length === 1
    const id = (name: string) => (name === rootName ? '//' : name)
    const key = (name: string, t: string) => (single ? t : `${id(name)}#${t}`)
    const dep = (d: string) => {
      const at = d.indexOf('#')
      return at > 0 ? key(d.slice(0, at), d.slice(at + 1)) : d
    }
    const tasks: Record<string, unknown> = {}
    for (const [name, p] of Object.entries(ws.projects)) {
      const pdir = path.join(dir, projectDir(name, p))
      const manifest = JSON.parse(await Bun.file(path.join(pdir, 'package.json')).text())
      // A task without a command has no script: Turborepo runs nothing there but keeps its place in the graph.
      manifest.scripts = Object.fromEntries(
        Object.keys(p.tasks ?? {}).flatMap((t) => {
          const run = command(name, t)
          return run === undefined ? [] : [[t, run]]
        }),
      )
      await writeFile(path.join(pdir, 'package.json'), JSON.stringify(manifest, null, 2))
      for (const [t, spec] of Object.entries(p.tasks ?? {})) {
        const inputs = spec.rootInputs
          ? [...(spec.inputs ?? ['$TURBO_DEFAULT$']), ...spec.rootInputs.map(fromRoot)]
          : spec.inputs
        const outputs = spec.rootOutputs
          ? [...(spec.outputs ?? []), ...spec.rootOutputs.map(fromRoot)]
          : spec.outputs
        // Turborepo refuses a dependency on a persistent task; its docs' way to
        // have one up while a task runs is `with`, which names tasks, never `^`.
        const isPersistent = (pn: string, tn: string) => !!ws.projects[pn]?.tasks?.[tn]?.persistent
        const after: string[] = []
        const alongside: string[] = []
        for (const d of spec.dependsOn ?? []) {
          const at = d.indexOf('#')
          if (d.startsWith('^')) {
            const tn = d.slice(1)
            const deps = (p.deps ?? []).filter((n) => ws.projects[n]?.tasks?.[tn] !== undefined)
            if (!deps.some((n) => isPersistent(n, tn))) after.push(dep(d))
            else for (const n of deps) (isPersistent(n, tn) ? alongside : after).push(key(n, tn))
          } else if (isPersistent(at > 0 ? d.slice(0, at) : name, at > 0 ? d.slice(at + 1) : d))
            alongside.push(dep(d))
          else after.push(dep(d))
        }
        tasks[key(name, t)] = {
          dependsOn: after,
          ...(alongside.length > 0 ? { with: alongside } : {}),
          ...(inputs ? { inputs } : {}),
          ...(spec.env ? { env: spec.env } : {}),
          ...(spec.passThrough ? { passThroughEnv: spec.passThrough } : {}),
          ...(outputs ? { outputs } : {}),
          ...(spec.cache === false || spec.persistent ? { cache: false } : {}),
          ...(spec.persistent ? { persistent: true } : {}),
        }
      }
    }
    // A package's tags sit in its own turbo.json, the root's in the root's.
    for (const [name, p] of Object.entries(ws.projects)) {
      if (!p.tags || name === rootName) continue
      await writeFile(
        path.join(dir, projectDir(name, p), 'turbo.json'),
        JSON.stringify({ extends: ['//'], tags: p.tags, tasks: {} }),
      )
    }
    const rootTags = rootName === undefined ? undefined : ws.projects[rootName]!.tags
    // A bare task name in a run or a `^` dependency needs a root entry too.
    for (const p of Object.values(ws.projects))
      for (const t of Object.keys(p.tasks ?? {})) tasks[t] ??= { dependsOn: [], outputs: [] }
    await writeFile(
      path.join(dir, 'turbo.json'),
      JSON.stringify(
        { futureFlags: TURBO_FUTURE_FLAGS, ...(rootTags ? { tags: rootTags } : {}), tasks },
        null,
        2,
      ),
    )
    return []
  },
  run: (task, projects, opts = {}) => [
    'node_modules/.bin/turbo',
    'run',
    task,
    ...(opts.also ?? []),
    '--ui=stream',
    '--summarize',
    ...(opts.select
      ? opts.select.map((s) => pnpmFilter(s.name === opts.root ? { ...s, name: '//' } : s))
      : (projects ?? []).map((p) => (p === opts.root ? '//' : p))
    ).map((f) => `--filter=${f}`),
    ...(opts.only ? ['--only'] : []),
    ...(opts.concurrency !== undefined ? [`--concurrency=${opts.concurrency}`] : []),
    ...(opts.continue ? ['--continue=always'] : []),
    ...(opts.failFast ? ['--continue=never'] : []),
    ...(opts.force ? ['--force'] : []),
    ...(opts.readOnlyCache ? ['--cache=local:r'] : []),
    ...(opts.dry ? ['--dry=json'] : []),
    ...(opts.args ? ['--', ...opts.args] : []),
  ],
  affected: (task, base) => [
    'env',
    ...(base === undefined ? [] : [`TURBO_SCM_BASE=${base}`]),
    'node_modules/.bin/turbo',
    'run',
    task,
    '--ui=stream',
    '--summarize',
    '--affected',
  ],
  watch: (task, projects) => [
    'node_modules/.bin/turbo',
    'watch',
    task,
    '--ui=stream',
    ...(projects ?? []).map((f) => `--filter=${f}`),
  ],
  // `--summarize` writes .turbo/runs/<id>.json per run.
  report: async (root) => {
    const dir = path.join(root, '.turbo', 'runs')
    const runs = (await readdir(dir)).filter((f) => f.endsWith('.json'))
    const newest = await Promise.all(
      runs.map(async (f) => ({ f, t: (await stat(path.join(dir, f))).mtimeMs })),
    )
    newest.sort((a, b) => b.t - a.t)
    const summary = await Bun.file(path.join(dir, newest[0]!.f)).json()
    return Object.fromEntries(
      summary.tasks.map((t: TurboTask) => [
        t.taskId,
        {
          cache: t.cache.status === 'HIT' ? 'hit' : 'miss',
          durationMs: t.execution.endTime - t.execution.startTime,
        },
      ]),
    )
  },
}

interface TurboTask {
  taskId: string
  cache: { status: string }
  execution: { startTime: number; endTime: number }
}
