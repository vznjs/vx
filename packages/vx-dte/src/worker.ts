// `vx dte worker`: one CI job's share of a run. It joins the run's relay
// with what its machine has, and runs what the orchestrator sends in its own
// checkout, each at once: the orchestrator sends what fits the load each
// frame of this worker reports. A task comes as its name: core runs it here as
// `vx run` would (`hostRun`), over the files its dependencies left here or
// the cache's entries of those that ran elsewhere, and its own files and
// output go to the cache; the relay carries only orders and status.

import { readFileSync } from 'node:fs'
import os, { constants } from 'node:os'
import {
  type CacheFacts,
  type CapturedChunk,
  type HostedRun,
  hostPlatform,
  hostRun,
  isPassStatus,
  isUserError,
  type LedRequest,
  type OtherFacts,
  type RanHere,
  machineMemoryBytes,
  machineParallelism,
  sampleTrees,
  type TreeUsage,
  ui,
} from '@vzn/vx'
import { childrenCpuMs, describeCpu, readPs, topBetween } from './cpu-account.js'
import {
  bytesOf,
  type EndedOrder,
  type Load,
  PART_BYTES,
  pieces,
  type RunOrder,
  SETTINGS,
  type ToOrchestrator,
  type ToWorker,
  TRAIL_LOG_BYTES,
  type WiredResult,
  type WorkerInfo,
} from './messages.js'
import { containerOf, type Container } from './container.js'
import { serversOf } from './plan/index.js'
import { serverFit } from './server-fit.js'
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
  return { cores, memory, info }
}

async function serve(
  opts: WorkerOptions,
  { cores, memory, info }: Awaited<ReturnType<typeof readCheckout>>,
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
  const running = new Map<string, AbortController>()
  const work = new Set<Promise<void>>()
  const load = loadMeter(undefined, undefined, undefined, { container: containerOf(), cores })
  const started = {
    at: performance.now(),
    self: process.cpuUsage(),
    children: childrenCpuMs(),
    ps: readPs(),
  }
  let tasksCpuMs = 0
  // Made before its servers are heard of: `onServer` reads the meters below.
  const onServer = (id: string, pid: number | undefined): void => {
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
  }
  const trees = treeMeter(sampleTrees)
  // Its servers' trees, and which dependants each serves now: their CPU is
  // charged to those tasks, and each base reported (`serverFit`).
  const serverTrees = treeMeter(sampleTrees)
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

  /** The run as its orchestrator describes it, in pieces until the welcome. */
  let led = ''
  /** Resolves once the run is ready here; the run ends with `leave`. */
  let hosted: Promise<HostedRun> | undefined
  let hosting: Promise<void> | undefined
  const left = Promise.withResolvers<void>()
  const host = (): void => {
    const { root, env, ...asked } = JSON.parse(led) as LedRequest
    const ready = Promise.withResolvers<HostedRun>()
    hosted = ready.promise
    hosting = hostRun({
      cwd: opts.root,
      ...asked,
      env: { env, root, here: opts.root },
      facts: () => facts,
      log: {
        status: () => {},
        warn: (line) => ui.say('warn', line),
        taskStdout: () => {},
        taskStderr: () => {},
        taskComplete: () => {},
      },
      signal: leaving.signal,
      onServer,
      onSpawn: (task, pid) => {
        for (const sv of serversHere.get(task) ?? []) {
          const at = spawnedAt.get(sv)
          if (at !== undefined && starts[sv] === undefined)
            starts[sv] = Math.round(performance.now() - at)
          usersOf.get(sv)?.add(task)
        }
        crowds.set(task, load.mark())
        trees.watch(task, pid)
      },
      onRan: (task, res) => {
        trees.drop(task, res.cpuMs)
        for (const sv of serversHere.get(task) ?? []) usersOf.get(sv)?.delete(task)
        tasksCpuMs += res.cpuMs ?? 0
        const crowd = crowds.get(task)
        crowds.delete(task)
        // What its servers did for it: its CPU as history books it.
        const served = fit.take(task)
        const cpuShare =
          crowd === undefined
            ? undefined
            : load.shareSince(
                crowd,
                res.cpuMs === undefined || !(res.durationMs > 0)
                  ? undefined
                  : res.cpuMs / res.durationMs,
              )
        metered.set(task, {
          ...(served > 0 ? { cpuMs: (res.cpuMs ?? 0) + served } : {}),
          ...(cpuShare === undefined ? {} : { cpuShare }),
        })
        // Saving its outputs to the cache is the network's time, and its
        // cores are the next task's (main: workers booked 3.7 cores and used 2.4).
        const t = times.get(task)
        if (t === undefined || t.ranAt !== undefined) return
        t.ranAt = Date.now()
        ran.add(task)
      },
      serve: async (run) => {
        ready.resolve(run)
        await left.promise
      },
    })
    hosting.catch((err: unknown) => ready.reject(err))
    // quiet: each task sent here says it
    hosted.catch(() => {})
  }
  /** Resolves each running task's wait for the run's word on its key. */
  const asked = new Map<string, (key: string | undefined) => void>()
  /** The servers each running task uses. */
  const serversHere = new Map<string, readonly string[]>()
  const crowds = new Map<string, ReturnType<typeof load.mark>>()
  const metered = new Map<string, { cpuMs?: number; cpuShare?: number }>()

  /** What each task told of left here, or is to: its entry, laid. */
  const told = new Map<string, Promise<void>>()
  let above: Promise<unknown> = Promise.resolve()
  const coming: Promise<unknown>[] = []
  /** Lays what `d` left here. Downloaded side by side and laid one by one, as sent: each after its own dependencies. */
  const lay = (d: EndedOrder): void => {
    const after = above
    const { task, ...how } = d
    const got = Promise.resolve(coming[coming.length - DOWNLOADS_AT_ONCE]).then(async () => {
      const run = await hosted!
      if (await run.ended(task, how, after)) return
      throw new Unread(
        d.entry!,
        `${task}'s entry ${d.entry}, as the run has it, is in no cache this worker reads`,
      )
    })
    told.set(task, got)
    // quiet: awaited by each task that needs it, whose error it is
    above = got.catch(() => {})
    coming.push(above)
  }

  const runTask = async (m: RunOrder, stop: AbortSignal): Promise<void> => {
    const run = await hosted!
    const t = times.get(m.task)!
    const reply = async (
      res: WiredResult,
      log: readonly CapturedChunk[] | undefined,
      spent?: { check: number; save: number; upload: number },
    ): Promise<void> => {
      // Stopped by a signal, or by this worker leaving (its orchestrator went
      // silent): its end would fail the task in the run, which runs it again
      // elsewhere once this worker leaves. One such end reached the orchestrator
      // and failed the run.
      if (quit.signal.aborted || leaving.signal.aborted) return
      const endedAt = Date.now()
      await say({
        type: 'end',
        task: m.task,
        result: res,
        startedAt: t.startedAt,
        ranAt: t.ranAt ?? endedAt,
        endedAt,
        ...(spent === undefined ? {} : { spent }),
        ...(log === undefined ? {} : { log }),
      })
    }
    const needed = upstreamOf(run.nodes, m.task)
    try {
      await Promise.all(needed.map((id) => told.get(id)))
    } catch (err) {
      // No worker reads it either: the task fails, naming it. Taken as a
      // fault, each worker it reached was dropped and the run waited on a
      // worker that never came.
      // The others laid first: the run may send one of these tasks here next.
      await Promise.allSettled(needed.map((id) => told.get(id)))
      if (!(err instanceof Unread)) throw err
      ui.print('err', ui.status('error', m.task, err.message))
      for (const id of needed)
        await told.get(id)?.catch(() => {
          // Sent whole again, it is laid again.
          told.delete(id)
        })
      return reply({ exitCode: 1, durationMs: 0, unread: [err.entry] }, [
        { text: `${err.message}\n`, err: true },
      ])
    }
    ui.print('out', ui.status('info', m.task, ui.dim('running')))
    serversHere.set(m.task, serversOf(run.nodes, m.task))
    let { key } = m
    let got: RanHere | OtherFacts
    while (
      'facts' in
      (got = await run.run(m.task, {
        ...(key === undefined ? {} : { key }),
        ...(m.unsaved === true ? { unsaved: true } : {}),
        ...(m.absent === true && key === m.key ? { absent: true } : {}),
        ...(m.fresh === true || (key === m.key && m.unread !== true) ? {} : { reads: true }),
        ...(m.again === true ? { again: true } : {}),
        stop,
      }))
    ) {
      const answer = Promise.withResolvers<string | undefined>()
      asked.set(m.task, answer.resolve)
      if (stop.aborted) answer.resolve(undefined)
      stop.addEventListener('abort', () => answer.resolve(undefined), { once: true })
      await say({ type: 'differs', task: m.task, ...got })
      key = await answer.promise
      if (key === undefined) return reply({ exitCode: 130, durationMs: 0 }, [])
    }
    const { output } = got
    if (quit.signal.aborted || leaving.signal.aborted) return
    // What lies here now is its own.
    told.set(m.task, Promise.resolve())
    const { result } = got
    const { facts } = got.settled
    const ok = isPassStatus(String(facts['status']))
    const exitCode = ok ? 0 : Number(facts['exitCode']) || result?.exitCode || 1
    const took = ui.dim(`${Math.round(result?.durationMs ?? 0)}ms`)
    ui.print(
      'out',
      ok ? ui.status('ok', m.task, took) : ui.status('error', m.task, [`exit ${exitCode} `, took]),
    )
    for (const line of got.settled.said ?? []) ui.say('warn', line)
    const meter = metered.get(m.task)
    metered.delete(m.task)
    const cpuMs = meter?.cpuMs ?? result?.cpuMs
    const base: WiredResult = {
      exitCode,
      durationMs: result?.durationMs ?? 0,
      ...(cpuMs === undefined ? {} : { cpuMs }),
      ...(result?.peakRssBytes === undefined ? {} : { peakRssBytes: result.peakRssBytes }),
      ...(result?.timedOut === undefined ? {} : { timedOut: result.timedOut }),
      ...(result?.signal === undefined ? {} : { signal: result.signal }),
      ...(result?.deadServers === undefined ? {} : { deadServers: result.deadServers }),
      ...(meter?.cpuShare === undefined ? {} : { cpuShare: meter.cpuShare }),
    }
    const settled = {
      ...got.settled,
      facts:
        meter?.cpuMs === undefined
          ? facts
          : { ...facts, usage: { ...(facts['usage'] as object | undefined), cpuMs: meter.cpuMs } },
    }
    const ranAt = t.ranAt ?? Date.now()
    const checked = Date.now()
    const outputs = run.nodes.get(m.task)?.config.outputs
    const files = (outputs?.files.length ?? 0) + (outputs?.workspaceFiles?.length ?? 0) > 0
    const short = bytesOf(output) <= TRAIL_LOG_BYTES
    const log = short ? output : undefined
    // Nobody reads more of it than its end says.
    const light = short && ok && (!files || m.copy === true)
    let entry = got.saved ? got.key : undefined
    let sent: boolean | 'held' | undefined
    try {
      // Another job, or a worker the run gave up, stored its own build of the
      // key first, or a forced run keeps what the key holds: the run's machines
      // take this one under the run's own key, or an app built on it here
      // ended beside the other library.
      if (entry !== undefined) sent = await run.artifacts.uploaded?.(entry)
      if (entry === undefined ? !light : files && (sent === 'held' || m.fresh === true)) {
        await run.keep(m.task, m.runKey, got, files).catch((err: unknown) => {
          // A failed task said it already: its output goes alone.
          if (ok || !isUserError(err)) throw err
          return run.keep(m.task, m.runKey, got, false)
        })
        entry = m.runKey
        sent = await run.artifacts.uploaded?.(entry)
      }
    } catch (err) {
      // Its outputs refused (a link out of the workspace or into .git): the
      // task fails, not this worker. Core keeps such a file and only saves no
      // entry, but here its files come back only through one. Taken as a
      // fault, it failed every worker it reached and the run with them.
      if (!isUserError(err)) throw err
      return stranded(err.message)
    }
    const saved = Date.now()
    if (sent === false) {
      const why = await run.artifacts.refused?.(entry!)
      // No remote took it after its tries: the run's other machines read the
      // remotes alone, so the task is this worker's fault, run elsewhere.
      if (why === undefined)
        throw new Error(`no remote cache took its entry ${entry} (this worker's log says why)`)
      return stranded(`${m.task}'s files cannot reach the run's other machines: ${why}`)
    }
    const copy = entry === undefined ? undefined : await run.artifacts.copyOf?.(entry)
    await reply(
      {
        ...base,
        settled: {
          facts: settled.facts,
          ...(settled.said === undefined ? {} : { said: settled.said }),
          ...(entry === undefined ? {} : { entry }),
          ...(copy === undefined ? {} : { copy }),
          ...(settled.gone === undefined ? {} : { gone: settled.gone }),
          ...(settled.changed === undefined ? {} : { changed: settled.changed }),
        },
      },
      // Cancelled, its last lines go with it: a stopped run reads no remote.
      log ?? (stop.aborted ? lastOf(output, TRAIL_LOG_BYTES) : undefined),
      { check: checked - ranAt, save: saved - checked, upload: Date.now() - saved },
    )

    /**
     * Its files reach no other machine. No worker's would: the task fails
     * once, saying so, and this worker goes on. As its fault, the task was built
     * again on another worker, and both left the run. Where nothing reads its
     * files, it passes.
     */
    async function stranded(why: string): Promise<void> {
      const spare = m.spare === true && ok
      const { entry: _, copy: __, gone: ___, ...rest } = settled
      if (!spare) ui.print('err', ui.status('error', m.task, why))
      await reply(
        spare
          ? { ...base, unsent: why, settled: rest }
          : {
              ...base,
              exitCode: exitCode || 1,
              settled: {
                ...rest,
                facts: { ...rest.facts, status: 'failed', exitCode: exitCode || 1 },
              },
            },
        lastOf(spare ? output : [...output, { text: `${why}\n`, err: true }], TRAIL_LOG_BYTES),
      )
    }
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
    const body: ToOrchestrator =
      riding.length === 0 ? m : { type: 'together', messages: [...riding, m] }
    const text = JSON.stringify(body)
    if (Buffer.byteLength(text) <= PART_BYTES * 2) return me.send('orchestrator', body)
    // In the order sent, before anything said after.
    const parts = pieces(text)
    return Promise.all(
      parts.map((p, i) =>
        me.send('orchestrator', {
          type: 'part',
          text: p,
          ...(i === parts.length - 1 ? { last: true as const } : {}),
        } satisfies ToOrchestrator),
      ),
    ).then(() => {})
  }
  // A heartbeat with nothing said: its live report, which is how the
  // orchestrator hears it. Never a second in one: any message carries load.
  me.quiet(() => {
    void say({ type: 'report', running: [...running.keys()], batch, load: frame() }).catch(
      unsent('report'),
    )
  })
  /** Runs a task the orchestrator sent: it fits what this worker has free. */
  const start = (m: RunOrder): void => {
    times.set(m.task, { startedAt: Date.now() })
    const stop = new AbortController()
    running.set(m.task, stop)
    const p = runTask(m, stop.signal)
      .catch(async (err: unknown) => {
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
        serversHere.delete(m.task)
        asked.delete(m.task)
        work.delete(p)
        times.delete(m.task)
      })
    work.add(p)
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
          host()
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
        } else if (m.type === 'led') {
          led += m.text
        } else if (m.type === 'deps') {
          m.deps.forEach(lay)
        } else if (m.type === 'go') {
          asked.get(m.task)?.(m.key)
        } else if (m.type === 'cancel') {
          running.get(m.task)?.abort()
        } else if (m.type === 'unserve') {
          // Not awaited: its grace must not hold the next order.
          const task = m.task
          void hosted
            ?.then((run) => run.stop(task))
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
          batch = m.n
          for (const t of m.tasks) {
            t.deps.forEach(lay)
            // One it runs already is not run twice.
            if (!running.has(t.task)) start(t)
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
    left.resolve()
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
    // quiet: each task sent here said it
    await hosting?.catch(() => {})
    await me.leave()
  }
}

/** A dependency whose entry no cache this worker reads gave. */
class Unread extends Error {
  constructor(
    readonly entry: string,
    message: string,
  ) {
    super(message)
  }
}

/** What `id` depends on, transitively. */
function upstreamOf(nodes: HostedRun['nodes'], id: string): string[] {
  const seen = new Set<string>()
  const stack = [...(nodes.get(id)?.deps ?? [])]
  while (stack.length > 0) {
    const d = stack.pop()!
    if (seen.has(d)) continue
    seen.add(d)
    stack.push(...(nodes.get(d)?.deps ?? []))
  }
  return [...seen]
}

/** The looks a task's share is read over, and the CPUs' busy and total time then. */
interface Mark {
  sum: number
  n: number
  times: [number, number]
}

/** How often the run queue is read: a test shard's spawns come and go within a second. */
const CROWD_EVERY_MS = 200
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
