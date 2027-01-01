// `vx dte worker`: one CI job's share of a run. It joins the run's relay
// with what its machine has, runs what the orchestrator sends in its own
// checkout, each at once: the orchestrator sends what fits the load each
// frame of this worker reports. A task's dependencies' files come from the workspace's
// cache by the keys its order names, and its own files and output go
// there under its key; the relay carries only orders and status.

import { existsSync, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { chmod, lstat, mkdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import os, { constants } from 'node:os'
import path from 'node:path'
import {
  hostPlatform,
  machineMemoryBytes,
  ui,
  machineParallelism,
  missingOutputs,
  reachedFolders,
  wholeTreeOf,
  writeIndexBlobs,
  restorableOutput,
  outputsMissingFacts,
  workerRuntime,
  isUserError,
  UserError,
  writtenMs,
  type CacheFacts,
  type CapturedChunk,
  type TaskArtifacts,
  type TreeUsage,
} from '@vzn/vx'
import { diskNow } from './disk-clock.js'
import { childrenCpuMs, describeCpu, readPs, topBetween } from './cpu-account.js'
import {
  bytesOf,
  TRAIL_LOG_BYTES,
  HOST_ENV,
  PART_LISTS,
  SETTINGS,
  type DepOrder,
  type WiredDep,
  type Load,
  type WorkerInfo,
  type RunOrder,
  type StartFile,
  type ToOrchestrator,
  type ToWorker,
  type WiredResult,
} from './messages.js'
import {
  firstBehind,
  leftUnder,
  names,
  namesPastLinks,
  pastLinks,
  outputFiles,
  pruneDirs,
  realOf,
  removeGone,
  foldersChanged,
  foldersOf,
  layFolders,
  putFoldersBack,
  removeLeft,
  trackedPastLinks,
} from './outputs.js'
import { containerOf, type Container } from './container.js'
import { serverFit } from './server-fit.js'
import {
  committedLinks,
  declaredFiles,
  type DeclaredFiles,
  fixedHead,
  type Git,
} from './declared.js'
import { changedFiles, snapshot, unfilter } from './tree.js'
import { sealWorker, type Proof } from './seal.js'
import { join, ORCHESTRATOR_SILENT, RelayError, unsent as unsentBy } from './wire.js'

type WorkerOptions = {
  relay: string
  run: string
  /** `WorkerSpawn.id`, when the run started it. */
  id?: string
  root: string
  token: () => Promise<string | undefined>
  /** `dte({ headers })`, on every dial. */
  headers?: Readonly<Record<string, string>>
  /** What admits it to the orchestrator's session: the run's key, or its CI identity. */
  proof: Proof
  /** The workspace's cache read under the facts it is handed (`CommandContext.artifactsFor`). */
  artifacts: (facts: () => CacheFacts | undefined) => TaskArtifacts
  /** The run is over before this worker joined: its CI stops the rest it holds (`DteAdapter.over`). */
  over?: () => Promise<void>
}

/**
 * Joins its run and serves it. One its orchestrator went silent on joins
 * again, as a worker that just came: main 612c755's mac#1 and 4ba95d2's
 * mac#3 each lost the orchestrator for 6 s mid-run, and the run went on
 * one Mac short (the run never asks a worker in place of one it lost to
 * silence). The checkout read once serves every join; a join the
 * orchestrator never answers ends it, as a run hung for good.
 */
export async function runWorker(opts: WorkerOptions): Promise<number> {
  const checkout = await readCheckout(opts)
  // One join silent before it is taken may join again; a taken one renews it.
  for (let spare = true; ;) {
    let silent = false
    const code = await serve(
      opts,
      checkout,
      (taken) => {
        silent = true
        spare = taken
      },
      spare,
    )
    if (!silent) return code
  }
}

async function readCheckout(opts: WorkerOptions) {
  // The tracked files as they are, as the run snapshots its own: HEAD's tree
  // let in a checkout whose prepare rewrote a tracked file, and the task built
  // from it was saved under the clean key. Its files first as the commit holds
  // them, as the run's key read them.
  await unfilter(opts.root)
  const base = await snapshot(opts.root)
  const tree = base.tree
  const changed = await changedFiles(opts.root, base)
  // Never an output, as core never cleans one: the checkout is the run's
  // commit, so this is the run's tracked set.
  const tracked = trackedFiles(opts.root)
  const cores = machineParallelism()
  const memory = machineMemoryBytes()
  const info: WorkerInfo = {
    v: 1,
    ...(opts.id === undefined ? {} : { id: opts.id }),
    cores,
    memory,
    platform: hostPlatform(),
    tree,
    ...(changed.length === 0 ? {} : { changed }),
    booted: Math.round(performance.timeOrigin),
  }
  return { base, tree, tracked, cores, memory, info }
}

async function serve(
  opts: WorkerOptions,
  { base, tracked, cores, memory, info }: Awaited<ReturnType<typeof readCheckout>>,
  /** The orchestrator went silent and this worker joins again; `taken` when this join was. */
  silenced: (taken: boolean) => void,
  /** Silent before this join is taken, it may join once more. */
  spare: boolean,
): Promise<number> {
  let me
  try {
    me = await sealWorker(
      (signed) => join(opts.relay, opts.run, 'worker', signed, opts.token, opts.headers),
      opts.run,
      opts.proof,
      { ...info },
    )
  } catch (err) {
    if (err instanceof RelayError && err.status === 410) {
      // The run ended before this worker came up: nothing is left for it, and
      // its CI job is no failure. One started by hand may have come before its
      // run, so it says so: an exit with no word left the run waiting on
      // nobody.
      if (opts.id === undefined) {
        ui.print(
          'err',
          ui.status(
            'warn',
            'vx dte worker',
            `the relay has no live run ${opts.run}: it ended, or has not started (start the run first, then its workers)`,
          ),
        )
      }
      await opts.over?.()
      return 0
    }
    throw err
  }
  // Read as the run reads: its refs, and what its remotes lent.
  let facts: CacheFacts | undefined
  const artifacts = opts.artifacts(() => facts)
  const running = new Map<string, AbortController>()
  /** Each order's deps sent ahead of its batch, until the batch comes. */
  const ahead = new Map<string, WiredDep[]>()
  /** Each dependency sent whole, by its task: an order after names it alone (`WiredDep`). */
  const known = new Map<string, DepOrder>()
  /** What each order's command starts from (`ToWorker`'s `start`), until its batch comes. */
  const starting = new Map<string, StartFile[]>()
  const work = new Set<Promise<void>>()
  let root = opts.root
  let realRoot = opts.root
  const myReal = realpathSync(opts.root)
  const load = loadMeter(undefined, undefined, undefined, { container: containerOf(), cores })
  const started = {
    at: performance.now(),
    self: process.cpuUsage(),
    children: childrenCpuMs(),
    ps: readPs(),
  }
  let tasksCpuMs = 0
  // Made before its servers are heard of: `onServer` reads the meters below.
  const rt = workerRuntime({
    root: opts.root,
    tasks: () => [...restored, ...placed].map(([task, d]) => ({ task, ...d })),
    onServer: (id, pid) => {
      if (pid === undefined) {
        serverTrees.drop(id)
        fit.gone(id)
        usersOf.delete(id)
        spawnedAt.delete(id)
      } else {
        spawnedAt.set(id, performance.now())
        serverTrees.watch(id, pid)
        usersOf.set(id, usersOf.get(id) ?? new Set())
      }
    },
  })
  const trees = treeMeter(rt.sample)
  // Its servers' trees, and which dependants each serves now: their CPU is
  // charged to those tasks, and each base reported (`serverFit`).
  const serverTrees = treeMeter(rt.sample)
  const fit = serverFit()
  const frame = (): Load => {
    const servers = fit.bases()
    const held: Record<string, number> = {}
    for (const id of usersOf.keys())
      if (serverTrees.memoryOf(id) > 0) held[id] = serverTrees.memoryOf(id)
    return {
      ...load.now(),
      // Its servers' too: the run's, not its system's.
      tasks: Math.round((trees.now() + serverTrees.now()) * 100) / 100,
      ...(Object.keys(servers).length === 0 ? {} : { servers }),
      ...(Object.keys(held).length === 0 ? {} : { held }),
      ...(Object.keys(starts).length === 0 ? {} : { starts }),
    }
  }
  // When each server it runs spawned, and how long after the first task
  // needing it did: the plan adds that to the task (main: test.live held
  // its worker 11 s before its command, and ended that far past the plan).
  const spawnedAt = new Map<string, number>()
  const starts: Record<string, number> = {}
  const usersOf = new Map<string, Set<string>>()
  let sampledAt = performance.now()
  const sampler = setInterval(() => {
    const at = performance.now()
    const ms = at - sampledAt
    sampledAt = at
    if (usersOf.size === 0) return
    const capped = load.now().cpu >= cores * FULL
    for (const [server, users] of usersOf)
      fit.sample(server, [...users], serverTrees.coresOf(server), ms, capped)
  }, TREE_EVERY_MS)
  sampler.unref?.()
  /**
   * Entries whose files are here, restored or run here, by key: tasks
   * started together wait on one restore, never run before it.
   */
  const present = new Map<string, Promise<void>>()
  /** Of `present`, which files each holds: a task that clears one makes it absent. */
  const holds = new Map<string, (file: string) => boolean>()
  /** Of `present`, the files each one's run removed, which laying it again removes again. */
  const removes = new Map<string, readonly string[]>()
  /**
   * The entries that name one of `files` are laid again for the next task that
   * needs them. So is one whose file such an entry removes: laid before, it
   * would be gone. `files` gets those too.
   */
  const dropHeld = (files: string[]): void => {
    for (let again = true; again;) {
      again = false
      for (const [key, held] of holds) {
        if (!files.some(held)) continue
        present.delete(key)
        holds.delete(key)
        files.push(...(removes.get(key) ?? []))
        again = true
      }
    }
  }
  /**
   * The files under its outputs each task left here, run or restored, with
   * their stamps then: a dependant reads them so, and its key names no others.
   */
  const lie = new Map<string, Promise<Map<string, Stamp>>>()
  const lay = (task: string, project: string, outputs: RunOrder['outputs']): void => {
    lie.set(
      task,
      outputFiles(opts.root, project, outputs)
        .then((files) => stampsOf(opts.root, files))
        // quiet: a walk that fails names none, and its dependants are withheld
        .catch(() => new Map<string, Stamp>()),
    )
  }
  /** What each task restored here declares: its entry may lay files over committed ones. */
  const restored = new Map<string, Pick<RunOrder, 'project' | 'outputs'>>()
  /** Those being laid now: a file there is still to come from the entry. */
  const laying = new Map<string, Pick<RunOrder, 'project' | 'outputs'>>()
  /** Tracked files each task's run here removed: its dependants find them gone as it left them. */
  const goneBy = new Map<string, ReadonlySet<string>>()
  /** Tracked files this checkout holds otherwise than the commit. */
  const edits = shared(() => changedTracked(opts.root, base.commit))
  const committedIn = new Map<string, readonly string[]>()
  /** The commit's files of a task's project, listed once: each task read every path of the repository. */
  const committedUnder = (m: RunOrder): readonly string[] => {
    let of = committedIn.get(m.project)
    if (of === undefined) {
      const at = m.project === '' ? '' : `${m.project}/`
      const nested = m.nested.map((n) => `${n}/`)
      of = [...tracked].filter((f) => f.startsWith(at) && !nested.some((n) => f.startsWith(n)))
      committedIn.set(m.project, of)
    }
    return of
  }
  const keyedFiles = declaredFiles(opts.root, tracked, rt)
  /** The files here that the run's checkout left out (`absent`): it took each key without them. */
  const absent = new Set<string>()
  let absentFiles: DeclaredFiles | undefined
  const unkeyedHere = async (m: RunOrder): Promise<string[]> => {
    if (absent.size === 0) return []
    absentFiles ??= declaredFiles(opts.root, absent, rt)
    const under = committedUnder(m).filter((f) => absent.has(f))
    return [...under, ...(await absentFiles.committed(m))].filter((f) =>
      keyedFiles.input(m, f, 'tracked'),
    )
  }
  /**
   * The commands running here. `writes`: the folder whose files it may write
   * ('' any), none when undefined. `met` once another that may write its
   * project ran beside it, `beside` once any did: one may write a file of a
   * project it depends on and put it back.
   */
  const commands = new Set<Command>()
  /** Where each server here runs: it may write there as long as it does. */
  const serverAt = new Map<string, string>()
  /** Where each task that ran here puts its files: an order after names it alone (`RunOrder.made`). */
  const placed = new Map<string, Pick<RunOrder, 'project' | 'outputs'>>()
  /** Puts back what each running task's failed command did to files others read; the uncached tasks to make again. */
  const undo = new Map<string, () => Promise<string[]>>()
  // Each task runs in a process group of its own, which a Ctrl-C or a CI
  // job's stop never reaches: a worker that died of the signal left its tasks running. So
  // it stops them, as `vx run` stops its own, and leaves. Once: a second
  // signal is the default's, the user saying "now".
  const quit = new AbortController()
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => (): void => {
    quit.abort(signal)
    for (const c of running.values()) c.abort(signal)
  }
  const onInt = onSignal('SIGINT')
  const onTerm = onSignal('SIGTERM')
  process.once('SIGINT', onInt)
  process.once('SIGTERM', onTerm)
  /** Aborted as this worker leaves: what runs here then is stopped, not ended. */
  const leaving = new AbortController()
  const quitCode = (): number => 128 + constants.signals[quit.signal.reason as 'SIGINT' | 'SIGTERM']
  /**
   * The run is over for this worker (410), its job no failure. An end on the
   * orchestrator's silence stops what runs here, and is said: three workers'
   * every task stopped in one second, each job green and silent, and the cause
   * was found only in the run's profile (CI).
   */
  // Taken by its orchestrator in this session: only then is a silence one to join again after.
  let welcomed = false
  // One started by hand that the run ends before taking says so, as one
  // with no live run does: a warm run's workers exited 0 without a word.
  const untaken = (): number => {
    if (!welcomed && opts.id === undefined)
      ui.print(
        'err',
        ui.status(
          'warn',
          'vx dte worker',
          `run ${opts.run} ended before it took this worker: nothing was left for it`,
        ),
      )
    return 0
  }
  const ended = (err: RelayError): number => {
    if (err.message === ORCHESTRATOR_SILENT) {
      // Silent before it took this worker: an orchestrator held ~10 s as its
      // workers joined lost every one, and a run with no adapter waited for a
      // worker for good. Joined again once; a join that again is never taken
      // ends. One an adapter started is the adapter's: the run fails fast
      // without it, as it would on a rejoin it had not yet heard.
      const again = welcomed || (spare && opts.id === undefined)
      if (again) silenced(welcomed)
      ui.print(
        'err',
        ui.status(
          'warn',
          'vx dte worker',
          (welcomed
            ? 'the orchestrator went silent: the tasks running here were stopped, and the run gives them to other workers'
            : 'the orchestrator went silent before it took this worker') +
            (again ? '; joining it again' : ''),
        ),
      )
      return 0
    }
    return untaken()
  }

  /** Saves the task's files (none when `bare`) and output under `key` and says so. */
  const reply = async (
    m: RunOrder,
    key: string,
    others: ReadonlySet<string> | undefined,
    res: WiredResult & { output: CapturedChunk[] },
    bare = false,
    foreign?: readonly string[],
  ): Promise<void> => {
    // Stopped by a signal, or by this worker leaving (its orchestrator went
    // silent): its end would fail the task in the run, which runs it again
    // elsewhere once this worker leaves. One such end reached the orchestrator
    // and failed the run.
    if (quit.signal.aborted || leaving.signal.aborted) return
    const began = Date.now()
    const { output, ...result } = res
    // Forced: the key keeps an entry it holds, so the run's machines restore
    // the fresh bytes under the run key.
    const keys = !bare && m.fresh === true && key === m.key ? [key, m.runKey] : [key]
    let stored: readonly CapturedChunk[] | void = undefined
    const save = (k: string): Promise<readonly CapturedChunk[] | void> =>
      artifacts.save(
        k,
        {
          id: m.task,
          projectDir: path.join(opts.root, m.project),
          command: m.command,
          outputs: bare ? { files: [], workspaceFiles: [] } : m.outputs,
          nestedProjectDirs: m.nested.map((n) => path.join(opts.root, n)),
          ...(others === undefined || others.size === 0 ? {} : { others }),
          foreign,
        },
        {
          output,
          durationMs: res.durationMs,
          ...(res.cpuMs === undefined ? {} : { cpuMs: res.cpuMs }),
          ...(res.peakRssBytes === undefined ? {} : { peakRssBytes: res.peakRssBytes }),
          env: m.env,
          ...(m.secret === undefined ? {} : { secret: m.secret }),
          // The run's own key is this run's alone; `key` as the probe found it.
          ...(k === m.runKey || (k === m.key && m.absent === true) ? { absent: true } : {}),
        },
      )
    try {
      for (const k of keys) stored = await save(k)
    } catch (err) {
      // Its outputs refused (a link out of the workspace or into .git): the
      // task fails, not this worker. Core keeps such a file and only saves no
      // entry, but here its files come back only through one. Taken as a
      // fault, it failed every worker it reached and the run with them.
      if (bare || !isUserError(err)) throw err
      // Nothing reads its files: it passes and says why, as one too big does.
      if (m.spare === true && res.exitCode === 0)
        return reply(m, refusedKey(m), undefined, { ...res, unsent: err.message }, true)
      return reply(
        m,
        m.runKey,
        undefined,
        { ...res, exitCode: 1, output: [...output, { text: `${err.message}\n`, err: true }] },
        true,
      )
    }
    // No remote took it after its tries: the run's other machines read the
    // remotes alone, so the task is this worker's fault, run elsewhere.
    const kept = Date.now()
    let saved = keys.at(-1)!
    let took = await artifacts.uploaded?.(saved)
    // Another job, or a worker the run gave up, stored its own build of the key
    // first: the run's machines take this one under the run's own key, or an
    // app built on it here ended beside the other library.
    if (took === 'held' && !bare && saved !== m.runKey) {
      saved = m.runKey
      keys.push(saved)
      stored = await save(saved)
      took = await artifacts.uploaded?.(saved)
    }
    if (took === false) {
      const why = await artifacts.refused?.(saved)
      if (why === undefined || bare)
        throw new Error(`no remote cache took its entry ${saved} (this worker's log says why)`)
      // No worker's upload would be taken: the task fails once, saying so, and
      // this worker goes on. As its fault, the task was built again on another
      // worker, and both left the run. Where nothing reads its files, it passes.
      const spare = m.spare === true && res.exitCode === 0
      const text = `${m.task}'s files cannot reach the run's other machines: ${why}\n`
      return reply(
        m,
        // `m.runKey` may hold the entry refused.
        refusedKey(m),
        undefined,
        spare
          ? { ...res, unsent: why }
          : { ...res, exitCode: res.exitCode || 1, output: [...output, { text, err: true }] },
        true,
      )
    }
    if (result.exitCode === 0)
      for (const k of keys) {
        present.set(k, Promise.resolve())
        holds.set(k, names(m.project, m.outputs))
      }
    // Before the run hears of it: a task sent here next reads what it should.
    const spoiled =
      result.exitCode !== 0 ||
      result.timedOut === true ||
      result.outputsMissing !== undefined ||
      refused(result.violations)
        ? ((await undo.get(m.task)?.()) ?? [])
        : []
    const copy = bare ? undefined : await artifacts.copyOf?.(saved)
    const endedAt = Date.now()
    const t = times.get(m.task)
    // Cancelled, its last lines go with it: a stopped run reads no remote.
    const last =
      running.get(m.task)?.signal.aborted === true && stored !== undefined
        ? lastOf(stored, TRAIL_LOG_BYTES)
        : undefined
    const end: ToOrchestrator = {
      type: 'end',
      task: m.task,
      key: saved,
      result: {
        ...result,
        ...(copy === undefined ? {} : { copy }),
        ...(took === true ? { sent: true as const } : {}),
        ...(took === undefined ? { unwritten: true as const } : {}),
        ...(spoiled.length === 0 ? {} : { spoiled }),
      },
      startedAt: t?.startedAt ?? endedAt,
      ranAt: t?.ranAt ?? endedAt,
      endedAt,
      spent: { check: began - (t?.ranAt ?? began), save: kept - began, upload: endedAt - kept },
      // Its output rides its end where the orchestrator ends it on that
      // alone: asked to trail, or with no file to bring home.
      ...((m.trail === true || m.outputs.files.length + m.outputs.workspaceFiles.length === 0) &&
      result.exitCode === 0 &&
      stored !== undefined &&
      bytesOf(stored) <= TRAIL_LOG_BYTES
        ? { log: [...stored] }
        : last === undefined
          ? {}
          : { log: last }),
      load: frame(),
    }
    for (const part of parts(end)) await say(part)
  }

  // A message the relay would not take is said, each kind once: a lost `ran` or
  // `held` left the run waiting on this worker for nothing.
  const said = new Set<string>()
  const unsent = (what: string): ((err: unknown) => void) =>
    unsentBy(
      (m) => {
        if (said.has(what)) return
        said.add(what)
        ui.print('err', ui.status('warn', 'vx dte worker', m))
      },
      what,
      'the orchestrator',
    )
  /** Each running task's times: begun, and its command's end once it ran. */
  const times = new Map<string, { startedAt: number; ranAt?: number }>()
  /** Tasks whose command ended, not said yet: each rides the next message. */
  const ran = new Set<string>()
  /** The last batch read: its report names what it runs as of that batch. */
  let batch = 0
  /**
   * `m` to the orchestrator in one frame with its machine's load, which
   * every frame carries, and each waiting `ran`: none is ever sent alone.
   */
  const say = (event: ToOrchestrator): Promise<void> => {
    const m = { ...event, load: { ...frame(), at: Date.now() } } as ToOrchestrator
    // Its `end` says it ran.
    if (m.type === 'end') ran.delete(m.task)
    const riding: ToOrchestrator[] = []
    for (const task of ran) {
      const t = times.get(task)
      if (t?.ranAt !== undefined)
        riding.push({ type: 'ran', task, startedAt: t.startedAt, ranAt: t.ranAt })
    }
    ran.clear()
    return me.send(
      'orchestrator',
      riding.length === 0 ? m : { type: 'together', messages: [...riding, m] },
    )
  }
  // A heartbeat with nothing said: its live report, which is how the
  // orchestrator hears it. Never a second in one: any message carries load.
  me.quiet(() => {
    void say({ type: 'report', running: [...running.keys()], batch, load: frame() }).catch(
      unsent('report'),
    )
  })
  /** Runs a task the orchestrator sent: it fits what this worker has free. */
  const start = (m: RunOrder, from: readonly StartFile[] = []): void => {
    const t: { startedAt: number; ranAt?: number } = { startedAt: Date.now() }
    times.set(m.task, t)
    const done = (): void => {
      if (t.ranAt !== undefined) return
      t.ranAt = Date.now()
      ran.add(m.task)
    }
    const p = runTask(m, from, done)
      .catch(async (err: unknown) => {
        // The task's own error (a sandbox this machine cannot host, an
        // `exec.sandbox` it refuses) fails it, as core fails it. Taken as a
        // fault, each worker it reached left the run, and unsandboxed tasks
        // failed with no worker left (docker()).
        if (isUserError(err)) {
          ui.print('err', ui.status('error', m.task, err.message))
          const res = { exitCode: 1, durationMs: 0, violations: [] }
          const output = [{ text: `${err.message}\n`, err: true }]
          const told = await reply(m, m.runKey, undefined, { ...res, output }, true).then(
            () => true,
            (e: unknown) => ((err = e), false),
          )
          if (told) return
        }
        const reason = err instanceof Error ? err.message : String(err)
        ui.print('err', ui.status('error', m.task, `could not run: ${reason}`))
        ran.delete(m.task)
        await say({ type: 'fault', task: m.task, reason }).catch(unsent('fault'))
      })
      .finally(() => {
        // Named in its reports until its end or fault is said: dropped before
        // a failure on its own error saved its end, a report sent meanwhile
        // gave the task to another worker as one this worker no longer ran.
        running.delete(m.task)
        work.delete(p)
        times.delete(m.task)
        undo.delete(m.task)
      })
    work.add(p)
  }

  /**
   * The PATH a task sent as its own (defined or keyed), behind the bins core
   * leads it with: the orchestrator's probes ran on it, so this worker's do.
   */
  const taskPath = (m: RunOrder): string | undefined => {
    if (m.path !== true) return undefined
    const entries = (swapRoots(m.env['PATH'] ?? '', [[root, opts.root]]) as string).split(':')
    const bin = (e: string) =>
      (e === opts.root || e.startsWith(`${opts.root}/`)) && e.endsWith('/node_modules/.bin')
    let i = 0
    while (i < entries.length && bin(entries[i]!)) i++
    return entries.slice(i).join(':')
  }

  /** Why this worker answers a keyed runtime fact otherwise: it runs no more. */
  let differing: string | undefined
  /** The first probe this machine answers otherwise than the orchestrator did, each learned once (`rt.probe`). */
  const runtimeDiffers = async (m: RunOrder): Promise<string | undefined> => {
    for (const r of m.runtime ?? []) {
      const dir = r.workspace === true ? '' : m.project
      const p = rt.probe(r.command, path.join(opts.root, dir), r.workspace === true, taskPath(m))
      // Its checkout root read as the run's: a path under it names the same
      // file there, as the task's env does. Compared raw, a probe of a
      // workspace tool's path failed every task on a worker checked out
      // elsewhere.
      const mine = swapRoots(await p, [[opts.root, root]])
      if (mine !== r.output)
        return `\`${r.command}\` answers ${JSON.stringify(mine)} on this worker, ${JSON.stringify(r.output)} on the run's machine, whose answer its key holds`
    }
    return undefined
  }

  /**
   * A dependency's restore makes its outputs exactly its entry, as a hit's
   * does: a file an earlier run or a build outside vx left under them (a
   * checkout the worker reuses) was read by its dependant, whose entry kept
   * the stray and replayed it everywhere. Not a tracked file, a nested
   * project's, or one an entry held here laid (each is in `holds` before
   * its restore writes).
   */
  const clearFor = async (d: DepOrder): Promise<void> => {
    const empty: string[] = []
    const under = await outputFiles(opts.root, d.project, d.outputs, empty)
    if (under.length === 0 && empty.length === 0) return
    const { cleared } = leftUnder(
      under,
      trackedPastLinks(opts.root, tracked),
      d.nested,
      [],
      d.outputs.workspaceFiles,
    )
    // Asked at each file: a restore begun meanwhile laid its files there.
    const another = (f: string): boolean => [...holds].some(([k, held]) => k !== d.key && held(f))
    const left: string[] = []
    for (const f of cleared)
      if (!another(f)) {
        await removeLeft(path.join(opts.root, f))
        left.push(f)
      }
    await pruneDirs(opts.root, d.project, d.outputs, d.nested, left, empty, (dir) =>
      another(`${dir}/x`),
    )
  }

  /** The files here that `m`'s key holds though git ignores them (`outright`), `held` aside. */
  const unlisted = async (
    m: RunOrder,
    held: readonly ((file: string) => boolean)[],
  ): Promise<string[]> => {
    if (m.named === undefined) return []
    // One named through a linked folder, git lists where it lies.
    const git = trackedPastLinks(opts.root, tracked)
    const found = new Set<string>()
    const heads = new Set(
      [
        ...m.named.files.map((g) => [fixedHead(g), m.project] as const),
        ...m.named.workspaceFiles.map((g) => [fixedHead(g), ''] as const),
      ].flatMap(([h, dir]) => (h === '' ? [] : [path.posix.join(dir, h)])),
    )
    await askNewIgnored(m.task, heads)
    for (const head of heads) {
      // Installed, it is the machine's, and thousands of files.
      if (git.has(head) || /(^|\/)node_modules(\/|$)/.test(head)) continue
      if (trackedDirs.has(head) && newIgnored.get(head) !== true) continue
      const st = statAt(path.join(opts.root, head))
      if (st === undefined) continue
      if (!st.isDirectory()) found.add(head)
      else
        for (const f of new Bun.Glob('**').scanSync({ cwd: path.join(opts.root, head), dot: true }))
          found.add(`${head}/${f}`)
    }
    const reads = names(m.project, m.named)
    // Named through a linked folder, an upstream's output is told by where it lies.
    const dirs = new Map<string, string>()
    const lies = (f: string): string => {
      const dir = path.dirname(f)
      let at = dirs.get(dir)
      if (at === undefined) {
        const real = realOf(path.join(opts.root, dir))
        dirs.set(dir, (at = real === undefined ? dir : path.relative(realOf(opts.root)!, real)))
      }
      return path.join(at, path.basename(f))
    }
    const heldHere = (f: string): boolean => held.some((of) => of(f))
    const out = [...found].filter(
      (f) => reads(f) && !git.has(f) && !heldHere(f) && !heldHere(lies(f)),
    )
    // Through a committed link git lists the link alone: what lies behind it is told by the link's name.
    for (const link of await (linked ??= committedLinks(opts.root)))
      for (const h of heads) {
        const below = h.startsWith(`${link}/`) ? h.slice(link.length + 1) : ''
        if (below === '' && h !== link && !link.startsWith(`${h}/`)) continue
        const real = realOf(path.join(opts.root, link, below))
        const to = real && path.relative(realOf(opts.root)!, real)
        if (!to || /^\.\.(\/|$)|(^|\/)node_modules(\/|$)/.test(to)) continue
        if (tracked.has(to) || trackedDirs.has(to)) continue
        const theirs = statAt(real)?.isDirectory()
          ? new Bun.Glob('**').scanSync({ cwd: real, dot: true })
          : ['']
        for (const f of theirs) {
          const as = path.posix.join(link, below, f)
          if (reads(as) && !held.some((of) => of(path.posix.join(to, f)))) out.push(as)
        }
      }
    return out
  }
  let linked: Promise<string[]> | undefined
  /** `files` but those `m` declares through a committed link. */
  const notMade = async (m: RunOrder, files: string[]): Promise<string[]> => {
    // quiet: with no list of links, none is taken for its own
    const links = await (linked ??= committedLinks(opts.root)).catch((): string[] => [])
    const through = (dir: string, globs: readonly string[]): string[] =>
      globs.filter((g) => {
        if (g.startsWith('!')) return true
        const at = path.posix.join(dir, fixedHead(g))
        return links.some((l) => at === l || at.startsWith(`${l}/`))
      })
    const made = namesPastLinks(opts.root, m.project, {
      files: through(m.project, m.outputs.files),
      workspaceFiles: through('', m.outputs.workspaceFiles),
    })
    return files.filter(
      (f) => !made(f) || (m.key !== undefined && keyedFiles.input(m, f, 'untracked')),
    )
  }

  /** Where the commands that ran here may write, and which tasks' they were. */
  const wroteIn = new Map<string, Set<string>>()
  const noteWrites = (at: string | undefined, task: string): void => {
    if (at !== undefined) wroteIn.set(at, (wroteIn.get(at) ?? new Set()).add(task))
  }
  /** Of folders git tracks a file in (`gen/.gitkeep`) and another task may write in: whether it ignores a new file there. */
  const newIgnored = new Map<string, boolean>()
  const askNewIgnored = async (task: string, heads: ReadonlySet<string>): Promise<void> => {
    const ask = [...heads].filter(
      (h) =>
        trackedDirs.has(h) &&
        !newIgnored.has(h) &&
        [...wroteIn].some(([at, by]) => writesIn(at, h) && (by.size > 1 || !by.has(task))),
    )
    if (ask.length === 0 || (await answerNewIgnored(ask)) || ask.length === 1) return
    // One past a link, which git refuses, fails them all.
    await Promise.all(ask.map((h) => answerNewIgnored([h])))
  }
  const answerNewIgnored = async (ask: readonly string[]): Promise<boolean> => {
    const p = Bun.spawn(['git', 'check-ignore', '-z', '--stdin'], {
      cwd: opts.root,
      stdin: new Blob([ask.map((h) => `${h}/${NEW_NAME}\0`).join('')]),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [out, exit] = await Promise.all([new Response(p.stdout).text(), p.exited])
    if (exit !== 0 && exit !== 1) return false
    const hit = new Set(out.split('\0'))
    for (const h of ask) newIgnored.set(h, hit.has(`${h}/${NEW_NAME}`))
    return true
  }

  /** The folders git tracks a file under. */
  const trackedDirs = new Set<string>()
  for (const f of tracked)
    for (let d = path.posix.dirname(f); d !== '.' && !trackedDirs.has(d); d = path.posix.dirname(d))
      trackedDirs.add(d)

  /** What git says of a file under `outputs` of a task in `project`, as the checkout is now. */
  const gitOf = async (project: string, outputs: RunOrder['outputs']) => {
    const listed = new Set(
      await untrackedIn(opts.root, [outputs.workspaceFiles.length > 0 ? '' : project]),
    )
    const unsaid = listed.has('.')
    return (f: string): Git =>
      tracked.has(f) ? 'tracked' : unsaid || listed.has(f) ? 'untracked' : 'ignored'
  }

  /** One digest of what `m` left under its outputs that a key of the run may name; undefined for none. */
  const digestOf = async (m: RunOrder): Promise<string | undefined> => {
    const left = [...((await lie.get(m.task))?.keys() ?? [])]
    if (left.length === 0) return undefined
    const git = await gitOf(m.project, m.outputs)
    const files = left
      .filter((f) => (m.readBy ?? []).some((k) => keyedFiles.by(k, f, git(f))))
      .sort()
    if (files.length === 0) return undefined
    const h = new Bun.CryptoHasher('sha256')
    for (const f of files) {
      const at = path.join(opts.root, f)
      const link = statAt(at)?.isSymbolicLink() === true
      h.update(`${f}\0${link ? 'l' : 'f'}\0`)
      // One gone meanwhile has no bytes.
      h.update(
        link
          ? await readlink(at)
          : await Bun.file(at)
              .bytes()
              // quiet: it is gone
              .catch(() => ''),
      )
      h.update('\0')
    }
    return h.digest('hex').slice(0, 32)
  }

  /** Whether a file is a committed one of `m`'s outputs that no upstream's outputs name. */
  const committedOf = (
    m: RunOrder,
    upstream: readonly ((file: string) => boolean)[],
  ): ((file: string) => boolean) => {
    const own = names(m.project, m.outputs)
    return (f) =>
      own(f) &&
      leftUnder([f], tracked, m.nested, upstream, m.outputs.workspaceFiles).committed.length === 1
  }

  /**
   * After `m`'s command failed: its committed outputs as the commit has them,
   * their folders as it found them (`folders`), and what it changed of its
   * upstreams' files (`found`, their stamps before it) taken away with their entries' marks, so each is laid again for the
   * next task here. Returns the uncached ones, which must run again: on one
   * machine a retry starts from what the first try did, and so does the next
   * task of a worker whose retry went elsewhere.
   */
  const undone = async (
    m: RunOrder,
    upstream: readonly ((file: string) => boolean)[],
    found: ReadonlyMap<string, Stamp>,
    folders: ReadonlyMap<string, number>,
  ): Promise<string[]> => {
    // One it closed is not walked.
    await putFoldersBack(opts.root, folders, true)
    const under = await outputFiles(opts.root, m.project, m.outputs)
    const git = trackedPastLinks(opts.root, tracked)
    const { held } = leftUnder(under, git, m.nested, upstream, m.outputs.workspaceFiles)
    const is = await stamps(
      opts.root,
      held.map((f) => path.join(opts.root, f)),
    )
    const changed = new Set(
      [...found]
        .filter(([f, was]) => !sameStamp(was, is.get(f)))
        .map(([f]) => path.relative(opts.root, f)),
    )
    const here = held.filter((f) => changed.has(f) || !found.has(path.join(opts.root, f)))
    for (const f of here) {
      changed.add(f)
      await removeLeft(path.join(opts.root, f))
    }
    await pruneDirs(opts.root, m.project, m.outputs, m.nested, here, [], () => false)
    const mine = committedOf(m, upstream)
    await putBack(opts.root, base.commit, (f) => mine(f) || changed.has(f))
    await putFoldersBack(opts.root, folders)
    if (changed.size === 0) return []
    const theirs = [...changed]
    dropHeld(theirs)
    return (m.made ?? []).filter((id) => {
      const at = placed.get(id)
      if (at === undefined || m.deps.some((d) => d.task === id)) return false
      return theirs.some(names(at.project, at.outputs))
    })
  }

  const runTask = async (
    m: RunOrder,
    from: readonly StartFile[],
    free: () => void,
  ): Promise<void> => {
    const again = placed.has(m.task)
    // A run of it here supersedes what an earlier one left.
    lie.delete(m.task)
    placed.set(m.task, { project: m.project, outputs: m.outputs })
    const stop = new AbortController()
    running.set(m.task, stop)
    // A fact the run's keys hold answers otherwise here: this worker runs
    // nothing of the run, and the orchestrator refuses it, as another tree.
    if (differing !== undefined) return
    // Downloaded side by side and laid one by one, each after its own
    // dependencies: an app on 11 saved libraries of 1 s each waited 11 s.
    let above: Promise<unknown> = Promise.resolve()
    const coming: Promise<unknown>[] = []
    const all = new Map<string, Promise<void>>()
    // What each one laid now declares: it may lie over a later one here already.
    const over: { at: number; held: (file: string) => boolean }[] = []
    for (const [at, d] of m.deps.entries()) {
      const here = present.get(d.key)
      if (here !== undefined && over.length === 0) {
        all.set(d.key, here)
        above = Promise.allSettled([above, here])
        continue
      }
      const after = above
      const restore = () =>
        artifacts
          .restore(d.key, {
            id: d.task,
            projectDir: path.join(opts.root, d.project),
            command: '',
            outputs: d.outputs,
            ...(d.copy === undefined ? {} : { copy: d.copy }),
            before: async () => {
              await after
              // Not before its turn: one laid earlier would spare what an older run left there.
              holds.set(d.key, names(d.project, d.outputs))
              if (d.removed !== undefined) removes.set(d.key, d.removed)
              laying.set(d.task, { project: d.project, outputs: d.outputs })
              await clearFor(d)
              // A committed or upstream's file its run removed: this checkout has
              // it still, and it may stand where the entry holds another kind.
              const its = names(d.project, d.outputs)
              if (d.removed !== undefined) await removeGone(opts.root, d.removed, its)
              if (d.folders !== undefined) await layFolders(opts.root, d.folders, its, 'before')
            },
          })
          .then(async (log) => {
            if (log === null)
              throw new UserError(
                `${d.task}'s entry ${d.key}, as the run has it, is in no cache this worker reads`,
              )
            if (d.folders !== undefined)
              await layFolders(opts.root, d.folders, names(d.project, d.outputs), 'after')
            lay(d.task, d.project, d.outputs)
            goneBy.set(d.task, new Set(d.removed))
            restored.set(d.task, { project: d.project, outputs: d.outputs })
          })
          .finally(() => void laying.delete(d.task))
      let got: Promise<void>
      if (here === undefined) {
        const room = coming[coming.length - DOWNLOADS_AT_ONCE]
        got = Promise.resolve(room).then(restore)
        over.push({ at, held: names(d.project, d.outputs) })
      } else {
        // One before it was asked for twice (its copy was not the run's) and is
        // laid only now: over this one's files, the app read the older page.
        got = Promise.all([here, after]).then(async () => {
          const files = [...((await lie.get(d.task))?.keys() ?? [])]
          const under = over.filter((o) => o.at < at)
          if (!files.some((f) => under.some((o) => o.held(f)))) return
          over.push({ at, held: names(d.project, d.outputs) })
          await restore()
        })
      }
      present.set(d.key, got)
      all.set(d.key, got)
      // quiet: awaited below, where its error is the task's fault
      const settled = got.catch(() => {
        if (present.get(d.key) === got) present.delete(d.key)
      })
      coming.push(settled)
      above = settled
    }
    for (const d of m.deps) {
      try {
        await all.get(d.key)
      } catch (err) {
        // No worker reads it either: the task fails, naming it. Taken as a
        // fault, each worker it reached was dropped and the run waited on a
        // worker that never came.
        // The others laid first: the run may send one of these tasks here next.
        await Promise.allSettled(all.values())
        if (!isUserError(err)) throw err
        ui.print('err', ui.status('error', m.task, err.message))
        const res = { exitCode: 1, durationMs: 0, violations: [], unread: [d.key] }
        await reply(
          m,
          m.runKey,
          undefined,
          { ...res, output: [{ text: `${err.message}\n`, err: true }] },
          true,
        )
        return
      }
    }
    // With its dependencies' files here: a probe may ask a tool one of them builds.
    const differs = await runtimeDiffers(m)
    if (differing !== undefined) return
    if (differs !== undefined) {
      differing = differs
      await say({ type: 'differs', task: m.task, reason: differs }).catch(unsent('differs'))
      return
    }
    // An earlier task's files under these outputs would ship as this one's. A
    // tracked file or a nested project's is none of them: cleared, a
    // committed file under `gen/**` was gone for the task's dependants. Nor
    // is a dependency's: an additive task (outputs over its upstream's tree)
    // found the files it builds on gone.
    // An uncached one's untracked files are judged by who wrote them last (`made`).
    const cachedDeps = m.deps
      .filter((d) => m.made?.includes(d.task) !== true)
      .map((d) => names(d.project, d.outputs))
    const upstream = [
      ...cachedDeps,
      ...(m.made ?? []).flatMap((id) => {
        const at = placed.get(id)
        return at === undefined ? [] : [names(at.project, at.outputs)]
      }),
    ]
    /** The same by where each output lies, for one declared through a link (`dist -> build`). */
    const upstreamPastLinks = (): ((file: string) => boolean)[] =>
      [
        ...m.deps,
        ...(m.made ?? []).flatMap((id) => {
          const at = placed.get(id)
          return at === undefined ? [] : [at]
        }),
      ].map((d) => namesPastLinks(opts.root, d.project, d.outputs))
    // Its last run here (a retry, a copy made again) left its committed
    // outputs as it wrote them: this one starts from the commit's, as the first did.
    if (again) await putBack(opts.root, base.commit, committedOf(m, upstream))
    const empty: string[] = []
    const under = await outputFiles(opts.root, m.project, m.outputs, empty)
    const {
      cleared,
      held: upstreams,
      committed,
    } = leftUnder(
      under,
      trackedPastLinks(opts.root, tracked),
      m.nested,
      upstream,
      m.outputs.workspaceFiles,
    )
    // An upstream's file it leaves as it found it is not its entry's: one
    // saved there replayed the upstream's old bytes over its new ones on a
    // hit that did not fold the upstream's key.
    const found = await stamps(
      opts.root,
      upstreams.map((f) => path.join(opts.root, f)),
    )
    // A committed file under its outputs it deletes is gone here, not there:
    // no restore removes one. Nor one laid below for its start alone: the run lays it too.
    // Nor one the run's machine sent for its start.
    const sent = from.filter((f) => f.as !== 'gone').map((f) => f.file)
    const mine = [...new Set([...committed, ...Object.keys(m.committed ?? {}), ...sent])].map((f) =>
      path.join(opts.root, f),
    )
    dropHeld([...cleared])
    for (const f of cleared) await removeLeft(path.join(opts.root, f), true)
    await pruneDirs(
      opts.root,
      m.project,
      m.outputs,
      m.nested,
      cleared,
      empty,
      (dir) => [...upstream, ...holds.values()].some((held) => held(`${dir}/x`)),
      true,
    )
    // This checkout holds what the last build left in a committed output: the
    // key folds the commit's, and a command that adds to it starts from those.
    if (m.committed !== undefined)
      writeIndexBlobs(
        new Map(Object.entries(m.committed).map(([f, blob]) => [path.join(opts.root, f), blob])),
      )
    if (from.length > 0) await layStarts(opts.root, from)
    // An entry holds its files and the rights of the folders on the way to them. Another of
    // an upstream's it removes or closes (`chmod 700 dist/keys`) is in none: saved, every hit
    // gave it back as the upstream left it (2026-12-26).
    const folders = await foldersOf(opts.root, upstreams, empty, names(m.project, m.outputs))
    const wasPast = pastLink(opts.root)
    const inPlace = new Set([...found.keys(), ...mine].filter((f) => !wasPast(f)))
    // Built here: the walls, real paths and grants are this machine's.
    const serves = (m.servers ?? []).map((sv) => sv.task)
    // Counted a user once its server is up: `onServer` makes the set.
    const using = (): void => {
      for (const sv of serves) usersOf.get(sv)?.add(m.task)
    }
    // Built here: the walls, real paths and grants are this machine's.
    const prepared = await rt.prepare({
      taskId: m.task,
      projectDir: path.join(opts.root, m.project),
      nested: m.nested.map((n) => path.join(opts.root, n)),
      command: m.command,
      forwardArgs: [],
      cwd: path.join(opts.root, m.cwd),
      env: localEnv(m.env, root, opts.root, m.unset, m.path === true),
      envDefine: Object.fromEntries((m.defined ?? []).map((k) => [k, m.env[k] ?? ''])),
      signal: stop.signal,
      onSpawn: (pid) => {
        for (const sv of serves) {
          const at = spawnedAt.get(sv)
          if (at !== undefined && starts[sv] === undefined)
            starts[sv] = Math.round(performance.now() - at)
        }
        using()
        trees.watch(m.task, pid)
      },
      outputs: m.outputs,
      ...(m.timeoutMs === undefined ? {} : { timeoutMs: m.timeoutMs }),
      ...(m.sandbox === undefined
        ? {}
        : {
            sandbox: {
              config: m.sandbox.config,
              ...(m.sandbox.keyed === undefined
                ? {}
                : { keyed: m.sandbox.keyed.map((k) => path.join(opts.root, k)) }),
              // Listed here, now that its dependencies are restored.
              readable: (m.sandbox.readable ?? []).map((d) => ({
                taskId: d.task,
                projectDir: path.join(opts.root, d.project),
                outputs: { files: d.files, workspaceFiles: d.workspaceFiles ?? [] },
              })),
            },
          }),
      ...(m.servers === undefined
        ? {}
        : {
            servers: m.servers.map((s) => ({
              taskId: s.task,
              command: s.command,
              cwd: path.join(opts.root, s.cwd),
              env: localEnv(s.env, root, opts.root, s.unset, s.path === true),
              ...(s.secret === undefined ? {} : { secret: s.secret }),
              ...(s.readyWhen === undefined ? {} : { readyWhen: s.readyWhen }),
              ...(s.timeoutMs === undefined ? {} : { timeoutMs: s.timeoutMs }),
            })),
          }),
    })
    // An untracked file under its project is one the orchestrator's key never
    // read (it refuses one it keys), yet the command may: one a checkout left
    // built into the output saved under the clean key, and every later run
    // restored it. Listed before the command, so a file the task writes is
    // not taken for one it read.
    const strays = await untrackedUnder(opts.root, m, [names(m.project, m.outputs), ...cachedDeps])
    // What its upstreams left here, taken before its command: a write of its
    // own is never taken for theirs.
    const lies = await Promise.all(
      [...m.deps.map((d) => d.task), ...(m.made ?? [])].flatMap((id) => lie.get(id) ?? []),
    )
    const reach = rt.writes({
      projectDir: path.join(opts.root, m.project),
      nested: m.nested.map((n) => path.join(opts.root, n)),
      sandbox: m.sandbox?.config,
    })
    for (const sv of m.servers ?? []) serverAt.set(sv.task, sv.cwd)
    const command: Command = {
      writes: reach === 'none' ? undefined : reach === 'workspace' ? '' : m.project,
      project: m.project,
      met:
        [...usersOf.keys()].some((sv) => writesIn(serverAt.get(sv), m.project)) ||
        [...commands].some((c) => mayWrite(c.writes, m.project)),
      beside: commands.size > 0,
    }
    for (const c of commands) {
      c.beside = true
      if (
        mayWrite(command.writes, c.project) ||
        (m.servers ?? []).some((sv) => writesIn(sv.cwd, c.project))
      )
        c.met = true
    }
    commands.add(command)
    noteWrites(command.writes, m.task)
    for (const sv of m.servers ?? []) noteWrites(sv.cwd, sv.task)
    undo.set(m.task, () => undone(m, upstream, found, folders))
    const ranFrom = diskNow(opts.root, 10)
    ui.print('out', ui.status('info', m.task, ui.dim('running')))
    const crowd = load.mark()
    const {
      outputs: _,
      stdout: _o,
      stderr: _e,
      output,
      foreignOutputs,
      ...res
    } = await prepared
      .run()
      .catch((err: unknown) => {
        trees.drop(m.task)
        throw err
      })
      .finally(() => {
        commands.delete(command)
        for (const sv of serves) usersOf.get(sv)?.delete(m.task)
      })
    trees.drop(m.task, res.cpuMs)
    tasksCpuMs += res.cpuMs ?? 0
    // What its servers did for it: its CPU as history books it.
    const served = fit.take(m.task)
    const cpuShare = load.shareSince(
      crowd,
      res.cpuMs === undefined || !(res.durationMs > 0) ? undefined : res.cpuMs / res.durationMs,
    )
    // Its command is done: saving its outputs to the cache is the network's
    // time, and its cores are the next task's (main: workers booked 3.7 cores
    // and used 2.4).
    free()
    const took = ui.dim(`${Math.round(res.durationMs)}ms`)
    ui.print(
      'out',
      res.exitCode === 0
        ? ui.status('ok', m.task, took)
        : ui.status('error', m.task, [`exit ${res.exitCode} `, took]),
    )
    // A bind the task never wrote is not its output. By size alone, an empty
    // stamp the task wrote was taken too and saved as no file.
    await prepared.sweep()
    // Core's rule for a run here, checked where the files are: a declared
    // output the command never wrote fails the task, and its entry was a
    // hit for every run after.
    const foreign = foreignOutputs ?? []
    const outputsMissing =
      res.exitCode === 0
        ? missingOutputs([
            {
              base: path.join(opts.root, m.project),
              globs: m.outputs.files,
              nestedDirs: [...m.nested.map((n) => path.join(opts.root, n)), ...foreign],
            },
            {
              base: opts.root,
              globs: m.outputs.workspaceFiles,
              nestedDirs: foreign,
              scope: 'workspace',
            },
          ])
        : []
    // Why, read here: the orchestrator's disk lacks what the command wrote.
    const outputsWhy =
      outputsMissing.length === 0
        ? {}
        : outputsMissingFacts(outputsMissing, [
            { base: path.join(opts.root, m.project), globs: m.outputs.files },
            { base: opts.root, globs: m.outputs.workspaceFiles },
          ])
    if (outputsMissing.length > 0)
      ui.print('err', ui.status('error', m.task, `no file matched ${outputsMissing.join(', ')}`))
    // `dist/*` takes `dist/assets` only while empty (core's rule). A run here
    // keeps its files and saves no entry; from a worker they come back only
    // through one, which would lack them, so the task fails and says why.
    const reached = res.exitCode === 0 && outputsMissing.length === 0 ? leftOut(opts.root, m) : ''
    if (reached !== '') {
      if (m.spare === true)
        return reply(
          m,
          refusedKey(m),
          undefined,
          { ...res, output, violations: [], unsent: reached },
          true,
        )
      ui.print('err', ui.status('error', m.task, reached))
      return reply(
        m,
        m.runKey,
        undefined,
        {
          ...res,
          exitCode: 1,
          violations: [],
          output: [...output, { text: `${reached}\n`, err: true }],
        },
        true,
      )
    }
    // Its violations name the orchestrator's paths. As JSON first: the swap
    // round-trips them through JSON, which leaves a Date a string.
    // Each path as this checkout holds it: the orchestrator's disk lacks
    // what the task left here, and its `fix:` read a stray write there as
    // missing and granted the whole project.
    const back = swapRoots(
      res.violations.map((v) => ({
        ...v,
        ...(v.path === undefined ? {} : { entry: entryAt(v.path) }),
        timestamp: v.timestamp.toISOString(),
      })),
      [
        [myReal, realRoot],
        [opts.root, root],
      ],
    )
    // Only a success the sandbox found nothing wrong with is the task's
    // entry; anything else is kept where no lookup finds it. A 0 past the
    // timeout (a trapped SIGTERM) failed, and saved under the key the next
    // run hit it green. A process it left running may still write its
    // outputs: core saves no entry, nor does this. Nor for one the run
    // cancelled: a trapped SIGTERM's 0 was a stopped run's half-done task,
    // and the next run hit it. A tracked file it changed under its project (a
    // formatter's input) is one the orchestrator's disk never shows: its key
    // read the file as checked out, and the entry built from the rewrite was
    // the next run's hit. Core withholds its own save if the key read it;
    // this entry is withheld for any. Nor for an additive task that removed
    // an upstream's file: a hit left the file in place, and core saves none
    // once this machine removes it too. Nor for one that removed a committed
    // file under its outputs: a hit leaves that in place too. Nor for one a
    // server crashed under: built against a dead server, as core saves none.
    // A file an upstream wrote here (a codegen's output, untracked or
    // committed) is no stray or edit of this task's while it is as the
    // upstream left it: the run keyed it after those files landed there. One
    // only restored here is not marked: a restore keeps a file holding its
    // bytes, and says nothing of what it wrote.
    // A file the command added (a snapshot) is no output either: core says
    // whether the key's globs match it. Tracked files are asked of the whole
    // checkout: one another task here changed is in this key too when an
    // input names it, or a dependency's does.
    const own = names(m.project, m.outputs)
    // One beside it may have changed a file its key names in a project it
    // depends on, and put it back or added it: read as the committed one, its
    // result was the next run's hit.
    const theirs = command.beside ? await keyedFiles.committed(m) : []
    // One listing for both: git reads the whole index for each.
    const read = command.beside ? keyedFiles.projects(m) : []
    const [edited, listed] = await Promise.all([
      edits(),
      untrackedIn(opts.root, [...new Set([m.project, ...read])]),
    ])
    const unnamed = unheldUnder(m, listed, [own, ...cachedDeps])
    const added = listed.filter((f) => f === '.' || read.some((p) => isUnder(f, p)))
    const since = (f: string): boolean =>
      !own(f) && !cachedDeps.some((of) => of(f)) && writtenSince(path.join(opts.root, f), ranFrom)
    // An output declared through a committed link (`dist -> build`) is listed
    // where it lies. One the key names as an input is a change all the same.
    const left = unnamed.length === 0 ? unnamed : await notMade(m, unnamed)
    // `src/**/*.txt` names what lies behind a link made here, not the link.
    const behind: string[] = []
    if (m.key !== undefined)
      for (const f of new Set([...left, ...added.filter(since)])) {
        if (keyedFiles.input(m, f, 'untracked')) continue
        const read = await firstBehind(opts.root, path.join(opts.root, f), (rel) =>
          keyedFiles.input(m, `${f}/${rel}`, 'untracked'),
        )
        if (read !== undefined) behind.push(`${f}/${read}`)
      }
    const raw = new Set([
      ...edited.filter((f) => f === '.' || !own(f)),
      ...strays,
      ...left,
      ...behind,
      // Written and put back while it ran, as a `prepack` does its
      // `package.json`: git sees nothing, and the command may have read it.
      // Under `'mutable'` only another command's write counts.
      ...(m.rewrites === undefined || (m.rewrites === 'mutable' && command.met)
        ? committedUnder(m).filter((f) => !own(f) && writtenSince(path.join(opts.root, f), ranFrom))
        : []),
      ...theirs.filter(since),
      ...added.filter((f) => f === '.' || (since(f) && keyedFiles.input(m, f, 'untracked'))),
      // Named in its inputs, ignored by git, made by no task it depends on:
      // the run's machine, where it is absent, took the key without it.
      ...(await unlisted(m, [own, ...upstream, ...upstreamPastLinks()])),
      // Committed, and left off the run's disk by its sparse checkout: the same.
      ...(await unkeyedHere(m)).filter((f) => !own(f)),
    ])
    const at = stampsOf(opts.root, raw)
    // Declared through a link, an upstream's file is noted by that name
    // (`dist/v`), and git lists it where it lies (`build/v`).
    const past = pastLinks(opts.root)
    let lying: Map<string, Stamp>[] | undefined
    const asLeft = (f: string): boolean => {
      const held = (was: Map<string, Stamp>): boolean =>
        was.has(f) && sameStamp(was.get(f)!, at.get(f))
      if (lies.some(held)) return true
      lying ??= lies.map(
        (was) =>
          new Map(
            [...was].flatMap(([name, stamp]): [string, Stamp][] => {
              const real = past(name)
              return real === undefined ? [] : [[real, stamp]]
            }),
          ),
      )
      return lying.some(held)
    }
    const isPast = pastLink(opts.root)
    const there = (f: string): boolean => !isPast(path.join(opts.root, f))
    const changed = [...raw].filter(
      (f) =>
        !asLeft(f) &&
        // Gone, as an upstream's run left it here or its entry had it: what
        // lies behind a link in its folder's place is another file.
        ((at.has(f) && there(f)) ||
          ![...m.deps.map((d) => d.task), ...(m.made ?? [])].some((id) => goneBy.get(id)?.has(f))),
    )
    // Nor is a dependency's output another task, or this one, changed here
    // the one its key names: core's `upstreamOutputsHeld`, for a run here.
    // One it depends on through others too: its command reads that as well.
    const claims = new Map(
      [...m.deps.map((d) => d.task), ...(m.made ?? [])].flatMap(
        (id): [string, (file: string) => boolean][] => {
          const d = m.deps.find((x) => x.task === id) ?? placed.get(id)
          return d === undefined ? [] : [[id, names(d.project, d.outputs)]]
        },
      ),
    )
    const rebuilt = new Set<string>()
    for (const id of claims.keys()) {
      const was = (await lie.get(id)) ?? new Map<string, Stamp>()
      const is = stampsOf(opts.root, was.keys())
      for (const [f, st] of was)
        if (
          !sameStamp(st, is.get(f)) &&
          !raw.has(f) &&
          !own(f) &&
          ![...claims].some(([other, held]) => other !== id && held(f))
        )
          rebuilt.add(f)
    }
    changed.push(...rebuilt)
    // Its own copy of an uncached task, other than the one the run took: a
    // key that names its files names that one's bytes.
    const other = new Set<string>()
    for (const id of m.differs ?? []) {
      const files = [...((await lie.get(id))?.keys() ?? [])]
      const d = placed.get(id)
      if (files.length === 0 || d === undefined) continue
      const git = await gitOf(d.project, d.outputs)
      for (const f of files)
        if (!raw.has(f) && !rebuilt.has(f) && keyedFiles.input(m, f, git(f))) other.add(f)
    }
    changed.push(...other)
    const now = await stamps(opts.root, [...found.keys(), ...mine])
    const others = unchanged(found, now)
    // A link where its folder was leads to another file: this one went.
    const removed = [...found.keys(), ...mine]
      .filter((f) => !now.has(f) || (inPlace.has(f) && isPast(f)))
      .map((f) => path.relative(opts.root, f))
    goneBy.set(m.task, new Set(removed))
    const refoldered = await foldersChanged(opts.root, folders)
    const wrote =
      refoldered.length === 0
        ? []
        : // quiet: one it closed to this user is not listed, and its result not saved
          (await outputFiles(opts.root, m.project, m.outputs).catch(() => [])).filter(
            (f) => !others.has(path.join(opts.root, f)),
          )
    const unheld = refoldered.some(([d]) => !wrote.some((f) => f.startsWith(`${d}/`)))
    // A committed file reached through a linked output directory (`dist ->
    // build`): no key names it (git lists `build/logo.txt`), so an entry
    // holding it replayed the old bytes over a newer commit. Core saves no
    // such entry; nor does this.
    const linked = committed.filter((f) => !tracked.has(f))
    // One another task changed that nothing its key folds declares is not in it.
    const ofIt = new Set([...strays, ...left, ...behind, ...added, ...rebuilt, ...other])
    let unkeyed = false
    const outputsOf = new Map<string, (file: string) => boolean>()
    /** Whether another task's output lies in `f` as that task left it, or is still to: the run has it from there. */
    const anothers = async (f: string): Promise<boolean> => {
      for (const [id, d] of [...laying, ...placed, ...restored]) {
        if (id === m.task) continue
        let its = outputsOf.get(id)
        if (its === undefined)
          outputsOf.set(id, (its = namesPastLinks(opts.root, d.project, d.outputs)))
        if (!its(f)) continue
        const lay = await lie.get(id)
        const was = lay?.get(f) ?? [...(lay ?? [])].find(([name]) => past(name) === f)?.[1]
        const is = stampsOf(opts.root, [f]).get(f)
        if (
          laying.has(id) ||
          lay === undefined ||
          (was ? sameStamp(was, is) : !(is && there(f)) && goneBy.get(id)?.has(f) === true)
        )
          return true
      }
      return false
    }
    // What the run hears of: not what an earlier task there changed and its key does not name.
    const told: string[] = []
    const fresh = new Set([...left, ...strays])
    for (const f of changed) {
      const as =
        f === '.' || ofIt.has(f)
          ? f
          : m.key === undefined
            ? undefined
            : await keyedFiles.named(m, f)
      if (as !== undefined) unkeyed = true
      // A new file another task made, before or beside this uncached one, is told of as that one's.
      const elsewhere = f !== '.' && m.key === undefined && fresh.has(f) && (await anothers(f))
      if (
        (as !== undefined && !elsewhere) ||
        (writtenSince(path.join(opts.root, f), ranFrom) && !(await anothers(f)))
      )
        told.push(f)
      // Behind a committed link: the declaration names it there.
      if (as !== undefined && as !== f) told.push(as)
    }
    const clean =
      res.exitCode === 0 &&
      res.timedOut !== true &&
      res.leftRunning !== true &&
      !stop.signal.aborted &&
      !refused(res.violations) &&
      res.deadServers === undefined &&
      !unkeyed &&
      removed.length === 0 &&
      !unheld &&
      linked.length === 0 &&
      outputsMissing.length === 0
    const key = clean && m.key !== undefined ? m.key : m.runKey
    // A half-written output (a timeout, a process left running) is no
    // dependant's read. Taken beside the save, off its critical path: a
    // dependant awaits it.
    if (
      res.exitCode === 0 &&
      !stop.signal.aborted &&
      res.leftRunning !== true &&
      res.timedOut !== true &&
      !refused(res.violations)
    )
      lay(m.task, m.project, m.outputs)
    const laid = m.readBy === undefined ? undefined : await digestOf(m)
    await reply(
      m,
      key,
      others,
      {
        ...res,
        ...(laid === undefined ? {} : { laid }),
        ...(served > 0 ? { cpuMs: (res.cpuMs ?? 0) + served } : {}),
        output,
        violations: back,
        ...(cpuShare === undefined ? {} : { cpuShare }),
        ...(told.length === 0 ? {} : { changed: told }),
        ...(removed.length === 0 ? {} : { removed }),
        ...(refoldered.length === 0 ? {} : { folders: refoldered }),
        ...(outputsMissing.length === 0 ? {} : { outputsMissing, outputsMissingFacts: outputsWhy }),
      },
      false,
      foreignOutputs,
    )
  }

  try {
    for (;;) {
      let messages
      try {
        messages = await me.poll(quit.signal)
      } catch (err) {
        if (quit.signal.aborted) return quitCode()
        if (err instanceof RelayError && err.status === 410) return ended(err)
        // The relay lost it (silent too long, or restarted): the run gave its
        // tasks to others, so this job has nothing left and is no failure.
        if (err instanceof RelayError && err.status === 404) {
          ui.print(
            'err',
            ui.status('warn', 'vx dte worker', 'the relay no longer knows this worker'),
          )
          return 0
        }
        throw err
      }
      if (quit.signal.aborted) return quitCode()
      for (const { from, body } of messages) {
        if (from === 'relay') {
          if ((body as { type?: string }).type === 'closed') return untaken()
          continue
        }
        const m = body as ToWorker
        if (m.type === 'refused') {
          ui.print('err', ui.status('error', 'vx dte worker', `refused: ${m.reason}`))
          return 1
        }
        if (m.type === 'exit') return 0
        if (m.type === 'cache') facts = m.cache
        else if (m.type === 'welcome') {
          welcomed = true
          facts = m.cache
          // Before its first task: its cache opens on the first one's files.
          for (const n of SETTINGS) {
            const v = m.settings?.[n]
            if (typeof v === 'string') process.env[n] = v
          }
          ui.print(
            'out',
            ui.report('vx dte worker', [
              ['worker', ui.id(m.name)],
              ['run', opts.run],
              ['relay', opts.relay],
              // Its CPU by name: two machines of one size ran the same shards
              // at 0.75 and 1.38 times their CPU time (main 18ed04f).
              [
                'machine',
                [`${cores} cores`, gb(memory), os.cpus()[0]?.model.trim()]
                  .filter((s) => s !== undefined && s !== '')
                  .join(' · '),
              ],
            ]),
          )
        } else if (m.type === 'deps') {
          ahead.set(m.task, [...(ahead.get(m.task) ?? []), ...m.deps])
        } else if (m.type === 'absent') {
          for (const f of m.files) if (tracked.has(f)) absent.add(f)
          absentFiles = undefined
        } else if (m.type === 'start') {
          starting.set(m.task, [...(starting.get(m.task) ?? []), ...m.files])
        } else if (m.type === 'cancel') {
          running.get(m.task)?.abort()
        } else if (m.type === 'unserve') {
          // Not awaited: its grace must not hold the next order.
          const task = m.task
          void rt
            .stop(task)
            .catch((err: unknown) =>
              ui.print(
                'err',
                ui.status(
                  'warn',
                  task,
                  `server not stopped: ${err instanceof Error ? err.message : String(err)}`,
                ),
              ),
            )
        } else if (m.type === 'batch') {
          // Every batch of a run names the same orchestrator root.
          root = m.root
          realRoot = m.realRoot
          batch = m.n
          if (m.sandboxes !== undefined) {
            await rt.rearm(m.sandboxes)
          }
          for (const t of m.tasks) {
            if (t.projects !== undefined) rt.projects(t.projects)
            const sent = ahead.get(t.task)
            ahead.delete(t.task)
            const from = starting.get(t.task)
            starting.delete(t.task)
            // Learned in the order sent, a task run already too: the run counts them sent.
            let missing: string | undefined
            const deps = (sent === undefined ? t.deps : [...sent, ...t.deps]).map((d): DepOrder => {
              if (typeof d !== 'string') {
                known.set(d.task, d)
                return d
              }
              const got = known.get(d)
              if (got === undefined) missing ??= d
              return got!
            })
            // One it runs already is not run twice.
            if (running.has(t.task)) continue
            if (missing !== undefined) {
              const reason = `was sent ${missing} by name, never whole`
              ui.print('err', ui.status('error', t.task, `could not run: ${reason}`))
              await say({ type: 'fault', task: t.task, reason }).catch(unsent('fault'))
              continue
            }
            start({ ...t, deps }, from)
          }
        }
      }
    }
  } catch (err) {
    // The run closed under a poll or an answer: nothing is left for this worker.
    if (err instanceof RelayError && err.status === 410) return ended(err)
    throw err
  } finally {
    process.off('SIGINT', onInt)
    process.off('SIGTERM', onTerm)
    trees.stop()
    serverTrees.stop()
    clearInterval(sampler)
    leaving.abort()
    for (const c of running.values()) c.abort()
    await Promise.all(work)
    const onlineMs = performance.now() - started.at
    const self = process.cpuUsage(started.self)
    const children = childrenCpuMs()
    const ps = readPs()
    ui.print(
      'out',
      ui.status(
        'info',
        'vx dte worker',
        describeCpu({
          onlineMs,
          machineMs: (load.now().avg ?? 0) * onlineMs,
          tasksMs: tasksCpuMs,
          selfMs: (self.user + self.system) / 1000,
          ...(children === undefined || started.children === undefined
            ? {}
            : { childrenMs: Math.max(0, children - started.children - tasksCpuMs) }),
          top:
            started.ps === undefined || ps === undefined
              ? []
              : topBetween(started.ps.table, ps, process.pid),
        }),
      ),
    )
    load.stop()
    await rt.close()
    await me.leave()
  }
}

/** The looks a task's share is read over, and the CPUs' busy and total time then. */
interface Mark {
  sum: number
  n: number
  times: [number, number]
}

/** How often the run queue is read: a test shard's spawns come and go within a second. */
const CROWD_EVERY_MS = 200
/** A name no ignore rule names, standing for a file a task may create. */
const NEW_NAME = '__vx_probe__'
/** A task's dependencies downloaded at once, as core's `cache.concurrency.download` at its least. */
const DOWNLOADS_AT_ONCE = 64
/** The share of the CPUs' time busy at which a Mac may be crowded. */
const FULL = 0.9

function cpuTimes(): [number, number] {
  let idle = 0
  let total = 0
  for (const c of os.cpus()) {
    const t = c.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.irq + t.idle
  }
  return [total - idle, total]
}

function selfAvg(from: NodeJS.CpuUsage, since: number): { self?: number } {
  const ms = performance.now() - since
  if (ms <= 0) return {}
  const u = process.cpuUsage(from)
  return { self: Math.round(((u.user + u.system) / 1000 / ms) * 1000) / 1000 }
}

/**
 * The share of a core each runnable thread gets now: the machine's cores
 * over the threads Linux has runnable (`procs_running`, less the one
 * reading it), at most 1. Undefined where there is no /proc/stat.
 */
export function crowdShare(stat: string, cores: number): number | undefined {
  const m = /^procs_running (\d+)$/m.exec(stat)
  if (m === null) return undefined
  return Math.min(1, cores / Math.max(1, Number(m[1]) - 1))
}

/**
 * This machine's load, sampled each second: the cores busy over the last one,
 * from the CPUs' times, and the memory in use. Also how crowded its CPU is,
 * read every `CROWD_EVERY_MS`: a task on a crowded machine uses only its share,
 * and the run learns its need from what it used. With no /proc/stat (macOS),
 * the load average says it: six test shards on a 3-core Mac reported no share,
 * so the run learned their crowded use as their need and packed them as tight
 * again: 66-78 s each. Lagging a minute, it fits the long tasks a crowd
 * stretches. A load average of 0 (Windows) is none. It counts more than the
 * threads that wait for a core: a GitHub macOS runner read 49 with two test
 * shards on 3 cores and a core idle, and the run learned each shard needed the
 * whole machine. So a machine whose cores were not all busy since the last look
 * is not crowded: Linux's run queue read a share of 0.67 on machines 83% busy,
 * and the run booked tasks 1.5 times the CPU they used.
 */
export function loadMeter(
  read: () => string | undefined = procStat,
  average: () => number = () => os.loadavg()[0] ?? 0,
  /** The CPUs' busy and total time so far (`os.cpus()`). */
  times: () => [number, number] = cpuTimes,
  /** The container this worker is held to, and the cores it may use: its load is read there. */
  held?: { container: Container; cores: number },
): {
  now: () => Load
  mark: () => Mark
  shareSince: (from: Mark, used?: number) => number | undefined
  stop: () => void
} {
  /** Busy and total time of what this worker has: its container's under a limit, else the machine's. */
  const own = (): [number, number] => {
    const busy = held?.container.cpuMs?.()
    return busy === undefined ? times() : [busy, performance.now() * held!.cores]
  }
  const ownCores = held?.container.cpuMs?.() === undefined ? os.cpus().length : held.cores
  let last = own()
  const first = last
  const self = process.cpuUsage()
  const since = performance.now()
  let cpu = 0
  const timer = setInterval(() => {
    const next = own()
    const total = next[1] - last[1]
    if (total > 0) cpu = ((next[0] - last[0]) / total) * ownCores
    last = next
  }, 1_000)
  timer.unref?.()
  const cores = os.cpus().length
  const crowd = { sum: 0, n: 0 }
  let looked = times()
  const look = (): void => {
    const stat = read()
    const avg = stat === undefined ? average() : 0
    let full = true
    if (stat !== undefined || avg > 0) {
      const now = times()
      full = now[1] <= looked[1] || (now[0] - looked[0]) / (now[1] - looked[1]) >= FULL
      looked = now
    }
    const share =
      stat !== undefined
        ? full
          ? crowdShare(stat, cores)
          : 1
        : avg > 0
          ? full
            ? Math.min(1, cores / avg)
            : 1
          : undefined
    if (share === undefined) return clearInterval(crowded)
    crowd.sum += share
    crowd.n++
  }
  const crowded = setInterval(look, CROWD_EVERY_MS)
  crowded.unref?.()
  return {
    now: () => {
      const t = own()
      const total = t[1] - first[1]
      return {
        cpu: Math.round(cpu * 100) / 100,
        memory: held?.container.memory?.() ?? os.totalmem() - available(),
        ...(total > 0
          ? { avg: Math.round(((t[0] - first[0]) / total) * ownCores * 100) / 100 }
          : {}),
        ...selfAvg(self, since),
      }
    },
    mark: () => ({ ...crowd, times: times() }),
    // Its mean share over the looks since `from`; none (a task shorter than a
    // look, or no /proc) is no correction. A task that used `used` cores beside
    // cores left free wanted at most both: six test shards on a 3-core Mac used
    // 2.3 cores, read a share of 0.22 from its load average, and the next run
    // booked each 2.2 cores.
    shareSince: (from, used) => {
      if (crowd.n <= from.n) return undefined
      let share = (crowd.sum - from.sum) / (crowd.n - from.n)
      const now = times()
      const total = now[1] - from.times[1]
      if (used !== undefined && used > 0 && total > 0) {
        const free = Math.max(0, 1 - (now[0] - from.times[0]) / total) * cores
        share = Math.max(share, Math.min(1, used / (used + free)))
      }
      return Math.round(share * 1000) / 1000
    },
    stop: () => {
      clearInterval(timer)
      clearInterval(crowded)
    },
  }
}

/** How often each running task's process tree is read: core's own `task.sample` cadence. */
const TREE_EVERY_MS = 1_000

/**
 * The cores the tasks' whole process trees used over the last look, summed,
 * those that ended in it included: a task under a second was never seen, and
 * its CPU, taken for the system's, halved its worker. Beside the machine's busy cores, the rest is no task's (the worker's
 * own restores and saves, the OS). A Mac whose tasks' exits said 1.8 cores ran
 * them at half their share, and nothing said where the rest went.
 */
export function treeMeter(
  sample: (roots: readonly number[]) => Promise<ReadonlyMap<number, TreeUsage>>,
  every = TREE_EVERY_MS,
): {
  watch: (task: string, pid: number) => void
  /** `cpuMs`: all it used, as its exit says. */
  drop: (task: string, cpuMs?: number) => void
  now: () => number
  /** One watched tree's cores over the last look. */
  coresOf: (task: string) => number
  /** The most memory a watched tree held at a look, bytes. */
  memoryOf: (task: string) => number
  stop: () => void
} {
  const watched = new Map<
    string,
    { pid: number; at: number; cpuMs: number; cores: number; memory: number }
  >()
  let timer: ReturnType<typeof setInterval> | undefined
  let looking = false
  /** CPU of the tasks that ended since the last look, past what a look had read. */
  let ended = 0
  let lookedAt = 0
  let cores = 0
  const look = async (): Promise<void> => {
    if (looking) return
    looking = true
    try {
      const entries = [...watched]
      const usage = entries.length === 0 ? new Map() : await sample(entries.map(([, w]) => w.pid))
      const at = performance.now()
      let used = ended
      ended = 0
      for (const [task, w] of entries) {
        const u = usage.get(w.pid)
        if (u === undefined || watched.get(task) !== w) continue
        // A child that exited takes its CPU out of the live sum.
        used += Math.max(0, u.cpuMs - w.cpuMs)
        if (at > w.at) w.cores = Math.max(0, (u.cpuMs - w.cpuMs) / (at - w.at))
        w.at = at
        w.cpuMs = u.cpuMs
        w.memory = Math.max(w.memory, u.rssBytes)
      }
      if (at > lookedAt) cores = used / (at - lookedAt)
      lookedAt = at
      if (watched.size === 0 && cores === 0) stop()
    } catch {
      // quiet: a failed look is a missing point; the last one stands
    } finally {
      looking = false
    }
  }
  const stop = (): void => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
  return {
    watch: (task, pid) => {
      watched.set(task, { pid, at: performance.now(), cpuMs: 0, cores: 0, memory: 0 })
      if (timer === undefined) {
        lookedAt = performance.now()
        timer = setInterval(() => void look(), every)
        timer.unref?.()
      }
    },
    drop: (task, cpuMs) => {
      const w = watched.get(task)
      if (w !== undefined && cpuMs !== undefined) ended += Math.max(0, cpuMs - w.cpuMs)
      watched.delete(task)
    },
    now: () => Math.round(cores * 100) / 100,
    coresOf: (task) => watched.get(task)?.cores ?? 0,
    memoryOf: (task) => watched.get(task)?.memory ?? 0,
    stop,
  }
}

function procStat(): string | undefined {
  try {
    return readFileSync('/proc/stat', 'utf8')
  } catch {
    // quiet: not Linux: no run queue to read, so no correction
    return undefined
  }
}

/**
 * The tracked files under `m`'s project that differ from the checkout,
 * workspace-relative: its outputs and nested projects' files are not its
 * project's inputs.
 */
type Stamp = {
  size: number
  mtimeMs: number
  ino: number
  ctimeMs: number
  /** When its bytes were last written (core's `writtenMs`), and when it was read, by its disk's clock. */
  writtenMs: number
  at: number
}

const stampOf = (file: string, st: Stats, at: number): Stamp => ({
  size: st.size,
  mtimeMs: st.mtimeMs,
  ino: st.ino,
  ctimeMs: st.ctimeMs,
  writtenMs: writtenMs(file, st),
  at,
})

/** Each file's stat, by absolute path. */
async function stamps(root: string, files: readonly string[]): Promise<Map<string, Stamp>> {
  const out = new Map<string, Stamp>()
  const at = diskNow(root)
  for (const f of files) {
    // quiet: a file gone is one with no stamp
    const st = await lstat(f).catch(() => undefined)
    if (st !== undefined) out.set(f, stampOf(f, st, at))
  }
  return out
}

const sameStamp = (was: Stamp, is: Stamp | undefined): boolean =>
  is !== undefined &&
  is.size === was.size &&
  is.mtimeMs === was.mtimeMs &&
  is.ino === was.ino &&
  // A hard link made of it moves its ctime alone: its bytes are older than the look,
  // or of the look's own second on a disk that keeps whole ones.
  (is.ctimeMs === was.ctimeMs || (is.writtenMs < is.ctimeMs && is.writtenMs <= was.at))

/** `lstat` stamps by workspace-relative file, those gone left out. Sync: a dependency's thousands of files took seconds one await each. */
function stampsOf(root: string, files: Iterable<string>): Map<string, Stamp> {
  const out = new Map<string, Stamp>()
  const at = diskNow(root)
  for (const f of files) {
    const st = statAt(path.join(root, f))
    if (st !== undefined) out.set(f, stampOf(path.join(root, f), st, at))
  }
  return out
}

/** One removed counts: nothing says when. */
const writtenSince = (file: string, ms: number): boolean => {
  const st = statAt(file)
  return st === undefined || writtenMs(file, st) >= ms
}

/**
 * The commit's version of each tracked file `mine` names that is other here,
 * its mode or link too. Something else in its place goes: a failed run may
 * leave a folder there, or a file where its folder was.
 */
async function putBack(
  root: string,
  commit: string,
  mine: (file: string) => boolean,
): Promise<void> {
  // Outside git: nothing is committed.
  if (commit === '') return
  const p = Bun.spawn(
    ['git', 'diff', '--raw', '--no-abbrev', '-z', '--relative', '--no-renames', commit, '--', '.'],
    { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  )
  const [out, err, exit] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  if (exit !== 0) throw new Error(`git diff: ${err.trim()}`)
  // Each `:<mode> <mode> <oid> <oid> <status>\0<path>\0`, the commit's first.
  const blobs = new Map<string, string>()
  const fields = out.split('\0')
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [mode, , oid] = fields[i]!.slice(1).split(' ')
    const file = fields[i + 1]!
    // Not in the commit, or a submodule's.
    if (mode === '000000' || mode === '160000' || !mine(file)) continue
    await clearWay(root, file)
    blobs.set(path.join(root, file), `${mode}:${oid}`)
  }
  if (blobs.size === 0) return
  writeIndexBlobs(blobs)
  await unfilter(root, (f) => blobs.has(path.join(root, f)))
}

/** Lays what a task's command starts from (`ToWorker`'s `start`). */
async function layStarts(root: string, files: readonly StartFile[]): Promise<void> {
  const by = new Map<string, { as: StartFile['as']; bytes: Buffer[] }>()
  for (const { file, as, bytes } of files) {
    let f = by.get(file)
    if (f === undefined) by.set(file, (f = { as, bytes: [] }))
    if (bytes !== undefined) f.bytes.push(Buffer.from(bytes, 'base64'))
  }
  for (const [file, { as, bytes }] of by) {
    const at = path.join(root, file)
    await clearWay(root, file)
    await rm(at, { force: true })
    if (as === 'gone') continue
    await mkdir(path.dirname(at), { recursive: true })
    const all = Buffer.concat(bytes)
    if (as === 'link') await symlink(all.toString(), at)
    else {
      await writeFile(at, all)
      if (as === 'exec') await chmod(at, 0o777 & ~process.umask())
    }
  }
}

/** Takes away what keeps `file` from being written where it says: a folder in its place, a file or a link in a folder's. */
async function clearWay(root: string, file: string): Promise<void> {
  const parts = file.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const at = path.join(root, ...parts.slice(0, i))
    const st = statAt(at)
    if (st === undefined) return
    if (st.isDirectory() !== i < parts.length) await rm(at, { recursive: true, force: true })
  }
}

/** `ask` for all who ask while one runs: each gets an answer begun after it asked. */
export function shared<T>(ask: () => Promise<T>): () => Promise<T> {
  let running: Promise<unknown> | undefined
  let next: Promise<T> | undefined
  const start = (): Promise<T> => {
    const p = ask()
    const over: Promise<void> = p.then(
      () => {},
      () => {},
    )
    running = over
    void over.then(() => {
      if (running === over) running = undefined
    })
    return p
  }
  return () => {
    if (running === undefined) return start()
    return (next ??= running.then(() => {
      next = undefined
      return start()
    }))
  }
}

/** Of `found`, the files still as they were. */
function unchanged(
  found: ReadonlyMap<string, Stamp>,
  now: ReadonlyMap<string, Stamp>,
): Set<string> {
  const out = new Set<string>()
  for (const [f, was] of found) {
    if (sameStamp(was, now.get(f))) out.add(f)
  }
  return out
}

/** The checkout's tracked files that differ from `base`, workspace-relative. */
export async function changedTracked(root: string, base: string): Promise<string[]> {
  const p = Bun.spawn(
    [
      'git',
      'diff',
      '--name-only',
      '-z',
      // Paths as the run names them: repo-relative, a workspace in a
      // subdirectory matched no keyed file, and core saved the rewrite under
      // its key.
      '--relative',
      '--no-renames',
      base,
      '--',
      '.',
    ],
    {
      cwd: root,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    },
  )
  const [out, exit] = await Promise.all([new Response(p.stdout).text(), p.exited])
  // A git that could not say is no proof the task changed nothing: the
  // checkout itself is named, and its entry is withheld.
  if (exit !== 0) return ['.']
  return out.split('\0').filter((f) => f !== '')
}

/**
 * Untracked files git does not ignore under the task's project,
 * workspace-relative, those `held` matches (its outputs, its dependencies')
 * and nested projects' aside.
 */
async function untrackedUnder(
  root: string,
  m: RunOrder,
  held: readonly ((file: string) => boolean)[],
): Promise<string[]> {
  return unheldUnder(m, await untrackedIn(root, [m.project]), held)
}

const isUnder = (file: string, dir: string): boolean => dir === '' || file.startsWith(`${dir}/`)

/** Of `listed`, what is under `m`'s own project and no `held` names; a listing that failed (`.`) stays. */
const unheldUnder = (
  m: RunOrder,
  listed: readonly string[],
  held: readonly ((file: string) => boolean)[],
): string[] =>
  listed.filter(
    (f) =>
      (f === '.' || isUnder(f, m.project)) &&
      !held.some((h) => h(f)) &&
      !m.nested.some((n) => f.startsWith(`${n}/`)),
  )

/** Untracked files git does not ignore under folders `dirs`, workspace-relative. */
async function untrackedIn(root: string, dirs: readonly string[]): Promise<string[]> {
  if (dirs.length === 0) return []
  const p = Bun.spawn(
    [
      'git',
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...dirs.map((d) => (d === '' ? '.' : `:(literal)${d}`)),
    ],
    { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' },
  )
  const [out, exit] = await Promise.all([new Response(p.stdout).text(), p.exited])
  // A git that could not say is no proof there are none.
  if (exit !== 0) return ['.']
  return out.split('\0').filter((f) => f !== '')
}

/** What a task's log is saved under when its files are refused. */
const refusedKey = (m: RunOrder): string =>
  Bun.hash.xxHash3(`${m.runKey}\0refused`).toString(16).padStart(16, '0')

type Command = {
  readonly writes: string | undefined
  readonly project: string
  met: boolean
  beside: boolean
}

/** Whether a server started in `at` may write files of `project`. */
const writesIn = (at: string | undefined, project: string): boolean =>
  mayWrite(at, project) || at?.startsWith(`${project}/`) === true

/** Whether what writes under `at` ('' anywhere) may write files of `project`. */
const mayWrite = (at: string | undefined, project: string): boolean =>
  at !== undefined && (at === '' || project === at || project.startsWith(`${at}/`))

/** Whether a folder on the way from `root` to a file is a link, as the disk is now: each is asked once. */
function pastLink(root: string): (file: string) => boolean {
  const known = new Map<string, boolean>()
  const linked = (dir: string): boolean => {
    if (dir.length <= root.length) return false
    let is = known.get(dir)
    if (is === undefined) {
      is = statAt(dir)?.isSymbolicLink() === true || linked(path.dirname(dir))
      known.set(dir, is)
    }
    return is
  }
  return (file) => linked(path.dirname(file))
}

/** The checkout's tracked files, relative to `root`; none outside git. */
export function trackedFiles(root: string): Set<string> {
  const r = Bun.spawnSync(['git', 'ls-files', '-v', '-z'], { cwd: root, stderr: 'pipe' })
  if (r.exitCode === 0)
    return new Set(
      r.stdout
        .toString()
        .split('\0')
        .filter(
          (e) =>
            e !== '' &&
            // One a sparse checkout left out: no task here removed it.
            !(e[0]!.toLowerCase() === 's' && !existsSync(path.join(root, e.slice(2)))),
        )
        .map((e) => e.slice(2)),
    )
  const repo = Bun.spawnSync(['git', 'rev-parse', '--git-dir'], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if (repo.exitCode !== 0) return new Set()
  // A repository git cannot list (a corrupt index): read as none tracked,
  // clearing a task's outputs deleted its committed files.
  throw new Error(`git ls-files: ${r.stderr.toString().trim()}`)
}

/** Memory a task can take: Linux's MemAvailable counts the page cache it may reclaim, free memory does not. */
function available(): number {
  try {
    const m = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))
    if (m !== null) return Number(m[1]) * 1024
    // quiet: no /proc: the machine's total memory stands
  } catch {
    // Not Linux.
  }
  return os.freemem()
}

/**
 * The orchestrator's env for a task, made this machine's: its checkout root
 * swapped for ours, host names from our own env but those its key folds as
 * `unset`, and PATH our own behind the workspace's bin directories unless
 * the task defines or keys it (`ownPath`).
 */
export function localEnv(
  env: Readonly<Record<string, string>>,
  remoteRoot: string,
  root: string,
  unset: readonly string[] = [],
  ownPath = false,
): Record<string, string | undefined> {
  // By path: a plain replace moved `/ws2` and `/private/ws` with `/ws`.
  const out: Record<string, string | undefined> = swapRoots({ ...env }, [[remoteRoot, root]])
  for (const k of HOST_ENV) if (!(k in out) && !unset.includes(k)) out[k] = process.env[k]
  // Defined or keyed: the key folded this PATH, so the task runs on it.
  if (ownPath) return out
  const bins = (out['PATH'] ?? '').split(':').filter((p) => p === root || p.startsWith(`${root}/`))
  out['PATH'] = [...bins, process.env['PATH'] ?? ''].join(':')
  return out
}

/**
 * `value` with each path under a `from` root moved under its `to`, in one
 * pass: a root that holds another (`/ws`, `/ws2`) is not swapped twice. A
 * root ends at `/`, `:` (a PATH list) or the string's end.
 */
export function swapRoots<T>(value: T, pairs: readonly (readonly [string, string])[]): T {
  // The first pair naming a root wins.
  const to = new Map([...pairs].reverse().map(([f, t]) => [esc(f), esc(t)]))
  const alt = [...to.keys()]
    .sort((a, b) => b.length - a.length)
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const text = JSON.stringify(value).replace(
    new RegExp(`(?<=^|[^\\w.-])(${alt})(?=[/":]|\\\\|$)`, 'g'),
    (m) => to.get(m)!,
  )
  return JSON.parse(text) as T
}

/** A path as JSON spells it inside a string. */
const esc = (p: string): string => JSON.stringify(p).slice(1, -1)

/** Makes each bind that is missing here: the empty files it made, to take back. */
const gb = (n: number): string => `${(n / 1e9).toFixed(1)} GB`

/** The end of `log` that fits `max` bytes of a message, from a line's start. */
export function lastOf(log: readonly CapturedChunk[], max: number): CapturedChunk[] {
  let bytes = 0
  let from = log.length
  while (from > 0 && (bytes += bytesOf(log[from - 1]!) + 1) <= max) from--
  const out = log.slice(from)
  if (from === 0) return out
  // One chunk alone may be longer than all that fits.
  const cut = log[from - 1]!
  const tail = cut.text.slice(-Math.floor(max / 8))
  if (out.length === 0) out.push({ ...cut, text: tail.slice(tail.indexOf('\n') + 1) })
  return [{ text: '... (its output before this is left out)\n', err: false }, ...out]
}

/** The most of a result one send carries: a relay frame is 1 MiB, which sealing grows by a third. */
const PART_BYTES = 256 * 1024

/**
 * `end` as its sends: itself when it fits one frame, else its long lists
 * first, in parts that each fit, and then the rest of it.
 */
function parts(end: Extract<ToOrchestrator, { type: 'end' }>): ToOrchestrator[] {
  if (bytesOf(end) <= PART_BYTES) return [end]
  const out: ToOrchestrator[] = []
  const result: Record<string, unknown> = { ...end.result }
  for (const list of PART_LISTS) {
    const items = end.result[list] as readonly unknown[] | undefined
    if (items === undefined) continue
    delete result[list]
    let piece: unknown[] = []
    let bytes = 0
    for (const item of items) {
      const size = bytesOf(item) + 1
      if (piece.length > 0 && bytes + size > PART_BYTES) {
        out.push({ type: 'part', task: end.task, [list]: piece })
        piece = []
        bytes = 0
      }
      piece.push(item)
      bytes += size
    }
    if (piece.length > 0) out.push({ type: 'part', task: end.task, [list]: piece })
  }
  out.push({ ...end, result: result as WiredResult })
  return out
}

/**
 * `abs`'s own stat, or undefined when it is missing. Under a file it is
 * missing too: Bun's `throwIfNoEntry` passes over ENOENT alone, and a failed
 * task's read of `cfg.json/x` failed its report.
 */
function statAt(abs: string): Stats | undefined {
  try {
    return lstatSync(abs, { throwIfNoEntry: false })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err
    return undefined
  }
}

/** What `abs` is on this worker now, as a violation's `entry` carries it. */
export function entryAt(abs: string): 'file' | 'dir' | 'missing' {
  const st = statAt(abs)
  return st === undefined ? 'missing' : st.isDirectory() ? 'dir' : 'file'
}

/** What a one-level wildcard output reached and would leave out of the entry, said; '' for nothing. */
function leftOut(root: string, m: RunOrder): string {
  const of = (
    base: string,
    globs: readonly string[],
    nestedDirs: string[],
    scope?: 'workspace',
  ) => {
    const saved = restorableOutput(globs, scope)
    return reachedFolders(
      { base, globs, nestedDirs, ...(scope === undefined ? {} : { scope }) },
      { has: (abs) => saved(path.relative(base, abs)) },
    )
  }
  const [r] = [
    ...of(
      path.join(root, m.project),
      m.outputs.files,
      m.nested.map((n) => path.join(root, n)),
    ),
    ...of(root, m.outputs.workspaceFiles, [], 'workspace'),
  ]
  if (r === undefined) return ''
  return (
    `outputs ${r.glob} reach the folder ${r.folder}, which a wildcard saves only while empty, and ` +
    `${r.file} is in it: it would not come back from this worker. Write ${wholeTreeOf(r.glob, r.folder)}`
  )
}

/** Whether one of `violations` fails its task: a hint is a note on a pass, not a refusal. */
export const refused = (violations: readonly { hint?: boolean }[] | undefined): boolean =>
  violations?.some((v) => v.hint !== true) === true
