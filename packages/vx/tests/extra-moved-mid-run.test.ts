// A file a claimed lockfile names but does not pin (a patch) edited and
// installed while a run builds: the lockfile's bytes stay as they were, so
// the end check of the claimed files saw nothing, and the entry built
// against the new patch stood under the old patch's key. Once the patch
// went back, every hit replayed it.
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { RunSummary } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { FingerprintWatch } from '../src/orchestrator/fingerprint-watch.js'
import { declaredOutputs, hashExtra } from '../src/orchestrator/lockfile-claim.js'
import { lock, run } from './helpers/orchestrator.js'
import { CORE_INDEX, localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { BIN } from './helpers/vx.js'

const TIMEOUT = 30_000
let root: string
let app: string
let status: string[]

const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-extra-moved-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true }))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nwaiting\ngo\n')
  app = path.join(root, 'packages', 'a')
  await mkdir(app, { recursive: true })
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }))
  // The patch stands for what the install applied: the command reads it.
  await writeFile(
    path.join(app, 'vx.config.mjs'),
    `export default { tasks: { build: {
      exec: { command: 'touch ../../waiting; while [ ! -f ../../go ]; do sleep 0.02; done; mkdir -p dist && cat ../../patches/p.patch > dist/out.txt' },
      inputs: { files: ['package.json'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
  )
  const prelude = `import { lockfileClaim } from ${JSON.stringify(CORE_INDEX)}
const claim = lockfileClaim({
  file: 'deps.lock',
  version: 1,
  extraFiles: (text) => text.split('\\n').filter((l) => l.startsWith('extra:')).map((l) => l.slice(6)),
  digest: (text) => new Map(text.split('\\n').filter((l) => l.includes('=')).map((l) => l.split('='))),
})
`
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [pluginSource('org/claim', '{ fingerprint: claim.fingerprint, key: claim.key }')],
      prelude,
    ),
  )
  await writeFile(path.join(root, 'deps.lock'), 'packages/a=a1\nextra:patches/p.patch\n')
  await mkdir(path.join(root, 'patches'))
  await writeFile(path.join(root, 'patches', 'p.patch'), 'one')
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  await lock(root)
  status = []
})
afterEach(() => rm(root, { recursive: true, force: true }))

/** A run of `a#build` with `during` done while its command waits. */
async function build(during?: () => Promise<void>): Promise<RunSummary> {
  status = []
  await rm(path.join(root, 'waiting'), { force: true })
  await rm(path.join(root, 'go'), { force: true })
  const r = run({ cwd: root, tasks: ['a#build'], log: logger })
  if (during !== undefined) {
    while (!(await stat(path.join(root, 'waiting')).catch(() => undefined))) await Bun.sleep(10)
    await during()
  }
  await writeFile(path.join(root, 'go'), '')
  const s = await r
  expect(s.ok).toBe(true)
  return s
}

const out = () => readFile(path.join(app, 'dist', 'out.txt'), 'utf8')
const statusOf = (r: RunSummary): string | undefined =>
  r.outcomes.find((o) => o.node.id === 'a#build')?.status

it(
  'a patch edited during the run drops the entry: the run after it goes back builds the old one',
  async () => {
    await build(() => writeFile(path.join(root, 'patches', 'p.patch'), 'two'))
    expect(await out()).toBe('two')
    expect(status.filter((l) => l.includes('p.patch'))).toEqual([
      '[vx] `patches/p.patch` changed during the run, which a plugin puts into every key — the results stand, but the 1 entries this run saved are dropped: their keys do not name the install they were built against',
    ])
    await writeFile(path.join(root, 'patches', 'p.patch'), 'one')
    const r = await build()
    expect(statusOf(r)).toBe('success')
    expect(await out()).toBe('one')
  },
  TIMEOUT,
)

it(
  'control: with no edit, the next run hits',
  async () => {
    await build()
    const r = await build()
    expect(statusOf(r)).toBe('cache-hit')
    expect(await out()).toBe('one')
    expect(status.filter((l) => l.includes('p.patch'))).toEqual([])
  },
  TIMEOUT,
)

// An install that ends as the run starts: written within the stamp's grain of
// the read, it dropped every entry of a loaded machine's run.
it('a patch written just before the run read it did not move', async () => {
  const rel = 'patches/p.patch'
  const { ctimeMs } = await stat(path.join(root, rel))
  const extras = new Map([[rel, await hashExtra(root, rel)]])
  const readAt = (at: number) => new FingerprintWatch(root, ['deps.lock'], new Map(), at, extras)
  expect(await readAt(ctimeMs + 20).movedExtras()).toBeUndefined()
  expect(await readAt(ctimeMs - 1).movedExtras()).toEqual([rel])
})

// Another branch installed while the run goes. The look a second after each save
// took the lockfile for one a task wrote, and the run's end dropped nothing.
it("a lockfile another branch brought, seen while the run goes, is still the end look's to find", async () => {
  const file = path.join(root, 'deps.lock')
  const bytes = await readFile(file)
  const watch = () =>
    new FingerprintWatch(root, ['deps.lock'], new Map([['deps.lock', bytes]]), Date.now())
  const stayed = watch()
  await writeFile(file, 'packages/a=a2\n')
  expect(await stayed.holds()).toBe(false)
  expect(stayed.moved()).toBeUndefined()
  expect(stayed.movedOutside()).toEqual(['deps.lock'])
  // And back again by the time of that look.
  const back = watch()
  await Bun.sleep(20)
  await writeFile(file, bytes)
  back.switched = true
  expect(await back.holds()).toBe(false)
  back.switched = false
  expect(await back.holds()).toBe(true)
})

it.each([true, false])(
  'a look forgets no write a task makes meanwhile, a patch moved: %p',
  async (patched) => {
    const lockfile = path.join(root, 'deps.lock')
    const read = new Map([['deps.lock', new Uint8Array(await readFile(lockfile))]])
    const extras = new Map([['patches/p.patch', 'another']])
    // Written just now, so the look finds it moved too, once it has read it.
    if (patched) await writeFile(path.join(root, 'patches', 'p.patch'), 'two')
    // The next millisecond: `Date.now()` cuts its fraction, and a patch dated
    // after it needs no read, so the look was over before the write below.
    const watch = new FingerprintWatch(root, ['deps.lock'], read, Date.now() + 1, extras)
    const look = watch.holds()
    writeFileSync(lockfile, 'packages/a=a2\n')
    watch.wrote()
    expect(watch.moved()).toEqual(['deps.lock'])
    expect(await look).toBe(false)
    expect(watch.moved()).toEqual(['deps.lock'])
  },
)

// `"wasm": "file:../../crates/wasm/pkg"`, a folder a task builds: its files
// moved the hash every key folds, so each CI job dropped all it had saved.
it(
  'a dependency folder a task builds is keyed by its builder, not by its bytes',
  async () => {
    // A claim that folds the bytes of its extra files, as a lockfile plugin's does.
    const ws = path.join(root, '.vx/workspace.mjs')
    const folding = (await readFile(ws, 'utf8')).replace(
      "digest: (text) => new Map(text.split('\\n').filter((l) => l.includes('=')).map((l) => l.split('=')))",
      "digest: (text, files) => new Map([['packages/a', JSON.stringify([...files])]])",
    )
    expect(folding).toContain('[...files]')
    await writeFile(ws, folding)
    const wasm = path.join(root, 'packages', 'wasm')
    await mkdir(path.join(wasm, 'src'), { recursive: true })
    await writeFile(path.join(wasm, 'src/x'), '1')
    await writeFile(path.join(wasm, 'package.json'), JSON.stringify({ name: 'wasm' }))
    await writeFile(
      path.join(wasm, 'vx.config.mjs'),
      `export default { tasks: { build: { cache: true,
        exec: { command: 'mkdir -p pkg/deep && cp src/x pkg/deep/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['pkg/**'] } } } }\n`,
    )
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: { build: { cache: true, dependsOn: ['wasm#build'],
        exec: { command: 'mkdir -p dist && cat ../wasm/pkg/deep/o ../../vendor/own > dist/out.txt' },
        inputs: { files: ['package.json'] }, outputs: { files: ['dist/**'] } } } }\n`,
    )
    // Named through a link too, as Yarn 1 names a `file:` package.
    await mkdir(path.join(root, 'vendor'))
    await writeFile(path.join(root, 'vendor/own'), 'v1')
    await symlink('../packages/wasm', path.join(root, 'vendor/wasm'))
    await writeFile(
      path.join(root, 'deps.lock'),
      'packages/a=a1\nextra:packages/wasm/pkg\nextra:vendor\n',
    )
    await lock(root)
    const recorded = await readFile(path.join(root, '.vx/dependencies.lock'), 'utf8')
    const both = async () => {
      status = []
      const r = await run({ cwd: root, tasks: ['a#build'], log: logger })
      expect(status.filter((l) => l.includes('changed during the run'))).toEqual([])
      return r.outcomes.map((o) => o.status)
    }
    expect(await both()).toEqual(['success', 'success'])
    // The folder there, then gone: the same keys, and the same record.
    expect(await both()).toEqual(['cache-hit', 'cache-hit'])
    await lock(root)
    expect(await readFile(path.join(root, '.vx/dependencies.lock'), 'utf8')).toBe(recorded)
    await rm(path.join(wasm, 'pkg'), { recursive: true })
    expect(await both()).toEqual(['cache-hit', 'cache-hit'])
    // CONTROL: a file no task builds still moves the key.
    await writeFile(path.join(root, 'vendor/own'), 'v2')
    expect(await both()).toEqual(['cache-hit', 'success'])
    expect(await out()).toBe('1v2')
  },
  TIMEOUT,
)

/** `packages/lib`, a folder the lockfile names whose one task declares `outputs`, and `a#build` over it. */
async function overLib(outputs: string, make: string, web: string): Promise<void> {
  const ws = path.join(root, '.vx/workspace.mjs')
  await writeFile(
    ws,
    (await readFile(ws, 'utf8')).replace(
      "digest: (text) => new Map(text.split('\\n').filter((l) => l.includes('=')).map((l) => l.split('=')))",
      "digest: (text, files) => new Map([['packages/a', JSON.stringify([...files])], ['packages/lib', '']])",
    ),
  )
  const lib = path.join(root, 'packages', 'lib')
  await mkdir(path.join(lib, 'src'), { recursive: true })
  await writeFile(path.join(lib, 'src/x'), '1')
  await writeFile(path.join(lib, 'package.json'), JSON.stringify({ name: 'lib' }))
  await writeFile(
    path.join(lib, 'vx.config.mjs'),
    `export default { tasks: { make: { ${make}
      inputs: { files: ['in'] },
      outputs: { files: ${outputs}, clean: false } } } }\n`,
  )
  await writeFile(
    path.join(app, 'vx.config.mjs'),
    `export default { tasks: { build: { cache: true, ${web}
      exec: { command: 'mkdir -p dist && cat ../lib/src/x ../lib/made > dist/out.txt; true' },
      outputs: { files: ['dist/**'] } } } }\n`,
  )
  await writeFile(path.join(root, 'deps.lock'), 'packages/a=a1\nextra:packages/lib\n')
  await lock(root)
}
const statuses = async (tasks: string[]) => {
  status = []
  const r = await run({ cwd: root, tasks, log: logger })
  return Object.fromEntries(r.outcomes.map((o) => [o.node.id, o.status]))
}

// A formatter's outputs are the sources: with them out of every key, the app
// replayed the library as it was before the edit.
for (const [name, web] of [
  ['names no task of it', "inputs: { files: ['package.json'] },"],
  [
    'keeps it out of its key',
    "dependsOn: ['lib#make'], inputs: { files: ['package.json'], tasks: [] },",
  ],
])
  it(
    `a folder's file its own task declares still keys a task that ${name}`,
    async () => {
      await overLib("['src/**']", "cache: false, exec: { command: 'true' },", web!)
      await statuses(['a#build'])
      expect((await statuses(['a#build']))['a#build']).toBe('cache-hit')
      await writeFile(path.join(root, 'packages/lib/src/x'), '2')
      expect((await statuses(['a#build']))['a#build']).toBe('success')
      expect(await out()).toStartWith('2')
      expect((await statuses(['a#build']))['a#build']).toBe('cache-hit')
    },
    TIMEOUT,
  )

// In a longer run the look a second after each save kept the entry.
it.each([
  ['a short run', '0'],
  ['a run that goes on after both', '3'],
])(
  'a folder built in the run drops only what read it without depending on its builder: %s',
  async (_, more) => {
    await overLib(
      "['made']",
      "cache: true, exec: { command: 'cat src/x > made' },",
      "inputs: { files: ['package.json'] },",
    )
    const file = path.join(app, 'vx.config.mjs')
    const config = await readFile(file, 'utf8')
    await writeFile(
      file,
      config.replace('tasks: {', `tasks: { more: { exec: { command: 'sleep ${more}' } },`),
    )
    await lock(root)
    const all = ['a#build', 'lib#make', 'a#more']
    const says = () => status.filter((l) => l.includes('dropped'))
    expect(await statuses(all)).toEqual({
      'a#build': 'success',
      'lib#make': 'success',
      'a#more': 'success',
    })
    expect(says()).toEqual([
      '[vx] a dependency folder another task builds changed during the run — the results stand, but the entries of a#build are dropped: their keys do not name the files they were built against',
    ])
    expect(await statuses(all)).toEqual({
      'a#build': 'success',
      'lib#make': 'cache-hit',
      'a#more': 'success',
    })
    expect(await out()).toBe('11')
    expect(await statuses(all)).toEqual({
      'a#build': 'cache-hit',
      'lib#make': 'cache-hit',
      'a#more': 'success',
    })
  },
  TIMEOUT,
)

it(
  'a package with no config holds its own files where `vx lock` records them, as in a run',
  async () => {
    const ws = path.join(root, '.vx/workspace.mjs')
    const text = await readFile(ws, 'utf8')
    await writeFile(
      ws,
      text.replace(
        "digest: (text) => new Map(text.split('\\n').filter((l) => l.includes('=')).map((l) => l.split('=')))",
        "digest: (text, files) => new Map([['packages/a', JSON.stringify([...files])]])",
      ),
    )
    // `outer`'s glob reads as if it wrote in `packages/a/in`, a project of its own.
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages: ["packages/*", "packages/a/in"]\n',
    )
    const nested = path.join(app, 'in')
    await mkdir(path.join(nested, 'dist'), { recursive: true })
    await writeFile(path.join(nested, 'package.json'), JSON.stringify({ name: 'in' }))
    await writeFile(path.join(nested, 'dist/o'), 'one')
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'x' }, inputs: { files: ['package.json'] },
        outputs: { files: ['**/dist/**'] }, cache: true } } }\n`,
    )
    await writeFile(path.join(root, 'deps.lock'), 'packages/a=a1\nextra:packages/a/in\n')
    const recorded = async () => {
      await lock(root)
      return readFile(path.join(root, '.vx/dependencies.lock'), 'utf8')
    }
    const before = await recorded()
    await writeFile(path.join(nested, 'dist/o'), 'two')
    expect(await recorded()).not.toBe(before)
  },
  TIMEOUT,
)

it('a declared output is told by its nearest project and its real place', async () => {
  const at = (rel: string) => path.join(root, rel)
  const tasks = (outputs: { files?: string[]; workspaceFiles?: string[] }) => ({
    tasks: { t: { exec: { command: 'x' }, outputs: { files: [], ...outputs } } },
  })
  const declared = await declaredOutputs(root, [
    [root, 'ws', tasks({ files: ['**/gen/**'], workspaceFiles: ['shared/**', '!shared/keep'] })],
    [at('p'), 'p', tasks({ files: ['dist/**', '!dist/src/**'] })],
    [at('p/in'), 'in', undefined],
  ])
  const real = await realpath(root)
  const told = (rel: string) => declared(path.join(real, rel))
  expect(['p/dist/o', 'p/dist/a/b', 'x/gen/o', 'shared/a'].map(told)).toEqual([
    ['p#t'],
    ['p#t'],
    ['ws#t'],
    ['ws#t'],
  ])
  expect(['p/dist/src/o', 'p/src/o', 'p/in/dist/o', 'p/gen/o', 'shared/keep'].map(told)).toEqual(
    Array(5).fill([]),
  )
  expect(declared('/elsewhere/dist/o')).toEqual([])
})
// Another branch checked out and installed, then this one again: the bytes are
// the first ones at the end, and the build read the other branch's packages.
it(
  'a lockfile put back by a switch of branch drops the entry, an install that rewrites it as it was does not',
  async () => {
    const git = (...args: string[]): void => {
      const cmd = ['git', '-c', 'user.name=x', '-c', 'user.email=x@x.x', ...args]
      expect(Bun.spawnSync({ cmd, cwd: root }).exitCode).toBe(0)
    }
    const file = path.join(root, 'deps.lock')
    const mine = await readFile(file, 'utf8')
    git('add', '-A')
    git('commit', '-qm', 'one')
    git('checkout', '-qb', 'other')
    await writeFile(file, mine.replace('a1', 'a2'))
    git('commit', '-qam', 'two')
    git('checkout', '-q', '-')
    await Bun.sleep(1100)
    const dropped = (): boolean => status.some((l) => l.includes('changed during the run'))
    await build(async () => {
      await Bun.sleep(20)
      git('checkout', '-q', 'other')
      git('checkout', '-q', '-')
    })
    expect(dropped()).toBe(true)
    await rm(path.join(app, 'dist'), { recursive: true })
    await build(async () => {
      await Bun.sleep(20)
      await writeFile(file, mine)
    })
    expect(dropped()).toBe(false)
  },
  TIMEOUT,
)

// A run that goes on for a second after a save looks at it then, and the look
// at the end takes what that one passed as settled.
describe('in a run that goes on', () => {
  const file = (): string => path.join(root, 'deps.lock')
  const git = (...args: string[]): void => {
    const cmd = ['git', '-c', 'user.name=x', '-c', 'user.email=x@x.x', ...args]
    expect(Bun.spawnSync({ cmd, cwd: root }).exitCode).toBe(0)
  }
  /** `b#slow` keeps the run going until `stay` is gone. */
  const slow = async (): Promise<void> => {
    const b = path.join(root, 'packages', 'b')
    await mkdir(b)
    await writeFile(path.join(b, 'package.json'), JSON.stringify({ name: 'b' }))
    await writeFile(
      path.join(b, 'vx.config.mjs'),
      `export default { tasks: { slow: { cache: true, inputs: { files: ['package.json'] }, outputs: { files: [] },
        exec: { command: 'while [ -f ../../stay ]; do sleep 0.02; done' } } } }\n`,
    )
    await writeFile(path.join(root, 'stay'), '')
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nmade\nwaiting\ngo\nstay\n')
    await lock(root)
  }
  /** `main` checked out, and `other` with another lockfile. */
  const branches = async (): Promise<void> => {
    git('add', '-A')
    git('commit', '-qm', 'one')
    git('checkout', '-qb', 'other')
    await writeFile(file(), (await readFile(file(), 'utf8')).replace('a1', 'a2'))
    git('commit', '-qam', 'two')
    git('checkout', '-q', '-')
    await Bun.sleep(1100)
  }
  const waiting = async (): Promise<void> => {
    while (!(await stat(path.join(root, 'waiting')).catch(() => undefined))) await Bun.sleep(10)
    await Bun.sleep(20)
  }
  const dropped = () => status.filter((l) => l.includes('dropped'))

  for (const [name, during] of [
    ['a lockfile another install changed', () => writeFile(file(), 'packages/a=a2\n')],
    [
      'a lockfile put back by a switch of branch',
      async () => {
        git('checkout', '-q', 'other')
        git('checkout', '-q', '-')
      },
    ],
  ] as const)
    it(
      `${name} drops what was saved before`,
      async () => {
        await slow()
        await branches()
        const r = statuses(['a#build', 'b#slow'])
        await waiting()
        await during()
        await writeFile(path.join(root, 'go'), '')
        await Bun.sleep(2_500)
        await rm(path.join(root, 'stay'))
        await r
        expect(dropped()).toEqual([
          '[vx] `deps.lock` changed during the run, which a plugin puts into every key — the results stand, but the 2 entries this run saved are dropped: their keys do not name the install they were built against',
        ])
        git('checkout', '-q', '.')
        expect((await statuses(['a#build']))['a#build']).toBe('success')
      },
      TIMEOUT,
    )

  it(
    'a folder built in the run drops what read it without depending on its builder',
    async () => {
      await overLib(
        "['made']",
        "cache: true, exec: { command: 'cat src/x > made' },",
        "inputs: { files: ['package.json'] },",
      )
      await slow()
      const r = statuses(['a#build', 'lib#make', 'b#slow'])
      await Bun.sleep(2_500)
      await rm(path.join(root, 'stay'))
      await r
      expect(dropped()).toEqual([
        '[vx] a dependency folder another task builds changed during the run — the results stand, but the entries of a#build are dropped: their keys do not name the files they were built against',
      ])
    },
    TIMEOUT,
  )

  // Killed before its looks: the next run judges the save in its stead.
  for (const [name, switched, want] of [
    ['what was saved while another branch was installed', true, 'success'],
    ['control: nothing, with no switch', false, 'cache-hit'],
  ] as const)
    it(
      `a killed run leaves the next one no hit on ${name}`,
      async () => {
        await slow()
        await branches()
        const proc = Bun.spawn([process.execPath, BIN, 'run', 'a#build', 'b#slow'], {
          cwd: root,
          env: { ...process.env, VX_CACHE_DIR: path.join(root, '.vx', 'cache') },
          stdout: 'ignore',
          stderr: 'ignore',
        })
        await waiting()
        if (switched) {
          git('checkout', '-q', 'other')
          git('checkout', '-q', '-')
        }
        await writeFile(path.join(root, 'go'), '')
        while (!(await out().catch(() => ''))) await Bun.sleep(5)
        await Bun.sleep(600)
        proc.kill('SIGKILL')
        await proc.exited
        await rm(path.join(root, 'stay'))
        await Bun.sleep(300)
        expect((await statuses(['a#build']))['a#build']).toBe(want)
      },
      TIMEOUT,
    )
})
