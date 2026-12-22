// A stop while an upload is in flight ends the run without waiting on it. A
// plugin's put cannot be cancelled, so the drain waited it out: a slow remote
// held a SIGTERMed run past the signal's exit bound, which then exited with
// no footer (bug hunt round 3, 2026-10-15). Queued uploads never start.
import { rm } from 'node:fs/promises'
import { expect, it } from 'bun:test'
import { addProject, makeWorkspace, silentLogger, TIMEOUT } from './helpers/orchestrator-fixture.js'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import { run } from './helpers/orchestrator.js'

const CONFIG = `
  export default {
    tasks: {
      build: {
        exec: { command: 'echo built > out.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
      },
    },
  }
`

// Uploads begin once the graph is done (after the upstream-inputs sweep), so
// the stop lands in the drain: every task has finished, only uploads are cut.
it(
  'a run stopped mid-upload waits a bounded time and starts no queued upload',
  async () => {
    const fixture = await makeWorkspace('vx-stop-upload-')
    try {
      for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) {
        await addProject(fixture.root, name, { files: { 'src/in.txt': name }, config: CONFIG })
      }
      const controller = new AbortController()
      let puts = 0
      const layer: RemoteCacheLayer = {
        has: async () => null,
        get: async () => null,
        // Never answers: a remote that hangs on every upload.
        put: () => {
          puts++
          controller.abort('SIGTERM')
          return new Promise<void>(() => {})
        },
      }
      const started = performance.now()
      const result = await run({
        cwd: fixture.root,
        tasks: ['build'],
        log: silentLogger(fixture),
        remoteCache: layer,
        uploadConcurrency: 2,
        signal: controller.signal,
      })
      expect(performance.now() - started).toBeLessThan(5_000)
      expect(result.outcomes.every((o) => o.status === 'success')).toBe(true)
      // Two upload slots: the queue behind them never starts.
      expect(puts).toBe(2)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// A CI job cancelled by the next push, or by its timeout, kept nothing: the
// next one, on a fresh runner, ran every task from the start again.
it(
  'a stopped run sends what it finished, and nothing of what it stopped',
  async () => {
    const fixture = await makeWorkspace('vx-stop-sends-')
    try {
      await addProject(fixture.root, 'a', { files: { 'src/in.txt': 'a' }, config: CONFIG })
      await addProject(fixture.root, 'b', {
        files: { 'src/in.txt': 'b' },
        config: CONFIG.replace('echo built > out.txt', 'echo half > out.txt; sleep 30').replace(
          'cache: true,',
          "cache: true, dependsOn: ['a#build'],",
        ),
      })
      const controller = new AbortController()
      const held: string[] = []
      const sink = silentLogger(fixture)
      const layer: RemoteCacheLayer = {
        has: async () => null,
        get: async () => null,
        put: async (hash) => void held.push(hash),
      }
      const ran = run({
        cwd: fixture.root,
        tasks: ['build'],
        log: sink,
        remoteCache: layer,
        signal: controller.signal,
      })
      const half = Bun.file(`${fixture.root}/b/out.txt`)
      for (let i = 0; i < 400 && !(await half.exists()); i++) await Bun.sleep(25)
      controller.abort('SIGINT')
      const result = await ran
      const by = new Map(result.outcomes.map((o) => [o.node.id, o]))
      expect([by.get('a#build')?.status, by.get('b#build')?.status]).toEqual(['success', 'aborted'])
      expect(held).toEqual([by.get('a#build')!.hash!])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)
