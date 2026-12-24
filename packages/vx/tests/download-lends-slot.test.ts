// A task waiting for its download held its place, so with as many downloads
// as places nothing was built until one ended: the processor stood idle.

import { existsSync } from 'node:fs'
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const quiet: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
let root: string
let logFile: string
const store = new Map<string, Uint8Array>()
/** Waited out before a download answers. */
let slow: () => Promise<void> = async () => {}
/** Waited out before `has` answers. */
let asked: () => Promise<void> = async () => {}
const layer: RemoteCacheLayer = {
  async has(hash) {
    await asked()
    return store.has(hash) ? {} : null
  },
  async get(hash) {
    const bytes = store.get(hash)
    if (bytes === undefined) return null
    await slow()
    return { body: new Blob([bytes.slice()]), durationMs: 60_000 }
  },
  async put(hash, body) {
    store.set(hash, await body.bytes())
  },
}

beforeEach(async () => {
  store.clear()
  slow = async () => {}
  asked = async () => {}
  root = await makeWorkspace({ prefix: 'vx-lends-' })
  logFile = path.join(root, 'ran.log')
  for (const name of ['a', 'b', 'own1', 'own2'])
    await addProject(root, name, {
      config: `export default { tasks: { build: {
        exec: { command: 'echo +${name} >> ${logFile}; sleep 0.1; mkdir -p dist; cat src/a > dist/o; echo -${name} >> ${logFile}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/a': '1\n' },
    })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const go = (signal?: AbortSignal, downloadConcurrency?: number) =>
  run({
    cwd: root,
    tasks: ['build'],
    log: quiet,
    concurrency: 1,
    remoteCache: layer,
    ...(signal === undefined ? {} : { signal }),
    ...(downloadConcurrency === undefined ? {} : { downloadConcurrency }),
  })
/** `a` and `b` are the remote's, `own1` and `own2` were edited. */
async function fresh(): Promise<void> {
  expect((await go()).ok).toBe(true)
  await rm(path.join(root, '.vx/cache'), { recursive: true, force: true })
  await rm(logFile)
  for (const name of ['a', 'b', 'own1', 'own2'])
    await rm(path.join(root, 'packages', name, 'dist'), { recursive: true })
  for (const name of ['own1', 'own2'])
    await appendFile(path.join(root, 'packages', name, 'src/a'), '2\n')
}

// Each task downloaded its own beside the limit, up to 64 of them.
it('no more downloads at once than the limit lets', async () => {
  const more = Array.from({ length: 12 }, (_, i) => `p${i}`)
  for (const name of more)
    await addProject(root, name, {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/a' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }`,
      files: { 'src/a': '1\n' },
    })
  expect((await go()).ok).toBe(true)
  let now = 0
  let most = 0
  slow = async () => {
    most = Math.max(most, ++now)
    await Bun.sleep(100)
    now--
  }
  for (const limit of [undefined, 1]) {
    await rm(path.join(root, '.vx/cache'), { recursive: true, force: true })
    most = 0
    const r = await go(undefined, limit)
    expect(r.outcomes.map((o) => o.status)).toEqual(Array(16).fill('cache-hit-remote'))
    if (limit === undefined) expect(most).toBeGreaterThan(8)
    else expect(most).toBe(1)
  }
})

it('builds start while others wait for their downloads, one at a time still', async () => {
  await fresh()
  let sawBuilds = false
  slow = async () => {
    const until = performance.now() + 5_000
    while (performance.now() < until) {
      if (existsSync(logFile) && (await readFile(logFile, 'utf8')).includes('-own2')) {
        sawBuilds = true
        return
      }
      await Bun.sleep(5)
    }
  }
  const r = await go()
  expect(r.ok).toBe(true)
  expect(sawBuilds).toBe(true)
  // One after the other; which key was taken first says who began.
  const [first, second] = (await readFile(logFile, 'utf8')).startsWith('+own1')
    ? ['own1', 'own2']
    : ['own2', 'own1']
  expect(await readFile(logFile, 'utf8')).toBe(`+${first}\n-${first}\n+${second}\n-${second}\n`)
  expect(r.outcomes.map((o) => `${o.node.projectName} ${o.status}`).sort()).toEqual([
    'a cache-hit-remote',
    'b cache-hit-remote',
    'own1 success',
    'own2 success',
  ])
  expect(await readFile(path.join(root, 'packages/a/dist/o'), 'utf8')).toBe('1\n')
}, 30_000)

// Past the limit no place was lent, so the tasks behind downloaded in their
// own places, and own1 and own2 waited for the downloads.
it('builds start at once beside a limit of one download', async () => {
  for (const name of ['c', 'd', 'e'])
    await addProject(root, name, {
      config: `export default { tasks: { build: {
        exec: { command: 'cat src/a' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }`,
      files: { 'src/a': '1\n' },
    })
  await fresh()
  let ended = 0
  let begun = 0
  let begunBefore = 0
  let builtBefore: string | undefined
  slow = async () => {
    begun++
    const until = performance.now() + 5_000
    while (ended === 0 && performance.now() < until) {
      const log = existsSync(logFile) ? await readFile(logFile, 'utf8') : ''
      if (log.includes('-own1') && log.includes('-own2')) break
      await Bun.sleep(5)
    }
    if (ended++ > 0) return
    begunBefore = begun
    builtBefore = await readFile(logFile, 'utf8').catch(() => '')
  }
  const r = await go(undefined, 1)
  expect(r.ok).toBe(true)
  expect(builtBefore).toContain('-own1')
  expect(builtBefore).toContain('-own2')
  expect(begunBefore).toBe(1)
  expect(ended).toBe(5)
}, 30_000)

it('a remote that never says whether it holds a key costs its build no wait past the time limit', async () => {
  await fresh()
  slow = () => Bun.sleep(1_000)
  asked = () => new Promise(() => {})
  const was = process.env['VX_RUN_PLUGIN_TIMEOUT']
  process.env['VX_RUN_PLUGIN_TIMEOUT'] = '200ms'
  try {
    const r = await go(undefined, 1)
    expect(r.ok).toBe(true)
  } finally {
    if (was === undefined) delete process.env['VX_RUN_PLUGIN_TIMEOUT']
    else process.env['VX_RUN_PLUGIN_TIMEOUT'] = was
  }
}, 30_000)

// Two downloads asked for while they stood in line held the one place, each to
// its end or its time limit, and own1 and own2 stood idle behind them.
it('a download begun before its task had a place lends that place too', async () => {
  const both = path.join(root, 'both-asked')
  await addProject(root, '0first', {
    config: `export default { tasks: { build: {
      exec: { command: 'n=0; while [ -e src/wait ] && [ ! -e ${both} ] && [ $n -lt 400 ]; do sleep 0.02; n=$((n+1)); done' },
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
    } } }`,
    files: { 'src/a': '1\n' },
  })
  await fresh()
  await writeFile(path.join(root, 'packages/0first/src/wait'), '')
  let asked = 0
  let sawBuilds = 0
  slow = async () => {
    if (++asked === 2) await writeFile(both, '')
    const until = performance.now() + 2_500
    while (performance.now() < until) {
      const log = existsSync(logFile) ? await readFile(logFile, 'utf8') : ''
      if (log.includes('-own1') && log.includes('-own2')) return void sawBuilds++
      await Bun.sleep(5)
    }
  }
  const r = await go()
  expect(r.ok).toBe(true)
  expect(existsSync(both)).toBe(true)
  expect(sawBuilds).toBe(2)
  const lines = (await readFile(logFile, 'utf8')).trim().split('\n')
  expect(lines.length).toBe(4)
  // Never two commands at once.
  for (let i = 0; i < 4; i += 2) expect(lines[i + 1]).toBe(`-${lines[i]!.slice(1)}`)
}, 30_000)

it('a download that fails builds in a place of its own', async () => {
  await fresh()
  slow = async () => {
    await Bun.sleep(50)
    throw new Error('gone')
  }
  expect((await go()).ok).toBe(true)
  const lines = (await readFile(logFile, 'utf8')).trim().split('\n')
  expect(lines.length).toBe(8)
  // Never two commands at once.
  for (let i = 0; i < 8; i += 2) expect(lines[i + 1]).toBe(`-${lines[i]!.slice(1)}`)
}, 30_000)

it('a stop during downloads ends the run', async () => {
  await fresh()
  await writeFile(logFile, '')
  const abort = new AbortController()
  slow = () => {
    setTimeout(() => abort.abort(), 50)
    return Bun.sleep(20_000)
  }
  const from = performance.now()
  expect((await go(abort.signal)).ok).toBe(false)
  expect(performance.now() - from).toBeLessThan(10_000)
}, 30_000)

for (const limit of [undefined, 1])
  it(`the first failure under failFast ends the downloads too${limit === undefined ? '' : ', behind a limit'}`, async () => {
    await fresh()
    await addProject(root, 'own1', {
      config: `export default { tasks: { build: { exec: { command: 'exit 3' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
      files: { 'src/a': '3\n' },
    })
    slow = () => Bun.sleep(20_000)
    const from = performance.now()
    const r = await run({
      cwd: root,
      tasks: ['build'],
      log: quiet,
      concurrency: 1,
      failFast: true,
      remoteCache: layer,
      ...(limit === undefined ? {} : { downloadConcurrency: limit }),
    })
    expect(r.ok).toBe(false)
    expect(performance.now() - from).toBeLessThan(3_000)
  }, 30_000)
