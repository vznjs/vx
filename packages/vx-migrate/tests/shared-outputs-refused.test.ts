// M 2027-01-01: two Nx targets (or Turbo tasks) on one output are refused by
// `vx lock`, as two tasks of a vx.config are. One of them ran uncached, with a warning.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

const INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')
const VX = path.resolve(import.meta.dir, '../node_modules/@vzn/vx/src/bin.ts')

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-shared-refused-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

interface Shape {
  plugin: string
  files: Record<string, unknown>
  rules?: object
  env?: Record<string, string>
}

async function lock({ plugin, files, rules, env }: Shape) {
  for (const [f, v] of Object.entries(files))
    await Bun.write(path.join(root, f), typeof v === 'string' ? v : JSON.stringify(v))
  await Bun.write(
    path.join(root, '.vx', 'workspace.mjs'),
    `import { nx, turbo } from ${JSON.stringify(INDEX)}
export default { plugins: [${plugin}], run: { rules: ${JSON.stringify(rules ?? {})} } }\n`,
  )
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  const r = Bun.spawnSync({
    cmd: [process.execPath, VX, 'lock'],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1', COLUMNS: '400', ...env },
  })
  const held = (await Bun.file(path.join(root, '.vx', 'projects.lock'))
    .text()
    .catch(() => null)) as string | null
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), held }
}

const DIST = { command: 'tsc', cache: true, outputs: ['{projectRoot}/dist'] }

const nxRepo = (
  projects: Record<string, Record<string, unknown>>,
  more: Record<string, unknown> = {},
): Shape => ({
  plugin: "nx({ graph: 'graph.json' })",
  files: {
    'package.json': { name: 'r', private: true },
    'graph.json': {
      graph: {
        nodes: Object.fromEntries(
          Object.entries(projects).map(([name, targets]) => [
            name,
            { name, data: { root: name, targets } },
          ]),
        ),
        dependencies: {},
      },
    },
    ...Object.fromEntries(
      Object.keys(projects).map((name) => [`${name}/package.json`, { name: `@r/${name}` }]),
    ),
    ...more,
  },
})

const turboRepo = (
  tasks: Record<string, object>,
  more: Record<string, unknown> = {},
  scripts = Object.fromEntries(Object.keys(tasks).map((t) => [t, 'tsc'])),
): Shape => ({
  plugin: 'turbo()',
  files: {
    'package.json': { name: 'r', private: true, workspaces: ['lib', 'app'] },
    'turbo.json': { tasks },
    'lib/package.json': { name: 'lib', scripts },
    'app/package.json': { name: 'app' },
    ...more,
  },
})

const WHY =
  "two tasks can't share an output: vx clears a task's outputs before it runs, so one deletes the other's"

describe('nx()', () => {
  it('refuses two targets on one output, with an edge or without, naming both and the output', async () => {
    for (const types of [{ ...DIST, dependsOn: ['build'] }, DIST]) {
      const r = await lock(nxRepo({ lib: { build: DIST, types } }))
      expect(r.code).toBe(1)
      expect(r.out).toContain('lib:build and lib:types both write {projectRoot}/dist\n')
      expect(r.out).toContain(WHY)
      expect(r.out).toContain('give each target its own `outputs` in Nx')
      expect(r.out).not.toContain('runs uncached')
      expect(r.held).toBeNull()
    }
  }, 30_000)

  it('names an output inside another, and every pair at once', async () => {
    const types = { ...DIST, outputs: ['{projectRoot}/dist/types'] }
    const two = { build: DIST, types }
    const r = await lock(nxRepo({ a: two, b: two }))
    expect(r.code).toBe(1)
    for (const p of ['a', 'b'])
      expect(r.out).toContain(
        `${p}:build and ${p}:types both write {projectRoot}/dist / {projectRoot}/dist/types`,
      )
  }, 30_000)

  it('refuses targets of two projects on one workspace path', async () => {
    const gen = { ...DIST, outputs: ['{workspaceRoot}/gen'] }
    const r = await lock(nxRepo({ a: { gen }, b: { gen } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('a:gen and b:gen both write {workspaceRoot}/gen\n')
  }, 30_000)

  it("CONTROL: one target's configurations, and the specs an atomizer split, are not two targets", async () => {
    const dir = '{workspaceRoot}/coverage/lib'
    const spec = { ...DIST, outputs: [dir], metadata: { nonAtomizedTarget: 'test' } }
    const r = await lock(
      nxRepo({
        lib: {
          build: { ...DIST, configurations: { production: {} } },
          test: { ...DIST, outputs: [dir] },
          'test-ci--a': spec,
          'test-ci--b': spec,
        },
      }),
    )
    expect([r.code, r.out.includes('both write')]).toEqual([0, false])
    expect(r.out).toContain('runs uncached')
  }, 30_000)

  it('CONTROL: a target the package declares in its own vx.config shares nothing in Nx', async () => {
    const own = (task: string) => ({
      'lib/vx.config.mjs': `export default { tasks: { ${task}: { exec: { command: 'true' } } } }\n`,
    })
    const targets = { lib: { build: DIST, types: DIST } }
    const types = await lock(nxRepo(targets, own('types')))
    expect([types.code, types.out.includes('runs uncached')]).toEqual([0, false])
    // `types` gave way in the mapping, and says so.
    const build = await lock(nxRepo(targets, own('build')))
    expect([build.code, build.out.includes('lib#types: declares')]).toEqual([0, true])
  }, 30_000)

  it('CONTROL: nor one a plugin before it declares in a project that has no config', async () => {
    const shape = nxRepo({ a: { lint: { command: 'true' } }, b: { build: DIST, types: DIST } })
    const types = `(c, x) => { if (/b$/.test(x.name)) c.tasks = { types: { exec: { command: 'true' } } } }`
    const own = `(await import(${JSON.stringify(path.resolve(VX, '../index.ts'))})).definePlugin(import.meta, { project: ${types} })`
    const r = await lock({ ...shape, plugin: `${own}, ${shape.plugin}` })
    expect([r.code, r.out.includes('both write')]).toEqual([0, false])
  }, 30_000)

  it('CONTROL: exclusiveOutputs: false keeps one uncached, with the warning', async () => {
    const shape = nxRepo({ lib: { build: DIST, types: DIST } })
    for (const off of [
      { rules: { exclusiveOutputs: false } },
      { env: { VX_RUN_RULES_EXCLUSIVE_OUTPUTS: 'false' } },
    ]) {
      const r = await lock({ ...shape, ...off })
      expect(r.code).toBe(0)
      expect(r.out).toContain('"dist" that "build" also declares')
    }
  }, 30_000)
})

describe('turbo()', () => {
  it('refuses two tasks on one output, as turbo.json names them', async () => {
    const r = await lock(
      turboRepo({
        build: { outputs: ['dist/**'] },
        types: { dependsOn: ['build'], outputs: ['dist/**'] },
      }),
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('lib#build and lib#types both write dist/**\n')
    expect(r.out).toContain('give each task its own `outputs` in turbo.json')
    expect(r.held).toBeNull()
  }, 30_000)

  it('refuses a shared incremental file both tasks name', async () => {
    const r = await lock(
      turboRepo({
        build: { outputs: ['.cache/tsbuildinfo.json', 'dist/**'] },
        typecheck: { outputs: ['.cache/tsbuildinfo.json'] },
      }),
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('lib#build and lib#typecheck both write .cache/tsbuildinfo.json\n')
  }, 30_000)

  it('CONTROL: an incremental file turbo.json never names refuses nothing', async () => {
    const tsconfig = { compilerOptions: { incremental: true, outDir: 'dist' }, files: ['a.ts'] }
    const r = await lock(
      turboRepo(
        { build: { outputs: ['dist/**'] }, types: { outputs: ['types/**'] } },
        { 'lib/tsconfig.json': tsconfig, 'lib/a.ts': 'export {}\n' },
        { build: 'tsc -p tsconfig.json', types: 'tsc -p tsconfig.json' },
      ),
    )
    expect([r.code, r.out.includes('both write')]).toEqual([0, false])
  }, 30_000)

  // One package at the workspace root: its outputs are workspace paths.
  const single = (
    tasks: Record<string, object>,
    more: Record<string, unknown> = {},
    command = 'tsc',
  ): Shape => ({
    plugin: 'turbo()',
    files: {
      'package.json': {
        name: 'r',
        scripts: Object.fromEntries(Object.keys(tasks).map((t) => [t, command])),
      },
      'turbo.json': { tasks },
      ...more,
    },
  })

  it('CONTROL: nor does one the mapping adds at the root, or under a name of its own', async () => {
    const tsconfig = (more: object) => ({
      compilerOptions: { incremental: true, outDir: 'dist', ...more },
      files: ['a.ts'],
    })
    const r = await lock(
      single(
        { build: { outputs: ['dist/**'] }, types: { outputs: ['types/**'] } },
        { 'tsconfig.json': tsconfig({}), 'a.ts': 'export {}\n' },
        'tsc -p tsconfig.json',
      ),
    )
    expect([r.code, r.out.includes('both write')]).toEqual([0, false])
    const named = await lock(
      turboRepo(
        {
          build: { outputs: ['dist/**'] },
          types: { dependsOn: ['build'], outputs: ['types/**'] },
        },
        {
          'lib/tsconfig.json': tsconfig({ tsBuildInfoFile: '.cache/tsc.json' }),
          'lib/a.ts': 'export {}\n',
        },
        { build: 'tsc -p tsconfig.json', types: 'tsc -p tsconfig.json' },
      ),
    )
    expect([named.code, named.out.includes('both write')]).toEqual([0, false])
  }, 30_000)

  it('CONTROL: trees of two names at any depth are not shared, in a package or at the root', async () => {
    const tasks = {
      build: { outputs: ['dist/**', '**/dist'] },
      types: { outputs: ['types/**', '**/types'] },
    }
    for (const shape of [turboRepo(tasks), single(tasks)]) {
      const r = await lock(shape)
      expect([r.code, r.out.includes('both write')]).toEqual([0, false])
    }
  }, 30_000)

  it('refuses two tasks on the output of a third that a vx.config declares', async () => {
    const own = (pkg: string, task: string) => ({
      [`${pkg}/vx.config.mjs`]: `export default { tasks: { ${task}: { exec: { command: 'true' } } } }\n`,
    })
    const dist = { outputs: ['dist/**'] }
    const after = { ...dist, dependsOn: ['build'] }
    for (const t of [after, dist]) {
      const r = await lock(turboRepo({ build: dist, t1: t, t2: t }, own('lib', 'build')))
      expect(r.code).toBe(1)
      expect(r.out).toContain('lib#t1 and lib#t2 both write dist/**\n')
      expect(r.out).not.toContain('lib#t2 and lib#t1')
      expect(r.out).not.toContain('lib#build and')
    }
    await rm(root, { recursive: true, force: true })
    const scripts = { gen: 'gen' }
    const r = await lock(
      turboRepo(
        { gen: { outputs: ['$TURBO_ROOT$/gen/**'] } },
        {
          'package.json': { name: 'r', private: true, workspaces: ['app', 'lib', 'web'] },
          'app/package.json': { name: 'app', scripts },
          'web/package.json': { name: 'web', scripts },
          ...own('app', 'gen'),
        },
        scripts,
      ),
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('lib#gen and web#gen both write $TURBO_ROOT$/gen/**\n')
  }, 60_000)

  it('CONTROL: a tree one task takes back with its own `!` is not shared', async () => {
    const r = await lock(
      turboRepo({
        codegen: { outputs: ['dist/gen/**'] },
        build: { dependsOn: ['codegen'], outputs: ['dist/**', '!dist/gen/**'] },
        rootgen: { outputs: ['$TURBO_ROOT$/out/gen/**'] },
        rootbuild: { outputs: ['$TURBO_ROOT$/out/**', '!$TURBO_ROOT$/out/gen/**'] },
      }),
    )
    expect([r.code, r.out.includes('both write')]).toEqual([0, false])
  }, 30_000)

  it('CONTROL: outputs a `!` tells apart stay cached, both', async () => {
    const r = await lock(
      turboRepo({
        styles: { outputs: ['dist/index.css'] },
        components: { outputs: ['dist/**', '!dist/**/*.css'] },
      }),
    )
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('runs uncached')
    expect(r.held).not.toBeNull()
  }, 30_000)
})
