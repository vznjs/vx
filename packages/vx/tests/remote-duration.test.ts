// Item 944: a remote layer's `durationMs` reached the entry row unchecked.
// A NaN failed the row's NOT NULL after the artifact was renamed into
// place, so a valid hit was thrown away (the task ran) and its bytes were
// orphaned; a negative, infinite or huge one was stored and replayed.
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { addProject, makeWorkspace, silentLogger, TIMEOUT } from './helpers/orchestrator-fixture.js'
import { gitInitCommit } from './helpers/workspace.js'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import { run } from './helpers/orchestrator.js'

const CFG = `export default { tasks: { build: {
  exec: { command: 'echo built > out.txt' },
  inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true } } }`

it(
  'a remote duration that is no usable count of ms is a hit recorded as 0 ms',
  async () => {
    const fx = await makeWorkspace('vx-duration-')
    try {
      await addProject(fx.root, 'app', { files: { 'src/in.txt': 'v1' }, config: CFG })
      let stored: Uint8Array | undefined
      let duration = 1
      const remote: RemoteCacheLayer = {
        endpoint: 'mem://test',
        async has() {
          return stored !== undefined ? {} : null
        },
        async get() {
          return stored === undefined ? null : { body: new Blob([stored]), durationMs: duration }
        },
        async put(_hash, body) {
          stored = new Uint8Array(await body.arrayBuffer())
        },
      }
      const log = silentLogger(fx)
      await run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote })
      const seen: Record<string, [string, number | undefined]> = {}
      for (const d of [Number.NaN, Infinity, -5, 1e300, 1.7]) {
        duration = d
        await rm(path.join(fx.root, '.vx', 'cache'), { recursive: true, force: true })
        const r = await run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote })
        seen[String(d)] = [r.outcomes[0]!.status, r.outcomes[0]!.cache?.stored?.durationMs]
      }
      expect(seen).toEqual({
        NaN: ['cache-hit-remote', 0],
        Infinity: ['cache-hit-remote', 0],
        '-5': ['cache-hit-remote', 0],
        '1e+300': ['cache-hit-remote', 0],
        '1.7': ['cache-hit-remote', 2],
      })
    } finally {
      await rm(fx.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// A pull slower than the task is dropped and the task run. One that needs a
// secret or a tool this machine lacks failed then, though its result was held.
it.each([false, true])(
  'a task run instead of a slow download, and failing, takes the cached result (output in git: %p)',
  async (committed) => {
    const fx = await makeWorkspace('vx-given-up-')
    try {
      const app = await addProject(fx.root, 'app', {
        files: { 'src/in.txt': 'v1' },
        config: committed
          ? CFG.replace(
              'echo built > out.txt',
              'echo built > out.txt; test -e ../../secret || { echo bad > out.txt; exit 1; }',
            )
          : CFG.replace('echo built', 'test -e ../../secret && echo built'),
      })
      await writeFile(path.join(fx.root, 'secret'), '')
      if (committed) {
        await writeFile(path.join(app, 'out.txt'), 'old\n')
        gitInitCommit(fx.root)
      }
      let stored: Uint8Array | undefined
      const remote: RemoteCacheLayer = {
        endpoint: 'mem://test',
        has: async () => (stored === undefined ? null : {}),
        hasMany: async (hashes) =>
          new Map(
            stored === undefined
              ? []
              : hashes.map((h) => [h, { size: stored!.length, durationMs: 1 }]),
          ),
        async get() {
          if (stored === undefined) return null
          const whole = stored
          let i = 0
          return {
            durationMs: 1,
            body: new Response(
              new ReadableStream<Uint8Array>({
                async pull(c) {
                  await Bun.sleep(100)
                  const at = Math.ceil(whole.length / 4)
                  if (i < 4) c.enqueue(whole.slice(i * at, ++i * at))
                  else c.close()
                },
              }),
            ),
          }
        },
        async put(_hash, body) {
          stored = new Uint8Array(await body.arrayBuffer())
        },
      }
      const log = silentLogger(fx)
      await run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote })
      for (const f of ['secret', '.vx/cache', 'packages/app/out.txt'])
        await rm(path.join(fx.root, f), { recursive: true, force: true })
      if (committed) await writeFile(path.join(app, 'out.txt'), 'old\n')
      const r = await run({ cwd: fx.root, tasks: ['build'], log, remoteCache: remote })
      expect(r.outcomes[0]!.status).toBe('cache-hit-remote')
      expect(await readFile(path.join(app, 'out.txt'), 'utf8')).toBe('built\n')
    } finally {
      await rm(fx.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)
