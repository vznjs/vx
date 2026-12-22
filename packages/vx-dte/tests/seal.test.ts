// Encryption over the relay: only a side with the run's key completes the
// Noise handshake, the relay sees no body, and a body it changes or replays
// does not get through.

import { afterEach, expect, it, setSystemTime } from 'bun:test'
import {
  githubProof,
  oidcToken,
  type Proof,
  SealError,
  sealWorker,
  sealOrchestrator,
  secretProof,
} from '../src/seal.js'
import { join, RelayError, type Participant, type RelayMessage } from '../src/wire.js'
import { servedRelay } from './served-relay.js'

/** Run ids: random UUIDs, as the relay takes. */
const R = '00000000-0000-4000-8000-000000000001'
const R2 = '00000000-0000-4000-8000-000000000002'
const R3 = '00000000-0000-4000-8000-000000000003'

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const s of stops.splice(0)) await s()
})

/** A relay that keeps every send it carries, and can change the next one. */
function relay() {
  const bodies: string[] = []
  let tamper: ((body: string) => string) | undefined
  const served = servedRelay({}, (text) => {
    const frame = JSON.parse(text) as { sends?: unknown[] }
    if (frame.sends === undefined) return text
    frame.sends = frame.sends.map((send) => {
      let one = JSON.stringify(send)
      bodies.push(one)
      if (tamper !== undefined) {
        one = tamper(one)
        tamper = undefined
      }
      return JSON.parse(one) as unknown
    })
    return JSON.stringify(frame)
  })
  stops.push(() => served.stop())
  return {
    url: served.url,
    bodies,
    tamperNext(f: (body: string) => string) {
      tamper = f
    },
  }
}

/** A send as the relay carries it: numbered by the wire, its body sealed. */
type Envelope = { body: { b: string[] } }
/** Random text: a body is compressed before it is sealed, and this one barely shrinks. */
const noise = (n: number): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(n)))
    .toString('base64')
    .slice(0, n)

const sealOf = (send: string): string[] => (JSON.parse(send) as Envelope).body.b

async function until(p: Participant, n = 1): Promise<RelayMessage[]> {
  const got: RelayMessage[] = []
  while (got.length < n) got.push(...(await p.poll()))
  return got
}

async function pair(secret = 's', workerSecret = secret) {
  const r = relay()
  const o = sealOrchestrator(
    await join(r.url, R, 'orchestrator', null, undefined),
    R,
    secretProof(secret),
  )
  const a = await sealWorker(
    (info) => join(r.url, R, 'worker', info, undefined),
    R,
    secretProof(workerSecret),
    {
      v: 1,
      cores: 2,
    },
  )
  return { r, o, a }
}

it('admits a worker its secret signed, and the relay carries no body it can read', async () => {
  const { r, o, a } = await pair()
  const [joined] = await until(o)
  expect(joined!.body).toEqual({ type: 'joined', id: a.id, info: { v: 1, cores: 2 } })
  // The cache access the run lends its workers is end-to-end encrypted too.
  const welcome = {
    type: 'welcome',
    name: 'worker#1',
    cache: { refs: [], lent: { '@vzn/vx-migrate': 'lent-cache-token' } },
  }
  await o.send(a.id, welcome)
  expect((await until(a)).map((m) => m.body)).toEqual([welcome])
  await a.send('orchestrator', { type: 'ran', task: 'app#build-secret-name' })
  expect((await until(o)).map((m) => m.body)).toEqual([
    { type: 'ran', task: 'app#build-secret-name' },
  ])
  expect(r.bodies.join('\n')).not.toContain('worker#1')
  expect(r.bodies.join('\n')).not.toContain('lent-cache-token')
  expect(r.bodies.join('\n')).not.toContain('build-secret-name')
})

// Sealing is async: a big body sealed first reached the wire after a small
// one sealed next (a worker's `end` before its `ran`, 2026-10-26).
it('sends bodies in the order they were asked for, however long each takes to seal', async () => {
  const { o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome' })
  await until(a)
  const big = noise(400_000)
  await Promise.all([
    a.send('orchestrator', { type: 'ran', task: big }),
    a.send('orchestrator', { type: 'end', task: 't' }),
  ])
  expect((await until(o, 2)).map((m) => (m.body as { type: string }).type)).toEqual(['ran', 'end'])
})

// Messages asked for together each went as a send, a relay frame and
// its answer of their own (2026-11-06).
it('seals the bodies asked for together as one send, each delivered in order', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome' })
  await until(a)
  const sent = r.bodies.length
  const starts = ['a', 'b', 'c'].map((task) => ({ type: 'start', task }))
  await Promise.all(starts.map((s) => a.send('orchestrator', s)))
  expect((await until(o, 3)).map((m) => m.body)).toEqual(starts)
  expect(r.bodies.length - sent).toBe(1)
})

it('pads each body to its size class, so the relay learns no size within one', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome' })
  await until(a)
  const sent = r.bodies.length
  for (const task of ['a', noise(25), noise(600), noise(100_000)]) {
    await a.send('orchestrator', { type: 'ran', task })
    expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'ran', task }])
  }
  // The seal's own size: its envelope's number and ack say nothing of the body.
  const sizes = r.bodies.slice(sent).map((b) => JSON.stringify(sealOf(b)).length)
  expect(sizes[0]).toBe(sizes[1]!)
  expect(sizes[2]).toBeGreaterThan(sizes[1]!)
  // The smallest class is 64 bytes: a `ran` sealed in 256 cost 364 of base64.
  expect(sizes[0]).toBeLessThan(120)
  // Past one transport message, whole ones: 100 000 bytes fill two.
  expect(sealOf(r.bodies.at(-1)!)).toHaveLength(2)
})

// A task's order of 13 env vars of 100 KB each sealed past the relay's
// 1 MiB frame: refused, 413, the task failed under dte and ran here (2026-11-08).
it('sends a body sealed past the relay’s frame limit over several sends, opened whole', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome' })
  await until(a)
  const sent = r.bodies.length
  const env = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`BIG${i}`, noise(100_000)]))
  await o.send(a.id, { type: 'batch', tasks: [{ task: 'a#big', env }] })
  expect((await until(a)).map((m) => m.body)).toEqual([
    { type: 'batch', tasks: [{ task: 'a#big', env }] },
  ])
  expect(r.bodies.length - sent).toBeGreaterThan(2)
  for (const b of r.bodies.slice(sent)) expect(b.length).toBeLessThan(512 * 1024)
  // The next body opens after it, in order.
  await o.send(a.id, { type: 'cancel' })
  expect((await until(a)).map((m) => m.body)).toEqual([{ type: 'cancel' }])
})

it('loses a worker whose body the relay cut short, its parts over several sends', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  // Its first send's last part dropped: the next send's first does not follow.
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    expect(send.body.b[0]).toBe('+')
    send.body.b = send.body.b.slice(0, -1)
    return JSON.stringify(send)
  })
  await a.send('orchestrator', noise(1_500_000))
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
})

it('loses a worker whose whole body the relay marked as more to come', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  // Held, then joined to the next body, sealed to its own first nonce and count.
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    send.body.b = ['+', ...send.body.b]
    return JSON.stringify(send)
  })
  await a.send('orchestrator', { type: 'ran', task: 't' })
  await a.send('orchestrator', { type: 'end', task: 't' })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
})

it('compresses a body before it seals it, which no relay can after', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome' })
  await until(a)
  const sent = r.bodies.length
  const log = 'PASS tests/a.test.ts\n'.repeat(5_000)
  await a.send('orchestrator', { type: 'done', log })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'done', log }])
  // 105 000 bytes of JSON, sealed in the smallest class.
  const seal = sealOf(r.bodies[sent]!)
  expect(seal).toHaveLength(1)
  expect(JSON.stringify(seal).length).toBeLessThan(1_000)
})

// Each batch sent its tasks' env and paths again: 1000 tasks put 3.1 MB
// through the relay, 1.6 MB compressed against what was sent before
// (2026-11-06).
it('compresses each orchestrator body against those before it: one sent again seals in the smallest class', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome' })
  await until(a)
  const sent = r.bodies.length
  const env = noise(3_000)
  for (const task of ['a', 'b']) {
    await o.send(a.id, { type: 'batch', task, env })
    expect((await until(a)).map((m) => m.body)).toEqual([{ type: 'batch', task, env }])
  }
  const [first, again] = r.bodies.slice(sent).map((b) => JSON.stringify(sealOf(b)).length)
  expect(first).toBeGreaterThan(3_000)
  expect(again).toBeLessThan(400)
})

// A body compressed against one its receiver never opened decodes, from
// the receiver's own dictionary, to other bytes: here the kept-back
// body's twin read as the body before it, another task's batch.
it('a worker leaves on a body compressed against one the relay kept back', async () => {
  const { r, o, a } = await pair()
  await until(o)
  const batch = (n: number) => ({ type: 'batch', task: `app#${'x'.repeat(200)}${n}` })
  await o.send(a.id, batch(1))
  const old = sealOf(r.bodies.at(-1)!)
  expect((await until(a)).map((m) => m.body)).toEqual([batch(1)])
  // Kept back: a replay goes in its place, which the worker drops.
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    send.body.b = old
    return JSON.stringify(send)
  })
  await o.send(a.id, batch(2))
  await o.send(a.id, batch(2))
  await expect(until(a)).rejects.toThrow(SealError)
})

it('refuses a worker with another secret, and a worker refuses an orchestrator with another', async () => {
  const { o, a } = await pair('s', 'other')
  expect(await o.poll()).toEqual([])
  expect((await until(a)).map((m) => m.body)).toEqual([
    { type: 'refused', reason: 'its key is not the run’s: set the same VX_DTE_SECRET' },
  ])
  // And off the run: the relay no longer knows it.
  await expect(a.poll()).rejects.toThrow('relay: unknown id')

  const r = relay()
  const o2 = await join(r.url, R2, 'orchestrator', null, undefined)
  const a2 = await sealWorker(
    (info) => join(r.url, R2, 'worker', info, undefined),
    R2,
    secretProof('s'),
    {
      v: 1,
    },
  )
  const [joined] = await until(o2)
  await o2.send((joined!.body as { id: string }).id, { type: 'hello', noise: 'AAAA' })
  await expect(a2.poll()).rejects.toThrow(SealError)
})

// 2026-10-23: a fault is at least a warning. A token check that could
// not run (GitHub's keys unreachable) was refused as a key mismatch, and
// the orchestrator said nothing.
it('a token it could not check refuses the worker by that cause, and says it', async () => {
  const r = relay()
  const said: string[] = []
  const proof = (check: () => Promise<boolean>) => ({
    sign: async () => 'token',
    check,
    mismatch: 'run both in this repository',
  })
  const o = sealOrchestrator(
    await join(r.url, R3, 'orchestrator', null, undefined),
    R3,
    proof(() => Promise.reject(new Error('GitHub keys: HTTP 503'))),
    (m) => said.push(m),
    { ms: 0, againMs: 0 },
  )
  const a = await sealWorker(
    (info) => join(r.url, R3, 'worker', info, undefined),
    R3,
    proof(async () => true),
    { v: 1 },
  )
  expect(await o.poll()).toEqual([])
  const reason = 'its token could not be checked: GitHub keys: HTTP 503'
  expect((await until(a)).map((m) => m.body)).toEqual([{ type: 'refused', reason }])
  expect(said).toEqual([`[vx] dte: refused a worker: ${reason}`])
})

// 2026-11-30: a minute GitHub's token endpoint timed out refused two healthy
// workers of one run: a check that could not run is tried again first.
it('tries again a token it could not check, and admits the worker once it can', async () => {
  const r = relay()
  const said: string[] = []
  let down = 2
  const o = sealOrchestrator(
    await join(r.url, R3, 'orchestrator', null, undefined),
    R3,
    {
      sign: async () => 'token',
      check: async () => {
        if (down-- > 0) throw new Error("GitHub's OIDC token: The operation timed out.")
        return true
      },
      mismatch: 'run both in this repository',
    },
    (m) => said.push(m),
    { ms: 60_000, againMs: 0 },
  )
  const a = await sealWorker(
    (info) => join(r.url, R3, 'worker', info, undefined),
    R3,
    { sign: async () => 'token', check: async () => true, mismatch: '' },
    { v: 1 },
  )
  const [joined] = await until(o)
  expect(joined!.body).toMatchObject({ type: 'joined', id: a.id, info: { v: 1 } })
  expect(said).toEqual([])
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  expect((await until(a)).map((m) => m.body)).toEqual([{ type: 'welcome', name: 'worker#1' }])
})

// Review of the above: before its hello a worker said nothing, so a check
// tried again past 3 heartbeats lost it on both sides before it could pass.
it('keeps a worker whose check is tried again alive past the heartbeats that lose a quiet one', async () => {
  const served = servedRelay({ heartbeatMs: 100 })
  stops.push(() => served.stop())
  const until = performance.now() + 800
  const o = sealOrchestrator(
    await join(served.url, R3, 'orchestrator', null, undefined),
    R3,
    {
      sign: async () => 'token',
      check: async () => {
        if (performance.now() < until) throw new Error('timed out')
        return true
      },
      mismatch: 'run both in this repository',
    },
    () => {},
    { ms: 60_000, againMs: 100 },
  )
  const a = await sealWorker(
    (info) => join(served.url, R3, 'worker', info, undefined),
    R3,
    { sign: async () => 'token', check: async () => true, mismatch: '' },
    { v: 1 },
  )
  a.quiet(() => void a.send('orchestrator', { type: 'report' }))
  const got: RelayMessage[] = []
  const worker = (async () => {
    for (;;) got.push(...(await a.poll()))
  })()
  void worker.catch(() => undefined)
  let joined: RelayMessage | undefined
  while (joined === undefined)
    joined = (await o.poll()).find((m) => (m.body as { type?: string }).type === 'joined')
  expect(performance.now()).toBeGreaterThanOrEqual(until)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  for (let i = 0; i < 100 && got.length === 0; i++) await Bun.sleep(10)
  expect(got.map((m) => m.body)).toEqual([{ type: 'welcome', name: 'worker#1' }])
  await a.leave()
})

// Review of the above: a retry awaited in the poll held every admitted
// worker's messages for as long as GitHub took to fail it again.
it('reads an admitted worker while another’s check is tried again', async () => {
  const r = relay()
  let b = 0
  const o = sealOrchestrator(
    await join(r.url, R3, 'orchestrator', null, undefined),
    R3,
    {
      sign: async () => 'token',
      check: (token) => {
        if (token !== 'b') return Promise.resolve(true)
        return b++ === 0 ? Promise.reject(new Error('timed out')) : new Promise<boolean>(() => {})
      },
      mismatch: 'run both in this repository',
    },
    () => {},
    { ms: 60_000, againMs: 0 },
  )
  const worker = (token: string) =>
    sealWorker(
      (info) => join(r.url, R3, 'worker', info, undefined),
      R3,
      { sign: async () => token, check: async () => true, mismatch: '' },
      { v: 1 },
    )
  const a = await worker('a')
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  await worker('b')
  expect(await o.poll()).toEqual([])
  // The retry is out, and never answers.
  while (b < 2) await Bun.sleep(1)
  await a.send('orchestrator', { type: 'ran', task: 't' })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'ran', task: 't' }])
})

it('loses a worker whose body the relay changed', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  r.tamperNext((b) =>
    b.replace(/"b":\["(\d+)\.(.)/, (_, n, c) => `"b":["${n}.${c === 'A' ? 'B' : 'A'}`),
  )
  await a.send('orchestrator', { type: 'start', task: 'w' })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
})

// A replay in a body's place was dropped and the next body taken: the
// relay kept back any body it chose, unseen (2026-11-06).
it('drops a body the relay replays, and loses its worker at the next, sealed after the one replaced', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  await a.send('orchestrator', { type: 'ran', task: 't' })
  const sent = sealOf(r.bodies.at(-1)!)
  await until(o)
  // The same sealed body again, in a new send: its seal's number was seen.
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    send.body.b = sent
    return JSON.stringify(send)
  })
  await a.send('orchestrator', { type: 'ran', task: 'u' })
  await a.send('orchestrator', { type: 'ran', task: 'v' })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
})

// A send to a worker already lost failed as a plain Error: the run's batch
// still chained to that worker took it for a refusal and failed tasks
// that had already gone back to the queue, some running elsewhere.
it('a send to a worker it lost is refused as one the relay does not know (404)', async () => {
  const { o, a } = await pair()
  await until(o)
  await a.leave()
  expect((await until(o)).map((m) => (m.body as { type: string }).type)).toEqual(['lost'])
  const err = await o.send(a.id, { type: 'batch' }).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(RelayError)
  expect((err as RelayError).status).toBe(404)
})

it('loses a worker whose body the relay spliced from two, each part sealed', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  // Over 64 KiB compressed: two parts each.
  const body = noise(100_000)
  await a.send('orchestrator', body)
  const first = sealOf(r.bodies.at(-1)!)
  expect(first).toHaveLength(2)
  expect((await until(o)).map((m) => m.body)).toEqual([body])
  // A fresh first part, then the delivered body's second: only the first was checked.
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    send.body.b = [send.body.b[0]!, first[1]!]
    return JSON.stringify(send)
  })
  await a.send('orchestrator', noise(100_000))
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
})

// Every part of a body is sealed to the same first nonce and count, so
// a relay that sent one part twice in place of another got a body through:
// its zstd still decoded, to other bytes in the same JSON string.
it('loses a worker whose body the relay reordered, its parts each sealed', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    const s = send.body.b
    expect(s).toHaveLength(4)
    send.body.b = [s[0]!, s[1]!, s[1]!, s[3]!]
    return JSON.stringify(send)
  })
  await a.send('orchestrator', { type: 'ran', task: noise(300_000) })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
})

// The wire's numbers are outside the seal: a relay that held a body back
// and sent it after a later one got both through, out of order.
it('loses a worker whose body the relay held back past a later one', async () => {
  const { r, o, a } = await pair()
  await until(o)
  await o.send(a.id, { type: 'welcome', name: 'worker#1' })
  await until(a)
  await a.send('orchestrator', { type: 'ran', task: 't' })
  const old = sealOf(r.bodies.at(-1)!)
  await until(o)
  // Held back: a replay goes in its place, which the orchestrator drops.
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    send.body.b = old
    return JSON.stringify(send)
  })
  await a.send('orchestrator', { type: 'ran', task: 'a' })
  const held = sealOf(r.bodies.at(-1)!)
  // The later body names what was sealed before it, the held one too.
  await a.send('orchestrator', { type: 'end', task: 'a' })
  expect((await until(o)).map((m) => m.body)).toEqual([{ type: 'lost', id: a.id }])
  r.tamperNext((b) => {
    const send = JSON.parse(b) as Envelope
    send.body.b = held
    return JSON.stringify(send)
  })
  await a.send('orchestrator', { type: 'ran', task: 'u' }).catch(() => undefined)
  expect(await o.poll()).toEqual([])
})

it('on GitHub, admits by OIDC tokens of this repository whose audience is the key, with no secret', async () => {
  const pairKey = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', pairKey.publicKey)
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
  const ISS = 'https://token.actions.githubusercontent.com'
  let repo = '11'
  // GitHub's token endpoint: a token for the asked audience, of `repo`.
  const issuer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const aud = new URL(req.url).searchParams.get('audience')
      if (req.headers.get('authorization') !== 'bearer req-token')
        return new Response(null, { status: 401 })
      const head = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss: ISS, aud, exp: Date.now() / 1000 + 300, repository_id: repo })}`
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        pairKey.privateKey,
        Buffer.from(head),
      )
      return Response.json({ value: `${head}.${Buffer.from(sig).toString('base64url')}` })
    },
  })
  stops.push(async () => {
    await issuer.stop(true)
  })
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = `http://127.0.0.1:${issuer.port}/token?v=1`
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '11'
  const fetched: string[] = []
  const keys = async (url: string): Promise<unknown> => {
    fetched.push(url)
    if (url === `${ISS}/.well-known/openid-configuration`) return { jwks_uri: `${ISS}/jwks` }
    return { keys: [{ ...jwk, kid: 'k1' }] }
  }
  try {
    const r = relay()
    const o = sealOrchestrator(
      await join(r.url, R3, 'orchestrator', null, undefined),
      R3,
      githubProof(keys),
    )
    const a = await sealWorker(
      (info) => join(r.url, R3, 'worker', info, undefined),
      R3,
      githubProof(keys),
      { v: 1 },
    )
    expect((await until(o)).map((m) => m.body)).toEqual([
      { type: 'joined', id: a.id, info: { v: 1 } },
    ])
    await o.send(a.id, { type: 'welcome', name: 'worker#1' })
    expect((await until(a)).map((m) => m.body)).toEqual([{ type: 'welcome', name: 'worker#1' }])
    // Each side reads GitHub's keys once, for every check it makes.
    const config = `${ISS}/.well-known/openid-configuration`
    expect(fetched.sort()).toEqual([config, config, `${ISS}/jwks`, `${ISS}/jwks`].sort())

    // A token of another repository is refused.
    repo = '12'
    const b = await sealWorker(
      (info) => join(r.url, R3, 'worker', info, undefined),
      R3,
      githubProof(keys),
      { v: 1 },
    )
    expect(await o.poll()).toEqual([])
    expect((await until(b)).map((m) => m.body)).toEqual([
      {
        type: 'refused',
        reason: 'its key is not the run’s: run it in a job of this repository with id-token: write',
      },
    ])
  } finally {
    for (const k of [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'GITHUB_REPOSITORY_ID',
    ])
      delete process.env[k]
  }
})

it('names exactly the GitHub variables a proof lacks', () => {
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = 'http://127.0.0.1:1/token?v=1'
  delete process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN']
  delete process.env['GITHUB_REPOSITORY_ID']
  try {
    expect(() => githubProof()).toThrow(
      /^not a GitHub Actions job with id-token: write \(ACTIONS_ID_TOKEN_REQUEST_TOKEN, GITHUB_REPOSITORY_ID\)$/,
    )
  } finally {
    delete process.env['ACTIONS_ID_TOKEN_REQUEST_URL']
  }
})

// Each check made a verifier of its own over keys read once per process,
// so a key GitHub rotated in was never read: every token it signed was
// refused as a key mismatch.
it('reads GitHub’s keys again for a token signed by one it has not seen, once in 30 s at most', async () => {
  const rsa = async () =>
    (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
  const [k1, k2, k3] = [await rsa(), await rsa(), await rsa()]
  const ISS = 'https://token.actions.githubusercontent.com'
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
  let signer = { kid: 'k1', key: k1 }
  let published = [{ ...(await crypto.subtle.exportKey('jwk', k1.publicKey)), kid: 'k1' }]
  const issuer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const aud = new URL(req.url).searchParams.get('audience')
      const head = `${b64({ alg: 'RS256', kid: signer.kid })}.${b64({ iss: ISS, aud, exp: Date.now() / 1000 + 300, repository_id: '11' })}`
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        signer.key.privateKey,
        Buffer.from(head),
      )
      return Response.json({ value: `${head}.${Buffer.from(sig).toString('base64url')}` })
    },
  })
  stops.push(async () => {
    await issuer.stop(true)
  })
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = `http://127.0.0.1:${issuer.port}/token?v=1`
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '11'
  let reads = 0
  const proof = githubProof(async (url) => {
    reads++
    if (url === `${ISS}/.well-known/openid-configuration`) return { jwks_uri: `${ISS}/jwks` }
    return { keys: published }
  })
  const parts = ['join', R3, 'n']
  try {
    expect(await proof.check!(await proof.sign!(parts), parts)).toBe(true)
    expect(reads).toBe(2)
    signer = { kid: 'k2', key: k2 }
    published = [{ ...(await crypto.subtle.exportKey('jwk', k2.publicKey)), kid: 'k2' }]
    // The first set may have come from a cache: read again at once.
    expect(await proof.check!(await proof.sign!(parts), parts)).toBe(true)
    expect(reads).toBe(3)
    signer = { kid: 'k3', key: k3 }
    published = [{ ...(await crypto.subtle.exportKey('jwk', k3.publicKey)), kid: 'k3' }]
    // Within 30 s of that fresh read: refused, and GitHub not asked.
    expect(await proof.check!(await proof.sign!(parts), parts)).toBe(false)
    expect(reads).toBe(3)
    setSystemTime(new Date(Date.now() + 31_000))
    expect(await proof.check!(await proof.sign!(parts), parts)).toBe(true)
  } finally {
    setSystemTime()
    for (const k of [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'GITHUB_REPOSITORY_ID',
    ])
      delete process.env[k]
  }
})

it('says a token check GitHub’s keys could not answer, never a key mismatch', async () => {
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = 'http://127.0.0.1:1/token?v=1'
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '11'
  try {
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
    const token = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({
      iss: 'https://token.actions.githubusercontent.com',
      aud: 'x',
      exp: Date.now() / 1000 + 300,
    })}.${'A'.repeat(342)}`
    const proof = githubProof(async (url) => {
      throw new Error(`${url}: 503`)
    })
    await expect(proof.check!(token, ['join', R3, 'n'])).rejects.toThrow(
      'https://token.actions.githubusercontent.com/.well-known/openid-configuration: 503',
    )
  } finally {
    for (const k of [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'GITHUB_REPOSITORY_ID',
    ])
      delete process.env[k]
  }
})

// A run's id is a dispatch input, which anyone who reads the repository's
// Actions sees: a job of this repository that is none of the runs the
// orchestrator dispatched (a branch's own dispatch of vx-worker.yml) joined
// main's run as a worker, and got its task env and its cache's write.
it('admits only a worker of a workflow run the orchestrator dispatched, when it names them', async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const ISS = 'https://token.actions.githubusercontent.com'
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
  const aud = (parts: string[]): string =>
    `vx-dte:${new Bun.CryptoHasher('sha256').update(parts.join('\0')).digest('base64url')}`
  const tokenOf = async (claims: object): Promise<string> => {
    const head = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss: ISS, aud: aud(['join', R3, 'n']), exp: Date.now() / 1000 + 300, repository_id: '11', ...claims })}`
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, Buffer.from(head))
    return `${head}.${Buffer.from(sig).toString('base64url')}`
  }
  const keys = async (url: string): Promise<unknown> =>
    url.endsWith('/openid-configuration')
      ? { jwks_uri: `${ISS}/jwks` }
      : { keys: [{ ...jwk, kid: 'k1' }] }
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = 'http://127.0.0.1:1/token?v=1'
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '11'
  try {
    let runs: Set<string> | undefined = new Set(['5'])
    const proof = githubProof(keys, () => runs)
    const parts = ['join', R3, 'n']
    expect(await proof.check!(await tokenOf({ run_id: '5' }), parts)).toBe(true)
    expect(await proof.check!(await tokenOf({ run_id: '6' }), parts)).toBe(false)
    expect(await proof.check!(await tokenOf({}), parts)).toBe(false)
    // A dispatch that named no run: any job of this repository, as before.
    runs = undefined
    expect(await proof.check!(await tokenOf({ run_id: '6' }), parts)).toBe(true)
  } finally {
    for (const k of [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'GITHUB_REPOSITORY_ID',
    ])
      delete process.env[k]
  }
})

// Only the token request counts: a test file before this one in the same
// process may still be dialing a port the OS has since handed this issuer
// (CI, 2026-11-04: a stray request made 3 of 2).
function isTokenAsk(req: Request): boolean {
  const u = new URL(req.url)
  return (
    u.pathname === '/token' &&
    u.searchParams.get('audience') === 'aud' &&
    req.headers.get('authorization') === 'bearer b'
  )
}

// PR #4146, 2026-10-23: one 503 from GitHub's token endpoint ended small#2
// before it joined.
it('asks GitHub for an OIDC token again after a 5xx, three tries at most, never after a 4xx', async () => {
  let calls = 0
  let fail = [503, 502]
  const issuer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      if (!isTokenAsk(req)) return new Response(null, { status: 404 })
      calls++
      const status = fail.shift()
      return status === undefined ? Response.json({ value: 'tok' }) : new Response(null, { status })
    },
  })
  stops.push(async () => {
    await issuer.stop(true)
  })
  const url = `http://127.0.0.1:${issuer.port}/token?v=1`
  expect(await oidcToken(url, 'b', 'aud')).toBe('tok')
  expect(calls).toBe(3)
  calls = 0
  fail = [503, 503, 503, 503]
  await expect(oidcToken(url, 'b', 'aud')).rejects.toThrow("GitHub's OIDC token: HTTP 503")
  expect(calls).toBe(3)
  calls = 0
  fail = [401]
  await expect(oidcToken(url, 'b', 'aud')).rejects.toThrow("GitHub's OIDC token: HTTP 401")
  expect(calls).toBe(1)
})

// 2026-11-30: a slow minute of GitHub's token endpoint ended four workers
// in a day before they joined. A join, with nothing else to do, waits longer.
it('asks GitHub for a join token past three failed tries, a hello token three at most', async () => {
  let calls = 0
  let fail: number[] = []
  const issuer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      if (new URL(req.url).pathname !== '/token') return new Response(null, { status: 404 })
      calls++
      const status = fail.shift()
      return status === undefined ? Response.json({ value: 'tok' }) : new Response(null, { status })
    },
  })
  stops.push(async () => {
    await issuer.stop(true)
  })
  process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] = `http://127.0.0.1:${issuer.port}/token?v=1`
  process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'req-token'
  process.env['GITHUB_REPOSITORY_ID'] = '11'
  try {
    const proof = githubProof(async () => ({}))
    fail = [503, 503, 503]
    expect(await proof.sign!(['join', R, 'n'])).toBe('tok')
    expect(calls).toBe(4)
    calls = 0
    fail = [503, 503, 503, 503]
    await expect(proof.sign!(['hello', R, 'h'])).rejects.toThrow("GitHub's OIDC token: HTTP 503")
    expect(calls).toBe(3)
  } finally {
    for (const k of [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'GITHUB_REPOSITORY_ID',
    ])
      delete process.env[k]
  }
}, 30_000)

// 2026-10-31, PR #4887: GitHub's token endpoint held one request open, and
// that one try spent the whole 10 s budget, so small#5 never joined.
it('asks GitHub for an OIDC token again when a try hangs, within the same budget', async () => {
  let calls = 0
  const issuer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch(req) {
      if (!isTokenAsk(req)) return new Response(null, { status: 404 })
      calls++
      return calls === 1 ? new Promise<Response>(() => {}) : Response.json({ value: 'tok' })
    },
  })
  stops.push(async () => {
    await issuer.stop(true)
  })
  const started = performance.now()
  expect(await oidcToken(`http://127.0.0.1:${issuer.port}/token?v=1`, 'b', 'aud')).toBe('tok')
  expect(calls).toBe(2)
  expect(performance.now() - started).toBeLessThan(5_000)
}, 30_000)

// A refusal said only its status, and an answer with no token returned
// undefined, which the relay then refused as no token at all.
it("says GitHub's own words when it refuses a token, and an answer that holds none", async () => {
  let answer = (): Response => Response.json({ message: 'audience not allowed' }, { status: 403 })
  const issuer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => answer() })
  stops.push(async () => {
    await issuer.stop(true)
  })
  const url = `http://127.0.0.1:${issuer.port}/token?v=1`
  await expect(oidcToken(url, 'b', 'aud')).rejects.toThrow(
    "GitHub's OIDC token: HTTP 403: audience not allowed",
  )
  answer = () => Response.json({})
  await expect(oidcToken(url, 'b', 'aud')).rejects.toThrow(
    "GitHub's OIDC token: no token in its answer",
  )
})

/** A participant whose relay is a script: `inbox` is what each poll hands over. */
function scripted(id: string) {
  const inbox: RelayMessage[][] = []
  const sent: { to: string; body: unknown }[] = []
  const removed: string[] = []
  const p: Participant = {
    id,
    heartbeatMs: 1000,
    online: true,
    resumed: () => {},
    quiet: () => {},
    send: async (to, body) => void sent.push({ to, body }),
    poll: async () => inbox.shift() ?? [],
    remove: async (w) => void removed.push(w),
    leave: async () => {},
  }
  return { p, inbox, sent, removed }
}

// The relay is not trusted: a join it delivers again, under its id or a new
// one, admitted a worker no one could speak for, and the second hello ended
// the real one.
it('admits a worker’s join once: the relay replaying it, under any id, adds no worker', async () => {
  const w = scripted('w1')
  let info: Record<string, unknown> = {}
  const worker = await sealWorker(async (i) => ((info = i), w.p), R, secretProof('s'), { v: 1 })
  const o = scripted('o')
  const orch = sealOrchestrator(o.p, R, secretProof('s'))
  const joined = (id: string): RelayMessage => ({
    from: 'relay',
    body: { type: 'joined', id, info },
  })
  o.inbox.push([joined('w1')], [joined('w1'), joined('w2')])
  expect((await orch.poll()).map((m) => (m.body as { id: string }).id)).toEqual(['w1'])
  expect(await orch.poll()).toEqual([])
  const hellos = o.sent.filter((s) => (s.body as { type?: string }).type === 'hello')
  expect(hellos.map((s) => s.to)).toEqual(['w1'])
  expect(o.removed).toEqual(['w2'])
  // The worker opens the one hello, and the orchestrator its first body.
  w.inbox.push([{ from: 'orchestrator', body: hellos[0]!.body }])
  expect(await worker.poll()).toEqual([])
  await worker.send('orchestrator', { type: 'ran', task: 't' })
  o.inbox.push([{ from: 'w1', body: w.sent.at(-1)!.body }])
  expect(await orch.poll()).toEqual([{ from: 'w1', body: { type: 'ran', task: 't' } }])
})

it('refuses a worker sealed for another run, whatever run its relay names', async () => {
  const { r } = { r: relay() }
  const o = sealOrchestrator(
    await join(r.url, R, 'orchestrator', null, undefined),
    R,
    secretProof('s'),
  )
  const a = await sealWorker(
    (info) => join(r.url, R, 'worker', info, undefined),
    R2,
    secretProof('s'),
    { v: 1 },
  )
  expect(await o.poll()).toEqual([])
  expect((await until(a)).map((m) => (m.body as { type: string }).type)).toEqual(['refused'])
})

// Twenty joining together: the end of a task was heard 2 s late, each token
// asked for once the last had come.
/** What one ask of GitHub's token endpoint takes here. */
const TOKEN_MS = 100
const JOINERS = 20

const joinRun = 'r1'
const slow = (signMs: number): Proof => ({
  sign: async (parts) => {
    await Bun.sleep(signMs)
    return parts.join('|')
  },
  check: async (token, parts) => token === parts.join('|'),
  mismatch: 'x',
})

const peer = (id: string, over: Partial<Participant>): Participant => ({
  id,
  heartbeatMs: 3_000,
  online: true,
  resumed: () => {},
  quiet: () => {},
  send: async () => {},
  poll: async () => [],
  remove: async () => {},
  leave: async () => {},
  ...over,
})

it('hears a working worker while others join', async () => {
  const toRun: RelayMessage[] = []
  const toWorker = new Map<string, RelayMessage[]>()
  const host = sealOrchestrator(
    peer('host', {
      poll: async () => {
        if (toRun.length === 0) await Bun.sleep(1)
        return toRun.splice(0)
      },
      send: async (to, body) => {
        const q = toWorker.get(to) ?? []
        toWorker.set(to, q)
        q.push({ from: 'orchestrator', body })
      },
    }),
    joinRun,
    slow(TOKEN_MS),
  )
  const start = (id: string): Promise<Participant> =>
    sealWorker(
      async (info) => {
        toRun.push({ from: 'relay', body: { type: 'joined', id, info } })
        return peer(id, {
          poll: async () => toWorker.get(id)?.splice(0) ?? [],
          send: async (_to, body) => void toRun.push({ from: id, body }),
        })
      },
      joinRun,
      slow(0),
      { cores: 4 },
    )

  const busy = await start('busy')
  await host.poll()
  await busy.poll()

  await Promise.all(Array.from({ length: JOINERS }, (_, i) => start(`w${i}`)))
  await busy.send('orchestrator', { type: 'end', task: 'a#build' })

  const at = performance.now()
  let heardAt: number | undefined
  let joined = 0
  while (heardAt === undefined || joined < JOINERS) {
    for (const m of await host.poll()) {
      if (m.from === 'busy') heardAt = performance.now() - at
      else joined++
    }
  }
  // Asked for together, the tokens take one ask, not twenty.
  expect(heardAt).toBeLessThan(5 * TOKEN_MS)
}, 30_000)
