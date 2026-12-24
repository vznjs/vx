// `gitlab()`: workers as pipelines of the project's own `.gitlab-ci.yml`
// that the run triggers once it is on the relay (design dte-2026-10.md,
// "Adapters"): a worker never arrives before its run. The trigger takes
// the job's `CI_JOB_TOKEN`, so no token is stored. One pipeline per size
// for each wave the run asks: its `vx-worker <size>` job is a matrix of
// `max` slots (`VX_DTE_SLOT`), of which the rules run those `VX_DTE_PICK`
// names, at the run's commit (`VX_DTE_SHA`). Each proves itself by the
// run's secret: one made for the run is passed, one the user set is not.

import { refuseUnknownOptions, type PluginOptionKinds, ui } from '@vzn/vx'
import type { DteAdapter, WorkerSpawn } from './plugin.js'
import { sendAgain } from './host.js'
import { printable } from './printable.js'

export interface GitlabOptions {
  /** Runner tags by worker size: the runners each size's jobs go to. */
  readonly tags?: Readonly<Record<string, readonly string[]>>
}

const KEYS: PluginOptionKinds<GitlabOptions> = { tags: 'object' }

export function gitlab(options: GitlabOptions = {}): DteAdapter {
  refuseUnknownOptions('gitlab()', options, KEYS)
  // The workers asked in one tick, by size: the run asks a wave at once.
  const waves = new Map<string, { workers: WorkerSpawn[]; sent: Promise<void> }>()
  // Each pipeline's workers, by slot, whose job has not ended: one that
  // fails before it joins (checkout, install, no runner) told the run nothing.
  const watched = new Map<number, Map<number, WorkerSpawn>>()
  let watch: ReturnType<typeof setTimeout> | undefined
  let closed = false
  /** Settled as the run ends: no trigger is tried past it. */
  const over = Promise.withResolvers<void>()
  let warned = false
  const look = (ms: number): void => {
    watch = setTimeout(() => {
      void Promise.all(
        [...watched].map(async ([id, workers]) => {
          const jobs = await jobsOf(id).catch((err: unknown) => {
            const why = err instanceof Error ? err.message : String(err)
            if (!warned && !closed)
              ui.say('warn', `[vx] gitlab(): reading pipeline ${id}'s jobs failed: ${why}`)
            warned = true
            return undefined
          })
          for (const j of jobs ?? []) {
            // `vx-worker small: [2]`: a matrix job is named for its values.
            const slot = Number(/\[(?:.*, )?(\d+)\]$/.exec(j.name)?.[1])
            const a = workers.get(slot)
            if (closed || a === undefined || !ENDED.has(j.status)) continue
            workers.delete(slot)
            a.exited(
              `job ${printable(j.status)}${j.failure_reason ? ` (${printable(j.failure_reason)})` : ''}${j.web_url ? `: ${printable(j.web_url)}` : ''}`,
            )
          }
          if (workers.size === 0) watched.delete(id)
        }),
      ).then(() => {
        if (watched.size > 0 && !closed) look(Math.min(2 * ms, WATCH_MAX_MS))
        else watch = undefined
      })
    }, ms)
    watch.unref()
  }
  return {
    init: async (setup) => (await import('./init.js')).gitlabInit(options, setup),

    spawn(a) {
      let wave = waves.get(a.size)
      // Two workers in one slot would be one job: the second starts a wave of its own.
      if (wave === undefined || wave.workers.some((w) => slotOf(w) === slotOf(a))) {
        const workers: WorkerSpawn[] = []
        const sent = Promise.resolve().then(() => {
          if (waves.get(a.size) === mine) waves.delete(a.size)
          return trigger(workers, over.promise).then((id) => {
            if (id === undefined || closed) return
            watched.set(id, new Map(workers.map((w) => [slotOf(w), w])))
            if (watch === undefined) look(WATCH_FIRST_MS)
          })
        })
        const mine = { workers, sent }
        wave = mine
        waves.set(a.size, wave)
      }
      wave.workers.push(a)
      return wave.sent
    },

    workerId() {
      const slot = process.env['VX_DTE_SLOT']
      for (const pair of (process.env['VX_DTE_IDS'] ?? '').split(' ')) {
        const at = pair.indexOf('=')
        if (at > 0 && pair.slice(0, at) === slot) return pair.slice(at + 1)
      }
      return undefined
    },

    // Random: a pipeline id is guessable.
    runId() {
      return process.env['GITLAB_CI'] === 'true' && process.env['CI_JOB_TOKEN']
        ? crypto.randomUUID()
        : undefined
    },

    async close() {
      closed = true
      over.resolve()
      clearTimeout(watch)
    },
  }
}

interface GitlabJob {
  readonly name: string
  readonly status: string
  readonly failure_reason?: string | null
  readonly web_url?: string | null
}

const ENDED = new Set(['success', 'failed', 'canceled', 'skipped'])
/** A triggered pipeline's jobs are first read this soon, then twice as late each time, up to `WATCH_MAX_MS`. */
const WATCH_FIRST_MS = 2_000
const WATCH_MAX_MS = 30_000

/** Pipeline `id`'s jobs, by the run's own job token: a project may refuse it (`READ_JOBS`). */
async function jobsOf(id: number): Promise<GitlabJob[]> {
  const { CI_API_V4_URL: base, CI_PROJECT_ID: project, CI_JOB_TOKEN: token } = process.env
  const all: GitlabJob[] = []
  for (let page = 1; ; page++) {
    const res = await fetch(
      `${base}/projects/${project}/pipelines/${id}/jobs?per_page=100&page=${page}`,
      { headers: { 'JOB-TOKEN': token! }, signal: AbortSignal.timeout(10_000) },
    )
    if (!res.ok) throw new Error(`${res.status} ${printable((await res.text()).slice(0, 200))}`)
    const jobs = (await res.json()) as unknown
    if (!Array.isArray(jobs)) return all
    all.push(...jobs.filter((j): j is GitlabJob => typeof j?.name === 'string'))
    if (jobs.length < 100) return all
  }
}

/** One pipeline for a wave of one size's workers. */
async function trigger(
  workers: readonly WorkerSpawn[],
  over: Promise<void>,
): Promise<number | undefined> {
  const { CI_API_V4_URL: base, CI_PROJECT_ID: project, CI_JOB_TOKEN: token } = process.env
  if (!base || !project || !token) {
    const missing = Object.entries({
      CI_API_V4_URL: base,
      CI_JOB_TOKEN: token,
      CI_PROJECT_ID: project,
    }).flatMap(([k, v]) => (v ? [] : [k]))
    throw new Error(`gitlab(): not in a GitLab job (${missing.join(', ')})`)
  }
  const first = workers[0]!
  const slots = workers.map((w) => [slotOf(w), w.id] as const)
  // A merge request's pipeline is of its source branch; any other, of its
  // ref. Once a merged request's source branch is deleted mid-run
  // (GitLab's default), GitLab answers 400 "Reference not found": its
  // target's file then, as github() does; the workers check out the run's commit either way.
  const refs = [
    process.env['CI_MERGE_REQUEST_SOURCE_BRANCH_NAME'] || process.env['CI_COMMIT_REF_NAME']!,
    process.env['CI_MERGE_REQUEST_TARGET_BRANCH_NAME'],
  ]
  // A pipeline variable is readable by whoever sees the pipeline: a secret
  // the user set reaches the workers from the project's CI/CD variables.
  // The run's own secret dies with the run, so it rides along.
  const { VX_DTE_WORKER: _, VX_DTE_SECRET: secret, ...env } = first.env
  const vars: Record<string, string> = {
    ...env,
    ...(secret === undefined || process.env['VX_DTE_SECRET'] ? {} : { VX_DTE_SECRET: secret }),
    VX_DTE_SIZE: first.size,
    VX_DTE_SHA: first.head ?? first.commit,
    VX_DTE_PICK: `/^(${slots.map(([s]) => s).join('|')})$/`,
    VX_DTE_IDS: slots.map(([s, id]) => `${s}=${id}`).join(' '),
  }
  for (let i = 0; ; i++) {
    const form = new FormData()
    form.set('token', token)
    form.set('ref', refs[i]!)
    for (const [k, v] of Object.entries(vars)) form.set(`variables[${k}]`, v)
    const res = await sendAgain(
      () =>
        fetch(`${base}/projects/${project}/trigger/pipeline`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(10_000),
        }),
      over,
    )
    // The run ended meanwhile: it needs no worker.
    if (res === undefined) return undefined
    if (res.ok) {
      // quiet: an answer naming no pipeline leaves its jobs unwatched
      const said = (await res.json().catch(() => undefined)) as { id?: unknown } | null | undefined
      return typeof said?.id === 'number' ? said.id : undefined
    }
    const text = printable((await res.text()).slice(0, 200))
    if (res.status === 400 && text.includes('Reference not found') && refs[i + 1]) continue
    // GitLab.com's new projects let no one set pipeline variables (17.7),
    // and GitLab's words name no setting.
    const fix = text.includes('Insufficient permissions to set pipeline variables')
      ? ": the workers take the run's variables; in the project's Settings > CI/CD > Variables, let the vx job's role use pipeline variables"
      : ''
    throw new Error(
      `gitlab(): triggering ${workers.map((w) => w.id).join(', ')}: ${res.status} ${text}${fix}`,
    )
  }
}

/**
 * A worker's matrix slot: its number within its size, wrapped at `max`.
 * A lost worker's number is never reused, so numbers pass `max`; a wave's
 * are consecutive and at most `max`, so its slots differ.
 */
function slotOf(w: WorkerSpawn): number {
  const n = Number(w.id.slice(w.id.lastIndexOf('#') + 1))
  return ((n - 1) % w.max) + 1
}
