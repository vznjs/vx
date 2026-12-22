// `vx-migrate` end to end through its own bin: Turbo and Nx workspaces → the
// files core's migration seam writes. The fixture links `@vzn/vx` into each
// tmp workspace, as the scaffolded files import it.

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { loadProjectConfig, type TaskConfig } from '@vzn/vx'
import { parseMigrateArgs } from '../src/migrate.js'
import { migrateNx } from '../src/migrate-nx.js'
import { migrateTurbo } from '../src/migrate-turbo.js'
import { fakeNxCli, nxCalls } from './helpers/fake-nx.js'
import { notTurbos } from './helpers/turbo-own.js'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const TIMEOUT = 30_000
const PLACEHOLDER = "echo 'TODO(vx-migrate): fill in' && exit 1"

interface VxResult {
  code: number
  out: string
  err: string
}

// --no-install: these rows are about what is written, and a sandboxed task
// has no registry (`tests/adopt.test.ts` holds the install).
async function vx(root: string, args: string[]): Promise<VxResult> {
  const proc = Bun.spawn([process.execPath, BIN, '--no-install', ...args], {
    cwd: root,
    env: { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out, err }
}

/**
 * The report's TODO block as id → reasons. A reason several tasks share
 * prints once under their ids (`a#b, c#d:` then the reason indented), so a
 * regex for `id: reason` misses a grouped one and its negation passes.
 */
function todosOf(out: string): Map<string, string[]> {
  const lines = out.split('\n')
  const start = lines.findIndex((l) => l.startsWith('  todo  '))
  const row: string[] = []
  for (let i = start; start !== -1 && i < lines.length; i++) {
    if (i > start && !lines[i]!.startsWith(' '.repeat(12))) break
    row.push(lines[i]!.slice(12))
  }
  const map = new Map<string, string[]>()
  const add = (id: string, reason: string): void => {
    map.set(id, [...(map.get(id) ?? []), reason])
  }
  for (let i = 0; i < row.length; i++) {
    const line = row[i]!
    const grouped = /^(\S+#\S+(?:, \S+#\S+)*)(?: and \d+ more)?:$/.exec(line)
    if (grouped !== null) {
      for (const id of grouped[1]!.split(', ')) add(id, row[i + 1]!.slice(2))
      i++
      continue
    }
    const single = /^(\S+#\S+): (.*)$/.exec(line)
    if (single !== null) add(single[1]!, single[2]!)
  }
  return map
}

const CORE_PKG = path.resolve(import.meta.dir, '../node_modules/@vzn/vx')

async function makeRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-root', private: true }),
  )
  // The scaffolded `.vx/workspace.ts` imports `@vzn/vx`, and a tmp dir has
  // no node_modules. This used to resolve through a machine-global
  // `bun link`, so the suite passed or failed on invisible state outside
  // the repo — a `bun install` that drops the link turns every fixture
  // here into `Unexpected while resolving package '@vzn/vx'`. Link it
  // per fixture instead: the test now carries what it needs.
  await mkdir(path.join(root, 'node_modules', '@vzn'), { recursive: true })
  await symlink(CORE_PKG, path.join(root, 'node_modules', '@vzn', 'vx'), 'dir')
  return root
}

async function addPackage(
  root: string,
  name: string,
  scripts: Record<string, string>,
  deps?: Record<string, string>,
): Promise<string> {
  const dir = path.join(root, 'packages', name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, scripts, ...(deps ? { dependencies: deps } : {}) }),
  )
  return dir
}

// ─── Turbo ────────────────────────────────────────────────────────────

const TURBO_JSON = {
  globalDependencies: ['tsconfig.base.json'],
  globalEnv: ['GLOBAL_MODE'],
  globalPassThroughEnv: ['AWS_PROFILE'],
  tasks: {
    build: {
      dependsOn: ['^build', 'codegen', '$TURBO_ROOT$/setup'],
      inputs: ['$TURBO_DEFAULT$', '!**/*.md', '$TURBO_ROOT$/tsconfig.base.json'],
      outputs: ['dist/**', '!dist/**/*.map'],
      env: ['NODE_ENV', 'VERCEL_*'],
    },
    codegen: { outputs: ['src/gen/**', '$TURBO_ROOT$/generated/api.ts'] },
    lint: { cache: false },
    dev: { cache: false, persistent: true },
    test: { passThroughEnv: ['CI'], outputs: [] },
    'app#test': { passThroughEnv: ['CI'], outputs: ['coverage/**'] },
    seed: { interactive: true },
    deploy: { outputs: [] },
  },
}

async function makeTurboWorkspace(): Promise<string> {
  const root = await makeRoot('vx-migrate-turbo-')
  await writeFile(path.join(root, 'turbo.json'), JSON.stringify(TURBO_JSON, null, 2))
  await addPackage(root, 'app', {
    build: 'tsc -b',
    codegen: 'node gen.js',
    lint: 'eslint .',
    dev: 'vite',
    test: 'vitest run',
    seed: 'node seed.js',
  })
  const libDir = await addPackage(root, 'lib', { build: 'tsc' })
  await writeFile(
    path.join(libDir, 'turbo.json'),
    JSON.stringify({ extends: ['//'], tasks: { build: { outputs: ['lib/**'] } } }),
  )
  return root
}

// The from-turborepo post said the migrator "emits a task only where the
// script exists"; since G-117 a package a `^` edge reaches without the
// script gets a key-only task (J-97), a keyed group that spawns nothing.
// The README states it.
describe("vx migrate (turbo): a package without a ^ task's script", () => {
  it(
    'gets a keyed group with no outputs, as the README says; `build` is left to core',
    async () => {
      const root = await makeRoot('vx-migrate-noop-')
      try {
        await writeFile(
          path.join(root, 'turbo.json'),
          JSON.stringify({
            tasks: {
              build: { dependsOn: ['^build'], outputs: ['dist/**'] },
              types: { dependsOn: ['^types'], outputs: ['types/**'] },
            },
          }),
        )
        await addPackage(root, 'ui', {})
        await addPackage(root, 'web', { build: 'tsc -b', types: 'tsc' }, { ui: 'workspace:*' })
        expect((await vx(root, [])).code).toBe(0)
        const ui = await loadProjectConfig(path.join(root, 'packages', 'ui', 'vx.config.ts'))
        const tasks = ui.tasks as Record<string, TaskConfig>
        // Core gives a project with no `build` this node itself (projects.ts).
        expect(Object.keys(tasks)).toEqual(['types'])
        expect([tasks.types!.exec, tasks.types!.inputs !== undefined]).toEqual([undefined, true])
        const readme = await Bun.file(path.join(import.meta.dir, '..', 'README.md')).text()
        expect(readme).toContain(
          'A package without the script of a `^` task others run gets the same key-only task',
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// Turbo's `//#` root tasks: the CLI writes the root's vx.config.ts, which
// is what makes core read the root as a project (D-39); the live plugin can
// only say so. Five of eleven real Turbo repos had root tasks, and 36 edges
// to them were dropped (G-49).
describe('vx migrate (turbo): root tasks', () => {
  let root: string
  beforeAll(async () => {
    root = await makeRoot('vx-migrate-turbo-root-')
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'fixture-root', private: true, scripts: { gen: 'node gen.js' } }),
    )
    await writeFile(
      path.join(root, 'turbo.json'),
      JSON.stringify({
        tasks: { '//#gen': { outputs: ['out/**'] }, build: { dependsOn: ['//#gen'] } },
      }),
    )
    await addPackage(root, 'app', { build: 'tsc -b' })
    expect((await vx(root, [])).code).toBe(0)
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('adds no second root, and none that takes a package name', async () => {
    const meta = (name: string, dir: string) =>
      ({ name, dir, packageJson: { name } as never, configPath: null }) as const
    const app = meta('app', path.join(root, 'packages', 'app'))
    const already = await migrateTurbo(root, [app, meta('fixture-root', root)])
    expect(already.projects.map((p) => p.name)).toEqual(['app', 'fixture-root'])
    const clash = await migrateTurbo(root, [
      meta('fixture-root', path.join(root, 'packages', 'app')),
    ])
    expect(clash.projects.map((p) => p.name)).toEqual(['fixture-root'])
  })

  it('writes the root config with its //# task, and the edge to it holds', async () => {
    const rootConfig = await loadProjectConfig(path.join(root, 'vx.config.ts'))
    expect(Object.keys(rootConfig.tasks ?? {})).toEqual(['gen'])
    const app = await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.ts'))
    expect((app.tasks as Record<string, TaskConfig>).build!.dependsOn).toEqual(['fixture-root#gen'])
  })
})

describe('vx migrate (turbo)', () => {
  let root: string
  let result: VxResult
  beforeAll(async () => {
    root = await makeTurboWorkspace()
    result = await vx(root, [])
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('exits 0 and reports written files', () => {
    expect(result.code).toBe(0)
    expect(result.out).toContain('packages/app/vx.config.ts')
    expect(result.out).toContain('packages/lib/vx.config.ts')
    expect(result.out).not.toContain('vx-preset')
  })

  it(
    'generated app config round-trips through loadProjectConfig with every mapping row',
    async () => {
      const config = await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.ts'))
      const tasks = config.tasks!

      // dependsOn verbatim; $TURBO_ROOT$ entry dropped (TODO).
      const build = tasks.build!
      expect(build.exec?.command).toBe('tsc -b')
      expect(build.dependsOn).toEqual(['^build', 'codegen'])
      // $TURBO_DEFAULT$ → '**/*' position preserved; negation passes
      // through. A $TURBO_ROOT$/<path> input is root-relative →
      // inputs.workspaceFiles; globalDependencies are carried onto no task.
      // `codegen`'s and `test`'s outputs taken back: no key reads another
      // task's outputs (core X-54). Its own `!` output stays: without
      // git's list the maps may be committed source.
      expect(build.inputs?.files).toEqual(['**/*', '!**/*.md', '!src/gen/**', '!coverage/**'])
      expect(build.inputs?.workspaceFiles).toEqual(['tsconfig.base.json'])
      // env → inputs.env, which the task also sees; a wildcard kept as
      // written. No globalEnv, globalPassThroughEnv or Turbo builtin.
      expect(build.inputs!.env).toEqual(['NODE_ENV', 'VERCEL_*'])
      expect(build.exec?.env?.passThrough).toBeUndefined()
      // output negation dropped (TODO).
      expect(build.outputs?.files).toEqual(['dist/**', '!dist/**/*.map'])

      // No inputs declared → turbo default = all package files.
      // $TURBO_ROOT$/<path> output → outputs.workspaceFiles.
      const codegen = tasks.codegen!
      expect(codegen.exec?.command).toBe('node gen.js')
      expect(codegen.inputs?.files).toEqual(['**/*', '!dist/**', '!coverage/**'])
      expect(codegen.inputs?.workspaceFiles).toBeUndefined()
      expect(codegen.inputs?.env).toBeUndefined()
      expect(codegen.outputs?.files).toEqual(['src/gen/**'])
      expect(codegen.outputs?.workspaceFiles).toEqual(['generated/api.ts'])

      // cache:false → no cache block at all.
      const lint = tasks.lint!
      expect(lint.exec?.command).toBe('eslint .')
      expect(lint.cache).toBeUndefined()
      expect(lint.exec!.env).toBeUndefined()

      // persistent:true → exec.persistent: {} and no cache.
      const dev = tasks.dev!
      expect(dev.exec?.persistent).toEqual({})
      expect(dev.cache).toBeUndefined()

      // app#test root key merges over the plain `test` entry for app only.
      const test = tasks.test!
      expect(test.outputs?.files).toEqual(['coverage/**'])
      // passThroughEnv is passThrough-only — not a cache input.
      expect(test.exec!.env!.passThrough).toEqual(['CI'])
      expect(test.inputs!.env).toBeUndefined()

      // interactive:true → exec.interactive and no cache (Turbo refuses one that caches).
      const seed = tasks.seed!
      expect(seed.exec?.interactive).toBe(true)
      expect(seed.cache).toBeUndefined()

      // No package declares a `deploy` script → Turbo's no-op node, a group
      // with no edge, so `vx run deploy` exits 0 as `turbo run deploy` does.
      expect(tasks.deploy).toEqual({ dependsOn: [] })
    },
    TIMEOUT,
  )

  it(
    'per-package turbo.json extends-merges over the root task',
    async () => {
      const config = await loadProjectConfig(path.join(root, 'packages', 'lib', 'vx.config.ts'))
      const build = config.tasks!.build!
      expect(build.exec?.command).toBe('tsc')
      expect(build.outputs?.files).toEqual(['lib/**'])
      // Inherited inputs from root; same-project dep `codegen` dropped
      // silently because lib has no codegen script (turbo semantics).
      expect(build.inputs?.files).toEqual(['**/*', '!**/*.md'])
      expect(build.inputs?.workspaceFiles).toEqual(['tsconfig.base.json'])
      expect(build.dependsOn).toEqual(['^build'])
    },
    TIMEOUT,
  )

  it('emits .vx/workspace.ts declaring the plugins the repo calls for when none exists', async () => {
    expect(result.out).toContain('.vx/workspace.ts')
    const ws = await Bun.file(path.join(root, '.vx/workspace.ts')).text()
    // Type-only: the runtime `defineWorkspace` import loaded a second copy
    // of core into every run (~17 ms on a two-package workspace).
    expect(ws).toContain("import type { WorkspaceConfig } from '@vzn/vx/config'")
    expect(ws).not.toContain('defineWorkspace')
    // No lockfile and no .github/workflows here: the history plugin alone.
    expect([...ws.matchAll(/^ {4}(\w+)\(\),$/gm)].map((m) => m[1])).toEqual(['vxHistory'])
    expect(ws).toContain("import { vxHistory } from '@vzn/vx-history'")
    expect(ws).toContain('} satisfies WorkspaceConfig')
  })

  it('does not emit .vx/workspace.ts when one already exists', async () => {
    const other = await makeTurboWorkspace()
    try {
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        'export default { plugins: [] } // MARKER\n',
      )
      const r = await vx(other, [])
      expect(r.code).toBe(0)
      expect(r.out).not.toContain('.vx/workspace.ts')
      expect(await Bun.file(path.join(other, '.vx/workspace.ts')).exists()).toBe(false)
      expect(await Bun.file(path.join(other, '.vx/workspace.mjs')).text()).toContain('MARKER')
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })

  it(
    '--mjs writes vx.config.mjs files that import nothing, and they load',
    async () => {
      const r = await vx(root, ['--mjs', '--force'])
      expect(r.code).toBe(0)
      expect(r.out).toContain('  files     ')
      expect(r.out).toContain('vx.config.mjs\n')
      expect(r.out).not.toContain('vx-preset')
      const generated = await Bun.file(path.join(root, 'packages', 'app', 'vx.config.mjs')).text()
      expect(generated).not.toContain('@vzn/vx')
      expect(generated).not.toContain('satisfies')
      expect(generated).not.toContain('import')
      const config = await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.mjs'))
      expect(config.tasks?.build).toBeDefined()
      // Back to the .ts form for the tests that follow.
      await rm(path.join(root, 'packages', 'app', 'vx.config.mjs'))
      await rm(path.join(root, 'packages', 'lib', 'vx.config.mjs'), { force: true })
      const back = await vx(root, ['--force'])
      expect(back.code).toBe(0)
    },
    TIMEOUT,
  )

  it('reports clean/TODO counts and lists each TODO under its project#task', () => {
    // turbo.json writes a global block, so every task with a command names
    // it. build has 1 more ($TURBO_ROOT$ dep; an env wildcard is a pattern
    // now, ae6d4dd46), inherited by lib#build. app#dev is persistent and nothing depends on it, so its
    // readiness note is no TODO (item 602). Each package's `deploy` (no
    // script anywhere) is an empty group, clean.
    expect(result.out).toContain('  tasks     2 clean · 7 todo\n')
    // The report shows five ids per reason, so packages/app#seed is one of "2 more".
    const todos = todosOf(result.out)
    expect([...todos.keys()].sort()).toEqual([
      'packages/app#build',
      'packages/app#codegen',
      'packages/app#dev',
      'packages/app#lint',
      'packages/app#test',
      'packages/lib#build',
    ])
    expect(todos.get('packages/app#build')!.map((r) => r.split(' ')[0])).toEqual([
      'dependsOn',
      "turbo.json's",
    ])
    expect(todos.get('packages/app#build')![0]).toContain('$TURBO_ROOT$')
    expect(todos.get('packages/lib#build')).toHaveLength(1)
    expect(result.out).toContain(
      `turbo.json's global block (globalDependencies ["tsconfig.base.json"], globalEnv ` +
        '["GLOBAL_MODE"], globalPassThroughEnv ["AWS_PROFILE"]) is carried onto no task',
    )
  })

  it('TODO comments are comments in the generated file', async () => {
    const text = await Bun.file(path.join(root, 'packages', 'app', 'vx.config.ts')).text()
    expect(text).toContain('// TODO(vx-migrate):')
  })

  it(
    'says it is set up; asked --native again, refuses to overwrite without --force',
    async () => {
      const again = await vx(root, [])
      expect([again.code, again.out.split('\n').slice(2, 4)]).toEqual([
        0,
        [
          "  kept      .vx/workspace.ts and the projects' vx.config files",
          '  note      vx is already set up here; --force regenerates them from turbo.json',
        ],
      ])
      const native = await vx(root, ['--native'])
      expect(native.code).toBe(1)
      expect(native.err).toContain('--force')
      expect(native.err).toContain('packages/app/vx.config.ts')
    },
    TIMEOUT,
  )

  it(
    '--force overwrites',
    async () => {
      const forced = await vx(root, ['--force'])
      expect(forced.code).toBe(0)
      expect(forced.out).toContain('packages/app/vx.config.ts')
    },
    TIMEOUT,
  )
})

describe('vx migrate --dry (turbo)', () => {
  it(
    'prints generated contents with file headers and writes nothing',
    async () => {
      const root = await makeTurboWorkspace()
      try {
        const r = await vx(root, ['--dry'])
        expect(r.code).toBe(0)
        expect(r.out).toContain('packages/app/vx.config.ts')
        expect(r.out).toContain('export default')
        expect(r.out).not.toContain('vx-preset')
        expect(await Bun.file(path.join(root, 'packages', 'app', 'vx.config.ts')).exists()).toBe(
          false,
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// ─── Nx ───────────────────────────────────────────────────────────────

const NX_GRAPH = {
  graph: {
    nodes: {
      'bench-root': {
        name: 'bench-root',
        type: 'app',
        data: {
          root: '.',
          targets: {
            'ci-all': {
              executor: 'nx:run-commands',
              options: { command: 'echo root ci' },
              cache: false,
            },
          },
        },
      },
      'pkg-a': {
        name: 'pkg-a',
        type: 'lib',
        data: {
          root: 'packages/pkg-a',
          targets: {
            umbrella: {
              executor: 'nx:noop',
              dependsOn: ['build', 'test'],
            },
            'dead-noop': {
              executor: 'nx:noop',
            },
            build: {
              executor: 'nx:run-commands',
              options: {
                commands: ['tsc -b', 'echo done'],
                outFile: 'packages/pkg-a/build/main.js',
              },
              inputs: [
                'production',
                '^production',
                '{workspaceRoot}/babel.config.json',
                { env: 'NODE_ENV' },
                { runtime: 'node --version' },
                { externalDependencies: ['webpack'] },
              ],
              outputs: [
                '{projectRoot}/dist',
                '{options.outFile}',
                '{projectRoot}/coverage/lcov.info',
                '{projectRoot}/.output',
                '{workspaceRoot}/reports/build.json',
              ],
              dependsOn: [
                '^build',
                { target: 'codegen' },
                { target: 'prebuild', projects: 'dependencies' },
                { target: 'tool', projects: ['pkg-b'] },
                { target: 'fmt', params: 'forward' },
              ],
              cache: true,
            },
            codegen: { executor: 'nx:run-commands', options: { command: 'node gen.js' } },
            test: { executor: 'nx:run-script', options: {}, cache: true },
            empty: { executor: 'nx:run-script', options: {} },
            serve: { executor: '@nx/webpack:dev-server', options: { port: 4200 } },
            fmt: { executor: 'nx:run-commands', options: { command: 'fmt' } },
          },
        },
      },
      'pkg-b': {
        name: 'pkg-b',
        type: 'lib',
        data: {
          root: 'packages/pkg-b',
          targets: {
            build: {
              executor: 'nx:run-commands',
              options: { command: 'make', cwd: 'packages/pkg-b/sub' },
              inputs: ['{projectRoot}/src/**/*'],
              outputs: ['{projectRoot}/out'],
              cache: true,
            },
            pack: {
              executor: 'nx:run-commands',
              options: { command: 'pack' },
              outputs: ['{projectRoot}/pkg'],
            },
            prebuild: { executor: 'nx:run-commands', options: { command: 'pre' } },
            tool: { executor: 'nx:run-commands', options: { command: 'tool' } },
            // Shares build's output path with no ^ edge (strapi's build:types).
            'build:types': {
              executor: 'nx:run-commands',
              options: { command: 'tsc --emitDeclarationOnly' },
              outputs: ['{projectRoot}/out'],
              cache: true,
            },
          },
        },
      },
    },
    dependencies: {
      'pkg-a': [
        { source: 'pkg-a', target: 'pkg-b', type: 'static' },
        { source: 'pkg-a', target: 'npm:react', type: 'static' },
      ],
      'pkg-b': [],
    },
  },
}

const NX_JSON = {
  namedInputs: {
    default: ['{projectRoot}/**/*'],
    production: ['default', '!{projectRoot}/**/*.spec.ts'],
  },
}

async function makeNxWorkspace(aDeps?: Record<string, string>): Promise<string> {
  const root = await makeRoot('vx-migrate-nx-')
  await writeFile(path.join(root, 'nx.json'), JSON.stringify(NX_JSON, null, 2))
  await mkdir(path.join(root, '.nx', 'workspace-data'), { recursive: true })
  await writeFile(
    path.join(root, '.nx', 'workspace-data', 'project-graph.json'),
    JSON.stringify(NX_GRAPH, null, 2),
  )
  await addPackage(root, 'pkg-a', { test: 'jest', empty: '' }, aDeps)
  await addPackage(root, 'pkg-b', {})
  return root
}

// Nx 24 leaves .nx/workspace-data/project-graph.json behind as a cache of
// its last graph. Read as is, a target edited since (a configuration added)
// was migrated as it had been, and nothing said so: with nx installed, the
// graph is exported fresh, as nx() does.
describe('vx migrate (nx) with a graph Nx left behind', () => {
  it(
    'exports a fresh one with the workspace’s own nx, not the stale one',
    async () => {
      const root = await makeNxWorkspace()
      try {
        const fresh = structuredClone(NX_GRAPH) as typeof NX_GRAPH
        const targets = fresh.graph.nodes['pkg-b']!.data.targets as Record<string, unknown>
        targets['fresh'] = { executor: 'nx:run-script', options: { script: 'fresh' } }
        await writeFile(path.join(root, 'graph.json'), JSON.stringify(fresh))
        await addPackage(root, 'pkg-b', { fresh: 'echo fresh' })
        await fakeNxCli(root)
        const r = await vx(root, ['--dry'])
        expect([r.code, r.err, await nxCalls(root)]).toEqual([0, '', 1])
        expect(r.out).toContain('  from      nx graph\n')
        expect(r.out).toContain('fresh: {')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx migrate (nx) with no exported graph', () => {
  it(
    'exports one with the workspace’s own nx, as nx() does, and maps it',
    async () => {
      const root = await makeRoot('vx-migrate-nx-export-')
      try {
        await writeFile(path.join(root, 'nx.json'), JSON.stringify(NX_JSON))
        await writeFile(path.join(root, 'graph.json'), JSON.stringify(NX_GRAPH))
        await addPackage(root, 'pkg-a', { test: 'jest' })
        await addPackage(root, 'pkg-b', {})
        await fakeNxCli(root)
        const r = await vx(root, ['--dry'])
        expect([r.code, r.err]).toEqual([0, ''])
        expect(r.out).toContain('  from      nx graph\n')
        expect(r.out).toContain('packages/pkg-a/vx.config.ts')
        expect(await nxCalls(root)).toBe(1)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// Lerna 6+ runs `lerna run` on Nx over the graph `nx graph` exports, with
// or without nx.json; vx-migrate answered "nothing to migrate".
describe('vx migrate (lerna)', () => {
  const LERNA_GRAPH = {
    graph: {
      nodes: {
        'pkg-a': {
          name: 'pkg-a',
          data: {
            root: 'packages/pkg-a',
            targets: { test: { executor: 'nx:run-script', options: { script: 'test' } } },
          },
        },
      },
      dependencies: { 'pkg-a': [] },
    },
  }
  const installed = (v: string) => JSON.stringify({ name: 'lerna', version: v })
  const runs = (deps: object = {}) =>
    JSON.stringify({ scripts: { build: 'lerna run build' }, devDependencies: deps })
  async function lernaRepo(files: Record<string, string>): Promise<string> {
    const root = await makeRoot('vx-migrate-lerna-')
    for (const [rel, text] of Object.entries({ 'package.json': runs(), ...files })) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), text)
    }
    await writeFile(path.join(root, 'graph.json'), JSON.stringify(LERNA_GRAPH))
    await addPackage(root, 'pkg-a', { test: 'jest' })
    await fakeNxCli(root)
    return root
  }

  const lerna9 = { 'node_modules/lerna/package.json': installed('9.0.7') }
  for (const [label, files, mapped] of [
    ['Lerna installed', { 'lerna.json': '{}', ...lerna9 }, true],
    ['Lerna 9 declared', { 'lerna.json': '{}', 'package.json': runs({ lerna: '^9.0.7' }) }, true],
    [
      'Lerna 9 declared, both files saved with a BOM',
      { 'lerna.json': '\uFEFF{}', 'package.json': '\uFEFF' + runs({ lerna: '^9.0.7' }) },
      true,
    ],
    [
      'Lerna 5 that opts in',
      { 'lerna.json': '{ "useNx": true }', 'node_modules/lerna/package.json': installed('5.6.2') },
      true,
    ],
    ['useNx: false', { 'lerna.json': '{ "useNx": false }', ...lerna9 }, false],
    [
      'Lerna 5 installed',
      { 'lerna.json': '{}', 'node_modules/lerna/package.json': installed('5.6.2') },
      false,
    ],
    [
      'Lerna 5 declared, none installed',
      { 'lerna.json': '{}', 'package.json': runs({ lerna: '^5.5.2' }) },
      false,
    ],
    [
      'lerna.json with no Lerna (lerna-lite reads it too)',
      { 'lerna.json': '{ "useNx": true }' },
      false,
    ],
    [
      'root scripts that never `lerna run` (Lerna publishes)',
      {
        'lerna.json': '{}',
        ...lerna9,
        'package.json': '{ "scripts": { "build": "pnpm -r build" } }',
      },
      false,
    ],
  ] as const) {
    it(
      `${label}: ${mapped ? 'the exported graph is the source' : 'Lerna’s own runner: the scripts are the source'}`,
      async () => {
        const root = await lernaRepo(files)
        try {
          const r = await vx(root, ['--dry'])
          expect(
            mapped
              ? [r.code, r.err, r.out.includes('  from      nx graph\n'), await nxCalls(root)]
              : [
                  r.code,
                  r.err,
                  r.out.includes('  from      package.json scripts\n'),
                  await nxCalls(root),
                ],
          ).toEqual([0, '', true, mapped ? 1 : 0])
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      },
      TIMEOUT,
    )
  }

  it(
    'beside turbo.json, Turbo runs the tasks: no --from asked',
    async () => {
      const root = await lernaRepo({
        'lerna.json': '{}',
        'node_modules/lerna/package.json': installed('9.0.7'),
        'turbo.json': '{ "tasks": {} }',
      })
      try {
        const r = await vx(root, ['--dry'])
        expect([r.code, r.err, r.out.includes('  from      turbo.json\n')]).toEqual([0, '', true])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    '--keep writes the workspace file declaring nx(), as vx init does for nx.json',
    async () => {
      const root = await lernaRepo({
        'lerna.json': '{}',
        'node_modules/lerna/package.json': installed('9.0.7'),
      })
      try {
        const r = await vx(root, ['--keep'])
        const ws = await Bun.file(path.join(root, '.vx/workspace.ts')).text()
        expect([
          r.code,
          r.err,
          ws.includes("import { nx } from '@vzn/vx-migrate'"),
          [...ws.matchAll(/^ {4}(\w+)\(\),$/gm)].map((m) => m[1]),
          await Bun.file(path.join(root, 'packages', 'pkg-a', 'vx.config.ts')).exists(),
        ]).toEqual([0, '', true, ['nx', 'vxHistory'], false])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx migrate (nx)', () => {
  let root: string
  let result: VxResult
  beforeAll(async () => {
    root = await makeNxWorkspace()
    result = await vx(root, [])
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // The Nx edge pkg-a → pkg-b with no manifest entry was a note, "not
  // representable"; it is an explicit edge now (nx-map-sweep), and the
  // run says nothing of it.
  it('exits 0 and notes the frozen-snapshot semantics, and nothing of implicit deps', () => {
    expect(result.code).toBe(0)
    expect(result.out).toContain('plugin-inferred targets are frozen as static config')
    expect(result.out).not.toContain('implicit')
  })

  it(
    'pkg-a covers run-commands, run-script, foreign executor, namedInputs, env, dependsOn objects',
    async () => {
      const config = await loadProjectConfig(path.join(root, 'packages', 'pkg-a', 'vx.config.ts'))
      const tasks = config.tasks!

      const build = tasks.build!
      // `commands` run in parallel (Nx's default), each with the option
      // run-commands does not consume appended, as Nx appends it. Nx runs
      // run-commands from the workspace root: the cd is part of the command.
      // A forwarded `--outFile` replaces the option's, as in Nx.
      const OUT = `nx_opt outFile "$@" || nx_u="$nx_u "--outFile=packages/pkg-a/build/main.js; `
      expect(build.exec?.command).toBe(
        `nx_run() { nx_c=$1; shift; if [ $# -eq 0 ]; then eval "$nx_c"; else eval "$nx_c \\"\\$@\\""; fi; }; ` +
          `nx_opt() { nx_k=$1; shift; for nx_a; do case $nx_a in "--$nx_k"|"--$nx_k="*|"--no-$nx_k") return 0;; esac; if [ \${#nx_k} -eq 1 ]; then case $nx_a in "-$nx_k"|"-$nx_k="*) return 0;; esac; fi; done; return 1; }; ` +
          // A forwarded --outFile would move the cached output (nx-forwarded-output-option.test.ts).
          `nx_run_commands() { for nx_a; do case $nx_a in --outFile|--outFile=*|--outFile.*|--no-outFile) ` +
          `printf '%s\\n' '--outFile moves the outputs ({options.outFile}) vx caches as mapped — set outFile in a configuration and run that configuration'\\''s task' >&2; return 2;; esac; done; ` +
          `trap 'trap "" TERM USR1; kill -TERM 0; wait; exit 1' USR1; ` +
          `{ trap 'nx_term=1' TERM; (nx_u=; ${OUT}nx_run 'tsc -b'"$nx_u" "$@") || [ -n "$nx_term" ] || kill -USR1 $$; } & ` +
          `{ trap 'nx_term=1' TERM; (nx_u=; ${OUT}nx_run 'echo done'"$nx_u" "$@") || [ -n "$nx_term" ] || kill -USR1 $$; } & wait; }; ` +
          'cd ../.. && nx_run_commands',
      )
      // namedInputs expansion: production → default + spec exclusion.
      // {workspaceRoot}/<path> → inputs.workspaceFiles, not a TODO.
      expect(build.inputs?.files).toEqual(['**/*', '!**/*.spec.ts'])
      expect(build.inputs?.workspaceFiles).toEqual(['babel.config.json'])
      // {env: X} → inputs.env, which the task also sees.
      expect(notTurbos(build.inputs!.env!)).toEqual(['NODE_ENV'])
      expect(build.exec?.env?.passThrough ?? []).not.toContain('NODE_ENV')
      // {runtime: "<cmd>"} → inputs.workspaceRuntime: Nx runs it at
      // the workspace root (item 913). It used to reach the fall-through
      // and be reported "not representable in vx" (2026-09-20).
      expect(build.inputs?.workspaceRuntime).toEqual(['(node --version) || echo "exit $?"'])
      expect(build.inputs?.runtime).toBeUndefined()
      // outputs: each path as written (core reads a bare path as the
      // file or the tree under it, Next 27), {options.*} resolution +
      // project-prefix strip; {workspaceRoot}/<path> →
      // outputs.workspaceFiles.
      expect(build.outputs?.files).toEqual([
        'dist',
        'build/main.js',
        'coverage/lcov.info',
        '.output',
      ])
      expect(build.outputs?.workspaceFiles).toEqual(['reports/build.json'])
      // dependsOn object forms.
      // ^production is pkg-b's `inputs:production` twin (item 910).
      expect(build.dependsOn).toEqual([
        '^build',
        'codegen',
        '^prebuild',
        'pkg-b#tool',
        'fmt',
        'pkg-b#inputs:production',
        // pkg-a → pkg-b is an Nx edge with no manifest entry: explicit.
        'pkg-b#build',
        'pkg-b#prebuild',
      ])

      // cache absent + no inputs/outputs → no cache block.
      expect(tasks.codegen!.cache).toBeUndefined()
      expect(tasks.codegen!.exec?.command).toBe('cd ../.. && node gen.js')

      // run-script inlines the package.json script body; cache:true with
      // no inputs → files ['**/*'].
      const test = tasks.test!
      expect(test.exec?.command).toBe('jest')
      expect(test.inputs?.files).toEqual([
        '**/*',
        '!dist',
        '!build/main.js',
        '!coverage/lcov.info',
        '!.output',
      ])

      // Any executor runs as itself through nx-exec; dependsOn/cache parts kept.
      const serve = tasks.serve!
      expect(serve.exec?.command?.replace(/ --dotenv \S+/g, '')).toBe(
        `nx-exec @nx/webpack:dev-server --project pkg-a --target serve --options '{"port":4200}'`,
      )

      // run-script on an empty script (novu's `test:watch: ""`) is the
      // placeholder with a todo, not `command: ''` — a config that refuses
      // to load.
      expect(tasks.empty!.exec?.command).toBe(PLACEHOLDER)
      const text = await Bun.file(path.join(root, 'packages', 'pkg-a', 'vx.config.ts')).text()
      expect(text).toContain('package.json script "empty" is empty')
    },
    TIMEOUT,
  )

  it('foreign-executor TODO carries the executor and its options JSON', async () => {
    const text = await Bun.file(path.join(root, 'packages', 'pkg-a', 'vx.config.ts')).text()
    expect(text).toContain('@nx/webpack:dev-server')
    expect(text).toContain('{"port":4200}')
  })

  it('a `^` input is no todo: it resolves to the dependency’s files (item 910)', async () => {
    // It was dropped as "vx already folds each dependency's key through
    // dependsOn", which holds only along a `^` edge Nx does not require.
    const text = await Bun.file(path.join(root, 'packages', 'pkg-a', 'vx.config.ts')).text()
    expect(text).not.toContain('deps-input')
  })

  it(
    'pkg-b covers cwd, projectRoot strip, dir heuristic, implied cache',
    async () => {
      const config = await loadProjectConfig(path.join(root, 'packages', 'pkg-b', 'vx.config.ts'))
      const tasks = config.tasks!
      const build = tasks.build!
      // A declared cwd under the project: a cd relative to the project dir, no todo.
      expect(build.exec?.command).toBe('cd sub && make')
      expect(build.inputs?.files).toEqual(['src/**/*'])
      expect(build.outputs?.files).toEqual(['out'])

      // Two targets on one output path: the one with the ^ edge keeps
      // its cache, the sibling runs uncached with a todo naming it —
      // instead of the loader's refusal after a clean migration report.
      const types = tasks['build:types']!
      expect(types.exec?.command).toBe('cd ../.. && tsc --emitDeclarationOnly')
      expect(types.cache).toBeUndefined()
      const text = await Bun.file(path.join(root, 'packages', 'pkg-b', 'vx.config.ts')).text()
      expect(text).toContain('"out" that "build" also declares')
      // cache absent but outputs present → cache block emitted.
      // Outputs without `cache: true` is an uncached target in Nx; the
      // mapper used to cache it anyway (item 591).
      const pack = tasks.pack!
      expect(pack.cache).toBeUndefined()
      expect(pack.exec?.command).toBe('cd ../.. && pack')
    },
    TIMEOUT,
  )

  it('reports nx TODO reasons per task', () => {
    expect(result.out).not.toMatch(/\^production/)
    // {workspaceRoot}/<path> entries map to workspaceFiles — no TODO.
    const todos = todosOf(result.out)
    const aBuild = todos.get('packages/pkg-a#build')!.join('\n')
    expect(aBuild).not.toMatch(/workspaceRoot/)
    expect(aBuild).toMatch(/externalDependencies/)
    expect(aBuild).toMatch(/params/)
    // An executor is its nx-exec line, no gap to report. Nothing depends on
    // serve: no readiness note to report (item 602).
    expect(todos.get('packages/pkg-a#serve')).toBeUndefined()
    // No `inputs` is Nx's own default set, not a gap (item 591).
    expect(result.out).not.toMatch(/cache enabled with no declared inputs/)
    expect(todos.get('packages/pkg-b#build')?.join() ?? '').not.toMatch(/cwd/)
  })

  it(
    'tolerates the top-level {nodes, dependencies} graph variant',
    async () => {
      await writeFile(
        path.join(root, '.nx', 'workspace-data', 'project-graph.json'),
        JSON.stringify({ nodes: NX_GRAPH.graph.nodes, dependencies: NX_GRAPH.graph.dependencies }),
      )
      const r = await vx(root, ['--force'])
      expect(r.code).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'unknown graph shape is a clear error naming the file',
    async () => {
      await writeFile(path.join(root, '.nx', 'workspace-data', 'project-graph.json'), '{"foo":1}')
      const r = await vx(root, ['--force'])
      expect(r.code).toBe(1)
      expect(r.err).toContain('project-graph.json')
    },
    TIMEOUT,
  )
})

// ─── Detection ────────────────────────────────────────────────────────

describe('vx migrate (nx) — noop and root', () => {
  let root: string
  beforeAll(async () => {
    root = await makeNxWorkspace()
    await vx(root, [])
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('nx:noop with dependsOn becomes a group task (no exec, no cache)', async () => {
    const config = await loadProjectConfig(path.join(root, 'packages', 'pkg-a', 'vx.config.ts'))
    const umbrella = config.tasks!.umbrella!
    expect(umbrella.exec).toBeUndefined()
    expect(umbrella.cache).toBeUndefined()
    expect(umbrella.dependsOn).toEqual(['build', 'test'])
  })

  it('nx:noop without dependsOn is skipped with a report line', async () => {
    const text = await Bun.file(path.join(root, 'packages', 'pkg-a', 'vx.config.ts')).text()
    expect(text).not.toContain('dead-noop:')
    expect(text).toContain('nx:noop target with no dependsOn')
  })

  it('the root project node migrates to a root vx.config.ts', async () => {
    const config = await loadProjectConfig(path.join(root, 'vx.config.ts'))
    expect(config.tasks!['ci-all']!.exec?.command).toBe('echo root ci')
  })
})

// Nx separates a specific project's target with a COLON; vx's separator is
// `#`. The object form (`{ target, projects: ['pkg-b'] }`) was mapped, the
// STRING form was passed through verbatim, and the migrated workspace then
// refused to run: "depends on pkg-a#pkg-b:tool but no such task is
// declared", out of a config vx-migrate wrote (walked the Nx path,
// 2026-09-20).
describe('vx migrate (nx) — a project:target string dependency', () => {
  let root: string
  let tasks: Record<string, TaskConfig>
  beforeAll(async () => {
    root = await makeRoot('vx-migrate-nx-colon-')
    await mkdir(path.join(root, '.nx', 'workspace-data'), { recursive: true })
    await writeFile(
      path.join(root, '.nx', 'workspace-data', 'project-graph.json'),
      JSON.stringify({
        nodes: {
          'pkg-a': {
            name: 'pkg-a',
            type: 'lib',
            data: {
              root: 'packages/pkg-a',
              targets: {
                build: {
                  executor: 'nx:run-commands',
                  options: { command: 'echo a' },
                  dependsOn: [
                    '^build',
                    'pkg-b:tool',
                    'pkg-b:tool:production',
                    'pkg-b:tool:ci',
                    'pkg-b:tool:dflt',
                    'ghost:build',
                  ],
                },
              },
            },
          },
          'pkg-b': {
            name: 'pkg-b',
            type: 'lib',
            data: {
              root: 'packages/pkg-b',
              targets: {
                tool: {
                  executor: 'nx:run-commands',
                  options: { command: 'echo b' },
                  // `ci` is a task of its own; `dflt` is the default, folded into `tool`.
                  configurations: { ci: { command: 'echo ci' }, dflt: {} },
                  defaultConfiguration: 'dflt',
                },
              },
            },
          },
        },
        dependencies: { 'pkg-a': [], 'pkg-b': [] },
      }),
    )
    await addPackage(root, 'pkg-a', {})
    await addPackage(root, 'pkg-b', {})
    await vx(root, [])
    const config = await loadProjectConfig(path.join(root, 'packages', 'pkg-a', 'vx.config.ts'))
    tasks = config.tasks as Record<string, TaskConfig>
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Nx reads everything past the project as ONE target name
  // (`readProjectAndTargetFromTargetString`): `pkg-b:tool:ci` names target
  // `tool:ci`, which pkg-b lacks, so Nx draws no edge. vx sent one to the
  // `ci` configuration's task, and `tool:production` to `tool` with a todo.
  it('becomes `project#target`; a colon past the target names no configuration', () => {
    expect(tasks.build!.dependsOn).toEqual(['^build', 'pkg-b#tool'])
  })

  it('drops an edge to a project the graph does not have, and says so', async () => {
    const text = await Bun.file(path.join(root, 'packages', 'pkg-a', 'vx.config.ts')).text()
    expect(text).toContain('"ghost:build" names "ghost", which is not a workspace package')
  })
})

describe('vx migrate (nx) — root clobber guard', () => {
  let root: string
  beforeAll(async () => {
    root = await makeNxWorkspace()
    // A hand-written root config. The nx root node writes to this exact path,
    // but the root is not a DISCOVERED project (packages/*), so the old
    // meta-only conflict check missed it and clobbered it.
    await writeFile(
      path.join(root, 'vx.config.ts'),
      'export default { /* PRECIOUS HAND-WRITTEN */ }',
    )
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('refuses to overwrite an existing root vx.config.ts without --force', async () => {
    const r = await vx(root, [])
    expect(r.code).toBe(1)
    expect(r.err).toContain('refusing to overwrite')
    const text = await Bun.file(path.join(root, 'vx.config.ts')).text()
    expect(text).toContain('PRECIOUS HAND-WRITTEN') // untouched
  })
})

describe('vx migrate (turbo) — commands with newlines round-trip', () => {
  let root: string
  beforeAll(async () => {
    root = await makeRoot('vx-migrate-nl-')
    await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { build: {} } }))
    await addPackage(root, 'app', { build: 'echo one\necho two' })
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('a script with an embedded newline generates a loadable config', async () => {
    const r = await vx(root, [])
    expect(r.code).toBe(0)
    // The generated single-quoted TS literal must escape the newline, else it
    // is an unterminated string that fails to load.
    const config = await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.ts'))
    expect(config.tasks!.build!.exec?.command).toBe('echo one\necho two')
  })
})

// package.json is a system boundary: a script value is whatever the file
// holds. Anything that isn't a non-empty string was spliced into
// `exec.command` verbatim — `null` aborted the whole migration in the
// emitter, the rest wrote a config that fails to load. Both landed AFTER
// "migrated clean, 0 TODOs" and exit 0.
describe('vx migrate (turbo) — unusable package.json scripts', () => {
  const cases: Array<[label: string, value: unknown]> = [
    ['null', null],
    ['a number', 42],
    ['an object', {}],
    ['an empty string', ''],
    ['a boolean', true],
  ]

  for (const [label, value] of cases) {
    it(
      `reports ${label} as a TODO instead of emitting an unloadable command`,
      async () => {
        const root = await makeRoot('vx-migrate-badscript-')
        try {
          await writeFile(
            path.join(root, 'turbo.json'),
            JSON.stringify({ tasks: { build: {}, lint: {} } }),
          )
          const dir = path.join(root, 'packages', 'app')
          await mkdir(dir, { recursive: true })
          await writeFile(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'app', scripts: { build: value, lint: 'oxlint' } }),
          )

          const r = await vx(root, [])
          expect(r.code).toBe(0)
          expect(r.out).toContain('app#build:')
          expect(r.out).toMatch(/not a\s+non-empty command string/)
          expect(r.out).not.toContain('0 TODOs')

          // The good sibling still migrates, and the file must LOAD.
          const config = await loadProjectConfig(path.join(dir, 'vx.config.ts'))
          expect(config.tasks!.lint!.exec?.command).toBe('oxlint')
          expect(config.tasks!.build).toBeUndefined()
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      },
      TIMEOUT,
    )
  }

  it(
    'drops a dependsOn edge onto an unusable script rather than pointing at a missing task',
    async () => {
      const root = await makeRoot('vx-migrate-badscript-dep-')
      try {
        await writeFile(
          path.join(root, 'turbo.json'),
          JSON.stringify({ tasks: { build: {}, test: { dependsOn: ['build'] } } }),
        )
        const dir = path.join(root, 'packages', 'app')
        await mkdir(dir, { recursive: true })
        await writeFile(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: 'app', scripts: { build: 42, test: 'bun test' } }),
        )

        const r = await vx(root, [])
        expect(r.code).toBe(0)
        const config = await loadProjectConfig(path.join(dir, 'vx.config.ts'))
        expect(config.tasks!.test!.dependsOn ?? []).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('vx migrate source detection', () => {
  it(
    'a `turbo.jsonc` root is a Turbo source, named as it is (Turbo 2.5+, item 938)',
    async () => {
      const root = await makeRoot('vx-migrate-jsonc-')
      try {
        await writeFile(path.join(root, 'turbo.jsonc'), '{ // comment\n "tasks": { "build": {} } }')
        await addPackage(root, 'app', { build: 'tsc' })
        const r = await vx(root, [])
        expect(r.code).toBe(0)
        const config = await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.ts'))
        expect(config.tasks!.build!.exec?.command).toBe('tsc')
        expect(`${r.out}${r.err}`).toContain('  from      turbo.jsonc\n')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'nx.json without the graph file or nx tells the user to install',
    async () => {
      const root = await makeRoot('vx-migrate-det1-')
      try {
        await writeFile(path.join(root, 'nx.json'), '{}')
        const r = await vx(root, [])
        expect(r.code).toBe(1)
        expect(r.err).toContain('run `npm install`, then vx-migrate again')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'both turbo.json and nx present requires --from to disambiguate',
    async () => {
      const root = await makeRoot('vx-migrate-det2-')
      try {
        await writeFile(path.join(root, 'turbo.json'), '{"tasks":{}}')
        await writeFile(path.join(root, 'nx.json'), '{}')
        const r = await vx(root, [])
        expect(r.code).toBe(1)
        expect(r.err).toContain('turbo.json')
        expect(r.err).toContain('nx')
        expect(r.err).toContain('--from')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'neither source: the package.json scripts are mapped',
    async () => {
      const root = await makeRoot('vx-migrate-det3-')
      try {
        await addPackage(root, 'a', { build: 'tsc' })
        const r = await vx(root, ['--dry'])
        expect([r.code, r.err]).toEqual([0, ''])
        expect(r.out).toContain('  from      package.json scripts\n')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// ─── Parser ───────────────────────────────────────────────────────────

describe('parseMigrateArgs', () => {
  it('defaults', () => {
    expect(parseMigrateArgs([])).toEqual({ dry: false, force: false, mjs: false })
  })
  it('--dry and --force', () => {
    expect(parseMigrateArgs(['--dry', '--force'])).toEqual({ dry: true, force: true, mjs: false })
  })
  it('unknown flag errors', () => {
    expect(parseMigrateArgs(['--nope']).error).toContain('--nope')
  })
  it('positionals error', () => {
    expect(parseMigrateArgs(['turbo']).error).toContain('turbo')
  })
  // Turbo, Nx and the scripts `vx init` mapped (2026-10-14). No migration from
  // Vite Task or moon (M 2026-12-22); lage and wireit are refused too.
  it('--from takes turbo, nx or scripts; any other name is refused', () => {
    expect(parseMigrateArgs(['--from', 'scripts']).from).toBe('scripts')
    for (const v of ['vite-task', 'moon', 'lage', 'wireit', 'package.json'])
      expect(parseMigrateArgs(['--from', v]).error).toBe(
        `--from must be turbo, nx or scripts (got ${v})`,
      )
  })
  // As core's flags say it: `--format=` read "(got )" and a last `--format` "(got nothing)".
  it('a value flag with no value says it needs one, as core does', () => {
    expect(
      [['--format'], ['--dry', '--format='], ['--from'], ['--from=']].map(
        (a) => parseMigrateArgs(a).error,
      ),
    ).toEqual([
      '--format requires a value: pretty or json',
      '--format requires a value: pretty or json',
      '--from requires a value: turbo, nx or scripts',
      '--from requires a value: turbo, nx or scripts',
    ])
  })
})

describe('vx migrate (nx) — executors', () => {
  it('a known executor becomes its command, any other a placeholder naming it', async () => {
    const root = await makeRoot('vx-migrate-nx-exec-')
    try {
      await addPackage(root, 'app', {})
      await mkdir(path.join(root, '.nx', 'workspace-data'), { recursive: true })
      await Bun.write(
        path.join(root, '.nx', 'workspace-data', 'project-graph.json'),
        JSON.stringify({
          nodes: {
            app: {
              name: 'app',
              type: 'app',
              data: {
                root: 'packages/app',
                targets: {
                  test: { executor: '@nx/vitest:test', options: {} },
                  odd: {
                    executor: '@acme/thing:do',
                    options: { x: 1, s: "it's", list: [{ a: 'b' }] },
                  },
                  // Nx's default layout: a workspace-root `dist/<project>` is a
                  // workspaceFiles output, not a gap (item 593).
                  pack: {
                    executor: '@nx/js:tsc',
                    options: { outputPath: 'dist/packages/app' },
                    outputs: ['{options.outputPath}', 'dist/reports/app.json'],
                    cache: true,
                  },
                  // A serve-like NAME is no lifetime: cached by nx.json's list
                  // like any other target (nx#32610).
                  dev: {
                    executor: 'nx:run-commands',
                    options: { command: 'vite' },
                    outputs: ['{projectRoot}/dist'],
                  },
                  // A configuration is a task of its own; the default one folds in.
                  build: {
                    executor: '@nx/js:tsc',
                    options: { main: 'src/index.ts', mode: 'dev' },
                    configurations: {
                      production: { mode: 'prod' },
                      ci: { mode: 'ci', extra: true },
                    },
                    defaultConfiguration: 'production',
                    dependsOn: ['^build'],
                  },
                },
              },
            },
          },
          dependencies: { app: [] },
        }),
      )
      // Legacy nx.json: `odd` and `dev` are cacheable by name, `test` is not.
      await Bun.write(
        path.join(root, 'nx.json'),
        JSON.stringify({
          namedInputs: { default: ['{projectRoot}/src/**', '{workspaceRoot}/tsconfig.base.json'] },
          tasksRunnerOptions: { default: { options: { cacheableOperations: ['odd', 'dev'] } } },
        }),
      )
      const r = await vx(root, ['--from', 'nx'])
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: '' })
      const tasks = (await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.ts')))
        .tasks!
      expect(Object.keys(tasks).sort()).toEqual(['build', 'build:ci', 'dev', 'odd', 'pack', 'test'])
      expect(tasks['pack']!.outputs).toEqual({
        files: [],
        workspaceFiles: ['dist/packages/app', 'dist/reports/app.json'],
      })
      expect(r.out).not.toContain('falls outside the project dir')
      // Cached by the legacy list, with no `inputs`: the whole project, and what `default` names outside it.
      // An nx-exec line also keys Nx's `.env` candidates and its switch
      // (nx-dotenv-machine.test.ts); the rest of its inputs, here.
      const dotenv = (f: string) => /(^|\/)\.(env(\.[^/]*)?|[^/]*\.env)$/.test(f)
      const odd = tasks['odd']!.inputs!
      expect(odd.env).toEqual(['NX_LOAD_DOT_ENV_FILES'])
      expect([
        {
          files: odd.files!.filter((f) => !dotenv(f)),
          workspaceFiles: odd.workspaceFiles!.filter((f) => !dotenv(f)),
        },
        tasks['odd']!.outputs,
        tasks['odd']!.cache,
      ]).toEqual([
        { files: ['**/*', '!dist'], workspaceFiles: ['tsconfig.base.json'] },
        { files: [] },
        true,
      ])
      expect(tasks['test']!.cache).toBeUndefined()
      expect([tasks['dev']!.inputs, tasks['dev']!.outputs, tasks['dev']!.cache]).toEqual([
        { files: ['**/*'], workspaceFiles: ['tsconfig.base.json'] },
        { files: ['dist'] },
        true,
      ])
      expect(tasks['dev']!.exec?.persistent).toBeUndefined()
      // Every executor is its nx-exec line, a configuration named on it.
      const line = (t: string) => tasks[t]!.exec?.command?.replace(/ --dotenv \S+/g, '')
      expect(line('test')).toBe('nx-exec @nx/vitest:test --project app --target test')
      expect(line('odd')).toBe(
        `nx-exec @acme/thing:do --project app --target odd --options '{"x":1,"s":"it'\\''s","list":[{"a":"b"}]}'`,
      )
      expect(line('build')).toBe(
        `nx-exec @nx/js:tsc --project app --target build --configuration production --options '{"main":"src/index.ts","mode":"prod"}'`,
      )
      expect(line('build:ci')).toBe(
        `nx-exec @nx/js:tsc --project app --target build --configuration ci --options '{"main":"src/index.ts","mode":"ci","extra":true}'`,
      )
      expect(tasks['build:ci']!.dependsOn).toEqual(['^build'])
      expect(r.out).not.toContain('no shell equivalent')
      expect(r.out).not.toContain('mapped from executor')
      // No other project declares `ci`: Nx runs the default there too.
      expect(r.out).not.toContain('Nx runs dependencies with the same')
      expect(r.out).toContain('every other executor runs as itself through `nx-exec`')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('vx migrate (nx) — a server target is persistent', () => {
  // A dev/preview server never exits. Until 2026-09-04 the Nx path mapped
  // `@nx/vite:dev-server` to `vite` as an ORDINARY task, so `vx run serve`
  // waited forever for an exit that never comes. Nx's own signal is the
  // target's `continuous`; a graph from an Nx older than that field still
  // names the executor. The target NAME never decides (nx#32610).
  it('`continuous` or a server executor is persistent; a target name never is', async () => {
    const root = await makeRoot('vx-migrate-nx-persistent-')
    try {
      await addPackage(root, 'app', {})
      await mkdir(path.join(root, '.nx', 'workspace-data'), { recursive: true })
      await Bun.write(
        path.join(root, '.nx', 'workspace-data', 'project-graph.json'),
        JSON.stringify({
          nodes: {
            app: {
              name: 'app',
              type: 'app',
              data: {
                root: 'packages/app',
                targets: {
                  // The executor says server, whatever the target is called.
                  ui: { executor: '@nx/vite:dev-server', options: {} },
                  // Depends on tail: Nx starts it once tail has started, as vx does.
                  e2e: {
                    executor: 'nx:run-commands',
                    options: { command: 'cypress' },
                    dependsOn: ['tail'],
                  },
                  preview: { executor: '@nx/vite:preview-server', options: {} },
                  // Nx's own word on a shell wrapper.
                  tail: {
                    executor: 'nx:run-commands',
                    options: { command: 'tail -f log' },
                    continuous: true,
                  },
                  // A serve-like name on a shell wrapper says nothing.
                  serve: { executor: 'nx:run-commands', options: { commands: ['node server.js'] } },
                  // …nor on an executor that IS known and is not a server.
                  watch: { executor: '@nx/vite:build', options: {} },
                  build: { executor: '@nx/js:tsc', options: {} },
                },
              },
            },
          },
          dependencies: { app: [] },
        }),
      )
      const r = await vx(root, ['--from', 'nx'])
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: '' })
      const tasks = (await loadProjectConfig(path.join(root, 'packages', 'app', 'vx.config.ts')))
        .tasks!
      const persistent = Object.keys(tasks)
        .filter((t) => tasks[t]!.exec?.persistent !== undefined)
        .sort()
      expect(persistent).toEqual(['preview', 'tail', 'ui'])
      expect(tasks['ui']!.exec?.persistent).toEqual({})
      // Nx gates no dependent on readiness either: no note, even for tail.
      expect(r.out).not.toContain('persistent task')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// ─── Item 817's sweep: each row fails with one line of the writer undone ──

describe('the writer: what the sweep found unheld', () => {
  const USAGE =
    'usage: vx-migrate [--from turbo|nx|scripts] [--native|--keep]\n' +
    '                  [--no-install] [--dry [--format json]] [--force] [--mjs]'

  // `--help` printed the synopsis alone: what each flag does was in the README only.
  const HELP = [
    USAGE,
    '',
    'Write vx config from turbo.json, an Nx graph or package.json scripts.',
    '  --from <source>  turbo | nx | scripts, if several are checked in.',
    '  --native         Write a vx.config.ts per package (no question).',
    '  --keep           Turbo or Nx: only .vx/workspace.ts, with turbo() or nx().',
    '  --no-install     Install nothing and skip vx lock.',
    '  --dry            Print the files instead of writing them.',
    '  --format json    With --dry: the plan as one JSON document.',
    '  --force          Overwrite vx.config.*; with --keep, .vx/workspace.* too.',
    '  --mjs            Write .mjs files (no type import) instead of .ts.',
  ].join('\n')

  it('parseMigrateArgs: --from=<source>, --help, and an unknown flag by name', () => {
    expect(parseMigrateArgs(['--from=nx'])).toEqual({
      dry: false,
      force: false,
      mjs: false,
      from: 'nx',
    })
    expect(parseMigrateArgs(['--help']).help).toBe(true)
    expect(parseMigrateArgs(['-h']).help).toBe(true)
    expect(parseMigrateArgs(['--nope']).error).toBe(`unknown flag: --nope\n${USAGE}`)
  })

  // `--help` printed the usage as an error and exited 1; `nx-env --help`
  // exits 0. CONTROL: an unknown flag is still an error.
  it('--help and -h print the usage on stdout and exit 0', async () => {
    const root = await makeRoot('vx-migrate-help-')
    try {
      for (const flag of ['--help', '-h'])
        expect(await vx(root, [flag])).toEqual({ code: 0, out: `${HELP}\n`, err: '' })
      // Core help is written at 80 columns; the usage line ran to 128.
      expect(HELP.split('\n').filter((l) => l.length > 80)).toEqual([])
      expect(await vx(root, ['--nope'])).toEqual({
        code: 1,
        out: '',
        err: `vx-migrate: unknown flag: --nope\n${USAGE}\n`,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // The help said `--force` overwrote `.vx/workspace.*`; a native migration
  // keeps a hand-written one, `--force` or not. Only `--keep --force` replaces it.
  it(
    '--force replaces a hand-written .vx/workspace.ts only with --keep, as --help says',
    async () => {
      const root = await makeTurboWorkspace()
      const file = path.join(root, '.vx', 'workspace.ts')
      const mine = 'export default { plugins: [] }\n'
      try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, mine)
        expect((await vx(root, ['--native', '--force'])).code).toBe(0)
        expect(await Bun.file(file).text()).toBe(mine)
        expect((await vx(root, ['--keep', '--force'])).code).toBe(0)
        expect(await Bun.file(file).text()).toContain('turbo()')
        expect((await vx(root, ['--help'])).out).toContain(
          '  --force          Overwrite vx.config.*; with --keep, .vx/workspace.* too.',
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  const detect = async (files: Record<string, string>, args: string[]) => {
    const root = await makeRoot('vx-migrate-det-sweep-')
    try {
      for (const [rel, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
        await writeFile(path.join(root, rel), text)
      }
      return await vx(root, args)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  it(
    'turbo.json beside a bare nx.json, or beside a graph with no nx.json, asks for --from',
    async () => {
      const both =
        'vx-migrate: both turbo.json and an nx workspace are present — pass --from turbo or --from nx\n'
      const turbo = { 'turbo.json': '{"tasks":{}}' }
      const bare = await detect({ ...turbo, 'nx.json': '{}' }, [])
      expect([bare.code, bare.err]).toEqual([1, both])
      const graph = await detect({ ...turbo, '.nx/workspace-data/project-graph.json': '{}' }, [])
      expect([graph.code, graph.err]).toEqual([1, both])
    },
    TIMEOUT,
  )

  it(
    '--from turbo with no turbo.json, and --from nx with no Nx at all, say which is missing',
    async () => {
      const turbo = await detect({}, ['--from', 'turbo'])
      expect([turbo.code, turbo.err]).toEqual([
        1,
        'vx-migrate: --from turbo, but no turbo.json at the workspace root\n',
      ])
      const nx = await detect({}, ['--from', 'nx'])
      expect(nx.code).toBe(1)
      expect(nx.err).toBe(
        'vx-migrate: nx is not installed here (no node_modules/.bin/nx), and vx-migrate reads the graph it exports — run `npm install`, then vx-migrate again\n',
      )
      // A fresh pnpm clone of an Nx repo: the repo's own manager is named.
      const fresh = await detect({ 'nx.json': '{}', 'pnpm-lock.yaml': '' }, [])
      expect([fresh.code, fresh.err]).toEqual([
        1,
        'vx-migrate: nx is not installed here (no node_modules/.bin/nx), and vx-migrate reads the graph it exports — run `pnpm install`, then vx-migrate again\n',
      ])
    },
    TIMEOUT,
  )

  it(
    'an argument error is said on stderr',
    async () => {
      const r = await detect({}, ['--nope'])
      expect([r.code, r.err]).toEqual([1, `vx-migrate: unknown flag: --nope\n${USAGE}\n`])
    },
    TIMEOUT,
  )
})

// A written config reads `npm_package_*` from the manifest it imports, so
// a bump reaches them, and only where the command names one: the JSON
// import is one a user's `tsc` over the package may refuse.
describe('migrateTurbo: the npm_* variables', () => {
  it('a command that names one reads it from the manifest; another gets none', async () => {
    const root = await makeRoot('vx-migrate-npm-env-')
    try {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { v: {}, b: {} } }))
      const scripts = { v: 'echo $npm_package_version', b: 'tsc' }
      const dir = await addPackage(root, 'a', scripts)
      const packageJson = { name: 'a', version: '1.0.0', scripts }
      const meta = { name: 'a', dir, packageJson: packageJson as never, configPath: null }
      const [p] = (await migrateTurbo(root, [meta], 'ts')).projects
      expect(p!.importLines).toEqual(["import pkg from './package.json' with { type: 'json' }"])
      const exec = (n: string) => p!.tasks.find((t) => t.name === n)!.task!['exec']
      expect(exec('v')).toEqual({
        command: 'echo $npm_package_version',
        env: { define: { npm_package_version: { raw: 'pkg.version' } } },
      })
      expect(exec('b')).toEqual({ command: 'tsc' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('a command reading $npm_package_config_* reads the config field', async () => {
    const root = await makeRoot('vx-migrate-npm-config-')
    try {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { dev: {} } }))
      const scripts = { dev: 'vite --port $npm_package_config_port' }
      const dir = await addPackage(root, 'a', scripts)
      const packageJson = { name: 'a', config: { port: 8080 }, scripts }
      const meta = { name: 'a', dir, packageJson: packageJson as never, configPath: null }
      const [p] = (await migrateTurbo(root, [meta], 'ts')).projects
      expect(p!.importLines).toEqual(["import pkg from './package.json' with { type: 'json' }"])
      expect(p!.tasks.find((t) => t.name === 'dev')!.task!['exec']).toEqual({
        command: 'vite --port $npm_package_config_port',
        env: { define: { npm_package_config_port: { raw: 'String(pkg.config.port)' } } },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  // A Vite config reads `process.env.npm_package_version` out of the
  // command's sight: the package's own files count as naming it. A manifest
  // with no name defines no name (`vx lock` refuses the field), and a
  // symlinked package dir still matches git's real paths.
  it('a file of the package that reads one defines it', async () => {
    const root = await makeRoot('vx-migrate-npm-files-')
    try {
      await writeFile(path.join(root, 'turbo.json'), JSON.stringify({ tasks: { b: {} } }))
      const a = await addPackage(root, 'a', { b: 'vite build' })
      const c = await addPackage(root, 'c', { b: 'node b.mjs' })
      await writeFile(path.join(a, 'vite.config.ts'), 'process.env.npm_package_version\n')
      await writeFile(path.join(c, 'b.mjs'), 'process.env.npm_package_name\n')
      await mkdir(path.join(root, '.github'))
      await writeFile(path.join(root, '.github', 'ci.yml'), 'run: echo $npm_package_name\n')
      for (const cmd of [
        ['init', '-q'],
        ['add', '-A'],
      ])
        Bun.spawnSync(['git', ...cmd], { cwd: root })
      const link = path.join(os.tmpdir(), `vx-migrate-npm-link-${process.pid}`)
      await rm(link, { force: true })
      await symlink(a, link)
      try {
        const meta = (name: string, dir: string, pj: object) => ({
          name,
          dir,
          packageJson: {
            scripts: { b: name === 'a' ? 'vite build' : 'node b.mjs' },
            ...pj,
          } as never,
          configPath: null,
        })
        const plan = await migrateTurbo(
          root,
          [meta('a', link, { name: 'a', version: '1.0.0' }), meta('c', c, { version: '1.0.0' })],
          'ts',
        )
        const exec = (dir: string) =>
          plan.projects.find((p) => p.dir === dir)!.tasks[0]!.task!['exec']
        expect(exec(link)).toEqual({
          command: 'vite build',
          env: { define: { npm_package_version: { raw: 'pkg.version' } } },
        })
        // CONTROL: no name in the manifest, no name defined.
        expect(exec(c)).toEqual({ command: 'node b.mjs' })
      } finally {
        await rm(link, { force: true })
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('vx migrate — a repo core finds no workspace root in', () => {
  it(
    'names a Rush workspace, and with no package.json names `vx init`',
    async () => {
      const seen: Record<string, VxResult> = {}
      for (const [name, file, text] of [
        ['rush', 'rush.json', '{ "projects": [] }\n'],
        ['none', 'README.md', 'nothing\n'],
      ] as const) {
        // Canonical: core names the realpath; macOS /tmp is a link.
        const dir = await realpath(
          await mkdtemp(path.join(os.tmpdir(), `vx-migrate-noroot-${name}-`)),
        )
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true })
        await writeFile(path.join(dir, file), text)
        seen[name] = await vx(dir, ['--dry'])
        seen[name]!.err = seen[name]!.err.replace(dir, '<dir>')
        await rm(dir, { recursive: true, force: true })
      }
      expect(seen['rush']).toEqual({
        code: 1,
        out: '',
        err: 'vx-migrate: a Rush workspace: vx does not yet discover projects from rush.json (it finds them through package.json workspaces or pnpm-workspace.yaml)\n',
      })
      expect(seen['none']).toEqual({
        code: 1,
        out: '',
        err: 'vx-migrate: no package.json or pnpm-workspace.yaml in <dir> or any parent, so nothing to map: `vx init` sets up a workspace without one\n',
      })
    },
    TIMEOUT,
  )
})

describe('an output beside the config vx-migrate writes', () => {
  it('is held to that file: `*.mjs` beside vx.config.mjs takes that file back', async () => {
    const root = await makeRoot('vx-migrate-own-config-')
    try {
      await writeFile(
        path.join(root, 'turbo.json'),
        JSON.stringify({ tasks: { build: { outputs: ['*.mjs'] } } }),
      )
      const dir = await addPackage(root, 'a', { build: 'b' })
      const packageJson = { name: 'a', scripts: { build: 'b' } }
      const meta = { name: 'a', dir, packageJson: packageJson as never, configPath: null }
      // The tracked set says the package has no `.mjs` source.
      Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
      Bun.spawnSync({ cmd: ['git', 'add', '-A'], cwd: root })
      const outputs = async (format: 'ts' | 'mjs') =>
        (
          (await migrateTurbo(root, [meta], format)).projects[0]!.tasks[0]!.task!['outputs'] as {
            files: string[]
          }
        ).files
      expect([await outputs('ts'), await outputs('mjs')]).toEqual([
        ['*.mjs'],
        ['*.mjs', '!vx.config.mjs'],
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('migrateNx: an output beside the config it writes', () => {
  it('`*.mjs` caches beside vx.config.ts, and beside vx.config.mjs takes it back', async () => {
    const root = await makeRoot('vx-migrate-nx-own-config-')
    try {
      const dir = await addPackage(root, 'a', {})
      const graph = {
        graph: {
          nodes: {
            a: {
              name: 'a',
              type: 'lib',
              data: {
                root: 'packages/a',
                targets: {
                  gen: {
                    executor: 'nx:run-commands',
                    options: { command: 'echo g' },
                    outputs: ['{projectRoot}/*.mjs'],
                    cache: true,
                  },
                },
              },
            },
          },
          dependencies: {},
        },
      }
      const snapshot = path.join(root, 'graph.json')
      await writeFile(snapshot, JSON.stringify(graph))
      // The tracked set says the project has no `.mjs` source.
      Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
      Bun.spawnSync({ cmd: ['git', 'add', '-A'], cwd: root })
      const meta = { name: 'a', dir, packageJson: { name: 'a' } as never, configPath: null }
      const outputs = async (format: 'ts' | 'mjs') =>
        (
          (await migrateNx(root, [meta], format, snapshot)).projects[0]!.tasks.find(
            (t) => t.name === 'gen',
          )!.task!['outputs'] as { files: string[] }
        ).files
      // Beside the config it covers, the config is taken back.
      expect([await outputs('ts'), await outputs('mjs')]).toEqual([
        ['*.mjs'],
        ['*.mjs', '!vx.config.mjs'],
      ])
      // A committed match stays: core never cleans it.
      await writeFile(path.join(dir, 'keep.mjs'), 'export {}\n')
      Bun.spawnSync({ cmd: ['git', 'add', '-A'], cwd: root })
      expect(await outputs('ts')).toEqual(['*.mjs'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
