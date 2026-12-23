// The Bun server: an S3-compatible bucket, and nothing else.

import { createServer, type AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it, spyOn } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { oidcAuth } from '@vzn/vx-devtools'
import { listen, s3Blobs } from '../src/bun.js'
import { blobName } from '../src/store.js'
import { createCacheServer, limitsFrom } from '../src/server.js'
import { conformance, hashOf, scopeOf } from './conformance.js'
import { fakeS3, type FakeS3 } from './fake-s3.js'
import {
  ALLOW,
  ALLOW_VAR,
  GITHUB,
  type Issuer,
  issuer,
  JOBS,
  MAIN_JOB,
  NAMED,
  REPO,
} from './issuer.js'

const LIMITS = { maxCheckHashes: 50, maxUploadBytes: 7 * 1024 * 1024 }

let s3: FakeS3
let server: Bun.Server<undefined>
let iss: Issuer
let token = ''

beforeAll(async () => {
  s3 = fakeS3()
  iss = await issuer()
  const handle = createCacheServer({
    blobs: s3Blobs(
      new Bun.S3Client({ endpoint: s3.url, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
    ),
    authorize: oidcAuth({ allow: ALLOW, fetchJson: iss.fetchJson }),
    limits: LIMITS,
  })
  server = listen(handle, '127.0.0.1', 0)
  token = await iss.sign(MAIN_JOB, server.url.origin)
})

afterAll(async () => {
  await server.stop(true)
  await s3.stop()
})

conformance('Bun with S3', {
  base: () => server.url.href,
  sign: (job) => iss.sign(JOBS[job], server.url.origin),
  issuer: GITHUB,
  repository: REPO,
  ...LIMITS,
})

it('names an object by the hashes of its issuer, repository and ref, and checks one HEAD per hash and scope', async () => {
  const k = 'abc123'
  await fetch(new URL(`/v1/artifacts/${k}`, server.url), {
    method: 'PUT',
    body: 'x',
    headers: { ...NAMED, authorization: `Bearer ${token}` },
  })
  const main = scopeOf('refs/heads/main')
  const name = await blobName(GITHUB, REPO, main, k)
  // SHA-256's first 128 bits of each, by an implementation apart from the server's.
  expect(name).toBe(`${hashOf(GITHUB)}/${hashOf(REPO)}/${hashOf('refs/heads/main')}/abc123`)
  expect(name).toBe(
    'dd9c65dd99f49e3d0ff1d11acfec9a12/5f89da0438fa1b1767532b58bd38cda2/f921bd05e68b03740c450e565e0e6173/abc123',
  )
  // No name is readable in the bucket: not the issuer's host, the repository or the branch.
  expect(name).not.toMatch(/github|acme|app|main|refs/)
  expect(s3.objects.get(`/b/${name}`)).toEqual(new TextEncoder().encode('x'))
  const before = s3.log.length
  const check = async (hashes: string[]) =>
    (
      await fetch(new URL('/v1/artifacts', server.url), {
        method: 'POST',
        body: JSON.stringify({ hashes, scopes: [main] }),
        headers: { ...NAMED, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      })
    ).json()
  expect(await check([k])).toEqual({ [k]: { size: 1, scope: main } })
  expect(s3.log.slice(before).map((l) => l.split('?')[0])).toEqual([`HEAD /b/${name}`])
})

it('names each issuer, repository and branch apart, every folder 32 hex digits', async () => {
  const a = scopeOf('refs/heads/a/b')
  const name = await blobName('i', 'o/r', a, 'f')
  expect(name).toMatch(/^[0-9a-f]{32}\/[0-9a-f]{32}\/[0-9a-f]{32}\/f$/)
  expect(await blobName('j', 'o/r', a, 'f')).not.toBe(name)
  expect(await blobName('i', 'o/r2', a, 'f')).not.toBe(name)
  expect(await blobName('i', 'o/r', scopeOf('refs/heads/a/c'), 'f')).not.toBe(name)
  // A slash moved between repository and ref names another object.
  expect(await blobName('i', 'o', scopeOf('refs/heads/a/b'), 'f')).not.toBe(name)
})

it('reads the limits from the environment, and refuses one that is not a count', () => {
  expect(limitsFrom({ MAX_CHECK_HASHES: '9', MAX_UPLOAD_BYTES: '' })).toEqual({ maxCheckHashes: 9 })
  expect(() => limitsFrom({ MAX_CHECK_HASHES: '1.5' })).toThrow(
    'MAX_CHECK_HASHES: not a whole number above 0: 1.5',
  )
})

// Number() read 0x10 as 16 and 1e3 as 1000, as it read --port, which takes
// digits only since c4d2ce089c.
it('reads a limit only as decimal digits', () => {
  for (const v of ['0x10', '1e3', ' 9', '9 ', '+9'])
    expect(() => limitsFrom({ MAX_UPLOAD_BYTES: v })).toThrow(
      `MAX_UPLOAD_BYTES: not a whole number above 0: ${v}`,
    )
  expect(limitsFrom({ MAX_UPLOAD_BYTES: '16' })).toEqual({ maxUploadBytes: 16 })
})

// wrangler.jsonc writes a var as JSON: a number was skipped, and the
// default limit served in its place.
it('reads a limit a Worker var gives as a number, and refuses another type', () => {
  expect(limitsFrom({ MAX_UPLOAD_BYTES: 5 })).toEqual({ maxUploadBytes: 5 })
  expect(() => limitsFrom({ MAX_UPLOAD_BYTES: [5] })).toThrow(
    'MAX_UPLOAD_BYTES: not a whole number above 0: [5]',
  )
})

// A truncated upload stored would be a wrong artifact under a right key:
// the worst a cache does.
it('refuses a body of another length than its Content-Length, and stores nothing', async () => {
  const before = s3.objects.size
  for (const [body, length, said] of [
    ['abc', '5', 'the body is 3 bytes, not 5'],
    ['abcdef', '2', 'the body is longer than 2 bytes'],
  ] as const) {
    const res = await createCacheServer({
      blobs: s3Blobs(
        new Bun.S3Client({ endpoint: s3.url, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
      ),
      authorize: oidcAuth({ allow: ALLOW, fetchJson: iss.fetchJson }),
    })(
      new Request(`http://x.test/v1/artifacts/fe${length}`, {
        method: 'PUT',
        body: new Blob([body]).stream(),
        headers: {
          ...NAMED,
          authorization: `Bearer ${await iss.sign(MAIN_JOB, 'http://x.test')}`,
          'content-length': length,
        },
        duplex: 'half',
      } as RequestInit),
    )
    expect([res.status, ((await res.json()) as { message: string }).message]).toEqual([400, said])
  }
  expect(s3.objects.size).toBe(before)
})

// Past 5 MB Bun's S3 client uploads in parts: a body that ends short
// must abort the upload, never complete it with the parts sent.
it('stores nothing of an upload that ends short', async () => {
  const before = s3.objects.size
  const blobs = s3Blobs(
    new Bun.S3Client({ endpoint: s3.url, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
  )
  const sent = 12 * 1024 * 1024
  let pulled = 0
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (pulled >= sent) return c.close()
      pulled += 1024 * 1024
      c.enqueue(new Uint8Array(1024 * 1024).fill(97))
    },
  })
  await expect(blobs.put('short', body, sent + 1)).rejects.toThrow(
    `the body is ${sent} bytes, not ${sent + 1}`,
  )
  expect(s3.objects.size).toBe(before)
})

// Bun's S3 client read a body to its end without waiting for the bucket: a
// server held every upload in memory, and eight CI jobs ended its container.
it('reads an upload no faster than the bucket takes it', async () => {
  const held: Bun.Socket<undefined>[] = []
  const stuck = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    // Takes the head, then not another byte.
    socket: { open: (s) => void held.push(s), data: (s) => void s.pause() },
  })
  try {
    const endpoint = `http://127.0.0.1:${stuck.port}`
    const blobs = s3Blobs(
      new Bun.S3Client({ endpoint, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
    )
    const MIB = 1024 * 1024
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += MIB
        c.enqueue(new Uint8Array(MIB))
      },
    })
    // quiet: the bucket's end, below, fails it
    const put = blobs.put('slow', body, 512 * MIB).catch(() => 'failed')
    let last = -1
    while (last !== pulled) {
      last = pulled
      await Bun.sleep(300)
    }
    expect(pulled).toBeGreaterThan(0)
    expect(pulled).toBeLessThan(64 * MIB)
    for (const s of held) s.terminate()
    expect(await put).toBe('failed')
  } finally {
    stuck.stop(true)
  }
}, 30_000)

// S3 answers an object it lacks 403 AccessDenied to a key without
// s3:ListBucket: every check failed, and the server stored nothing.
it('reads an object the bucket will not say it lacks as a miss, and a wrong key as a failure', async () => {
  const refuse = (code: string) =>
    fakeS3(0, (req) =>
      req.method === 'PUT'
        ? undefined
        : new Response(
            req.method === 'HEAD'
              ? null
              : `<Error><Code>${code}</Code><Message>no</Message></Error>`,
            { status: 403 },
          ),
    )
  const lacking = refuse('AccessDenied')
  const wrong = refuse('SignatureDoesNotMatch')
  const blobs = (url: string) =>
    s3Blobs(
      new Bun.S3Client({ endpoint: url, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
    )
  try {
    expect(await blobs(lacking.url).head('x')).toBeNull()
    expect(await blobs(lacking.url).get('x')).toBeNull()
    await expect(blobs(wrong.url).head('x')).rejects.toThrow('403 SignatureDoesNotMatch')
    await expect(blobs(wrong.url).get('x')).rejects.toThrow('403 SignatureDoesNotMatch')
  } finally {
    await lacking.stop()
    await wrong.stop()
  }
})

// A push starts a matrix whose jobs all ask about the same keys at once: a HEAD
// each for ten jobs of 3,000 tasks took 7 s, and downloads were given up.
it('asks the bucket once for lookups of one object made at once, and an upload for itself', async () => {
  const gate = Promise.withResolvers<void>()
  const bucket = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      heads += req.method === 'HEAD' ? 1 : 0
      await gate.promise
      if (req.method === 'PUT') await req.arrayBuffer()
      return new Response(null, { status: req.method === 'PUT' ? 200 : 404 })
    },
  })
  let heads = 0
  try {
    const blobs = s3Blobs(
      new Bun.S3Client({
        endpoint: bucket.url.href,
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
      }),
    )
    const checks = Array.from({ length: 10 }, () => blobs.head('k'))
    const own = blobs.head('k', true)
    gate.resolve()
    expect((await Promise.all([...checks, own])).every((held) => held === null)).toBe(true)
    expect(heads).toBe(2)
    // Nothing is kept of an answer.
    expect(await blobs.head('k')).toBeNull()
    expect(heads).toBe(3)
  } finally {
    await bucket.stop(true)
  }
})

// Shared by every check that asked meanwhile, one HEAD whose connection died
// held each CI job a minute, until the server's own request timed out.
it('asks the bucket again for a HEAD it never answers', async () => {
  let heads = 0
  const bucket = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => (++heads === 1 ? new Promise(() => {}) : new Response(null, { status: 404 })),
  })
  try {
    const blobs = s3Blobs(
      new Bun.S3Client({
        endpoint: bucket.url.href,
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
      }),
      50,
    )
    expect(await Promise.all([blobs.head('k'), blobs.head('k')])).toEqual([null, null])
    expect(heads).toBe(2)
  } finally {
    await bucket.stop(true)
  }
})

it('answers a flag it does not know with its usage', () => {
  const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--bogus'], {
    stderr: 'pipe',
  })
  const [said, usage] = Bun.stripANSI(cli.stderr.toString()).split('\n')
  expect([cli.exitCode, said, usage?.split(' ').slice(0, 2).join(' ')]).toEqual([
    2,
    "✗ vx-cache-server  Unknown option '--bogus'",
    'usage: vx-cache-server',
  ])
})

it('names ALLOW when it cannot be read', () => {
  const said = (allow: string) => {
    const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
      env: { ...process.env, S3_BUCKET: 'b', ALLOW: allow },
      stderr: 'pipe',
    })
    return [cli.exitCode, Bun.stripANSI(cli.stderr.toString())]
  }
  expect([said('acme/app'), said('https://x:acme:ci.yml')]).toEqual([
    [2, '✗ vx-cache-server  ALLOW: acme/app is not issuer:owner/repo:workflow\n'],
    [2, '✗ vx-cache-server  ALLOW: https://x:acme:ci.yml is not issuer:owner/repo:workflow\n'],
  ])
})

it('refuses to start with ALLOW empty: it would refuse every request', () => {
  for (const allow of [undefined, '', ' ']) {
    const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
      env: { ...process.env, S3_BUCKET: 'b', ...(allow === undefined ? {} : { ALLOW: allow }) },
      stderr: 'pipe',
      // Started, it would listen until killed.
      timeout: 10_000,
    })
    const [said, usage] = Bun.stripANSI(cli.stderr.toString()).split('\n')
    expect([cli.exitCode, said, usage?.split(' ').slice(0, 2).join(' ')]).toEqual([
      2,
      '✗ vx-cache-server  set ALLOW',
      'usage: vx-cache-server',
    ])
  }
})

// Unset, the audience was the origin the request named, its Host header:
// a token minted for another service was taken by sending its host.
it('refuses to start without AUDIENCE', () => {
  const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
    env: {
      ...process.env,
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'a',
      S3_SECRET_ACCESS_KEY: 's',
      ALLOW: ALLOW_VAR,
      AUDIENCE: '',
    },
    stderr: 'pipe',
    // Started, it would listen until killed.
    timeout: 10_000,
  })
  expect([cli.exitCode, Bun.stripANSI(cli.stderr.toString()).split('\n')[0]]).toEqual([
    2,
    '✗ vx-cache-server  set AUDIENCE: the aud a CI token names, the origin clients reach this server at',
  ])
})

// jose matches aud exactly: AUDIENCE with a pasted newline, or as a URL
// with a slash or path after its origin (vxCache() asks CI for the origin),
// refused every token as the wrong audience. The Workers entry reads its
// origin (worker.test.ts); so does this one. The issuer is on loopback, as the
// image's smoke test serves it, so the spawned server reaches its keys.
it('reads AUDIENCE as its origin, without the blanks around it', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] }
  const keys = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/.well-known/openid-configuration'
        ? Response.json({ jwks_uri: new URL('/keys', req.url).href })
        : Response.json(jwks),
  })
  const at = keys.url.origin
  const cli = Bun.spawn(
    ['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0', '--host', '127.0.0.1'],
    {
      env: {
        ...process.env,
        S3_BUCKET: 'b',
        S3_ENDPOINT: s3.url,
        S3_ACCESS_KEY_ID: 'a',
        S3_SECRET_ACCESS_KEY: 's',
        ALLOW: `${at}:${REPO}:.gitlab-ci.yml`,
        AUDIENCE: ' https://cache.example/\n',
      },
      stdout: 'pipe',
    },
  )
  try {
    const line = Bun.stripANSI(
      new TextDecoder().decode((await cli.stdout.getReader().read()).value),
    )
    const base = /on (\S+)/.exec(line)![1]!
    const token = await new SignJWT({
      project_path: REPO,
      ci_config_ref_uri: `${at.replace(/^https?:\/\//, '')}/${REPO}//.gitlab-ci.yml@refs/heads/main`,
      ref_path: 'refs/heads/main',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(at)
      .setAudience('https://cache.example')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey)
    const res = await fetch(new URL('/v1/capabilities', base), {
      headers: {
        authorization: `Bearer ${token}`,
        'vx-issuer': hashOf(at),
        'vx-repository': hashOf(REPO),
      },
    })
    expect(res.status).toBe(200)
  } finally {
    cli.kill()
    await cli.exited
    await keys.stop(true)
  }
})

it('refuses to start with an upload limit past what S3 takes at once', () => {
  const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
    env: { ...process.env, S3_BUCKET: 'b', ALLOW: ALLOW_VAR, MAX_UPLOAD_BYTES: '5368709121' },
    stderr: 'pipe',
    timeout: 10_000,
  })
  expect([cli.exitCode, Bun.stripANSI(cli.stderr.toString()).split('\n')[0]]).toEqual([
    2,
    '✗ vx-cache-server  MAX_UPLOAD_BYTES: S3 takes at most 5368709120 bytes in one upload, not 5368709121',
  ])
})

it('refuses to start with an AUDIENCE that is no URL', () => {
  const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
    env: {
      ...process.env,
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'a',
      S3_SECRET_ACCESS_KEY: 's',
      ALLOW: ALLOW_VAR,
      AUDIENCE: 'cache.example',
    },
    stderr: 'pipe',
    // Started, it would listen until killed.
    timeout: 10_000,
  })
  expect([cli.exitCode, Bun.stripANSI(cli.stderr.toString()).split('\n')[0]]).toEqual([
    2,
    '✗ vx-cache-server  AUDIENCE: the origin clients reach this server at (https://cache.example.com), not cache.example',
  ])
})

it('refuses an empty --port: Number of it is 0, a random port', () => {
  const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', ''], {
    env: { ...process.env, S3_BUCKET: 'b', ALLOW: '' },
    stderr: 'pipe',
  })
  expect([cli.exitCode, Bun.stripANSI(cli.stderr.toString())]).toEqual([
    2,
    '✗ vx-cache-server  --port: not a port: \n',
  ])
})

// With no S3 credentials the server listened, said so, and answered every
// request 502: a deploy looked up while it could serve nothing.
it('refuses to start with no S3 credentials', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(S3|AWS)_/.test(k)))
  const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
    env: { ...env, S3_BUCKET: 'b', ALLOW: ALLOW_VAR },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 3000,
  })
  expect([
    cli.exitCode,
    Bun.stripANSI(cli.stdout.toString()),
    Bun.stripANSI(cli.stderr.toString()),
  ]).toEqual([2, '', expect.stringMatching(/^✗ vx-cache-server {2}S3: Missing S3 credentials\./)])
})

// Bun's S3 client takes any S3_ENDPOINT: `ftp://x` signed for https://x,
// `::not a url::` for a host no request reaches. The server listened and
// answered every request 502.
it('refuses to start with an S3 endpoint that is no http(s) URL or host', () => {
  for (const [name, value] of [
    ['S3_ENDPOINT', '::not a url::'],
    ['S3_ENDPOINT', 'ftp://s3.example.com'],
    ['AWS_ENDPOINT', 'https://'],
  ] as const) {
    const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0'], {
      env: {
        ...process.env,
        S3_BUCKET: 'b',
        S3_ACCESS_KEY_ID: 'a',
        S3_SECRET_ACCESS_KEY: 's',
        ALLOW: ALLOW_VAR,
        AUDIENCE: 'https://cache.example.com',
        [name]: value,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    })
    expect([name, cli.exitCode, Bun.stripANSI(cli.stderr.toString()).split('\n')[0]]).toEqual([
      name,
      2,
      `✗ vx-cache-server  ${name}: an http(s) URL or a host such as s3.example.com, not ${value}`,
    ])
  }
}, 30_000)

// Bun's fetch asks for gzip and inflates what it is sent, so a bucket (or
// a proxy before it) that compressed an answer named the compressed
// Content-Length as the artifact's size: a check and a download said
// fewer bytes than the artifact holds.
it('reads sizes off the bytes as stored, never a compressed answer', async () => {
  const bytes = 'vx '.repeat(10_000)
  const gzipping = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      if (!/gzip/.test(req.headers.get('accept-encoding') ?? '')) {
        return new Response(req.method === 'HEAD' ? null : bytes, {
          headers: { 'content-length': String(bytes.length) },
        })
      }
      const z = Bun.gzipSync(bytes)
      return new Response(req.method === 'HEAD' ? null : z, {
        headers: { 'content-encoding': 'gzip', 'content-length': String(z.byteLength) },
      })
    },
  })
  try {
    const blobs = s3Blobs(
      new Bun.S3Client({
        endpoint: gzipping.url.href,
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
      }),
    )
    const got = (await blobs.get('x'))!
    expect([
      got.size,
      (await new Response(got.body).text()).length,
      (await blobs.head('x'))?.size,
    ]).toEqual([bytes.length, bytes.length, bytes.length])
  } finally {
    await gzipping.stop(true)
  }
})

// Number(null) is 0: a HEAD naming no Content-Length was an artifact of
// 0 bytes to a check and a HEAD. A download sent chunked takes its size
// from a HEAD, so a bucket that names it nowhere serves none.
it('takes no size the bucket did not state', async () => {
  const unsized = createServer((sock) =>
    sock.once('data', () =>
      sock.end('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n'),
    ),
  )
  await new Promise<void>((r) => unsized.listen(0, '127.0.0.1', r))
  try {
    const blobs = s3Blobs(
      new Bun.S3Client({
        endpoint: `http://127.0.0.1:${(unsized.address() as AddressInfo).port}`,
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
      }),
    )
    await expect(blobs.head('x')).rejects.toThrow('the bucket answered HEAD with no Content-Length')
    await expect(blobs.get('x')).rejects.toThrow('the bucket answered HEAD with no Content-Length')
  } finally {
    unsized.close()
  }
})

// Number(null) is 0 again: a GET answered chunked named its artifact 0
// bytes in vx-size, which vx holds a download to, so every download of it
// was a miss ("ran past its 0 bytes") under a key marked immutable.
it('names the size the bucket holds for a download the bucket sent chunked', async () => {
  const chunked = createServer((sock) =>
    sock.once('data', (req) =>
      sock.end(
        req.toString().startsWith('HEAD ')
          ? 'HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\n'
          : 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n',
      ),
    ),
  )
  await new Promise<void>((r) => chunked.listen(0, '127.0.0.1', r))
  const blobs = s3Blobs(
    new Bun.S3Client({
      endpoint: `http://127.0.0.1:${(chunked.address() as AddressInfo).port}`,
      bucket: 'b',
      accessKeyId: 'a',
      secretAccessKey: 's',
    }),
  )
  const served = listen(
    createCacheServer({ blobs, authorize: async () => ({ issuer: GITHUB, repository: REPO }) }),
    '127.0.0.1',
    0,
  )
  try {
    const res = await fetch(new URL('/v1/artifacts/ab', served.url), {
      headers: { 'vx-scope': scopeOf('refs/heads/main') },
    })
    expect([res.status, res.headers.get('vx-size'), await res.text()]).toEqual([200, '3', 'abc'])
  } finally {
    await served.stop(true)
    chunked.close()
  }
})

// The bucket's fault is not the server's: a 500 said the server broke,
// where the bucket an operator runs is what to look at.
it("answers a bucket that cannot be read 502, naming the bucket's answer", async () => {
  const down = async (): Promise<never> => {
    throw new Error('the bucket answered HEAD 503')
  }
  const handle = createCacheServer({
    blobs: { get: down, head: down, put: down },
    authorize: oidcAuth({ allow: ALLOW, fetchJson: iss.fetchJson }),
  })
  const headers = {
    ...NAMED,
    authorization: `Bearer ${await iss.sign(MAIN_JOB, 'http://x.test')}`,
    'vx-scope': scopeOf('refs/heads/main'),
  }
  const said = async (path: string, init: RequestInit = {}) => {
    const res = await handle(new Request(`http://x.test${path}`, { headers, ...init }))
    return [res.status, await res.json()]
  }
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const bucket = {
    code: 'bad_gateway',
    message: 'the bucket could not be read: the bucket answered HEAD 503',
  }
  expect([
    await said('/v1/artifacts/ab'),
    await said('/v1/artifacts', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ hashes: ['ab'], scopes: [scopeOf('refs/heads/main')] }),
    }),
    await said('/v1/artifacts/ab', {
      method: 'PUT',
      headers: { ...headers, 'content-length': '1' },
      body: 'x',
    }),
  ]).toEqual([
    [502, bucket],
    [502, bucket],
    [502, bucket],
  ])
  // The operator sees it too: a 502 is no client's to fix.
  expect(logged.mock.calls.map(([line]) => line)).toEqual([
    `vx-cache-server: GET /v1/artifacts/ab: ${bucket.message}`,
    `vx-cache-server: POST /v1/artifacts: ${bucket.message}`,
    `vx-cache-server: PUT /v1/artifacts/ab: ${bucket.message}`,
  ])
  logged.mockRestore()
})

// A client that left mid-upload (a cancelled run, a dropped link) failed
// the bucket's write, and was logged as "502 the bucket refused the
// artifact": the operator was told of a fault that is no one's.
it("answers an upload its client left as the client's, never the bucket's 502", async () => {
  const errors: string[] = []
  const logged = console.error
  console.error = (...args: unknown[]) => void errors.push(args.join(' '))
  const left = new AbortController()
  let res: Response
  try {
    res = await createCacheServer({
      blobs: {
        put: async () => {
          left.abort()
          throw new DOMException('The connection was closed.', 'AbortError')
        },
        get: async () => null,
        head: async () => null,
      },
      authorize: async () => ({ issuer: GITHUB, repository: REPO, write: 'refs/heads/main' }),
    })(
      new Request('http://x.test/v1/artifacts/abc', {
        method: 'PUT',
        body: 'partial',
        headers: { 'content-length': '100' },
        signal: left.signal,
      }),
    )
  } finally {
    console.error = logged
  }
  expect({ status: res.status, errors }).toEqual({ status: 400, errors: [] })
  expect(await res.json()).toEqual({
    code: 'bad_request',
    message: 'the upload ended before its body did: the client left',
  })
})

// A failed request logged the bare error, no server name, method or route,
// beside the history server's `vx-history-server: <method> <path>: <why>`.
it('logs a request it failed with its name, method and path', async () => {
  const errors: string[] = []
  const logged = console.error
  console.error = (...args: unknown[]) => void errors.push(args.join(' '))
  try {
    const res = await createCacheServer({
      blobs: { put: async () => {}, get: async () => null, head: async () => null },
      // A fault of the server's own (not the bucket's 502): its 500.
      authorize: async () => {
        throw new Error('the check broke')
      },
    })(new Request('http://x.test/v1/artifacts/abc', { method: 'HEAD' }))
    expect(res.status).toBe(500)
  } finally {
    console.error = logged
  }
  expect(errors).toEqual(['vx-cache-server: HEAD /v1/artifacts/abc: Error: the check broke'])
})
it('takes --port only as decimal digits: Number read 0x50 as 80 and 1e1 as 10', () => {
  const said = (port: string) => {
    const cli = Bun.spawnSync(['bun', `${import.meta.dir}/../src/bun.ts`, '--port', port], {
      env: { ...process.env, S3_BUCKET: 'b', ALLOW: '', AUDIENCE: 'https://cache.example' },
      stderr: 'pipe',
      // A port it took binds and serves: end it rather than hang.
      timeout: 2000,
    })
    return [cli.exitCode, Bun.stripANSI(cli.stderr.toString())]
  }
  expect(['0x50', '1e1', ' 80', '80.0'].map(said)).toEqual([
    [2, '✗ vx-cache-server  --port: not a port: 0x50\n'],
    [2, '✗ vx-cache-server  --port: not a port: 1e1\n'],
    [2, '✗ vx-cache-server  --port: not a port:  80\n'],
    [2, '✗ vx-cache-server  --port: not a port: 80.0\n'],
  ])
}, 30_000)

it("refuses an empty --host: Bun bound '' to localhost alone", () => {
  const cli = Bun.spawnSync(
    ['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0', '--host', ''],
    {
      env: { ...process.env, S3_BUCKET: 'b', ALLOW: '', AUDIENCE: 'https://cache.example' },
      stderr: 'pipe',
      // A host it took binds and serves: end it rather than hang.
      timeout: 2000,
    },
  )
  expect([cli.exitCode, Bun.stripANSI(cli.stderr.toString())]).toEqual([
    2,
    "✗ vx-cache-server  --host: needs an address, got ''\n",
  ])
})

// The bucket's outage is not the server's fault nor the client's: every
// route answers it 502, as an upload's already did, and never a bare 500.
it('answers 502 naming the bucket on every route while the bucket fails', async () => {
  const down = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response('<Error><Code>InternalError</Code></Error>', { status: 500 }),
  })
  try {
    const handle = createCacheServer({
      blobs: s3Blobs(
        new Bun.S3Client({
          endpoint: down.url.href,
          bucket: 'b',
          accessKeyId: 'a',
          secretAccessKey: 's',
        }),
      ),
      authorize: oidcAuth({ allow: ALLOW, fetchJson: iss.fetchJson }),
    })
    const headers = {
      ...NAMED,
      authorization: `Bearer ${await iss.sign(MAIN_JOB, 'http://x.test')}`,
      'vx-scope': scopeOf('refs/heads/main'),
      'content-type': 'application/json',
    }
    const ask = (method: string, path: string, body?: string) =>
      handle(
        new Request(`http://x.test${path}`, {
          method,
          headers: { ...headers, 'content-length': String(body?.length ?? 0) },
          body,
        }),
      )
    const answers = [
      await ask('GET', '/v1/artifacts/ab'),
      await ask('PUT', '/v1/artifacts/ab', 'x'),
      await ask(
        'POST',
        '/v1/artifacts',
        JSON.stringify({ hashes: ['ab'], scopes: [scopeOf('refs/heads/x')] }),
      ),
    ]
    expect(await Promise.all(answers.map(async (r) => [r.status, await r.json()]))).toEqual([
      [
        502,
        {
          code: 'bad_gateway',
          message: 'the bucket could not be read: the bucket answered GET 500 InternalError',
        },
      ],
      [
        502,
        {
          code: 'bad_gateway',
          message: 'the bucket could not be read: the bucket answered HEAD 500 InternalError',
        },
      ],
      [
        502,
        {
          code: 'bad_gateway',
          message: 'the bucket could not be read: the bucket answered HEAD 500 InternalError',
        },
      ],
    ])
    expect((await ask('HEAD', '/v1/artifacts/ab')).status).toBe(502)
  } finally {
    await down.stop(true)
  }
})

// A bucket that refuses the server's signatures for its clock (S3's
// RequestTimeTooSkewed) answered "the bucket answered HEAD 403" on every
// check and download, as a wrong key does: the operator could not tell a
// clock from a credential. The bucket's own reason is named.
it("names the bucket's reason for a refused read: a skewed clock is not a wrong key", async () => {
  const skewed =
    '<?xml version="1.0" encoding="UTF-8"?><Error><Code>RequestTimeTooSkewed</Code>' +
    '<Message>The difference between the request time and the current time is too large.</Message></Error>'
  const s3 = fakeS3(0, () => new Response(skewed, { status: 403 }))
  try {
    const handle = createCacheServer({
      blobs: s3Blobs(
        new Bun.S3Client({ endpoint: s3.url, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
      ),
      authorize: oidcAuth({ allow: ALLOW, fetchJson: iss.fetchJson }),
    })
    const headers = {
      ...NAMED,
      authorization: `Bearer ${await iss.sign(MAIN_JOB, 'http://x.test')}`,
      'vx-scope': scopeOf('refs/heads/main'),
      'content-type': 'application/json',
    }
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const said = async (method: string, path: string, body?: string) => {
      const res = await handle(new Request(`http://x.test${path}`, { method, headers, body }))
      return [res.status, ((await res.json()) as { message: string }).message]
    }
    const reason =
      '403 RequestTimeTooSkewed: The difference between the request time and the current time is too large.'
    expect([
      await said('GET', '/v1/artifacts/ab'),
      await said(
        'POST',
        '/v1/artifacts',
        JSON.stringify({ hashes: ['ab'], scopes: [scopeOf('refs/heads/main')] }),
      ),
    ]).toEqual([
      [502, `the bucket could not be read: the bucket answered GET ${reason}`],
      [502, `the bucket could not be read: the bucket answered HEAD ${reason}`],
    ])
    logged.mockRestore()
  } finally {
    await s3.stop()
  }
})

// R2's "ask again" answers are retried on Workers (src/worker.ts); S3's
// own (503 SlowDown, 500 InternalError) failed a Bun server's check or
// download 502 on the first, so the client lost a hit Workers kept.
it('asks a read again while S3 says to, as Workers does R2', async () => {
  const refused = new Set<string>()
  const flaky = fakeS3(0, (req) => {
    // Each read's first ask: a HEAD throttled, a GET's internal error.
    if (req.method === 'PUT' || refused.has(req.method)) return undefined
    refused.add(req.method)
    return req.method === 'HEAD'
      ? new Response(null, { status: 503 })
      : new Response('<Error><Code>InternalError</Code></Error>', { status: 500 })
  })
  try {
    const blobs = s3Blobs(
      new Bun.S3Client({
        endpoint: flaky.url,
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
      }),
    )
    await blobs.put('k', new Blob(['abc']).stream(), 3)
    expect(await blobs.head('k')).toEqual({ size: 3 })
    const got = await blobs.get('k')
    expect(got === null ? null : await new Response(got.body).text()).toBe('abc')
    expect([...refused]).toEqual(['HEAD', 'GET'])
  } finally {
    await flaky.stop()
  }
})

// A throttled part (S3's 503 SlowDown) is retried, then the upload is
// aborted: no object, no part left behind, and the client told 502.
it('stores nothing of an upload the bucket throttles, and says why', async () => {
  const slow = fakeS3(0, (req) =>
    req.method === 'PUT'
      ? new Response(
          '<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>',
          { status: 503 },
        )
      : undefined,
  )
  try {
    const blobs = s3Blobs(
      new Bun.S3Client({ endpoint: slow.url, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }),
    )
    const size = 12 * 1024 * 1024
    await expect(blobs.put('m', new Blob([new Uint8Array(size)]).stream(), size)).rejects.toThrow(
      'Please reduce your request rate.',
    )
    expect(slow.objects.size).toBe(0)
  } finally {
    await slow.stop()
  }
})

// A bucket that cuts a download short after its headers: the server has
// already answered 200, so the cut must reach the client as a failed
// transfer (vxCache reads it as a miss), never a clean end it could cache.
it('passes a download the bucket cut short on as a failed transfer, never a whole body', async () => {
  const sent = 'a'.repeat(200_000)
  const cut = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(sock, d) {
        const line = Buffer.from(d).toString('latin1')
        if (!line.includes('\r\n\r\n')) return
        const head = `HTTP/1.1 200 OK\r\ncontent-length: ${sent.length + 100}\r\nconnection: close\r\n\r\n`
        sock.write(line.startsWith('HEAD') ? head : head + sent)
        sock.end()
      },
    },
  })
  const handle = createCacheServer({
    blobs: s3Blobs(
      new Bun.S3Client({
        endpoint: `http://127.0.0.1:${cut.port}`,
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
      }),
    ),
    authorize: oidcAuth({ allow: ALLOW, fetchJson: iss.fetchJson }),
  })
  const served = listen(handle, '127.0.0.1', 0)
  try {
    const authorization = `Bearer ${await iss.sign(MAIN_JOB, served.url.origin)}`
    // The cut may land before the server sent its headers (a loaded machine
    // relays no byte first): then the request itself fails. Either way, no
    // body ends clean.
    const ended = fetch(`${served.url.origin}/v1/artifacts/ab`, {
      headers: { ...NAMED, authorization, 'vx-scope': scopeOf('refs/heads/main') },
    }).then(async (res) => {
      expect([res.status, res.headers.get('vx-size')]).toEqual([200, String(sent.length + 100)])
      await res.arrayBuffer()
    })
    await expect(ended).rejects.toThrow()
  } finally {
    await served.stop(true)
    cut.stop(true)
  }
})

// Bun's own body cap was the upload limit: a check longer than a small
// MAX_UPLOAD_BYTES was refused before the server read it, 413 with no
// `{ code, message }`, and so was an upload past it.
it('takes a check longer than MAX_UPLOAD_BYTES, and answers every refusal itself', async () => {
  const cli = Bun.spawn(
    ['bun', `${import.meta.dir}/../src/bun.ts`, '--port', '0', '--host', '127.0.0.1'],
    {
      env: {
        ...process.env,
        S3_BUCKET: 'b',
        S3_ENDPOINT: s3.url,
        S3_ACCESS_KEY_ID: 'a',
        S3_SECRET_ACCESS_KEY: 's',
        ALLOW: ALLOW_VAR,
        AUDIENCE: 'https://cache.example',
        READ_ACCESS: 'public',
        MAX_UPLOAD_BYTES: '1000',
      },
      stdout: 'pipe',
    },
  )
  try {
    const reader = cli.stdout.getReader()
    const line = Bun.stripANSI(new TextDecoder().decode((await reader.read()).value))
    const base = /on (\S+)/.exec(line)![1]!
    const hashes = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(64, 'a'))
    const check = await fetch(new URL('/v1/artifacts', base), {
      method: 'POST',
      body: JSON.stringify({ hashes, scopes: [scopeOf('refs/heads/main')] }),
      headers: { ...NAMED, 'content-type': 'application/json' },
    })
    const held = (await check.text()) || 'null'
    expect([check.status, Object.keys(JSON.parse(held) ?? {}).length]).toEqual([200, 40])
    const upload = await fetch(new URL('/v1/artifacts/ab', base), {
      method: 'PUT',
      body: 'x'.repeat(2000),
      headers: NAMED,
    })
    expect([upload.status, JSON.parse((await upload.text()) || 'null')]).toEqual([
      403,
      { code: 'forbidden', message: 'this request reads only' },
    ])
  } finally {
    cli.kill()
    await cli.exited
  }
})

// The image pinned jose itself (`bun add jose@…`), apart from the version
// @vzn/vx-devtools pins: a bump there left the image on the old one.
it('builds its image with the dependencies package.json pins, naming no version of its own', async () => {
  const dockerfile = await Bun.file(`${import.meta.dir}/../Dockerfile`).text()
  expect(dockerfile).not.toMatch(/bun add/)
  expect(dockerfile).toContain('bun install --production')
})

it('refuses a write whose ref is over 512 characters percent-encoded: no read could name its folder', async () => {
  const put = async (ref: string) => {
    const t = await iss.sign({ ...MAIN_JOB, ref }, server.url.origin)
    return fetch(new URL(`/v1/artifacts/${'e'.repeat(8)}`, server.url), {
      method: 'PUT',
      body: 'x',
      headers: { ...NAMED, authorization: `Bearer ${t}` },
    })
  }
  const at = 'refs/heads/' + 'é'.repeat(82) + 'aaaaa'
  expect(scopeOf(at).length).toBe(512)
  expect((await put(at)).status).toBe(204)
  const over = at + 'a'
  const objects = s3.objects.size
  const res = await put(over)
  expect([res.status, await res.json()]).toEqual([
    403,
    {
      code: 'forbidden',
      message: `this job's ref is 513 characters percent-encoded, over the 512 a scope takes: this request reads only`,
    },
  ])
  expect(s3.objects.size).toBe(objects)
})

const PLACEHOLDER: Record<string, string> = {
  ALLOW: 'https://token.actions.githubusercontent.com:acme/app:ci.yml',
  S3_ENDPOINT: 'https://s3.example.com',
}

// A user starts the image as its Dockerfile's header or the README shows:
// the header's run set no AUDIENCE, which the server refuses to start
// without, so it exited at once with a usage.
it('starts with the variables each docker run the Dockerfile and README show sets', async () => {
  const runs = await Promise.all(
    ['Dockerfile', 'README.md'].map(async (f) => {
      const text = await Bun.file(`${import.meta.dir}/../${f}`).text()
      // A run continued over lines (`\` at a line's end) is one run.
      const run = /docker run [^\n]*/.exec(text.replace(/^# {0,3}/gm, '').replace(/\\\n/g, ' '))
      expect(run, f).not.toBeNull()
      return Object.fromEntries(
        [...run![0].matchAll(/-e ([A-Z_0-9]+)=('[^']*'|\S*)/g)].map((m) => [
          m[1]!,
          // A placeholder (…) stands for the user's own value.
          m[2]!.replace(/^'|'$/g, '').replace('…', PLACEHOLDER[m[1]!] ?? 'x'),
        ]),
      )
    }),
  )
  const said = async (env: Record<string, string>) => {
    const proc = Bun.spawn(
      [process.execPath, `${import.meta.dir}/../src/bun.ts`, '--port', '0', '--host', '127.0.0.1'],
      { env: { PATH: process.env['PATH'] ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' },
    )
    const reader = proc.stdout.getReader()
    const { value } = await reader.read()
    proc.kill()
    await proc.exited
    return (
      Bun.stripANSI(new TextDecoder().decode(value)).split(' listening')[0]! ||
      (await new Response(proc.stderr).text())
    )
  }
  expect(await Promise.all(runs.map(said))).toEqual(runs.map(() => '✓ vx-cache-server '))
}, 30_000)
