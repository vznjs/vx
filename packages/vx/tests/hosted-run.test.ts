// A run another machine leads (`hostRun`), and what the machine that leads it
// makes of a task run there (`ExecuteResult.settled`): two checkouts of one
// repository over one store, as two machines with a remote cache are.

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { ExecuteRequest, ExecuteResult } from '../src/exec/index.js'
import type { TaskOutcome } from '../src/graph/index.js'
import {
  type CoreRunOptions,
  type HostedRun,
  hostRun,
  type OtherFacts,
  type RanHere,
} from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { lock, run } from './helpers/orchestrator.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

/** The machine that leads, the one that runs, and their store. */
let lead: string
let there: string
let store: string
const before = { cacheDir: process.env['VX_CACHE_DIR'] }
const shared = globalThis as unknown as {
  vxHostedTest?: (req: ExecuteRequest) => Promise<ExecuteResult>
}

/** Every task goes to the test's own function if it set one, as to machines that judge what they ran. */
const WORKSPACE = localWorkspaceSource([
  pluginSource(
    'org/there',
    `{ executor: () => globalThis.vxHostedTest === undefined ? undefined :
      ({ name: 'there', capabilities: { settles: true }, execute: (req) => globalThis.vxHostedTest(req) }) }`,
  ),
])

beforeEach(async () => {
  store = await mkdtemp(path.join(os.tmpdir(), 'vx-hosted-store-'))
  process.env['VX_CACHE_DIR'] = store
  lead = await makeWorkspace({ prefix: 'vx-hosted-', git: false })
  there = `${lead}-there`
})
afterEach(async () => {
  delete shared.vxHostedTest
  if (before.cacheDir === undefined) delete process.env['VX_CACHE_DIR']
  else process.env['VX_CACHE_DIR'] = before.cacheDir
  for (const dir of [lead, there, store]) await rm(dir, { recursive: true, force: true })
})

/** Both checkouts, of project `p` with `tasks` (each its source in the config). */
async function checkouts(tasks: Record<string, string>, files: Record<string, string> = {}) {
  await writeFile(path.join(lead, '.vx/workspace.mjs'), WORKSPACE)
  await writeFile(path.join(lead, '.gitignore'), 'dist\n')
  const src = Object.entries(tasks).map(([name, source]) => `'${name}': ${source}`)
  await addProject(lead, 'p', {
    config: `export default { tasks: { ${src.join(', ')} } }`,
    files: { 'src/a': 'a', ...files },
  })
  await lock(lead)
  gitInitCommit(lead)
  git(path.dirname(lead), 'clone', '-q', lead, there)
}
const task = (command: string, rest = ''): string =>
  `{ exec: { command: ${JSON.stringify(command)} }, ${rest} }`
/** Where a machine keeps what is not saved under its key. */
const RUN_KEY = 'a'.repeat(32)
const CACHED = `inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`
const at = (root: string, f: string) => path.join(root, 'packages/p', f)

const quiet: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

/** `serve` over the checkout that runs, for a run of `tasks`. */
async function host<T>(tasks: string[], serve: (run: HostedRun) => Promise<T>): Promise<T> {
  let said: T | undefined
  await hostRun({
    cwd: there,
    tasks: tasks.map((t) => `p#${t}`),
    env: { env: {}, root: lead, here: there },
    salt: 'salt',
    facts: () => ({ refs: [], lent: {} }),
    log: quiet,
    serve: async (r) => void (said = await serve(r)),
  })
  return said as T
}
const ran = (r: RanHere | OtherFacts): RanHere => {
  if (!('settled' in r)) throw new Error(`not run: its key is ${r.key}`)
  return r
}
const text = (r: RanHere): string => r.output.map((c) => c.text).join('')

/** A run of `t` on the machine that leads, its tasks run by `execute`. */
async function leadRun(
  t: string,
  execute: (req: ExecuteRequest) => Promise<ExecuteResult>,
  more: Partial<CoreRunOptions> = {},
): Promise<{ one: TaskOutcome; said: string }> {
  shared.vxHostedTest = execute
  const lines: string[] = []
  const log: Logger = {
    ...quiet,
    status: (m) => void lines.push(m),
    taskStderr: (_n, m) => void lines.push(m),
  }
  const r = await run({ cwd: lead, tasks: [t], ...more, log, handleSignals: false })
  return { one: r.outcomes.find((o) => o.node.id === `p#${t}`)!, said: lines.join('') }
}
/** What an executor hands back for `r`. */
const handed = (r: RanHere): ExecuteResult => ({
  exitCode: r.settled.facts['status'] === 'success' ? 0 : 1,
  durationMs: 1,
  stdout: '',
  stderr: '',
  violations: [],
  settled: r.settled,
})

it('a task runs there as it would here, and its files come home as a hit’s', async () => {
  await checkouts({ build: task('mkdir -p dist && cat src/a > dist/a && pwd', CACHED) })
  const built = ran(await host(['build'], (r) => r.run('p#build')))
  expect(built.saved).toBe(true)
  expect(built.settled.entry).toBe(built.key!)
  expect(text(built).trim()).toBe(path.dirname(at(there, 'x')))

  // Reads off: the one store would answer before the executor is asked.
  const { one } = await leadRun('build', async () => handed(built), { cacheFlags: { force: true } })
  expect(one.status).toBe('success')
  expect(one.hash).toBe(built.key!)
  expect(await readFile(at(lead, 'dist/a'), 'utf8')).toBe('a')
})

it('a key that differs there stops the task before its command, and says what it was taken from', async () => {
  await checkouts({ build: task('touch ran && mkdir -p dist', CACHED) })
  const r = await host(['build'], (h) => h.run('p#build', { key: 'another' }))
  expect('settled' in r).toBe(false)
  const { key, facts } = r as OtherFacts
  expect(key).not.toBe('another')
  expect(facts.map((f) => f.name)).toContain('packages/p/src/a')
  expect(existsSync(at(there, 'ran'))).toBe(false)
})

it('a task whose dependency’s outcome never came is not run', async () => {
  await checkouts({
    gen: task('mkdir -p dist', "outputs: { files: ['dist/**'] }"),
    use: task('touch ran', "dependsOn: ['gen']"),
  })
  await expect(host(['use'], (r) => r.run('p#use'))).rejects.toThrow(
    'p#use was sent without the outcome of p#gen',
  )
  await expect(host(['use'], (r) => r.run('p#no'))).rejects.toThrow(
    'p#no is no task of this checkout',
  )
})

it('a dependency built elsewhere lies there as a hit, and one no cache holds is said', async () => {
  await checkouts({
    gen: task('mkdir -p dist && echo made > dist/a', CACHED),
    use: task('cat dist/a', "dependsOn: ['gen']"),
  })
  const made = ran(await host(['gen'], (r) => r.run('p#gen')))
  await rm(at(there, 'dist'), { recursive: true })
  const [none, laid, used] = await host(
    ['use'],
    async (r) =>
      [
        await r.ended('p#gen', { key: made.key!, entry: 'f'.repeat(made.key!.length) }),
        await r.ended('p#gen', { key: made.key!, entry: made.key! }),
        ran(await r.run('p#use')),
      ] as const,
  )
  expect([none, laid]).toEqual([false, true])
  expect(text(used)).toBe('made\n')
})

it('a failed try leaves the outputs as it found them where it may run again', async () => {
  await checkouts({
    build: task(
      'echo half > dist/a && exit 3',
      `${CACHED.replace("'dist/**'] }", "'dist/**'], clean: false }")}`,
    ),
  })
  const fail = async (again: boolean) => {
    await rm(at(there, 'dist'), { recursive: true, force: true })
    await Bun.write(at(there, 'dist/a'), 'old')
    const r = ran(await host(['build'], (h) => h.run('p#build', { again })))
    expect([r.settled.facts['status'], r.saved]).toEqual(['failed', false])
    return readFile(at(there, 'dist/a'), 'utf8')
  }
  expect(await fail(true)).toBe('old')
  expect(await fail(false)).toBe('half\n')
})

it('a failed try that made its output folder a link is a failure of the task, and its next one is too', async () => {
  await checkouts({
    build: task('rm -rf dist && mkdir -p made && ln -s made dist && exit 3', CACHED),
  })
  await Bun.write(at(there, 'dist/a'), 'old')
  await host(['build'], async (h) => {
    const one = ran(await h.run('p#build', { again: true }))
    expect([one.settled.facts['status'], one.settled.facts['exitCode']]).toEqual(['failed', 3])
    const two = ran(await h.run('p#build', { again: true }))
    expect(two.settled.facts['status']).toBe('failed')
    expect(text(two)).toContain('is a symbolic link to')
  })
})

it('a new file put in its output folder here while it ran there stays', async () => {
  await checkouts({ build: task('mkdir -p dist && cp src/a dist/a', CACHED) })
  const built = ran(await host(['build'], (r) => r.run('p#build')))
  await leadRun(
    'build',
    async () => {
      await Bun.write(at(lead, 'dist/note'), 'mine')
      return handed(built)
    },
    { cacheFlags: { force: true } },
  )
  expect(await readFile(at(lead, 'dist/a'), 'utf8')).toBe('a')
  expect(await readFile(at(lead, 'dist/note'), 'utf8')).toBe('mine')
})

it('reads the remote its files come through, whatever the policy there says', async () => {
  await checkouts({ build: task('true', CACHED), use: task('true', `dependsOn: ['build']`) })
  const asked: string[] = []
  const remote = globalThis as unknown as { vxHostedAsked?: string[] }
  remote.vxHostedAsked = asked
  await writeFile(
    path.join(there, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [
        pluginSource(
          'org/remote',
          `{ cache: () => ({ has: async () => false, put: async () => {},
            get: async (key) => (globalThis.vxHostedAsked.push(key), null) }) }`,
        ),
      ],
      '',
      undefined,
      `cache: { policy: 'local:rw,remote:' }`,
    ),
  )
  try {
    await host(['use'], (r) => r.ended('p#build', { key: RUN_KEY, entry: RUN_KEY }))
  } finally {
    delete remote.vxHostedAsked
  }
  expect(asked).toContain(RUN_KEY)
})

it('a failed task’s files come home, and the next build starts without them', async () => {
  await checkouts({ build: task('mkdir -p dist && echo half > dist/half && exit 3', CACHED) })
  const r = await host(['build'], async (h) => {
    const one = ran(await h.run('p#build'))
    await h.keep('p#build', RUN_KEY, one, true)
    return { ...one, settled: { ...one.settled, entry: RUN_KEY } }
  })
  const { one } = await leadRun('build', async () => handed(r))
  expect([one.status, one.exitCode]).toEqual(['failed', 1])
  expect(await readFile(at(lead, 'dist/half'), 'utf8')).toBe('half\n')
  // Its key holds no entry: a failure is never a hit.
  let ranAgain = false
  await leadRun('build', async () => {
    ranAgain = true
    return handed(r)
  })
  expect(ranAgain).toBe(true)
})

it('a committed output its command removed there goes here too', async () => {
  await checkouts(
    {
      gen: task(
        'rm -r gen/old && echo new > gen/new',
        "outputs: { files: ['gen/**'], clean: false }",
      ),
    },
    { 'gen/old/f': 'f', 'gen/new': 'old' },
  )
  const r = await host(['gen'], async (h) => {
    const one = ran(await h.run('p#gen'))
    await h.keep('p#gen', RUN_KEY, one, true)
    return { ...one, settled: { ...one.settled, entry: RUN_KEY } }
  })
  expect(r.settled.gone).toEqual(['packages/p/gen/old/f', 'packages/p/gen/old'])
  const { one, said } = await leadRun('gen', async () => handed(r))
  expect(one.status).toBe('success')
  expect(said).not.toContain('[vx]')
  expect(existsSync(at(lead, 'gen/old'))).toBe(false)
  expect(await readFile(at(lead, 'gen/new'), 'utf8')).toBe('new\n')
})

it('what an uncached task below a cached one leaves undeclared is told', async () => {
  await checkouts({
    gen: task('echo b > src/a && echo n > extra'),
    use: task('mkdir -p dist', `dependsOn: ['gen'], ${CACHED}`),
  })
  const r = ran(await host(['use'], (h) => h.run('p#gen')))
  expect([...r.settled.changed!].sort()).toEqual(['packages/p/extra', 'packages/p/src/a'])
})

it('a committed file another task’s entry removed there is not told as an uncached one’s', async () => {
  await checkouts(
    {
      old: task(
        'rm gen/f && echo n > gen/g',
        "inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'], clean: false }, cache: true",
      ),
      gen: task('true', "dependsOn: ['old']"),
      use: task('mkdir -p dist', `dependsOn: ['gen'], ${CACHED}`),
    },
    { 'gen/f': 'f', 'gen/g': 'g' },
  )
  const r = ran(
    await host(['use'], async (h) => {
      const one = ran(await h.run('p#old'))
      expect(one.settled.gone).toContain('packages/p/gen/f')
      return h.run('p#gen')
    }),
  )
  expect(r.settled.changed).toBeUndefined()
})

it('a task its executor says nothing settled of failed, and nothing here is saved', async () => {
  await checkouts({ build: task('true', CACHED) })
  const { one } = await leadRun('build', async () => ({
    exitCode: 0,
    durationMs: 1,
    stdout: '',
    stderr: '',
    violations: [],
  }))
  expect(one.status).toBe('failed')
  expect(one.cache?.saved).toBeUndefined()
})

it('an entry no cache here holds fails the task, naming it', async () => {
  await checkouts({ build: task('true', CACHED) })
  const { one, said } = await leadRun('build', async (req) => ({
    ...handed({ settled: { facts: { status: 'success' } }, saved: true, output: [] }),
    settled: { facts: { status: 'success', cache: { saved: true } }, entry: req.cacheKey! },
  }))
  expect(one.status).toBe('failed')
  expect(said).toContain('no cache this machine reads gave its entry')
})
