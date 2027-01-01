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
const VX = 'node_modules/.bin/vx'

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const vx: Adapter = {
  name: 'vx',
  pkg: '@vzn/vx',
  bins: ['vx'],
  lacks: {
    mutex:
      'No vx setting keeps two tasks from running at the same time; only the run-wide concurrency limit.',
    'shared-output-kept':
      '`vx lock` refuses two tasks that write into one output; with that rule off, which is not supported, both run every time and vx keeps nothing of them.',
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
  env: { NO_COLOR: '1' },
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
      `import { bun } from ${JSON.stringify(LOCKFILE)}\nimport { sandbox } from ${JSON.stringify(SANDBOX)}\nimport { github } from ${JSON.stringify(CI)}\nexport default { plugins: [bun(), sandbox(), github()]${ws.sharedOutputs ? ', run: { rules: { exclusiveOutputs: false } }' : ''} }\n`,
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
                                ].filter((g) => !g.startsWith('!')),
                                // The harness marks an isolated task's start and end there.
                                write: [
                                  ...(spec.outputs ?? []),
                                  ...(spec.rootOutputs ?? []).map((g) => path.join(dir, g)),
                                  ...(spec.sandbox.write ?? []),
                                  `${path.dirname(path.join(dir, ISOLATED_RAN))}/`,
                                ].filter((g) => !g.startsWith('!')),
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
              ...(spec.dependsOn ? { dependsOn: spec.dependsOn } : {}),
              ...(files
                ? {
                    inputs: {
                      files,
                      ...(spec.rewritesInputs ? { stability: { severity: 'warn' } } : {}),
                      ...(spec.rootInputs ? { workspaceFiles: spec.rootInputs } : {}),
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
                      files: spec.outputs ?? [],
                      ...(spec.rootOutputs ? { workspaceFiles: spec.rootOutputs } : {}),
                    },
                    ...(spec.cache !== false ? { cache: true } : {}),
                  }
                : {}),
            },
          ]
        }),
      )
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
    return [[VX, 'lock']]
  },
  run: (task, projects, opts = {}) => [
    VX,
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
