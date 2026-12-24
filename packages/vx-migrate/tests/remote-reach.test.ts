// Core waits 3 s for a download unless the layer names another wait: a server
// that sleeps when idle took 4 s to start, and every hit of the run was built
// again, though `timeoutMs` says 30 s.

import { expect, it } from 'bun:test'
import { NxRemoteCache, resolveNxCacheConfig } from '../src/nx-cache/index.js'
import { resolveTurboCacheConfig, TurboRemoteCache } from '../src/turbo-cache/index.js'

const options = { token: 't', timeoutMs: 5_000, retries: 0 }
const never = (() => new Promise(() => {})) as unknown as typeof fetch

for (const [name, layer] of [
  [
    'turboCache()',
    (url: string, ask?: typeof fetch) =>
      new TurboRemoteCache(resolveTurboCacheConfig({ ...options, url }, {})!, ask),
  ],
  [
    'nxCache()',
    (url: string, ask?: typeof fetch) =>
      new NxRemoteCache(resolveNxCacheConfig({ ...options, url }, {})!, ask),
  ],
] as const)
  it(`${name} names how long a download may take once its server is there, and nothing while it is not`, async () => {
    const mute = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const srv = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 404 }) })
    try {
      const mutes = layer(`http://127.0.0.1:${mute.port}`)
      const gone = layer('http://127.0.0.1:1', never)
      for (const c of [mutes, gone]) void c.get('aa').catch(() => {})
      expect([mutes.answerMs, gone.answerMs]).toEqual([undefined, undefined])
      for (let i = 0; i < 100 && mutes.answerMs === undefined; i++) await Bun.sleep(50)
      expect([mutes.answerMs, gone.answerMs]).toEqual([5_000, undefined])
      const answers = layer(srv.url.origin)
      await answers.get('aa')
      expect(answers.answerMs).toBe(5_000)
    } finally {
      mute.stop(true)
      await srv.stop(true)
    }
  }, 30_000)
