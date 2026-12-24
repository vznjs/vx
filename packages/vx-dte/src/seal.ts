// End-to-end encryption over the relay (design dte-2026-10.md, "Relay
// encryption"): each worker and the orchestrator run a Noise handshake
// (`noise.ts`) through it. With the run's key, `Noise_NNpsk0`: the key is
// the psk, so only a side that holds it completes. On GitHub keyless,
// `Noise_NN`, each side's OIDC token binding what it said. Every body after
// that is a Noise transport message. Ephemeral keys only: a leaked run key
// opens no past run.

import { createHash } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { type Bytes, type CipherState, Handshake, MAX_PLAINTEXT } from './noise.js'
import { RelayError, unsent as unsentBy, type Participant, type RelayMessage } from './wire.js'
import { ui } from '@vzn/vx'
import { oidcClaims, Refusal } from '@vzn/vx-devtools'

/**
 * What admits a side: the run's key (Noise's psk), or each side's CI
 * identity, whose token binds the handshake.
 */
export interface Proof {
  /** The psk: `NNpsk0`. Absent: `NN`, with `sign` and `check`. */
  readonly psk?: () => Promise<Bytes>
  sign?(parts: readonly string[]): Promise<string>
  check?(proof: string, parts: readonly string[]): Promise<boolean>
  /** What a side whose key fails lacks. */
  readonly mismatch: string
}

/** The run's shared secret: its SHA-256 is the psk. */
export function secretProof(secret: string): Proof {
  let psk: Promise<Bytes> | undefined
  return {
    psk: () =>
      (psk ??= crypto.subtle
        .digest('SHA-256', new TextEncoder().encode(secret))
        .then((b) => new Uint8Array(b))),
    mismatch: 'set the same VX_DTE_SECRET',
  }
}

const GITHUB = 'https://token.actions.githubusercontent.com'

/** One try at GitHub's token endpoint, which answers in well under a second. */
const TOKEN_TRY_MS = 3_000

/** How long and how many tries an OIDC token is asked for. */
interface TokenBudget {
  readonly ms: number
  readonly tries: number
}

/** A run's own asks: 10 s, as its loop or start waits on them. Three tries were over in one. */
const TOKEN_BUDGET: TokenBudget = { ms: 10_000, tries: 20 }

/**
 * A worker's join: it has nothing else to do. One slow minute of GitHub's
 * token endpoint ended four workers in a day, two of them Macs, before
 * they joined (2026-11-30).
 */
const JOIN_BUDGET: TokenBudget = { ms: 60_000, tries: 20 }

/**
 * An OIDC token for `audience` from GitHub's token endpoint. A 5xx, a dropped
 * connection or a try that hangs past 3 s is tried again within `budget`:
 * one 503 ended a worker before it joined, and one held request spent the
 * whole budget.
 */
export async function oidcToken(
  url: string,
  bearer: string,
  audience: string,
  budget: TokenBudget = TOKEN_BUDGET,
): Promise<string> {
  const until = performance.now() + budget.ms
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, {
      headers: { authorization: `bearer ${bearer}` },
      signal: AbortSignal.timeout(Math.max(1, Math.min(TOKEN_TRY_MS, until - performance.now()))),
    }).catch((err: unknown) => (err instanceof Error ? err.message : String(err)))
    if (typeof res !== 'string' && res.ok) {
      // quiet: a body that is not JSON holds no token, said below
      const value = ((await res.json().catch(() => null)) as { value?: unknown } | null)?.value
      if (typeof value !== 'string' || value === '')
        throw new Error("GitHub's OIDC token: no token in its answer")
      return value
    }
    const why = typeof res === 'string' ? res : await refusedWith(res)
    const again = typeof res === 'string' || res.status >= 500 || res.status === 429
    const pause = Math.min(250 * 2 ** (attempt - 1), 4_000)
    if (!again || attempt >= budget.tries || performance.now() + pause >= until)
      throw new Error(`GitHub's OIDC token: ${why}`)
    await Bun.sleep(pause)
  }
}

/** A refusal by its status and GitHub's own `message`, bounded: a 403 said why the token was refused. */
async function refusedWith(res: Response): Promise<string> {
  // quiet: a body that is not JSON leaves the status to name the refusal
  const body = (await res.json().catch(() => null)) as { message?: unknown } | null
  const said =
    typeof body?.message === 'string' ? body.message.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
  return `HTTP ${res.status}${said === '' ? '' : `: ${said}`}`
}

/**
 * Keyless on GitHub Actions: a side signs by an OIDC token whose audience
 * is the digest of what it signs, and checks one as GitHub's and of this
 * repository (`GITHUB_REPOSITORY_ID`). No secret is stored anywhere.
 * `runs`, the orchestrator's: the workflow runs it dispatched, whose jobs
 * alone are its workers (a run's id is a dispatch input anyone who reads
 * the repository's Actions sees); `undefined` admits any job of the
 * repository, as workers that join on their own are.
 */
export function githubProof(
  fetchJson?: (url: string) => Promise<unknown>,
  runs?: () => ReadonlySet<string> | undefined,
): Proof {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = process.env
  const repo = process.env['GITHUB_REPOSITORY_ID']
  if (!url || !bearer || !repo) {
    const missing = Object.entries({
      ACTIONS_ID_TOKEN_REQUEST_URL: url,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer,
      GITHUB_REPOSITORY_ID: repo,
    }).flatMap(([k, v]) => (v ? [] : [k]))
    throw new Error(`not a GitHub Actions job with id-token: write (${missing.join(', ')})`)
  }
  const aud = (parts: readonly string[]): string =>
    `vx-dte:${createHash('sha256').update(parts.join('\0')).digest('base64url')}`
  // One check for every token: it keeps GitHub's keys, and reads them again
  // for a key not among them.
  const check = oidcClaims({ allow: [{ issuer: GITHUB }], ...(fetchJson ? { fetchJson } : {}) })
  return {
    async sign(parts) {
      return oidcToken(url, bearer, aud(parts), parts[0] === 'join' ? JOIN_BUDGET : TOKEN_BUDGET)
    },
    async check(token, parts) {
      try {
        const { claims } = await check(token, aud(parts))
        const mine = runs?.()
        return (
          String(claims['repository_id']) === repo &&
          (mine === undefined || mine.has(String(claims['run_id'])))
        )
      } catch (err) {
        // GitHub's keys out of reach is no check: refused as one, a keys
        // outage read "its key is not the run's".
        if (!(err instanceof Refusal) || err.status === 502) throw err
        return false
      }
    },
    mismatch: 'run it in a job of this repository with id-token: write',
  }
}

const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')
const unb64 = (s: string): Bytes => new Uint8Array(Buffer.from(s, 'base64'))
const text = new TextEncoder()

/** Both sides bind the run: a handshake of one run does not complete in another. */
const prologue = (run: string): Bytes => text.encode(`vx-dte\0${run}`)

async function handshake(proof: Proof, initiator: boolean, run: string): Promise<Handshake> {
  const psk = await proof.psk?.()
  return Handshake.start({
    pattern: psk === undefined ? 'NN' : 'NNpsk0',
    initiator,
    prologue: prologue(run),
    ...(psk === undefined ? {} : { psk }),
  })
}

const REPLAY = Symbol('replay')

/**
 * The size a body is padded to, so the relay learns its size class, not its
 * size: a power of two from 64 bytes, then whole transport messages. From 256,
 * each `ran`, `end` and `report`, mostly some 100 bytes, sealed in two to eight
 * times its size, and their order and timing already say which is which.
 */
function padded(n: number): number {
  if (n >= MAX_PLAINTEXT) return Math.ceil(n / MAX_PLAINTEXT) * MAX_PLAINTEXT
  return Math.min(2 ** Math.ceil(Math.log2(Math.max(n, MIN_CLASS))), MAX_PLAINTEXT)
}
const MIN_CLASS = 64

/**
 * One worker and the orchestrator after their handshake. Each body is
 * Noise transport messages of at most 64 KiB, each naming its nonce, as
 * Noise allows for a transport that may reorder (§11.4); a nonce seen
 * before is a replay. The wire delivers in send order, so a body older
 * than one opened does not open.
 */
class Session {
  private sent = 0
  /** What this side sealed and what it opened: the orchestrator's bodies' zstd dictionary. */
  private readonly sealed: History
  private readonly opened: History
  private readonly seen = new Set<number>()
  /** The last nonce of the newest body opened. */
  private newest = -1
  /** A body's parts from its sends so far, until the send that ends it. */
  private held: { n: number; c: string }[] = []
  /** The last send handed to the wire, or still sealing: the next waits on it. */
  private turn: Promise<unknown> = Promise.resolve()
  /** Bodies asked for in this turn of the event loop, or while the send before seals: sealed as one. */
  private group: { bodies: string[]; bytes: number; sent: Promise<void> } | undefined

  constructor(
    private readonly tx: CipherState,
    private readonly rx: CipherState,
    orchestrator: boolean,
  ) {
    this.sealed = new History(orchestrator ? HISTORY_BYTES : 0)
    this.opened = new History(orchestrator ? 0 : HISTORY_BYTES)
  }

  /**
   * `body` sealed and handed to `wire`, in the order sends were asked for:
   * sealing is async, and a big body sealed first reached the wire after a
   * small one sealed next (a worker's `end` before its `ran`). The wire numbers
   * a send as it is handed over, so only the handing waits. Bodies that wait
   * together go as one: each was a send, a relay frame and its answer of its
   * own. A body of more parts than a frame holds goes over several sends, each
   * but the last led by `+`.
   */
  send(body: unknown, wire: (sealed: string[]) => Promise<void>): Promise<void> {
    const json = JSON.stringify(body)
    const g = this.group
    if (g !== undefined && g.bytes + json.length <= GROUP_BYTES) {
      g.bodies.push(json)
      g.bytes += json.length
      return g.sent
    }
    const mine = { bodies: [json], bytes: json.length, sent: Promise.resolve() }
    this.group = mine
    let handed: Promise<void> | undefined
    const sealed = this.turn.then(async () => {
      if (this.group === mine) this.group = undefined
      const parts = await this.seal(`[${mine.bodies.join(',')}]`)
      const sends: Promise<void>[] = []
      for (let at = 0; at < parts.length; at += SEND_PARTS) {
        const some = parts.slice(at, at + SEND_PARTS)
        sends.push(wire(at + SEND_PARTS < parts.length ? [MORE, ...some] : some))
      }
      handed = Promise.all(sends).then(() => undefined)
    })
    // quiet: `sent` hands each caller this error; the next turn must not inherit it.
    this.turn = sealed.catch(() => undefined)
    mine.sent = sealed.then(() => handed)
    return mine.sent
  }

  private async seal(bodies: string): Promise<string[]> {
    const json = text.encode(bodies)
    const plain = squeeze(json, this.sealed)
    this.sealed.add(json)
    // Trailing spaces: JSON.parse reads past them, and `unsqueeze` stops before them.
    const bytes = new Uint8Array(padded(plain.length)).fill(0x20)
    bytes.set(plain)
    const out: string[] = []
    const ad = bodyAd(this.sent, Math.ceil(bytes.length / MAX_PLAINTEXT))
    for (let at = 0; at === 0 || at < bytes.length; at += MAX_PLAINTEXT) {
      const n = this.sent++
      const c = await this.tx.encrypt(n, ad, bytes.subarray(at, at + MAX_PLAINTEXT))
      out.push(`${n}.${b64(c)}`)
    }
    return out
  }

  /** Its bodies; `REPLAY` for one delivered before; undefined for one that does not open. */
  async open(s: unknown): Promise<unknown[] | typeof REPLAY | undefined> {
    const parts = this.held
    this.held = []
    if (!Array.isArray(s)) return undefined
    const more = s[0] === MORE
    if (s.length === (more ? 1 : 0)) return undefined
    for (const p of more ? s.slice(1) : s) {
      if (typeof p !== 'string') return undefined
      const [n, c] = p.split('.')
      const seq = Number(n)
      if (!Number.isSafeInteger(seq) || seq < 0 || c === undefined) return undefined
      // A body's parts take consecutive nonces: every part shares one ad, so
      // only this keeps a relay from repeating or reordering them.
      if (parts.length > 0 && seq !== parts[0]!.n + parts.length) return undefined
      parts.push({ n: seq, c })
    }
    if (this.seen.has(parts[0]!.n)) return REPLAY
    // The wire numbers sends outside the seal, in the order they were
    // sealed: one older than a body already opened was held back by the relay.
    if (parts[0]!.n <= this.newest) return undefined
    if (more) {
      this.held = parts
      return []
    }
    // Each part is sealed to its body's first nonce and part count: unbound,
    // a relay spliced a fresh first part onto a delivered body's second.
    const ad = bodyAd(parts[0]!.n, parts.length)
    try {
      const plain: Uint8Array[] = []
      for (const p of parts) plain.push(await this.rx.decrypt(p.n, ad, unb64(p.c)))
      const json = unsqueeze(Buffer.concat(plain), this.opened)
      const bodies: unknown = JSON.parse(Buffer.from(json).toString())
      if (!Array.isArray(bodies)) return undefined
      this.opened.add(json)
      for (const p of parts) this.seen.add(p.n)
      this.newest = parts.at(-1)!.n
      return bodies
      // quiet: a body that does not open is the relay's tampering, which the caller says
    } catch {
      return undefined
    }
  }
}

/**
 * Transport messages per send: six of 64 KiB, in base64, pass the wire's 512
 * KiB frame, and a task's env of 1.3 MB sealed as one send passed the relay's 1
 * MiB.
 */
const SEND_PARTS = 5
/** Leads each send of a body but its last. */
const MORE = '+'
/** Leads a body zstd-compressed, and one as its JSON. */
const ZSTD = 0
const RAW = 1
/**
 * Bodies of up to this much JSON go sealed as one; each body of more goes
 * alone, over as many sends as its parts take (`SEND_PARTS`).
 */
const GROUP_BYTES = 64 * 1024
/** The lead byte and its sender's history length; a compressed one's frame length next. */
const HEADER = 5
/**
 * The last this many bytes the orchestrator sealed to a worker are its next
 * body's zstd dictionary: each batch sent its tasks' env and paths again. 32
 * KiB sealed no less for 1.7 times the CPU (1000 tasks). A worker's bodies go
 * without one: a dictionary costs some 100 µs a body (node:zlib's per-call
 * context), and the orchestrator opening each in turn ran a 1000-task run 0.3 s
 * longer.
 */
const HISTORY_BYTES = 16 * 1024

/**
 * One direction's bodies, as JSON: both ends add each, in the order sealed,
 * as the wire delivers each once and in order.
 */
class History {
  constructor(private readonly bytes: number) {}
  window = new Uint8Array(0)
  /**
   * Every body's bytes, before the window too: each body names its
   * sender's, so one sealed after a body the relay kept back or refused
   * does not open.
   */
  total = 0
  add(json: Uint8Array): void {
    this.total = (this.total + json.length) >>> 0
    if (this.bytes === 0) return
    const all = new Uint8Array(this.window.length + json.length)
    all.set(this.window)
    all.set(json, this.window.length)
    this.window = all.subarray(Math.max(0, all.length - this.bytes))
  }
}

/**
 * A body zstd-compressed against what this side sealed before, before it
 * is sealed, when smaller so: sealed, it is random bytes no relay or
 * socket compression shrinks. The padding still hides its size within a
 * class.
 */
function squeeze(json: Uint8Array, h: History): Uint8Array {
  const z =
    h.window.length === 0
      ? Bun.zstdCompressSync(json)
      : zstdCompressSync(json, { dictionary: h.window })
  const raw = z.length + 4 >= json.length
  const out = new Uint8Array(HEADER + (raw ? json.length : 4 + z.length))
  const v = new DataView(out.buffer)
  out[0] = raw ? RAW : ZSTD
  v.setUint32(1, h.total)
  if (raw) out.set(json, HEADER)
  else {
    v.setUint32(HEADER, z.length)
    out.set(z, HEADER + 4)
  }
  return out
}

/**
 * Its JSON, unpadded. Throws for one sealed after a body this side never
 * opened: compressed, it decoded against another dictionary to other
 * bytes, and either way the relay kept that body back.
 */
function unsqueeze(plain: Uint8Array, h: History): Uint8Array {
  const v = new DataView(plain.buffer, plain.byteOffset)
  if (v.getUint32(1) !== h.total) throw new Error('sealed after a body never opened')
  if (plain[0] === RAW) {
    // JSON.stringify ends no body with a space: what trails it is padding.
    let end = plain.length
    while (end > HEADER && plain[end - 1] === 0x20) end--
    return plain.subarray(HEADER, end)
  }
  if (plain[0] !== ZSTD) throw new Error('no body')
  const z = plain.subarray(HEADER + 4, HEADER + 4 + v.getUint32(HEADER))
  return h.window.length === 0
    ? Bun.zstdDecompressSync(z)
    : zstdDecompressSync(z, { dictionary: h.window })
}

/** What each part of one body is sealed to: its first nonce and how many parts. */
function bodyAd(first: number, parts: number): Uint8Array<ArrayBuffer> {
  return text.encode(`${first}.${parts}`)
}

/** A worker's poll raises it when a body from the orchestrator does not open: the relay changed or replayed it. */
export class SealError extends Error {}

/** A flat object's JSON with sorted keys. */
function canonical(info: Record<string, unknown>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(info).sort(([a], [b]) => (a < b ? -1 : 1))),
  )
}

/** A join read: its info, this side's answer and session, or none for a key not the run's. */
type Admitted = { info: Record<string, unknown>; hello: object; session: Session } | undefined

/** A join whose check could not run: an `outage` when its check or this side's token failed. */
class Unchecked extends Error {
  constructor(
    err: unknown,
    readonly outage = true,
  ) {
    super(err instanceof Error ? err.message : String(err))
  }
}

/** A throw of `admit` as a check that could not run: past a check or a token, one that never will. */
const unchecked = (err: unknown): Unchecked =>
  err instanceof Unchecked ? err : new Unchecked(err, false)

/** The relay's word of a worker that joined. */
type Joined = { type: 'joined'; id: string; info?: Record<string, unknown> | null }

/** How long a join whose check could not run is tried again, and how often. */
const CHECK_FOR = { ms: 60_000, againMs: 2_000 }

/**
 * The orchestrator's side, the responder. Each relay `joined` carries an
 * worker's first handshake message, its info the payload; one this side
 * completes is answered with the second and passed on with that info, one
 * it cannot is refused here and never seen.
 */
export function sealOrchestrator(
  me: Participant,
  run: string,
  proof: Proof,
  warn: (message: string) => void = (m) => ui.say('warn', m),
  checkFor: { ms: number; againMs: number } = CHECK_FOR,
): Participant {
  const unsent = (what: string, to: string) => unsentBy((m) => warn(`[vx] ${m}`), what, to)
  const sessions = new Map<string, Session>()
  /**
   * Each admitted worker's first message: the relay delivering one again, under
   * its id or another, admitted a worker no one speaks for, and the second
   * hello ended the real one. A rejoin names its id instead (wire.ts).
   */
  const admitted = new Set<string>()
  /**
   * Joins whose token is being checked, off the poll: awaited there, each held
   * every admitted worker's messages, 20 joining together for 2 s. One whose
   * check could not run (GitHub's token endpoint or keys out of reach) is
   * tried again until `checkFor.ms` has passed: one such minute refused two
   * healthy workers of a run (2026-11-30).
   */
  const later = new Map<string, { b: Joined; since: number }>()
  /** Checks settled, taken up by the poll, which one ends early (`wake`). */
  const settled: { b: Joined; since: number; got: Admitted | Unchecked }[] = []
  let wake: AbortController | undefined
  let checking = 0
  const check = (b: Joined, since: number): void => {
    checking++
    void admit(b.info ?? {})
      .catch(unchecked)
      .then((got) => {
        checking--
        settled.push({ b, since, got })
        wake?.abort()
      })
  }
  const retry = (b: Joined, since: number): void => {
    later.set(b.id, { b, since })
    // Its worker hears this side, and beats so this side hears it: unsaid, both lost the other in 4 heartbeats.
    void me.send(b.id, { type: 'wait' }).catch(unsent('wait', b.id))
    setTimeout(() => {
      if (later.has(b.id)) check(b, since)
    }, checkFor.againMs).unref()
  }
  /** A worker's first message, read: its info, and this side's answer. */
  const admit = async (info: Record<string, unknown>): Promise<Admitted> => {
    const { noise, token } = info
    if (typeof noise !== 'string') return undefined
    if (proof.psk === undefined) {
      if (
        typeof token !== 'string' ||
        !(await proof.check!(token, ['join', run, noise]).catch((err: unknown) => {
          throw new Unchecked(err)
        }))
      )
        return undefined
    }
    const hs = await handshake(proof, false, run)
    let payload: Uint8Array
    try {
      payload = await hs.read(unb64(noise))
      // quiet: a handshake that fails is a key mismatch, which the caller says
    } catch {
      return undefined
    }
    const parsed = JSON.parse(Buffer.from(payload).toString()) as Record<string, unknown>
    const answer = b64(await hs.write())
    const { send, receive } = await hs.split()
    const hello =
      proof.psk === undefined
        ? {
            type: 'hello',
            noise: answer,
            token: await proof.sign!(['hello', run, b64(hs.hash)]).catch((err: unknown) => {
              throw new Unchecked(err)
            }),
          }
        : { type: 'hello', noise: answer }
    return { info: parsed, hello, session: new Session(send, receive, true) }
  }
  return {
    id: me.id,
    heartbeatMs: me.heartbeatMs,
    get online() {
      return me.online
    },
    resumed: (f) => me.resumed(f),
    quiet: (f) => me.quiet(f),
    async send(to, body) {
      const s = sessions.get(to)
      // Lost or never admitted: the relay's own answer for a peer it does
      // not know, which a caller takes as gone, not as a refused send.
      if (s === undefined) throw new RelayError(404, `no session with ${to}`)
      await s.send(body, (sealed) => me.send(to, sealed))
    },
    async poll(signal) {
      const out: RelayMessage[] = []
      const joined = async (
        b: Joined,
        since: number,
        checked?: { got: Admitted | Unchecked },
      ): Promise<void> => {
        const id = b.id
        if (sessions.has(id)) return
        const first = b.info?.['noise']
        let got: Admitted | Unchecked | string
        if (admitted.has(first as string))
          got = 'its join was the relay’s replay of another worker’s'
        else if (checked === undefined && proof.psk === undefined) {
          later.set(id, { b, since })
          return check(b, since)
        } else
          got = checked === undefined ? await admit(b.info ?? {}).catch(unchecked) : checked.got
        if (got instanceof Unchecked) {
          if (got.outage && performance.now() - since < checkFor.ms) return retry(b, since)
          // A check that could not run is no mismatch: it was refused as
          // one, and the cause never said.
          got = got.outage
            ? `its token could not be checked: ${got.message}`
            : `its join could not be read: ${got.message}`
        }
        if (got === undefined || typeof got === 'string') {
          const reason = got ?? `its key is not the run’s: ${proof.mismatch}`
          warn(`[vx] dte: refused a worker: ${reason}`)
          await me.send(id, { type: 'refused', reason }).catch(unsent('refused', id))
          await me.remove(id).catch(unsent('remove', id))
          return
        }
        sessions.set(id, got.session)
        admitted.add(first as string)
        await me.send(id, got.hello).catch(unsent('hello', id))
        out.push({ from: 'relay', body: { ...b, info: got.info } })
      }
      let read = false
      for (;;) {
        for (const { b, since, got } of settled.splice(0)) {
          if (later.get(b.id)?.since !== since) continue
          later.delete(b.id)
          await joined(b, since, { got })
        }
        // A join this poll read is its to answer.
        if (out.length > 0 || (read && (checking === 0 || signal?.aborted === true))) return out
        if (later.size > 0) wake = new AbortController()
        const until =
          wake === undefined
            ? signal
            : AbortSignal.any([wake.signal, ...(signal === undefined ? [] : [signal])])
        const messages = await me.poll(until).finally(() => (wake = undefined))
        for (const m of messages) {
          if (m.from === 'relay') {
            const b = m.body as {
              type?: string
              id?: string
              info?: Record<string, unknown> | null
            }
            if (b.type === 'joined') {
              // One already waiting on its check keeps its first minute.
              if (!later.has(b.id!)) await joined(b as Joined, performance.now())
              continue
            }
            if (b.type === 'lost') {
              sessions.delete(b.id!)
              later.delete(b.id!)
            }
            out.push(m)
            continue
          }
          // One from a worker already gone is dropped; one that does not open
          // loses its worker, whose tasks run again elsewhere.
          const s = sessions.get(m.from)
          if (s === undefined) continue
          const body = await s.open(m.body)
          if (body === REPLAY) continue
          if (body === undefined) {
            sessions.delete(m.from)
            out.push({ from: 'relay', body: { type: 'lost', id: m.from } })
            continue
          }
          for (const one of body) out.push({ from: m.from, body: one })
        }
        read = true
        if (messages.length === 0) await Bun.sleep(0)
      }
    },
    remove: (worker) => me.remove(worker),
    leave: () => me.leave(),
  }
}

/**
 * The worker's side, the initiator: `join` with its first handshake message
 * (`info` the payload, sealed under the psk), then wait for the
 * orchestrator's. Before it, only a plain `refused` is passed on, and a
 * `wait` (its join checked again) is taken.
 */
export async function sealWorker(
  joinAs: (info: Record<string, unknown>) => Promise<Participant>,
  run: string,
  proof: Proof,
  info: Record<string, unknown>,
): Promise<Participant> {
  const hs = await handshake(proof, true, run)
  const noise = b64(await hs.write(text.encode(canonical(info))))
  const me = await joinAs(
    proof.psk === undefined ? { noise, token: await proof.sign!(['join', run, noise]) } : { noise },
  )
  let session: Session | undefined
  /** The orchestrator said it checks this join again (`wait`): beats keep both sides alive meanwhile. */
  let checking = false
  const answer = async (b: { noise?: unknown; token?: unknown }): Promise<boolean> => {
    if (typeof b.noise !== 'string') return false
    try {
      await hs.read(unb64(b.noise))
      // quiet: a hello that does not open is refused by the throw below
    } catch {
      return false
    }
    if (
      proof.psk === undefined &&
      (typeof b.token !== 'string' || !(await proof.check!(b.token, ['hello', run, b64(hs.hash)])))
    )
      return false
    const { send, receive } = await hs.split()
    session = new Session(send, receive, false)
    return true
  }
  return {
    id: me.id,
    heartbeatMs: me.heartbeatMs,
    get online() {
      return me.online
    },
    resumed: (f) => me.resumed(f),
    // Before the hello a report has no session to go by: nothing is said, so
    // an orchestrator that never answers is lost to its silence, unless it
    // said it checks the join again, when the wire's beat keeps both alive.
    quiet: (f) => me.quiet((peer) => (session !== undefined ? f(peer) : !checking)),
    async send(to, body) {
      if (session === undefined) throw new Error('no session with the orchestrator yet')
      await session.send(body, (sealed) => me.send(to, sealed))
    },
    async poll(signal) {
      const out: RelayMessage[] = []
      for (const m of await me.poll(signal)) {
        if (m.from === 'relay') {
          out.push(m)
          continue
        }
        if (session === undefined) {
          const b = m.body as { type?: string; noise?: unknown; token?: unknown; reason?: unknown }
          if (b.type === 'hello' && (await answer(b))) continue
          if (b.type === 'wait') {
            checking = true
            continue
          }
          if (b.type === 'refused' && typeof b.reason === 'string') {
            out.push(m)
            continue
          }
          throw new SealError(`the orchestrator’s key is not the run’s: ${proof.mismatch}`)
        }
        const body = await session.open(m.body)
        if (body === REPLAY) continue
        if (body === undefined)
          throw new SealError(
            'a message from the orchestrator did not open: the relay changed or replayed it',
          )
        for (const one of body) out.push({ from: m.from, body: one })
      }
      return out
    },
    remove: (worker) => me.remove(worker),
    leave: () => me.leave(),
  }
}

/** A secret for one run, for workers its adapter starts. */
export function runSecret(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
}
