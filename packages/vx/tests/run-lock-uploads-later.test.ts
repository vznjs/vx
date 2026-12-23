// A cycle of `vx watch` that hands its uploads on lets go of the run lock: held
// until they had landed, the next cycle joined it in the same process, and with
// uploads slower than the saves a `vx run` in a second terminal never got it.

import { appendFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'bun:test'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace, silentLogger, TIMEOUT } from './helpers/orchestrator-fixture.js'
import { vx } from './helpers/vx.js'

it(
  "another process's run does not wait for uploads handed on",
  async () => {
    const fixture = await makeWorkspace('vx-lock-uploads-')
    const land = Promise.withResolvers<void>()
    let rest: Promise<void> | undefined
    let landed = false
    try {
      const build = `exec: { command: 'cat src/a > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true`
      for (const name of ['a', 'b']) {
        await addProject(fixture.root, name, `export default { tasks: { build: { ${build} } } }`)
        await Bun.write(path.join(fixture.root, 'packages', name, 'src/a'), '1')
      }
      appendFileSync(path.join(fixture.root, '.gitignore'), 'out.txt\n')
      const edited = new AbortController()
      const remote: RemoteCacheLayer = {
        has: async () => null,
        get: async () => null,
        async put() {
          edited.abort()
          await land.promise
          landed = true
        },
      }
      const r = await run({
        cwd: fixture.root,
        tasks: ['a#build'],
        log: silentLogger(fixture),
        remoteCache: remote,
        handoff: {
          remoteReadOnlyByDefault: false,
          uploadsLater: {
            edited: edited.signal,
            stop: new AbortController().signal,
            keep: (p) => (rest = p),
          },
        },
      })
      expect(r.ok).toBe(true)
      expect(rest).toBeDefined()
      const other = await Promise.race([
        vx(fixture.root, ['run', 'b#build']),
        Bun.sleep(10_000).then(() => undefined),
      ])
      expect(other?.code).toBe(0)
      expect(landed).toBe(false)
      land.resolve()
      await rest
      expect(landed).toBe(true)
    } finally {
      land.resolve()
      await rest
      rmSync(fixture.root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)
