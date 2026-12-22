// History-based scheduling as a plugin: order ready tasks by their expected
// REMAINING critical-path duration (own p50 + the longest chain of
// dependents), learned from the local run history. Its own package, so only
// a workspace that declares it pays for the history read.
//
// Cache hits are NOT modelled as zero-cost: predicting cache state needs
// the key and a probe, which the scheduler handles at run time (a confirmed
// hit is backfill, never a critical-path task). The estimate here is "what
// if everything ran", which is exactly the case where order matters.

import {
  currentBranch,
  definePlugin,
  type LocalHistory,
  localHistory,
  machineMemoryBytes,
  Cache,
  type HistoryTable,
  type TaskNode,
  type TaskResources,
  type VxPlugin,
  loadResolvedProjects,
  criticalPath,
  taskDefinitions,
  UserError,
  refuseUnknownOptions,
  ui,
  type PluginOptionKinds,
} from '@vzn/vx'
import type { AdmitContext, CommandContext } from '@vzn/vx'
import path from 'node:path'
import type { HistoryRow } from './history-view.js'
import { type Budgets, Packing, type ResourceEstimate } from './packing.js'
import type { HistoryServer, Named, ServerOutcome, ServerTiming } from './history-server.js'

export { admits, type Budgets, type ResourceEstimate } from './packing.js'

export interface VxHistoryOptions {
  /** How many recent invocations to learn from. Default 20. */
  readonly window?: number
  /**
   * Pack tasks by what their last `window` executions actually used
   * (`admit` stage): a task's reservation is the largest peak RSS seen
   * times `headroom`, rounded up to 64 MB. Cores are never learned (see
   * `resourceEstimates`), only declared in `reservations`. A task is
   * admitted while the reservations of everything running beside it fit
   * the budgets, and a task over a whole budget runs alone. A task with no execution in the window
   * reserves nothing and runs freely. `false` turns packing off.
   * Default `{ headroom: 1.25 }`.
   */
  readonly resources?: false | { readonly headroom?: number }
  /**
   * Memory budget in megabytes the reservations pack against. Default:
   * what this process may use — the machine's total, capped by the
   * cgroup limit a container runs under (`os.totalmem()` alone reports
   * the HOST's RAM there). Pass it to budget below either.
   */
  readonly memory?: number
  /**
   * Reservations declared by hand (task id → cores, megabytes) for the
   * task history cannot size: a first run, or a task whose peak the
   * runner cannot see. A declared axis wins over the learned one; an axis
   * left out keeps it.
   */
  readonly reservations?: Readonly<Record<string, ResourceEstimate>>
  /**
   * Durations (task id → ms) to assume for tasks the history has not seen
   * yet. A fresh CI runner has no history at all, and there the baseline
   * order starts a long leaf task last — the one place the scheduler's
   * structural tie-break is worst. A recorded p50 always wins over an
   * assumption, and assumptions never feed the workspace median: they are
   * a hint for the cold run, not evidence.
   */
  readonly assume?: Readonly<Record<string, number>>
  /**
   * A timings file, from the workspace root, that carries the learned
   * durations between machines: read before ordering, rewritten after the
   * run with each task's p50 (task id → ms), so CI caches one file. A
   * recorded p50 here wins over it, and it wins over `assume`; like
   * `assume`, it never feeds the workspace median.
   */
  readonly file?: string
  /**
   * A vx-history server's https URL (`@vzn/vx-history-server`; http only to
   * this machine), or `VX_HISTORY_URL`. On a CI job with a token (GitHub's
   * OIDC, or GitLab's
   * `VX_HISTORY_TOKEN`) each run asks it for its tasks' numbers, without
   * waiting, and sends its own timings once at its end.
   */
  readonly url?: string
  /**
   * Headers every request to `url` carries, for a proxy in front of it (`{
   * 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID }`, an Access
   * service token). An unset value is left out; `authorization` stays the CI
   * token's.
   */
  readonly headers?: Record<string, string | undefined>
  /**
   * The CI issuer whose tokens `url` takes, as they name it
   * (`https://token.actions.githubusercontent.com`), and the repository at it,
   * `org/name`: required with a server. The run's query names them (the user
   * names them, nothing guesses).
   */
  readonly issuer?: string
  readonly repository?: string
  /** One request to `url`'s deadline, in ms. Default 10 000: a run never waits on history longer. */
  readonly timeoutMs?: number
  /** Tries after the first for a request that failed with a 5xx or a 429, 1 s, 2 s, … apart. Default 2. */
  readonly retries?: number
}

// The provider's own default (50) serves `--dry` predictions; an ordering
// hint needs less and reads a 2.5× smaller slice of the run history.
const DEFAULT_WINDOW = 20

/** The longest ref a history server takes in a query (its PROTOCOL.md). */
const REF_MAX = 512

// Each option is read in ONE place that a run's hooks and `vx history` share:
// two copies of each let either drift unseen.
const windowOf = (options: VxHistoryOptions): number =>
  usable(options.window, true) ? options.window : DEFAULT_WINDOW

/**
 * A number option's value when it is one: finite and above zero (a whole number
 * where `integer`). `memory: Number(process.env.X)` with X unset is NaN, and
 * against a NaN budget no reservation ever fits, so every task that reserved
 * memory waited for an idle machine: the run went serial and said nothing. A
 * NaN `headroom` dropped every learned reservation. Each bad value is the
 * default instead, named by `numberWarnings`, as `assume` does.
 */
function usable(v: unknown, integer = false): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && (!integer || Number.isInteger(v))
}

/** One warning naming every number option that is not one, and the default it runs on. */
function numberWarnings(options: VxHistoryOptions, warn: (m: string) => void): void {
  const bad: string[] = []
  const check = (name: string, v: unknown, fallback: string, integer = false): void => {
    if (v !== undefined && !usable(v, integer)) {
      bad.push(
        `${name} ${typeof v === 'number' ? String(v) : JSON.stringify(v)} (using ${fallback})`,
      )
    }
  }
  check('window', options.window, String(DEFAULT_WINDOW), true)
  check('memory', options.memory, 'what this process may use')
  if (options.resources !== false && options.resources !== undefined) {
    check('resources.headroom', options.resources.headroom, String(DEFAULT_HEADROOM))
  }
  for (const [id, r] of Object.entries(options.reservations ?? {})) {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) {
      bad.push(
        `reservations[${JSON.stringify(id)}] ${JSON.stringify(r) ?? String(r)} (using what history learned; must be { cpus?, memory? })`,
      )
      continue
    }
    for (const axis of ['cpus', 'memory'] as const) {
      const v = r[axis]
      if (v !== 0) check(`reservations[${JSON.stringify(id)}].${axis}`, v, 'what history learned')
    }
  }
  if (bad.length > 0) {
    warn(`[vx] vx-history: ignores ${bad.join(', ')} — each must be a finite number above 0`)
  }
}

/** One warning naming the ids `reservations` and `assume` declare for no task: a renamed task lost its reservation unsaid. */
function unknownIds(
  options: VxHistoryOptions,
  ids: ReadonlySet<string>,
  warn: (m: string) => void,
): void {
  const of = (name: 'reservations' | 'assume'): string[] =>
    Object.keys(options[name] ?? {}).flatMap((id) =>
      ids.has(id) ? [] : [`${name}[${JSON.stringify(id)}]`],
    )
  const unknown = [...of('reservations'), ...of('assume')]
  if (unknown.length > 0)
    warn(`[vx] vx-history: no task with a command is named by ${unknown.join(', ')}`)
}

/**
 * The declared reservations, each axis only where it is a number above 0,
 * or 0: a declared nothing, over what history learned. A NaN
 * (`Number(process.env.X)`, X unset) held a task alone and every
 * reserving task beside it waited — the NaN summed into what runs — so the
 * run went serial and said nothing. A bad axis is not
 * declared, named by `numberWarnings`.
 */
function declaredOf(
  options: VxHistoryOptions,
): Readonly<Record<string, ResourceEstimate>> | undefined {
  if (options.reservations === undefined) return undefined
  const out: Record<string, ResourceEstimate> = {}
  for (const [id, r] of Object.entries(options.reservations)) {
    const e: { cpus?: number; memory?: number } = {}
    if (r?.cpus === 0 || usable(r?.cpus)) e.cpus = r.cpus
    if (r?.memory === 0 || usable(r?.memory)) e.memory = r.memory
    out[id] = e
  }
  return out
}

const headroomOf = (options: VxHistoryOptions): number => {
  const h = options.resources === false ? undefined : options.resources?.headroom
  return usable(h) ? h : DEFAULT_HEADROOM
}

// The file takes each task's p50 alone (`durationsFor`): `resourcesFor`'s
// grouped reads of the window were 40 of its 55 ms at 8,002 tasks.
const readDurations = (
  cache: Cache,
  ids: readonly string[],
  options: VxHistoryOptions,
  branch: string | null,
  defs: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, number>> =>
  localHistory(cache, { recent: windowOf(options), branch, defs }).durationsFor(ids)

/** What each task reserves: learned from the history unless `resources: false`, a declared reservation over either. */
const reservationsFor = (
  ids: Iterable<string>,
  table: ReadonlyMap<string, TaskResources>,
  options: VxHistoryOptions,
): ReadonlyMap<string, ResourceEstimate> =>
  withDeclared(
    options.resources !== false ? estimatesFor(ids, table, headroomOf(options)) : new Map(),
    declaredOf(options),
  )

const memoryBudgetMb = (options: VxHistoryOptions): number =>
  usable(options.memory) ? options.memory : Math.floor(machineMemoryBytes() / MB)

/**
 * The `assume` durations that are numbers from 0 to 2^53−1: a larger one summed
 * along a chain to Infinity, which core refuses too. A NaN
 * (`Number(process.env.X)` with X unset) became a NaN weight and a string (an
 * untyped `.mjs` config) string weights, and core refused both as a UserError:
 * an ordering hint failed the run. The rest are dropped by name, as a broken
 * history read costs only the ordering.
 */
function assumptions(
  options: VxHistoryOptions,
  warn: (m: string) => void,
): Readonly<Record<string, number>> {
  const ok: Record<string, number> = {}
  const bad: string[] = []
  for (const [id, ms] of Object.entries(options.assume ?? {})) {
    if (isDuration(ms)) ok[id] = ms
    else bad.push(id)
  }
  if (bad.length > 0) {
    warn(
      `[vx] vx-history: assume ignores ${bad.map((id) => JSON.stringify(id)).join(', ')} — each must be a number of ms from 0 to 2^53−1`,
    )
  }
  return ok
}

/**
 * A duration a task can take, in ms. A chain's weight is its durations
 * summed, and two `1e308`s (a timings file a CI cache handed over, or
 * `assume`) summed to Infinity, which core refuses: the run failed in
 * `schedule`. Under 2^53 ms each, any chain's sum stays finite.
 */
const isDuration = (ms: unknown): ms is number =>
  typeof ms === 'number' && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER

/** Each option `VxHistoryOptions` names, with its kind: derived from the type, so the two cannot drift. */
const VX_HISTORY_KEYS: PluginOptionKinds<VxHistoryOptions> = {
  window: 'number',
  resources: 'any',
  memory: 'number',
  reservations: 'object',
  assume: 'object',
  file: 'string',
  url: 'string',
  headers: 'object',
  issuer: 'string',
  repository: 'string',
  timeoutMs: 'number',
  retries: 'number',
}

/** `vxHistory({ issuer, repository })`, checked; the server's requests name them. */
function namedOf(issuer: unknown, repository: unknown): Named {
  if (typeof issuer !== 'string' || !/^https?:\/\/\S+$/.test(issuer))
    throw new UserError(
      `vxHistory(): issuer must be the CI issuer's URL (https://token.actions.githubusercontent.com), got ${String(issuer)}`,
    )
  if (typeof repository !== 'string' || !/^[^/\s]+(\/[^/\s]+)+$/.test(repository))
    throw new UserError(`vxHistory(): repository must be org/name, got ${String(repository)}`)
  return { issuer: issuer.replace(/\/$/, ''), repository: repository.toLowerCase() }
}

/** `url` as a refusal may print it: a `user:pass@` would reach the CI log. */
function shown(url: string): string {
  // A url no parser reads (a password with `/`, `?` or `#` unescaped) ends
  // its userinfo at the last `@`: cut at the first, the rest was printed.
  if (URL.parse(url) === null) return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/is, '$1***@')
  // `u:123/ss@host` parses, its password read as a port and a path, and
  // was printed whole; a path `@` with no port before it is kept.
  return url
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1***@')
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*:\d+\/[^?#]*@/i, '$1***@')
}

/**
 * https, or http to this machine: every request carries the CI token, and
 * http:// to another host sent it in clear.
 */
function secure(url: string): boolean {
  // Parsed as the request will be: a scheme in any case, no url it cannot carry.
  const u = URL.parse(url)
  if (u === null || u.host === '') return false
  if (u.protocol === 'https:') return true
  if (u.protocol !== 'http:') return false
  return u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === 'localhost'
}

/** `VX_HISTORY_URL` under the option, trailing slashes dropped; undefined when neither names one. */
function serverUrlOf(
  option: string | undefined,
  env: Record<string, string | undefined> = Bun.env,
): string | undefined {
  const given = option ?? env['VX_HISTORY_URL']
  if (given === undefined || given === '') return undefined
  // Named as the workspace set it: a bad VX_HISTORY_URL was refused as `url`.
  const from = option === undefined ? 'VX_HISTORY_URL' : 'url'
  // A trailing blank kept the slash before it: each route went to `…/ /v1/…`.
  if (given.trim() !== given)
    throw new UserError(
      `vxHistory(): ${from} has blanks around it: ${JSON.stringify(shown(given))}`,
    )
  const url = given.replace(/\/+$/, '')
  if (!secure(url))
    throw new UserError(
      `vxHistory(): ${from} must be https (http only to 127.0.0.1, ::1 or localhost), got ${shown(url)}`,
    )
  // Each route is appended to the url: past a `?` or `#` it was query or
  // fragment, and every request asked the server's root.
  if (/[?#]/.test(url))
    throw new UserError(
      `vxHistory(): ${from} takes no ?query or #fragment: each route is appended to it, got ${shown(url)}`,
    )
  // Each route is the server's /v1/…: one that names /v1 asked /v1/v1/…, and every answer was a 404.
  if (url.endsWith('/v1'))
    throw new UserError(
      `vxHistory(): ${from} is the server's base, without /v1: ${shown(url.slice(0, -3))}`,
    )
  return url
}

/**
 * The names a request sets itself: one of them in `headers`, in another
 * case, was joined to the request's own value, and the server refused it.
 */
const WIRE_HEADERS = new Set(['authorization', 'content-type', 'content-length'])

/** `vxHistory({ headers })` with unset values left out; a name or value no header can carry, or `authorization`, refused, never printing a value. */
function proxyHeaders(
  headers: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || WIRE_HEADERS.has(name.toLowerCase()))
      throw new UserError(`vxHistory() option "headers" cannot set "${name}"`)
    if (typeof value !== 'string' || /[\r\n\0]/.test(value))
      throw new UserError(
        `vxHistory() option "headers.${name}" must be one line of text (its value is not printed)`,
      )
    out[name] = value
  }
  return out
}

/** `timeoutMs` and `retries`, checked: a NaN or zero deadline aborted every request as it began, one over 2³¹−1 ran after 1 ms. */
function limitsOf(options: VxHistoryOptions): { timeoutMs?: number; retries?: number } {
  const { timeoutMs, retries } = options
  if (
    timeoutMs !== undefined &&
    !(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1)
  )
    throw new UserError(
      `vxHistory() option "timeoutMs" must be a whole number of ms from 1 to ${2 ** 31 - 1}, got ${timeoutMs}`,
    )
  if (retries !== undefined && !(Number.isInteger(retries) && retries >= 0 && retries <= 10))
    throw new UserError(
      `vxHistory() option "retries" must be a whole number from 0 to 10, got ${retries}`,
    )
  return {
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(retries !== undefined && { retries }),
  }
}

export function vxHistory(options: VxHistoryOptions = {}): VxPlugin {
  refuseUnknownOptions('vxHistory()', options, VX_HISTORY_KEYS)
  const named =
    options.url === undefined && options.issuer === undefined && options.repository === undefined
      ? undefined
      : namedOf(options.issuer, options.repository)
  // At the call: refused once a server was named, a laptop passed what
  // failed the first CI run.
  const headers = proxyHeaders(options.headers)
  const limits = limitsOf(options)
  // `'any'` above lets `null` through, and every run then failed in
  // `schedule` reading `null.headroom`.
  const { resources } = options
  if (
    resources !== undefined &&
    resources !== false &&
    (resources === null || typeof resources !== 'object' || Array.isArray(resources))
  ) {
    throw new UserError(
      `vxHistory() option "resources" must be false or an object, got ${typeof resources === 'number' ? String(resources) : (JSON.stringify(resources) ?? String(resources))}`,
    )
  }
  // A misspelt key inside was read as unset, unsaid. Values stay `any`:
  // a bad number warns per run (`numberWarnings`), as at the top level.
  if (resources !== undefined && resources !== false) {
    refuseUnknownOptions('vxHistory() option "resources"', resources, { headroom: 'any' })
  }
  for (const [id, r] of Object.entries(options.reservations ?? {})) {
    if (r !== null && typeof r === 'object' && !Array.isArray(r)) {
      refuseUnknownOptions(`vxHistory() option "reservations[${JSON.stringify(id)}]"`, r, {
        cpus: 'any',
        memory: 'any',
      })
    }
  }
  // Checked here, not in a run's `setup`: `vx show` and a `--dry` plan
  // took a url no request can carry, and every run failed on it.
  if (options.url !== undefined) serverUrlOf(options.url)
  // `''` resolved to the workspace root: each run warned it could not read
  // a directory and failed in teardown renaming its timings over it.
  if (options.file !== undefined && options.file.trim() === '') {
    throw new UserError(
      `vxHistory() option "file" must be a path, got ${JSON.stringify(options.file)}`,
    )
  }
  // `~/t.json` and `$RUNNER_TEMP/t.json` named folders called `~` and
  // `$RUNNER_TEMP` at the workspace root: nothing expands either.
  const start =
    options.file === undefined ? undefined : /^(~[^/]*|\$\{?\w+\}?)(?:\/|$)/.exec(options.file)?.[1]
  if (start !== undefined) {
    throw new UserError(
      `vxHistory() option "file" ${JSON.stringify(options.file)} starts at ${JSON.stringify(start)}, which vx does not expand — ` +
        'write a path from the workspace root, or build an absolute one in the config',
    )
  }
  const hooks: Parameters<typeof definePlugin>[1] = {
    commands: {
      history: {
        description:
          'What vx-history learned per task (p50, peak RSS, CPU parallelism) and the reservation it packs.',
        run: (argv, ctx) => historyCmd(argv, ctx, options),
      },
    },
    // Core calls it once per run, so the history is read once per run, and
    // a second run in the same process (`vx watch`) reads its own.
    async schedule(nodes, ctx) {
      numberWarnings(options, ctx.warn)
      const file =
        options.file === undefined ? undefined : path.resolve(ctx.workspaceRoot, options.file)
      // Loaded with the option: every run evaluates the workspace config.
      const carried =
        file === undefined
          ? {}
          : ((await import('./timings-file.js')).readTimings(file, ctx.warn) ?? {})
      const defs = taskDefinitions(nodes.values())
      if (file !== undefined)
        scheduled = {
          file,
          carried,
          cache: ctx.localCache,
          ids: [...nodes.keys()],
          branch: ctx.branch,
          defs,
        }
      // Only a task that runs a command has a timing: a group asked for
      // read as a task with no history on this branch, so every run
      // tried a default-branch import (and paid a query per group).
      const ids: string[] = []
      for (const n of nodes.values()) if (n.config.exec?.command !== undefined) ids.push(n.id)
      // What other plugins measure (a worker's warm-up) is timed as a task
      // is: fetched and imported with the tasks, never ordered.
      // A core before measures (the perf bench's base arm runs this
      // plugin's source) hands none.
      const measures: ReadonlyMap<string, string> =
        (ctx as Partial<typeof ctx>).measures ?? new Map()
      const timed = measures.size === 0 ? ids : [...ids, ...measures.keys()]
      const timedDefs = measures.size === 0 ? defs : new Map([...defs, ...measures])
      let table: ReadonlyMap<string, TaskResources>
      let provider: LocalHistory
      try {
        provider = localHistory(ctx.localCache, {
          recent: windowOf(options),
          branch: ctx.branch,
          defs,
        })
        table = await provider.resourcesFor(ids)
      } catch (err) {
        // Failing open: a broken history read costs the ordering and the
        // learned reservations, never the run.
        ctx.warn(
          `[vx] vx-history: ordering falls back to the baseline: ${err instanceof Error ? err.message : String(err)}`,
        )
        return undefined
      }
      packing.reservations = reservationsFor(nodes.keys(), table, options)
      // Once a run: the server's numbers order it a second time.
      const assumed = { ...assumptions(options, ctx.warn), ...carried }
      const all = [...nodes.values()]
      const order = (t: ReadonlyMap<string, TaskResources>): ReadonlyMap<string, number> => {
        const chains = criticalPath(all, t, assumed)
        packing.order(all, chains)
        return chains
      }
      // With a history server, its numbers re-rank what has not started
      // when they land; the run never waits on them.
      remote ??= await serverOf(ctx.warn)
      // The run's refs, as a remote cache reads them: its branch, the
      // branch it merges into, the default branch (`baseBranch`). `main`
      // was assumed, so a `master` or `baseBranch: 'trunk'` repository
      // read no trunk's numbers; a run with none asks nothing.
      // A ref the server cannot name was a 400 for the whole query, and
      // the run read no ref's numbers, its base branch's too.
      const refs = [...new Set(ctx.refs)].filter((ref) => {
        if (ref.length <= REF_MAX) return true
        ctx.warn(
          `[vx] vx-history: ${ref} is ${ref.length} characters, over the ${REF_MAX} a history server takes: the run does not read it`,
        )
        return false
      })
      if (remote !== undefined && refs.length > 0) {
        const server = remote
        let late = false
        stopImport = () => (late = true)
        let abandoned = false
        const weights = (async () => {
          const hashes = [...new Set(timed.flatMap((id) => timedDefs.get(id) ?? []))]
          const { timings: got, flaky } = await server.query(refs, hashes)
          if (flaky.size > 0 && !late) ctx.flaky(ids.filter((id) => flaky.has(defs.get(id) ?? '')))
          const timings = new Map<string, number>()
          const needs = new Map<string, TaskResources>()
          for (const id of timed) {
            const t = got.get(timedDefs.get(id) ?? '')
            if (t === undefined) continue
            timings.set(id, t.durationMs)
            needs.set(id, {
              p50DurationMs: t.durationMs,
              ...(t.cores === undefined ? {} : { maxCpuParallelism: t.cores }),
              ...(t.rssBytes === undefined ? {} : { maxPeakRssBytes: t.rssBytes }),
              ...(t.slowMs === undefined ? {} : { slowDurationMs: t.slowMs }),
            })
          }
          // A run that ended first writes nothing: its cache is closing.
          if (timings.size === 0 || late) return undefined
          const sha = `vx-history-server:${Bun.hash(JSON.stringify([...got])).toString(16)}`
          if (!provider.hasImported(sha)) provider.importTimings(sha, timings, needs, timedDefs)
          const fresh = await provider.resourcesFor(ids)
          packing.reservations = reservationsFor(nodes.keys(), fresh, options)
          return order(fresh)
        })().catch((err: unknown) => {
          // Said after the run too, while teardown waits for it: a
          // never-fail plugin still warns. Past that wait, teardown said it.
          if (!abandoned)
            ctx.warn(
              `[vx] vx-history: the timings of the history server at ${shown(server.url)} were not applied: ${err instanceof Error ? err.message : String(err)}`,
            )
          return undefined
        })
        querying = {
          settled: weights.then(() => true as const),
          abandon: () => {
            abandoned = true
            ctx.warn(
              `[vx] vx-history: the timings of the history server at ${shown(server.url)} were not applied: no answer in the ${UPLOAD_WAIT_MS} ms a teardown waits`,
            )
          },
        }
        ctx.refine(weights)
      }
      return order(table)
    },
  }
  // The run's history server, when one is named and the job has a token.
  let remote: HistoryServer | undefined
  // Loaded only when a server is named: every run evaluates the config.
  let envRefused = false
  const serverOf = async (warn: (m: string) => void): Promise<HistoryServer | undefined> => {
    if ((options.url ?? Bun.env['VX_HISTORY_URL'] ?? '') === '') return undefined
    // VX_HISTORY_URL alone: the workspace names no repository to ask for,
    // so the URL is never read; parsed first, a malformed one failed the run.
    if (named === undefined || envRefused) return undefined
    let url: string | undefined
    try {
      url = serverUrlOf(options.url)
    } catch (err) {
      // The option was checked with the config; a job's VX_HISTORY_URL is
      // reporting, and reporting never fails a run (M 12-16).
      if (options.url !== undefined) throw err
      envRefused = true
      warn(
        `[vx] vx-history: ${(err as Error).message.replace(/^vxHistory\(\): /, '')} — the history server is not used`,
      )
      return undefined
    }
    if (url === undefined) return undefined
    const m = await import('./history-server.js')
    return new m.HistoryServer(url, named, Bun.env, fetch, headers, Bun.sleep, limits)
  }
  // What the run sends the history server, by task definition.
  let reported: Live | undefined
  // Stops the server's answer from landing once the run is over: no row
  // lands after the cache closes.
  let stopImport: (() => void) | undefined
  // The run's query, settled or not: teardown waits for it within its bound.
  let querying: { settled: Promise<true>; abandon: () => void } | undefined
  // The timings file is written for a run only: `schedule` also orders a
  // `--dry` plan, which has no `setup` and records nothing.
  let scheduled:
    | {
        file: string
        carried: Readonly<Record<string, number>>
        cache: Cache
        ids: string[]
        branch: string | null
        defs: ReadonlyMap<string, string>
      }
    | undefined
  // The run's side of the file, from `setup`: the tasks it decided, and
  // what reads the history when core asked no `schedule` (every task a
  // confirmed local hit), so a missing file is written then too.
  let fileRun:
    | {
        file: string
        root: string
        warn: (m: string) => void
        cacheDir: string
        branch: string | null
        nodes: Map<string, TaskNode>
        ran: boolean
      }
    | undefined
  hooks.setup = async (ctx) => {
    packing.begin()
    if (hooks.admit !== undefined)
      // A server a remote worker starts, or one that has exited, holds no memory here.
      ctx.on('onTaskComplete', (node, o) =>
        packing.finished(
          node,
          o.status === 'success' && o.placement?.carried !== true && o.serverExit === undefined,
        ),
      )
    remote ??= await serverOf(ctx.warn)
    // Off CI a run only reads, whatever token its shell holds: a copied
    // one wrote that machine's timings into CI's ref.
    if (remote?.writes === true && ctx.ci) {
      const { timingOf: timing, outcomeOf } = await import('./history-server.js')
      // Only the run that ran the tasks hears them: under DTE, the
      // orchestrator, with each worker's measurements. Sent while the run
      // goes, so the server knows a long run's tasks before it ends.
      const sent = (reported = new Live(remote, ctx.warn))
      ctx.on('onTaskComplete', (node, outcome) => {
        // A persistent task's time is to ready, which local history keeps no row of.
        if (node.config.exec?.command === undefined || node.config.exec.persistent !== undefined)
          return
        const def = taskDefinitions([node]).get(node.id)
        if (def === undefined) return
        // `vx test -- one.test.ts` times a sliver of the task, as core's own history has it.
        const partial = ctx.forwardsArgs && node.requested
        sent.task(def, partial ? undefined : timing(outcome), outcomeOf(outcome, def))
      })
      // A plugin's measure goes up as a task's timing: the run's last of each.
      try {
        ctx.on('onMeasure', (m) => {
          sent.measure(m.def, {
            durationMs: Math.round(m.durationMs),
            ...(m.cores === undefined ? {} : { cores: m.cores }),
          })
        })
        // quiet: a core before measures (the perf bench's base arm) has no such hook
      } catch {}
      // Every outcome is known here, and core's own end of run (history
      // rows, cache uploads, telemetry) is still ahead: the remainder is
      // sent from here, and teardown waits for it within its bound.
      ctx.on('onRunEnd', () => {
        if (reported === sent) void sent.end()
      })
    } else if (remote !== undefined) {
      if (ctx.ci)
        ctx.warn(
          Bun.env['GITHUB_ACTIONS'] === 'true'
            ? '[vx] vx-history: this job gets no OIDC token for the history server (give it `permissions: id-token: write`): it reads only'
            : '[vx] vx-history: no CI token for the history server (name an id_tokens entry VX_HISTORY_TOKEN): it reads only',
        )
    } else if (!envRefused && (options.url ?? Bun.env['VX_HISTORY_URL'] ?? '') !== '') {
      ctx.warn(
        '[vx] vx-history: VX_HISTORY_URL names a server, but vxHistory() names no issuer and repository: the server is not asked',
      )
    }
    if (options.file === undefined) return
    const run: NonNullable<typeof fileRun> = {
      file: path.resolve(ctx.workspaceRoot, options.file),
      root: ctx.workspaceRoot,
      warn: ctx.warn,
      cacheDir: ctx.cacheDir,
      branch: ctx.branch,
      nodes: new Map(),
      ran: false,
    }
    fileRun = run
    ctx.on('onTaskComplete', (node, outcome) => {
      // A group runs nothing and is never timed: counting it rewrote the
      // file on every all-cached run that went through one.
      if (node.config.exec?.command === undefined) return
      run.nodes.set(node.id, node)
      if (outcome.status === 'success') run.ran = true
    })
  }
  // After the run's history is recorded and before its cache closes.
  hooks.teardown = async () => {
    stopImport?.()
    stopImport = undefined
    // Waited beside the file and the upload, under the same bound.
    const query = querying
    querying = undefined
    const queryWait = query === undefined ? undefined : waitFor(UPLOAD_WAIT_MS)
    const queried =
      query === undefined
        ? undefined
        : Promise.race([query.settled, queryWait!.done.then(() => false as const)])
    const server = remote
    const sent = reported
    remote = undefined
    reported = undefined
    // Counted from here: the file's write below shares the bound.
    const waited = server !== undefined && sent !== undefined ? waitFor(UPLOAD_WAIT_MS) : undefined
    const sched = scheduled
    const done = fileRun
    scheduled = undefined
    fileRun = undefined
    // The file first: core bounds a teardown (3 s), and an upload ahead of
    // it held the write hostage to the server's network. A failed write
    // still sends.
    try {
      if (done !== undefined && done.nodes.size > 0) {
        const timings = await import('./timings-file.js')
        // With no `schedule`, the file is first read here, and its fault said here.
        let now = sched === undefined ? timings.readTimings(done.file, done.warn) : undefined
        const carried = sched?.carried ?? now ?? {}
        // A run that executed nothing and restored only tasks the file already
        // times leaves it as it was: an all-cached CI run re-reads no history.
        if (done.ran || [...done.nodes.keys()].some((id) => !(id in carried))) {
          // Over the file as it is now: a time another writer (a run in another
          // worktree sharing it) put there since `schedule` read it is kept. Its
          // fault, if any, was said when the run read it.
          if (sched !== undefined) now = timings.readTimings(done.file, () => {})
          // Not a timings file (a mistyped `file`): never written over.
          if (now !== undefined) {
            // Asked now, answered beside the read and the write.
            const ignored = timings.askIgnored(done.file, done.root)
            const cache = sched?.cache ?? new Cache(done.cacheDir)
            let table: ReadonlyMap<string, number>
            try {
              table = await readDurations(
                cache,
                sched?.ids ?? [...done.nodes.keys()],
                options,
                sched?.branch ?? done.branch,
                sched?.defs ?? taskDefinitions(done.nodes.values()),
              )
            } finally {
              if (sched === undefined) cache.close()
            }
            let written = true
            try {
              timings.writeTimings(done.file, { ...carried, ...now }, table)
            } catch (err) {
              // Only the file is lost: said as the read is, not as a plugin failure.
              written = false
              done.warn(
                `[vx] vx-history: timings file ${done.file} not written: ${err instanceof Error ? err.message : String(err)}`,
              )
            }
            if (written) await timings.warnUnignored(done.file, done.root, done.warn, ignored)
          }
        }
      }
    } finally {
      if (server !== undefined && sent !== undefined && waited !== undefined) {
        const late = await Promise.race([sent.end().then(() => false), waited.done])
        waited.cancel()
        if (late) {
          const n = sent.unsent()
          const status = sent.answered
          sent.stop.abort()
          sent.warn(
            `[vx] vx-history: the timings of ${n} task${n === 1 ? '' : 's'} were not sent to the history server at ${shown(server.url)}: ${status === undefined ? `no answer in the ${UPLOAD_WAIT_MS} ms a teardown waits` : `it answered HTTP ${status}, and the ${UPLOAD_WAIT_MS} ms a teardown waits ran out before it was asked again`}`,
          )
        }
      }
      if ((await queried) === false) query!.abandon()
      queryWait?.cancel()
    }
  }
  // What the run's tasks reserve, learned in `schedule` (one history read
  // serves both) and declared in the options; asked at every dispatch.
  const packing = new Packing(new Map(Object.entries(declaredOf(options) ?? {})))
  if (options.resources !== false || options.reservations !== undefined) {
    // Read on the first admit: every config evaluation runs this factory,
    // and the default budget is cgroup reads on Linux.
    let budgets: Budgets | undefined
    let asked: AdmitContext | undefined
    let running: readonly string[] = []
    hooks.admit = (task, ctx) => {
      // Core hands one context for as long as the same tasks run.
      if (ctx !== asked) {
        asked = ctx
        running = ctx.running.map((r) => r.id)
      }
      if (budgets?.cpus !== ctx.concurrency)
        budgets = { cpus: ctx.concurrency, memory: budgets?.memory ?? memoryBudgetMb(options) }
      return packing.admit(task.id, running, budgets)
    }
  }
  return definePlugin(import.meta, hooks)
}

/** Tasks sent in one upload while the run goes, at most. */
const FLUSH_TASKS = 50
/** How long a finished task waits to be sent while the run goes, at most. */
const FLUSH_MS = 10_000

/**
 * How long a teardown waits for the upload: under core's bound on one
 * teardown (3 s, `teardownTimeoutMs`), so a dropped upload is said here,
 * with what it dropped, and not as core's line that names no cause.
 */
const UPLOAD_WAIT_MS = 2_000

/**
 * A run's timings and outcomes on their way to the server: each task's
 * once, in uploads of up to `FLUSH_TASKS` or `FLUSH_MS` apart while the
 * run goes, one at a time; measures, which a run refines to its end, and
 * the rest, at its end. The server folds every report it gets: a task sent
 * twice in one run would move its row twice.
 */
class Live {
  readonly stop = new AbortController()
  /** The status the latest try answered; undefined while it waits for one. */
  answered: number | undefined
  private timings = new Map<string, ServerTiming>()
  private outcomes = new Map<string, ServerOutcome>()
  private readonly measures = new Map<string, ServerTiming>()
  private sending = 0
  private chain: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  // A batch is queued and has not taken its tasks yet: one is enough.
  private waiting = false
  // A failed upload waits for the run's end, which says it once.
  private held = false
  private ended: Promise<void> | undefined

  constructor(
    private readonly server: HistoryServer,
    readonly warn: (m: string) => void,
  ) {}

  task(def: string, t: ServerTiming | undefined, o: ServerOutcome | undefined): void {
    if (this.ended !== undefined) return
    if (t !== undefined) this.timings.set(def, t)
    if (o !== undefined) this.outcomes.set(`${o.hash}\0${o.key}`, o)
    if (this.held) return
    if (Math.max(this.timings.size, this.outcomes.size) >= FLUSH_TASKS) void this.flush()
    else if (this.timer === undefined) {
      this.timer = setTimeout(() => void this.flush(), FLUSH_MS)
      // A run that never ends its uploads is not held open by one.
      this.timer.unref()
    }
  }

  measure(def: string, t: ServerTiming): void {
    if (this.ended === undefined) this.measures.set(def, t)
  }

  /** Timings not yet taken by the server. */
  unsent(): number {
    return this.timings.size + this.measures.size + this.sending
  }

  /** The rest, sent once; settles when every upload has, never rejects. */
  end(): Promise<void> {
    if (this.ended === undefined) {
      for (const [def, t] of this.measures) this.timings.set(def, t)
      this.measures.clear()
      this.ended = this.flush(true)
    }
    return this.ended
  }

  private flush(last = false): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.waiting && !last) return this.chain
    this.waiting = true
    // Taken when its turn comes: a batch before it that failed is back in.
    this.chain = this.chain.then(async () => {
      this.waiting = false
      // After a failure, the rest waits for the last upload.
      if (this.held && !last) return
      const timings = this.timings
      const outcomes = this.outcomes
      if (timings.size === 0 && outcomes.size === 0) return
      this.timings = new Map()
      this.outcomes = new Map()
      this.sending += timings.size
      try {
        await this.server.upload(
          timings,
          this.stop.signal,
          [...outcomes.values()],
          (s) => {
            this.answered = s
          },
          // A part the server folded is not held: sent again, its rows
          // would move twice.
          (hashes, sent) => {
            for (const h of hashes) if (timings.delete(h)) this.sending--
            for (const o of sent) outcomes.delete(`${o.hash}\0${o.key}`)
          },
        )
      } catch (err) {
        // Abandoned by teardown, which says so itself.
        if (this.stop.signal.aborted) return
        // A refused token turns the server off: the last upload would
        // send nothing, and the timings were lost unsaid.
        if (!last && !this.server.off) {
          this.held = true
          this.restore(timings, outcomes)
          return
        }
        this.warn(
          `[vx] vx-history: the timings were not sent to the history server at ${shown(this.server.url)}: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        this.sending -= timings.size
      }
    })
    return this.chain
  }

  private restore(
    timings: ReadonlyMap<string, ServerTiming>,
    outcomes: ReadonlyMap<string, ServerOutcome>,
  ): void {
    for (const [k, v] of timings) if (!this.timings.has(k)) this.timings.set(k, v)
    for (const [k, v] of outcomes) if (!this.outcomes.has(k)) this.outcomes.set(k, v)
  }
}

/** Resolves true after `ms`, unless cancelled first. */
function waitFor(ms: number): { done: Promise<true>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const done = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), ms)
  })
  return { done, cancel: () => clearTimeout(timer) }
}

/** Default multiplier over the largest peak RSS seen — the asymmetry: over-reserving costs some parallelism, under-reserving meets the OOM killer. */
const DEFAULT_HEADROOM = 1.25
const MB = 1024 * 1024
/** Reservations round up to this so a jittery RSS does not re-key the packing every run. */
const MEMORY_STEP_MB = 64

/**
 * What each task should reserve, from its history: memory is the largest peak
 * RSS in the window times `headroom`, rounded UP to 64 MB and omitted under one
 * step (nothing worth packing). Cores are never learned: the parallelism a
 * build shows is what the machine let it have (1.0× beside three others, 2.0×
 * alone), reserving the solo reading packs a four-core box two wide, and that
 * idles cores through every single-threaded phase — 160 s against 132 s on 92
 * real builds. `reservations` may still declare `cpus`. Tasks with no execution
 * in the window are absent.
 */
export function resourceEstimates(
  nodes: ReadonlyMap<string, TaskNode>,
  history: HistoryTable,
  headroom = DEFAULT_HEADROOM,
): ReadonlyMap<string, ResourceEstimate> {
  return estimatesFor(nodes.keys(), history, headroom)
}

function estimatesFor(
  ids: Iterable<string>,
  history: ReadonlyMap<string, TaskResources>,
  headroom: number,
): ReadonlyMap<string, ResourceEstimate> {
  const out = new Map<string, ResourceEstimate>()
  for (const id of ids) {
    const rss = history.get(id)?.maxPeakRssBytes
    if (rss === undefined) continue
    const mb = (rss * headroom) / MB
    if (mb >= MEMORY_STEP_MB)
      out.set(id, { memory: Math.ceil(mb / MEMORY_STEP_MB) * MEMORY_STEP_MB })
  }
  return out
}

/**
 * A declared axis wins over the learned one, and an axis the declaration
 * leaves out keeps it: cores are only ever declared, and declaring them
 * dropped the task's learned memory. A task with neither reserves nothing.
 */
export function withDeclared(
  learned: ReadonlyMap<string, ResourceEstimate>,
  declared: Readonly<Record<string, ResourceEstimate>> | undefined,
): ReadonlyMap<string, ResourceEstimate> {
  if (declared === undefined) return learned
  const out = new Map(learned)
  for (const [id, r] of Object.entries(declared)) {
    const merged: { cpus?: number; memory?: number } = { ...learned.get(id) }
    if (r.cpus !== undefined) merged.cpus = r.cpus
    if (r.memory !== undefined) merged.memory = r.memory
    if (merged.cpus !== undefined || merged.memory !== undefined) out.set(id, merged)
  }
  return out
}

// `vx history` — the plugin's own surface for what it learned. The
// reservations are decided at dispatch and shown nowhere by core (core
// holds no notion of them), so without this a developer could not tell
// what the plugin will pack, or why two tasks stopped overlapping.
async function historyCmd(
  argv: readonly string[],
  ctx: CommandContext,
  options: VxHistoryOptions,
): Promise<number> {
  let format: 'pretty' | 'json' = 'pretty'
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    // A plugin verb owns its help; completions offer `--help` for every verb.
    if (a === '--help' || a === '-h') {
      ui.say('info', 'Usage: vx history [--format pretty|json]', 'out')
      ui.print('out', ui.gap())
      ui.say(
        'info',
        'What vx-history learned per task (p50, peak RSS, CPU parallelism) and the\nreservation it packs.',
        'out',
      )
      return 0
    }
    // Worded as core's verbs word theirs, help pointer included.
    const see = ' (see `vx history --help`)'
    if (a === '--format' || a.startsWith('--format=')) {
      const v = a === '--format' ? argv[++i] : a.slice(9)
      if (v === undefined || v === '')
        throw new UserError(
          `vx history: --format requires a value: pretty or json${see}`,
          'VX_E_USAGE',
        )
      if (v !== 'pretty' && v !== 'json')
        throw new UserError(
          `vx history: --format must be pretty or json (got ${v})${see}`,
          'VX_E_USAGE',
        )
      format = v
      continue
    }
    throw new UserError(
      `vx history: ${a.startsWith('-') ? 'unknown flag' : 'unexpected argument'}: ${a}${see}`,
      'VX_E_USAGE',
    )
  }
  // The tasks a run would see, plugin stages included — the same ids the
  // `schedule` hook is handed.
  const projects = await loadResolvedProjects(ctx.workspaceRoot, { scope: 'all', warn: ctx.warn })
  const ids: string[] = []
  const tasks: Pick<TaskNode, 'id' | 'config'>[] = []
  for (const p of projects.values()) {
    for (const [t, config] of Object.entries(p.config.tasks ?? {})) {
      // A group runs no command: no timing, and the schedule asks for none.
      if (config.exec?.command === undefined) continue
      ids.push(`${p.name}#${t}`)
      tasks.push({ id: `${p.name}#${t}`, config })
    }
  }
  numberWarnings(options, ctx.warn)
  unknownIds(options, new Set(ids), ctx.warn)
  const window = windowOf(options)
  const cache = new Cache(ctx.cacheDir)
  let table: HistoryTable
  let used: ReadonlyMap<string, TaskResources>
  try {
    // Each task's rows of its definition as it is now, as `schedule` reads
    // them: read with every definition's, a task whose command changed
    // showed the old command's peak and a reservation no run packs.
    const history = localHistory(cache, {
      recent: window,
      branch: currentBranch(ctx.workspaceRoot),
      // As a run reads them: a task whose command changed has no rows yet.
      defs: taskDefinitions(tasks as TaskNode[]),
    })
    table = await history.loadFor(ids)
    // What a run orders and packs by: it reads a timing older than the window.
    used = await history.resourcesFor(ids)
  } finally {
    cache.close()
  }
  const reservations = reservationsFor(ids, used, options)
  const budgets: Budgets = {
    cpus: ctx.concurrency,
    memory: memoryBudgetMb(options),
  }
  const rows: HistoryRow[] = ids.map((id) => {
    const h = used.get(id)
    return {
      id,
      runs: table.get(id)?.runs ?? 0,
      p50DurationMs: h?.p50DurationMs ?? null,
      maxPeakRssBytes: h?.maxPeakRssBytes ?? null,
      maxCpuParallelism: h?.maxCpuParallelism ?? null,
      reservation: reservations.get(id) ?? null,
      declared: options.reservations?.[id] !== undefined,
    }
  })
  if (format === 'json') {
    ui.data('out', `${JSON.stringify({ window, budgets, tasks: rows })}\n`)
    return 0
  }
  // The table's module loads with the verb, off every run's path.
  const { historyBlock } = await import('./history-view.js')
  ui.print('out', historyBlock(rows, window, budgets, usable(options.memory)))
  return 0
}
