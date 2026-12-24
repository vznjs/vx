// vx: a vx.config.mjs per project, the lockfile plugin for edges (as a
// user's `bun()` reads them), then `vx lock`, which every run reads: after
// an install too, since a run keys from the lockfile digests it records.
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { optionalAsOutputs, pnpmFilter, rootedDefine, type Adapter } from '../adapter.ts'
import { ISOLATED_RAN } from '../harness.ts'
import { projectDir } from '../spec.ts'

const LOCKFILE = path.join(
  import.meta.dir,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'vx-lockfile',
  'src',
  'index.ts',
)
// A case's exec.sandbox runs through the sandbox plugin, as a user's would.
const SANDBOX = path.join(
  import.meta.dir,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'vx-sandbox',
  'src',
  'index.ts',
)
// What a GitHub job's user adds: it reads the pull request, and does nothing off CI.
const CI = path.join(
  import.meta.dir,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'vx-ci',
  'src',
  'index.ts',
)
const NOOP = process.env.TWIST === 'wsnoop'
const REM = process.env.TWIST === 'wsrem'
const RT = process.env.TWIST === 'wsrt'
const TWIST = process.env.TWIST?.startsWith('ws') ? undefined : process.env.TWIST
const LIT = process.env.TWIST === 'wslit'
/** `dist/**` spelled as the folder `dist`, which the docs call the same. */
const BRACE = process.env.TWIST?.startsWith('wsbrace') === true
const brace = (g: string) => {
  const not = g.startsWith('!') ? '!' : ''
  const b = g.slice(not.length)
  return /[{},\\]/.test(b) || b === '' ? g : `${not}{${b},zz${Bun.hash(b).toString(36).slice(0, 5)}/x}`
}
/** `dist/**` as `./dist/**\/*`, both spellings the docs take for the same. */
const STAR = process.env.TWIST === 'wsstar'
const star = (g: string) => {
  const not = g.startsWith('!') ? '!' : ''
  const b = g.slice(not.length).replace(/(^|\/)\*\*$/, '$1**/*')
  return /^(\.\/|\/|\\)/.test(b) || b === '' || b.startsWith('..') ? not + b : `${not}./${b}`
}
const lit = (globs: readonly string[]) =>
  STAR ? globs.map(star) : BRACE
    ? globs.map(brace)
    : LIT
      ? globs.map((g) => (/^!?[^*?{}[\]\\]+\/\*\*$/.test(g) ? g.slice(0, -3) : g))
      : [...globs]
const GRANTS = process.env.TWIST === 'wsbraceg'
const WSOUT = process.env.TWIST === 'wsout'
const WSIN = process.env.TWIST === 'wsin'
/** Each project glob given twice, in its folder and from the root, and every list the other way round. */
const BOTH = process.env.TWIST === 'wsboth'
const turned = <T,>(l: readonly T[]) => (BOTH ? l.toReversed() : [...l])
const fromTop = (dir: string, globs: readonly string[]) =>
  globs.map((g) => {
    const at = dir === '.' || dir === '' ? '' : `${dir}/`
    return g.startsWith('!') ? `!${at}${g.slice(1)}` : `${at}${g}`
  })
const VX = 'node_modules/.bin/vx'

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const vx: Adapter = {
  name: 'vx',
  pkg: '@vzn/vx',
  bins: ['vx'],
  lacks: {
    mutex:
      'No vx setting keeps two tasks from running at the same time; only the run-wide concurrency limit.',
    'idle-timeout':
      'vx limits a task by wall-clock time only, never by how long it prints nothing.',
    'output-checksum': 'vx has no way to pin an output’s bytes to a checksum.',
    'determinism-check':
      'No vx run rebuilds a cached task to compare its bytes with the stored ones.',
    'ready-port': 'A server’s ready signal is a line it prints, never a port it opens.',
    'glob-into-nested-project':
      '`vx lock` refuses a glob that names its way into a nested project (`gen/**` over `gen/sub`), so it never skips that project’s files silently; a `!gen/sub/**` entry takes it back.',
    'dependency-bin':
      'vx runs the tools the machine has and installs none, so no task puts programs on its dependants’ PATH.',
    'without-git':
      'vx finds the workspace root inside a git work tree and keys tracked files by git, so a folder that is not a repository is refused.',
    continue:
      'Nothing runs on a failed dependency: a failure skips its dependents, and `--fail-fast` stops the run.',
  },
  env: { NO_COLOR: '1', ...(process.env.VXENV ? { VX_INPUTS_STABILITY_STRATEGY: process.env.VXENV } : {}), ...Object.fromEntries((process.env.SETS ?? '').split(',').filter(Boolean).map((x) => x.split('=') as [string, string])) },
  installed: [[VX, 'lock']],
  // A run follows the lock and never re-reads a manifest: `vx lock` is the
  // step after editing one, and where a broken one is refused.
  edited: [[VX, 'lock']],
  async configure(dir, given, command) {
    // A wildcard output may match nothing beside one that matched; a literal one is required.
    const ws = optionalAsOutputs(given)
    await mkdir(path.join(dir, '.vx'), { recursive: true })
    await writeFile(
      path.join(dir, '.vx', 'workspace.mjs'),
      `import { bun } from ${JSON.stringify(LOCKFILE)}\nimport { sandbox } from ${JSON.stringify(SANDBOX)}\nimport { github } from ${JSON.stringify(CI)}${NOOP ? `\nimport { noop } from ${JSON.stringify(LOCKFILE.replace('vx-lockfile', 'vx-noop'))}` : ''}${REM ? `\nimport { remdir } from ${JSON.stringify(LOCKFILE.replace('vx-lockfile', 'vx-remdir'))}` : ''}\nexport default { ${REM ? "cache: { policy: 'local:rw,remote:rw' }, " : ''}plugins: [bun(), sandbox(), github()${NOOP ? ', noop()' : ''}${REM ? ', remdir()' : ''}]${ws.sharedOutputs ? ', run: { rules: { exclusiveOutputs: false } }' : ''} }\n`,
    )
    for (const [name, p] of Object.entries(ws.projects)) {
      const tasks = Object.fromEntries(
        Object.entries(p.tasks ?? {}).map(([t, spec]) => {
          // vx has no default inputs: root inputs or a probe alone key no project file.
          const files = spec.inputs ?? (spec.rootInputs || spec.runtime ? [] : undefined)
          const run = command(name, t)
          return [
            t,
            {
              // No command: no `exec`, a no-op task with inputs, a group without.
              ...(run === undefined
                ? {}
                : {
                    exec: {
                      command: run,
                      ...(spec.env || spec.passThrough || spec.define
                        ? {
                            env: {
                              // A name both declared and passed through is listed once: vx refuses a repeat.
                              ...(spec.env || spec.passThrough
                                ? {
                                    passThrough: [
                                      ...new Set([
                                        ...(spec.env ?? []),
                                        ...(spec.passThrough ?? []),
                                      ]),
                                    ],
                                  }
                                : {}),
                              ...(spec.define ? { define: rootedDefine(spec.define, dir) } : {}),
                            },
                          }
                        : {}),
                      ...(spec.sandbox
                        ? {
                            sandbox: {
                              ...(spec.sandbox.hermetic ? { hermetic: true } : {}),
                              allow: {
                                // A root input or output is declared, so granted: by absolute path, as grants outside the project are.
                                // A grant excludes nothing (vx lock refuses a `!` one): an input's `!` stays out.
                                read: [
                                  ...(spec.inputs ?? []),
                                  ...(spec.rootInputs ?? []).map((g) => path.join(dir, g)),
                                  ...(spec.sandbox.read ?? []),
                                ].filter((g) => !g.startsWith('!')).map((g) => (GRANTS ? brace(g) : g)),
                                // The harness marks an isolated task's start and end there.
                                write: [
                                  ...(spec.outputs ?? []),
                                  ...(spec.rootOutputs ?? []).map((g) => path.join(dir, g)),
                                  ...(spec.sandbox.write ?? []),
                                  `${path.dirname(path.join(dir, ISOLATED_RAN))}/`,
                                ].filter((g) => !g.startsWith('!')).map((g) => (GRANTS ? brace(g) : g)),
                                ...(spec.sandbox.network ? { network: spec.sandbox.network } : {}),
                              },
                            },
                          }
                        : {}),
                      ...(spec.timeout !== undefined
                        ? { timeout: `${spec.timeout * 1000}ms` }
                        : {}),
                      ...(spec.retries !== undefined ? { retries: spec.retries } : {}),
                      ...(spec.allowFailure ? { allowFailures: ['*'] } : {}),
                      ...(spec.persistent
                        ? {
                            persistent:
                              spec.persistent !== true && 'ready' in spec.persistent
                                ? { readyWhen: escapeRegExp(spec.persistent.ready) }
                                : {},
                          }
                        : {}),
                    },
                  }),
              ...(TWIST !== undefined && TWIST !== '' && TWIST !== 'dry' && run !== undefined
                ? {
                    dependsOn: [
                      ...(spec.dependsOn ?? []),
                      TWIST === 'own'
                        ? 'zzown'
                        : TWIST === 'root' || TWIST === 'outer'
                          ? 'zz-top#prep'
                          : 'zz-prep#prep',
                    ],
                  }
                : spec.dependsOn
                  ? { dependsOn: spec.dependsOn }
                  : {}),
              ...(files
                ? {
                    inputs: {
                      files: WSIN ? [] : turned(lit(files)),
                      ...(RT ? { workspaceRuntime: ['echo v'] } : {}),
                      ...((WSIN || BOTH) && files.length > 0
                        ? {
                            workspaceFiles: [
                              ...(spec.rootInputs ?? []),
                              ...fromTop(projectDir(name, p), files),
                            ],
                          }
                        : spec.rootInputs
                          ? { workspaceFiles: lit(spec.rootInputs) }
                          : {}),
                      ...(spec.runtime ? { workspaceRuntime: spec.runtime } : {}),
                      ...(spec.env ? { env: spec.env } : {}),
                      ...(spec.dependencyInputs === false ? { tasks: [] } : {}),
                      ...(spec.external ? { external: spec.external } : {}),
                    },
                  }
                : {}),
              ...(run !== undefined && files && (spec.outputs || spec.rootOutputs)
                ? {
                    outputs: {
                      files: WSOUT ? [] : turned(lit(spec.outputs ?? [])),
                      ...(WSOUT && spec.outputs !== undefined && spec.outputs.length > 0
                        ? {
                            workspaceFiles: [
                              ...(spec.rootOutputs ?? []),
                              ...fromTop(projectDir(name, p), spec.outputs),
                            ],
                          }
                        : spec.rootOutputs
                          ? { workspaceFiles: lit(spec.rootOutputs) }
                          : {}),
                    },
                    ...(spec.cache !== false ? { cache: true } : {}),
                  }
                : {}),
            },
          ]
        }),
      )
      // Each name as a pattern that matches it: env, dependsOn, and every key counted by name.
      if (process.env.TWIST === 'wsname')
        for (const task of Object.values(tasks) as any[]) {
          const star = (l?: string[]) => l?.map((n) => (/[*.#]/.test(n) ? n : `${n}*`))
          if (task.inputs?.env) task.inputs.env = star(task.inputs.env)
          if (task.exec?.env?.passThrough) task.exec.env.passThrough = star(task.exec.env.passThrough)
          if (task.dependsOn?.length) {
            task.dependsOn = star(task.dependsOn)
            if (task.inputs && task.inputs.tasks === undefined) task.inputs.tasks = ['*#*']
          }
        }
      // Every dependency reached through two nested groups.
      if (process.env.TWIST === 'wsgroup')
        for (const [t, task] of Object.entries({ ...tasks }) as [string, any][])
          if (task.dependsOn?.length) {
            Object.assign(tasks, {
              [`zzg-${t}`]: { dependsOn: task.dependsOn },
              [`zzh-${t}`]: { dependsOn: [`zzg-${t}`] },
            })
            task.dependsOn = [`zzh-${t}`]
          }
      if (TWIST === 'own' && Object.values(tasks).some((t) => 'exec' in t))
        Object.assign(tasks, { zzown: { exec: { command: 'sleep 0.2' }, inputs: { files: [] } } })
      // A package with no task needs no config: the lockfile plugin finds it
      // by its manifest, wherever it lies (a folder git ignores too).
      const file = path.join(dir, projectDir(name, p), 'vx.config.mjs')
      if (Object.keys(tasks).length === 0 && !p.tags) {
        await rm(file, { force: true })
        continue
      }
      await writeFile(
        file,
        `export default ${JSON.stringify({ name, ...(p.tags ? { tags: p.tags } : {}), tasks }, null, 2)}\n`,
      )
    }
    if (TWIST === 'prep' || TWIST === 'srv') {
      await mkdir(path.join(dir, 'packages/zz-prep'), { recursive: true })
      await writeFile(
        path.join(dir, 'packages/zz-prep/vx.config.mjs'),
        `export default { name: 'zz-prep', tasks: { prep: { exec: ${TWIST === 'srv' ? "{ command: 'echo up; exec sleep 600', persistent: { readyWhen: 'up' } }" : "{ command: 'sleep 0.4' }"}, inputs: { files: [] } } } }\n`,
      )
    }
    if (TWIST === 'root' || TWIST === 'outer') {
      const top = path.join(dir, TWIST === 'root' ? '' : 'packages', 'vx.config.mjs')
      if (!(await Bun.file(top).exists())) {
        await mkdir(path.dirname(top), { recursive: true })
        await writeFile(
          top,
          `export default { name: 'zz-top', tasks: { prep: { exec: { command: 'sleep 0.4' }, inputs: { files: ['zz/**'] } } } }\n`,
        )
      }
    }
    return [[VX, 'lock']]
  },
  run: (task, projects, opts = {}) => [
    ...(TWIST === 'dry'
      ? [
          'sh',
          '-c',
          `shift; ${VX} run --dry "$@" >/dev/null 2>&1; ${VX} info >/dev/null 2>&1; ${VX} last >/dev/null 2>&1; exec ${VX} run "$@"`,
          'sh',
        ]
      : process.env.TWIST === 'wssolo' && !projects && !opts.select && !opts.also && !opts.args && !opts.dry && !opts.only && Object.values(opts.workspace?.projects ?? {}).some((q) => q.tasks?.[task])
        ? [
            'sh',
            '-c',
            `shift 2; rc=0; for i in ${Object.entries(opts.workspace!.projects).filter(([, q]) => q.tasks?.[task]).map(([n]) => `'${n}#${task}'`).join(' ')}; do [ "$1" = --all ] && shift; ${VX} run "$i" "$@" || rc=$?; done; exit $rc`,
            'sh',
          ]
        : [VX]),
    'run',
    task,
    ...(opts.also ?? []),
    ...(opts.select
      ? opts.select.flatMap((s) => ['--filter', pnpmFilter(s)])
      : projects
        ? projects.flatMap((p) => ['--filter', p])
        : ['--all']),
    ...(opts.only ? ['--exclude-dependencies'] : []),
    ...(opts.concurrency !== undefined ? [`--concurrency=${opts.concurrency}`] : []),
    ...(opts.failFast ? ['--fail-fast'] : []),
    ...(opts.force ? ['--force'] : []),
    ...(opts.readOnlyCache ? ['--cache-policy=local:r'] : []),
    ...(opts.dry ? ['--dry'] : []),
    ...(opts.args ? ['--', ...opts.args] : []),
  ],
  affected: (task, base) => [
    VX,
    'run',
    task,
    base === undefined ? '--affected' : `--affected=${base}`,
  ],
  watch: (task, projects) => [
    VX,
    'watch',
    task,
    ...(projects ? projects.flatMap((p) => ['--filter', p]) : ['--all']),
  ],
  report: async (_root, read) => {
    const last = JSON.parse(await read([VX, 'last', '--format', 'json']))
    return Object.fromEntries(
      last.tasks.map((t: VxTask) => [
        `${t.project}#${t.task}`,
        {
          cache: t.cacheHit ? 'hit' : 'miss',
          durationMs: t.durationMs,
          ...(t.cpuMs !== null ? { cpuMs: t.cpuMs } : {}),
          ...(t.peakRssBytes !== null ? { peakMemoryBytes: t.peakRssBytes } : {}),
          ...(t.outputBytes != null ? { outputBytes: t.outputBytes } : {}),
        },
      ]),
    )
  },
}

interface VxTask {
  project: string
  task: string
  cacheHit: boolean
  durationMs: number
  cpuMs: number | null
  peakRssBytes: number | null
  outputBytes?: number | null
}
