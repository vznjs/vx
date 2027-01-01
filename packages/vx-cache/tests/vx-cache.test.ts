// vxCache() against a real @vzn/vx-cache-server, in process: the layer's
// wire, and a vx run that uploads and later restores through it. Every
// request carries a CI token the server's issuer signed.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { UserError, Cache } from '@vzn/vx'
import { hashPart, oidcAuth } from '@vzn/vx-devtools'
import { createCacheServer } from '@vzn/vx-cache-server'
import type { JWTPayload } from 'jose'
import { indexDb, run, silentLogger } from '@vzn/vx/testing'
import {
  BRANCH_JOB,
  GITHUB,
  type Issuer,
  issuer,
  READ_JOB,
  REPO,
  ALLOW,
  MAIN_JOB,
  memBlobs,
} from '@vzn/vx-cache-server/testing'
import { hasCiToken, resolveVxCacheConfig, vxCache, VxCacheLayer } from '../src/index.js'

/** The repository the server's ALLOW names, as a workspace names it. */
const NAMED = { issuer: GITHUB, repository: 'Acme/App' }

let iss: Issuer
beforeAll(async () => {
  iss = await issuer()
})

/** The server over a Map bucket: what the wire sees is the server's own. */
function server(maxUploadBytes = 1 << 20, readAccess?: string, maxCheckHashes?: number) {
  const blobs = new Map<string, Uint8Array>()
  const seen: { method: string; path: string; body: string; scope: string | null }[] = []
  /** Downloads keep this many of their bytes, when set. */
  const cut: { bytes?: (length: number) => number } = {}
  const handle = createCacheServer({
    blobs: memBlobs(blobs),
    authorize: oidcAuth({ allow: ALLOW, readAccess, fetchJson: (u) => iss.fetchJson(u) }),
    limits: { maxUploadBytes, ...(maxCheckHashes === undefined ? {} : { maxCheckHashes }) },
  })
  const srv = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      // The line alone: an upload's bytes follow it.
      const text = await req.clone().text()
      seen.push({
        method: req.method,
        path: new URL(req.url).pathname,
        body: text.split('\n')[0]!,
        scope: req.headers.get('vx-scope'),
      })
      const res = await handle(req as never)
      const at = cut.bytes
      const artifact = new URL(req.url).pathname.startsWith('/v1/artifacts/')
      if (at === undefined || !artifact || req.method !== 'GET' || res.status !== 200) return res
      // A body cut short, ended cleanly: chunked, with its terminator, and
      // the server's own headers but the length Bun.serve drops.
      const bytes = new Uint8Array(await res.arrayBuffer())
      const kept = bytes.subarray(0, at(bytes.length))
      const headers = new Headers(res.headers)
      headers.delete('content-length')
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(kept.slice(0, kept.length >> 1))
            c.enqueue(kept.slice(kept.length >> 1))
            c.close()
          },
        }),
        { headers },
      )
    },
  })
  const url = srv.url.href.replace(/\/$/, '')
  return {
    url,
    blobs,
    seen,
    cut,
    token: (claims: JWTPayload) => iss.sign(claims, new URL(url).origin),
    stop: () => srv.stop(true),
  }
}

const MAIN = 'refs/heads/main'

/** Requests land in any order: sorted by what they say. */
const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
/** A check's hashes. */
const keysOf = (body: string) => (JSON.parse(body) as { hashes: string[] }).hashes

/** A layer whose job's token is `token`, as GitLab's `VX_CACHE_TOKEN` carries it, reading `refs`. */
function layer(
  url: string,
  token: string,
  refs: string[] = [MAIN],
  fetchImpl = fetch,
  retries = 2,
) {
  const c = new VxCacheLayer(
    {
      url,
      timeoutMs: 5_000,
      uploadTimeoutMs: 5_000,
      retries,
      headers: {},
      issuer: GITHUB,
      repository: REPO,
    },
    fetchImpl,
    {
      VX_CACHE_TOKEN: token,
    },
  )
  c.refs = refs
  return c
}

describe('VxCacheLayer', () => {
  let srv: ReturnType<typeof server>
  let write = ''
  let read = ''
  beforeAll(async () => {
    srv = server(64)
    ;[write, read] = await Promise.all([srv.token(MAIN_JOB), srv.token(READ_JOB)])
  })
  afterAll(() => srv.stop())

  it("uploads, checks and downloads one artifact, asking each ref's exact folder", async () => {
    const [f, main] = ['refs%2Fheads%2Ff', 'refs%2Fheads%2Fmain']
    const c = layer(srv.url, write, ['refs/heads/f', MAIN])
    expect(await c.has('aa11')).toBeNull()
    await c.put('aa11', new Blob(['hello']), { durationMs: 1 })
    const before = srv.seen.length
    expect(await c.has('aa11')).toEqual({ size: 5, durationMs: 1 })
    // Turbo's batch query, every ref's scope in one, in order.
    expect(srv.seen.slice(before).map((r) => JSON.parse(r.body))).toEqual([
      { hashes: ['aa11'], scopes: [f, main] },
    ])
    expect(await c.hasMany(['aa11', 'bb22'])).toEqual(
      new Map([['aa11', { size: 5, durationMs: 1 }]]),
    )
    // The download names the ref the check found it under.
    const got = await c.get('aa11')
    expect([await got!.body.text(), srv.seen.at(-1)!.scope]).toEqual(['hello', main])
    // Unchecked, one download names every ref's scope, in order.
    expect(await c.get('bb22')).toBeNull()
    expect(srv.seen.at(-1)!.scope).toBe(`${f}, ${main}`)
    const unchecked = layer(srv.url, write, ['refs/heads/f', MAIN])
    const before2 = srv.seen.length
    expect(await (await unchecked.get('aa11'))!.body.text()).toBe('hello')
    expect(srv.seen.slice(before2).map((r) => r.scope)).toEqual([`${f}, ${main}`])
    // A ref goes on the wire percent-encoded: its slashes never split its folder.
    expect(srv.seen.filter((r) => `${r.body} ${r.scope}`.includes('refs/'))).toEqual([])
  })

  it('uploads an artifact held in a file whole', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-cache-'))
    try {
      const file = path.join(dir, 'a.tar')
      await Bun.write(file, 'from a file')
      const c = layer(srv.url, write)
      await c.put('f11e', Bun.file(file), { durationMs: 1 })
      expect(await (await c.get('f11e'))!.body.text()).toBe('from a file')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The limits were asked apart (`/v1/capabilities`) before the first
  // check: a request every run, and a round-trip before its probe.
  it('checks whole until an answer names the limits, then in chunks of its maxCheckHashes', async () => {
    // Refused once read (more lookups than it takes), and by its length unread (a hash may be 128 digits).
    for (const [digits, n, parts] of [
      [1, 1200, [500, 500, 200]],
      [128, 2600, [500, 500, 500, 500, 500, 100]],
    ] as const) {
      const keys = Array.from({ length: n }, (_, i) => i.toString(16).padStart(digits, '0'))
      const before = srv.seen.length
      const c = layer(srv.url, read)
      expect((await c.hasMany(keys))?.size).toBe(0)
      await c.hasMany(['0'])
      const seen = srv.seen.slice(before)
      expect(seen.map((r) => r.path)).toEqual(Array(parts.length + 2).fill('/v1/artifacts'))
      const sizes = seen.map((r) => keysOf(r.body).length)
      expect([sizes[0], ...sizes.slice(1, -1).sort((a, b) => b - a), sizes.at(-1)]).toEqual([
        n,
        ...parts,
        1,
      ])
    }
  })

  // Every check named all the run's refs, so more refs than the server's
  // maxCheckHashes made each one more lookups than it takes: a 400, and
  // every read of the run missed.
  it('reads more refs than a check takes lookups, the earliest ref first', async () => {
    const blobs = new Map<string, Uint8Array>()
    const small = createCacheServer({
      blobs: memBlobs(blobs),
      authorize: oidcAuth({ allow: ALLOW, fetchJson: (u) => iss.fetchJson(u) }),
      limits: { maxCheckHashes: 2 },
    })
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => small(req as never) })
    try {
      const url = srv.url.href.replace(/\/$/, '')
      const aud = new URL(url).origin
      const [main, branch] = await Promise.all([iss.sign(MAIN_JOB, aud), iss.sign(BRANCH_JOB, aud)])
      await layer(url, main).put('c1', new Blob(['main']), { durationMs: 1 })
      await layer(url, main).put('c2', new Blob(['main']), { durationMs: 1 })
      await layer(url, branch, [BRANCH_JOB.ref]).put('c1', new Blob(['feature']), { durationMs: 1 })
      const c = layer(url, main, ['refs/heads/a', 'refs/heads/b', BRANCH_JOB.ref, MAIN])
      expect(await c.hasMany(['c1', 'c2', 'c3'])).toEqual(
        new Map([
          ['c1', { size: 7, durationMs: 1 }],
          ['c2', { size: 4, durationMs: 1 }],
        ]),
      )
      expect(await (await c.get('c1'))!.body.text()).toBe('feature')
      // Unchecked, before any answer named the limits: refused for its
      // scopes, then sent in as many as the refusal names, in order.
      const scopes: (string | null)[] = []
      const seen: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          scopes.push(new Headers(init?.headers).get('vx-scope'))
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      const refs = ['refs/heads/a', 'refs/heads/b', BRANCH_JOB.ref, MAIN]
      const fresh = layer(url, main, refs, seen)
      expect(await (await fresh.get('c1'))!.body.text()).toBe('feature')
      const [a, b, f, m] = refs.map((r) => encodeURIComponent(r))
      expect(scopes).toEqual([`${a}, ${b}, ${f}, ${m}`, `${a}, ${b}`, `${f}, ${m}`])
    } finally {
      await srv.stop(true)
    }
  })

  // Core bounds uploads (`cache.concurrency.upload`, 64 to 96): a cap
  // of four here held a 1,500-task cold run 11 s past its last task on a
  // remote 40 ms away.
  it('uploads each artifact alone by PUT, as many at once as core sends', async () => {
    const keys = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7']
    let open = 0
    let most = 0
    const all = Promise.withResolvers<void>()
    const counted: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== 'PUT') return fetch(input, init)
        most = Math.max(most, ++open)
        if (open === keys.length) all.resolve()
        // Held until every upload is open; a cap below them gives up after a second.
        await Promise.race([all.promise, Bun.sleep(1000)])
        try {
          return await fetch(input, init)
        } finally {
          open--
        }
      },
      { preconnect: fetch.preconnect },
    )
    const c = layer(srv.url, write, [MAIN], counted)
    const before = srv.seen.length
    await Promise.all(keys.map((k) => c.put(k, new Blob([k]), { durationMs: 1 })))
    const seen = srv.seen.slice(before).filter((r) => r.path !== '/v1/capabilities')
    expect(seen.map((r) => [r.method, r.path]).sort(byJson)).toEqual(
      keys.map((k) => ['PUT', `/v1/artifacts/${k}`]),
    )
    expect(most).toBe(keys.length)
    for (const k of keys) expect(await (await c.get(k))!.body.text()).toBe(k)
  })

  it('checks whole while the server names no limits', async () => {
    const said: string[] = []
    // A server whose answers lose the limits.
    const stripped: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const res = await fetch(input, init)
        const headers = new Headers(res.headers)
        headers.delete('vx-max-check-hashes')
        return new Response(res.body, { status: res.status, headers })
      },
      { preconnect: fetch.preconnect },
    )
    const c = layer(srv.url, write, [MAIN], stripped)
    c.warn = (m) => said.push(m)
    const before = srv.seen.length
    await c.hasMany(['c1', 'c2', 'c3'])
    await c.hasMany(['c4', 'c5'])
    const checks = srv.seen.slice(before).filter((r) => r.path === '/v1/artifacts')
    expect(checks.map((r) => keysOf(r.body).length)).toEqual([3, 2])
    expect(said).toEqual([])
  })

  it("reads a server's endless answer no further than its cap", async () => {
    const pulled = { check: 0, refusal: 0 }
    const endless = (into: keyof typeof pulled, status = 200) =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled[into] += 64 * 1024
            c.enqueue(new Uint8Array(64 * 1024).fill(0x20))
          },
        }),
        { status },
      )
    const fake = (where: keyof typeof pulled, status?: number): typeof fetch =>
      Object.assign(async () => endless(where, status), { preconnect: fetch.preconnect })
    await expect(layer(srv.url, write, [MAIN], fake('check')).hasMany(['e1'])).rejects.toThrow(
      '/v1/artifacts answered over',
    )
    await expect(layer(srv.url, write, [MAIN], fake('refusal', 400)).get('e1')).rejects.toThrow(
      'HTTP 400',
    )
    await Bun.sleep(50)
    for (const n of Object.values(pulled)) expect(n).toBeLessThanOrEqual(256 * 1024)
  })

  // A held entry's scope is up to 512 characters: an answer of the most a
  // check asks, every hash held under the longest scope, was refused as
  // too long, and the run's probe was lost.
  it('takes the longest answer a check can be given', async () => {
    const ref = `refs/heads/${'b'.repeat(497)}`
    const scope = encodeURIComponent(ref)
    expect(scope.length).toBe(512)
    const hashes = Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(128, '0'))
    const fake = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const at = new URL(input instanceof Request ? input.url : input).pathname
        if (at !== '/v1/artifacts' || init?.method !== 'POST') return fetch(input, init)
        const asked = keysOf(init.body as string)
        const held = Object.fromEntries(
          asked.map((h) => [h, { size: Number.MAX_SAFE_INTEGER, scope }]),
        )
        return Response.json(held, { headers: { 'vx-max-check-hashes': '500' } })
      },
      { preconnect: fetch.preconnect },
    )
    const got = await layer(srv.url, write, [ref], fake).hasMany(hashes)
    expect(got?.size).toBe(500)
  })

  it('says a job that reads only was refused a write once, and reads on', async () => {
    const c = layer(srv.url, read)
    await expect(c.put('cc33', new Blob(['x']), { durationMs: 1 })).rejects.toThrow(
      'HTTP 403: this request reads only: the write was refused (this job reads only); writes off for this run, reads go on',
    )
    // Not sent, so core counts no upload.
    expect(await c.put('dd44', new Blob(['x']), { durationMs: 1 })).toBe(false)
    expect(await c.has('aa11')).not.toBeNull()
  })

  // A refusal answered to requests already in flight was said by the first
  // alone; the others' bodies were left unread, each holding its connection.
  it('releases the body of every refusal it does not say', async () => {
    const open = new Set<number>()
    let n = 0
    const refusing: typeof fetch = Object.assign(
      () => {
        const id = n++
        open.add(id)
        // Pulled only as it is read: unread, it stays open.
        const body = new ReadableStream(
          {
            pull(c) {
              c.enqueue(new TextEncoder().encode('{"message":"no"}'))
              c.close()
              open.delete(id)
            },
            cancel: () => void open.delete(id),
          },
          { highWaterMark: 0 },
        )
        return Promise.resolve(new Response(body, { status: 403 }))
      },
      { preconnect: fetch.preconnect },
    )
    const c = layer(srv.url, write, [MAIN], refusing)
    const puts = ['a1', 'a2', 'a3'].map((h) => c.put(h, new Blob(['x']), { durationMs: 1 }))
    expect((await Promise.allSettled(puts)).map((p) => p.status).sort()).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
    ])
    expect(await Promise.allSettled([c.has('b1'), c.get('b2')])).toHaveLength(2)
    expect([n, open.size]).toEqual([5, 0])
  })

  // #4439: git takes any UTF-8 in a branch name, a header only bytes; the
  // old header of every read ref refused the whole run's reads.
  it('reads and writes under a UTF-8 branch name', async () => {
    const ref = 'refs/heads/café-日本'
    const own = await srv.token({ ...BRANCH_JOB, ref })
    await layer(srv.url, own, [ref]).put('ee55', new Blob(['ü']), { durationMs: 1 })
    const checked = layer(srv.url, own, [ref, MAIN])
    expect(await checked.has('ee55')).not.toBeNull()
    expect(await (await checked.get('ee55'))!.body.text()).toBe('ü')
    // Unchecked, a download names each ref in turn.
    expect(await (await layer(srv.url, own, [ref]).get('ee55'))!.body.text()).toBe('ü')
  })

  it('says a refused token once, then asks nothing', async () => {
    const c = layer(srv.url, 'nope')
    await expect(c.get('aa11')).rejects.toThrow(
      ': the token was refused (this workspace names acme/app at https://token.actions.githubusercontent.com); remote cache off for this run',
    )
    // Off: core counts the refusal on no task (the footer read `local 1↑ ·
    // remote 1✗` for two tasks saved alike).
    expect(c.off).toBe(true)
    const n = srv.seen.length
    expect(await c.has('aa11')).toBeNull()
    // No answer, not "none held": core rewrites the keys a has-many answers
    // (`remote_hits`), and an empty map forgot every hit the remote holds.
    expect(await c.hasMany(['aa11'])).toBeNull()
    // … and a download's: a null forgot the hit.
    expect(await c.get('aa11')).toBeUndefined()
    expect(srv.seen.length).toBe(n)
  })

  it("sends no artifact over the server's limit, and says so", async () => {
    const c = layer(srv.url, write)
    const said: string[] = []
    c.warn = (m) => said.push(m)
    await c.hasMany(['0'])
    const before = srv.seen.length
    await c.put('b16', new Blob([new Uint8Array(65)]), { durationMs: 1, taskId: 'app#build' })
    expect(srv.seen.length).toBe(before)
    expect(said).toEqual([
      "[vx] vx-cache: app#build packs to 65 bytes, over the server's upload limit of 64 bytes (MAX_UPLOAD_BYTES): not uploaded",
    ])
  })

  // The server keeps the bytes a scope holds, unread (PROTOCOL.md): a
  // `replace` answered 204 reported the corrupt copy fixed, and every run
  // downloaded it, warned and ran the task again.
  it('reports a replace of a held artifact as not stored, sends nothing, and says why once', async () => {
    const c = layer(srv.url, write)
    const said: string[] = []
    c.warn = (m) => said.push(m)
    await c.put('c0de', new Blob(['bad']), { durationMs: 1 })
    await c.put('c0df', new Blob(['bad']), { durationMs: 1 })
    const uploads = () => srv.seen.filter((r) => r.method === 'PUT').length
    const before = uploads()
    for (const hash of ['c0de', 'c0df'])
      expect(await c.put(hash, new Blob(['good']), { durationMs: 1, replace: true })).toBe(false)
    expect(uploads()).toBe(before)
    expect(said).toEqual([
      "[vx] vx-cache: c0de did not read back, and a vx-cache server never replaces an artifact it holds: this machine's copy is not sent over it: a run that needs it runs the task again, a distributed run fails",
    ])
  })

  it("names each artifact's time, and says one the server already held", async () => {
    const c = layer(srv.url, write)
    expect(await c.put('c0e1', new Blob(['mine']), { durationMs: 811.6 })).toBeUndefined()
    expect(await c.put('c0e1', new Blob(['other']), { durationMs: 5 })).toBe('held')
    expect(await c.has('c0e1')).toEqual({ size: 4, durationMs: 812 })
    const got = await c.get('c0e1')
    expect([got!.durationMs, await got!.body.text()]).toEqual([812, 'mine'])
  })

  // An expiry rule took the artifact between its check and its download: the
  // rebuilt one was called a replace of a held one and never sent.
  it('sends a replace of an artifact the server no longer holds', async () => {
    const c = layer(srv.url, write)
    const said: string[] = []
    c.warn = (m) => said.push(m)
    expect(
      await c.put('c0e0', new Blob(['good']), { durationMs: 1, replace: true }),
    ).toBeUndefined()
    expect(await (await c.get('c0e0'))!.body.text()).toBe('good')
    expect(said).toEqual([])
  })

  // Before any answer named the limits, the PUT is sent: its 413 names
  // them (PROTOCOL.md), and was a thrown error where a later one was said.
  it('says an upload the server refuses for its size, not uploaded, before it named its limits', async () => {
    const c = layer(srv.url, write)
    const said: string[] = []
    c.warn = (m) => said.push(m)
    expect(await c.put('ee55', new Blob([new Uint8Array(65)]), { durationMs: 1 })).toEqual({
      refused: "65 bytes, over the server's upload limit of 64 bytes (MAX_UPLOAD_BYTES)",
    })
    const before = srv.seen.length
    expect(await c.put('ee56', new Blob([new Uint8Array(65)]), { durationMs: 1 })).toEqual({
      refused: "65 bytes, over the server's upload limit of 64 bytes (MAX_UPLOAD_BYTES)",
    })
    expect(srv.seen.length).toBe(before)
    expect(said).toEqual([
      "[vx] vx-cache: an entry packs to 65 bytes, over the server's upload limit of 64 bytes (MAX_UPLOAD_BYTES): not uploaded",
      "[vx] vx-cache: an entry packs to 65 bytes, over the server's upload limit of 64 bytes (MAX_UPLOAD_BYTES): not uploaded",
    ])
  })

  // fetch drops only Authorization on a cross-origin redirect: `headers`
  // (a CF-Access secret) went on to the host the 307 named.
  it('follows no redirect, naming it, and sends its headers nowhere else', async () => {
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
      const c = new VxCacheLayer(
        {
          url: moved.url.origin,
          timeoutMs: 5_000,
          uploadTimeoutMs: 5_000,
          retries: 2,
          headers: { 'CF-Access-Client-Secret': 's' },
          issuer: GITHUB,
          repository: REPO,
        },
        fetch,
        { VX_CACHE_TOKEN: write },
      )
      c.refs = [MAIN]
      await expect(c.has('aa11')).rejects.toThrow(
        `HTTP 307 to ${elsewhere.url.origin}/v1/artifacts: not followed`,
      )
      expect(other).toEqual([])
    } finally {
      await moved.stop(true)
      await elsewhere.stop(true)
    }
  })

  // A relative Location resolved against a url holding `user:pw@` named
  // the password in the refusal, which a CI log keeps.
  it("names a redirect without the url's credentials", async () => {
    const moved = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(null, { status: 302, headers: { location: '/elsewhere' } }),
    })
    try {
      const c = new VxCacheLayer(
        {
          url: `http://user:s3cret@127.0.0.1:${moved.port}`,
          timeoutMs: 5_000,
          uploadTimeoutMs: 5_000,
          retries: 0,
          headers: {},
          issuer: GITHUB,
          repository: REPO,
        },
        fetch,
        { VX_CACHE_TOKEN: write },
      )
      c.refs = [MAIN]
      const err = await c.has('aa11').then(
        () => undefined,
        (e: Error) => e.message,
      )
      expect(err).toContain(
        `HTTP 302 to http://***@127.0.0.1:${moved.port}/elsewhere: not followed`,
      )
      expect(err).not.toContain('s3cret')
    } finally {
      await moved.stop(true)
    }
  })
})

describe("the server's limits", () => {
  // Each check of one hash named every scope: a run reading more refs than
  // the server's maxCheckHashes sent more lookups than it takes, and every
  // check was refused.
  it('checks a run that reads more refs than one check takes, scopes in order', async () => {
    const srv = server(1 << 20, undefined, 2)
    try {
      const [write, read] = await Promise.all([srv.token(MAIN_JOB), srv.token(READ_JOB)])
      await layer(srv.url, write).put('ab12', new Blob(['held']), { durationMs: 1 })
      const refs = ['refs/heads/a', 'refs/heads/b', 'refs/heads/c', 'refs/heads/d', MAIN]
      const c = layer(srv.url, read, refs)
      const before = srv.seen.length
      expect(await c.hasMany(['ab12', 'cd34'])).toEqual(
        new Map([['ab12', { size: 4, durationMs: 1 }]]),
      )
      const [whole, ...checks] = srv.seen
        .slice(before)
        .map((r) => JSON.parse(r.body) as { hashes: string[]; scopes: string[] })
      // The first, whole, is refused: its answer names the limits.
      expect(whole!.hashes.length * whole!.scopes.length).toBe(10)
      for (const { hashes, scopes } of checks) {
        expect(hashes.length * scopes.length).toBeLessThanOrEqual(2)
      }
      expect(await (await c.get('ab12'))!.body.text()).toBe('held')
      expect(srv.seen.at(-1)!.scope).toBe(encodeURIComponent(MAIN))
    } finally {
      await srv.stop()
    }
  })

  // A server restarted with lower limits refused each check and upload for
  // its size, and the run kept the old ones: every check of the run failed.
  it('sends a check refused for its size again in the chunks its refusal names', async () => {
    const blobs = new Map<string, Uint8Array>()
    const made = (maxCheckHashes: number, maxUploadBytes: number) =>
      createCacheServer({
        blobs: memBlobs(blobs),
        authorize: oidcAuth({ allow: ALLOW, fetchJson: (u) => iss.fetchJson(u) }),
        limits: { maxCheckHashes, maxUploadBytes },
      })
    let handle = made(500, 1 << 20)
    const lookups: number[] = []
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        if (new URL(req.url).pathname === '/v1/artifacts') {
          const { hashes, scopes } = (await req.clone().json()) as Record<string, string[]>
          lookups.push(hashes!.length * scopes!.length)
        }
        return handle(req as never)
      },
    })
    try {
      const url = srv.url.href.replace(/\/$/, '')
      const c = layer(url, await iss.sign(MAIN_JOB, new URL(url).origin))
      const said: string[] = []
      c.warn = (m) => said.push(m)
      const keys = ['a1', 'a2', 'a3']
      expect((await c.hasMany(keys))?.size).toBe(0)
      handle = made(2, 1 << 20)
      lookups.length = 0
      expect((await c.hasMany(keys))?.size).toBe(0)
      expect([lookups[0], ...lookups.slice(1).sort((a, b) => a - b)]).toEqual([3, 1, 2])
      handle = made(2, 4)
      expect(await c.put('b1', new Blob(['12345']), { durationMs: 1 })).toEqual({
        refused: "5 bytes, over the server's upload limit of 4 bytes (MAX_UPLOAD_BYTES)",
      })
      // Refused again (a limit that names less than it takes): sent once more, no further.
      const refusing = createCacheServer({
        blobs: memBlobs(blobs),
        authorize: oidcAuth({ allow: ALLOW, fetchJson: (u) => iss.fetchJson(u) }),
        limits: { maxCheckHashes: 1 },
      })
      // The chunks' refusals land apart: the lookup ends only once every
      // chunk's request has (a first refusal ended it with two in flight).
      let open = 0
      let answered = 0
      handle = async (req) => {
        open++
        const res = await refusing(req)
        if (res.status === 200 && answered++ > 0) await Bun.sleep(50)
        open--
        return res.status === 200 ? new Response('{}', { status: 400, headers: res.headers }) : res
      }
      lookups.length = 0
      await expect(
        layer(url, await iss.sign(MAIN_JOB, new URL(url).origin)).hasMany(keys),
      ).rejects.toThrow('HTTP 400')
      expect(open).toBe(0)
      expect(lookups).toEqual([3, 1, 1, 1])
      expect(await c.put('b2', new Blob(['12345']), { durationMs: 1 })).toEqual({
        refused: "5 bytes, over the server's upload limit of 4 bytes (MAX_UPLOAD_BYTES)",
      })
      expect(said).toEqual([
        "[vx] vx-cache: an entry packs to 5 bytes, over the server's upload limit of 4 bytes (MAX_UPLOAD_BYTES): not uploaded",
        "[vx] vx-cache: an entry packs to 5 bytes, over the server's upload limit of 4 bytes (MAX_UPLOAD_BYTES): not uploaded",
      ])
    } finally {
      await srv.stop(true)
    }
  })
})

describe('download deadline', () => {
  /** A server sending `chunks` chunks of `size` bytes `gapMs` apart, then going quiet when `stallAfter` were sent. */
  function slow(chunks: number, gapMs: number, stallAfter = Infinity, size = 1) {
    return Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        let sent = 0
        return new Response(
          new ReadableStream({
            async pull(out) {
              if (sent === stallAfter) return new Promise<void>(() => {})
              await Bun.sleep(gapMs)
              out.enqueue(new Uint8Array(size).fill(97))
              if (++sent === chunks) out.close()
            },
          }),
        )
      },
    })
  }
  const slowLayer = (url: string, send?: (url: string, init: RequestInit) => Promise<Response>) => {
    const c = new VxCacheLayer(
      {
        url,
        timeoutMs: 200,
        uploadTimeoutMs: 200,
        retries: 2,
        headers: {},
        issuer: GITHUB,
        repository: REPO,
      },
      (send ?? fetch) as typeof fetch,
      { VX_CACHE_TOKEN: 't' },
    )
    c.refs = [MAIN]
    return c
  }

  it('lets a body arriving at a steady pace outlast the deadline', async () => {
    // 128 KiB each 50 ms: 2.5 MiB a second, over the floor.
    const s = slow(8, 50, Infinity, 128 * 1024)
    try {
      const got = await slowLayer(s.url.href.replace(/\/$/, '')).get('aa')
      expect(await got!.body.text()).toBe('a'.repeat(8 * 128 * 1024))
    } finally {
      await s.stop(true)
    }
  })

  it('ends a body that stops arriving', async () => {
    const s = slow(8, 20, 2, 128 * 1024)
    try {
      const got = await slowLayer(s.url.href.replace(/\/$/, '')).get('aa')
      await expect(got!.body.text()).rejects.toThrow('no bytes in 200 ms')
    } finally {
      await s.stop(true)
    }
  })

  // A byte now and then reset the gap's clock: a 60 MB artifact took
  // 19 minutes on CI (2026-10-28) and held the whole run.
  it('ends a body trickling in under its floor', async () => {
    const s = slow(1000, 20)
    try {
      const got = await slowLayer(s.url.href.replace(/\/$/, '')).get('aa')
      await expect(got!.body.text()).rejects.toThrow(/^\d+ bytes in 200 ms, under 1 MiB a second$/)
    } finally {
      await s.stop(true)
    }
  })

  // The transfers are held to the floor together, so a trickle beside a busy
  // one was never cut and held the run as long as the busy ones went on.
  it('ends a body trickling in beside one that arrives at its pace', async () => {
    const busy = slow(40, 50, Infinity, 128 * 1024)
    const s = slow(1000, 20)
    let at = s.url.href
    const c = slowLayer('http://127.0.0.1:1', (_, init) => fetch(at, init))
    try {
      const trickle = (await c.get('aa'))!.body.text()
      at = busy.url.href
      const other = (await c.get('bb'))!.body.text()
      const first = await Promise.race([trickle.catch((e: Error) => e.message), other])
      expect(first).toMatch(/^\d+ bytes in 200 ms, under 1 MiB a second$/)
      expect(await other).toHaveLength(40 * 128 * 1024)
    } finally {
      await s.stop(true)
      await busy.stop(true)
    }
  })
})

// One download unanswered turned the remote off on a DTE run's orchestrator:
// it lent its workers no token, and every task failed at its upload.
it('a read with no answer is asked once more, and the remote stays on when that one is answered', async () => {
  let asks = 0
  const slow = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch() {
      if (++asks === 1) await Bun.sleep(1000)
      return Response.json({ aa: null })
    },
  })
  try {
    const c = new VxCacheLayer(
      {
        url: `http://127.0.0.1:${slow.port}`,
        timeoutMs: 200,
        uploadTimeoutMs: 200,
        retries: 2,
        headers: {},
        issuer: GITHUB,
        repository: REPO,
      },
      fetch,
      { VX_CACHE_TOKEN: 't' },
    )
    c.refs = [MAIN]
    await c.hasMany(['aa'])
    expect([asks, c.off]).toEqual([2, false])
  } finally {
    await slow.stop(true)
  }
})

it('a read the server hangs on while it answers another is asked once more, then lost alone: the remote stays on', async () => {
  let asks = 0
  const hung = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const asked = (await req.text()).includes('"aa"')
      if (asked) {
        asks++
        await Bun.sleep(2000)
      }
      return Response.json(asked ? { aa: null } : { bb: null })
    },
  })
  try {
    const c = new VxCacheLayer(
      {
        url: `http://127.0.0.1:${hung.port}`,
        timeoutMs: 300,
        uploadTimeoutMs: 300,
        retries: 2,
        headers: {},
        issuer: GITHUB,
        repository: REPO,
      },
      fetch,
      { VX_CACHE_TOKEN: 't' },
    )
    c.refs = [MAIN]
    const lost = c.hasMany(['aa']).then(
      () => 'answered',
      (err: Error) => err.message,
    )
    await Bun.sleep(50)
    await c.hasMany(['bb'])
    expect([await lost, c.off, asks]).toEqual(['no answer within 300 ms', false, 2])
  } finally {
    await hung.stop(true)
  }
})

// A server that takes the connection and never answers cost every task
// the whole read deadline: 300 cached tasks took 2m32s, 15 s with the
// server down (2026-11-11).
it('a read with no answer within the deadline turns the remote off for the run, said once', async () => {
  let connections = 0
  const mute = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open() {
        connections++
      },
      data() {},
    },
  })
  try {
    const c = new VxCacheLayer(
      {
        url: `http://127.0.0.1:${mute.port}`,
        timeoutMs: 200,
        uploadTimeoutMs: 200,
        retries: 2,
        headers: {},
        issuer: GITHUB,
        repository: REPO,
      },
      fetch,
      { VX_CACHE_TOKEN: 't' },
    )
    c.refs = [MAIN]
    await expect(c.hasMany(['aa', 'bb'])).rejects.toThrow(
      'no answer within 200 ms; remote cache off for this run',
    )
    expect(c.off).toBe(true)
    const started = performance.now()
    expect(await c.has('aa')).toBeNull()
    expect(await c.get('aa')).toBeUndefined()
    expect(await c.put('aa', new Blob(['x']), { durationMs: 1 })).toBe(false)
    expect(performance.now() - started).toBeLessThan(100)
    // The first ask, and the one more it is given.
    expect(connections).toBe(2)
  } finally {
    mute.stop(true)
  }
})

// Core waits 3 s for a download: a server that sleeps when idle took 4 s to
// start, and every hit of the run was run again.
it('names how long a download may take once its server is there, and nothing while it is not', async () => {
  const mute = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const never = (() => new Promise(() => {})) as unknown as typeof fetch
  const srv = server()
  try {
    const mutes = layer(`http://127.0.0.1:${mute.port}`, 't')
    const gone = layer('http://127.0.0.1:1', 't', [MAIN], never)
    for (const c of [mutes, gone]) void c.get('aa').catch(() => {})
    expect([mutes.answerMs, gone.answerMs]).toEqual([undefined, undefined])
    for (let i = 0; i < 100 && mutes.answerMs === undefined; i++) await Bun.sleep(50)
    expect([mutes.answerMs, gone.answerMs]).toEqual([5_000, undefined])
    const answers = layer(srv.url, await srv.token(READ_JOB))
    await answers.get('aa')
    expect(answers.answerMs).toBe(5_000)
  } finally {
    mute.stop(true)
    await srv.stop()
  }
}, 30_000)

describe('upload deadline', () => {
  /**
   * A fetch that takes an upload's body at `bytesPerS`, its first
   * `stallAfter` bytes only, then answers 204, or never when `answer` is
   * false. What it took, and the length the request named, are kept.
   */
  function taker(bytesPerS: number, stallAfter = Infinity, answer = true) {
    const took = { bytes: 0, length: null as string | null }
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const signal = init.signal!
      const aborted = new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
      took.length = new Headers(init.headers).get('content-length')
      const body = init.body instanceof Blob ? init.body.stream() : (init.body as ReadableStream)
      const reader = body.getReader()
      const read = async () => {
        for (;;) {
          if (took.bytes >= stallAfter) return new Promise<never>(() => {})
          const { done, value } = await reader.read()
          if (done) break
          took.bytes += value.byteLength
          await Bun.sleep((value.byteLength / bytesPerS) * 1000)
        }
        if (!answer) return new Promise<never>(() => {})
        return new Response(null, { status: 204 })
      }
      return Promise.race([read(), aborted])
    }) as unknown as typeof fetch
    const c = new VxCacheLayer(
      {
        url: 'http://127.0.0.1:1',
        timeoutMs: 200,
        uploadTimeoutMs: 200,
        retries: 2,
        headers: {},
        issuer: GITHUB,
        repository: REPO,
      },
      fetchImpl,
      { VX_CACHE_TOKEN: 't' },
    )
    c.refs = [MAIN]
    return { c, took }
  }
  const SIZE = 1024 * 1024

  // A deadline over the whole upload failed any artifact slower than its
  // size over the deadline: 100 MB under 1.6 MB a second at the default.
  it('lets an upload leaving at a steady pace outlast the deadline', async () => {
    // 2.5 MiB a second: 400 ms for the MiB, twice the deadline.
    const { c, took } = taker(2.5 * SIZE)
    await c.put('aa', new Blob([new Uint8Array(SIZE)]), { durationMs: 1 })
    expect(took).toEqual({ bytes: SIZE, length: String(SIZE) })
  })

  it('ends an upload that stops leaving', async () => {
    const { c } = taker(2.5 * SIZE, 256 * 1024)
    await expect(c.put('aa', new Blob([new Uint8Array(SIZE)]), { durationMs: 1 })).rejects.toThrow(
      /^(no bytes|\d+ bytes) in 200 ms(, under 1 MiB a second)?$/,
    )
  })

  it('ends an upload leaving under its floor', async () => {
    // 256 KiB a second: under the floor's 1 MiB.
    const { c } = taker(SIZE / 4)
    await expect(c.put('aa', new Blob([new Uint8Array(SIZE)]), { durationMs: 1 })).rejects.toThrow(
      /^\d+ bytes in 200 ms, under 1 MiB a second$/,
    )
  })

  // 64 uploads at once on a 6 MB/s line were each cut for their share of it.
  it('holds uploads that leave together to one pace, not one each', async () => {
    let free = Promise.resolve()
    // One line at 2.5 MiB a second for all of them, a slice at a time.
    const line = (bytes: number): Promise<void> =>
      (free = free.then(() => Bun.sleep((bytes / (2.5 * SIZE)) * 1000)))
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const signal = init.signal!
      const aborted = new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      const read = async () => {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) return new Response(null, { status: 204 })
          await line(value.byteLength)
        }
      }
      return Promise.race([read(), aborted])
    }) as unknown as typeof fetch
    const c = new VxCacheLayer(
      {
        url: 'http://127.0.0.1:1',
        timeoutMs: 300,
        uploadTimeoutMs: 300,
        retries: 0,
        headers: {},
        issuer: GITHUB,
        repository: REPO,
      },
      fetchImpl,
      { VX_CACHE_TOKEN: 't' },
    )
    const sent = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        c.put(`aa${i}`, new Blob([new Uint8Array(SIZE / 4)]), { durationMs: 1 }),
      ),
    )
    expect(sent.map((r) => r.status)).toEqual(Array(6).fill('fulfilled'))
  })

  it('bounds the answer after the last byte', async () => {
    const { c, took } = taker(100 * SIZE, Infinity, false)
    await expect(c.put('aa', new Blob([new Uint8Array(SIZE)]), { durationMs: 1 })).rejects.toThrow(
      'no answer within 200 ms',
    )
    expect(took.bytes).toBe(SIZE)
  })
})

describe('GitHub OIDC', () => {
  it("asks the job's token for the server's origin, and its branch's writes land there", async () => {
    const srv = server()
    const asked: string[] = []
    const github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const audience = new URL(req.url).searchParams.get('audience')!
        asked.push(`${req.headers.get('authorization')} ${audience}`)
        return Response.json({ value: await iss.sign(BRANCH_JOB, audience) })
      },
    })
    try {
      const env = {
        ACTIONS_ID_TOKEN_REQUEST_URL: github.url.href,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh',
      }
      const c = new VxCacheLayer(resolveVxCacheConfig({ ...NAMED, url: srv.url }, env)!, fetch, env)
      await c.put('f1', new Blob(['x']), { durationMs: 1 })
      await c.put('f2', new Blob(['y']), { durationMs: 1 })
      expect(asked).toEqual([`bearer gh ${new URL(srv.url).origin}`])
      const reader = await srv.token(READ_JOB)
      expect(await layer(srv.url, reader).has('f1')).toBeNull()
      expect(await layer(srv.url, reader, ['refs/heads/feature']).has('f1')).toEqual({
        size: 1,
        durationMs: 1,
      })
    } finally {
      await srv.stop()
      await github.stop(true)
    }
  })

  // Each request the run starts at once asked GitHub for its own token: the
  // limits, the first checks and four uploads were six asks (2026-10-26).
  it('asks GitHub once for requests that need a token at the same time', async () => {
    const srv = server()
    let asked = 0
    const github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        asked++
        const audience = new URL(req.url).searchParams.get('audience')!
        return Response.json({ value: await iss.sign(BRANCH_JOB, audience) })
      },
    })
    try {
      const env = {
        ACTIONS_ID_TOKEN_REQUEST_URL: github.url.href,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh',
      }
      const c = new VxCacheLayer(resolveVxCacheConfig({ ...NAMED, url: srv.url }, env)!, fetch, env)
      c.refs = ['refs/heads/feature']
      await c.open()
      await Promise.all([
        c.has('a1'),
        c.put('a2', new Blob(['x']), { durationMs: 1 }),
        c.put('a3', new Blob(['y']), { durationMs: 1 }),
      ])
      expect(asked).toBe(1)
    } finally {
      await srv.stop()
      await github.stop(true)
    }
  })

  // A DTE run asks GitHub again every few minutes, for itself and the
  // token it lends: one 503 among those asks turned the remote cache off
  // for the rest of the run, on every worker.
  it('asks GitHub again after a 5xx or a 429, and gives up on a refusal', async () => {
    const srv = server()
    const answers = [503, 429, 200]
    let asked = 0
    const github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        asked++
        const status = answers.shift() ?? 403
        // GitHub says why it refuses; the warning carries its words.
        if (status === 403) return Response.json({ message: 'no id-token permission' }, { status })
        if (status !== 200) return new Response('busy', { status })
        const audience = new URL(req.url).searchParams.get('audience')!
        return Response.json({ value: await iss.sign(BRANCH_JOB, audience) })
      },
    })
    try {
      const env = {
        ACTIONS_ID_TOKEN_REQUEST_URL: github.url.href,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh',
      }
      const c = new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: srv.url }, env)!,
        fetch,
        env,
        async () => {},
      )
      await c.put('b1', new Blob(['x']), { durationMs: 1 })
      expect(asked).toBe(3)
      const refused = new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: srv.url }, env)!,
        fetch,
        env,
        async () => {},
      )
      await expect(refused.put('b2', new Blob(['y']), { durationMs: 1 })).rejects.toThrow(
        "GitHub's OIDC endpoint: HTTP 403: no id-token permission; remote cache off for this run",
      )
      expect(asked).toBe(4)
    } finally {
      await srv.stop()
      await github.stop(true)
    }
  })

  // A job of 20 minutes uploads as it ends, its first token long spent: an
  // outage of 5 s then threw every upload away.
  it('goes on asking GitHub for the token after one that is spent', async () => {
    const srv = server()
    const answers = [200, 503, 503, 503, 503, 503, 200]
    const github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const status = answers.shift() ?? 403
        if (status !== 200) return new Response('busy', { status })
        const audience = new URL(req.url).searchParams.get('audience')!
        return Response.json({ value: await iss.sign(BRANCH_JOB, audience) })
      },
    })
    try {
      const env = {
        ACTIONS_ID_TOKEN_REQUEST_URL: github.url.href,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh',
      }
      const c = new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: srv.url }, env)!,
        fetch,
        env,
        async () => {},
      )
      await c.put('b0', new Blob(['x']), { durationMs: 1 })
      Object.assign(c, { idToken: { jwt: 'spent', exp: Date.now() - 1 } })
      expect(await c.put('b1', new Blob(['x']), { durationMs: 1 })).toBeUndefined()
      expect(answers).toEqual([])
    } finally {
      await srv.stop()
      await github.stop(true)
    }
  })
})

describe('lend', () => {
  it("lends the run's token to another job, whose writes land where the run reads", async () => {
    const srv = server()
    let lifetime = '10m'
    let down = false
    const asked: string[] = []
    // The run's job is a push to main; the other job's a dispatch on main.
    const claims: Record<string, JWTPayload> = { run: MAIN_JOB, other: READ_JOB }
    const github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        if (down) return new Response(null, { status: 503 })
        const job = req.headers.get('authorization')!.slice('bearer '.length)
        asked.push(job)
        const aud = new URL(req.url).searchParams.get('audience')!
        return Response.json({ value: await iss.sign(claims[job]!, aud, lifetime) })
      },
    })
    const envOf = (job: string) => ({
      ACTIONS_ID_TOKEN_REQUEST_URL: github.url.href,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: job,
    })
    const on = (job: string) =>
      new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: srv.url }, envOf(job))!,
        fetch,
        envOf(job),
      )
    try {
      const run = on('run')
      const lent = await run.lend()
      expect(lent?.token.split('.')).toHaveLength(3)
      expect(lent!.expiresAt! - Date.now()).toBeGreaterThan(4 * 60_000)

      // Its own token reads only: a pull_request_target job writes nothing.
      await expect(on('other').put('a1', new Blob(['x']), { durationMs: 1 })).rejects.toThrow(
        'writes off for this run',
      )
      const other = on('other')
      other.lent = () => lent!.token
      await other.put('a2', new Blob(['y']), { durationMs: 1 })
      expect(await layer(srv.url, await srv.token(READ_JOB)).has('a2')).toEqual({
        size: 1,
        durationMs: 1,
      })
      expect(await other.lend()).toBeUndefined()

      // GitHub's own lifetime: lent with its real end, so the run lends
      // again minutes later, not at once.
      lifetime = '5m'
      expect((await on('run').lend())!.expiresAt! - Date.now()).toBeGreaterThan(4 * 60_000)

      // A token ending within five minutes is asked again before it is lent.
      lifetime = '4m'
      const short = on('run')
      await short.lend()
      const held = await short.lend()
      expect(asked.filter((j) => j === 'run')).toHaveLength(4)

      // GitHub gives no new one: the token held is lent while it lasts.
      down = true
      const again = new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: srv.url }, envOf('run'))!,
        fetch,
        envOf('run'),
        async () => {},
      )
      await expect(again.lend()).rejects.toThrow('HTTP 503')
      Object.assign(short, { wait: async () => {} })
      expect(await short.lend()).toEqual(held)
      await short.put('a3', new Blob(['z']), { durationMs: 1 })
    } finally {
      await srv.stop()
      await github.stop(true)
    }
  })
})

// Core lends while its remote reads, and the layer turns itself off: a
// refused token was lent to every worker, each of which said the refusal
// again, and a failed OIDC ask was asked again at each lend.
it('lends nothing once the remote is off', async () => {
  const srv = server()
  let asked = 0
  const github = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      asked++
      return new Response('no', { status: 403 })
    },
  })
  try {
    const refused = layer(srv.url, 'nope')
    await expect(refused.has('aa11')).rejects.toThrow('remote cache off for this run')
    expect(await refused.lend()).toBeUndefined()

    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: github.url.href,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh',
    }
    const c = new VxCacheLayer(resolveVxCacheConfig({ ...NAMED, url: srv.url }, env)!, fetch, env)
    c.refs = [MAIN]
    await expect(c.has('aa11')).rejects.toThrow("GitHub's OIDC endpoint: HTTP 403")
    expect(await c.lend()).toBeUndefined()
    expect(asked).toBe(1)
  } finally {
    await srv.stop()
    await github.stop(true)
  }
})

describe('config', () => {
  // 2026-10-25: a proxy in front of the server (an Access service token).
  it('sends its headers on every request to the server, never over the CI token', async () => {
    const seen: Headers[] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers))
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch
    const config = resolveVxCacheConfig(
      {
        ...NAMED,
        url: 'https://c.example',
        headers: { 'CF-Access-Client-Id': 'id', 'X-Unset': undefined },
      },
      {},
    )!
    expect(config.headers).toEqual({ 'CF-Access-Client-Id': 'id' })
    const c = new VxCacheLayer(config, fetchImpl, { VX_CACHE_TOKEN: 'jwt' })
    c.refs = [MAIN]
    await c.has('0123456789abcdef').catch(() => {})
    expect(seen.length).toBeGreaterThan(0)
    for (const h of seen)
      expect([
        h.get('cf-access-client-id'),
        h.get('authorization'),
        h.get('vx-issuer'),
        h.get('vx-repository'),
      ]).toEqual(['id', 'Bearer jwt', await hashPart(GITHUB), await hashPart(REPO)])
    // Refused at the call, with no url named: in the hook a laptop passed
    // what failed the first CI run. A value is never printed. A name the
    // wire sets, in any case, joined its value ("x, application/json"):
    // every request was a 400.
    for (const name of [
      'authorization',
      'a b',
      'Content-Type',
      'Content-Length',
      'VX-Issuer',
      'vx-repository',
      'Vx-Scope',
    ])
      expect(() => vxCache({ ...NAMED, headers: { [name]: 'x' } })).toThrow(
        `vxCache() option "headers" cannot set "${name}"`,
      )
    expect(() => vxCache({ ...NAMED, headers: { a: 'x\ny' } })).toThrow(
      'vxCache() option "headers.a" must be one line of text (its value is not printed)',
    )
  })

  it('reads the URL over VX_CACHE_URL, and a CI token from GitHub, GitLab or a lending run', () => {
    expect(resolveVxCacheConfig(NAMED, {})).toBeUndefined()
    expect(resolveVxCacheConfig(NAMED, { VX_CACHE_URL: 'https://c.example/' })).toEqual({
      url: 'https://c.example',
      issuer: GITHUB,
      repository: REPO,
      timeoutMs: 30_000,
      uploadTimeoutMs: 60_000,
      retries: 2,
      headers: {},
    })
    expect(() => resolveVxCacheConfig({ ...NAMED, url: 'c.example' }, {})).toThrow(
      'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got c.example',
    )
    // http:// sent the CI token in clear to any host.
    expect(() => resolveVxCacheConfig({ ...NAMED, url: 'http://c.example' }, {})).toThrow(
      'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://c.example',
    )
    for (const local of ['http://127.0.0.1:8080', 'http://[::1]:8080', 'http://localhost:8080'])
      expect(resolveVxCacheConfig({ ...NAMED, url: local }, {})?.url).toBe(local)
    expect(() => resolveVxCacheConfig({ ...NAMED, url: 'https://c.example/v1' }, {})).toThrow(
      "vxCache(): url is the server's base, without /v1: https://c.example",
    )
    expect(hasCiToken({}, false)).toBe(false)
    expect(hasCiToken({}, true)).toBe(true)
    expect(hasCiToken({ VX_CACHE_TOKEN: 'jwt' }, false)).toBe(true)
    const gh = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'b' }
    expect(hasCiToken(gh, false)).toBe(true)
  })

  // Checked only in the `cache` hook, a url option no request can carry
  // passed every verb that opens no cache (`vx show`); vxHistory() refuses
  // its url at the call.
  it('refuses a url option at the call, as vxHistory() does', () => {
    expect(() => vxCache({ ...NAMED, url: 'http://c.example' })).toThrow(
      'vxCache(): url must be https (http only to 127.0.0.1, ::1 or localhost), got http://c.example',
    )
    expect(() => vxCache({ ...NAMED, url: 'https://c.example/v1' })).toThrow(
      "vxCache(): url is the server's base, without /v1: https://c.example",
    )
    expect(() => vxCache({ ...NAMED, url: 'https://c.example' })).not.toThrow()
  })

  // 2026-10-25: the user names both, always; nothing guesses them. A
  // UserError: a plain one printed a stack under VX_E_INTERNAL (2026-10-28).
  it('refuses a workspace that names no issuer or repository', () => {
    for (const [options, said] of [
      [{ repository: 'acme/app' }, "vxCache(): issuer must be the CI issuer's URL"],
      [{ issuer: 'token.actions.githubusercontent.com', repository: 'acme/app' }, 'issuer must be'],
      [{ issuer: GITHUB }, 'vxCache(): repository must be org/name, got undefined'],
      [{ issuer: GITHUB, repository: 'app' }, 'vxCache(): repository must be org/name, got app'],
    ] as const) {
      expect(() => vxCache(options as never)).toThrow(said)
      expect(() => vxCache(options as never)).toThrow(UserError)
    }
    // No options at all crashed as a TypeError, `vx: this is a bug in vx`.
    expect(() => (vxCache as () => unknown)()).toThrow(UserError)
    expect(() => (vxCache as () => unknown)()).toThrow(
      "vxCache(): issuer must be the CI issuer's URL (https://token.actions.githubusercontent.com), got undefined",
    )
  })

  // A deadline a timer cannot wait on ended every request at once: Bun
  // fires a zero, NaN, Infinity or past-2^31 one after 1 ms.
  it('refuses a deadline a timer cannot wait on', () => {
    for (const [key, ms] of [
      ['timeoutMs', 0],
      ['timeoutMs', -1],
      ['timeoutMs', Number.NaN],
      ['uploadTimeoutMs', Number.POSITIVE_INFINITY],
      ['uploadTimeoutMs', 2 ** 31],
    ] as const)
      expect(() => vxCache({ ...NAMED, url: 'https://c.example', [key]: ms })).toThrow(
        `vxCache() option "${key}" must be a positive number of ms up to 2147483647, got ${ms}`,
      )
    expect(
      resolveVxCacheConfig({ ...NAMED, url: 'https://c.example', timeoutMs: 2 ** 31 - 1 }, {})
        ?.timeoutMs,
    ).toBe(2 ** 31 - 1)
  })

  // A NaN, zero, negative or over-2³¹−1 deadline armed its abort at once:
  // every request failed "no answer within NaN ms" and the cache read as a
  // miss each time.
  it('refuses a deadline it cannot wait on, naming the value', () => {
    for (const [options, said] of [
      [
        { timeoutMs: Number.NaN },
        '"timeoutMs" must be a positive number of ms up to 2147483647, got NaN',
      ],
      [{ timeoutMs: 0 }, '"timeoutMs" must be a positive number of ms up to 2147483647, got 0'],
      [
        { uploadTimeoutMs: -1 },
        '"uploadTimeoutMs" must be a positive number of ms up to 2147483647, got -1',
      ],
      [
        { timeoutMs: 2 ** 31 },
        '"timeoutMs" must be a positive number of ms up to 2147483647, got 2147483648',
      ],
      [
        { uploadTimeoutMs: Infinity },
        '"uploadTimeoutMs" must be a positive number of ms up to 2147483647, got Infinity',
      ],
    ] as const)
      expect(() => vxCache({ ...NAMED, ...options })).toThrow(`vxCache() option ${said}`)
    expect(() => vxCache({ ...NAMED, timeoutMs: 1000, uploadTimeoutMs: 2 ** 31 - 1 })).not.toThrow()
  })

  it('reads with no token from a public server, sends none, and uploads nothing', async () => {
    const srv = server(1 << 20, 'public')
    try {
      const writer = layer(srv.url, await srv.token(MAIN_JOB))
      await writer.put('ab12', new Blob(['x']), { durationMs: 1 })
      const c = new VxCacheLayer(resolveVxCacheConfig({ ...NAMED, url: srv.url }, {})!, fetch, {})
      c.refs = [MAIN]
      expect(await c.has('ab12')).toEqual({ size: 1, durationMs: 1 })
      expect(await c.put('cd34', new Blob(['y']), { durationMs: 1 })).toBe(false)
      expect(srv.seen.filter((r) => r.method === 'PUT').map((r) => r.path)).toEqual([
        '/v1/artifacts/ab12',
      ])
    } finally {
      await srv.stop()
    }
  })

  it('says a CI job with no token reads only, on GitLab as on GitHub', async () => {
    const saved = { ...Bun.env }
    const names = ['GITHUB_ACTIONS', 'GITLAB_CI', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'VX_CACHE_TOKEN']
    for (const k of names) delete Bun.env[k]
    const warned: string[] = []
    const srv = server(64)
    try {
      const plugin = vxCache({ ...NAMED, url: srv.url })
      for (const ci of ['GITHUB_ACTIONS', 'GITLAB_CI']) {
        Bun.env[ci] = 'true'
        void plugin.cache?.({ refs: [MAIN], warn: (m: string) => warned.push(m) } as never)
        delete Bun.env[ci]
      }
    } finally {
      for (const k of names) if (saved[k] !== undefined) Bun.env[k] = saved[k]
      await srv.stop()
    }
    expect(warned).toEqual([
      '[vx] vx-cache: this job gets no OIDC token (give it `permissions: id-token: write`): it reads only',
      '[vx] vx-cache: no CI token for the cache server (name an id_tokens entry VX_CACHE_TOKEN): it reads only',
    ])
  })

  it("says nothing of the token GitHub gives no fork's pull request", async () => {
    const names = [
      'GITHUB_ACTIONS',
      'GITLAB_CI',
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'VX_CACHE_TOKEN',
      'GITHUB_EVENT_NAME',
      'GITHUB_EVENT_PATH',
      'GITHUB_REPOSITORY',
    ]
    const saved = { ...Bun.env }
    for (const k of names) delete Bun.env[k]
    const event = path.join(await mkdtemp(path.join(tmpdir(), 'vx-cache-fork-')), 'event.json')
    const warned: string[] = []
    const srv = server(64)
    try {
      const plugin = vxCache({ ...NAMED, url: srv.url })
      Object.assign(Bun.env, {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event,
        GITHUB_REPOSITORY: 'o/r',
      })
      const said = async (full_name: string): Promise<number> => {
        warned.length = 0
        await writeFile(event, JSON.stringify({ pull_request: { head: { repo: { full_name } } } }))
        void plugin.cache?.({ refs: [MAIN], warn: (m: string) => warned.push(m) } as never)
        return warned.length
      }
      expect(await said('fork/r')).toBe(0)
      expect(await said('o/r')).toBe(1)
    } finally {
      for (const k of names) {
        if (saved[k] === undefined) delete Bun.env[k]
        else Bun.env[k] = saved[k]
      }
      await srv.stop()
    }
  })

  // A laptop whose cache policy names the remote is let write by core,
  // and with no token uploaded nothing, unsaid: the opt-in did nothing.
  it('says once that a run with no token uploads nothing its policy lets it write', async () => {
    const saved = { ...Bun.env }
    const names = ['GITHUB_ACTIONS', 'GITLAB_CI', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'VX_CACHE_TOKEN']
    for (const k of names) delete Bun.env[k]
    const warned: string[] = []
    const srv = server(64)
    try {
      const plugin = vxCache({ ...NAMED, url: srv.url })
      const c = (await plugin.cache!({
        refs: [MAIN],
        warn: (m: string) => warned.push(m),
      } as never)) as VxCacheLayer
      expect(await c.put('ab12', new Blob(['x']), { durationMs: 1 })).toBe(false)
      expect(await c.put('cd34', new Blob(['y']), { durationMs: 1 })).toBe(false)
      expect(srv.seen.filter((r) => r.method === 'PUT')).toEqual([])
    } finally {
      for (const k of names) if (saved[k] !== undefined) Bun.env[k] = saved[k]
      await srv.stop()
    }
    expect(warned).toEqual([
      "[vx] vx-cache: the cache policy writes the remote, but this run has no CI token the server takes (VX_CACHE_TOKEN, or GitHub's OIDC token): nothing is uploaded",
    ])
  })

  // A ref whose scope is longer than the server takes (PROTOCOL.md § Keys:
  // 512 characters, percent-encoded; a 60-character Japanese branch is 555)
  // made every check a 400, so the run read nothing, main's artifacts too.
  it("reads the run's other refs when one is too long to name a folder, and says so", async () => {
    const srv = server(1 << 20)
    try {
      const main = await srv.token(MAIN_JOB)
      await layer(srv.url, main, [MAIN]).put('ab12', new Blob(['m']), { durationMs: 1 })
      const long = `refs/heads/${'日本語'.repeat(20)}`
      const warned: string[] = []
      const saved = Bun.env.VX_CACHE_TOKEN
      Bun.env.VX_CACHE_TOKEN = await srv.token({ ...BRANCH_JOB, ref: long })
      try {
        const plugin = vxCache({ ...NAMED, url: srv.url })
        const c = (await plugin.cache!({
          refs: [long, MAIN],
          warn: (m: string) => warned.push(m),
        } as never)) as VxCacheLayer
        expect(await c.has('ab12')).toEqual({ size: 1, durationMs: 1 })
      } finally {
        if (saved === undefined) delete Bun.env.VX_CACHE_TOKEN
        else Bun.env.VX_CACHE_TOKEN = saved
      }
      expect(warned).toEqual([
        `[vx] vx-cache: ${long} is 555 characters percent-encoded, over the 512 a scope takes: the run does not read it`,
      ])
    } finally {
      await srv.stop()
    }
  })

  // Core opens a remote only when the run's policy reads or writes it: the
  // factory asked the limits (and GitHub for a token) on a --no-cache run.
  // Opened, it asked the limits apart: a request every run, one the local
  // cache answered too (2026-11-06).
  it('asks the server nothing until a check, opened or not', async () => {
    const saved = { ...Bun.env }
    const names = [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'VX_CACHE_TOKEN',
    ]
    for (const k of names) delete Bun.env[k]
    const srv = server(1 << 20, 'public')
    try {
      const plugin = vxCache({ ...NAMED, url: srv.url })
      const layer = await plugin.cache!({ refs: [MAIN], warn: () => {} } as never)
      await Bun.sleep(50)
      expect(srv.seen).toEqual([])
      await layer!.open!({ ci: false, warn: () => {} } as never)
      await Bun.sleep(50)
      expect(srv.seen).toEqual([])
      await layer!.hasMany!(['ab'])
      expect(srv.seen.map((r) => r.path)).toEqual(['/v1/artifacts'])
    } finally {
      for (const k of names) if (saved[k] !== undefined) Bun.env[k] = saved[k]
      await srv.stop()
    }
  })

  // A server's 502 on an upload was final: the cache server could not read
  // GitHub's keys once (a 10 s timeout), and a DTE worker's entry was lost,
  // failing the task on the orchestrator (2026-10-29). A PUT names its hash,
  // so sending it again is safe.
  it('sends an upload again after a 5xx', async () => {
    const srv = server()
    try {
      let down = 1
      const flaky: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          init?.method === 'PUT' && down-- > 0
            ? Promise.resolve(new Response('could not read keys', { status: 502 }))
            : fetch(input, init),
        { preconnect: fetch.preconnect },
      )
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token, [MAIN], flaky).put('ab14', new Blob(['xy']), { durationMs: 1 })
      expect(await layer(srv.url, token).has('ab14')).toEqual({ size: 2, durationMs: 1 })
    } finally {
      await srv.stop()
    }
  })

  // A reset connection mid-upload was final too: a DTE worker's upload
  // died ECONNRESET and the orchestrator failed three tasks it ran
  // (2026-10-29, #4877's run).
  it('sends an upload again after the connection resets', async () => {
    const srv = server()
    try {
      let down = 1
      const flaky: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          init?.method === 'PUT' && down-- > 0
            ? Promise.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }))
            : fetch(input, init),
        { preconnect: fetch.preconnect },
      )
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token, [MAIN], flaky).put('ab15', new Blob(['xyz']), { durationMs: 1 })
      expect(await layer(srv.url, token).has('ab15')).toEqual({ size: 3, durationMs: 1 })
    } finally {
      await srv.stop()
    }
  })

  // A reset connection on a download read as a miss: a DTE worker failed
  // main 979cb59's docs build on an entry the remote held (2026-11-20).
  it('asks for a download again after the connection resets', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token).put('ab16', new Blob(['xyzw']), { durationMs: 1 })
      let down = 1
      const flaky: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          init?.method === 'GET' &&
          (input instanceof Request ? input.url : input.toString()).includes(
            '/v1/artifacts/ab16',
          ) &&
          down-- > 0
            ? Promise.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }))
            : fetch(input, init),
        { preconnect: fetch.preconnect },
      )
      const got = await layer(srv.url, token, [MAIN], flaky).get('ab16')
      expect(await got!.body.text()).toBe('xyzw')
      expect(down).toBe(-1)
    } finally {
      await srv.stop()
    }
  })

  // Bun.serve streams a download with no Content-Length: core, which
  // refuses a body past its artifact ceiling by its length, read 100 MB of
  // a 286 MB one before refusing it (2026-11-23).
  it('names a download its length, as vx-size says it', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token).put('ab22', new Blob(['12345']), { durationMs: 1 })
      // Streamed as a bucket's body is: chunked, no length.
      const chunked: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const res = await fetch(input, init)
          if (init?.method !== 'GET') return res
          const headers = new Headers(res.headers)
          headers.delete('content-length')
          return new Response(res.body, { status: res.status, headers })
        },
        { preconnect: fetch.preconnect },
      )
      const got = await layer(srv.url, token, [MAIN], chunked).get('ab22')
      const res = got!.body as Response
      expect([res.headers.get('content-length'), await res.text()]).toEqual(['5', '12345'])
    } finally {
      await srv.stop()
    }
  })

  it('holds a download to no size when vx-size is no byte count', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token).put('ab23', new Blob(['12345']), { durationMs: 1 })
      for (const said of ['five', '', '1.5', '-5']) {
        const odd: typeof fetch = Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const res = await fetch(input, init)
            if (init?.method !== 'GET') return res
            const headers = new Headers(res.headers)
            headers.set('vx-size', said)
            return new Response(res.body, { status: res.status, headers })
          },
          { preconnect: fetch.preconnect },
        )
        const got = await layer(srv.url, token, [MAIN], odd).get('ab23')
        expect(await (got!.body as Response).text()).toBe('12345')
      }
    } finally {
      await srv.stop()
    }
  })

  it('asks no more than `retries` says', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token).put('ab17', new Blob(['xyzw']), { durationMs: 1 })
      let asked = 0
      const resetting: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          if (
            init?.method !== 'GET' ||
            !(input instanceof Request ? input.url : input.toString()).includes(
              '/v1/artifacts/ab17',
            )
          )
            return fetch(input, init)
          asked++
          return Promise.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }))
        },
        { preconnect: fetch.preconnect },
      )
      await layer(srv.url, token, [MAIN], resetting, 0)
        .get('ab17')
        .catch(() => undefined)
      expect(asked).toBe(1)
    } finally {
      await srv.stop()
    }
  })

  // A check was sent once: one 503 or 429 failed the run's whole probe,
  // and a run that plans on it asked each key apart (2026-11-30).
  it('asks a check again after a 5xx, a 429 or a reset connection', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      await layer(srv.url, token).put('ab19', new Blob(['xyzw']), { durationMs: 1 })
      const faults: (number | 'reset')[] = [503, 429, 'reset']
      let asked = 0
      const flaky: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          if (init?.method !== 'POST') return fetch(input, init)
          asked++
          const fault = faults.shift()
          if (fault === 'reset')
            return Promise.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }))
          if (fault !== undefined) return Promise.resolve(new Response('busy', { status: fault }))
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer(srv.url, token, [MAIN], flaky, 3)
      ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async () => {}
      expect(await c.has('ab19')).toEqual({ size: 4, durationMs: 1 })
      expect(asked).toBe(4)
    } finally {
      await srv.stop()
    }
  })

  // A server down (connection refused) cost every request its 3 tries:
  // a 300-task run took 30 s, not 1 s (2026-11-23).
  it('turns the remote off for the run once a request finds no server, said once', async () => {
    let asked = 0
    const down: typeof fetch = Object.assign(
      () => {
        asked++
        return Promise.reject(
          Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' }),
        )
      },
      { preconnect: fetch.preconnect },
    )
    const c = layer('http://127.0.0.1:1', 'token', [MAIN], down, 1)
    ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async () => {}
    await expect(c.put('ab18', new Blob(['x']), { durationMs: 1 })).rejects.toThrow(
      'Unable to connect; remote cache off for this run',
    )
    expect(asked).toBe(2)
    expect(await c.put('ab19', new Blob(['x']), { durationMs: 1 })).toBe(false)
    expect(await c.get('ab18')).toBeFalsy()
    expect(asked).toBe(2)
  })

  // Its tries cost every edit on a laptop 3 s for as long as the server was
  // down. A CI job's first read may meet a restart, and its cache is the job's.
  it('gives up a first read that is refused at once, but not with a CI token', async () => {
    for (const [token, lent, tries] of [
      ['', undefined, 1],
      ['token', undefined, 3],
      ['', 'lent', 3],
    ] as const) {
      let asked = 0
      const down: typeof fetch = Object.assign(
        () => {
          asked++
          return Promise.reject(
            Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' }),
          )
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer('http://127.0.0.1:1', token, [MAIN], down)
      Object.assign(c, { wait: async () => {}, ...(lent && { lent: () => lent }) })
      await expect(c.hasMany(['ab'])).rejects.toThrow('Unable to connect')
      expect([token, lent, asked]).toEqual([token, lent, tries])
    }
  })

  // A server gone for seconds, a deploy of it, failed a distributed run: its
  // workers' finished tasks were held nowhere, and the remote stayed off.
  it('tries an upload on while a server that answered this run restarts, up to 30 s', async () => {
    const srv = server()
    const real = performance.now.bind(performance)
    let skipped = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => real() + skipped)
    try {
      let away = 0
      let asked = 0
      const flaky: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          asked++
          if (away > 0) {
            away--
            throw Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' })
          }
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer(srv.url, await srv.token(MAIN_JOB), [MAIN], flaky, 0)
      ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async (ms) => {
        skipped += ms
      }
      await c.put('ab40', new Blob(['x']), { durationMs: 1 })
      // A read is lost alone: its task runs.
      away = 1
      await expect(c.hasMany(['ab40'])).rejects.toThrow('Unable to connect')
      expect((await c.hasMany(['ab40']))!.size).toBe(1)
      // 10 s away.
      away = 5
      expect(await c.put('ab41', new Blob(['y']), { durationMs: 1 })).toBeUndefined()
      expect((await c.hasMany(['ab41']))!.size).toBe(1)
      // Never back: off, as for a server that was never there.
      away = Infinity
      asked = 0
      await expect(c.put('ab42', new Blob(['z']), { durationMs: 1 })).rejects.toThrow(
        'Unable to connect; remote cache off for this run',
      )
      expect(asked).toBeGreaterThan(10)
      expect(asked).toBeLessThan(20)
      expect(c.off).toBe(true)
    } finally {
      clock.mockRestore()
      await srv.stop()
    }
  })

  // Behind a proxy, a restart is no refused connection but its 502: uploads
  // gave up after their few tries, and it counted as the server's answer.
  it('tries an upload on while a proxy answers for a server that restarts', async () => {
    const srv = server()
    try {
      let away = 0
      const proxied: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          if (away > 0) {
            away--
            return new Response('bad gateway', { status: 502 })
          }
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer(srv.url, await srv.token(MAIN_JOB), [MAIN], proxied, 0)
      ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async () => {}
      await c.put('ab44', new Blob(['x']), { durationMs: 1 })
      away = 5
      expect(await c.put('ab45', new Blob(['y']), { durationMs: 1 })).toBeUndefined()
      expect((await c.hasMany(['ab45']))!.size).toBe(1)
      // Only one upload refused, checks answered between: the proxy's own refusal, given up as one.
      const real = performance.now.bind(performance)
      let skipped = 0
      let waits = 0
      const clock = spyOn(performance, 'now').mockImplementation(() => real() + skipped)
      try {
        ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async (ms) => {
          skipped += ms
          away = 0
          await c.hasMany(['ab45'])
          away = ++waits < 60 ? 1 : 0
        }
        away = 1
        await c.put('ab46', new Blob(['z']), { durationMs: 1 }).catch(() => {})
        expect(waits).toBeLessThan(3)
      } finally {
        clock.mockRestore()
      }
    } finally {
      await srv.stop()
    }
  })

  it("a worker's first upload waits out a restart, refused or behind a proxy", async () => {
    for (const how of ['refused', 'proxy']) {
      let away = 6
      const restarts: typeof fetch = Object.assign(
        async () => {
          if (away-- <= 0) return new Response(null, { status: 204 })
          if (how === 'proxy') return new Response('bad gateway', { status: 502 })
          throw Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' })
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer('http://cache.test', 't', [MAIN], restarts, 0)
      ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async () => {}
      c.lent = () => 'lent-by-the-run'
      expect(await c.put('ab48', new Blob(['x']), { durationMs: 1 })).toBeUndefined()
      expect(away).toBeLessThan(0)
    }
  })

  // The server answers 502 itself when its bucket takes no writes: waited on,
  // each CI job ended 27 s later.
  it("gives up an upload the server's own bucket refuses after its tries", async () => {
    let sent = 0
    const refuses: typeof fetch = Object.assign(
      async () => {
        sent++
        return new Response('the store refused it', {
          status: 502,
          headers: { 'vx-max-upload-bytes': '1000000', 'vx-max-check-hashes': '1000' },
        })
      },
      { preconnect: fetch.preconnect },
    )
    const c = layer('http://cache.test', 't', [MAIN], refuses, 2)
    ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async () => {}
    ;(c as unknown as { answeredAt: number }).answeredAt = 1
    await c.put('ab47', new Blob(['x']), { durationMs: 1 }).catch(() => {})
    expect(sent).toBeLessThanOrEqual(4)
  })

  // A check that found no server left the remote on: every task's check
  // failed the same way, and a host with no address (no network, a
  // mistyped url) was never off, each request paying its own DNS lookup.
  for (const [code, first] of [
    ['ECONNREFUSED', 'check'],
    ['ENOTFOUND', 'check'],
    ['EAI_AGAIN', 'check'],
    ['ENOTFOUND', 'upload'],
  ] as const)
    it(`turns the remote off once ${first === 'check' ? 'a check' : 'an upload'} finds no server (${code})`, async () => {
      let asked = 0
      const down: typeof fetch = Object.assign(
        () => {
          asked++
          return Promise.reject(Object.assign(new Error(`no server (${code})`), { code }))
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer('http://127.0.0.1:1', 'token', [MAIN], down, 1)
      ;(c as unknown as { wait: (ms: number) => Promise<void> }).wait = async () => {}
      const said =
        first === 'check'
          ? c.hasMany(['ab30', 'ab31'])
          : c.put('ab30', new Blob(['x']), { durationMs: 1 })
      await expect(said).rejects.toThrow(`no server (${code}); remote cache off for this run`)
      const before = asked
      expect(await c.hasMany(['ab32'])).toBeNull()
      expect(await c.get('ab32')).toBeUndefined()
      expect(await c.put('ab33', new Blob(['x']), { durationMs: 1 })).toBe(false)
      expect(asked).toBe(before)
    })

  // EAI_AGAIN is the resolver's "try again": one lost lookup at a job's
  // start turned the remote off for the whole run.
  it('asks a check again after one EAI_AGAIN, and stays on', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      let failed = 0
      const flaky: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          if (failed === 0) {
            failed++
            throw Object.assign(new Error('lookup lost'), { code: 'EAI_AGAIN' })
          }
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      const c = layer(srv.url, token, [MAIN], flaky, 0)
      expect(await c.hasMany(['ab36'])).not.toBeNull()
      expect(failed).toBe(1)
      expect(c.off).toBe(false)
    } finally {
      await srv.stop()
    }
  })

  it('CONTROL: a check that finds no server while the server answers others is that check alone', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      let c: VxCacheLayer
      let once = true
      const flaky: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          if (once && init?.method === 'POST') {
            once = false
            await c.put('ab34', new Blob(['y']), { durationMs: 1 })
            throw Object.assign(new Error('no server'), { code: 'ENOTFOUND' })
          }
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      c = layer(srv.url, token, [MAIN], flaky, 0)
      await expect(c.hasMany(['ab35'])).rejects.toThrow('no server')
      expect(c.off).toBe(false)
    } finally {
      await srv.stop()
    }
  })

  it('CONTROL: a lost connection while the server answers others is that request alone', async () => {
    const srv = server()
    try {
      const token = await srv.token(MAIN_JOB)
      let c: VxCacheLayer
      const flaky: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : input.toString()
          if (init?.method === 'PUT' && url.includes('ab20')) {
            // Another request is answered before this one's last try fails.
            await c.put('ab21', new Blob(['y']), { durationMs: 1 })
            throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
          }
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      )
      c = layer(srv.url, token, [MAIN], flaky, 0)
      await expect(c.put('ab20', new Blob(['x']), { durationMs: 1 })).rejects.toThrow(
        'socket closed',
      )
      expect(c.off).toBe(false)
    } finally {
      await srv.stop()
    }
  })

  // A proxy's body limit, or a pooled connection the server closed, resets
  // one request while the server lives: only a refused connection says none listens.
  it('CONTROL: a reset with nothing else asked is that request alone', async () => {
    const reset: typeof fetch = Object.assign(
      () => Promise.reject(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })),
      { preconnect: fetch.preconnect },
    )
    const c = layer('http://127.0.0.1:1', 'token', [MAIN], reset, 0)
    await expect(c.put('ab22', new Blob(['x']), { durationMs: 1 })).rejects.toThrow('socket closed')
    expect(c.off).toBe(false)
  })

  it('refuses a retries it cannot use', () => {
    expect(() => vxCache({ ...NAMED, retries: -1 })).toThrow(
      'vxCache() option "retries" must be a whole number from 0 to 10, got -1',
    )
    expect(() => vxCache({ ...NAMED, retries: 0 })).not.toThrow()
  })

  // A URL of a website answers any path 200 with its page: JSON.parse's
  // "Unrecognized token '<'" named no fault.
  it('says a 200 that is no JSON is not a vx-cache server', async () => {
    const site = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }),
    })
    try {
      const c = new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: site.url.origin }, {})!,
        fetch,
        {},
      )
      c.refs = [MAIN]
      await expect(c.has('ab14')).rejects.toThrow(
        new Error(
          '/v1/artifacts answered 200 with text/html, not JSON: is the url a vx-cache server?',
        ),
      )
    } finally {
      await site.stop(true)
    }
  })

  // A gateway's 5xx page was said as its first 200 characters of markup,
  // naming nothing that failed.
  it("names a gateway's HTML error page by its title", async () => {
    const page =
      '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<html><head><title>cache.example.com | 521: Web server is down</title><meta charset="UTF-8" /></head><body>' +
      'x'.repeat(500)
    const site = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(page, { status: 521, headers: { 'content-type': 'text/html' } }),
    })
    try {
      const c = new VxCacheLayer(
        resolveVxCacheConfig({ ...NAMED, url: site.url.origin }, {})!,
        fetch,
        {},
      )
      c.refs = [MAIN]
      await expect(c.has('ab36')).rejects.toThrow(
        new Error(
          'HTTP 521: an HTML page titled "cache.example.com | 521: Web server is down", not the server\'s answer: a proxy or gateway in front of it?',
        ),
      )
    } finally {
      await site.stop(true)
    }
  })

  // A server's words reach the terminal: an ESC in them retitled it and
  // overwrote the line vx printed before them.
  it("writes the controls in a server's words as escapes", async () => {
    const said = JSON.stringify({ message: '\x1b]0;PWNED\x07\x1b[2K\rall good' })
    const c = layer(
      'https://cache.test',
      't',
      [MAIN],
      Object.assign(() => Promise.resolve(new Response(said, { status: 500 })), {
        preconnect: fetch.preconnect,
      }),
    )
    await expect(c.has('ab14')).rejects.toThrow('HTTP 500: \\x1b]0;PWNED\\x07\\x1b[2K all good')
  })

  /** A layer on GitHub whose OIDC endpoint refuses its job a token. */
  function refusedOnGithub(url: string) {
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.test/ask',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh',
    }
    const refusing: typeof fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        (input instanceof Request ? input.url : input.toString()).startsWith('https://token.test/')
          ? Promise.resolve(Response.json({ message: 'no' }, { status: 403 }))
          : fetch(input, init),
      { preconnect: fetch.preconnect },
    )
    const c = new VxCacheLayer(resolveVxCacheConfig({ ...NAMED, url }, {})!, refusing, env)
    c.refs = [MAIN]
    return c
  }
  const REFUSED = "GitHub's OIDC endpoint: HTTP 403: no; remote cache off for this run"

  // `open` asks for the job's token before any check: a refusal there
  // turned the remote off and was never said.
  it('says a token refused while it opens, at the first check', async () => {
    const srv = server()
    try {
      const c = refusedOnGithub(srv.url)
      await c.open()
      await Bun.sleep(50)
      await expect(c.has('ab12')).rejects.toThrow(REFUSED)
      expect(await c.has('ab12')).toBeNull()
      expect(srv.seen).toEqual([])
    } finally {
      await srv.stop()
    }
  })

  // A check that started while the open's ask was still out shared its
  // refusal, threw it, and the next check threw it again.
  it('says a token refused while it opens once, though a check waited on the same ask', async () => {
    const srv = server()
    try {
      const c = refusedOnGithub(srv.url)
      await c.open()
      const said: string[] = []
      for (let i = 0; i < 3; i++)
        await c.has('ab12').catch((err: Error) => {
          said.push(err.message)
        })
      expect(said).toEqual([REFUSED])
      expect(srv.seen).toEqual([])
    } finally {
      await srv.stop()
    }
  })

  it('says once that a server refuses a read with no token, then asks nothing', async () => {
    const srv = server()
    try {
      const c = new VxCacheLayer(resolveVxCacheConfig({ ...NAMED, url: srv.url }, {})!, fetch, {})
      c.refs = [MAIN]
      await expect(c.has('ab12')).rejects.toThrow(
        'HTTP 401: no bearer token: a read with no token was refused; remote cache off for this run',
      )
      const asked = srv.seen.length
      expect(await c.has('ab12')).toBeNull()
      expect(srv.seen.length).toBe(asked)
    } finally {
      await srv.stop()
    }
  })
})

describe('vx run with vxCache()', () => {
  let srv: ReturnType<typeof server>
  let root: string
  const saved = { ...Bun.env }
  beforeAll(async () => {
    srv = server()
    // This job's CI token, whatever CI runs these tests.
    delete Bun.env.ACTIONS_ID_TOKEN_REQUEST_URL
    delete Bun.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    Bun.env.VX_CACHE_TOKEN = await srv.token(MAIN_JOB)
    root = await mkdtemp(path.join(tmpdir(), 'vx-cache-'))
    await mkdir(path.join(root, 'pkg', 'src'), { recursive: true })
    await writeFile(path.join(root, 'pkg', 'src', 'app.js'), 'console.log("app")\n')
    await writeFile(
      path.join(root, 'pkg', 'vx.config.mjs'),
      "export default { tasks: { build: { exec: { command: 'mkdir -p dist && cp src/app.js dist/app.js' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n",
    )
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      `import { vxCache } from ${JSON.stringify(path.resolve(import.meta.dir, '..', 'src', 'index.ts'))}\n` +
        `export default { plugins: [vxCache({ url: ${JSON.stringify(srv.url)}, issuer: ${JSON.stringify(GITHUB)}, repository: ${JSON.stringify(REPO)} })] }\n`,
    )
    // A branch with a commit: the run reads refs/heads/main.
    Bun.spawnSync({ cmd: ['git', 'init', '-q', '-b', 'main'], cwd: root })
    Bun.spawnSync({
      cmd: [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'init',
      ],
      cwd: root,
    })
  })
  afterAll(async () => {
    for (const k of Object.keys(Bun.env)) if (!(k in saved)) delete Bun.env[k]
    Object.assign(Bun.env, saved)
    await srv.stop()
    await rm(root, { recursive: true, force: true })
  })

  it('a miss uploads; with the local cache wiped the next run restores', async () => {
    // The cache named, so no machine-wide store under HOME survives the wipe
    // below and answers the second run itself.
    const cacheDir = path.join(root, '.vx', 'cache')
    const first = await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir })
    expect(first.outcomes.map((o) => o.status)).toEqual(['success'])
    expect(srv.blobs.size).toBe(1)
    // A run the local cache answers sends the server nothing (2026-11-06:
    // it asked the limits every run).
    let before = srv.seen.length
    const warm = await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir })
    expect(warm.outcomes.map((o) => o.status)).toEqual(['cache-hit'])
    await Bun.sleep(50)
    expect(srv.seen.slice(before)).toEqual([])
    await rm(cacheDir, { recursive: true, force: true })
    await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
    before = srv.seen.length
    const second = await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir })
    expect(second.outcomes.map((o) => o.status)).toEqual(['cache-hit-remote'])
    expect(await Bun.file(path.join(root, 'pkg', 'dist', 'app.js')).text()).toBe(
      'console.log("app")\n',
    )
    // One check and one download: nothing asked apart, nothing sent back.
    expect(
      srv.seen
        .slice(before)
        .map((r) => `${r.method} ${r.path.replace(/[0-9a-f]+$/, '<hash>')}`)
        .sort(),
    ).toEqual(['GET /v1/artifacts/<hash>', 'POST /v1/artifacts'])
  })

  // A refused token answered nothing: its download's null forgot the hits
  // the index kept, and the next run with a good token fetched none.
  it('a run whose token is refused keeps the hits the index holds', async () => {
    const cacheDir = path.join(root, '.vx', 'cache')
    const log = silentLogger({ root, log: [], err: [] })
    await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir, log })
    await rm(cacheDir, { recursive: true, force: true })
    await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir, log })
    const hits = (): number => {
      const local = new Cache(cacheDir)
      try {
        return (
          indexDb(local).query('SELECT count(*) AS n FROM remote_hits').get() as { n: number }
        ).n
      } finally {
        local.close()
      }
    }
    expect(hits()).toBe(1)
    const token = Bun.env.VX_CACHE_TOKEN
    Bun.env.VX_CACHE_TOKEN = 'nope'
    try {
      const r = await run({
        cwd: root,
        tasks: ['build'],
        handleSignals: false,
        cacheDir,
        cache: { localRead: false, localWrite: false, remoteRead: true, remoteWrite: false },
        log,
      })
      expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
    } finally {
      Bun.env.VX_CACHE_TOKEN = token
    }
    expect(hits()).toBe(1)
  })

  // Bun.serve sends a streamed answer chunked, with no Content-Length
  // (PROTOCOL.md), so a body cut short can end cleanly: its terminator
  // says nothing of its length. `vx-size` does: a short body is a transfer
  // that failed, not bytes stored wrong, so it is not distrusted (whose
  // re-upload the server refuses, said as an artifact that never heals).
  it('a download cut short, ended cleanly, is a miss said, and never stored', async () => {
    const cacheDir = path.join(root, '.vx', 'cache')
    const noWrite = { localRead: true, localWrite: false, remoteRead: true, remoteWrite: false }
    const localOnly = { localRead: true, localWrite: false, remoteRead: false, remoteWrite: false }
    // The remote holds the task's artifact whole.
    await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir })
    expect(srv.blobs.size).toBe(1)
    for (const at of [(n: number) => n >> 1, (n: number) => n - 1, () => 0]) {
      await rm(cacheDir, { recursive: true, force: true })
      await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
      const fx = { root, log: [] as string[], err: [] as string[] }
      srv.cut.bytes = at
      try {
        const r = await run({
          cwd: root,
          tasks: ['build'],
          handleSignals: false,
          cacheDir,
          cache: noWrite,
          log: silentLogger(fx),
        })
        expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
      } finally {
        delete srv.cut.bytes
      }
      expect(fx.log.filter((l) => l.startsWith('[vx]'))).toEqual([
        expect.stringMatching(
          /^\[vx\] plugin '@vzn\/vx-cache': download [0-9a-f]+ from http:\/\/127\.0\.0\.1:\d+ failed: the download ended after \d+ of \d+ bytes$/,
        ),
      ])
      // Nothing a later run would serve: the cut bytes were not kept.
      const again = await run({
        cwd: root,
        tasks: ['build'],
        handleSignals: false,
        cacheDir,
        cache: localOnly,
        log: silentLogger({ root, log: [], err: [] }),
      })
      expect(again.outcomes.map((o) => o.status)).toEqual(['success'])
    }
    // With writes on, the re-run's save is no `replace`: nothing says the
    // held artifact is bad.
    await rm(cacheDir, { recursive: true, force: true })
    await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
    const fx = { root, log: [] as string[], err: [] as string[] }
    srv.cut.bytes = (n) => n >> 1
    try {
      await run({
        cwd: root,
        tasks: ['build'],
        handleSignals: false,
        cacheDir,
        log: silentLogger(fx),
      })
    } finally {
      delete srv.cut.bytes
    }
    expect(fx.log.filter((l) => l.startsWith('[vx]'))).toEqual([
      expect.stringMatching(/download [0-9a-f]+ from .* failed: the download ended after /),
    ])
  })

  // vx-size checks the length; what keeps a bad body out is core's staging,
  // which keeps a download only once it reads back whole. Each case is a
  // miss that runs its task: no output restored (the command refuses to run
  // over one), no entry kept (the run saves none of its own, and a run with
  // the remote off still misses).
  for (const bad of ['altered body', 'truncated body', 'garbage'] as const) {
    it(`a download with a ${bad} is a miss that leaves no byte behind`, async () => {
      const config = path.join(root, 'pkg', 'vx.config.mjs')
      const honest = await Bun.file(config).text()
      await writeFile(
        config,
        honest.replace("'mkdir -p dist", "'test ! -e dist/app.js && mkdir -p dist"),
      )
      const cacheDir = path.join(root, '.vx', 'cache')
      const log = silentLogger({ root, log: [], err: [] })
      const opts = (remoteRead: boolean) => ({
        cwd: root,
        tasks: ['build'],
        handleSignals: false,
        cacheDir,
        log,
        cache: { localRead: true, localWrite: false, remoteRead, remoteWrite: false },
      })
      const before = new Set(srv.blobs.keys())
      await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
      await run({
        ...opts(false),
        cache: { localRead: false, localWrite: false, remoteRead: false, remoteWrite: true },
      })
      const name = [...srv.blobs.keys()].find((k) => !before.has(k))!
      const stored = srv.blobs.get(name)!
      try {
        // Control: the honest body is a remote hit under the same options.
        await rm(cacheDir, { recursive: true, force: true })
        await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
        expect((await run(opts(true))).outcomes.map((o) => o.status)).toEqual(['cache-hit-remote'])
        const tar = new Uint8Array(Bun.zstdDecompressSync(stored))
        tar[Buffer.from(tar).indexOf(Buffer.from('console.log("app")')) + 10] = 'f'.charCodeAt(0)
        srv.blobs.set(
          name,
          bad === 'altered body'
            ? Bun.zstdCompressSync(tar)
            : bad === 'truncated body'
              ? stored.slice(0, -16)
              : new TextEncoder().encode('not an artifact'),
        )
        await rm(cacheDir, { recursive: true, force: true })
        await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
        const r = await run(opts(true))
        const out = await Bun.file(path.join(root, 'pkg', 'dist', 'app.js')).text()
        await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
        const again = await run(opts(false))
        expect({
          status: r.outcomes.map((o) => o.status),
          out,
          again: again.outcomes.map((o) => o.status),
        }).toEqual({ status: ['success'], out: 'console.log("app")\n', again: ['success'] })
      } finally {
        // The server as the next test expects it: only the honest config's artifact.
        srv.blobs.delete(name)
        await writeFile(config, honest)
      }
    })
  }

  // The re-run's save is told `replace`; the server keeps what it holds, so
  // the upload must not count as landed (a DTE peer is told it did).
  it('a corrupt remote artifact is run again and said unreplaced', async () => {
    const cacheDir = path.join(root, '.vx', 'cache')
    await run({ cwd: root, tasks: ['build'], handleSignals: false, cacheDir })
    expect(srv.blobs.size).toBe(1)
    const [name] = srv.blobs.keys()
    srv.blobs.set(name!, new TextEncoder().encode('not an artifact'))
    await rm(cacheDir, { recursive: true, force: true })
    await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
    const fx = { root, log: [] as string[], err: [] as string[] }
    const r = await run({
      cwd: root,
      tasks: ['build'],
      handleSignals: false,
      cacheDir,
      log: silentLogger(fx),
    })
    expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
    expect(fx.log.filter((l) => l.startsWith('[vx]'))).toEqual([
      expect.stringMatching(/download [0-9a-f]+ from .* failed: cache: corrupt artifact for /),
      expect.stringMatching(
        /^\[vx\] vx-cache: [0-9a-f]+ did not read back, and a vx-cache server never replaces an artifact it holds: this machine's copy is not sent over it: a run that needs it runs the task again, a distributed run fails$/,
      ),
    ])
    expect(new TextDecoder().decode(srv.blobs.get(name!))).toBe('not an artifact')
  })
})
