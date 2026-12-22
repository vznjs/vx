// `cache.concurrency.upload` reaches the upload lanes from each place it can
// be set: the lanes are built before the run's other settings are read, so
// the workspace file's and the variable's were accepted and ignored.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace, silentLogger, TIMEOUT } from './helpers/orchestrator-fixture.js'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import { run } from './helpers/orchestrator.js'

const NAME = 'VX_CACHE_CONCURRENCY_UPLOAD'
afterEach(() => {
  delete process.env[NAME]
})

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

/** The most uploads open at once over eight tasks. */
async function widest(from: 'flag' | 'variable' | 'workspace' | 'nowhere'): Promise<number> {
  const fixture = await makeWorkspace('vx-upload-limit-')
  try {
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
      await addProject(fixture.root, name, { files: { 'src/in.txt': name }, config: CONFIG })
    if (from === 'workspace')
      await writeFile(
        path.join(fixture.root, '.vx', 'workspace.mjs'),
        'export default { cache: { concurrency: { upload: 2 } } }\n',
      )
    if (from === 'variable') process.env[NAME] = '2'
    let open = 0
    let most = 0
    let puts = 0
    const remoteCache: RemoteCacheLayer = {
      has: async () => null,
      get: async () => null,
      put: async () => {
        puts++
        most = Math.max(most, ++open)
        await Bun.sleep(50)
        open--
      },
    }
    const result = await run({
      cwd: fixture.root,
      tasks: ['build'],
      log: silentLogger(fixture),
      remoteCache,
      ...(from === 'flag' ? { uploadConcurrency: 2 } : {}),
    })
    expect(result.outcomes.every((o) => o.status === 'success')).toBe(true)
    expect(puts).toBe(8)
    return most
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
}

it(
  'is wider than two when nothing limits it',
  async () => {
    expect(await widest('nowhere')).toBeGreaterThan(2)
  },
  TIMEOUT,
)

for (const from of ['flag', 'variable', 'workspace'] as const)
  it(
    `holds uploads to the limit set by ${from}`,
    async () => {
      expect(await widest(from)).toBe(2)
    },
    TIMEOUT,
  )
