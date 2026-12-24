// `github()`: workers as jobs of one workflow the run dispatches per wave
// (design dte-2026-10.md, "Adapters"): `workflow_dispatch` with the run,
// the relay, the commit, a size and the workers of that size, which the
// workflow runs as a matrix on the runners it names for the size. Workers
// prove themselves by their OIDC identity: the run makes no secret.

import { readFileSync } from 'node:fs'
import { refuseUnknownOptions, secretNamed, UserError, ui, type PluginOptionKinds } from '@vzn/vx'
import type { WorkerSpawn, DteAdapter, Handed } from './plugin.js'
import { sendAgain } from './host.js'
import { printable } from './printable.js'

export interface GithubOptions {
  /** The workers' workflow file in `.github/workflows` (default `vx-worker.yml`). */
  readonly workflow?: string
  /**
   * Variables the run hands its workers, as the workflow's `env` input (a
   * JSON object): a value the run's job decides, such as a server's URL
   * for this commit. An undefined one is left out.
   */
  readonly env?: Readonly<Record<string, string | undefined>>
}

interface Job {
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly steps?: readonly { name: string; conclusion: string | null }[]
}

const KEYS: PluginOptionKinds<GithubOptions> = {
  workflow: 'string',
  env: 'object',
}

/**
 * A dispatched run's jobs are first read this soon, then twice as late each
 * time, up to `WATCH_MAX_MS`. Every job of a repository shares GITHUB_TOKEN's
 * API limit (1000 an hour): at 10 s, a dozen runs at once spent it, and
 * dispatches and cancels were refused.
 */
const WATCH_FIRST_MS = 2_000
const WATCH_MAX_MS = 30_000

/** A dispatched run whose jobs still answer 404 this long after the first is said to be unreadable. */
const UNLISTED_MS = 60_000

/** A dispatch the API limit refused waits for its reset only this long: the worker is `starting` meanwhile. */
const DISPATCH_WAIT_MS = 5 * 60_000

/**
 * A cancel the API limit refused waits for its reset only this long: a
 * worker run left queued starts for no one, finds its run over at the
 * relay, and cancels itself (`over`).
 */
const CANCEL_WAIT_MS = 60_000

/** When a refused answer's API limit resets (epoch ms), or undefined for a refusal that is no limit. */
function limitReset(res: Response): number | undefined {
  if (res.status !== 403 && res.status !== 429) return undefined
  const after = res.headers.get('retry-after')
  if (after !== null && Number.isFinite(Number(after))) return Date.now() + Number(after) * 1000
  const reset = res.headers.get('x-ratelimit-reset')
  if (
    res.headers.get('x-ratelimit-remaining') === '0' &&
    reset !== null &&
    Number.isFinite(Number(reset))
  )
    return Number(reset) * 1000
  return undefined
}

const resetsAt = (at: number): string =>
  `; the repository's API limit resets at ${new Date(at).toISOString()}`

/** The jobs a matrix makes in one workflow run at most: one dispatch's workers. */
const MATRIX_MAX = 256

export function github(options: GithubOptions = {}): DteAdapter {
  refuseUnknownOptions('github()', options, KEYS)
  const workflow = options.workflow ?? 'vx-worker.yml'
  // GitHub reads no workflow in a subdirectory, and `vx dte init` writes
  // the run's own ci.yml beside it: the same name wrote one over the other.
  if (workflow === '' || workflow.includes('/') || workflow === 'ci.yml')
    throw new UserError(
      `github() option "workflow" must be a file name in .github/workflows other than ci.yml, such as vx-worker.yml, got ${JSON.stringify(workflow)}`,
    )
  const handed = handedEnv(options.env ?? {})
  // The workers one demand starts, by size: one dispatch each.
  const waves = new Map<string, WorkerSpawn[]>()
  // The workflow runs dispatched, and the dispatches still in flight: a
  // run that ends first cancels those still queued, or they hold runners
  // (macOS: five a plan) that the next run's workers wait for.
  const runs: string[] = []
  const pending = new Set<Promise<void>>()
  // A job that fails before its worker joins (checkout, install) told the run
  // nothing: its worker stayed `starting`, held its size's `max`, and a run
  // with no other worker waited for the job's timeout. Each job is named for
  // its worker; one that ends badly says so.
  const watched = new Map<string, Map<string, WorkerSpawn>>()
  let watch: ReturnType<typeof setTimeout> | undefined
  let closed = false
  /** Settled as the run ends: no dispatch waits past it. */
  const over = Promise.withResolvers<void>()
  // Each run's jobs answer's ETag: asked with it, an unchanged answer is a
  // 304, which the API limit does not count.
  const etags = new Map<string, string>()
  // No jobs are asked before this (epoch ms): the API limit is spent.
  let held = 0
  // Runs whose jobs answered once, and when each other run first answered 404.
  const listed = new Set<string>()
  const unlisted = new Map<string, number>()
  // The workflow runs whose jobs are this run's workers, by id: a run's id
  // is a dispatch input anyone who reads the repository's Actions sees, so
  // a job of any other run is no worker of it.
  const workerRuns = new Set<string>()
  // Workers the run no longer needs: a run of only these is cancelled.
  const cancelled = new Set<string>()
  // A poll or cancel that failed is said, each cause once (no fault is silent):
  // a job that ended badly went unseen, a run held runners.
  let warn = (m: string): void => ui.say('warn', m)
  const said = new Set<string>()
  const runOf = (run: string): string => `workflow run ${run.slice(run.lastIndexOf('/') + 1)}`
  const failed = (what: string, why: string): void => {
    const m = `[vx] github(): ${what} failed: ${why}`
    if (said.has(m)) return
    said.add(m)
    warn(m)
  }
  /**
   * A cancel's answer: 202, or 409 for a run already finished; anything
   * else is said. One the spent API limit refused is asked again at its
   * reset, when that comes within `CANCEL_WAIT_MS`.
   */
  const cancelOf = async (run: string, still: () => boolean = () => true): Promise<void> => {
    const end = Date.now() + CANCEL_WAIT_MS
    for (;;) {
      if (!still()) return
      const res = await call(`${run}/cancel`, { method: 'POST' }).catch((err: unknown) => {
        failed(`cancelling ${runOf(run)}`, err instanceof Error ? err.message : String(err))
        return undefined
      })
      if (res === undefined || res.ok || res.status === 409) return
      // quiet: the status is said below either way; the body only adds to it
      const text = printable((await res.text().catch(() => '')).slice(0, 200))
      const reset = limitReset(res)
      if (reset !== undefined && reset <= end) {
        await Bun.sleep(Math.max(0, reset - Date.now()))
        continue
      }
      failed(
        `cancelling ${runOf(run)}`,
        `${res.status} ${text}${reset === undefined ? '' : resetsAt(reset)}`,
      )
      return
    }
  }
  // A worker `cancel` was asked to stop, until it is known whether it was:
  // true when it was left running (`cancel`'s answer).
  const deciding = new Map<string, (left: boolean) => void>()
  // Workers whose dispatch has not answered yet.
  const flying = new Set<string>()
  const decide = (id: string, left: boolean): void => {
    deciding.get(id)?.(left)
    deciding.delete(id)
  }
  /**
   * Whether a job of `run` has a runner: its worker's setup is paid, and
   * a cancel only races its join. Read fresh, past the poll's ETag, which
   * it leaves alone; undefined when GitHub does not answer. A run just
   * dispatched is not yet listed (404 for its first seconds): it has none,
   * and that is no fault to say (PR run 46514599269, 2026-11-30).
   */
  const hasRunner = async (run: string): Promise<boolean | undefined> => {
    const res = await call(`${run}/jobs?per_page=100`).catch((err: unknown) => {
      failed(`reading ${runOf(run)}'s jobs`, err instanceof Error ? err.message : String(err))
      return undefined
    })
    if (res === undefined) return undefined
    if (res.status === 404) return false
    if (!res.ok) {
      failed(
        `reading ${runOf(run)}'s jobs`,
        `${res.status} ${printable((await res.text().catch(() => '')).slice(0, 200))}`,
      )
      return undefined
    }
    // quiet: an answer that is no JSON leaves the run to be cancelled, as before it was read
    const body = (await res.json().catch(() => undefined)) as { jobs?: Job[] } | null | undefined
    if (!Array.isArray(body?.jobs)) return undefined
    return body.jobs.some((j) => j.status === 'in_progress')
  }
  /**
   * Cancels `run` once none of its workers is still needed and none of its jobs
   * has a runner. Otherwise it goes on, and each worker let go in it is left
   * running: it joins, and the run takes it (small#3, let go with its job
   * running, joined to be told to exit while two tasks waited for a core).
   */
  const letGo = (run: string, workers: Map<string, WorkerSpawn>): void => {
    const ids = [...workers.keys()]
    if (!ids.every((id) => cancelled.has(id))) {
      for (const id of ids) if (cancelled.delete(id)) decide(id, true)
      return
    }
    watched.delete(run)
    // Let go already.
    const i = runs.indexOf(run)
    if (i < 0) return
    runs.splice(i, 1)
    const p = hasRunner(run)
      .then((held) => {
        if (held === true && !closed) {
          runs.push(run)
          watched.set(run, workers)
          if (watch === undefined) look(WATCH_FIRST_MS)
          for (const id of ids) {
            cancelled.delete(id)
            decide(id, true)
          }
          return
        }
        for (const id of ids) decide(id, false)
        // Asked again at an API limit's reset, it stops once the run took
        // one of them after all (`kept`).
        return cancelOf(run, () => ids.every((id) => cancelled.has(id)))
      })
      .finally(() => pending.delete(p))
    pending.add(p)
  }
  /**
   * Every page of `run`'s jobs: a wave of more than 100 workers is a run of
   * more than 100 jobs. Undefined when unread, or when a one-page run has
   * not changed since the last read (a 304 costs no API limit).
   */
  const jobsOf = async (run: string): Promise<Job[] | undefined> => {
    const all: Job[] = []
    for (let page = 1; ; page++) {
      const tag = page === 1 ? etags.get(run) : undefined
      const res = await call(
        `${run}/jobs?per_page=100&page=${page}`,
        tag === undefined ? {} : { headers: { 'if-none-match': tag } },
      ).catch((err: unknown) => {
        failed(`reading ${runOf(run)}'s jobs`, err instanceof Error ? err.message : String(err))
        return undefined
      })
      if (res === undefined || res.status === 304) return undefined
      // A run just dispatched is not yet listed: its jobs answer 404 for its
      // first seconds, which every distributed CI run warned of (main run
      // 46673572624). Said only once it lasts past `UNLISTED_MS`.
      if (res.status === 404 && page === 1 && !listed.has(run)) {
        const since = unlisted.get(run) ?? Date.now()
        unlisted.set(run, since)
        if (Date.now() - since < UNLISTED_MS) return undefined
      }
      if (!res.ok) {
        const reset = limitReset(res)
        if (reset !== undefined) held = Math.max(held, reset)
        failed(
          `reading ${runOf(run)}'s jobs`,
          `${res.status} ${printable((await res.text().catch(() => '')).slice(0, 200))}${reset === undefined ? '' : resetsAt(reset)}`,
        )
        return undefined
      }
      const body = (await res.json().catch((err: unknown) => {
        failed(
          `reading ${runOf(run)}'s jobs`,
          `no JSON: ${err instanceof Error ? err.message : String(err)}`,
        )
        return undefined
      })) as { jobs?: Job[] } | null | undefined
      if (body === undefined) return undefined
      listed.add(run)
      // A boundary: GitHub's list once held a null, and `j.name` threw
      // outside any catch, failing a run whose tasks all passed.
      const jobs = (Array.isArray(body?.jobs) ? body.jobs : []).filter(
        (j): j is Job => typeof j === 'object' && j !== null && typeof j.name === 'string',
      )
      all.push(...jobs)
      // A first page's tag says nothing of the next: only a run of one page is asked by it.
      const etag = res.headers.get('etag')
      if (page === 1 && etag !== null && jobs.length < 100) etags.set(run, etag)
      else etags.delete(run)
      if (jobs.length < 100) return all
    }
  }
  // Workflow runs whose last read listed no job.
  const jobless = new Set<string>()
  /** Why `run` ended with no job (a refused action, a bad worker file); undefined while it goes on. */
  const endedJobless = async (run: string): Promise<string | undefined> => {
    // quiet: read again at the next look
    const res = await call(run).catch(() => undefined)
    if (res === undefined || !res.ok) return undefined
    const body = (await res.json().catch(() => undefined)) as
      | { status?: unknown; conclusion?: unknown; html_url?: unknown }
      | null
      | undefined
    if (body?.status !== 'completed') return undefined
    return printable(
      `its workflow run ended with ${String(body.conclusion)} and no job${typeof body.html_url === 'string' ? `: ${body.html_url}` : ''}`,
    )
  }
  const look = (ms: number): void => {
    watch = setTimeout(() => {
      void Promise.all(
        [...watched].map(async ([run, workers]) => {
          const jobs = await jobsOf(run)
          if (jobs?.length === 0) jobless.add(run)
          else if (jobs !== undefined) jobless.delete(run)
          if (jobless.has(run)) {
            const why = await endedJobless(run)
            if (why !== undefined) {
              watched.delete(run)
              for (const [id, a] of workers) if (!closed && !cancelled.has(id)) a.exited(why)
            }
            return
          }
          if (jobs === undefined) return
          for (const j of jobs) {
            const a = workers.get(j.name)
            if (a === undefined || j.status !== 'completed') continue
            workers.delete(j.name)
            if (closed || cancelled.has(j.name)) continue
            // A success too: a worker that found no live run left at once, and
            // the run must not wait on it.
            const step = j.steps?.find((x) => x.conclusion === 'failure')?.name
            a.exited(`job ${j.conclusion}${step === undefined ? '' : ` at ${step}`}`)
          }
          if (workers.size === 0) watched.delete(run)
        }),
      )
        // A fault reading jobs costs a look, never the run.
        .catch((err: unknown) =>
          failed('watching worker jobs', err instanceof Error ? err.message : String(err)),
        )
        .then(() => {
          const next = Math.min(2 * ms, WATCH_MAX_MS)
          if (!closed && watched.size > 0) look(Math.max(next, held - Date.now()))
          else watch = undefined
        })
    }, ms)
    watch.unref()
  }
  const call = (path: string, init: RequestInit = {}): Promise<Response> => {
    const { GITHUB_API_URL: api, GITHUB_TOKEN: token } = process.env
    return fetch(`${api}${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        // The version whose dispatch answers with the workflow run's id.
        'x-github-api-version': '2026-03-10',
      },
      signal: AbortSignal.timeout(10_000),
    })
  }
  const dispatch = async (size: string, workers: WorkerSpawn[]): Promise<void> => {
    const env = process.env
    const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token } = env
    if (!api || !repo || !token)
      throw new Error(
        'github(): dispatching workers needs GITHUB_TOKEN (actions: write) in a GitHub Actions job',
      )
    const first = workers[0]!
    // The run's own: a job may check out another commit than GITHUB_SHA (a
    // pull request's head), and workers on that one were refused.
    const sha = first.head ?? first.commit
    // The branch's workflow file, or, once a merged PR's branch is deleted
    // mid-run (GitHub answers 422 "No ref found"), its base's: the workers
    // check out `sha` either way.
    const refs = [env['GITHUB_HEAD_REF'] || env['GITHUB_REF_NAME'], env['GITHUB_BASE_REF']]
    let res: Response
    const end = Date.now() + DISPATCH_WAIT_MS
    for (let i = 0; ;) {
      const ref = refs[i]
      const sent = await sendAgain(
        () =>
          call(`/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
            method: 'POST',
            body: JSON.stringify({
              ref,
              inputs: {
                run: first.run,
                relay: first.relay,
                sha,
                size,
                workers: JSON.stringify(workers.map((a) => a.id)),
                ...(options.env === undefined ? {} : { env: handed }),
              },
            }),
          }),
        over.promise,
      )
      // The run ended meanwhile: it needs no worker.
      if (sent === undefined) return
      res = sent
      if (res.ok) break
      const text = printable((await res.text()).slice(0, 200))
      const reset = limitReset(res)
      if (reset !== undefined) {
        if (reset > end || closed)
          throw new Error(
            `github(): dispatching ${workflow}: ${res.status} ${text}${resetsAt(reset)}`,
          )
        await Promise.race([Bun.sleep(Math.max(0, reset - Date.now())), over.promise])
        // The run ended meanwhile: it needs no worker.
        if (closed) return
        continue
      }
      if (res.status !== 422 || !text.includes('No ref found') || !refs[++i]) {
        // GitHub's own words named no fix for the two a first run meets.
        const fix =
          res.status === 404
            ? `: GitHub starts .github/workflows/${workflow} only once it is on the default branch: merge it there first (vx dte init writes it)`
            : res.status === 403
              ? ': the job needs `permissions: actions: write` to start workers'
              : ''
        throw new Error(`github(): dispatching ${workflow}: ${res.status} ${text}${fix}`)
      }
    }
    // quiet: a body that is not JSON names no run, refused below
    const said =
      res.status === 200
        ? ((await res.json().catch(() => null)) as { workflow_run_id?: unknown } | null)
            ?.workflow_run_id
        : undefined
    const id = Number.isSafeInteger(said) && (said as number) > 0 ? (said as number) : undefined
    // An API naming no run (a 204) is refused, not trusted by repository
    // alone: any job of it with id-token: write would join as a worker.
    if (id === undefined) {
      // No run to cancel: each let go meanwhile is settled before the refusal.
      for (const a of workers) if (cancelled.delete(a.id)) decide(a.id, true)
      throw new Error(
        `github(): dispatching ${workflow} named no workflow run (${res.status}): its workers cannot be told from any job of the repository`,
      )
    }
    workerRuns.add(String(id))
    const run = `/repos/${repo}/actions/runs/${id}`
    runs.push(run)
    const mine = new Map(workers.map((a) => [a.id, a]))
    watched.set(run, mine)
    if (watch === undefined && !closed) look(WATCH_FIRST_MS)
    // Let go while this dispatch was in flight: cancel() knew no run.
    if (!closed) letGo(run, mine)
  }
  return {
    // Loaded only by `vx dte init`: a run never needs it.
    init: async (setup) => (await import('./init.js')).githubInit(options, setup),
    keyless: true,
    workerRuns: () => workerRuns,
    handed() {
      const inputs = dispatched(workflow)
      if (inputs === undefined) return undefined
      const text = typeof inputs['env'] === 'string' ? inputs['env'] : ''
      return {
        ...(typeof inputs['run'] === 'string' ? { run: inputs['run'] } : {}),
        ...(typeof inputs['relay'] === 'string' ? { relay: inputs['relay'] } : {}),
        env: text === '' ? {} : handedBack(text),
      } satisfies Handed
    },
    // A run that died where it could not cancel its workers (a kill, its API
    // limit spent) left them queued, each to hold a runner for no one: the
    // first to find it over cancels its workflow run, its fellows with it.
    async over() {
      const { GITHUB_RUN_ID: id, GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token } = process.env
      if (dispatched(workflow) === undefined || !id || !repo) return
      if (!token) {
        warn(
          `[vx] github(): the run is over, and workflow run ${id}'s queued workers wait for runners: give vx dte worker GITHUB_TOKEN (actions: write) to cancel them`,
        )
        return
      }
      ui.say('info', `[vx] github(): the run is over: cancelling workflow run ${id}`)
      await cancelOf(`/repos/${repo}/actions/runs/${id}`)
    },
    report(w) {
      warn = w
    },
    spawn(a) {
      flying.add(a.id)
      const wave = waves.get(a.size)
      // A full wave dispatches as it is; the next worker starts another.
      if (wave !== undefined && wave.length < MATRIX_MAX) {
        wave.push(a)
        return
      }
      const workers = [a]
      waves.set(a.size, workers)
      queueMicrotask(() => {
        if (waves.get(a.size) === workers) waves.delete(a.size)
        const p = dispatch(a.size, workers)
          .catch((err: unknown) => {
            const why = err instanceof Error ? err.message : String(err)
            for (const x of workers) {
              x.exited(why)
              decide(x.id, false)
            }
          })
          .finally(() => {
            for (const x of workers) flying.delete(x.id)
            pending.delete(p)
          })
        pending.add(p)
      })
    },
    // Before a worker's setup when its job has yet to run: its runner is free
    // for others. A run with a worker still needed, or a job with a runner,
    // goes on; the workers let go in it are left running.
    cancel(ids) {
      const left = ids.map((id) => new Promise<boolean>((done) => deciding.set(id, done)))
      // Neither watched nor in flight (its job ended, its dispatch failed): nothing to stop.
      const gone = ids.filter(
        (id) => !flying.has(id) && ![...watched.values()].some((w) => w.has(id)),
      )
      for (const id of ids) cancelled.add(id)
      for (const [run, workers] of [...watched])
        if (ids.some((id) => workers.has(id))) letGo(run, workers)
      for (const id of gone) decide(id, false)
      return Promise.all(left).then((l) => ids.filter((_, i) => l[i]))
    },
    // A finished run answers 409; one still queued or running is the
    // run's no more: its results are in, or the run failed without them.
    async close() {
      closed = true
      over.resolve()
      clearTimeout(watch)
      await Promise.resolve() // a wave spawned this tick dispatches first
      await Promise.all(pending)
      for (const id of [...deciding.keys()]) decide(id, false)
      // A cancel that fails leaves the run to its timeout, and says so.
      await Promise.all(runs.splice(0).map((run) => cancelOf(run)))
    },
  }
}

/** The relay token on GitHub Actions: an OIDC token for the relay's URL as audience. */
export async function githubRelayToken(relay: string): Promise<string | undefined> {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = process.env
  if (!url || !bearer) return undefined
  // Loaded when asked: a run that is not distributed loads none of it.
  const { oidcToken } = await import('./seal.js')
  // As the relay is dialed (wire.ts) and as a Worker relay names its
  // audience: with a trailing slash, every token was "wrong audience".
  return oidcToken(url, bearer, relay.replace(/\/+$/, '')).catch((err: unknown) => {
    throw new UserError(
      `dte(): ${err instanceof Error ? err.message : String(err)} (for the relay)`,
    )
  })
}

/**
 * The inputs of the dispatch that started this job, in a job of the
 * workers' `workflow`; undefined in any other.
 */
function dispatched(workflow: string): Record<string, unknown> | undefined {
  const env = process.env
  if (env['GITHUB_EVENT_NAME'] !== 'workflow_dispatch' || !env['GITHUB_EVENT_PATH'])
    return undefined
  // `<owner>/<repo>/.github/workflows/<file>@<ref>`
  if (!env['GITHUB_WORKFLOW_REF']?.includes(`/.github/workflows/${workflow}@`)) return undefined
  let event: unknown
  try {
    event = JSON.parse(readFileSync(env['GITHUB_EVENT_PATH'], 'utf8'))
  } catch {
    // quiet: an event that cannot be read handed nothing
    return undefined
  }
  const inputs = (event as { inputs?: unknown } | null)?.inputs
  return typeof inputs === 'object' && inputs !== null
    ? (inputs as Record<string, unknown>)
    : undefined
}

/** The `env` input, as `handedEnv` wrote it: each a variable's name, each value one line. */
function handedBack(text: string): Record<string, string> {
  const refused = new UserError(
    `vx dte worker: the run's env input is not a JSON object: ${printable(text.slice(0, 200))}`,
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw refused
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw refused
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed)) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      typeof value !== 'string' ||
      /[\r\n\0]/.test(value)
    )
      throw new UserError(
        `vx dte worker: the run's env ${JSON.stringify(name)}: a variable's name, and a string of one line`,
      )
    out[name] = value
  }
  return out
}

/**
 * `env` as the workflow's input: each name a variable's, each value one
 * line. No secret: a dispatch's inputs are shown with its run.
 */
function handedEnv(env: Readonly<Record<string, string | undefined>>): string {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || /[\r\n]/.test(value))
      throw new UserError(
        `github(): env ${JSON.stringify(name)}: a variable's name, and a string of one line`,
      )
    if (secretNamed(name))
      throw new UserError(
        `github(): env ${JSON.stringify(name)} is a secret, which the worker job's log would show: give it to that job from secrets in its workflow`,
      )
    out[name] = value
  }
  return JSON.stringify(out)
}
