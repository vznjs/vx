// vx-cache v1 (PROTOCOL.md) over any `Blobs` bucket: one fetch handler the Bun
// server, the Worker and the Docker image all serve. No database: an artifact
// is one object, named by the hashes of its issuer, repository name and ref, then
// its own hash, and a
// read names the exact scope it wants.

import { type Access, type Authorize, errorJson, notAllowed, Refusal } from '@vzn/vx-devtools'
import {
  DURATION_HEADER,
  isCount,
  isHash,
  LIMIT_HEADERS,
  parseDuration,
  SCOPE_HEADER,
} from './protocol.js'
import { blobName, type Blobs, type Held } from './store.js'

/** What an operator may set; each defaults, and a backend may cap them. */
export interface Limits {
  /** The lookups one check makes: its hashes times its scopes. */
  readonly maxCheckHashes: number
  /** The largest upload, in bytes: one artifact. */
  readonly maxUploadBytes: number
}

export const DEFAULT_LIMITS: Limits = {
  maxCheckHashes: 500,
  maxUploadBytes: 100_000_000,
}

export interface ServerOptions {
  blobs: Blobs
  authorize: Authorize
  limits?: Partial<Limits>
}

const VARS = {
  maxCheckHashes: 'MAX_CHECK_HASHES',
  maxUploadBytes: 'MAX_UPLOAD_BYTES',
} as const

/**
 * `MAX_CHECK_HASHES` and `MAX_UPLOAD_BYTES` from the environment, each a
 * whole number above 0: a string, or a number as wrangler.jsonc may write
 * it (a number was skipped, unsaid, for the default).
 */
export function limitsFrom(env: object): Partial<Limits> {
  const out: Partial<Record<keyof Limits, number>> = {}
  for (const [field, name] of Object.entries(VARS) as [keyof Limits, string][]) {
    const v = (env as Record<string, unknown>)[name]
    if (v === undefined || v === '') continue
    // A Worker var may be JSON: a number was skipped, the default served.
    // A string is digits only, as --port is: Number read 0x10 as 16.
    const n =
      typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : Number.NaN
    if (!(Number.isSafeInteger(n) && n > 0))
      throw new Error(
        `${name}: not a whole number above 0: ${typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v)}`,
      )
    out[field] = n
  }
  return out
}

/** A held artifact's bytes never change. */
const IMMUTABLE = 'private, max-age=31536000, immutable'

/**
 * An answer from the first scope named is that key's, which never
 * changes; private: its token chose the repository. One from a later
 * scope changes once an earlier one holds the hash.
 */
const cacheOf = (at: number): string => (at === 0 ? IMMUTABLE : 'private, no-cache')

/**
 * A scope on the wire: a ref (`refs/…`), percent-encoded as
 * `encodeURIComponent` does. One spelling per ref, so a scope a check answers
 * is the one a download names; at most 512 characters.
 */
const SCOPE_MAX = 512
const isScope = (scope: string): boolean => {
  if (scope.length > SCOPE_MAX || !scope.startsWith('refs%2F')) return false
  try {
    return encodeURIComponent(decodeURIComponent(scope)) === scope
  } catch {
    // quiet: a broken escape (`%E0`) is a bad scope, which the caller refuses `400`.
    return false
  }
}

export function createCacheServer(opts: ServerOptions): (req: Request) => Promise<Response> {
  const { blobs, authorize } = opts
  const limits: Limits = { ...DEFAULT_LIMITS, ...opts.limits }
  const limitHeaders = Object.fromEntries(
    Object.entries(LIMIT_HEADERS).map(([k, h]) => [h, String(limits[k as keyof Limits])]),
  )

  /** The scope a client names: a ref, percent-encoded, read as it is. */
  const scopeOf = (scope: unknown): string => {
    if (typeof scope !== 'string' || !isScope(scope)) {
      throw new Refusal(
        400,
        `scope: a ref, percent-encoded, up to ${SCOPE_MAX} characters (PROTOCOL.md § Keys)`,
      )
    }
    return scope
  }
  /**
   * The scopes a download names in `vx-scope`, in the order to read them
   * (`<scope>, <scope>`): up to `maxCheckHashes`, its lookups as a check's.
   */
  const scopesOf = (req: Request): string[] => {
    const named = (req.headers.get(SCOPE_HEADER) ?? '').split(',').map((s) => s.trim())
    if (named.length > limits.maxCheckHashes) {
      throw new Refusal(400, `${SCOPE_HEADER}: up to ${limits.maxCheckHashes} scopes`)
    }
    return named.map(scopeOf)
  }
  const nameOf = (access: Access, scope: string, hash: string): Promise<string> =>
    blobName(access.issuer, access.repository, scope, hash)
  /** A read of the bucket: one it fails is its fault, `502`, never the server's `500`. */
  const read = async <T>(ask: Promise<T>): Promise<T> => {
    try {
      return await ask
    } catch (err) {
      throw new Refusal(502, `the bucket could not be read: ${message(err)}`)
    }
  }

  /** The token's own scope, the one place it writes. */
  const writeScope = (access: Access): string => {
    if (access.write === undefined) throw new Refusal(403, 'this request reads only')
    const scope = encodeURIComponent(access.write)
    // Stored, it was a folder no read can name: every read's scope is ≤ SCOPE_MAX.
    if (scope.length > SCOPE_MAX) {
      throw new Refusal(
        403,
        `this job's ref is ${scope.length} characters percent-encoded, over the ${SCOPE_MAX} a scope takes: this request reads only`,
      )
    }
    return scope
  }

  /**
   * `{ hashes, scopes }`: Turbo's batch query, with the scopes to read in
   * the order to read them; up to `max` lookups, hashes times scopes.
   */
  async function queryOf(req: Request, max: number) {
    // Each lookup a hash (≤ 128) or a scope (≤ SCOPE_MAX), quoted and comma'd.
    const body = await readJson(req, max * (SCOPE_MAX + 140) + 100)
    const hashes = field(body, 'hashes')
    const scopes = field(body, 'scopes')
    if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string' && isHash(h))) {
      throw new Refusal(400, 'hashes: a list of 1 to 128 hex digits each')
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new Refusal(400, 'scopes: a list of refs, percent-encoded, in the order to read them')
    }
    if (hashes.length * scopes.length > max) {
      throw new Refusal(400, `hashes × scopes: up to ${max} lookups`)
    }
    return { hashes: hashes as string[], scopes: scopes.map(scopeOf) }
  }

  /**
   * An artifact under the first scope named that holds it, each asked in turn:
   * a run on a branch reads its own scope, then main's, and a client asking
   * each by its own request paid a round-trip for every scope before the one
   * that held it.
   */
  async function artifact(req: Request, hash: string): Promise<Response> {
    const found = await firstHeld(req, hash, (name) => blobs.get(name))
    if (found === undefined) return errorJson(404, 'no artifact under this key')
    const { held: blob, at } = found
    return new Response(blob.body, {
      headers: {
        // Bun.serve drops Content-Length from a streamed body and sends it
        // chunked, whose clean end says nothing of a body cut short.
        ...heldHeaders(blob),
        'content-type': 'application/octet-stream',
        'cache-control': cacheOf(at),
      },
    })
  }

  /** Turbo's `HEAD /v8/artifacts/<hash>`: whether a scope named holds it, and its size, with no bytes. */
  async function exists(req: Request, hash: string): Promise<Response> {
    const found = await firstHeld(req, hash, (name) => blobs.head(name))
    if (found === undefined) return new Response(null, { status: 404 })
    const { held, at } = found
    return new Response(null, {
      headers: {
        ...heldHeaders(held),
        'cache-control': cacheOf(at),
      },
    })
  }

  /** What `get` finds under the first scope `req` names that holds `hash`, and that scope's place. */
  async function firstHeld<T>(
    req: Request,
    hash: string,
    get: (name: string) => Promise<T | null>,
  ): Promise<{ held: T; at: number } | undefined> {
    if (!isHash(hash)) throw new Refusal(400, 'a hash is 1 to 128 hex digits')
    const access = await authorize(req)
    for (const [at, scope] of scopesOf(req).entries()) {
      const held = await read(get(await nameOf(access, scope, hash)))
      if (held !== null) return { held, at }
    }
    return undefined
  }

  // Every lookup at once, each exact: a hash answers the first scope
  // asked that holds it, and names it, for the download to read.
  async function check(req: Request): Promise<Response> {
    const access = await authorize(req)
    const { hashes, scopes } = await queryOf(req, limits.maxCheckHashes)
    const found = await Promise.all(
      hashes.map((hash) =>
        Promise.all(
          scopes.map((s) => nameOf(access, s, hash).then((name) => read(blobs.head(name)))),
        ),
      ),
    )
    const held = Object.fromEntries(
      hashes.map((hash, i) => {
        const at = found[i]!.findIndex((held) => held !== null)
        return [hash, at < 0 ? null : { ...found[i]![at], scope: scopes[at] }]
      }),
    )
    return Response.json(held)
  }

  /**
   * An upload: one artifact, its bytes the whole body (Turbo's `PUT
   * /v8/artifacts/<hash>`), stored in the token's scope. They reach the bucket
   * without passing through this code, so a large one costs no CPU here (no
   * batch upload; a batch is split by this code, and on Workers a 40 MB one ran
   * out of CPU).
   */
  async function put(req: Request, hash: string): Promise<Response> {
    if (!isHash(hash)) throw new Refusal(400, 'a hash is 1 to 128 hex digits')
    const access = await authorize(req)
    const name = await nameOf(access, writeScope(access), hash)
    const length = contentLength(req)
    if (length > limits.maxUploadBytes) {
      throw new Refusal(413, `an upload is at most ${limits.maxUploadBytes} bytes`)
    }
    if ((await read(blobs.head(name, true))) !== null) {
      await req.body?.cancel()
      // Not these bytes: two builds of one key may differ.
      return new Response(null, { status: 204, headers: { 'vx-held': '1' } })
    }
    try {
      await blobs.put(name, req.body ?? new Blob([]).stream(), length, durationOf(req))
    } catch (err) {
      if (err instanceof Refusal) throw err
      // A client that left mid-body (a cancelled run, a dropped link) fails
      // the bucket's write too: no fault of the bucket's, nor the operator's.
      if (req.signal.aborted) {
        throw new Refusal(400, 'the upload ended before its body did: the client left')
      }
      throw new Refusal(502, `the bucket refused the artifact: ${message(err)}`)
    }
    return new Response(null, { status: 204 })
  }

  return async (req) => {
    const res = await answer(req)
    // Every /v1/artifacts answer, a refusal too: a client holding older
    // limits (a restart with new ones, a Worker's rollout) learns them from
    // the answer that refused it, or it was refused every check of the run.
    if (/^\/v1\/artifacts(\/|$)/.test(new URL(req.url).pathname))
      for (const [h, v] of Object.entries(limitHeaders)) res.headers.set(h, v)
    return res
  }

  async function answer(req: Request): Promise<Response> {
    const url = new URL(req.url)
    try {
      const path = url.pathname
      // Turbo's team params are not taken: a repository is its token's.
      if (url.searchParams.has('teamId') || url.searchParams.has('slug')) {
        throw new Refusal(400, 'teamId and slug are not taken: the token names the repository')
      }
      if (path === '/v1/capabilities') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return notAllowed('GET, HEAD')
        await authorize(req)
        const res = Response.json(limits)
        // HEAD is GET without the body, as HTTP has it.
        return req.method === 'HEAD' ? new Response(null, { headers: res.headers }) : res
      }
      if (path === '/v1/artifacts') {
        return req.method === 'POST' ? await check(req) : notAllowed('POST')
      }
      if (path.startsWith('/v1/artifacts/') && !path.slice('/v1/artifacts/'.length).includes('/')) {
        const hash = path.slice('/v1/artifacts/'.length)
        if (req.method === 'GET') return await artifact(req, hash)
        if (req.method === 'HEAD') return await exists(req, hash)
        return req.method === 'PUT' ? await put(req, hash) : notAllowed('GET, HEAD, PUT')
      }
      return errorJson(
        404,
        `no route ${req.method} ${path.slice(0, 200)}: name the server's base URL; it serves /v1/ (PROTOCOL.md)`,
      )
    } catch (err) {
      if (err instanceof Refusal) {
        // The bucket's or the issuer's fault is the operator's to see too.
        if (err.status >= 500)
          console.error(`vx-cache-server: ${req.method} ${url.pathname}: ${err.message}`)
        return errorJson(err.status, err.message)
      }
      // Never swallowed: the client warns with what the server says.
      console.error(`vx-cache-server: ${req.method} ${url.pathname}: ${String(err)}`)
      return errorJson(500, message(err))
    }
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** What a read names of a blob: its size, and its task's time when the bucket keeps it. */
const heldHeaders = (held: Held): Record<string, string> => ({
  'vx-size': String(held.size),
  'content-length': String(held.size),
  ...(held.durationMs === undefined ? {} : { [DURATION_HEADER]: String(held.durationMs) }),
})

/** The task's time an upload names; one that is no count is not kept. */
const durationOf = (req: Request): number | undefined =>
  parseDuration(req.headers.get(DURATION_HEADER))

async function readJson(req: Request, max: number): Promise<unknown> {
  if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) {
    throw new Refusal(400, 'send the body as Content-Type: application/json')
  }
  if (Number(req.headers.get('content-length') ?? 0) > max) {
    throw new Refusal(413, `the body is at most ${max} bytes`)
  }
  const text = await textUpTo(req, max)
  try {
    return JSON.parse(text)
  } catch {
    throw new Refusal(400, 'the body is not JSON')
  }
}

function contentLength(req: Request): number {
  const length = req.headers.get('content-length')
  if (length === null) throw new Refusal(400, 'an upload names its Content-Length')
  const size = Number(length)
  if (!isCount(size)) throw new Refusal(400, 'Content-Length is not a byte count')
  return size
}

const field = (body: unknown, name: string): unknown =>
  typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined

/**
 * The body as text, refused past `max` bytes as they arrive: a chunked body
 * names no length, and was read whole before it was measured.
 */
async function textUpTo(req: Request, max: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  let seen = 0
  // Leaving the loop by a throw cancels the stream.
  for await (const chunk of req.body ?? []) {
    seen += chunk.byteLength
    if (seen > max) throw new Refusal(413, `the body is at most ${max} bytes`)
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}
