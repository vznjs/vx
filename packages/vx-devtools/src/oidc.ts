// CI OIDC tokens, the only tokens vx's servers take (@vzn/vx-cache-server,
// @vzn/vx-history-server, @vzn/vx-dte-server). `oidcClaims` is the one
// check: jose's, then `ALLOW` (`issuer:owner/repo:workflow` entries). The
// cache and history servers add the branch a token writes, never a header
// or a client option; a cache request names its issuer and repository by
// their hashes, a history request plainly in its body (`oidcTokenAuth`).
// `READ_ACCESS=public` lets a request with no token read a repository ALLOW
// names.

import { hashPart } from './hash-part.js'
import { Refusal } from './refusal.js'
import {
  createLocalJWKSet,
  decodeJwt,
  errors,
  type JSONWebKeySet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose'

type KeySet = ReturnType<typeof createLocalJWKSet>

/** One entry of `ALLOW`: the jobs of one workflow file of one repository at one issuer. */
export interface Allowed {
  /** The issuer's URL, `https://token.actions.githubusercontent.com`. */
  readonly issuer: string
  /** `owner/repo` (a GitLab project's full path), matched without case. */
  readonly repository: string
  /** The workflow file its jobs are defined in (`ci.yml`, GitLab's `.gitlab-ci.yml`), matched in its case, as git keeps file names. */
  readonly workflow: string
}

/** What a request may do: read its repository's scopes, and write `write` when set. */
export interface Access {
  /**
   * The issuer, as its tokens name it (`https://token.actions.githubusercontent.com`):
   * it signs the token, so two platforms' repositories never meet.
   */
  readonly issuer: string
  /**
   * The repository at that issuer, lowercased: `org/name` (`repository`,
   * GitLab's `project_path`), what a checkout's origin names.
   */
  readonly repository: string
  /** The token's own ref: the one scope it writes. */
  readonly write?: string
}

export type Authorize = (req: Request) => Promise<Access>

const GITHUB = 'https://token.actions.githubusercontent.com'

/** The headers naming a request's issuer and repository, each its `hashPart`. */
const ISSUER_HEADER = 'vx-issuer'
const REPOSITORY_HEADER = 'vx-repository'
const PART = /^[0-9a-f]{32}$/

/** The claim naming a token's repository, `org/name`. */
const repoClaimOf = (iss: string): string => (iss === GITHUB ? 'repository' : 'project_path')
/** The claim naming the workflow a token's job is defined in, up to the `@` before its ref. */
const workflowClaimOf = (iss: string): string =>
  iss === GITHUB ? 'job_workflow_ref' : 'ci_config_ref_uri'

/**
 * `ALLOW`'s entries, space separated, each
 * `issuer:owner/repo:workflow`, as @vzn/vx-dte-server reads it: read from
 * the right, since the issuer holds `:`s of its own.
 */
export function parseAllow(list: string): Allowed[] {
  return list
    .split(/\s+/)
    .filter((e) => e !== '')
    .map((e) => {
      // One grammar on every server: read as a separator nowhere, a comma
      // would end up inside a workflow name no token ever carries.
      if (e.includes(','))
        throw new Error(`${e} is not issuer:owner/repo:workflow: entries are space separated`)
      const w = e.lastIndexOf(':')
      const r = e.lastIndexOf(':', w - 1)
      const [issuer, repository, workflow] = [e.slice(0, r), e.slice(r + 1, w), e.slice(w + 1)]
      // Loopback over plain HTTP too: a server's own tests (its container's)
      // run an issuer beside it, and no one else reaches that address.
      // Its host, not its spelling: `http://127.0.0.1:80@x.example` is x.example.
      const https =
        issuer.startsWith('https://') ||
        (issuer.startsWith('http://') && URL.parse(issuer)?.hostname === '127.0.0.1')
      // An entry missing a part splits elsewhere: its issuer is then no URL.
      const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]/i.test(issuer)
      if (r < 0 || !url || !repository.includes('/') || workflow === '') {
        throw new Error(`${e} is not issuer:owner/repo:workflow`)
      }
      if (!https)
        throw new Error(
          `${e}: the issuer is https://, not ${issuer} (plain http only on 127.0.0.1)`,
        )
      return { issuer, repository, workflow }
    })
}

/**
 * Whether `ran`, what `workflowClaimOf(iss)` says up to the `@` before its
 * ref, is a job of `workflow` in `repository`: the repository in any case,
 * the file in its own, as git keeps it (`CI.yml` is another workflow than
 * `ci.yml`, and passed as it).
 */
function ranIn(iss: string, ran: string, repository: string, workflow: string): boolean {
  const dir =
    iss === GITHUB
      ? `${repository}/.github/workflows/`
      : `${iss.replace(/^https?:\/\//, '').replace(/\/$/, '')}/${repository}//`
  return (
    ran.length === dir.length + workflow.length &&
    same(ran.slice(0, dir.length), dir) &&
    ran.slice(dir.length) === workflow
  )
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** GitHub's merge queue ref, `refs/heads/gh-readonly-queue/<base>/pr-<n>-<sha>`. */
const QUEUE = /^refs\/heads\/gh-readonly-queue\/(.+)\/pr-\d+-(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * The GitHub events whose run builds the code its token's `ref` names. Any
 * other (`pull_request_target`, `issue_comment`, `workflow_run`, `check_run`,
 * `repository_dispatch`, one GitHub adds later) runs in the default branch's
 * context (design cache-signing-2026-10.md, "Events"): the token carries its
 * `ref` while the job may run a pull request's code, a fork's included,
 * which must never write it.
 */
const BUILDS_ITS_REF = new Set([
  'push',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'merge_group',
  'schedule',
  'workflow_dispatch',
  'release',
  'create',
  'deployment',
  'deployment_status',
])

/**
 * The scope a token writes: its `ref`, GitLab's `ref_path`. A GitHub pull
 * request's run writes its merge ref, `refs/pull/<n>/merge`, never its
 * `head_ref`: a fork names that, and no claim tells a fork's from the
 * repository's own, so a fork's branch `release` wrote release. A merge
 * queue's (`merge_group`) run writes its base branch, which its code is
 * about to become; only its ref is renamed:
 * anyone can push a branch named like a queue ref. A run of an event not in
 * `BUILDS_ITS_REF` writes nothing. A GitLab run writes only when the code and
 * the job are its project's own (`source_project_path`, `job_project_path`):
 * a fork's merge request runs in the parent project with the fork's branch
 * as its `ref_path`, and so may a child pipeline of one or a mirrored pull
 * request, which were not checked. A merge request pipeline must name its
 * source project: a GitLab before 19.5 names none.
 */
function branchOf(iss: string, claims: JWTPayload): string | undefined {
  if (iss !== GITHUB) {
    // Absent is its own, but where it must be named: a merge request's.
    const own = (claim: string, required: boolean) => {
      const p = claims[claim]
      if (p === undefined) return !required
      return typeof p === 'string' && same(p, String(claims['project_path']))
    }
    const mr = claims['pipeline_source'] === 'merge_request_event'
    if (!own('source_project_path', mr) || !own('job_project_path', false)) return undefined
  }
  const event = claims['event_name']
  if (iss === GITHUB && !BUILDS_ITS_REF.has(event as string)) return undefined
  const ref = iss === GITHUB ? claims['ref'] : claims['ref_path']
  if (typeof ref !== 'string' || !ref.startsWith('refs/') || ref.length > 512) return undefined
  const queued = iss === GITHUB && event === 'merge_group' ? QUEUE.exec(ref) : null
  return queued === null ? ref : `refs/heads/${queued[1]}`
}

export interface OidcOptions {
  /** `ALLOW` (`parseAllow`): who may take part. */
  readonly allow: readonly Allowed[]
  /** The `aud` a token must name, read as its origin (a URL that is not one throws); unset, the origin the server is reached at. */
  readonly audience?: string
  /**
   * Reads a URL as JSON (`cachedFetchJson` on a Worker); tests serve keys
   * without a network. `fresh`: a reload of keys already read, which must
   * reach the issuer; the first read of a URL may come from a cache.
   */
  readonly fetchJson?: (url: string, fresh: boolean) => Promise<unknown>
  /** Seconds since the epoch; tests move the clock. */
  readonly now?: () => number
  /** `READ_ACCESS`: `public` lets a request with no token read a repository ALLOW names. */
  readonly readAccess?: string | undefined
}

/** Clock skew a token's `exp` / `nbf` may be off by. */
const LEEWAY_S = 60
/** Keys this old are read again: a key the issuer withdrew stops signing (jose's `cacheMaxAge`). */
const KEYS_MAX_AGE_MS = 600_000
/** A kid the keys lack reads them again at most this often (jose's `cooldownDuration`). */
const KEYS_COOLDOWN_MS = 30_000

/** The `Access` a request's verified CI token has; a refused one throws a 401 or 403. */
export function oidcAuth(opts: OidcOptions): Authorize {
  const open = readAccessOf(opts)
  // The repositories ALLOW names, by their hashes: what a public read may name.
  let named: Promise<Map<string, Access>> | undefined
  const allowed = () =>
    (named ??= Promise.all(
      opts.allow.map(async (a) => {
        const repo = { issuer: issuerOf(a.issuer), repository: a.repository.toLowerCase() }
        return [`${await hashPart(repo.issuer)}/${await hashPart(repo.repository)}`, repo] as [
          string,
          Access,
        ]
      }),
    ).then((pairs) => new Map(pairs)))
  const verify = tokenVerifier(opts)

  return async (req) => {
    if (opts.allow.length === 0)
      throw new Refusal(401, 'ALLOW is empty: set it to the CI workflows this server serves')
    const asked = `${req.headers.get(ISSUER_HEADER)}/${req.headers.get(REPOSITORY_HEADER)}`
    if (!asked.split('/').every((p) => PART.test(p)))
      throw new Refusal(
        400,
        `${ISSUER_HEADER} and ${REPOSITORY_HEADER}: the issuer's and the repository's hashes (PROTOCOL.md § Keys)`,
      )
    const bearer = bearerOf(req)
    if (bearer === undefined) {
      if (!open) throw new Refusal(401, 'no bearer token')
      const repo = (await allowed()).get(asked)
      if (repo === undefined)
        throw new Refusal(403, "the repository named is not in this server's ALLOW")
      return repo
    }
    const access = await verify(bearer, req)
    if (`${await hashPart(access.issuer)}/${await hashPart(access.repository)}` !== asked)
      throw new Refusal(
        403,
        `the token is of ${repoClaimOf(access.issuer)} ${access.repository} at ${access.issuer}, not the repository named`,
      )
    return access
  }
}

/** A repository as a request names it plainly: the issuer's URL and `org/name` there. */
export interface Repo {
  readonly issuer: string
  readonly repository: string
}

/**
 * A server whose requests name their repository plainly, in the body
 * (@vzn/vx-history-server). A token must be of `named`, when one is named;
 * with no token, `READ_ACCESS=public` reads a repository ALLOW names, and
 * answers `undefined` where none is named. Else a 401 or 403.
 */
export function oidcTokenAuth(
  opts: OidcOptions,
): (req: Request, named?: Repo) => Promise<Access | undefined> {
  const open = readAccessOf(opts)
  const check = tokenVerifier(opts)
  // A request is asked twice, before its body names the repository and
  // after: its token is verified once.
  const verified = new WeakMap<Request, Promise<Access>>()
  const verify = (token: string, req: Request): Promise<Access> => {
    let got = verified.get(req)
    if (got === undefined) verified.set(req, (got = check(token, req)))
    return got
  }
  return async (req, asked) => {
    if (opts.allow.length === 0)
      throw new Refusal(401, 'ALLOW is empty: set it to the CI workflows this server serves')
    const named = asked === undefined ? undefined : repoOf(asked)
    const bearer = bearerOf(req)
    if (bearer === undefined) {
      if (!open) throw new Refusal(401, 'no bearer token')
      if (named === undefined) return undefined
      if (
        !opts.allow.some(
          (a) => issuerOf(a.issuer) === named.issuer && same(a.repository, named.repository),
        )
      )
        throw new Refusal(403, `${named.repository} is not in this server's ALLOW`)
      return named
    }
    const access = await verify(bearer, req)
    if (
      named !== undefined &&
      (access.issuer !== named.issuer || access.repository !== named.repository)
    )
      throw new Refusal(
        403,
        `the token is of ${access.repository} at ${access.issuer}, not ${named.repository} at ${named.issuer}`,
      )
    return access
  }
}

/** A named repository as a token names it: the issuer's URL with no trailing slash, `org/name` lowercased. */
const repoOf = (r: Repo): Repo => ({
  issuer: issuerOf(r.issuer),
  repository: r.repository.toLowerCase(),
})

function readAccessOf(opts: OidcOptions): boolean {
  const given: unknown = opts.readAccess
  // A Worker var may be JSON: a list was refused "not public".
  if (given !== undefined && given !== '' && given !== 'public')
    throw new Error(
      `READ_ACCESS: public, or unset, not ${typeof given === 'string' ? given : JSON.stringify(given)}`,
    )
  return opts.readAccess === 'public'
}

const bearerOf = (req: Request): string | undefined =>
  /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]

/** A token checked: `oidcClaims`, then the repository lowercased and the branch it may write. */
function tokenVerifier(opts: OidcOptions): (token: string, req: Request) => Promise<Access> {
  const own = opts.audience === undefined ? undefined : originOf(opts.audience)
  const check = oidcClaims(opts)
  return async (token, req) => {
    const { iss, claims } = await check(token, own ?? new URL(req.url).origin)
    // GitHub and GitLab names ignore case; a checkout's origin may spell it either way.
    const repo = { issuer: iss, repository: String(claims[repoClaimOf(iss)]).toLowerCase() }
    const branch = branchOf(iss, claims)
    return branch === undefined ? repo : { ...repo, write: branch }
  }
}

/**
 * An `ALLOW` entry whose unset parts admit any: a check that binds the
 * repository by a claim of its own (the DTE relay's run) may name the
 * issuer alone. `parseAllow` sets all three.
 */
export interface Admits {
  readonly issuer: string
  readonly repository?: string | undefined
  readonly workflow?: string | undefined
}

/** A token `oidcClaims` took: its issuer, no trailing slash, and its claims. */
export interface Verified {
  readonly iss: string
  readonly claims: Readonly<Record<string, unknown>>
}

/** An RS256 signature: at least a 2048-bit key's 256 bytes, base64url. */
const SIGNATURE = /^[\w-]{342,}$/
const signed = (token: string): boolean => SIGNATURE.test(token.slice(token.lastIndexOf('.') + 1))

/**
 * The check every vx server makes of a CI token for `audience`: jose's
 * (RS256, signature, `aud`, `exp`, `nbf`), then the repository and the
 * workflow an `allow` entry of its issuer names. Refuses with a `Refusal`:
 * 401 for the token, 403 for ALLOW, 502 when the issuer's keys cannot be read.
 */
export function oidcClaims(opts: {
  readonly allow: readonly Admits[]
  readonly fetchJson?: OidcOptions['fetchJson']
  readonly now?: OidcOptions['now']
}): (token: string, audience: string) => Promise<Verified> {
  const notIn = (what: string) => `${what} is not in this server's ALLOW`
  const fetchJson = opts.fetchJson ?? defaultFetchJson
  const now = opts.now ?? (() => Date.now() / 1000)
  // Each issuer's keys, as jose's remote key set keeps them: read again
  // once KEYS_MAX_AGE_MS old, and for a kid they lack once KEYS_COOLDOWN_MS
  // after the last read. A local set, so the first token pays no timer and
  // no Response round trip.
  // `cached`: the read may have come from a cache (a Worker's shared one, up
  // to KEYS_TTL_S old), so a kid it lacks is no reason to wait the cooldown.
  const keys = new Map<string, { at: number; set: Promise<KeySet>; cached: boolean }>()
  const discovered = new Map<string, Promise<string>>()
  // The key set each URL last answered: one slow answer from the issuer
  // failed a request. Keys rotate rarely: the last set answers until the
  // issuer does.
  const lastRead = new Map<string, unknown>()
  // The issuers answered from lastRead since their last fetch: a kid that
  // set lacks is then the issuer out of reach, not a token refused.
  const stale = new Set<string>()
  const jwksUri = (iss: string): Promise<string> => {
    let uri = discovered.get(iss)
    if (uri === undefined) {
      uri = fetchJson(`${iss}/.well-known/openid-configuration`, false).then((c) => {
        const u = (c as { jwks_uri?: unknown }).jwks_uri
        if (typeof u !== 'string') throw new Error('no jwks_uri')
        return u
      })
      discovered.set(iss, uri)
      // A failed discovery is not kept: the next token tries again.
      // quiet: the awaited read rethrows it; this only forgets it
      uri.catch(() => discovered.get(iss) === uri && discovered.delete(iss))
    }
    return uri
  }
  const read = (iss: string): { at: number; set: Promise<KeySet>; cached: boolean } => {
    const entry = { at: Date.now(), set: undefined as unknown as Promise<KeySet>, cached: false }
    entry.set = (async () => {
      const url = await jwksUri(iss)
      let json: unknown
      entry.cached = !lastRead.has(url)
      try {
        json = await fetchJson(url, !entry.cached)
        lastRead.set(url, json)
        stale.delete(iss)
      } catch (err) {
        if (!lastRead.has(url)) throw err
        stale.add(iss)
        json = lastRead.get(url)
      }
      return createLocalJWKSet(json as JSONWebKeySet)
    })()
    keys.set(iss, entry)
    // quiet: the awaited set rethrows it; this only forgets it
    entry.set.catch(() => keys.get(iss) === entry && keys.delete(iss))
    return entry
  }
  // The issuer's outage, not the token's fault: a client gives up on a
  // 401, and retries a 5xx.
  const usable = (iss: string, set: Promise<KeySet>): Promise<KeySet> =>
    set.catch((err: unknown) => {
      throw keysUnread(iss, err)
    })
  // jose has checked the alg by now. A token that cannot be signed costs no
  // read of its issuer's keys.
  const reading = (iss: string, token: string) => {
    if (!signed(token)) throw new Refusal(401, 'not a JWT')
    return read(iss)
  }
  const keyOf =
    (iss: string, raw: string): JWTVerifyGetKey =>
    async (header, token) => {
      const had = keys.get(iss)
      const entry =
        had !== undefined && Date.now() - had.at < KEYS_MAX_AGE_MS ? had : reading(iss, raw)
      const set = await usable(iss, entry.set)
      try {
        return await set(header, token)
      } catch (err) {
        // The token's fault, not the issuer's: a 502 a client retries.
        if (err instanceof errors.JWKSMultipleMatchingKeys && header.kid === undefined)
          throw new Refusal(401, 'the token names no kid, and the issuer has several keys')
        if (!(err instanceof errors.JWKSNoMatchingKey)) throw err
        // Another request read them again since: share that read, so a flood
        // of unknown kids reads the issuer once, not once a request.
        const now = keys.get(iss)
        if (now !== undefined && now !== entry) return (await usable(iss, now.set))(header, token)
        if (!entry.cached && Date.now() - entry.at < KEYS_COOLDOWN_MS) throw err
        return (await usable(iss, reading(iss, raw).set))(header, token)
      }
    }

  return async (token, audience) => {
    let said: unknown
    try {
      said = decodeJwt(token).iss
    } catch {
      throw new Refusal(401, 'not a JWT')
    }
    // A trailing slash is no other issuer, as a key and a tokenless read
    // name it: one in ALLOW or in the token refused every token.
    const iss = typeof said === 'string' ? issuerOf(said) : undefined
    const ofIssuer = opts.allow.filter((a) => issuerOf(a.issuer) === iss)
    if (iss === undefined || ofIssuer.length === 0) {
      throw new Refusal(
        401,
        typeof said === 'string'
          ? `${notIn(`issuer ${said.slice(0, 200)}`)}: add issuer:owner/repo:workflow for it`
          : 'the token names no issuer (iss)',
      )
    }
    let claims: JWTPayload
    try {
      claims = (
        await jwtVerify(token, keyOf(iss, token), {
          algorithms: ['RS256'],
          // A trailing slash names the same URL: a GitLab id_token's aud is
          // written by hand, and vx-dte asks for its relay's URL without one.
          audience: [audience.replace(/\/+$/, ''), `${audience.replace(/\/+$/, '')}/`],
          clockTolerance: LEEWAY_S,
          currentDate: new Date(now() * 1000),
          requiredClaims: ['exp'],
        })
      ).payload
    } catch (err) {
      if (err instanceof errors.JWKSNoMatchingKey && stale.has(iss))
        throw keysUnread(iss, new Error('a key the keys last read lack, and a refetch failed'))
      throw refusal(err, iss, audience)
    }
    const claim = repoClaimOf(iss)
    const named = claims[claim]
    let ofRepo = ofIssuer
    if (ofIssuer.some((a) => a.repository !== undefined)) {
      if (typeof named !== 'string') throw new Refusal(403, `no ${claim} claim`)
      ofRepo = ofIssuer.filter((a) => a.repository === undefined || same(a.repository, named))
      if (ofRepo.length === 0) throw new Refusal(403, notIn(`${claim} ${named.toLowerCase()}`))
    }
    if (ofRepo.every((a) => a.workflow !== undefined)) {
      const wclaim = workflowClaimOf(iss)
      const ran = claims[wclaim]
      if (typeof ran !== 'string') throw new Refusal(403, `no ${wclaim} claim`)
      // Cut at the last `@`: the ref after it is `refs/…` or a SHA (a
      // reusable workflow pinned by one), and GitLab's CI file may itself
      // hold one (`.gitlab-ci.yml@group/project`, a file kept in another
      // project). A ref holding an `@` is refused, never widened.
      const at = ran.lastIndexOf('@')
      const workflow = at < 0 ? ran : ran.slice(0, at)
      const repo = String(named)
      if (!ofRepo.some((a) => ranIn(iss, workflow, a.repository ?? repo, a.workflow!)))
        throw new Refusal(403, notIn(`${wclaim} ${workflow}`))
    }
    return { iss, claims }
  }
}

/**
 * `AUDIENCE` as tokens name it: the origin, which vxCache() and vxHistory()
 * ask CI for, so `https://c/` or a URL with a path refused every token.
 */
function originOf(audience: string): string {
  const said = audience.trim()
  // A blank one is no origin a token names: every token was "wrong audience".
  if (said === '') throw new Error('AUDIENCE: the aud CI tokens name, or unset, not blank')
  const url = URL.parse(said)
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:'))
    throw new Error(
      `AUDIENCE: the origin clients reach this server at (https://cache.example.com), not ${said}`,
    )
  return url.origin
}

/** An issuer as a key names it: its URL, no trailing slash. */
const issuerOf = (iss: string): string => iss.replace(/\/$/, '')

/** What jose's refusal of a token says. */
function refusal(err: unknown, iss: string, audience: string): Refusal {
  if (err instanceof Refusal) return err
  // A refetch of the keys for a kid not held failed, or the issuer served
  // no key set, or one with two keys for a kid: the issuer, not the token.
  // A broken set read "not a JWT".
  if (
    !(err instanceof errors.JOSEError) ||
    err instanceof errors.JWKSInvalid ||
    err instanceof errors.JWKSMultipleMatchingKeys
  )
    return keysUnread(iss, err)
  if (err instanceof errors.JOSEAlgNotAllowed) return new Refusal(401, 'alg is not RS256')
  if (err instanceof errors.JWKSNoMatchingKey) return new Refusal(401, 'unknown signing key')
  if (err instanceof errors.JWSSignatureVerificationFailed) return new Refusal(401, 'bad signature')
  if (err instanceof errors.JWTExpired) return new Refusal(401, 'expired')
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.claim === 'aud')
      return new Refusal(
        401,
        `the token's aud is ${audOf(err.payload)}, not this server's ${audience}: ask CI for a token for ${audience}, or set the server's AUDIENCE`,
      )
    if (err.claim === 'nbf') return new Refusal(401, 'not yet valid')
    if (err.reason === 'missing') return new Refusal(401, `no ${err.claim} claim`)
  }
  return new Refusal(401, 'not a JWT')
}

/** A token's `aud`, as a refusal names it: "wrong audience" alone left the fix to a guess. */
const audOf = (claims: JWTPayload): string => [claims.aud ?? 'unset'].flat().join(', ')
/** The issuer's keys out of reach, with why: a 503 and a missing jwks_uri read the same. */
const keysUnread = (iss: string, err: unknown): Refusal =>
  new Refusal(
    502,
    `could not read ${iss}'s keys: ${err instanceof Error ? err.message : String(err)}`,
  )

/** A cache a Worker's isolates share (`caches.default`), as `cachedFetchJson` uses it. */
export interface KeysCache {
  match(url: string): Promise<Response | undefined>
  put(url: string, res: Response): Promise<void>
}

/** How long a shared cache holds an issuer's answer for the next isolate. */
const KEYS_TTL_S = 600

/**
 * `fetchJson` through a cache isolates share: a Worker's fresh isolate read
 * the issuer on its first token, and one slow answer from GitHub failed it
 * 502. A fresh read (a
 * reload, maybe for a rotated key) asks the issuer, and refills the cache.
 */
export function cachedFetchJson(
  cache: KeysCache,
  fetchImpl?: typeof fetch,
): (url: string, fresh: boolean) => Promise<unknown> {
  return async (url, fresh) => {
    const hit = fresh ? undefined : await cache.match(url)
    if (hit !== undefined) return hit.json()
    // The global read at each call: one taken when the module loaded missed
    // a fetch set after it (a test's issuer reached the network).
    const body = await (await answered(url, fetchImpl)).text()
    // Parsed before it is kept: a 200 that is not JSON (a proxy's page) is
    // not served to every token for the next ten minutes.
    const json: unknown = JSON.parse(body)
    await cache.put(
      url,
      new Response(body, { headers: { 'cache-control': `max-age=${KEYS_TTL_S}` } }),
    )
    return json
  }
}

async function defaultFetchJson(url: string): Promise<unknown> {
  return (await answered(url)).json()
}

/** One read of the issuer: GitHub answers in well under a second. */
const KEYS_TRY_MS = 4_000
/** Every try of one read: a timeout, a dropped connection, a 5xx or a 429 is tried again within it. */
const KEYS_READ_MS = 15_000

/**
 * The issuer's 2xx answer for `url`, tried again past a timeout, a dropped
 * connection, a 5xx or a 429, three tries in 15 s at most: one timed-out
 * read of GitHub's keys ended a DTE worker before it joined.
 */
async function answered(url: string, fetchImpl?: typeof fetch): Promise<Response> {
  const until = performance.now() + KEYS_READ_MS
  for (let attempt = 1; ; attempt++) {
    // The global read at each call, as cachedFetchJson's.
    const res = await (fetchImpl ?? fetch)(url, {
      signal: AbortSignal.timeout(Math.max(1, Math.min(KEYS_TRY_MS, until - performance.now()))),
    }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
    if (!(res instanceof Error) && res.ok) return res
    // quiet: an unread body held its connection open until collected
    if (!(res instanceof Error)) await res.body?.cancel().catch(() => {})
    const again = res instanceof Error || res.status >= 500 || res.status === 429
    const pause = 250 * 2 ** (attempt - 1)
    if (!again || attempt >= 3 || performance.now() + pause >= until)
      throw res instanceof Error ? res : new Error(`${url}: ${res.status}`)
    await new Promise((r) => setTimeout(r, pause))
  }
}
