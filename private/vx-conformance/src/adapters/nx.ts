// Nx: a project.json per project, each task an `nx:run-commands` target.
// Nx folds a dependency's change into a task only through a `^` input:
// each `^task` in dependsOn adds the dependency's own inputs for that task.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { optionalAsOutputs, rootedDefine, type Adapter } from '../adapter.ts'
import { projectDir, type Selector, type TaskSpec } from '../spec.ts'

/** A project-relative glob as Nx spells it; a `!` stays in front. */
function rooted(glob: string): string {
  // An absolute or empty pattern reaches Nx as the user wrote it.
  if (glob === '' || glob.replace(/^!/, '').startsWith('/')) return glob
  return glob.startsWith('!') ? `!{projectRoot}/${glob.slice(1)}` : `{projectRoot}/${glob}`
}

/** A workspace-root-relative glob as Nx spells it. */
function fromRoot(glob: string): string {
  if (glob === '' || glob.replace(/^!/, '').startsWith('/')) return glob
  return glob.startsWith('!') ? `!{workspaceRoot}/${glob.slice(1)}` : `{workspaceRoot}/${glob}`
}

/**
 * `lib#build` is Nx's `{ projects: ['lib'], target: 'build' }`; `^build` and
 * `build` read alike. Beside a continuous task with a `readyWhen`, each is
 * the object form with `waitFor: 'ready'`, Nx's way to wait for the line.
 */
function dependsOn(d: string, ready: boolean): string | Record<string, unknown> {
  const at = d.indexOf('#')
  if (!ready) return at === -1 ? d : { projects: [d.slice(0, at)], target: d.slice(at + 1) }
  if (at !== -1) return { projects: [d.slice(0, at)], target: d.slice(at + 1), waitFor: 'ready' }
  if (d.startsWith('^')) return { dependencies: true, target: d.slice(1), waitFor: 'ready' }
  return { target: d, waitFor: 'ready' }
}

export const nx: Adapter = {
  name: 'nx',
  pkg: 'nx',
  bins: ['nx'],
  // `-p` takes names and globs; it walks neither direction of the graph.
  // No per-task time limit, no retries. A failure skips what depends on
  // it, every cache read writes too, no run is planned without running,
  // and nothing keeps a command from what it never declared. Every host
  // variable reaches a task, keying none it does not name.
  lacks: {
    'env-exclusion':
      'An Nx `env` input is one variable’s name; nothing takes a name back from a list.',
    'folder-output':
      'Nx’s `outputs` name a file or directory path; its docs give a trailing slash no meaning, so nothing declares an output a folder.',
    'idle-timeout': 'Nx has no limit on how long a task may print nothing.',
    'output-checksum': 'Nx has no way to pin an output’s bytes to a checksum.',
    'determinism-check': 'No Nx run rebuilds a cached task to compare its bytes.',
    'dependency-bin': 'No Nx task puts a directory of programs on its dependants’ PATH.',
    'select-walk':
      'Nx selects projects by name, pattern or tag; no selector adds their dependencies or dependents.',
    timeout: 'Nx has no per-task time limit.',
    retries: 'Nx does not retry a failed task.',
    'allow-failure': 'No Nx task may fail without failing the run.',
    continue: 'Nx never runs a task whose dependency failed.',
    'read-only-cache': 'Nx has no run that reads the cache and writes nothing to it.',
    'affected-ci':
      '`nx affected` compares with `--base`, `NX_BASE` or `defaultBase`; reading the pull request from CI is a separate action’s job (`nrwl/nx-set-shas`).',
    sandbox: 'Nx keeps no task from files, network or home it never declared.',
    'report-cpu': 'Nx’s run record (`run.json`) gives a task’s start and end, never its CPU time.',
    'report-memory': 'Nx’s run record gives no task’s peak memory.',
    'report-output-bytes': 'Nx’s run record gives no size of a task’s outputs.',
  },
  plain: ['NX_TUI', 'NX_INTERACTIVE', '--outputStyle=stream'],
  env: {
    NX_DAEMON: 'false',
    NX_NO_CLOUD: 'true',
    NX_SKIP_NX_CACHE: 'false',
    NX_TUI: 'false',
    NX_INTERACTIVE: 'false',
    NO_COLOR: '1',
    DO_NOT_TRACK: '1',
  },
  async configure(dir, given, command) {
    const ws = optionalAsOutputs(given)
    // Each task's inputs are a named input, `<task>-inputs`, so a dependent
    // reaches the files its dependency's task keys on through `^<task>-inputs`,
    // as Nx's `^production` idiom does. A project without the task falls back
    // to all its files.
    const ready = Object.values(ws.projects).some((p) =>
      Object.values(p.tasks ?? {}).some((t) => typeof t.persistent === 'object'),
    )
    const taskNames = new Set(Object.values(ws.projects).flatMap((p) => Object.keys(p.tasks ?? {})))
    await writeFile(
      path.join(dir, 'nx.json'),
      JSON.stringify(
        {
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            ...Object.fromEntries(
              [...taskNames].flatMap((t) => [
                [`${t}-inputs`, ['default']],
                [`${t}-env`, []],
              ]),
            ),
          },
          useDaemonProcess: false,
          analytics: false,
        },
        null,
        2,
      ),
    )
    const keyedUpstream = new Set(
      Object.values(ws.projects)
        .flatMap((p) => Object.values(p.tasks ?? {}))
        .flatMap((spec) => spec.dependsOn ?? [])
        .filter((d) => d.startsWith('^'))
        .map((d) => d.slice(1)),
    )
    for (const [name, p] of Object.entries(ws.projects)) {
      const rel = projectDir(name, p)
      const tasks = Object.entries(p.tasks ?? {})
      const namedInputs = Object.fromEntries(
        tasks
          .filter(([, spec]) => named(spec))
          .flatMap(([t, spec]) => [
            [
              `${t}-inputs`,
              [
                ...(spec.inputs ? spec.inputs.map(rooted) : ['default']),
                ...(spec.rootInputs ?? []).map(fromRoot),
                // In the named input, so a dependant's `^<task>-inputs` reaches it too.
                ...(spec.runtime ?? []).map((r) => ({ runtime: r })),
              ],
            ],
            // Named only for a dependant to key: Nx hashes a named input's order.
            ...(keyedUpstream.has(t)
              ? [[`${t}-env`, (spec.env ?? []).map((e) => ({ env: e }))]]
              : []),
          ]),
      )
      const targets = Object.fromEntries(
        tasks.map(([t, spec]) => [
          t,
          {
            // No command: Nx's own `nx:noop` executor.
            ...(command(name, t) === undefined
              ? { executor: 'nx:noop' }
              : {
                  executor: 'nx:run-commands',
                  options: {
                    command: command(name, t),
                    cwd: '{projectRoot}',
                    ...(spec.define ? { env: rootedDefine(spec.define, dir) } : {}),
                  },
                }),
            dependsOn: (spec.dependsOn ?? []).map((d) => dependsOn(d, ready)),
            inputs: [
              named(spec) ? `${t}-inputs` : 'default',
              // A `^` pattern names no one task, so no one named input: the dependencies' files.
              ...dependencyInputs(spec),
              ...(spec.env ?? []).map((e) => ({ env: e })),
              // What it reads of its dependencies' builds, as Nx's docs declare it.
              ...((spec.dependsOn ?? []).length > 0 && spec.dependencyInputs !== false
                ? [{ dependentTasksOutputFiles: '**/*', transitive: true }]
                : []),
              // Nx's own idiom: the named npm packages, and what they install, key the target.
              ...(spec.external ? [{ externalDependencies: spec.external }] : []),
            ],
            ...(spec.outputs || spec.rootOutputs
              ? {
                  outputs: [
                    ...(spec.outputs ?? []).map(rooted),
                    ...(spec.rootOutputs ?? []).map(fromRoot),
                  ],
                }
              : {}),
            cache: spec.cache !== false && !spec.persistent,
            ...(spec.persistent ? { continuous: true } : {}),
            ...(typeof spec.persistent === 'object'
              ? {
                  readyWhen:
                    'port' in spec.persistent
                      ? { port: spec.persistent.port }
                      : { logMatches: spec.persistent.ready },
                }
              : {}),
            // Nx's one way to keep a task from overlapping: it runs alone.
            ...(spec.mutex !== undefined ? { parallelism: false } : {}),
          },
        ]),
      )
      await writeFile(
        path.join(dir, rel, 'project.json'),
        JSON.stringify(
          { name, root: rel, ...(p.tags ? { tags: p.tags } : {}), namedInputs, targets },
          null,
          2,
        ),
      )
    }
    return []
  },
  run: (task, projects, opts = {}) => {
    const sel = opts.select
    const pick = (s: Selector) => (s.tag ? `tag:${s.tag}` : (s.name ?? s.dir!))
    const inc = sel ? sel.filter((s) => !s.exclude).map(pick) : projects
    const exc = (sel ?? []).filter((s) => s.exclude).map(pick)
    return [
      'node_modules/.bin/nx',
      'run-many',
      '-t',
      [task, ...(opts.also ?? [])].join(','),
      ...(inc && inc.length > 0 ? ['-p', inc.join(',')] : []),
      ...(exc.length > 0 ? ['--exclude', exc.join(',')] : []),
      ...(opts.only ? ['--excludeTaskDependencies'] : []),
      '--outputStyle=stream',
      ...(opts.concurrency !== undefined ? [`--parallel=${opts.concurrency}`] : []),
      ...(opts.failFast ? ['--nxBail'] : []),
      ...(opts.force ? ['--skipNxCache'] : []),
      ...(opts.dry ? ['--graph=stdout'] : []),
      ...(opts.args ? ['--', ...opts.args] : []),
    ]
  },
  affected: (task, base) => [
    'node_modules/.bin/nx',
    'affected',
    '-t',
    task,
    `--base=${base}`,
    '--outputStyle=stream',
  ],
  // `nx watch` hears changes through the daemon, which every other run
  // leaves off; it reruns the docs' `run-many` line on each change.
  watch: (task, projects) => [
    'env',
    'NX_DAEMON=true',
    'node_modules/.bin/nx',
    'watch',
    ...(projects ? ['-p', projects.join(','), '-d'] : ['--all']),
    '--initialRun',
    '--',
    [
      'node_modules/.bin/nx run-many -t',
      task,
      ...(projects ? ['-p', projects.join(',')] : []),
      '--outputStyle=stream',
    ].join(' '),
  ],
  // Each run rewrites run.json in its cache directory: the shared one under
  // the home, or the workspace's own `.nx/cache` when Nx does not share it.
  report: async (root) => {
    const found = await Promise.all(
      ['.nx/cache/run.json', '.home/.nx/*/cache/run.json'].map((g) =>
        Array.fromAsync(new Bun.Glob(g).scan({ cwd: root, dot: true })),
      ),
    )
    const file = found.flat()[0]
    const run = await Bun.file(path.join(root, file!)).json()
    return Object.fromEntries(
      run.tasks.map((t: NxTask) => [
        `${t.projectName}#${t.target}`,
        {
          cache: t.cacheStatus.includes('hit') ? 'hit' : 'miss',
          durationMs: Date.parse(t.endTime) - Date.parse(t.startTime),
        },
      ]),
    )
  },
}

interface NxTask {
  projectName: string
  target: string
  cacheStatus: string
  startTime: string
  endTime: string
}

/** Whether a task's own inputs get a named input, so that a dependant's `^<task>-inputs` reaches them. */
const named = (spec: TaskSpec): boolean =>
  !!(spec.inputs || spec.rootInputs || spec.runtime || spec.env)

/**
 * What a target keys of its project's dependencies. A `^task` dependsOn keys
 * that task's inputs (Nx's `^production` idiom). With none, `^default`: Nx's
 * own default inputs carry it, and an Nx user keeps it when writing inputs.
 */
function dependencyInputs(spec: TaskSpec): string[] {
  if (spec.dependencyInputs === false) return []
  const theirs = (spec.dependsOn ?? [])
    .filter((d) => d.startsWith('^'))
    .flatMap((d) => (d.includes('*') ? ['^default'] : [`${d}-inputs`, `${d}-env`]))
  return theirs.length > 0 ? theirs : ['^default']
}
