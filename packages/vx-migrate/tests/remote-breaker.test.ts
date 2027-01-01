// Turbo's outage breaker on both wires: a server that hangs or is down is
// asked three times, then left alone for 30 s, then probed once.

import { afterAll, describe, expect, it } from 'bun:test'
import { OutageBreaker, uploadDeadlineMs, UploadGate } from '../src/remote-http.js'
import { NxRemoteCache, resolveNxCacheConfig } from '../src/nx-cache/index.js'
import { resolveTurboCacheConfig, TurboRemoteCache } from '../src/turbo-cache/index.js'

const OPEN = 'unavailable after 3 failures in a row; not asked again for 30 s'

describe('OutageBreaker', () => {
  let t = 0
  const ok = (status: number) => () => Promise.resolve(new Response(null, { status }))
  const down = () => Promise.reject(new Error('ConnectionRefused'))
  const settle = (p: Promise<Response>) =>
    p.then(
      (r) => r.status,
      (e: Error) => e.message,
    )

  it('opens after three outages in a row, and a non-outage answer resets the count', async () => {
    t = 0
    const b = new OutageBreaker(() => t)
    expect(await settle(b.send(down))).toBe('ConnectionRefused')
    expect(await settle(b.send(ok(503)))).toBe(503)
    expect(await settle(b.send(ok(404)))).toBe(404)
    expect(await settle(b.send(down))).toBe('ConnectionRefused')
    expect(await settle(b.send(ok(500)))).toBe(500)
    expect(await settle(b.send(down))).toBe('ConnectionRefused')
    let sent = 0
    const counted = () => {
      sent++
      return Promise.resolve(new Response(null, { status: 200 }))
    }
    expect(await settle(b.send(counted))).toBe(OPEN)
    t = 29_999
    expect(await settle(b.send(counted))).toBe(OPEN)
    expect(sent).toBe(0)
  })

  it('probes once after the cooldown: a failed probe reopens, a good one closes', async () => {
    t = 0
    const b = new OutageBreaker(() => t)
    for (let i = 0; i < 3; i++) await settle(b.send(down))
    t = 30_000
    expect(await settle(b.send(down))).toBe('ConnectionRefused')
    expect(await settle(b.send(ok(200)))).toBe(OPEN)
    t = 60_000
    let release!: (r: Response) => void
    const probe = b.send(() => new Promise<Response>((r) => (release = r)))
    expect(await settle(b.send(ok(200)))).toBe(OPEN)
    release(new Response(null, { status: 200 }))
    expect(await settle(probe)).toBe(200)
    expect(await settle(b.send(ok(200)))).toBe(200)
  })

  it('ignores an answer that lands after the breaker opened', async () => {
    t = 0
    const b = new OutageBreaker(() => t)
    let release!: (r: Response) => void
    const late = b.send(() => new Promise<Response>((r) => (release = r)))
    for (let i = 0; i < 3; i++) await settle(b.send(down))
    release(new Response(null, { status: 200 }))
    await late
    expect(await settle(b.send(ok(200)))).toBe(OPEN)
  })

  it("judges a hit by its body: read to the end or cancelled resets, a body's error counts", async () => {
    t = 0
    const hit = (body: string | ReadableStream) => () => Promise.resolve(new Response(body))
    const fails = new ReadableStream({ pull: (c) => c.error(new Error('stalled')) })
    for (const reset of [
      (b: OutageBreaker) => b.send(hit('x'), true).then((r) => r.text()),
      (b: OutageBreaker) => b.send(hit('x'), true).then((r) => r.body?.cancel()),
    ]) {
      const b = new OutageBreaker(() => t)
      for (let i = 0; i < 2; i++) await settle(b.send(down))
      await reset(b)
      for (let i = 0; i < 2; i++) await settle(b.send(down))
      expect(await settle(b.send(ok(200)))).toBe(200)
    }
    const b = new OutageBreaker(() => t)
    for (let i = 0; i < 2; i++) await settle(b.send(down))
    const res = await b.send(hit(fails), true)
    expect(await res.text().catch((e: Error) => e.message)).toBe('stalled')
    expect(await settle(b.send(ok(200)))).toBe(OPEN)
  })
})

describe('a hung server costs three deadlines, not one per request', () => {
  let seen = 0
  const hung = Bun.serve({
    port: 0,
    fetch: () => {
      seen++
      return new Promise<Response>(() => {})
    },
  })
  afterAll(() => void hung.stop(true))

  async function count(probe: () => Promise<unknown>): Promise<string[]> {
    seen = 0
    const errors: string[] = []
    for (let i = 0; i < 6; i++) await probe().catch((e: Error) => errors.push(e.message))
    expect(seen).toBe(3)
    return errors
  }

  it('turboCache()', async () => {
    const c = new TurboRemoteCache(
      resolveTurboCacheConfig({ url: hung.url.origin, token: 't', timeoutMs: 50, retries: 0 }, {})!,
    )
    expect(await count(() => c.has('abc'))).toEqual([
      ...Array(3).fill('no answer within 50 ms'),
      ...Array(3).fill(OPEN),
    ])
  })

  it('nxCache()', async () => {
    const c = new NxRemoteCache(
      resolveNxCacheConfig({ url: hung.url.origin, token: '', timeoutMs: 50, retries: 0 }, {})!,
    )
    expect(await count(() => c.get('abc'))).toEqual([
      ...Array(3).fill('no answer within 50 ms'),
      ...Array(3).fill(OPEN),
    ])
  })
})

describe('a hit whose body stalls past the deadline is an outage too', () => {
  let seen = 0
  const stalled = Bun.serve({
    port: 0,
    fetch: () => {
      seen++
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }))
    },
  })
  afterAll(() => void stalled.stop(true))

  // Read to the end, as core's ingest reads a hit.
  async function count(
    get: () => Promise<{ body: Response } | null | undefined>,
  ): Promise<string[]> {
    seen = 0
    const errors: string[] = []
    for (let i = 0; i < 6; i++)
      await get()
        .then((r) => r?.body.arrayBuffer())
        .catch((e: Error) => errors.push(e.message))
    expect(seen).toBe(3)
    return errors
  }

  it('turboCache()', async () => {
    const c = new TurboRemoteCache(
      resolveTurboCacheConfig(
        { url: stalled.url.origin, token: 't', timeoutMs: 50, retries: 0 },
        {},
      )!,
    )
    expect(await count(() => c.get('abc'))).toEqual([
      ...Array(3).fill('no bytes for 50 ms'),
      ...Array(3).fill(OPEN),
    ])
  })

  it('nxCache()', async () => {
    const c = new NxRemoteCache(
      resolveNxCacheConfig({ url: stalled.url.origin, token: '', timeoutMs: 50, retries: 0 }, {})!,
    )
    expect(await count(() => c.get('abc'))).toEqual([
      ...Array(3).fill('no bytes for 50 ms'),
      ...Array(3).fill(OPEN),
    ])
  })
})

// One limit over the whole body threw away every download longer than it,
// though bytes came all the time: 12 of 12 at 6 MB/s, on every run.
describe('a body that outlasts the deadline is kept while its bytes come', () => {
  let answer: () => Response
  const slow = Bun.serve({ port: 0, fetch: () => answer() })
  afterAll(() => void slow.stop(true))
  const drip = () => {
    let left = 8
    return new Response(
      new ReadableStream({
        async pull(c) {
          await Bun.sleep(40)
          if (left-- === 0) c.close()
          else c.enqueue(new Uint8Array([left]))
        },
      }),
    )
  }
  for (const [name, get] of [
    [
      'turboCache()',
      () =>
        new TurboRemoteCache(
          resolveTurboCacheConfig(
            { url: slow.url.origin, token: 't', timeoutMs: 200, retries: 0 },
            {},
          )!,
        ).get('abc'),
    ],
    [
      'nxCache()',
      () =>
        new NxRemoteCache(
          resolveNxCacheConfig(
            { url: slow.url.origin, token: '', timeoutMs: 200, retries: 0 },
            {},
          )!,
        ).get('abc'),
    ],
  ] as const)
    it(name, async () => {
      answer = drip
      const hit = await get()
      expect([...new Uint8Array(await hit!.body.arrayBuffer())]).toEqual([7, 6, 5, 4, 3, 2, 1, 0])
    })
})

it('an upload has its deadline, or the time its bytes take at 128 KiB/s', () => {
  expect(uploadDeadlineMs(30_000, 1024)).toBe(30_000)
  expect(uploadDeadlineMs(30_000, 20 * 1024 * 1024)).toBe(160_000)
})

describe('a GET body read no further is cancelled', () => {
  async function cancelled(
    get: (fetchImpl: typeof fetch) => Promise<unknown>,
    status: number,
    headers: Record<string, string> = {},
  ): Promise<boolean> {
    let done = false
    const fetchImpl = (() =>
      Promise.resolve(
        new Response(new ReadableStream({ cancel: () => void (done = true) }), {
          status,
          headers,
        }),
      )) as unknown as typeof fetch
    await get(fetchImpl).catch(() => undefined)
    return done
  }
  const turbo = (f: typeof fetch) =>
    new TurboRemoteCache(
      resolveTurboCacheConfig({ url: 'http://cache.test', token: 't', retries: 0 }, {})!,
      f,
    ).get('abc')
  const nx = (f: typeof fetch) =>
    new NxRemoteCache(
      resolveNxCacheConfig({ url: 'http://cache.test', token: '', retries: 0 }, {})!,
      f,
    ).get('abc')

  for (const [name, get] of [
    ['turboCache()', turbo],
    ['nxCache()', nx],
  ] as const)
    it(name, async () => {
      expect([await cancelled(get, 404), await cancelled(get, 500)]).toEqual([true, true])
    })

  it('turboCache(): a signed hit past its bound', async () => {
    const signed = (f: typeof fetch) =>
      new TurboRemoteCache(
        resolveTurboCacheConfig(
          {
            url: 'http://cache.test',
            token: 't',
            teamId: 'team_1',
            signatureKey: 'k'.repeat(40),
          },
          {},
        )!,
        f,
        undefined,
        undefined,
        8,
      ).get('abc')
    expect(await cancelled(signed, 200, { 'content-length': '9', 'x-artifact-tag': 'x' })).toBe(
      true,
    )
  })
})

// 64 uploads of 3 MB at once on a 40 Mbit/s line each took 38 s of their 30:
// CI saved 1 build of 96.
it('uploads take turns on the line, before their time starts; a big one goes alone', async () => {
  const gate = new UploadGate()
  const MB = 1024 * 1024
  const sent: number[] = []
  const ends: (() => void)[] = []
  const all = [10, 20, 10, 40, 1].map((mb, i) =>
    gate.through(mb * MB, async () => {
      sent.push(i)
      await new Promise<void>((end) => (ends[i] = end))
      if (i === 1) throw new Error('refused')
    }),
  )
  const done = Promise.allSettled(all)
  await Bun.sleep(1)
  expect(sent).toEqual([0, 1])
  ends[1]!()
  await Bun.sleep(1)
  expect(sent).toEqual([0, 1, 2])
  ends[0]!()
  await Bun.sleep(1)
  expect(sent).toEqual([0, 1, 2])
  ends[2]!()
  await Bun.sleep(1)
  expect(sent).toEqual([0, 1, 2, 3])
  ends[3]!()
  await Bun.sleep(1)
  expect(sent).toEqual([0, 1, 2, 3, 4])
  ends[4]!()
  await done
})

it.each([
  ['nxCache()', NxRemoteCache, resolveNxCacheConfig],
  ['turboCache()', TurboRemoteCache, resolveTurboCacheConfig],
] as const)('%s keeps at most 32 MiB of uploads on the line', async (_name, Layer, resolve) => {
  let line = 0
  let most = 0
  const put = (async (_url: string, init: RequestInit) => {
    if (init.method !== 'PUT') return new Response(null, { status: 404 })
    most = Math.max(most, ++line)
    await Bun.sleep(5)
    line--
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch
  const layer = new Layer(resolve({ token: 't', url: 'http://x.test' } as never, {})! as never, put)
  const body = new Blob([new Uint8Array(12 * 1024 * 1024)])
  await Promise.all(
    ['aa', 'bb', 'cc', 'dd', 'ee'].map((h) => layer.put(h, body, { durationMs: 1 } as never)),
  )
  expect(most).toBe(2)
})

// 5 builds of 17 MB to a server that takes uploads and never answers: 390 s, where all at once took 130 s.
it('an upload left unanswered ends the wait of the rest, while none was answered', async () => {
  const MB = 1024 * 1024
  const run = async (first: string) => {
    const gate = new UploadGate()
    const sent: number[] = []
    const all = [40, 40, 40].map((mb, i) =>
      gate.through(mb * MB, async () => {
        sent.push(i)
        await Bun.sleep(1)
        if (i === 0) throw new Error(first)
      }),
    )
    return [(await Promise.allSettled(all)).map((r) => r.status), sent]
  }
  expect(await run('no answer within 60000 ms')).toEqual([
    ['rejected', 'rejected', 'rejected'],
    [0],
  ])
  expect(await run('ECONNRESET')).toEqual([
    ['rejected', 'fulfilled', 'fulfilled'],
    [0, 1, 2],
  ])
})

// Uploads go out while the run still downloads: three that failed made every
// hit asked for in the next 30 s a miss.
describe('uploads a server fails leave its reads alone', () => {
  const full = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.method === 'PUT' ? new Response(null, { status: 507 }) : new Response('bytes'),
  })
  const gone = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 503 }) })
  afterAll(() => void Promise.all([full.stop(true), gone.stop(true)]))
  const options = (url: string) => ({ url, token: 't', retries: 0 })

  for (const [name, open] of [
    [
      'turboCache()',
      (url: string) => {
        const c = new TurboRemoteCache(resolveTurboCacheConfig(options(url), {})!)
        // Known absent: the PUT goes with no HEAD before it.
        for (const h of ['a0', 'a1', 'a2', 'a3']) c.missing(h)
        return c
      },
    ],
    ['nxCache()', (url: string) => new NxRemoteCache(resolveNxCacheConfig(options(url), {})!)],
  ] as const) {
    const puts = async (c: ReturnType<typeof open>) => {
      const said: string[] = []
      for (let i = 0; i < 4; i++)
        await c
          .put(`a${i}`, new Blob(['x']), { durationMs: 1 })
          .catch((e: Error) => said.push(e.message))
      return said
    }
    it(name, async () => {
      const c = open(full.url.origin)
      expect(await puts(c)).toEqual([...Array(3).fill('HTTP 507'), OPEN])
      expect(await (await c.get('b'))!.body.text()).toBe('bytes')
    })
    it(`${name}: a server its reads found gone is sent none`, async () => {
      const c = open(gone.url.origin)
      for (let i = 0; i < 3; i++) await c.get('b').catch(() => {})
      expect(await puts(c)).toEqual(Array(4).fill(OPEN))
    })
  }
})
