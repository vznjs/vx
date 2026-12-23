// A file a claimed lockfile names but does not pin (a patch) edited and
// installed while a run builds: the lockfile's bytes stay as they were, so
// the end check of the claimed files saw nothing, and the entry built
// against the new patch stood under the old patch's key. Once the patch
// went back, every hit replayed it.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { RunSummary } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { FingerprintWatch } from '../src/orchestrator/fingerprint-watch.js'
import { hashExtra } from '../src/orchestrator/lockfile-claim.js'
import { lock, run } from './helpers/orchestrator.js'
import { CORE_INDEX, localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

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
