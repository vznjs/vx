import { constants } from 'node:os'
import path from 'node:path'
import {
  definePlugin,
  hostPlatform,
  localHistory,
  PLATFORMS,
  refuseUnknownOptions,
  taskDefinitions,
  ui,
  UserError,
  type CommandContext,
  type Platform,
  type PluginOptionKinds,
  type TaskNode,
  type TaskResources,
} from '@vzn/vx'
import type { DteInit, DteSetup } from './init.js'
import { repoEnv } from './host.js'
import type { Need } from './plan/index.js'
// Not the index: a config load never reads the planner.
import { bookedCores } from './plan/model.js'
import type { Orchestrator } from './orchestrator.js'
import type { Proof } from './seal.js'
import type { Size } from './plan/index.js'
import type { Learned } from './measures.js'

/** One worker type: the machines of it the adapter can start, by name (letters, digits, `_` and `-`). */
export interface WorkerType {
  /** Its machines by name (letters, digits, `_` and `-`): each a size the adapter may start, named `<type>.<machine>`. */
  readonly machines: Readonly<Record<string, WorkerSize>>
}

/** One kind of machine the adapter can start. */
export interface WorkerSize {
  /** How many of it may be in the run at once (a lost one is replaced); absent, as many as the work needs. */
  readonly max?: number
  /** Its cores: what starting one adds, until it reports what its machine has. */
  readonly cpu: number
  /** Its memory, in bytes or as `'8GB'`, `'512MiB'`: what starting one adds, until it reports what its machine has. */
  readonly memory: number | string
  /** Its machines' platform, which a joining worker must report; absent, planned as this machine's and not checked. A task naming `exec.platforms` runs only on a worker of one of them. */
  readonly platform?: Platform
  /** The CI runner label its workers run on, which `vx dte init` writes (`github()`); absent, its platform's GitHub-hosted runner. */
  readonly runsOn?: string
}

/** What an adapter is asked to start: one worker of `size`. */
export interface WorkerSpawn {
  readonly run: string
  readonly relay: string
  readonly size: string
  /** Its size's `max`: `Infinity` when uncapped. */
  readonly max: number
  /** Its size's cores and memory (bytes), for an adapter that sets a machine's limits. */
  readonly cpu: number
  readonly memory: number
  /** 1 for the first worker this run starts, counting every size: unique where `id` is per size. */
  readonly index: number
  /** Its name in the run's output and its own (`small#2`, numbered within its size), which it reports back on joining. */
  readonly id: string
  readonly workspaceRoot: string
  /** The commit of the tracked files as the run saw them at its start, whose tree a worker must check out. */
  readonly commit: string
  /** The commit this checkout is on, when tracked files changed since (absent: `commit`): what a CI's workers fetch, and what a worker's `HEAD` names. */
  readonly head?: string
  /**
   * The run's cache directory, absolute, when the workspace names one
   * (`cache.dir`, `VX_CACHE_DIR`, `--cache-dir`): an adapter starting workers on this
   * machine points them at it, where the run reads what they save.
   */
  readonly cacheDir?: string
  /** What the worker's `vx dte worker` reads: `VX_DTE_RUN`, `VX_DTE_WORKER` (`id`), `VX_DTE_RELAY`, `VX_DTE_SECRET` (the run’s). */
  readonly env: Readonly<Record<string, string>>
  /** Says the worker's job or process ended, a success too, and why (its exit, its last stderr line). */
  readonly exited: (reason: string) => void
}

export interface DteAdapter {
  /** A relay of its own, for a run whose `dte()` names none. */
  relay?(): Promise<string>
  spawn(worker: WorkerSpawn): void | Promise<void>
  /** At run end: stop what it started. */
  close?(): void | Promise<void>
  /**
   * Workers `ids` it started are not needed: stop each that has not joined,
   * if it can. Answers with those it left running (`github()`: its job had a
   * runner already), which the run takes when they join.
   */
  cancel?(ids: readonly string[]): void | Promise<readonly string[]>
  /** The CI files that start its workers, which `vx dte init` writes; none for an adapter that starts them on this machine. */
  init?(setup: DteSetup): Promise<DteInit>
  /** Where it says a fault it works around (a status poll or a cancel that failed); called as the run starts. */
  report?(warn: (message: string) => void): void
  /** Its workers prove themselves by their CI identity (GitHub OIDC): the run makes no secret for them. */
  readonly keyless?: boolean
  /**
   * A keyless adapter's: the CI runs (GitHub workflow run ids) whose jobs
   * alone may join as its workers; `undefined` admits any job of the
   * repository.
   */
  workerRuns?(): ReadonlySet<string> | undefined
  /** A worker's name in a job its CI started for several, when `VX_DTE_WORKER` is unset. */
  workerId?(): string | undefined
  /** The run's id when `VX_DTE_RUN` is unset, in a CI job it starts workers from; none elsewhere. */
  runId?(): string | undefined
  /**
   * In a worker's job its CI started: what the run handed it there (GitHub:
   * the dispatch's inputs), for `vx dte worker` to read as `VX_DTE_RUN`,
   * `VX_DTE_RELAY` and the run's variables (`github({ env })`). Undefined
   * in any other job.
   */
  handed?(): Handed | undefined
  /**
   * In a worker's job: its run ended before the worker joined. Stop the
   * workers its CI still holds for that run (GitHub: cancel this workflow
   * run, its queued jobs with it).
   */
  over?(): Promise<void>
  /**
   * Workers the CI started for this run before it began (`size#n`): each
   * is handed to `worker`, which counts it against its size's `max` and
   * returns its spawn, for the adapter to watch and stop as its own.
   */
  adopt?(worker: (id: string, size: string) => WorkerSpawn): void
}

/** What a worker's CI job was handed by its run (`DteAdapter.handed`). */
export interface Handed {
  readonly run?: string
  readonly relay?: string
  /** The run's variables, set before the workspace's config is read. */
  readonly env: Readonly<Record<string, string>>
}

export interface DteOptions {
  /**
   * The worker types, in order of preference: a task naming `exec.worker`
   * runs only on that type's machines, any other on the first type with
   * a machine of one of its platforms. Each machine is a size the adapter
   * may start, named `<type>.<machine>` (`ubuntu.small`).
   */
  readonly workers?: Readonly<Record<string, WorkerType>>
  /** Starts workers; absent, the run uses the workers that join it, which needs `relay`. */
  readonly adapter?: DteAdapter
  /** The relay's URL; absent, the adapter's own. `VX_DTE_RELAY`, read when the run starts, beats it. */
  readonly relay?: string
  /** The bearer token for the relay (default `VX_DTE_TOKEN`, else on GitHub Actions an OIDC token for the relay's URL). */
  readonly token?: () => string | undefined | Promise<string | undefined>
  /**
   * What a task with no measure counts for when the run decides how many
   * workers to start (default 2 cores, 4GB). It books next to nothing, so
   * it runs on any free core.
   */
  readonly unmeasured?: { readonly cpu: number; readonly memory: number | string }
  /**
   * Headers every dial to the relay carries, the orchestrator's and each
   * worker's, for a proxy in front of it (`{ 'CF-Access-Client-Id':
   * process.env.CF_ACCESS_CLIENT_ID }`, an Access service token,
   * 2026-10-25). An unset value is left out; `authorization` stays the
   * token's.
   */
  readonly headers?: Readonly<Record<string, string | undefined>>
}

const KEYS: PluginOptionKinds<DteOptions> = {
  workers: 'object',
  adapter: 'object',
  relay: 'string',
  token: 'function',
  unmeasured: 'object',
  headers: 'object',
}

const TYPE_KEYS: PluginOptionKinds<WorkerType> = { machines: 'object' }
// A typo in a size or in `unmeasured` (`maxx`) was dropped, and the size ran uncapped.
const SIZE_KEYS: PluginOptionKinds<WorkerSize> = {
  max: 'number',
  cpu: 'number',
  memory: 'any',
  platform: 'string',
  runsOn: 'string',
}
const UNMEASURED_KEYS: PluginOptionKinds<NonNullable<DteOptions['unmeasured']>> = {
  cpu: 'number',
  memory: 'any',
}

/**
 * A worker type's or machine's name: it rides a worker's id, `<type>.<machine>#<n>`,
 * into a log file's name and the lists adapters split (`a,b`, `id=…`, `<type>:<platform>`).
 * `m/x` named a log in no folder, and the run waited for good on a worker
 * whose end was lost (2026-11-11).
 */
const NAME = /^[A-Za-z0-9_-]+$/
const NAMED = 'named by letters, digits, _ and -'
/**
 * A machine may hold dots after its first character (`c5.large`): its
 * type's has none, so `<type>.<machine>` splits at the first dot alone, and
 * no name is `.` or `..` in a log path.
 */
const MACHINE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/
const MACHINE_NAMED = 'named by letters, digits, _, - and . (not first)'

const USAGE = 'Usage: vx dte worker | vx dte init [--dry] [--force]'

const HELP = [
  USAGE,
  '',
  "  vx dte init      Write the CI that spreads one vx run over this workspace's",
  '                   workers.',
  '      --dry        Print the files instead of writing them.',
  '      --force      Overwrite files that exist.',
  '  vx dte worker    Join the run VX_DTE_RUN names, over VX_DTE_RELAY or',
  '                   dte({ relay }), and run the tasks it is handed. A CI job runs',
  '                   it after install.',
].join('\n')

/**
 * The names a dial sets itself (wire.ts): one of them in `headers`, in
 * another case, was joined to the dial's own value.
 */
const WIRE_HEADERS = new Set(['authorization', 'content-type', 'relay-proof'])

/** `headers` with unset values left out; a name or value no header can carry, or `authorization`, refused. */
function proxyHeaders(headers: DteOptions['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || WIRE_HEADERS.has(name.toLowerCase()))
      throw new UserError(`dte() option "headers" cannot set "${name}"`)
    if (typeof value !== 'string' || /[\r\n\0]/.test(value))
      throw new UserError(
        `dte() option "headers.${name}" must be one line of text (its value is not printed)`,
      )
    out[name] = value
  }
  return out
}

const SIZES_EXAMPLE = "{ linux: { machines: { small: { cpu: 2, memory: '8GB' } } } }"

export function dte(options: DteOptions = {}) {
  refuseUnknownOptions('dte()', options, KEYS)
  // Walked as worker types, an adapter's methods were refused as
  // `workers.relay`, naming neither the mistake nor the field.
  if (typeof (options.workers as { spawn?: unknown } | undefined)?.spawn === 'function')
    throw new UserError(
      `dte() option "workers" got an adapter: pass it as adapter, as in dte({ adapter: github(), workers: ${SIZES_EXAMPLE} })`,
    )
  const headers = proxyHeaders(options.headers)
  const declared = Object.entries(options.workers ?? {}).flatMap(([type, t]) => {
    if (!NAME.test(type)) refuse('workers', NAMED, type)
    refuseUnknownOptions(`dte() option "workers.${type}"`, t, TYPE_KEYS)
    const machines = Object.entries(t?.machines ?? {})
    for (const [machine] of machines)
      if (!MACHINE.test(machine)) refuse(`workers.${type}.machines`, MACHINE_NAMED, machine)
    if (machines.length === 0)
      refuse(
        `workers.${type}.machines`,
        "machines by name, such as small: { cpu: 4, memory: '8GB' }",
        t?.machines,
      )
    return machines.map(([machine, s]) => ({ type, name: `${type}.${machine}`, s }))
  })
  const every = declared.map(({ type, name, s }) => {
    const at = `workers.${type}.machines.${name.slice(type.length + 1)}`
    refuseUnknownOptions(`dte() option "${at}"`, s, SIZE_KEYS)
    if (!(Number.isInteger(s?.cpu) && s.cpu >= 1)) refuse(`${at}.cpu`, 'a whole number ≥ 1', s?.cpu)
    const memory = bytes(s.memory)
    if (memory === undefined)
      refuse(`${at}.memory`, "bytes above 0 or a size such as '8GB'", s.memory)
    if (!(s.max === undefined || (Number.isInteger(s.max) && s.max >= 0)))
      refuse(`${at}.max`, 'a whole number ≥ 0', s.max)
    if (s.runsOn !== undefined && s.runsOn.trim() === '')
      refuse(`${at}.runsOn`, 'a runner label', s.runsOn)
    if (s.platform !== undefined && !PLATFORMS.includes(s.platform))
      refuse(`${at}.platform`, `one of ${PLATFORMS.join(', ')}`, s.platform)
    return {
      type,
      name,
      max: s.max ?? Infinity,
      cpu: s.cpu,
      memory: memory!,
      platform: s.platform ?? hostPlatform(),
      named: s.platform,
      runsOn: s.runsOn,
    }
  })
  // A machine turned off with `max: 0` is started for no task, so no task is placed on it.
  const off = options.adapter !== undefined && every.some((s) => s.max > 0)
  const sized = off ? every.filter((s) => s.max > 0) : every
  const types = [...new Set(sized.map((s) => s.type))]
  const typeOf = new Map(sized.map((s) => [s.name, s.type]))
  // With one type every worker is of it; with more, a worker's type rides
  // its platform as `<type>:<platform>`, which every match compares whole.
  const multi = types.length > 1
  const sizes: Size[] = sized.map((s) => ({
    name: s.name,
    max: s.max,
    cpu: s.cpu,
    memory: s.memory,
    platform: multi ? `${s.type}:${s.platform}` : s.platform,
  }))
  const host = hostPlatform()
  /** The platform a task of `type` naming none runs on: this machine's if the type has it, else its first. */
  const homeOfType = (type: string): string => {
    const of = sized.filter((s) => s.type === type).map((s) => s.platform)
    return of.includes(host) ? host : of[0]!
  }
  /** Where a task runs, as workers' platforms read: its type's place, or as one type's run reads it. */
  const placeOf = (worker: string | undefined, platform: string | undefined): string | undefined =>
    !multi || worker === undefined
      ? (platform ?? home)
      : `${worker}:${platform ?? homeOfType(worker)}`
  /** A worker's place: its size's type, else (one that joined on its own) the first type of its platform. */
  const joinedPlace = (
    size: string | undefined,
    platform: string | undefined,
  ): string | undefined => {
    if (!multi || platform === undefined) return platform
    const type =
      (size === undefined ? undefined : typeOf.get(size)) ??
      sized.find((s) => s.platform === platform)?.type
    return type === undefined ? platform : `${type}:${platform}`
  }
  // Only a platform the size names refuses a worker reporting another: an
  // unnamed one is planned as this machine's, and takes whatever joins.
  const named = (size: string): { platform?: Platform } => {
    const platform = sized.find((s) => s.name === size)?.named
    return platform === undefined ? {} : { platform }
  }
  const home = multi ? undefined : homeOf(sizes, host)
  const unmeasured = unmeasuredOf(options.unmeasured)
  const adapter = options.adapter
  // An adapter's run in its own CI with a relay names itself: the CI file
  // sets nothing (2026-10-23: "super simple" CI).
  let made: string | undefined
  const runOf = (): string | undefined =>
    givenRun() ??
    (relayOf() === undefined
      ? undefined
      : (made ??=
          adapter?.keyless === true && onGitHub() ? crypto.randomUUID() : adapter?.runId?.()))
  /** A GitHub job told to distribute that cannot prove itself ran every task itself, unsaid. */
  const refuseTokenless = (): void => {
    if (process.env['GITHUB_ACTIONS'] !== 'true' || adapter?.keyless !== true) return
    if (relayOf() === undefined || onGitHub()) return
    throw new UserError(
      'dte(): this job has no OIDC token, which a distributed run proves itself with: add `permissions: id-token: write` to the job. GitHub gives none to a pull request from a fork or Dependabot. For a job that should not distribute, leave relay out of dte() and set VX_DTE_RELAY only in the pipeline that does',
    )
  }
  if (adapter !== undefined && typeof adapter.spawn !== 'function') {
    throw new UserError('dte(): adapter is an adapter, such as github()')
  }
  // With none, no worker was ever asked for and the run waited until killed.
  if (adapter !== undefined && !sizes.some((s) => s.max > 0)) {
    throw new UserError(
      `dte(): workers names no machine the adapter may start (one with max above 0), such as ${SIZES_EXAMPLE.slice(2, -2)}`,
    )
  }
  if (adapter === undefined && options.relay === undefined) {
    throw new UserError('dte(): with no adapter, set relay: the workers that join it run the tasks')
  }
  // With no scheme the run failed in the executor as a bare "Invalid URL".
  const checked = (relay: string, named: string): string => {
    if (!/^https?:\/\//.test(relay))
      throw new UserError(`${named} must be an http(s) URL, got ${JSON.stringify(shown(relay))}`)
    const unrouted = unroutable(relay)
    if (unrouted !== undefined)
      throw new UserError(`${named} ${unrouted}, got ${JSON.stringify(shown(relay))}`)
    return relay
  }
  if (options.relay !== undefined) checked(options.relay, 'dte() option "relay"')
  // Read when the run starts, so a pipeline's `env` (set after
  // .vx/workspace.ts loaded) switches distribution on.
  const relayOf = (): string | undefined => {
    const given = process.env['VX_DTE_RELAY']
    return given ? checked(given, 'VX_DTE_RELAY') : options.relay
  }
  // On GitHub Actions with none given, one for the relay's URL.
  const token = async (relay: string): Promise<string | undefined> =>
    (await options.token?.()) ??
    (process.env['VX_DTE_TOKEN'] ||
      (await import('./github.js').then((g) => g.githubRelayToken(relay))))

  let nodes: ReadonlyMap<string, TaskNode> | undefined
  // Core prints the footer after teardown, and its ideal needs the
  // dependencies: the last run's graph, kept until the next `schedule`.
  let ran: ReadonlyMap<string, TaskNode> | undefined
  /** The workspace names its cache dir (`cache.dir`): `config` reads it. */
  let namesCache = false
  // `pipelines.main`'s tasks: what `vx dte init` offers main to run.
  let mainTasks: string | undefined
  // What else its files follow: the default branch, and whether tasks may be sandboxed.
  let baseBranch: string | undefined
  let sandboxed = false
  let peaks: ReadonlyMap<string, TaskResources> = new Map()
  /** `measures.ts`, loaded with the orchestrator: a run that is not distributed loads none of it. */
  let measures: typeof import('./measures.js') | undefined
  /** The run's measures (`measures.ts`), id → definition: what history keeps of its workers and servers. */
  let measured: ReadonlyMap<string, string> = new Map()
  /** What earlier runs' measures say (`measures.ts`): each size's warm-up, other cores and join spread. */
  let learned: Learned = {
    warmUps: new Map(),
    spreads: new Map(),
    paces: new Map(),
    paceSpreads: new Map(),
    bases: new Map(),
    starts: new Map(),
    memories: new Map(),
  }
  /** Each size's pace and spread of it this run so far (`Planner.paces`): none before its planner. */
  let pacesNow = (): ReadonlyMap<string, number> => new Map()
  let paceSpreadsNow = (): ReadonlyMap<string, number> => new Map()
  /** Each server's start this run's workers measured, ms. */
  let starts = new Map<string, number>()
  /** Each server's base an earlier run learned, then this run's workers' over it (`server-fit.ts`). */
  let bases = new Map<string, number>()
  /** The most memory each server held on one of this run's workers, bytes. */
  let memories = new Map<string, number>()
  /** What a worker books for a server beside its tasks: the most any run saw it hold. */
  const serverMemory = (id: string): number =>
    Math.max(memories.get(id) ?? 0, learned.memories.get(id) ?? 0)
  /** Each measure as last reported (`ctx.measure`): one unchanged is not reported again. */
  const reported = new Map<string, string>()
  /** Settles once the needs other plugins fetch are in `peaks`: `ctx.refining()`, then the read. */
  let needsIn: (() => Promise<void>) | undefined
  /** Called when `schedule` has read history; set by the executor, which core makes first. */
  let scheduled: (() => void) | undefined
  /** The cached tasks the last commit's changes make miss (`forecast.ts`): work before any worker can say. */
  let likely: ReadonlySet<string> = new Set()
  // Each finished task's cache key, a hit's too: what a worker restores a
  // dependency by.
  const keys = new Map<string, string>()
  // Tasks that run a command and have not ended, by the platform they name
  // ('' for none): a worker the run cannot start again stays while its
  // platform has one (`keepLast`).
  const leftOf = new Map<string, number>()
  const ended = new Set<string>()
  let orchestrator: Orchestrator | undefined
  let closing: Promise<void> | undefined

  const close = async (): Promise<void> => {
    const o = orchestrator
    orchestrator = undefined
    ran = nodes
    nodes = undefined
    measured = new Map()
    learned = {
      warmUps: new Map(),
      spreads: new Map(),
      paces: new Map(),
      paceSpreads: new Map(),
      bases: new Map(),
      starts: new Map(),
      memories: new Map(),
    }
    pacesNow = () => new Map()
    paceSpreadsNow = () => new Map()
    bases = new Map()
    starts = new Map()
    memories = new Map()
    reported.clear()
    peaks = new Map()
    needsIn = undefined
    scheduled = undefined
    likely = new Set()
    keys.clear()
    await o?.close()
    await adapter?.close?.()
  }

  /** `vx dte init [--dry] [--force]`: the run's CI and its workers', from these sizes. */
  const init = async (args: readonly string[], ctx: CommandContext): Promise<number> => {
    const extra = args.find((a) => a !== '--dry' && a !== '--force')
    if (extra !== undefined)
      throw new UserError(
        `vx dte init: ${extra.startsWith('-') ? 'unknown flag' : 'unexpected argument'}: ${extra} (see \`vx dte --help\`)`,
        'VX_E_USAGE',
      )
    const root = ctx.workspaceRoot
    if (adapter === undefined)
      throw new UserError(
        'vx dte init: dte() names no adapter, so vx starts no workers and needs no CI files',
      )
    if (adapter.init === undefined) {
      ui.say(
        'info',
        'vx dte init: this adapter starts workers on this machine; no CI files to write',
        'out',
      )
      return 0
    }
    const { askTasks, defaultBranchOf, managerOf, originOf, unversionedPnpm, writeInit } =
      await import('./init.js')
    // CI reads its files at the repository's root; a workspace in a
    // subdirectory got them in its own, which no CI reads (2026-10-25).
    const git = (arg: string): string =>
      Bun.spawnSync(['git', 'rev-parse', arg], { cwd: root, stderr: 'ignore' })
        .stdout.toString()
        .trim()
    const top = git('--show-toplevel') || root
    const files = await adapter.init({
      workspaceRoot: root,
      dir: git('--show-prefix').replace(/\/$/, ''),
      ...(options.relay !== undefined ? { relay: options.relay } : {}),
      sizes: sized.map((s) => ({
        name: s.name,
        ...(s.max === Infinity ? {} : { max: s.max }),
        ...(s.named === undefined ? {} : { platform: s.named }),
        ...(s.runsOn === undefined ? {} : { runsOn: s.runsOn }),
      })),
      manager: managerOf(root),
      unversioned: unversionedPnpm(root),
      branch: defaultBranchOf(root, baseBranch),
      sandbox: sandboxed,
      tasks: askTasks(mainTasks),
      ...originOf(root),
    })
    const out = (line: string): void => ui.say('info', line, 'out')
    if (args.includes('--dry')) {
      for (const [rel, text] of Object.entries(files.files)) ui.print('out', ui.excerpt(rel, text))
      for (const line of files.next) out(line)
      return 0
    }
    return writeInit(top, files, args.includes('--force'), out)
  }

  return definePlugin(import.meta, {
    commands: {
      dte: {
        description: "Write a DTE run's CI (dte init) or run its tasks (dte worker).",
        async run(argv, ctx) {
          // Asked for, the usage is an answer: `vx dte --help` exited 1 (2026-10-26).
          if (argv.some((a) => a === '--help' || a === '-h') || argv[0] === 'help') {
            ui.say('info', HELP, 'out')
            return 0
          }
          if (argv[0] === 'init') return init(argv.slice(1), ctx)
          // The bare usage said nothing of what was wrong with the line typed.
          if (argv[0] === undefined)
            throw new UserError(`missing subcommand\n${USAGE}`, 'VX_E_USAGE')
          if (argv[0] !== 'worker')
            throw new UserError(`unknown subcommand: ${argv[0]}\n${USAGE}`, 'VX_E_USAGE')
          if (argv.length > 1)
            throw new UserError(
              `vx dte worker: ${argv[1]!.startsWith('-') ? 'unknown flag' : 'unexpected argument'}: ${argv[1]} (see \`vx dte --help\`)`,
              'VX_E_USAGE',
            )
          const handed = adapter?.handed?.()
          if (handed !== undefined) {
            // The workspace's config may read a handed variable (a server's
            // URL for this commit), and it was read before this command ran:
            // once more, under them.
            const now: Readonly<Record<string, string | undefined>> = process.env
            const read = Object.entries(handed.env).some(([k, v]) => now[k] !== v)
            const env: Record<string, string | undefined> = read
              ? { ...process.env, ...handed.env }
              : process.env
            if (handed.run && !env['VX_DTE_RUN']) env['VX_DTE_RUN'] = handed.run
            if (handed.relay && !env['VX_DTE_RELAY']) env['VX_DTE_RELAY'] = handed.relay
            if (read) return again([...ctx.vx, 'dte', 'worker'], env)
          }
          const run = runOf()
          const relay = process.env['VX_DTE_RELAY'] || options.relay
          // Only what is missing: with VX_DTE_RUN set, the old line still asked for it.
          if (run === undefined || relay === undefined) {
            const missing = [
              ...(run === undefined ? ['VX_DTE_RUN'] : []),
              ...(relay === undefined ? ['VX_DTE_RELAY or dte({ relay })'] : []),
            ]
            throw new UserError(`vx dte worker: needs ${missing.join(', and ')}`)
          }
          if (!/^https?:\/\//.test(relay))
            throw new UserError(`vx dte worker: VX_DTE_RELAY must be http(s), got ${shown(relay)}`)
          const unroutedEnv = unroutable(relay)
          if (unroutedEnv !== undefined)
            throw new UserError(`vx dte worker: VX_DTE_RELAY ${unroutedEnv}, got ${shown(relay)}`)
          const secret = givenSecret()
          if (secret === undefined && !onGitHub()) {
            throw new UserError(
              'vx dte worker: needs VX_DTE_SECRET, the run’s, or a GitHub Actions job with id-token: write',
            )
          }
          const [{ runWorker }, seal] = await Promise.all([
            import('./worker.js'),
            import('./seal.js'),
          ])
          const id = process.env['VX_DTE_WORKER'] || adapter?.workerId?.()
          const working = runWorker({
            relay,
            run,
            ...(id === undefined || id === '' ? {} : { id }),
            root: ctx.workspaceRoot,
            token: () => token(relay),
            headers,
            proof: secret === undefined ? seal.githubProof() : seal.secretProof(secret),
            artifacts: ctx.artifactsFor,
            ...(adapter?.over === undefined ? {} : { over: () => adapter.over!() }),
          })
          // A relay that refuses or cannot be reached is the user's setup, not
          // the plugin's crash: "plugin '@vzn/vx-dte' failed in command 'dte'".
          const { RelayError } = await import('./wire.js')
          return await working.catch((err: unknown) => {
            if (err instanceof RelayError) throw new UserError(`vx dte worker: ${err.message}`)
            throw err
          })
        },
      },
    },

    config(workspace) {
      namesCache = workspace.cache?.dir !== undefined
      const main = workspace.pipelines?.['main']?.tasks
      mainTasks = main === undefined || main.length === 0 ? undefined : main.join(' ')
      baseBranch = process.env['VX_BASE_BRANCH'] || workspace.baseBranch
      sandboxed = (workspace.plugins ?? []).some((p) => p && p.name === '@vzn/vx-sandbox')
    },

    measures(graph) {
      // A run that is not distributed measures nothing.
      if (orchestrator === undefined) return undefined
      measured = measures?.measureDefs(sized, graph) ?? new Map()
      return measured
    },

    setup(ctx) {
      // A run that is not distributed subscribes nothing.
      if (runOf() === undefined) return refuseTokenless()
      // What the run learned so far, as each task ends: the last before
      // the run's end is in by then, where a history plugin sends it.
      const report = (): void => {
        const o = orchestrator
        if (o === undefined) return
        // A server whose base it fitted or that it started: both in one row.
        const fitted = new Map<string, number>()
        for (const [id, c] of bases) if (learned.bases.get(id) !== c) fitted.set(id, c)
        for (const id of starts.keys()) fitted.set(id, bases.get(id) ?? 0)
        const started = new Map<string, number>()
        for (const id of fitted.keys())
          started.set(id, starts.get(id) ?? learned.starts.get(id) ?? 0)
        if (measures === undefined) return
        const now = measures.runMeasures(
          measured,
          {
            warmUps: o.warmUpsMs(),
            spreads: o.spreadsMs(),
            paces: pacesNow(),
            paceSpreads: paceSpreadsNow(),
            bases: fitted,
            starts: started,
            memories,
          },
          learned.warmUps,
        )
        for (const m of now) {
          const said = `${m.durationMs}\0${m.cores}`
          if (reported.get(m.id) === said) continue
          reported.set(m.id, said)
          ctx.measure(m)
        }
      }
      ctx.on('onTaskComplete', (node, outcome) => {
        report()
        if (outcome.hash !== undefined) keys.set(node.id, outcome.hash)
        if (node.config.exec?.command === undefined || ended.has(node.id)) return
        ended.add(node.id)
        const p = placeOf(node.worker, node.platform) ?? ''
        leftOf.set(p, (leftOf.get(p) ?? 1) - 1)
      })
    },

    async schedule(graph, ctx) {
      nodes = graph
      ran = undefined
      // A run that is not distributed reads nothing.
      if (orchestrator === undefined) return undefined
      // An uncached upstream runs again where its dependant runs, on a
      // worker type or platform it may name otherwise: refused here, not
      // run there (2026-11-08).
      const { apart } = await import('./orchestrator.js')
      const where = (n: TaskNode): string => placeOf(n.worker, n.platform) ?? ''
      const platformOf = (n: TaskNode): string => where(n).slice(where(n).indexOf(':') + 1)
      const bound = apart(
        graph,
        (u, d) =>
          (multi && u.config.exec?.worker !== undefined && u.worker !== d.worker) ||
          (u.config.exec?.platforms !== undefined && platformOf(u) !== platformOf(d)),
      )
      if (bound !== undefined)
        throw new UserError(
          `dte(): ${bound.dependant} runs on ${where(graph.get(bound.dependant)!)} and reads what uncached ${bound.upstream} leaves where it runs, which cannot be there: its exec.worker or exec.platforms say ${where(graph.get(bound.upstream)!)}. Cache ${bound.upstream}, or run both alike`,
        )
      // With no adapter every worker joins on its own, as the first type of
      // its platform: a task placed on another type waited for a worker no
      // one could start, and the run hung unsaid.
      if (adapter === undefined && multi) {
        const stuck = [...graph.values()].find(
          (n) =>
            n.config.exec?.command !== undefined &&
            where(n) !== joinedPlace(undefined, platformOf(n)),
        )
        if (stuck !== undefined)
          throw new UserError(
            `dte(): ${stuck.id} runs on worker type '${stuck.worker}' (exec.worker), and with no adapter every worker joins on its own as the first type of its platform (${joinedPlace(undefined, platformOf(stuck))}). Give dte() an adapter that starts '${stuck.worker}' workers, or drop the exec.worker`,
          )
      }
      const ids = [...graph.values()]
        .filter((n) => n.config.exec?.command !== undefined)
        .map((n) => n.id)
      leftOf.clear()
      ended.clear()
      for (const id of ids) {
        const n = graph.get(id)!
        const p = placeOf(n.worker, n.platform) ?? ''
        leftOf.set(p, (leftOf.get(p) ?? 0) + 1)
      }
      const read = async (): Promise<void> => {
        if (orchestrator === undefined) return
        try {
          peaks = await localHistory(ctx.localCache, {
            branch: ctx.branch,
            defs: taskDefinitions(graph.values()),
          }).resourcesFor(ids)
          orchestrator?.rerank()
        } catch (err) {
          ctx.warn(
            `[vx] dte: tasks are packed one core each: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        try {
          if (measures !== undefined)
            learned = measures.learnedOf(
              localHistory(ctx.localCache, { branch: ctx.branch, defs: measured }).measuresFor([
                ...measured.keys(),
              ]),
            )
          for (const [id, cores] of learned.bases) if (!bases.has(id)) bases.set(id, cores)
        } catch (err) {
          ctx.warn(
            `[vx] dte: no warm-ups learned: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      let reading = read()
      const guess = changedSinceParent(ctx.workspaceRoot).then(async (changed) => {
        const { likelyMisses } = await import('./forecast.js')
        likely = likelyMisses(graph, changed, ctx.workspaceRoot)
      })
      await Promise.all([reading, guess])
      // Needs another plugin fetched (the default branch's timings) land
      // in history after this: the tasks not yet placed pack by them, and
      // the first ask for workers waits for them.
      ctx.onRefine(() => void (reading = read()))
      // Asked at the first ask, when every plugin's schedule has promised its
      // own. Read again then: a refine that landed before `onRefine` above
      // was listening left the first read's empty history, and main planned
      // 9 asks on 0 measured tasks, 25% of its cores used (2026-10-23).
      needsIn = () => ctx.refining().then(() => (reading = read()))
      scheduled?.()
      return undefined
    },

    async executor(ctx) {
      await closing
      const run = runOf()
      if (run === undefined) return undefined
      const relay = relayOf() ?? (await adapter?.relay?.())
      if (relay === undefined)
        throw new UserError('dte(): no relay: set relay, or use an adapter that has one')
      const [
        { Orchestrator },
        { joinOffLoop },
        { Planner, sized: within, WARM_UP_MS },
        { snapshot, untrackedWorkspace },
        seal,
        m,
      ] = await Promise.all([
        import('./orchestrator.js'),
        import('./wire-thread.js'),
        import('./plan/index.js'),
        import('./tree.js'),
        import('./seal.js'),
        import('./measures.js'),
      ])
      measures = m
      // VX_DTE_SECRET wins. On GitHub, workers that join on their own or
      // an adapter's keyless ones prove themselves by OIDC; the workers
      // another adapter starts get a secret made for this run.
      let secret = givenSecret()
      let proof: Proof | undefined
      if (secret === undefined) {
        if ((adapter === undefined || adapter.keyless === true) && onGitHub())
          proof = seal.githubProof(
            undefined,
            adapter?.workerRuns === undefined ? undefined : () => adapter.workerRuns!(),
          )
        else if (adapter === undefined)
          throw new UserError(
            'dte(): with no adapter, set VX_DTE_SECRET here and on each worker, or run on GitHub Actions with id-token: write',
          )
        else secret = seal.runSecret()
      }
      proof ??= seal.secretProof(secret!)
      const { commit, tree, head, absent } = await snapshot(ctx.workspaceRoot)
      if (tree === '') throw new UserError('dte(): a DTE run needs a git commit')
      const untracked = await untrackedWorkspace(ctx.workspaceRoot, tree)
      if (untracked !== undefined)
        throw new UserError(
          `dte(): ${untracked} is untracked, so no worker has it: git add it (and commit it for workers on CI)`,
        )
      const serves = new Map<string, readonly string[]>()
      const need = (id: string): Need => {
        // Against its own platform's sizes (`sized`).
        const node = nodes?.get(id)
        const platform =
          node === undefined
            ? undefined
            : multi
              ? placeOf(node.worker, node.platform)
              : (node.platform ?? home)
        const n = within(needOf(peaks.get(id), unmeasured), sizes, platform)
        let ids = serves.get(id)
        if (ids === undefined) {
          ids = serversOf(nodes, id)
          // Read again once the graph is: none before it.
          if (nodes !== undefined) serves.set(id, ids)
        }
        if (ids.length === 0) return n
        return {
          ...n,
          servers: ids.map((sv) => {
            const ms = starts.get(sv) ?? learned.starts.get(sv)
            return { id: sv, cores: bases.get(sv) ?? 0, ...(ms === undefined ? {} : { ms }) }
          }),
        }
      }
      // Its loop is watched from the join on, before `o` is: starting, the run has tasks to come.
      let inFlight = (): boolean => true
      const o = new Orchestrator({
        me: seal.sealOrchestrator(
          // Off this loop: the run's own sync work held its acks, and every
          // worker then running ended (CI, 2026-10-29).
          await joinOffLoop(
            relay,
            run,
            null,
            () => token(relay),
            headers,
            // Main's runs warned of a 1 s hold each, their history written after every task ended.
            () => inFlight(),
          ),
          run,
          proof,
          ctx.warn,
        ),
        root: ctx.workspaceRoot,
        tree,
        ...(absent === undefined ? {} : { absent }),
        nodes: () => nodes,
        need,
        bases,
        starts,
        memories,
        serverMemory,
        warmUp: (size) => learned.warmUps.get(size) ?? WARM_UP_MS,
        artifacts: ctx.artifacts,
        cacheFacts: () => ctx.cacheFacts(),
        run,
        keyOf: (id) => keys.get(id),
        planner: () => plannerOf(),
        spawn: (size) => spawnSize(size),
        adapter: adapter !== undefined,
        home,
        placeOf: (n) => placeOf(n.worker, n.platform),
        joinedPlace,
        // One the plan let go before it joined: stopped, unless its adapter cannot, and then taken when it joins.
        cancel: (ids) =>
          void Promise.resolve(adapter?.cancel === undefined ? ids : adapter.cancel(ids))
            .then((left) => orchestrator?.leftRunning(left ?? []))
            .catch((err: unknown) =>
              ctx.warn(
                `[vx] dte(): stopping ${ids.join(', ')} failed: ${err instanceof Error ? err.message : String(err)}`,
              ),
            ),
        stalled: (waiting) =>
          ctx.warn(`[vx] dte(): no task began or ended for a minute; waiting on\n${waiting}`),
        warn: ctx.warn,
        status: ctx.status,
      })
      inFlight = () => o.inFlight()
      orchestrator = o
      let index = 0
      // Numbered within its size: one count across sizes left M asking
      // where small#1 was (mac#1 had it, 2026-10-23).
      const numbered = new Map<string, number>()
      const nextId = (size: string): string => {
        const n = (numbered.get(size) ?? 0) + 1
        numbered.set(size, n)
        return `${size}#${n}`
      }
      const spawnOf = (s: Size, id: string, n: number): WorkerSpawn => {
        o.spawned(id, {
          size: s.name,
          cpu: s.cpu,
          memory: s.memory,
          ...named(s.name),
          ...(multi && s.platform !== undefined ? { place: s.platform } : {}),
        })
        return {
          run,
          relay,
          size: s.name,
          max: s.max,
          cpu: s.cpu,
          memory: s.memory,
          index: n,
          id,
          workspaceRoot: ctx.workspaceRoot,
          commit,
          ...(head === commit ? {} : { head }),
          ...(namesCache ||
          process.env['VX_CACHE_DIR'] ||
          ctx.cacheDir !== path.join(ctx.workspaceRoot, '.vx', 'cache')
            ? { cacheDir: ctx.cacheDir }
            : {}),
          env: {
            VX_DTE_RUN: run,
            VX_DTE_WORKER: id,
            VX_DTE_RELAY: relay,
            ...(secret === undefined ? {} : { VX_DTE_SECRET: secret }),
          },
          exited: (reason) => o.failed(id, reason),
        }
      }
      adapter?.report?.(ctx.warn)
      // Workers the CI started before the run did (`DteAdapter.adopt`).
      adapter?.adopt?.((id, size) => {
        const s = sizes.find((x) => x.name === size)
        const n = Number(id.slice(id.lastIndexOf('#') + 1))
        if (s === undefined || !Number.isInteger(n) || n < 1)
          throw new UserError(`dte(): a started worker ${id} is no worker of a declared size`)
        numbered.set(size, Math.max(numbered.get(size) ?? 0, n))
        return spawnOf(s, id, ++index)
      })
      // Tasks core handed over: each missed the cache (`missedWork`).
      const executed = new Set<string>()
      /** A worker of `name` the planner asked for, started: its id. */
      const spawnSize = (name: string): string => {
        const s = sizes.find((x) => x.name === name)!
        const id = nextId(s.name)
        const a = spawnOf(s, id, ++index)
        // A sync throw too: `spawn` may return void, and one thrown here
        // escaped the pump and ended the process.
        void new Promise<void>((done) => done(adapter!.spawn(a))).catch((err: unknown) =>
          o.failed(id, err instanceof Error ? err.message : String(err)),
        )
        return id
      }
      // The run's planner (`plan/planner.ts`): made once a task misses and
      // history is read, from the graph and what history knows; it decides
      // in the orchestrator at each event.
      let planner: InstanceType<typeof Planner> | undefined
      const plannerOf = (): InstanceType<typeof Planner> | undefined => {
        if (planner !== undefined) return planner
        if (!missed || pending === undefined || nodes === undefined || !ready()) return undefined
        // The plan packs by cores alone: a task's share of its worker's memory, less its servers',
        // counts as its cores, or the plan put four of 2.5 GB on one 4 GB worker and asked for no
        // other until that one had joined and refused them.
        const withMemory = (id: string, p: TaskResources): number | undefined => {
          const { maxCpuParallelism: cores, maxPeakRssBytes: memory } = p
          if (cores === undefined || memory === undefined) return cores
          const node = nodes!.get(id)
          const place = node === undefined ? undefined : placeOf(node.worker, node.platform)
          let served = 0
          for (const sv of serversOf(nodes, id)) served += serverMemory(sv)
          let least = Infinity
          for (const z of sizes)
            if (place === undefined || z.platform === undefined || z.platform === place)
              least = Math.min(least, z.cpu * Math.min(1, memory / Math.max(1, z.memory - served)))
          return least === Infinity ? cores : Math.max(cores, least)
        }
        const known = (id: string) => {
          const p = peaks.get(id)
          if (p === undefined) return undefined
          // Its servers start before its command, its cores free: main 4c30e53's reapi live
          // test waited 14 s on its services, and the plan, not knowing, put it last.
          let afterMs = 0
          for (const sv of serversOf(nodes, id))
            afterMs = Math.max(afterMs, starts.get(sv) ?? learned.starts.get(sv) ?? 0)
          return {
            ms: p.p50DurationMs,
            cores: withMemory(id, p),
            ...(afterMs > 0 ? { afterMs } : {}),
          }
        }
        const warmUps = Object.fromEntries(
          sizes.map((s) => [s.name, learned.warmUps.get(s.name) ?? WARM_UP_MS]),
        )
        planner = new Planner({
          nodes,
          platform: (n) => (multi ? placeOf(n.worker, n.platform) : (n.platform ?? home)) ?? host,
          sizes: sizes.map((s) => ({
            name: s.name,
            cores: s.cpu,
            memory: s.memory,
            // With no adapter the run starts none: workers join on their own.
            max: adapter === undefined ? 0 : s.max,
            platform: s.platform ?? host,
            warmUpMs: warmUps[s.name]!,
            // none learned: when one joins is not known, so the plan asks it now
            ...(learned.spreads.has(s.name) ? { spreadMs: learned.spreads.get(s.name)! } : {}),
            ...(learned.paces.has(s.name) ? { pace: learned.paces.get(s.name)! } : {}),
            ...(learned.paceSpreads.has(s.name)
              ? { paceSpread: learned.paceSpreads.get(s.name)! }
              : {}),
          })),
          known,
          expected: new Set([...likely, ...sure, ...executed]),
          ...(options.unmeasured === undefined ? {} : { unmeasuredCores: unmeasured.cores }),
        })
        // The probe's hits: none runs.
        for (const id of planner.ids) if (!pending.has(id) && !executed.has(id)) planner.drop(id, 0)
        o.planning({
          tasks: planner.ids.map((id) => {
            const k = known(id)
            return {
              id,
              ...(k?.ms === undefined ? {} : { ms: k.ms }),
              ...(k?.afterMs === undefined ? {} : { afterMs: k.afterMs }),
              cores: k?.cores ?? 0,
              memory: peaks.get(id)?.maxPeakRssBytes ?? 0,
            }
          }),
          warmUps,
          // The fixture a sim replays reads them: main 9600386's had none, and the sim asked late.
          spreads: Object.fromEntries(learned.spreads),
          paces: Object.fromEntries(learned.paces),
          paceSpreads: Object.fromEntries(learned.paceSpreads),
        })
        const made = planner
        // a platform's, each of its sizes'
        const bySize = (by: ReadonlyMap<string, number>): Map<string, number> => {
          const out = new Map<string, number>()
          for (const s of sizes) {
            const v = by.get(s.platform ?? host)
            if (v !== undefined) out.set(s.name, v)
          }
          return out
        }
        pacesNow = () => bySize(made.paces())
        paceSpreadsNow = () => bySize(made.paceSpreads())
        return planner
      }
      const replan = (): void => o.poke()
      // Until a task misses, demand waits: a run all hits starts no worker.
      let missed = false
      let pending: ReadonlySet<string> | undefined
      // The tasks core's probe found in no cache: they run, known before any worker keys them.
      let sure: ReadonlySet<string> = new Set()
      // Needs another plugin fetches (the default branch's timings) land a
      // moment into the run. Asked before them, every task books a whole
      // worker: main asked 12 workers for 13 misses and 5 ran nothing
      // (2026-10-23). The first ask waits for them.
      // Core makes the executor and settles its demand before `schedule`
      // reads history: asked then, main's first ask booked a whole worker
      // for each of 122 tasks, 0 measured, and cancelled 13 of 14
      // (2026-10-23). A run that never reaches `schedule` (every task a
      // restore) waits for its first miss.
      let waited: boolean | undefined
      const ready = (): boolean => {
        if (waited === true) return true
        if (needsIn === undefined) return executed.size > 0
        if (waited === undefined) {
          waited = false
          void needsIn().then(() => {
            waited = true
            replan()
          })
        }
        return false
      }
      // Work the last commit's changes make: planned before any task misses.
      const forecast = (): void => {
        if (likely.size > 0) missed = true
        replan()
      }
      if (needsIn === undefined) scheduled = forecast
      else forecast()
      // Core asks the footer and the summary after teardown: the last run's graph.
      const depsOf = (id: string): readonly string[] => (nodes ?? ran)?.get(id)?.deps ?? []
      return {
        name: 'dte',
        capabilities: {
          remote: true,
          // No task runs on the orchestrator; only hits restore here (2026-10-24).
          exclusive: true,
          // Each worker times a task from its start: a wait for a booting worker is not its run.
          timeouts: true,
          sandbox: true,
          // A worker lists the dependencies' outputs its task may read, once restored there.
          dependencyOutputs: true,
          // A task's persistent dependencies start on its worker, never here.
          servers: true,
          // A worker answers a task's runtime probes before it runs it.
          runtime: true,
          // Its sizes' platforms; workers that join on their own, this machine's.
          platforms: sized.length === 0 ? [host] : [...new Set(sized.map((s) => s.platform))],
          // Every ready task: the orchestrator's queue knows which platform's
          // worker is free, core's order does not. A pool of twice the cores,
          // shared by all platforms, held a 2 s arm task 79 s behind x64 work
          // with its worker idle (main a1950a2, 2026-11-07).
          capacity: Number.MAX_SAFE_INTEGER,
        },
        execute: (req) => {
          // A miss: the run's known work grows.
          missed = true
          executed.add(req.taskId)
          replan()
          return o.execute(multi ? { ...req, platform: placeOf(req.worker, req.platform)! } : req)
        },
        distribution: {
          // Its worker types, in declared order, each with its machines' platforms.
          ...(types.length === 0
            ? {}
            : {
                workers: types.map(
                  (t) =>
                    [
                      t,
                      [...new Set(sized.filter((s) => s.type === t).map((s) => s.platform))],
                    ] as const,
                ),
              }),
          footer: () =>
            o.footer(
              () => o.idealMs(depsOf, sizes),
              () => o.perfectMs(depsOf),
              () => o.advice(depsOf, sizes),
              () => o.driftOf(depsOf),
              () => o.leastHeldMs(depsOf, sizes),
            ),
          machines: () => o.machines(true),
          idealMs: () => o.idealMs(depsOf, sizes),
          advice: () => o.advice(depsOf, sizes),
          profile: () => o.profile(),
          graph: () => {
            const tasks = new Map<
              string,
              { platform: string; histServersMs?: number; realServersMs?: number }
            >()
            for (const n of nodes?.values() ?? []) {
              if (n.config.exec === undefined) continue
              let hist = 0
              let real = 0
              for (const sv of serversOf(nodes, n.id)) {
                hist = Math.max(hist, learned.starts.get(sv) ?? 0)
                real = Math.max(real, starts.get(sv) ?? 0)
              }
              tasks.set(n.id, {
                platform: (multi ? placeOf(n.worker, n.platform) : (n.platform ?? home)) ?? host,
                ...(hist > 0 ? { histServersMs: hist } : {}),
                ...(real > 0 ? { realServersMs: real } : {}),
              })
            }
            return o.graph(
              sizes,
              (size) => ({
                startupMs: learned.warmUps.get(size),
                joinSpreadMs: learned.spreads.get(size),
                pace: learned.paces.get(size),
                paceSpread: learned.paceSpreads.get(size),
              }),
              tasks,
              host,
            )
          },
          running: (id) => o.where(id),
          unneeded: (id) => o.unneeded(id),
          demand(remaining, misses) {
            if (pending === undefined) o.probed(remaining.size, misses.size)
            o.missed = misses
            pending = remaining
            sure = misses
            // Held: it restores here, and runs on no worker.
            if (planner !== undefined)
              for (const id of planner.ids)
                if (!remaining.has(id) && !executed.has(id)) planner.drop(id, 0)
            if (misses.size > 0) missed = true
            replan()
          },
        },
      }
    },

    async teardown() {
      closing = close()
      await closing
    },
  })
}

/** A GitHub Actions job that may ask for OIDC tokens: all githubProof() reads. */
function onGitHub(): boolean {
  return Boolean(
    process.env['ACTIONS_ID_TOKEN_REQUEST_URL'] &&
    process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] &&
    process.env['GITHUB_REPOSITORY_ID'],
  )
}

/** `VX_DTE_SECRET`: the run's, given. */
function givenSecret(): string | undefined {
  return process.env['VX_DTE_SECRET'] || undefined
}

/** A plan waits this many times the last one's length after it: its share of the CPU at most one in eleven. */
const PLAN_GAP = 10

/**
 * `fn` at most once a tick (`soon`), and no sooner than `PLAN_GAP` times
 * its last run's length after that run; `now` runs it at once. Planned
 * after each task's end, 2000 tasks made 1281 plans and 9 s of the
 * orchestrator's 19: workers waited on it, and its relay found them lost
 * (2026-10-25).
 */
export function pace(fn: () => void): { soon(): void; now(): void } {
  let pending: { cancel(): void } | undefined
  let next = 0
  const run = (): void => {
    pending?.cancel()
    pending = undefined
    const start = performance.now()
    try {
      fn()
    } finally {
      const end = performance.now()
      next = end + PLAN_GAP * (end - start)
    }
  }
  return {
    now: run,
    soon() {
      if (pending !== undefined) return
      const wait = next - performance.now()
      if (wait <= 0) {
        const t = setImmediate(run)
        pending = { cancel: () => clearImmediate(t) }
      } else {
        const t = setTimeout(run, wait)
        t.unref?.()
        pending = { cancel: () => clearTimeout(t) }
      }
    },
  }
}

/**
 * What an unmeasured task counts for in the worker ask (`dte({ unmeasured
 * })`): fixed, since a plan cannot know which worker it lands on
 * (2026-10-23: "by default, 2 cores, 4 gigs").
 */
const FRESH: Need = { cores: 2, memory: 4e9 }
/**
 * What it books: one free core, no memory (2026-10-23: "pack them
 * where we have free capability"). Simulated on main's graph with a third
 * of its tasks unmeasured, it ended at 161 s where a whole worker each
 * ended at 195 s; a quarter core packed a cold run's tasks 16 to a
 * 4-core worker and ended at 267 s.
 */
const PLACED = { cores: 1, memory: 0 }

function unmeasuredOf(u: DteOptions['unmeasured']): Need {
  if (u === undefined) return FRESH
  refuseUnknownOptions('dte() option "unmeasured"', u, UNMEASURED_KEYS)
  if (!(typeof u.cpu === 'number' && u.cpu > 0 && Number.isFinite(u.cpu)))
    refuse('unmeasured.cpu', 'a number above 0', u.cpu)
  const memory = bytes(u.memory)
  if (memory === undefined)
    refuse('unmeasured.memory', "bytes above 0 or a size such as '4GB'", u.memory)
  return { cores: u.cpu, memory: memory! }
}

/** A `dte()` option it cannot use, named with the value as written (a NaN as NaN, not null). */
function refuse(option: string, want: string, got: unknown): never {
  const said = typeof got === 'number' ? String(got) : (JSON.stringify(got) ?? String(got))
  throw new UserError(`dte() option "${option}" must be ${want}, got ${said}`)
}

/**
 * The persistent tasks `id` needs where it runs, as core hands them to a
 * `servers` executor: its dependencies that are servers, through groups,
 * and the servers they depend on.
 */
export function serversOf(nodes: ReadonlyMap<string, TaskNode> | undefined, id: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const stack = [...(nodes?.get(id)?.deps ?? [])]
  while (stack.length > 0) {
    const d = stack.pop()!
    if (seen.has(d)) continue
    seen.add(d)
    const n = nodes?.get(d)
    if (n === undefined) continue
    if (n.config.exec?.persistent !== undefined) out.push(d)
    else if (n.config.exec !== undefined) continue
    stack.push(...n.deps)
  }
  return out
}

/** What a task asks of a worker, from its history. */
export function needOf(r: TaskResources | undefined, ask: Need = FRESH): Need {
  // One that filled its worker, killed there or not: a whole bigger one.
  if (r !== undefined && (r.saturatedCores !== undefined || r.saturatedMemoryBytes !== undefined))
    return {
      cores: Infinity,
      memory: Infinity,
      // The side it did not fill is no reason to move: 0 there let any
      // worker with memory count as bigger, so it never moved.
      above: { cores: r.saturatedCores ?? Infinity, memory: r.saturatedMemoryBytes ?? Infinity },
      peak: r.maxPeakRssBytes,
    }
  // Unmeasured (new, or over before the Linux sandbox's first look, which
  // leaves no CPU): any free core, counted as `ask` when the run is sized.
  // A whole worker each left main's small#1 at 13% for three sub-second
  // tasks (2026-10-23: "we can't waste whole worker for one task").
  if (r?.maxCpuParallelism === undefined)
    return {
      ...PLACED,
      // A run that failed says no cores, but the memory it reached it needs: killed for memory
      // beside others and booked as none, a task was sent beside them again each run.
      memory: r?.maxPeakRssBytes ?? PLACED.memory,
      ask: { cores: ask.cores, memory: Math.max(ask.memory, r?.maxPeakRssBytes ?? 0) },
    }
  // The cores it keeps busy on average (`bookedCores`), as measured.
  return { cores: bookedCores(r.maxCpuParallelism), memory: r.maxPeakRssBytes ?? 0 }
}

const UNITS: Record<string, number> = {
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
}

/** `8GB`, `512MiB` or a byte count; undefined for anything else. */
export function bytes(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : undefined
  if (typeof v !== 'string') return undefined
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(v)
  const unit = m === null ? undefined : UNITS[m[2]!.toUpperCase()]
  const n = unit === undefined ? 0 : Number(m![1]) * unit
  // `'0GB'` is no more a size than `0`: a worker of no memory fits nothing beside.
  return n > 0 ? n : undefined
}

/** `argv` run here under `env`, signals passed on: its exit is this one's. */
async function again(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  const child = Bun.spawn([...argv], { env, stdio: ['inherit', 'inherit', 'inherit'] })
  const pass = (signal: 'SIGINT' | 'SIGTERM') => (): void => child.kill(signal)
  const onInt = pass('SIGINT')
  const onTerm = pass('SIGTERM')
  process.on('SIGINT', onInt)
  process.on('SIGTERM', onTerm)
  try {
    await child.exited
  } finally {
    process.off('SIGINT', onInt)
    process.off('SIGTERM', onTerm)
  }
  const signal = child.signalCode as keyof typeof constants.signals | null
  return child.exitCode ?? (signal === null ? 1 : 128 + constants.signals[signal])
}

/** A random (v4) UUID, as the relay takes: a run id no one can guess. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** `VX_DTE_RUN`, which turns distribution on. */
function givenRun(): string | undefined {
  const run = process.env['VX_DTE_RUN']
  if (run === undefined) return undefined
  // `export VX_DTE_RUN=$(uuidgen)` with no uuidgen sets it empty: the run
  // stayed here without a word.
  if (run.trim() === '') {
    throw new UserError(
      "VX_DTE_RUN is set but empty: set it to a random UUID, export VX_DTE_RUN=$(bun -e 'console.log(crypto.randomUUID())'), or unset it to run on this machine",
    )
  }
  if (!RUN_ID.test(run)) {
    throw new UserError(
      `VX_DTE_RUN is a random UUID, such as one \`bun -e 'console.log(crypto.randomUUID())'\` prints, so no one can guess the run: not ${JSON.stringify(run)}`,
    )
  }
  return run
}

/**
 * The workspace-relative paths changed since HEAD's first parent, the
 * working tree's changes included: none when git cannot say (no parent, a
 * shallow clone), and the run waits for its misses as before.
 */
export async function changedSinceParent(workspaceRoot: string): Promise<string[]> {
  try {
    const proc = Bun.spawn({
      cmd: ['git', 'diff', '--name-only', '-z', '--relative', '--no-renames', 'HEAD^', '--'],
      cwd: workspaceRoot,
      env: repoEnv(workspaceRoot),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return exit === 0 ? out.split('\0').filter((l) => l !== '') : []
    // quiet: a local git read; no files is the answer
  } catch {
    return []
  }
}

/**
 * The platform a task naming none runs on: `host`, when the sizes run it
 * and another. A worker of another platform then runs only the tasks that
 * name it, so they never wait behind the rest, and leaves when they are
 * done (2026-10-23). No size of `host`: the first size's, or no worker was
 * ever asked for and the run waited until killed.
 */
export function homeOf(sizes: readonly Size[], host: string): string | undefined {
  const of = new Set(sizes.filter((s) => s.max > 0).map((s) => s.platform))
  if (!of.has(host)) return [...of][0]
  return of.size > 1 ? host : undefined
}

/**
 * Why a relay url no route can be appended to is refused: past a `?` or
 * `#` every socket asked the relay's root, and one naming /v1 asked /v1/v1/….
 */
function unroutable(url: string): string | undefined {
  if (/[?#]/.test(url)) return 'takes no ?query or #fragment: each route is appended to it'
  if (/\/v1\/*$/.test(url)) return "is the relay's base, without /v1"
  return undefined
}

/** A relay URL as a refusal may print it: a `user:pass@` would reach the CI log. */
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
