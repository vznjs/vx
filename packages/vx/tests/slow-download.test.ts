// A remote hit whose body would take longer than running the task is given
// up, and the task runs here. The batch probe's size and stored duration
// are the judge's facts; a key the remote did not size or time is awaited.
import { rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, spyOn } from 'bun:test'
import { addProject, makeWorkspace, silentLogger, TIMEOUT } from './helpers/orchestrator-fixture.js'
import type { ArtifactInfo, RemoteCacheLayer } from '../src/cache/index.js'
import { run } from './helpers/orchestrator.js'

const CFG = `export default { tasks: { build: {
  exec: { command: 'echo built > out.txt' },
  inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`

/** `bytes` as a body: its first `share` now (half), the rest after `gapMs`, or never. */
const trickle = (bytes: Uint8Array, gapMs: number | null, share = 0.5): Response => {
  const half = Math.floor(bytes.length * share)
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(bytes.slice(0, half))
        if (gapMs === null) return
        await Bun.sleep(gapMs)
        c.enqueue(bytes.slice(half))
        c.close()
      },
    }),
  )
}

for (const [name, info, gapMs, status, share] of [
  ['a body slower than the task runs the task here', 'huge', null, 'success', 0.5],
  ['a body faster than the task is awaited', 'slow-task', 300, 'cache-hit-remote', 0.5],
  ['a key the remote did not size is awaited', 'none', 300, 'cache-hit-remote', 0.5],
  // Turbo's wire rounds a sub-ms task to 0: its budget was 0, and a body
  // 99% in at the first weighing was given up for its last bytes.
  [
    'a body nearly in is awaited for a task timed at 0 ms',
    'instant',
    200,
    'cache-hit-remote',
    0.99,
  ],
] as const) {
  it(
    name,
    async () => {
      const fx = await makeWorkspace('vx-slow-download-')
      try {
        await addProject(fx.root, 'app', { files: { 'src/in.txt': 'v1' }, config: CFG })
        let stored: Uint8Array | undefined
        let puts = 0
        const infoOf = (): ArtifactInfo =>
          info === 'huge'
            ? { size: stored!.length * 1000, durationMs: 1 }
            : info === 'slow-task'
              ? { size: stored!.length, durationMs: 60_000 }
              : info === 'instant'
                ? { size: stored!.length, durationMs: 0 }
                : {}
        const remote: RemoteCacheLayer = {
          endpoint: 'mem://test',
          has: async () => (stored === undefined ? null : infoOf()),
          // A late answer: the task asks for its body before the probe says.
          hasMany: async (hs) => {
            await Bun.sleep(100)
            return new Map(stored === undefined ? [] : hs.map((h) => [h, infoOf()] as const))
          },
          get: async () =>
            stored === undefined ? null : { body: trickle(stored, gapMs, share), durationMs: 1 },
          put: async (_hash, body) => {
            puts++
            stored = new Uint8Array(await body.arrayBuffer())
          },
        }
        const log = silentLogger(fx)
        await run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote })
        expect(puts).toBe(1)
        await rm(path.join(fx.root, '.vx', 'cache'), { recursive: true, force: true })
        const started = performance.now()
        const r = await run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote })
        expect(r.outcomes.map((o) => o.status)).toEqual([status])
        expect(performance.now() - started).toBeLessThan(5_000)
        // The remote holds the key: a task run instead of its download uploads nothing.
        expect(puts).toBe(1)
      } finally {
        await rm(fx.root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
}

// 16 downloads at once: each has a 16th of the line, so each alone looked
// slower than its build, and most were built again.
it.each([
  ['the machine', 2, 16],
  ['the run', 16, 2],
])(
  'bodies that share one line are awaited once %s has no room to build them',
  async (_who, processors, concurrency) => {
    const fx = await makeWorkspace('vx-shared-line-')
    const cores = spyOn(os, 'availableParallelism').mockReturnValue(processors)
    try {
      const names = Array.from({ length: 16 }, (_, i) => `app${i}`)
      for (const name of names)
        await addProject(fx.root, name, { files: { 'src/in.txt': name }, config: CFG })
      const stored = new Map<string, Uint8Array>()
      // Built in 1 s; brought in 4 s, all 16 together.
      const infoOf = (h: string): ArtifactInfo => ({
        size: stored.get(h)!.length,
        durationMs: 1000,
      })
      const slowly = (bytes: Uint8Array): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(c) {
              const step = Math.ceil(bytes.length / 20)
              for (let i = 0; i < bytes.length; i += step) {
                c.enqueue(bytes.slice(i, i + step))
                await Bun.sleep(200)
              }
              c.close()
            },
          }),
        )
      const remote: RemoteCacheLayer = {
        endpoint: 'mem://test',
        has: async (h) => (stored.has(h) ? infoOf(h) : null),
        hasMany: async (hs) =>
          new Map(hs.filter((h) => stored.has(h)).map((h) => [h, infoOf(h)] as const)),
        get: async (h) =>
          stored.has(h) ? { body: slowly(stored.get(h)!), durationMs: 1000 } : null,
        put: async (h, body) => {
          stored.set(h, new Uint8Array(await body.arrayBuffer()))
        },
      }
      const log = silentLogger(fx)
      const build = () =>
        run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote, concurrency })
      await build()
      expect(stored.size).toBe(names.length)
      await rm(path.join(fx.root, '.vx', 'cache'), { recursive: true, force: true })
      const { outcomes } = await build()
      // Two places to build in: a few are, while the line brings the rest.
      const pulled = outcomes.filter((o) => o.status === 'cache-hit-remote').length
      expect(pulled).toBeGreaterThan(8)
    } finally {
      cores.mockRestore()
      await rm(fx.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// `vx watch` runs once per save in one process: each save waited anew for a
// server out of reach.
it(
  'a remote that gave a run no answer is not waited for by the next one',
  async () => {
    const fx = await makeWorkspace('vx-out-of-reach-')
    try {
      await addProject(fx.root, 'app', { files: { 'src/in.txt': '0' }, config: CFG })
      let up = false
      let asked = 0
      const answer = async (): Promise<null> => {
        if (!up) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
        return null
      }
      const remoteCache: RemoteCacheLayer = {
        endpoint: `mem://${fx.root}`,
        has: answer,
        get: () => (asked++, answer()),
        put: async () => void (await answer()),
      }
      const log = silentLogger(fx)
      const askedBySave = async (n: number): Promise<number> => {
        asked = 0
        await writeFile(path.join(fx.root, 'packages/app/src/in.txt'), `${n}`)
        const r = await run({
          cwd: fx.root,
          tasks: ['build'],
          log,
          remoteCache,
        })
        expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
        return asked
      }
      expect(await askedBySave(1)).toBe(1)
      expect(await askedBySave(2)).toBe(0)
      up = true
      // The save's upload gets through, so the next run asks.
      expect(await askedBySave(3)).toBe(0)
      expect(await askedBySave(4)).toBe(1)
    } finally {
      await rm(fx.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

it('a remote that rejects with nothing at all is a miss', async () => {
  const fx = await makeWorkspace('vx-reject-nothing-')
  try {
    await addProject(fx.root, 'app', { files: { 'src/in.txt': '0' }, config: CFG })
    const remoteCache: RemoteCacheLayer = {
      endpoint: `mem://${fx.root}`,
      has: async () => null,
      get: () => Promise.reject(undefined),
      put: async () => {},
    }
    const r = await run({ cwd: fx.root, tasks: ['build'], log: silentLogger(fx), remoteCache })
    expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})
