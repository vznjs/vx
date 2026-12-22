// `vx-cache-server` on Cloudflare Workers: artifacts in R2, nothing else.
// `wrangler.jsonc` deploys it; ALLOW, AUDIENCE, EXPIRY_DAYS and the limits are vars in
// it (README.md § On Cloudflare Workers).

import {
  type Authorize,
  cachedFetchJson,
  errorJson,
  type KeysCache,
  oidcAuth,
  parseAllow,
  Refusal,
} from '@vzn/vx-devtools'
import { DURATION_HEADER as DURATION, isCount, parseDuration } from './protocol.js'
import { createCacheServer, DEFAULT_LIMITS, type Limits, limitsFrom } from './server.js'
import type { Blobs, Held } from './store.js'

/** The parts of the Workers runtime this file uses, so it needs no types package. */
export interface R2Bucket {
  put(
    name: string,
    body: ReadableStream<Uint8Array>,
    options?: { customMetadata: Record<string, string> },
  ): Promise<unknown>
  get(name: string): Promise<(R2Object & { body: ReadableStream<Uint8Array> }) | null>
  head(name: string): Promise<R2Object | null>
}
interface R2Object {
  size: number
  uploaded: Date
  customMetadata?: Record<string, string>
}
/** The data center's cache (Workers Cache API): free, and per data center. */
interface WorkersCache {
  match(key: Request): Promise<Response | undefined>
  put(key: Request, res: Response): Promise<void>
  delete(key: Request): Promise<boolean>
}
declare const caches: { open(name: string): Promise<WorkersCache>; default: KeysCache }
export interface Context {
  waitUntil(p: Promise<unknown>): void
}
declare const FixedLengthStream: new (length: number) => {
  readable: ReadableStream<Uint8Array>
  writable: WritableStream<Uint8Array>
}

export interface Env {
  readonly BLOBS?: R2Bucket
  /** Who may take part (`parseAllow`): `issuer:owner/repo:workflow` entries, space separated. */
  readonly ALLOW?: string
  /** The `aud` a CI token names, read as its origin; unset, the origin the Worker is reached at. */
  readonly AUDIENCE?: string
  /** `public`: a request with no token reads a repository ALLOW names. */
  readonly READ_ACCESS?: string
  /** A string, or a number as wrangler.jsonc may write it. */
  readonly MAX_CHECK_HASHES?: string | number
  readonly MAX_UPLOAD_BYTES?: string | number
  /** The bucket's lifecycle rule in days; set, "held" is kept that long from each upload. */
  readonly EXPIRY_DAYS?: string | number
}

/**
 * R2's answers that ask to be sent again: 10001 "internal error, please
 * try again" and 10058 "reduce your rate of simultaneous reads on the
 * same object". Each failed a check, a download or an upload's skip 502
 * (57 in six days), so the client lost
 * a hit or sent its bytes again.
 */
const AGAIN = /\((10001|10058)\)$/
const R2_TRIES = 3

/** A read of R2, asked up to three times while R2 says to ask again, 50 then 100 ms apart. */
async function again<T>(ask: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ask()
    } catch (err) {
      if (attempt === R2_TRIES || !AGAIN.test(String((err as Error)?.message))) throw err
      await new Promise((r) => setTimeout(r, 50 * attempt))
    }
  }
}

/** An object's key in the data center's cache. */
const keyOf = (name: string): Request => new Request(`https://vx-cache.blobs/${name}`)
/** The key of the mark that R2 holds an object, and its size. */
const heldOf = (name: string): Request => new Request(`https://vx-cache.held/${name}`)
const SIZE = 'vx-size'
const heldIn = (size: number, duration: string | null | undefined): Held => {
  const durationMs = parseDuration(duration)
  return { size, ...(durationMs === undefined ? {} : { durationMs }) }
}
const heldBy = (o: R2Object): Held => heldIn(o.size, o.customMetadata?.[DURATION])
const durationHeader = (held: Held): Record<string, string> =>
  held.durationMs === undefined ? {} : { [DURATION]: String(held.durationMs) }
/** A download under 1 MiB a second is said: the client's own floor. */
const SLOW_BYTES_PER_MS = (1024 * 1024) / 1000
/** Under a second nothing is slow: a 300-byte artifact in 0 ms is under any rate. */
const SLOW_FROM_MS = 1000

/**
 * R2, read through the data center's cache: an artifact never changes
 * under its name while R2 holds it, so a copy needs no expiry of its own;
 * an upload drops the copy, of bytes R2 has since let go. The server has
 * checked the token and named the object before a read reaches here.
 *
 * With `expiryDays`, the bucket's lifecycle rule, whether R2 holds an
 * object is kept there too, once R2 takes, heads or serves it, until the
 * rule may drop it: counted from its upload, so a mark never outlives
 * R2's copy unless it is deleted by hand, which a download R2 misses
 * clears. Only "held" is kept: a kept "missing" would hide an upload
 * that lands later.
 */
export function r2Blobs(
  bucket: R2Bucket,
  cache: Promise<WorkersCache>,
  ctx: Context,
  expiryDays?: number,
): Blobs {
  const mark = (name: string, held: Held, uploaded: number): void => {
    if (expiryDays === undefined) return
    const left = Math.floor((uploaded + expiryDays * 86_400_000 - Date.now()) / 1000)
    if (left <= 0) return
    const headers = {
      [SIZE]: String(held.size),
      ...durationHeader(held),
      'cache-control': `max-age=${left}`,
    }
    ctx.waitUntil(cache.then((c) => c.put(heldOf(name), new Response(null, { headers }))))
  }
  return {
    async put(name, body, size, durationMs) {
      // Before R2's own upload time, so the mark ends no later than R2's copy.
      const started = Date.now()
      // R2 takes a stream of known length; this one errors at any other.
      const fixed = new FixedLengthStream(size)
      const piped = body.pipeTo(fixed.writable)
      const [stored, read] = await Promise.allSettled([
        bucket.put(
          name,
          fixed.readable,
          durationMs === undefined
            ? undefined
            : { customMetadata: { [DURATION]: String(durationMs) } },
        ),
        piped,
      ])
      // A body of another length fails the pipe and R2's read of it with
      // one error. R2 failing of its own is the bucket's fault (a 502),
      // never the client's 400, though its stream's cancel fails the pipe.
      if (
        stored.status === 'rejected' &&
        (read.status === 'fulfilled' || stored.reason !== read.reason)
      )
        throw stored.reason
      if (read.status === 'rejected')
        throw new Refusal(400, `the body is not ${size} bytes: ${String(read.reason)}`)
      // R2 takes a name only once it holds none: a copy here is of bytes
      // R2 expired, a corrupt one too, and outlived the new ones a year.
      await (await cache).delete(keyOf(name))
      mark(name, { size, ...(durationMs === undefined ? {} : { durationMs }) }, started)
    },
    get: async (name) => {
      const key = keyOf(name)
      const hit = await (await cache).match(key)
      // No mark from this copy: it can outlive R2's.
      if (hit?.body) {
        const length = hit.headers.get('content-length')
        const size = length === null || length.trim() === '' ? Number.NaN : Number(length)
        // Number(null) is 0: a client held to that read every hit as a miss.
        if (isCount(size)) return { body: hit.body, ...heldIn(size, hit.headers.get(DURATION)) }
        await hit.body.cancel()
      }
      const o = await again(() => bucket.get(name))
      if (o === null) {
        // R2 let it go before its expiry (a deletion by hand): the next
        // check asks R2 again, and its miss sends the upload.
        if (expiryDays !== undefined) ctx.waitUntil(cache.then((c) => c.delete(heldOf(name))))
        return null
      }
      mark(name, heldBy(o), o.uploaded.getTime())
      // The copy is R2 read again, never a tee of the client's body: a tee on
      // Workers reads at its slower branch's pace, and the cache write held a
      // download for 19 minutes (main). And only once the client has its
      // bytes: read beside the client's, both reads of one 42 MB object ran
      // at 150 to 300 KB/s for minutes, five times of five, and neither
      // ended (main, 2026-11-18). The pipe is the runtime's own: no byte
      // passes through this code.
      const began = Date.now()
      const sent = new FixedLengthStream(o.size)
      ctx.waitUntil(
        o.body
          .pipeTo(sent.writable)
          .then(
            () => {
              const ms = Date.now() - began
              if (ms >= SLOW_FROM_MS && o.size / ms < SLOW_BYTES_PER_MS)
                console.warn(`vx-cache-server: ${name} took ${ms} ms for ${o.size} bytes`)
              return true
            },
            (err: unknown) => {
              // The client left, or R2 failed mid-body: said, so a slow read has a line.
              console.warn(
                `vx-cache-server: ${name} (${o.size} bytes) ended after ${Date.now() - began} ms: ${String(err)}`,
              )
              return false
            },
          )
          .then(async (whole) => {
            if (!whole) return
            const copy = await again(() => bucket.get(name))
            if (copy === null) return
            const headers = {
              'content-length': String(copy.size),
              ...durationHeader(heldBy(copy)),
              'cache-control': 'public, max-age=31536000, immutable',
            }
            await (await cache).put(key, new Response(copy.body, { headers }))
          })
          .catch((err: unknown) =>
            // The client has its bytes; only the copy failed. Thrown, it was an
            // uncaught exception in the dashboard's Issues.
            console.warn(`vx-cache-server: the data center's copy of ${name}: ${String(err)}`),
          ),
      )
      return { body: sent.readable, ...heldBy(o) }
    },
    // R2 answers whether it holds an object (a check, a HEAD and a PUT's skip),
    // or a mark it made: never the data center's copy of the bytes, which
    // outlives R2's (expiry, a wipe), so a writer told "held" there skipped its
    // upload and a reader in another data center found nothing (a DTE worker's
    // save, then the run's read, a 404). A PUT's skip asks R2 alone: a mark
    // outlives a deletion by hand, and the upload it answered was dropped until
    // the mark's expiry. It costs no head a mark saved: a client checks first
    // and uploads only what the check missed, which no mark holds.
    head: async (name, fromBucket) => {
      if (expiryDays !== undefined && fromBucket !== true) {
        const held = await (await cache).match(heldOf(name))
        if (held !== undefined)
          return heldIn(Number(held.headers.get(SIZE)), held.headers.get(DURATION))
      }
      const o = await again(() => bucket.head(name))
      if (o === null) return null
      mark(name, heldBy(o), o.uploaded.getTime())
      return heldBy(o)
    },
  }
}

/**
 * A check's lookups by default: a Worker request has 6 calls waiting on R2 at
 * once and queues the rest, so a check of 6 answers in one round and a client
 * sends many at once (measured: 6 heads 64 ms, 24 341 ms, 134 1.1-1.4 s; from a
 * GitHub runner, 134 hashes, half held: 23 checks of 6 at once 168-216 ms
 * median, 134 single lookups 246-349 ms, one check of 134 1.9 s). A list is no
 * way round it: a scope may hold billions.
 */
const CHECK_LOOKUPS = 6

/**
 * The limits as set, unclamped: a plan's limits are the operator's to set
 * (never optimize for the free plan).
 */
function workerLimits(env: Env): Limits {
  return { ...DEFAULT_LIMITS, maxCheckHashes: CHECK_LOOKUPS, ...limitsFrom(env) }
}

/** EXPIRY_DAYS: unset, nothing is kept of R2's answer. */
function expiryOf(env: Env): number | undefined {
  const v = env.EXPIRY_DAYS
  if (v === undefined || v === '') return undefined
  const n =
    typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : Number.NaN
  if (!(Number.isSafeInteger(n) && n > 0)) {
    throw new Error(
      `EXPIRY_DAYS: the bucket's lifecycle rule, whole days above 0, not ${JSON.stringify(v)}`,
    )
  }
  return n
}

/** What a request shares per isolate and settings. */
let made:
  | { key: string; authorize: Authorize; limits: Limits; expiryDays: number | undefined }
  | undefined

/**
 * The issuer's keys through the data center's cache: a fresh isolate read
 * GitHub on its first token, and one slow answer failed it 502.
 * `caches.default` is read at each call, as the bucket is per request.
 */
const edgeKeys = cachedFetchJson({
  match: (url) => caches.default.match(url),
  put: (url, res) => caches.default.put(url, res),
})

export default {
  async fetch(req: Request, env: Env, ctx: Context): Promise<Response> {
    // A deploy's mistake, not R2's outage: unbound, every read was a 502.
    if (env.BLOBS === undefined) {
      return errorJson(500, 'BLOBS: bind an R2 bucket as BLOBS (wrangler.jsonc r2_buckets)')
    }
    const key = [
      env.ALLOW,
      env.AUDIENCE,
      env.READ_ACCESS,
      env.MAX_CHECK_HASHES,
      env.MAX_UPLOAD_BYTES,
      env.EXPIRY_DAYS,
    ].join('\0')
    if (made?.key !== key) {
      let allow
      let limits
      // wrangler.jsonc may write a var as JSON: a list reached parseAllow.
      if (env.ALLOW !== undefined && typeof env.ALLOW !== 'string') {
        return errorJson(
          500,
          'ALLOW: one string of issuer:owner/repo:workflow entries, space separated',
        )
      }
      // Likewise AUDIENCE: "env.AUDIENCE.trim is not a function".
      if (env.AUDIENCE !== undefined && typeof (env.AUDIENCE as unknown) !== 'string') {
        return errorJson(500, 'AUDIENCE: one string, the aud CI tokens name')
      }
      try {
        allow = parseAllow(env.ALLOW ?? '')
      } catch (err) {
        return errorJson(500, `ALLOW: ${(err as Error).message}`)
      }
      let authorize
      let expiryDays
      try {
        limits = workerLimits(env)
        expiryDays = expiryOf(env)
        authorize = oidcAuth({
          allow,
          readAccess: env.READ_ACCESS,
          fetchJson: edgeKeys,
          // jose matches aud exactly: a pasted newline refused every
          // token as the wrong audience.
          ...(env.AUDIENCE ? { audience: env.AUDIENCE.trim() } : {}),
        })
      } catch (err) {
        return errorJson(500, (err as Error).message)
      }
      made = { key, authorize, limits, expiryDays }
    }
    // The bucket and cache are this request's: a Worker's I/O objects do not outlive it.
    return createCacheServer({
      blobs: r2Blobs(env.BLOBS, caches.open('vx-cache'), ctx, made.expiryDays),
      authorize: made.authorize,
      limits: made.limits,
    })(req)
  },
}
