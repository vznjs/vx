// The relay client's dials: how long it tries a relay that answers nothing,
// and what it says when it gives up.

import { createServer } from 'node:http'
import { connect } from 'node:net'
import { afterEach, expect, it } from 'bun:test'
import { serveRelay } from '@vzn/vx-dte-server'
import { join } from '../src/wire.js'
import { R, cleanUp, servers } from './relay-sockets.js'

afterEach(cleanUp)

// PR #4225's run (2026-10-24): a relay that held the socket and then the
// request took 10 s each, and the run failed after 21 s on a bare "The
// operation timed out".
it('gives up on a relay that answers nothing in 10 s in all, and names it', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    // Bun's 10 s default closed the held request first: ECONNRESET at 9.4 s (CI, 2026-11-10).
    idleTimeout: 0,
    fetch: () => new Promise<Response>(() => {}),
  })
  servers.push({ url: '', stop: () => server.stop(true) })
  const url = `http://127.0.0.1:${server.port}`
  const at = performance.now()
  await expect(join(url, R, 'worker', null, undefined)).rejects.toThrow(
    `cannot connect to the relay ${url}: no answer in 10 s`,
  )
  expect(performance.now() - at).toBeLessThan(11_000)
}, 30_000)

// PR #5082's CI (2026-11-07): a Mac worker's dials failed at once, four
// in about 2 s, and it gave up saying "no answer in 10 s": the retries
// spent a fifth of the 10 s, and the words named a wait that never was.
it('spreads its dials over the 10 s, so a relay down for 3 s is still joined', async () => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  const up = Bun.sleep(3_000).then(() => {
    const s = serveRelay({ hostname: '127.0.0.1', port })
    servers.push(s)
  })
  const a = await join(`http://127.0.0.1:${port}`, R, 'orchestrator', null, undefined)
  await up
  await a.leave()
}, 30_000)

it('says why its dials failed, and how many in how long, not a wait that never was', async () => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const url = `http://127.0.0.1:${probe.port}`
  await probe.stop(true)
  const err = (await join(url, R, 'worker', null, undefined).catch((e: unknown) => e)) as Error
  expect(err.message).toMatch(
    new RegExp(`^cannot connect to the relay ${url}: ECONNREFUSED, 4 dials in \\d+\\.\\d s$`),
  )
}, 30_000)

// A token that could not be had was said as a relay that never answered,
// "no answer in 10 s", with the relay up and never asked, after asking
// the token's source, which tries again itself, three more times.
it('says a token it could not get as that, not as a relay that did not answer', async () => {
  const s = serveRelay({ hostname: '127.0.0.1', port: 0 })
  servers.push(s)
  let asked = 0
  const token = (): Promise<string> => (
    asked++,
    Promise.reject(new Error("GitHub's OIDC token: 403"))
  )
  const err = await join(s.url, R, 'orchestrator', null, token).catch((e: unknown) => e)
  expect([(err as Error).message, asked]).toEqual(["GitHub's OIDC token: 403", 1])
})

// Two jobs given one VX_DTE_RUN: the second was told only "relay join: 409
// the session has a host" (2026-12-21).
it('names the run another orchestrator already runs', async () => {
  const s = serveRelay({ hostname: '127.0.0.1', port: 0 })
  servers.push(s)
  const first = await join(s.url, R, 'orchestrator', null, undefined)
  const err = await join(s.url, R, 'orchestrator', null, undefined).catch((e: unknown) => e)
  await first.leave()
  expect((err as Error).message).toBe(
    `another orchestrator already runs ${R} on the relay: give each run its own VX_DTE_RUN`,
  )
})

// Bun's WebSocket reads no proxy variable: on a network that lets nothing
// out but its proxy, no run reached its relay.
it('reaches the relay through the proxy the environment names, NO_PROXY’s hosts aside', async () => {
  const relay = serveRelay({ hostname: '127.0.0.1', port: 0 })
  servers.push(relay)
  const { port } = new URL(relay.url)
  const asked: string[] = []
  const proxy = createServer().on('connect', (req, client, head) => {
    asked.push(req.url!)
    const up = connect(Number(port), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n')
      up.write(head)
      up.pipe(client).pipe(up)
    })
    for (const s of [up, client]) s.on('error', () => s.destroy())
  })
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok))
  const names = ['http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY']
  const was = names.map((n) => [n, process.env[n]] as const)
  for (const n of names) delete process.env[n]
  try {
    process.env['HTTP_PROXY'] = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
    const a = await join(`http://relay.corp:${port}`, R, 'orchestrator', null, undefined)
    await a.leave()
    expect(asked).toEqual([`relay.corp:${port}`])
    process.env['NO_PROXY'] = '127.0.0.1'
    const b = await join(relay.url, crypto.randomUUID(), 'orchestrator', null, undefined)
    await b.leave()
    expect(asked).toHaveLength(1)
  } finally {
    for (const [n, v] of was)
      if (v === undefined) delete process.env[n]
      else process.env[n] = v
    proxy.closeAllConnections()
    proxy.close()
  }
}, 30_000)

// Behind nginx's `location /dte/ { proxy_pass http://relay/; }`: the run signed `/dte/v1/…`, the relay was asked
// `/v1/…`, and every run was refused as not signed by its key.
it('joins a relay a proxy serves under a path', async () => {
  const relay = await serveRelay({ port: 0, hostname: '127.0.0.1', auth: false } as never)
  servers.push(relay)
  const proxy = createServer()
  proxy.on('upgrade', (req, socket, head) => {
    const up = connect(Number(new URL(relay.url).port), '127.0.0.1', () => {
      const lines = req.rawHeaders.flatMap((h, i) =>
        i % 2 === 0 ? [`${h}: ${req.rawHeaders[i + 1]}`] : [],
      )
      up.write(`GET ${req.url!.replace(/^\/dte/, '')} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
      up.write(head)
      up.pipe(socket).pipe(up)
    })
    up.on('error', () => socket.destroy())
    socket.on('error', () => up.destroy())
  })
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok))
  servers.push({ url: '', stop: async () => void proxy.close() })
  const at = `http://127.0.0.1:${(proxy.address() as { port: number }).port}/dte/`
  const o = await join(at, R, 'orchestrator', null, undefined)
  const w = await join(at, R, 'worker', null, undefined)
  await o.send(w.id, 'hi')
  expect((await w.poll()).map((m) => m.body)).toEqual(['hi'])
})
