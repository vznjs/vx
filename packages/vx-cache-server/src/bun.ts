#!/usr/bin/env -S bun --no-env-file --no-install
// `vx-cache-server` on Bun: artifacts in an S3-compatible bucket, nothing
// else, so any number of nodes share one bucket (PROTOCOL.md, README.md).

import { parseArgs } from 'node:util'
import { oidcAuth, parseAllow, Refusal, statusLine } from '@vzn/vx-devtools'
import { isCount, parseDuration } from './protocol.js'
import { createCacheServer, DEFAULT_LIMITS, limitsFrom } from './server.js'
import type { Blobs, Held } from './store.js'

const USAGE = `usage: vx-cache-server [--port 8080] [--host 0.0.0.0]
  ALLOW           who may take part, space separated, each issuer:owner/repo:workflow
                  (README.md § CI tokens); only their jobs' OIDC tokens are taken
  AUDIENCE        the aud a CI token names: the origin clients reach this server at
  READ_ACCESS     public: a request with no token reads a repository ALLOW names
  S3_BUCKET       the bucket; S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID,
                  S3_SECRET_ACCESS_KEY and S3_SESSION_TOKEN (or AWS_…) as Bun's
                  S3 client reads them
  MAX_CHECK_HASHES  lookups one check makes, hashes × scopes (default ${DEFAULT_LIMITS.maxCheckHashes})
  MAX_UPLOAD_BYTES  the largest upload, one artifact (default ${DEFAULT_LIMITS.maxUploadBytes})`

/**
 * S3's answers that ask to be sent again (500 InternalError, 503 SlowDown):
 * a read is asked up to three times, 50 then 100 ms apart, as the Worker
 * asks R2 again. On the first, a check or a download failed 502.
 */
const AGAIN_STATUS = new Set([500, 503])
const S3_TRIES = 3
/** How long the bucket may take to answer one HEAD. */
const HEAD_MS = 5000

/** The most one PUT may carry on S3, 5 GiB: a larger artifact failed at the bucket, 502. */
const S3_MAX_PUT = 5 * 1024 ** 3

/**
 * An S3-compatible bucket through Bun's S3 client. Reads go through a
 * presigned URL: one request answers a GET's bytes and size, or its 404,
 * and Bun answers `new Response(s3File)` with a redirect a client may not
 * reach.
 */
export function s3Blobs(client: Bun.S3Client, headMs = HEAD_MS): Blobs {
  const ask = async (name: string, method: 'GET' | 'HEAD'): Promise<Response | null> => {
    let res: Response
    for (let attempt = 1; ; attempt++) {
      // Identity: Bun's fetch asks for gzip and inflates it, and a
      // compressed answer's Content-Length is not the artifact's size.
      try {
        res = await fetch(client.presign(name, { method }), {
          method,
          headers: { 'accept-encoding': 'identity' },
          // A HEAD is shared by every check that asks meanwhile: one never answered held them all.
          ...(method === 'HEAD' ? { signal: AbortSignal.timeout(headMs) } : {}),
        })
      } catch (err) {
        if (method !== 'HEAD' || attempt === S3_TRIES) throw err
        continue
      }
      if (attempt === S3_TRIES || !AGAIN_STATUS.has(res.status)) break
      await res.body?.cancel()
      await Bun.sleep(50 * attempt)
    }
    if (res.status === 404) {
      await res.body?.cancel()
      return null
    }
    if (!res.ok) {
      const said = method === 'GET' ? await res.text() : (await res.body?.cancel(), await why(name))
      // S3 answers an object it lacks 403 to a key without s3:ListBucket; one
      // that may not read at all then misses, and its upload names the refusal.
      if (res.status === 403 && /<Code>AccessDenied<\/Code>/.test(said)) return null
      throw new Error(`the bucket answered ${method} ${res.status}${reasonOf(said)}`)
    }
    return res
  }
  /**
   * A HEAD's refusal has no body; a GET of its first byte names why. A
   * skewed clock (RequestTimeTooSkewed) read as a wrong key did, 403.
   */
  const why = async (name: string): Promise<string> => {
    try {
      const res = await fetch(client.presign(name), { headers: { range: 'bytes=0-0' } })
      return res.ok ? (await res.body?.cancel(), '') : await res.text()
    } catch {
      // quiet: only the reason is lost; the HEAD's own refusal is still said
      return ''
    }
  }
  /** What a HEAD says of it: null when the bucket has none. */
  const headOf = async (name: string): Promise<Held | null> => {
    const res = await ask(name, 'HEAD')
    if (res === null) return null
    // Number(null) is 0: a HEAD naming no length is no size, not an empty artifact.
    const length = res.headers.get('content-length')
    const size = length === null || length.trim() === '' ? Number.NaN : Number(length)
    if (!isCount(size)) throw new Error('the bucket answered HEAD with no Content-Length')
    return { size, ...durationIn(res) }
  }
  /** The HEADs on their way, shared by every check that asks meanwhile. */
  const asking = new Map<string, Promise<Held | null>>()
  return {
    async put(name, body, size, durationMs) {
      let seen = 0
      const counted = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            seen += chunk.byteLength
            if (seen > size) throw new Refusal(400, `the body is longer than ${size} bytes`)
            controller.enqueue(chunk)
          },
          flush() {
            if (seen !== size) throw new Refusal(400, `the body is ${seen} bytes, not ${size}`)
          },
        }),
      )
      // Not `client.write`: Bun's S3 client reads the body to its end without
      // waiting for the bucket, so a server held every upload in memory.
      const res = await fetch(client.presign(name, { method: 'PUT' }), {
        method: 'PUT',
        body: counted,
        headers: {
          'content-length': String(size),
          'content-type': `${BINARY}${durationMs === undefined ? '' : `${DURATION}${durationMs}`}`,
        },
      })
      if (!res.ok)
        throw new Error(`the bucket answered PUT ${res.status}${reasonOf(await res.text())}`)
      await res.body?.cancel()
      // One asked before these bytes landed says there are none.
      asking.delete(name)
    },
    async get(name) {
      const res = await ask(name, 'GET')
      if (res === null) return null
      const length = res.headers.get('content-length')
      const named = length === null || length.trim() === '' ? Number.NaN : Number(length)
      if (isCount(named))
        return { body: res.body ?? new Blob([]).stream(), size: named, ...durationIn(res) }
      // Sent chunked: Number(null) named it 0 bytes in vx-size, and a client
      // holding the download to that read every one as a miss.
      await res.body?.cancel()
      const held = await headOf(name)
      if (held === null) return null
      const again = await ask(name, 'GET')
      return again === null ? null : { body: again.body ?? new Blob([]).stream(), ...held }
    },
    // A push starts a matrix of jobs that all ask about the same keys at once:
    // ten jobs of 3,000 sent 60,000 HEADs, and the last check took 7 s.
    head: (name, bucket) => {
      if (bucket === true) return headOf(name)
      const known = asking.get(name)
      if (known !== undefined) return known
      const asked = headOf(name).finally(() => {
        if (asking.get(name) === asked) asking.delete(name)
      })
      asking.set(name, asked)
      return asked
    },
  }
}

const BINARY = 'application/octet-stream'
/**
 * The task's time, kept as a parameter of the object's Content-Type: a
 * presigned upload may carry one, where S3 refuses an `x-amz-meta-*` header
 * its signature does not name, and Bun signs none.
 */
const DURATION = '; vx-duration-ms='

function durationIn(res: Response): { durationMs?: number } {
  const type = res.headers.get('content-type') ?? ''
  const at = type.indexOf(DURATION)
  const durationMs = at < 0 ? undefined : parseDuration(type.slice(at + DURATION.length))
  return durationMs === undefined ? {} : { durationMs }
}

/** ` <Code>: <Message>` of an S3 error document, or nothing. */
function reasonOf(xml: string): string {
  const tag = (t: string) => new RegExp(`<${t}>([^<]{1,400})</${t}>`).exec(xml)?.[1]
  const code = tag('Code')
  if (code === undefined) return ''
  const said = tag('Message')
  return ` ${code}${said === undefined ? '' : `: ${said}`}`
}

/**
 * The handler on Bun.serve. Bun's own body limit is lifted: the handler
 * refuses an upload past `MAX_UPLOAD_BYTES` by its Content-Length, as a
 * `{ code, message }`, where Bun's 413 had no body and the client warned
 * with no reason.
 */
export function listen(
  fetch: (req: Request) => Promise<Response>,
  hostname: string,
  port: number,
): Bun.Server<undefined> {
  return Bun.serve({
    hostname,
    port,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    // Over the client's own 30 s: Bun's 10 s hung up on a request whose bucket
    // took longer to start its answer.
    idleTimeout: 60,
    fetch,
  })
}

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: '8080' },
      host: { type: 'string', default: '0.0.0.0' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  const env = Bun.env
  if (env['S3_BUCKET'] === undefined || env['S3_BUCKET'] === '') fail(`set S3_BUCKET\n${USAGE}`)
  // Digits only: Number('') is 0, a random port for `--port "$PORT"` with
  // PORT unset, and Number read 0x50 as 80 and 1e1 as 10.
  const port = /^\d+$/.test(values.port) ? Number(values.port) : Number.NaN
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    fail(`--port: not a port: ${values.port}`)
  // Bun.serve reads '' as localhost: unreachable from another host or container.
  if (values.host.trim() === '') fail(`--host: needs an address, got '${values.host}'`)
  let allow
  let limits
  try {
    allow = parseAllow(env['ALLOW'] ?? '')
  } catch (err) {
    fail(`ALLOW: ${(err as Error).message}`)
  }
  // An empty one started a server that refused every request.
  if (allow.length === 0) fail(`set ALLOW\n${USAGE}`)
  try {
    limits = { ...DEFAULT_LIMITS, ...limitsFrom(env) }
  } catch (err) {
    fail((err as Error).message)
  }
  if (limits.maxUploadBytes > S3_MAX_PUT)
    fail(
      `MAX_UPLOAD_BYTES: S3 takes at most ${S3_MAX_PUT} bytes in one upload, not ${limits.maxUploadBytes}`,
    )
  // Bun's client signs for any endpoint: `ftp://x` as https://x, and one no
  // URL can hold for a host no request reaches, each request then a 502.
  for (const name of ['S3_ENDPOINT', 'AWS_ENDPOINT']) {
    const said = env[name]?.trim() ?? ''
    if (said === '') continue
    const url = URL.parse(said.includes('://') ? said : `https://${said}`)
    if (url === null || !/^https?:$/.test(url.protocol) || url.hostname === '')
      fail(`${name}: an http(s) URL or a host such as s3.example.com, not ${env[name]}`)
  }
  const client = new Bun.S3Client({ bucket: env['S3_BUCKET'] })
  try {
    // Signs offline: refuses missing credentials now, not every request 502.
    client.presign('vx-cache-server')
  } catch (err) {
    fail(`S3: ${(err as Error).message}`)
  }
  // Unset, the audience would be the origin a request names: its Host
  // header, which the client picks. Workers know their own hostnames.
  const audience = env['AUDIENCE']?.trim() ?? ''
  if (audience === '')
    fail(
      `set AUDIENCE: the aud a CI token names, the origin clients reach this server at\n${USAGE}`,
    )
  const handle = createCacheServer({
    blobs: s3Blobs(client),
    authorize: oidcAuth({
      allow,
      readAccess: env['READ_ACCESS'],
      audience,
    }),
    limits,
  })
  const server = listen(handle, values.host, port)
  process.stdout.write(statusLine('ok', 'vx-cache-server', `listening on ${server.url.href}`))
  const stop = (): void => void server.stop().then(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

function fail(message: string): never {
  process.stderr.write(statusLine('err', 'vx-cache-server', message))
  process.exit(2)
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2))
  } catch (err) {
    // parseArgs names the flag it refused, not the ones there are.
    const usage = (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS') ? `\n${USAGE}` : ''
    fail(`${err instanceof Error ? err.message : String(err)}${usage}`)
  }
}
