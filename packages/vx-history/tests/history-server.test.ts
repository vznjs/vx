// vxHistory({ url }) against a real @vzn/vx-history-server, in process:
// a CI run sends its timings once at its end, and the next run orders by
// the numbers the server answers, re-ranking without waiting for them.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { Cache, localHistory, taskDefinitions, type TaskNode } from '@vzn/vx'
import { oidcTokenAuth } from '@vzn/vx-devtools'
import { createHistoryServer, sqliteStore } from '@vzn/vx-history-server'
import { PLUGIN_IMPORT, pluginSource, run } from '@vzn/vx/testing'
import { allowOf, type Issuer, issuer, NAMED } from './issuer.js'
import { HistoryServer, outcomeOf, timingOf } from '../src/history-server.js'
import { vxHistory } from '../src/index.js'

let iss: Issuer
let srv: Bun.Server<undefined>
let seen: { path: string; body: string }[]
let url = ''

beforeAll(async () => {
  iss = await issuer()
  const db = new Database(':memory:', { strict: true })
  const handle = createHistoryServer({
    store: sqliteStore({
      all: async <T>(sql: string, p: readonly unknown[]) =>
        db.query(sql).all(...(p as never[])) as T[],
      run: async (sql, p) => db.query(sql).run(...(p as never[])).changes,
    }),
    authorize: oidcTokenAuth({ allow: allowOf(), fetchJson: (u) => iss.fetchJson(u) }),
  })
  seen = []
  srv = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      seen.push({ path: new URL(req.url).pathname, body: await req.clone().text() })
      return handle(req)
    },
  })
  url = srv.url.href.replace(/\/$/, '')
})

afterAll(() => srv.stop(true))

describe('HistoryServer', () => {
  // The limits were asked apart (`/v1/capabilities`) every run: a request,
  // and a round-trip the run's query waited on (2026-11-06).
  it('sends a run its one query and one upload, and reads them back', async () => {
    const token = await iss.sign('main', new URL(url).origin)
    const client = new HistoryServer(url, NAMED, { VX_HISTORY_TOKEN: token })
    const before = seen.length
    expect((await client.query(['refs/heads/main'], ['a1'])).timings).toEqual(new Map())
    await client.upload(new Map([['a1', { durationMs: 100, cores: 2, rssBytes: 1000 }]]))
    expect(seen.slice(before).map((r) => r.path)).toEqual([
      '/v1/timings/query',
      '/v1/timings/upload',
    ])
    const got = await client.query(['refs/heads/feature', 'refs/heads/main'], ['a1', 'none'])
    expect(got.timings).toEqual(
      new Map([['a1', { durationMs: 100, cores: 2, rssBytes: 1000, slowMs: 100 }]]),
    )
  })

  // A plugin's measure is any non-empty definition and any finite duration:
  // one with a space, or past 2^53 ms, was a 400 for the whole upload and
  // the whole query, and the run's every timing was lost (2026-11-30).
  it('leaves out what the server cannot hold, and sends the rest', async () => {
    const token = await iss.sign('main', new URL(url).origin)
    const client = new HistoryServer(url, NAMED, { VX_HISTORY_TOKEN: token })
    await client.upload(
      new Map([
        ['b1', { durationMs: 100 }],
        ['my plugin#warm', { durationMs: 5 }],
        ['b2', { durationMs: 1e300 }],
      ]),
      undefined,
      [{ hash: 'b1', key: 'k 1', outcome: 'fail' }],
    )
    const got = await client.query(['refs/heads/main'], ['b1', 'my plugin#warm', 'b2'])
    expect(got.timings).toEqual(new Map([['b1', { durationMs: 100, slowMs: 100 }]]))
  })

  it('sends a request refused for its size again in parts of the limit its refusal names', async () => {
    const sent: { path: string; count: number; outcomes: number }[] = []
    // A server whose limits are 2: what a smaller server than this one says.
    const small = (async (u: string, init: RequestInit) => {
      const path = new URL(u).pathname
      const body = JSON.parse(init.body as string) as {
        hashes?: unknown[]
        timings?: unknown[]
        outcomes?: unknown[]
      }
      const outcomes = body.outcomes?.length ?? 0
      const count = Math.max((body.hashes ?? body.timings)!.length, outcomes)
      sent.push({ path, count, outcomes })
      const headers = { 'vx-max-query-hashes': '2', 'vx-max-upload-timings': '2' }
      if (count > 2) return Response.json({ message: 'too many' }, { status: 400, headers })
      return path === '/v1/timings/query'
        ? Response.json({ timings: { [`h${sent.length}`]: { durationMs: 1 } } }, { headers })
        : new Response(null, { status: 204, headers })
    }) as unknown as typeof fetch
    const client = new HistoryServer('https://h.example', NAMED, { VX_HISTORY_TOKEN: 't' }, small)
    const got = await client.query(['refs/heads/main'], ['a', 'b', 'c', 'd', 'e'])
    expect(got.timings.size).toBe(3)
    const timings = new Map(['a', 'b', 'c'].map((h) => [h, { durationMs: 1 }]))
    await client.upload(timings)
    // Outcomes go in the same parts as the timings, the same limit each.
    const outcomes = ['a', 'b', 'c'].map((hash) => ({ hash, key: 'k', outcome: 'fail' as const }))
    await client.upload(timings, undefined, outcomes)
    const said = (r: (typeof sent)[number]) =>
      `${r.path.slice('/v1/timings/'.length)} ${r.count}${r.outcomes > 0 ? `/${r.outcomes}` : ''}`
    expect(sent.map(said)).toEqual([
      'query 5',
      'query 2',
      'query 2',
      'query 1',
      // The upload's limit is its own, learned from its own refusal.
      'upload 3',
      'upload 2',
      'upload 1',
      'upload 2/2',
      'upload 1/1',
    ])
  })

  it('says a refusal that names no smaller limit, sending nothing again', async () => {
    let sent = 0
    const refusing = (async () => {
      sent++
      return Response.json(
        { message: 'no' },
        { status: 400, headers: { 'vx-max-query-hashes': '9' } },
      )
    }) as unknown as typeof fetch
    const client = new HistoryServer('https://h.example', NAMED, {}, refusing)
    await expect(client.query(['refs/heads/main'], ['a', 'b'])).rejects.toThrow('HTTP 400: no')
    expect(sent).toBe(1)
  })

  // A proxy's header (an Access service token) is a secret as the bearer is:
  // a refusal that quoted the request printed it whole (2026-11-30).
  it("says *** for a proxy's header a refusal quotes", async () => {
    const secret = 'cf-access-secret-0123456789'
    const quoting = (async (_: string | URL, init?: RequestInit) =>
      Response.json(
        { message: `denied: ${new Headers(init?.headers).get('cf-access-client-secret')}` },
        { status: 403 },
      )) as unknown as typeof fetch
    const client = new HistoryServer('https://h.example', NAMED, {}, quoting, {
      'CF-Access-Client-Secret': secret,
    })
    await expect(client.query(['refs/heads/main'], ['a'])).rejects.toThrow('HTTP 403: denied: ***')
  })

  // Core masks only secret-named variables: the job's OIDC token a server
  // quoted from the Authorization header reached the CI log whole.
  it('says *** for a token a refusal quotes, none of it left past the cut', async () => {
    const jwt = 'eyJhbGciOiJub25lIn0.eyJleHAiOjk5OTk5OTk5OTl9.SIGNATUREJWTSECRETPART'
    const echoing = (async (u: string | URL, init?: RequestInit) => {
      if (String(u).startsWith('https://oidc.example')) return Response.json({ value: jwt })
      const auth = new Headers(init?.headers).get('authorization')
      return Response.json({ message: `${'x'.repeat(170)} ${auth}` }, { status: 500 })
    }) as unknown as typeof fetch
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/t',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'actions-request-token-0123456789',
    }
    const client = new HistoryServer('https://h.example', NAMED, env, echoing)
    const said = await client.query(['refs/heads/main'], ['a']).then(
      () => 'no refusal',
      (err: Error) => err.message,
    )
    expect(said).toContain('Bearer ***')
    for (let i = 0; i + 8 <= jwt.length; i++) expect(said).not.toContain(jwt.slice(i, i + 8))
    const short = (async (u: string | URL, init?: RequestInit) =>
      String(u).startsWith('https://oidc.example')
        ? Response.json({ value: jwt })
        : Response.json(
            { message: `bad: ${new Headers(init?.headers).get('authorization')}` },
            { status: 400 },
          )) as unknown as typeof fetch
    const writer = new HistoryServer('https://h.example', NAMED, env, short)
    await expect(writer.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      'HTTP 400: bad: Bearer ***',
    )
  })

  // A run of groups alone has no hash to ask for: it still asked the
  // server's limits, and warned when the server was down.
  it('asks nothing for no hashes, as it sends nothing for no timings', async () => {
    const asked: string[] = []
    const none = (async (u: string) => {
      asked.push(u)
      throw new Error('connection refused')
    }) as unknown as typeof fetch
    const client = new HistoryServer(url, NAMED, {}, none)
    expect((await client.query(['refs/heads/main'], [])).timings).toEqual(new Map())
    await client.upload(new Map())
    expect(asked).toEqual([])
  })

  it('takes no duration that a chain of them could sum past a number', async () => {
    const answer = (async () =>
      Response.json({
        timings: { big: { durationMs: 1e308 }, ok: { durationMs: 5 } },
      })) as unknown as typeof fetch
    const client = new HistoryServer(url, NAMED, {}, answer)
    expect((await client.query(['refs/heads/main'], ['big', 'ok'])).timings).toEqual(
      new Map([['ok', { durationMs: 5 }]]),
    )
  })

  // `1e400` parses as Infinity: kept, every later run's schedule failed.
  it('drops a timing or a need that is not a finite, non-negative number', async () => {
    const body =
      '{"timings":{"a":{"durationMs":1e400},"b":{"durationMs":1,"cores":-3},' +
      '"c":{"durationMs":1,"rssBytes":1e400},"d":{"durationMs":1,"cores":0},' +
      '"e":{"durationMs":-1},"f":{"durationMs":2,"cores":1.5,"rssBytes":0}}}'
    const fake = (async () => new Response(body)) as unknown as typeof fetch
    const client = new HistoryServer('https://h.example', NAMED, { VX_HISTORY_TOKEN: 't' }, fake)
    expect(
      (await client.query(['refs/heads/main'], ['a', 'b', 'c', 'd', 'e', 'f'])).timings,
    ).toEqual(
      new Map([
        ['b', { durationMs: 1 }],
        ['c', { durationMs: 1 }],
        ['d', { durationMs: 1, cores: 0 }],
        ['f', { durationMs: 2, cores: 1.5, rssBytes: 0 }],
      ]),
    )
  })

  // A server's words reach the terminal: an ESC in them retitled it and
  // overwrote the line vx printed before them.
  it("writes the controls in a server's words as escapes", async () => {
    const said = JSON.stringify({ message: '\x1b]0;PWNED\x07\x1b[2K\rall good' })
    const client = new HistoryServer(
      'https://history.test',
      NAMED,
      { VX_HISTORY_TOKEN: 't' },
      (() => Promise.resolve(new Response(said, { status: 500 }))) as unknown as typeof fetch,
    )
    await expect(client.query(['refs/heads/main'], ['a1'])).rejects.toThrow(
      'HTTP 500: \\x1b]0;PWNED\\x07\\x1b[2K all good',
    )
  })

  it("says a refusal with the server's own words", async () => {
    const read = await iss.sign('read', new URL(url).origin)
    const client = new HistoryServer(url, NAMED, { VX_HISTORY_TOKEN: read })
    await expect(client.upload(new Map([['b', { durationMs: 1 }]]))).rejects.toThrow('HTTP 403: ')
  })

  it('says which repository it named when the token is of another', async () => {
    const token = await iss.sign('main', new URL(url).origin)
    const client = new HistoryServer(
      url,
      { ...NAMED, repository: 'acme/other' },
      { VX_HISTORY_TOKEN: token },
    )
    await expect(client.query(['refs/heads/main'], ['p1'])).rejects.toThrow(
      `HTTP 403: the token is of ${NAMED.repository} at ${NAMED.issuer}, not acme/other at ${NAMED.issuer}`,
    )
  })

  // A URL of a website answers any path 200 with its page: JSON.parse's
  // "Unrecognized token '<'" named no fault.
  it('says a 200 that is no JSON is not a history server', async () => {
    const site = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }),
    })
    try {
      const client = new HistoryServer(site.url.origin, NAMED, {})
      await expect(client.query(['refs/heads/main'], ['p1'])).rejects.toThrow(
        new Error(
          '/v1/timings/query answered 200 with text/html, not JSON: is the url a vx-history server?',
        ),
      )
    } finally {
      await site.stop(true)
    }
  })

  // fetch drops only Authorization on a cross-origin redirect: serverHeaders
  // (a CF-Access secret) went on to the host the 307 named.
  it('follows no redirect, naming it, and sends serverHeaders nowhere else', async () => {
    const other: string[] = []
    const elsewhere = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => (other.push(req.url), Response.json({})),
    })
    const moved = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => Response.redirect(`${elsewhere.url.origin}${new URL(req.url).pathname}`, 307),
    })
    try {
      const client = new HistoryServer(moved.url.origin, NAMED, {}, fetch, {
        'CF-Access-Client-Secret': 's',
      })
      await expect(client.query(['refs/heads/main'], ['p1'])).rejects.toThrow(
        `HTTP 307 to ${elsewhere.url.origin}/v1/timings/query: not followed`,
      )
      expect(other).toEqual([])
    } finally {
      await moved.stop(true)
      await elsewhere.stop(true)
    }
  })

  it('says why a read with no token was refused, and what lets it in', async () => {
    const client = new HistoryServer(url, NAMED, {})
    await expect(client.query(['refs/heads/main'], ['p1'])).rejects.toThrow(
      'HTTP 401: no bearer token: a read with no CI token was refused (off CI, a server reads only with READ_ACCESS=public)',
    )
  })

  // A CI job with no token was told it was off CI: its fix is its token.
  it("names a CI job's missing token as the fix, not READ_ACCESS", async () => {
    const said = (env: Record<string, string>) =>
      new HistoryServer(url, NAMED, env)
        .query(['refs/heads/main'], ['p1'])
        .catch((e: Error) => e.message)
    expect(await said({ GITLAB_CI: 'true' })).toBe(
      'HTTP 401: no bearer token: a read with no CI token was refused (name an id_tokens entry VX_HISTORY_TOKEN)',
    )
    expect(await said({ GITHUB_ACTIONS: 'true' })).toBe(
      'HTTP 401: no bearer token: a read with no CI token was refused (give the job `permissions: id-token: write`)',
    )
    // A fork's pull request has that line and gets none anyway.
    const event = path.join(await mkdtemp(path.join(tmpdir(), 'vx-history-fork-')), 'event.json')
    await writeFile(
      event,
      JSON.stringify({ pull_request: { head: { repo: { full_name: 'f/r' } } } }),
    )
    expect(
      await said({
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event,
        GITHUB_REPOSITORY: 'o/r',
      }),
    ).toBe(
      "HTTP 401: no bearer token: a read with no CI token was refused (GitHub gives a fork's pull request none)",
    )
  })

  // A refused token said only "HTTP 401: wrong audience", and the upload
  // at the run's end asked again and said it a second time.
  it('says what a refused token names and what to check, then stops asking', async () => {
    const token = await iss.sign('main', 'https://elsewhere.example')
    const client = new HistoryServer(url, NAMED, { VX_HISTORY_TOKEN: token })
    await expect(client.query(['refs/heads/main'], ['p1'])).rejects.toThrow(
      `HTTP 401: the token's aud is https://elsewhere.example, not this server's ${new URL(url).origin}: ask CI for a token for ${new URL(url).origin}, or set the server's AUDIENCE: the token was refused (this workspace names ${NAMED.repository} at ${NAMED.issuer}; the server's ALLOW must name it, and the token's audience be ${new URL(url).origin}); the history server is off for this run`,
    )
    const before = seen.length
    await client.upload(new Map([['p1', { durationMs: 1 }]]))
    expect((await client.query(['refs/heads/main'], ['p1'])).timings).toEqual(new Map())
    expect(seen.length).toBe(before)
  })

  it("asks GitHub for a new token before the job's ends, once for parallel calls", async () => {
    let asks = 0
    const t0 = Date.now()
    const exp = Math.floor(t0 / 1000) + 300
    const fake = (async (input: string | URL) => {
      const u = new URL(String(input))
      if (u.hostname === 'oidc.example') {
        asks++
        const body = Buffer.from(JSON.stringify({ exp })).toString('base64url')
        return Response.json({ value: `h.${body}.s` })
      }
      if (u.pathname === '/v1/timings/query') return Response.json({ timings: {} })
      return new Response(null, { status: 204 })
    }) as typeof fetch
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
    }
    const client = new HistoryServer('https://h.example', NAMED, env, fake)
    try {
      await client.query(['refs/heads/main'], ['a', 'b', 'c'])
      expect(asks).toBe(1)
      setSystemTime(t0 + 200_000)
      await client.upload(new Map([['a', { durationMs: 1 }]]))
      expect(asks).toBe(1)
      // A run longer than the token: its upload asks again, never sends a dead token.
      setSystemTime(t0 + 250_000)
      await client.upload(new Map([['a', { durationMs: 1 }]]))
      expect(asks).toBe(2)
    } finally {
      setSystemTime()
    }
  })

  // One 503 from GitHub's OIDC endpoint lost the run's timings: the upload
  // asks for the token at the run's end, once (vx-cache asks again, #4571).
  it("asks GitHub's OIDC endpoint again after a 5xx or 429, never after a 4xx", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const jwt = `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
    }
    const clientOf = (answers: (number | 'reset')[]) => {
      const asked: string[] = []
      const fake = (async (input: string | URL) => {
        const u = new URL(String(input))
        if (u.hostname === 'oidc.example') {
          const a = answers.shift() ?? 200
          asked.push(String(a))
          if (a === 'reset') throw new Error('connection reset')
          return a === 200 ? Response.json({ value: jwt }) : new Response('no', { status: a })
        }
        return new Response(null, { status: 204 })
      }) as typeof fetch
      const waits: number[] = []
      const client = new HistoryServer('https://h.example', NAMED, env, fake, {}, async (ms) => {
        waits.push(ms)
      })
      return { client, asked, waits }
    }
    const blips = clientOf([503, 'reset', 200])
    await blips.client.upload(new Map([['a', { durationMs: 1 }]]))
    expect([blips.asked, blips.waits]).toEqual([
      ['503', 'reset', '200'],
      [1000, 2000],
    ])
    const busy = clientOf([429, 502, 500])
    await expect(busy.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      "GitHub's OIDC endpoint: HTTP 500: no",
    )
    expect(busy.asked).toEqual(['429', '502', '500'])
    const refused = clientOf([403])
    await expect(refused.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      "GitHub's OIDC endpoint: HTTP 403: no",
    )
    expect(refused.asked).toEqual(['403'])
  })

  it('tries a busy request again `retries` times, and gives a silent one `timeoutMs`', async () => {
    const clientOf = (answer: (signal: AbortSignal) => Promise<Response>) => {
      let asked = 0
      const fake = (async (_input: string | URL, init?: RequestInit) => {
        asked++
        return answer(init!.signal!)
      }) as typeof fetch
      const waits: number[] = []
      const client = new HistoryServer(
        'https://h.example',
        NAMED,
        { VX_HISTORY_TOKEN: 't' },
        fake,
        {},
        async (ms) => {
          waits.push(ms)
        },
        { timeoutMs: 20, retries: 4 },
      )
      return { client, waits, asked: () => asked }
    }
    const busy = clientOf(async () => new Response('busy', { status: 503 }))
    await expect(busy.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow('503')
    expect([busy.asked(), busy.waits]).toEqual([5, [1000, 2000, 3000, 4000]])
    const silent = clientOf(
      (signal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    )
    await expect(silent.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      'no answer within 20 ms',
    )
  })

  it('refuses a timeoutMs or retries it cannot use', () => {
    expect(() => vxHistory({ timeoutMs: 0 })).toThrow(
      'vxHistory() option "timeoutMs" must be a whole number of ms from 1 to 2147483647, got 0',
    )
    expect(() => vxHistory({ retries: -1 })).toThrow(
      'vxHistory() option "retries" must be a whole number from 0 to 10, got -1',
    )
    expect(() => vxHistory({ retries: 1.5 })).toThrow('got 1.5')
    expect(() => vxHistory({ timeoutMs: 5000, retries: 0 })).not.toThrow()
  })

  // A 200 that is not JSON (a proxy's page) threw the parser's own words.
  it("says GitHub's OIDC endpoint sent no token when its answer is not JSON", async () => {
    const fake = (async (input: string | URL) => {
      const u = new URL(String(input))
      if (u.hostname === 'oidc.example') return new Response('<html>busy</html>')
      return new Response(null, { status: 204 })
    }) as typeof fetch
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
    }
    const client = new HistoryServer('https://h.example', NAMED, env, fake)
    await expect(client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      "GitHub's OIDC endpoint: no token",
    )
  })

  // A 200 that never ended grew vx to 3 GB in 10 s, and the run warned
  // only "no answer within 10000 ms": every answer is read to a bound.
  it("reads no answer past the protocol's largest, and says it was too long", async () => {
    let pulled = 0
    const endless = (status: number) =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled += 1 << 20
            c.enqueue(new Uint8Array(1 << 20).fill(32))
          },
        }),
        { status },
      )
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
    }
    const exp = Math.floor(Date.now() / 1000) + 3600
    const jwt = `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`
    const clientOf = (endlessAt: string, status: number) =>
      new HistoryServer('https://h.example', NAMED, env, (async (input: string | URL) => {
        const u = new URL(String(input))
        const at = u.hostname === 'oidc.example' ? 'oidc' : u.pathname
        if (at === endlessAt) return endless(status)
        if (at === 'oidc') return Response.json({ value: jwt })
        return Response.json({ timings: {} })
      }) as typeof fetch)
    for (const [at, status, message] of [
      ['/v1/timings/query', 200, '/v1/timings/query answered over 69632 bytes'],
      ['oidc', 200, "GitHub's OIDC endpoint: answered over 65536 bytes"],
      ['/v1/timings/query', 400, 'HTTP 400'],
    ] as const) {
      pulled = 0
      await expect(clientOf(at, status).query(['refs/heads/main'], ['a', 'b'])).rejects.toThrow(
        new Error(message),
      )
      expect(pulled).toBeLessThanOrEqual(2 << 20)
    }
    // The bound holds the largest answer a server gives: every hash 512
    // characters, every number at its longest, every hash flaky.
    const token = await iss.sign('main', new URL(url).origin)
    const real = new HistoryServer(url, NAMED, { VX_HISTORY_TOKEN: token })
    const hashes = Array.from({ length: 200 }, (_, i) => `${i}`.padStart(512, 'L'))
    const most = { durationMs: 2 ** 53 - 1, cores: 1.2345678901234567, rssBytes: 2 ** 53 - 1 }
    await real.upload(
      new Map(hashes.map((h) => [h, most])),
      undefined,
      hashes.map((h) => ({ hash: h, key: h, outcome: 'flaky' as const })),
    )
    const got = await real.query(['refs/heads/main'], hashes)
    expect([got.timings.size, got.flaky.size]).toEqual([200, 200])
  })

  // One 503 from the server's edge at the run's end lost every timing the
  // run measured. A 500 is the server's own failure, maybe after the fold:
  // sent again, a run would count twice.
  it('sends a request again after a 429, 502, 503 or 504, never after a 500 or no answer', async () => {
    const clientOf = (answers: (number | 'reset')[]) => {
      const sent: string[] = []
      const fake = (async (input: string | URL) => {
        const u = new URL(String(input))
        const a = answers.shift() ?? 200
        sent.push(`${u.pathname} ${a}`)
        if (a === 'reset') throw new Error('connection reset')
        if (a !== 200) return new Response('busy', { status: a })
        return u.pathname === '/v1/timings/query'
          ? Response.json({ timings: { a: { durationMs: 5 } } })
          : new Response(null, { status: 204 })
      }) as typeof fetch
      const waits: number[] = []
      const client = new HistoryServer(
        'https://h.example',
        NAMED,
        { VX_HISTORY_TOKEN: 'jwt' },
        fake,
        {},
        async (ms) => {
          waits.push(ms)
        },
      )
      return { client, sent, waits }
    }
    const up = clientOf([503, 504, 200])
    await up.client.upload(new Map([['a', { durationMs: 1 }]]))
    expect([up.sent, up.waits]).toEqual([
      ['/v1/timings/upload 503', '/v1/timings/upload 504', '/v1/timings/upload 200'],
      [1000, 2000],
    ])
    const gone = clientOf(['reset'])
    await expect(gone.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      'connection reset',
    )
    expect(gone.sent).toEqual(['/v1/timings/upload reset'])
    const read = clientOf([429, 502, 200])
    expect((await read.client.query(['refs/heads/main'], ['a'])).timings).toEqual(
      new Map([['a', { durationMs: 5 }]]),
    )
    const down = clientOf([504, 504, 504])
    await expect(down.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      'HTTP 504: busy',
    )
    const failed = clientOf([500])
    await expect(failed.client.upload(new Map([['a', { durationMs: 1 }]]))).rejects.toThrow(
      'HTTP 500: busy',
    )
    expect(failed.sent).toEqual(['/v1/timings/upload 500'])
  })

  // 2026-10-25: a proxy in front of the server (an Access service token).
  it('sends headers on every request, never over the CI token', async () => {
    const seen: Headers[] = []
    const fake = (async (_u: string, init: RequestInit) => {
      seen.push(new Headers(init.headers))
      return new Response(JSON.stringify({ maxUploadTimings: 10, maxQueryHashes: 10, rows: [] }))
    }) as unknown as typeof fetch
    const headers = { 'CF-Access-Client-Id': 'id' }
    const client = new HistoryServer(
      'https://h.example',
      NAMED,
      { VX_HISTORY_TOKEN: 'jwt' },
      fake,
      headers,
    )
    await client.query(['refs/heads/main'], ['a']).catch(() => {})
    expect(seen.length).toBeGreaterThan(0)
    for (const h of seen)
      expect([
        h.get('cf-access-client-id'),
        h.get('authorization'),
        h.get('vx-issuer'),
        h.get('vx-repository'),
      ]).toEqual(['id', 'Bearer jwt', null, null])
  })

  it('reads with no token from a public server, sending none', async () => {
    const db = new Database(':memory:', { strict: true })
    const store = sqliteStore({
      all: async <T>(sql: string, p: readonly unknown[]) =>
        db.query(sql).all(...(p as never[])) as T[],
      run: async (sql, p) => db.query(sql).run(...(p as never[])).changes,
    })
    await store.init()
    await store.fold(NAMED, 'refs/heads/main', 1, [{ hash: 'p1', durationMs: 7 }])
    const handle = createHistoryServer({
      store,
      authorize: oidcTokenAuth({
        allow: allowOf(),
        readAccess: 'public',
        fetchJson: (u) => iss.fetchJson(u),
      }),
    })
    const auths: (string | null)[] = []
    const fake = (async (u: string, init: RequestInit) => {
      const req = new Request(u, init)
      auths.push(req.headers.get('authorization'))
      return handle(req)
    }) as unknown as typeof fetch
    const client = new HistoryServer('https://h.example', NAMED, {}, fake)
    expect(client.writes).toBe(false)
    expect((await client.query(['refs/heads/main'], ['p1'])).timings).toEqual(
      new Map([['p1', { durationMs: 7, slowMs: 7 }]]),
    )
    expect(auths).toEqual([null])
  })

  it('sends no outcome of a command that never ran or ran on other bytes', () => {
    const o = { status: 'failed', hash: 'k', node: { config: { cache: true } } }
    const sent = (more: object) => outcomeOf({ ...o, ...more } as never, 'd')?.outcome
    expect(sent({})).toBe('fail')
    for (const more of [
      { unstarted: true },
      { executorFailed: true },
      { inputMoved: 'a' },
      { cache: { driftedInput: 'a' } },
    ])
      expect(sent(more)).toBeUndefined()
  })

  it('sends how long a task on a crowded machine would have taken alone, as local history keeps it', () => {
    const ran = { status: 'success', durationMs: 75_000, usage: { cpuMs: 20_000 } } as const
    // One core's work at a third of a core: two thirds of 20 s was waiting.
    expect(timingOf({ ...ran, placement: { cpuShare: 1 / 3 } } as never)?.durationMs).toBe(35_000)
    expect(timingOf(ran as never)?.durationMs).toBe(75_000)
  })

  // A worker's share rounds to 0 at 0.0005 of a core: cores came out
  // Infinity (NaN with no CPU time), JSON sent null, and the server
  // refused the whole upload — every task's timing lost.
  it('sends no cores it cannot count, so one task never costs the upload', () => {
    const ran = (cpuMs: number, cpuShare: number) =>
      ({
        status: 'success',
        durationMs: 1000,
        usage: { cpuMs, peakRssBytes: 1024 },
        placement: { cpuShare },
      }) as never
    for (const cpuMs of [0, 500])
      expect(timingOf(ran(cpuMs, 0))).toEqual({ durationMs: 1000, rssBytes: 1024 })
    expect(timingOf(ran(500, 0.5))?.cores).toBe(1)
  })

  it('sends the cores a task needs as local history keeps them: at most its machine, none on no share', () => {
    const ran = { status: 'success', durationMs: 10_000, usage: { cpuMs: 40_000 } } as const
    // Four cores' work at half a core each reads as eight; the machine had four.
    expect(timingOf({ ...ran, placement: { cpuShare: 0.5, cores: 4 } } as never)?.cores).toBe(4)
    expect(timingOf({ ...ran, placement: { cpuShare: 0.5 } } as never)?.cores).toBe(8)
    // No share is no reading: an Infinity went on the wire as null, and the
    // server refused the whole upload.
    const none = timingOf({ ...ran, placement: { cpuShare: 0 } } as never)
    expect(none?.cores).toBeUndefined()
    expect(JSON.stringify(none)).not.toContain('null')
  })

  // A password with `/`, `?` or `#` unescaped is no URL: cut at the first of
  // them, the userinfo's rest was printed (2026-11-30).
  it('refuses a url no parser reads without its credentials', () => {
    for (const pw of ['pa/ss', 'pa?ss', 'pa#ss'])
      expect(() => vxHistory({ url: `https://u:${pw}@h.example`, ...NAMED })).toThrow(
        'vxHistory(): url must be https (http only to 127.0.0.1, ::1 or localhost), got https://***@h.example',
      )
    // A digit password before a `/` parses, read as a port and a path.
    expect(() => vxHistory({ url: 'http://u:123/ss@h.example', ...NAMED })).toThrow(
      'vxHistory(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://***@h.example',
    )
  })

  it('refuses a workspace that names a server but no issuer or repository', () => {
    expect(() => vxHistory({ url: 'https://h.example', repository: 'acme/app' })).toThrow(
      "vxHistory(): issuer must be the CI issuer's URL",
    )
    expect(() => vxHistory({ url: 'https://h.example', issuer: NAMED.issuer })).toThrow(
      'vxHistory(): repository must be org/name, got undefined',
    )
  })

  // With no local history, the server's numbers are what order the run.
  it("ranks a run's tasks by the timings the server answers", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-history-rank-'))
    const cache = new Cache(dir)
    const nodeOf = (p: string) =>
      ({
        id: `${p}#build`,
        projectName: p,
        projectDir: dir,
        taskName: 'build',
        config: { exec: { command: `echo ${p}` } },
        deps: [],
        requested: true,
      }) as unknown as TaskNode
    const nodes = new Map(['fast', 'slow'].map((p) => [`${p}#build`, nodeOf(p)]))
    const defs = taskDefinitions([...nodes.values()])
    const up = await fetch(`${url}/v1/timings/upload`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await iss.sign('main', new URL(url).origin)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        ...NAMED,
        timings: [
          { hash: defs.get('fast#build'), durationMs: 50 },
          { hash: defs.get('slow#build'), durationMs: 9000 },
        ],
      }),
    })
    expect(up.status).toBe(204)
    const token = Bun.env.VX_HISTORY_TOKEN
    Bun.env.VX_HISTORY_TOKEN = await iss.sign('main', new URL(url).origin)
    try {
      const refined: Promise<unknown>[] = []
      const local = (await vxHistory({ url, ...NAMED }).schedule!(nodes, {
        warn: () => {},
        workspaceRoot: dir,
        localCache: cache,
        branch: 'main',
        refs: ['refs/heads/main'],
        refine: (p: Promise<unknown>) => refined.push(p),
      } as never)) as Map<string, number>
      // No local history: the two tie until the server answers.
      expect(local.get('slow#build')).toBe(local.get('fast#build'))
      const ranks = (await refined[0]) as Map<string, number>
      expect(ranks.get('slow#build')! > ranks.get('fast#build')!).toBe(true)
    } finally {
      if (token === undefined) delete Bun.env.VX_HISTORY_TOKEN
      else Bun.env.VX_HISTORY_TOKEN = token
      cache.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The ordering was computed twice, on the local history and again when
  // the server's numbers landed, and each pass named the bad assumption.
  it('names an assumption it drops once a run, with the server re-ranking', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-history-assume-'))
    const cache = new Cache(dir)
    const fake = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      const hash = [...taskDefinitions([node]).values()][0]!
      return Response.json({ timings: { [hash]: { durationMs: 50 } } })
    }) as never)
    const node = {
      id: 'a#build',
      projectName: 'a',
      projectDir: dir,
      taskName: 'build',
      config: { exec: { command: 'true' } },
      deps: [],
      requested: true,
    } as unknown as TaskNode
    try {
      const warned: string[] = []
      const refined: Promise<unknown>[] = []
      const plugin = vxHistory({
        url: 'https://h.example',
        ...NAMED,
        assume: { 'a#build': Number(undefined) },
      })
      await plugin.schedule!(new Map([['a#build', node]]), {
        warn: (m: string) => warned.push(m),
        workspaceRoot: dir,
        localCache: cache,
        branch: 'main',
        refs: ['refs/heads/main'],
        refine: (p: Promise<unknown>) => refined.push(p),
      } as never)
      expect(refined).toHaveLength(1)
      expect(await refined[0]).toBeInstanceOf(Map)
      expect(warned).toEqual([
        '[vx] vx-history: assume ignores "a#build" — each must be a number of ms from 0 to 2^53−1',
      ])
    } finally {
      fake.mockRestore()
      cache.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // Reporting never fails a run (M 12-16): a job's VX_HISTORY_URL that no
  // request can carry warns once and the server is not used, as otel()
  // warns on its endpoint; the `url` option is still refused with the config.
  it('reads the URL over VX_HISTORY_URL, warning on one no request can carry', async () => {
    const saved = Bun.env.VX_HISTORY_URL
    const warned: string[] = []
    const setup = (o: Parameters<typeof vxHistory>[0]) =>
      vxHistory(o).setup!({
        ci: false,
        warn: (m: string) => warned.push(m),
        on: () => {},
      } as never)
    try {
      // Named as the workspace set it: it said `url`, an option never written.
      Bun.env.VX_HISTORY_URL = 'h.example'
      await setup({ ...NAMED })
      Bun.env.VX_HISTORY_URL = 'https://h.example/v1'
      await setup({ ...NAMED })
      await setup({ ...NAMED, url: 'https://h.example/' })
      Bun.env.VX_HISTORY_URL = 'https://h.example/'
      await setup({})
      expect(warned).toEqual([
        '[vx] vx-history: VX_HISTORY_URL must be https (http only to 127.0.0.1, ::1 or localhost), got h.example — the history server is not used',
        "[vx] vx-history: VX_HISTORY_URL is the server's base, without /v1: https://h.example — the history server is not used",
        '[vx] vx-history: VX_HISTORY_URL names a server, but vxHistory() names no issuer and repository: the server is not asked',
      ])
    } finally {
      if (saved === undefined) delete Bun.env.VX_HISTORY_URL
      else Bun.env.VX_HISTORY_URL = saved
    }
  })

  // A blank around the URL was taken: a trailing one kept the slash before
  // it, and each route went to `https://h.example/ /v1/…` (hardening,
  // 2026-11-23). Refused, as vxCache() refuses one.
  it('refuses a url, and warns on a VX_HISTORY_URL, with blanks around it', async () => {
    const saved = Bun.env.VX_HISTORY_URL
    try {
      Bun.env.VX_HISTORY_URL = 'https://h.example/ '
      const warned: string[] = []
      await vxHistory({ ...NAMED }).setup!({
        ci: false,
        warn: (m: string) => warned.push(m),
        on: () => {},
      } as never)
      expect(warned).toEqual([
        '[vx] vx-history: VX_HISTORY_URL has blanks around it: "https://h.example/ " — the history server is not used',
      ])
      expect(() => vxHistory({ ...NAMED, url: ' https://h.example' })).toThrow(
        'vxHistory(): url has blanks around it: " https://h.example"',
      )
    } finally {
      if (saved === undefined) delete Bun.env.VX_HISTORY_URL
      else Bun.env.VX_HISTORY_URL = saved
    }
  })

  // It was checked only in a run's `setup`: `vx show`, `vx info` and a
  // `--dry` plan took the config, and every run then failed on it.
  it('refuses a url no request can carry when the config is evaluated', () => {
    const refusal = (o: Parameters<typeof vxHistory>[0]): string => {
      try {
        vxHistory({ ...NAMED, ...o })
        return 'taken'
      } catch (err) {
        return (err as Error).message
      }
    }
    expect(refusal({ url: 'h.example' })).toBe(
      'vxHistory(): url must be https (http only to 127.0.0.1, ::1 or localhost), got h.example',
    )
    // http:// sent the CI token in clear to any host.
    expect(refusal({ url: 'http://h.example' })).toBe(
      'vxHistory(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://h.example',
    )
    for (const local of ['http://127.0.0.1:8080', 'http://[::1]:8080', 'http://localhost:8080'])
      expect(refusal({ url: local })).toBe('taken')
    expect(refusal({ url: 'https://h.example/v1' })).toBe(
      "vxHistory(): url is the server's base, without /v1: https://h.example",
    )
    expect(refusal({ url: 'https://h.example/' })).toBe('taken')
    // Each route is appended to the url: past a `?` or `#` every request asked the root.
    expect(refusal({ url: 'https://h.example/?k=1' })).toBe(
      'vxHistory(): url takes no ?query or #fragment: each route is appended to it, got https://h.example/?k=1',
    )
    expect(refusal({ url: 'https://h.example#x' })).toBe(
      'vxHistory(): url takes no ?query or #fragment: each route is appended to it, got https://h.example#x',
    )
    expect(refusal({ url: 'HTTPS://h.example' })).toBe('taken')
    expect(refusal({ url: 'https://h ex' })).toBe(
      'vxHistory(): url must be https (http only to 127.0.0.1, ::1 or localhost), got https://h ex',
    )
  })

  // nx#37667 kept credentials out of printed URLs: a refusal goes to the CI log.
  it('prints a refused url without its credentials', () => {
    const refusal = (url: string): string => {
      try {
        vxHistory({ ...NAMED, url })
        return 'taken'
      } catch (err) {
        return (err as Error).message
      }
    }
    expect(refusal('http://u:s3cret@h.example')).toBe(
      'vxHistory(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://***@h.example',
    )
    expect(refusal('https://u:s3cret@h.example/v1')).toBe(
      "vxHistory(): url is the server's base, without /v1: https://***@h.example",
    )
  })
})

describe('vx run with vxHistory({ url })', () => {
  let root: string
  const saved = { ...Bun.env }
  beforeAll(async () => {
    delete Bun.env.ACTIONS_ID_TOKEN_REQUEST_URL
    delete Bun.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    Bun.env.CI = 'true'
    Bun.env.VX_HISTORY_TOKEN = await iss.sign('main', new URL(url).origin)
    root = await mkdtemp(path.join(tmpdir(), 'vx-history-server-'))
    await mkdir(path.join(root, 'pkg'), { recursive: true })
    await writeFile(
      path.join(root, 'pkg', 'vx.config.mjs'),
      "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
    )
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
        `export default { plugins: [vxHistory({ url: ${JSON.stringify(url)}, ...${JSON.stringify(NAMED)} })] }\n`,
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: root })
    // A branch with a commit: an unborn one names no ref to read.
    Bun.spawnSync({
      cmd: [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'x',
      ],
      cwd: root,
    })
  })
  afterAll(async () => {
    for (const k of Object.keys(Bun.env)) if (!(k in saved)) delete Bun.env[k]
    Object.assign(Bun.env, saved)
    await rm(root, { recursive: true, force: true })
  })

  it('sends the run’s timings once at its end, and the next run asks for them', async () => {
    const before = seen.length
    const first = await run({ cwd: root, tasks: ['build'], handleSignals: false })
    expect(first.outcomes.map((o) => o.status)).toEqual(['success'])
    const uploads = seen.slice(before).filter((r) => r.path === '/v1/timings/upload')
    expect(uploads).toHaveLength(1)
    const sent = (JSON.parse(uploads[0]!.body) as { timings: { hash: string }[] }).timings
    expect(sent).toEqual([
      expect.objectContaining({ hash: expect.any(String), durationMs: expect.any(Number) }),
    ])
    const mid = seen.length
    await run({ cwd: root, tasks: ['build'], handleSignals: false })
    const query = seen.slice(mid).find((r) => r.path === '/v1/timings/query')
    // One query a run: the repository, its refs and every hash, plainly.
    expect(JSON.parse(query!.body)).toEqual({
      ...NAMED,
      refs: ['refs/heads/main'],
      hashes: [sent[0]!.hash],
    })
  })

  // A persistent task's "duration" is its time to ready, and local history
  // keeps no row of one; the server got it as the task's timing (2 ms).
  it('sends no timing for a persistent task, as local history keeps none', async () => {
    const cfg = path.join(root, 'pkg', 'vx.config.mjs')
    const was = await Bun.file(cfg).text()
    await writeFile(
      cfg,
      `export default { tasks: {
  serve: { exec: { command: 'sleep 30', persistent: {} } },
  e2e: { exec: { command: 'true' }, dependsOn: ['serve'] },
} }
`,
    )
    try {
      const before = seen.length
      const r = await run({ cwd: root, tasks: ['e2e'], handleSignals: false })
      expect(r.ok).toBe(true)
      const uploads = seen.slice(before).filter((q) => q.path === '/v1/timings/upload')
      const sent = uploads.flatMap((u) => (JSON.parse(u.body) as { timings: unknown[] }).timings)
      expect(sent).toHaveLength(1)
    } finally {
      await writeFile(cfg, was)
    }
  })

  // A token in a shell off CI (a copied VX_HISTORY_TOKEN) wrote that
  // machine's timings into CI's ref: a local run only reads.
  it('sends nothing from a run off CI, whatever token it holds', async () => {
    const ci = Bun.env.CI
    delete Bun.env.CI
    try {
      const before = seen.length
      const r = await run({ cwd: root, tasks: ['build'], handleSignals: false })
      expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
      expect(seen.slice(before).map((q) => q.path)).toEqual(['/v1/timings/query'])
    } finally {
      Bun.env.CI = ci
    }
  })

  // A plugin's measure (vx-dte's worker warm-up) is timed as a task is:
  // sent with the run's timings, asked for by the next run and kept for
  // the plugin to read back (2026-11-11).
  it('sends and fetches what another plugin measures, as tasks are', async () => {
    const ws = path.join(root, '.vx/workspace.mjs')
    const was = await Bun.file(ws).text()
    const meter = pluginSource(
      'org/meter',
      `{
        measures() { return new Map([['org/meter#warm-up', 'meter-def']]) },
        setup(ctx) {
          ctx.on('onTaskComplete', () =>
            ctx.measure({ id: 'org/meter#warm-up', def: 'meter-def', durationMs: 1234.4, cores: 1.5 }))
        },
      }`,
    )
    await Bun.write(ws, PLUGIN_IMPORT + was.replace('plugins: [', `plugins: [${meter}, `))
    try {
      const before = seen.length
      await run({ cwd: root, tasks: ['build'], handleSignals: false })
      const upload = seen.slice(before).find((r) => r.path === '/v1/timings/upload')
      expect((JSON.parse(upload!.body) as { timings: unknown[] }).timings).toContainEqual({
        hash: 'meter-def',
        durationMs: 1234,
        cores: 1.5,
      })
      // Gone from here, the next run reads it from the server.
      const cache = new Cache(path.join(root, '.vx', 'cache'))
      const store = cache.storeDir
      cache.close()
      // History rows live in the shared store when one is attached.
      const db = new Database(
        store === undefined
          ? path.join(root, '.vx', 'cache', 'cache.db')
          : path.join(store, 'store.db'),
      )
      try {
        db.run(`DELETE FROM task_durations WHERE project = 'org/meter'`)
      } finally {
        db.close()
      }
      const mid = seen.length
      await run({ cwd: root, tasks: ['build'], handleSignals: false })
      const query = seen.slice(mid).find((r) => r.path === '/v1/timings/query')
      expect((JSON.parse(query!.body) as { hashes: string[] }).hashes).toContain('meter-def')
      const again = new Cache(path.join(root, '.vx', 'cache'))
      try {
        const id = 'org/meter#warm-up'
        expect(
          localHistory(again, { defs: new Map([[id, 'meter-def']]) })
            .measuresFor([id])
            .get(id),
        ).toEqual({ durationMs: 1234, cores: 1.5 })
      } finally {
        again.close()
      }
    } finally {
      await Bun.write(ws, was)
    }
  })

  it('names the server it could not reach, reading and sending', async () => {
    const gone = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
    const dead = `http://127.0.0.1:${gone.port}`
    await gone.stop(true)
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-dead-'))
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [vxHistory({ url: ${JSON.stringify(dead)}, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: other })
      // A branch with a commit: an unborn one names no ref to read.
      Bun.spawnSync({
        cmd: [
          'git',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'x',
        ],
        cwd: other,
      })
      const bin = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
      Bun.spawnSync({ cmd: [process.execPath, bin, 'lock'], cwd: other })
      const cli = Bun.spawnSync({
        cmd: [process.execPath, bin, 'run', 'build', '--all'],
        cwd: other,
        env: { ...Bun.env, NO_COLOR: '1' },
      })
      const said = `${cli.stdout.toString()}${cli.stderr.toString()}`
        .split('\n')
        .filter((l) => l.startsWith('[vx] vx-history:'))
        .map((l) => l.split(': ')[1])
      expect([cli.exitCode, said]).toEqual([
        0,
        [
          `the timings of the history server at ${dead} were not applied`,
          `the timings were not sent to the history server at ${dead}`,
        ],
      ])
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  }, 30_000)

  // The upload waited for teardown, which core bounds (3 s): a run that
  // outlived its OIDC token spent the bound on a new token and the PUT,
  // and its timings were dropped behind core's generic warning.
  it('starts the upload once the run ends, before any teardown', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-early-'))
    const plugin = await mkdtemp(path.join(tmpdir(), 'vx-history-before-'))
    let arrived: boolean | undefined
    const sentBefore = seen.length
    const uploaded = () => seen.slice(sentBefore).some((r) => r.path === '/v1/timings/upload')
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      // Declared first, so its teardown runs before vx-history's.
      ;(globalThis as { __vxHistoryBefore?: unknown }).__vxHistoryBefore = async () => {
        for (let i = 0; i < 100 && !uploaded(); i++) await Bun.sleep(10)
        arrived = uploaded()
      }
      await Bun.write(path.join(plugin, 'package.json'), '{ "name": "before" }\n')
      await Bun.write(
        path.join(plugin, 'index.mjs'),
        `import { definePlugin } from ${JSON.stringify(Bun.fileURLToPath(import.meta.resolve('@vzn/vx')))}\n` +
          'export default definePlugin(import.meta, { teardown: () => globalThis.__vxHistoryBefore() })\n',
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import before from ${JSON.stringify(path.join(plugin, 'index.mjs'))}\n` +
          `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [before, vxHistory({ url: ${JSON.stringify(url)}, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: other })
      const r = await run({ cwd: other, tasks: ['build'], handleSignals: false })
      expect([r.outcomes.map((o) => o.status), arrived]).toEqual([['success'], true])
    } finally {
      delete (globalThis as { __vxHistoryBefore?: unknown }).__vxHistoryBefore
      await rm(other, { recursive: true, force: true })
      await rm(plugin, { recursive: true, force: true })
    }
  }, 30_000)

  // A never-fail plugin still warns (CLAUDE.md): a query that failed after
  // the run's last task was dropped unsaid, the run ordered on less.
  it('says a query that fails after the run has ended', async () => {
    const late = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        if (new URL(req.url).pathname === '/v1/timings/query') {
          await Bun.sleep(700)
          return new Response('{"message":"busy"}', { status: 500 })
        }
        return new Response(null, { status: 204 })
      },
    })
    const at = `http://127.0.0.1:${late.port}`
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-late-'))
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [vxHistory({ url: ${JSON.stringify(at)}, retries: 0, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: other })
      Bun.spawnSync({
        cmd: [
          'git',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'x',
        ],
        cwd: other,
      })
      const bin = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
      Bun.spawnSync({ cmd: [process.execPath, bin, 'lock'], cwd: other })
      const cli = Bun.spawn({
        cmd: [process.execPath, bin, 'run', 'build', '--all'],
        cwd: other,
        env: { ...Bun.env, NO_COLOR: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [out, err, code] = await Promise.all([
        new Response(cli.stdout).text(),
        new Response(cli.stderr).text(),
        cli.exited,
      ])
      const said = `${out}${err}`.split('\n').filter((l) => l.startsWith('[vx] vx-history:'))
      expect([code, said]).toEqual([
        0,
        [
          `[vx] vx-history: the timings of the history server at ${at} were not applied: HTTP 500: busy`,
        ],
      ])
    } finally {
      await late.stop(true)
      await rm(other, { recursive: true, force: true })
    }
  }, 30_000)

  it('says how many timings it dropped when the server does not answer in time', async () => {
    const slow = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const at = new URL(req.url).pathname
        if (at === '/v1/timings/query') return Response.json({ timings: {} })
        return new Promise<Response>(() => {})
      },
    })
    const hung = `http://127.0.0.1:${slow.port}`
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-hung-'))
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [vxHistory({ url: ${JSON.stringify(hung)}, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: other })
      const bin = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
      Bun.spawnSync({ cmd: [process.execPath, bin, 'lock'], cwd: other })
      const cli = Bun.spawn({
        cmd: [process.execPath, bin, 'run', 'build', '--all'],
        cwd: other,
        env: { ...Bun.env, NO_COLOR: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [out, err, code] = await Promise.all([
        new Response(cli.stdout).text(),
        new Response(cli.stderr).text(),
        cli.exited,
      ])
      const said = `${out}${err}`.split('\n').filter((l) => /teardown|vx-history/.test(l))
      expect([code, said]).toEqual([
        0,
        [
          `[vx] vx-history: the timings of 1 task were not sent to the history server at ${hung}: no answer in the 2000 ms a teardown waits`,
        ],
      ])
    } finally {
      await slow.stop(true)
      await rm(other, { recursive: true, force: true })
    }
  }, 30_000)

  // Core bounds a teardown (3 s): an upload first held the timings file's
  // write behind it, and a server slower than the bound cost the file.
  it('writes the timings file while the history server is slow to take the upload', async () => {
    const slow = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const at = new URL(req.url).pathname
        if (at === '/v1/timings/query') return Response.json({ timings: {} })
        return new Promise<Response>(() => {})
      },
    })
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-slow-'))
    Bun.env.VX_RUN_PLUGIN_TIMEOUT = '300ms'
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [vxHistory({ url: ${JSON.stringify(`http://127.0.0.1:${slow.port}`)}, file: 'timings.json', ...${JSON.stringify(NAMED)} })] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: other })
      const r = await run({ cwd: other, tasks: ['build'], handleSignals: false })
      expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
      const written = (await Bun.file(path.join(other, 'timings.json'))
        .json()
        .catch(() => undefined)) as { tasks?: Record<string, number> } | undefined
      expect(Object.keys(written?.tasks ?? {})).toEqual(['pkg#build'])
    } finally {
      delete Bun.env.VX_RUN_PLUGIN_TIMEOUT
      await slow.stop(true)
      await rm(other, { recursive: true, force: true })
    }
  })

  // A run that names no ref (a detached HEAD, no default branch) asks
  // nothing: `main` was guessed, reading a branch the repository may lack.
  it('asks nothing when the run reads no ref', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-norefs-'))
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [vxHistory({ url: ${JSON.stringify(url)}, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      const git = (...args: string[]) =>
        Bun.spawnSync({
          cmd: ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
          cwd: other,
        })
      git('init', '-q', '-b', 'feat')
      git('commit', '-q', '--allow-empty', '-m', 'x')
      git('checkout', '-q', '--detach')
      const before = seen.length
      await run({ cwd: other, tasks: ['build'], handleSignals: false })
      expect(seen.slice(before).filter((r) => r.path === '/v1/timings/query')).toEqual([])
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })

  // A workspace naming no issuer and repository never asks the server
  // VX_HISTORY_URL names, so how that URL is spelled cannot fail its run.
  it('runs when VX_HISTORY_URL is malformed and the workspace names no server', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-env-'))
    Bun.env.VX_HISTORY_URL = 'https://h.example/v1'
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { plugins: [vxHistory()] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: other })
      const r = await run({ cwd: other, tasks: ['build'], handleSignals: false })
      expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
    } finally {
      delete Bun.env.VX_HISTORY_URL
      await rm(other, { recursive: true, force: true })
    }
  })

  // `main` was assumed: a repository whose trunk is another branch read
  // no trunk's numbers on any branch.
  it('asks in the refs the run reads: its branch, then baseBranch', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-refs-'))
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { baseBranch: 'trunk', plugins: [vxHistory({ url: ${JSON.stringify(url)}, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'feat'], cwd: other })
      Bun.spawnSync({
        cmd: [
          'git',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'x',
        ],
        cwd: other,
      })
      const before = seen.length
      await run({ cwd: other, tasks: ['build'], handleSignals: false })
      const query = seen.slice(before).find((r) => r.path === '/v1/timings/query')
      expect((JSON.parse(query!.body) as { refs: string[] }).refs).toEqual([
        'refs/heads/feat',
        'refs/heads/trunk',
      ])
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })

  // A ref over the 512 characters a server takes was a 400 for the whole
  // query, and the run read no ref's numbers, its base branch's too.
  it('reads the other refs when one is too long for the server', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'vx-history-long-ref-'))
    try {
      await mkdir(path.join(other, 'pkg'), { recursive: true })
      await writeFile(
        path.join(other, 'pkg', 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: [] } } } }\n",
      )
      await Bun.write(
        path.join(other, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
          `export default { baseBranch: 'main', plugins: [vxHistory({ url: ${JSON.stringify(url)}, ...${JSON.stringify(NAMED)} })] }\n`,
      )
      // 502 characters: each part under a file name's 255.
      const branch = `${'a'.repeat(250)}/${'b'.repeat(251)}`
      Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', branch], cwd: other })
      Bun.spawnSync({
        cmd: [
          'git',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'x',
        ],
        cwd: other,
      })
      const bin = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
      Bun.spawnSync({ cmd: [process.execPath, bin, 'lock'], cwd: other })
      const before = seen.length
      // Not spawnSync: the server answers from this process.
      const cli = Bun.spawn({
        cmd: [process.execPath, bin, 'run', 'build', '--all'],
        cwd: other,
        env: { ...Bun.env, NO_COLOR: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [out, err, code] = await Promise.all([
        new Response(cli.stdout).text(),
        new Response(cli.stderr).text(),
        cli.exited,
      ])
      const said = `${out}${err}`.split('\n').filter((l) => l.startsWith('[vx] vx-history:'))
      const query = seen.slice(before).find((r) => r.path === '/v1/timings/query')
      expect([code, said, (JSON.parse(query!.body) as { refs: string[] }).refs]).toEqual([
        0,
        [
          `[vx] vx-history: refs/heads/${branch} is 513 characters, over the 512 a history server takes: the run does not read it`,
        ],
        ['refs/heads/main'],
      ])
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  }, 30_000)
})
