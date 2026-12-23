import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, expect, it } from 'bun:test'
import {
  changedTracked,
  crowdShare,
  loadMeter,
  localEnv,
  runWorker,
  swapRoots,
  trackedFiles,
  treeMeter,
} from '../src/worker.js'
import { docker, dte } from '../src/index.js'
import { errorLine } from '../src/host.js'
import { local } from './local-adapter.ts'
import { bytes, changedSinceParent, homeOf, needOf, pace, serversOf } from '../src/plugin.js'
import { isUserError, type Platform, UserError } from '@vzn/vx'
import {
  type CacheFacts,
  type CapturedChunk,
  type ExecuteRequest,
  type TaskArtifacts,
  type TaskNode,
  ui,
} from '@vzn/vx'
import { Orchestrator, runKey, wallsOf } from '../src/orchestrator.js'
import type { Need, PlanTask, Size } from '../src/plan/model.js'
import { advise } from '../src/plan/advise.js'
import { replay } from '../src/plan/replay.js'
import { playAside } from '../src/replays.js'
import { Planner, type PlannerSize } from '../src/plan/planner.js'
import { outputFiles } from '../src/outputs.js'
import { Usage } from '../src/usage.js'
import { join, RelayError } from '../src/wire.js'
import { sealOrchestrator, secretProof } from '../src/seal.js'
import type { DepOrder, RunOrder, SentOrder, ToWorker, WiredResult } from '../src/messages.js'
import { snapshot } from '../src/tree.js'
import { servedRelay } from './served-relay.js'
const R = '00000000-0000-4000-8000-000000000001'
function fakeArtifacts() {
  const saved = new Map<string, CapturedChunk[]>()
  const restored: string[] = []
  const shared: string[] = []
  const artifacts: TaskArtifacts = {
    async save() {},
    async restore(key) {
      restored.push(key)
      return saved.get(key) ?? null
    },
    async output(key) {
      return saved.get(key) ?? null
    },
    async share(key) {
      shared.push(key)
      return true
    },
    async resend(key) {
      shared.push(`${key} again`)
      return true
    },
  }
  return { artifacts, saved, restored, shared }
}

/** An orchestrator on a loopback relay, and workers of it that only listen. */
async function harness(
  nodes: Map<string, TaskNode>,
  need: (id: string) => Need = () => ({ cores: 1, memory: 10 }),
  heartbeatMs?: number,
  keyOf: (id: string) => string | undefined = () => undefined,
  tail?: (id: string) => number,
  more: {
    faulted?: () => void
    home?: string
    joinedPlace?: (size: string | undefined, platform: string | undefined) => string | undefined
    stalled?: (waiting: string) => void
    stallMs?: number
    cancel?: (ids: readonly string[]) => void
    lost?: (id: string) => void
    keys?: string | undefined
    warn?: (m: string) => void
    status?: (m: string) => void
    warmUp?: (size: string) => number | undefined
    starts?: Map<string, number>
    /** Sizes the plan may ask, each ask started through `spawn`. */
    sizes?: PlannerSize[]
    spawn?: (size: string) => string
    /** The tasks the probe says miss; the rest are likely hits (default: every task). */
    expected?: ReadonlySet<string>
    /** Awaited before each send of the orchestrator's: a slow relay. */
    sending?: (to: string, body: unknown) => Promise<void>
  } = {},
) {
  const store = fakeArtifacts()
  const cache: { facts: CacheFacts } = { facts: { refs: [], lent: {} } }
  const served = servedRelay(heartbeatMs === undefined ? {} : { heartbeatMs })
  const url = served.url
  const me = await join(url, R, 'orchestrator', null, undefined)
  const { sending } = more
  const o = new Orchestrator({
    me:
      sending === undefined
        ? me
        : new Proxy(me, {
            get: (t, k) =>
              k === 'send'
                ? async (to: string, body: unknown) => {
                    await sending(to, body)
                    return t.send(to, body)
                  }
                : Reflect.get(t, k),
          }),
    root: '/ws',
    tree: 'c',
    nodes: () => nodes,
    need,
    artifacts: store.artifacts,
    cacheFacts: async () => cache.facts,
    run: R,
    keys: R,
    keyOf,
    // As `dte()`'s, with no size to ask: every task expected, history as `need` and `tail` say.
    planner: () =>
      (planner ??= new Planner({
        nodes,
        platform: (n) => n.platform ?? more.home ?? '',
        sizes: more.sizes ?? [],
        known: (id) => {
          const c = need(id).cores
          return { ms: tail?.(id), cores: Number.isFinite(c) ? c : undefined }
        },
        expected: more.expected ?? new Set(nodes.keys()),
      })),
    ...more,
  })
  let planner: Planner | undefined
  const worker = async (cores: number, id?: string, platform?: string, memory = 100) => {
    const me = await join(
      url,
      R,
      'worker',
      { v: 1, cores, memory, tree: 'c', id, ...(platform === undefined ? {} : { platform }) },
      undefined,
    )
    const orders: RunOrder[] = []
    // As a worker reads them: a dependency sent whole before comes by name.
    const known = new Map<string, DepOrder>()
    const whole = (o: SentOrder): RunOrder => ({
      ...o,
      deps: o.deps.map((d) => {
        if (typeof d === 'string') return known.get(d)!
        known.set(d.task, d)
        return d
      }),
    })
    const batches = async (): Promise<string[][]> => {
      for (let i = 0; i < 20; i++) {
        const got = (await me.poll()).map((m) => m.body as { type: string; tasks?: SentOrder[] })
        const b = got.filter((m) => m.type === 'batch').map((m) => m.tasks!)
        orders.push(...b.flat().map(whole))
        if (b.length > 0) return b.map((t) => t.map((o) => o.task))
      }
      return []
    }
    const finish = async (
      task: string,
      key = `k-${task}`,
      result: object = { exitCode: 0, durationMs: 1 },
      more: object = {},
    ): Promise<void> => {
      store.saved.set(key, [{ text: `${task} out\n`, err: false }])
      await me.send('orchestrator', { type: 'end', task, key, result, ...more })
    }
    const say = (body: object) => me.send('orchestrator', body)
    const types = async (): Promise<string[]> => {
      const seen: string[] = []
      for (let i = 0; i < 5 && !seen.includes('exit'); i++)
        seen.push(...(await me.poll()).map((m) => (m.body as { type: string }).type))
      return seen
    }
    /** The next messages that are not batches, by type. */
    const bodies = async (): Promise<{ type: string; task?: string }[]> => {
      for (let i = 0; i < 20; i++) {
        const got = (await me.poll()).map((m) => m.body as { type: string; tasks?: SentOrder[] })
        orders.push(...got.flatMap((m) => (m.type === 'batch' ? m.tasks!.map(whole) : [])))
        const rest = got.filter((m) => !['batch', 'welcome', 'cache'].includes(m.type))
        if (rest.length > 0) return rest
      }
      return []
    }
    return {
      batches,
      bodies,
      finish,
      say,
      types,
      orders,
      poll: () => me.poll(),
      leave: () => me.leave(),
      id: me.id,
    }
  }
  const req = (taskId: string, cacheKey?: string) =>
    ({
      taskId,
      ...(cacheKey === undefined ? {} : { cacheKey }),
      workspaceRoot: '/ws',
      command: 'true',
      forwardArgs: [],
      cwd: '/ws',
      env: {},
      envDefine: {},
      outputs: { files: [], workspaceFiles: [] },
      onStdout() {},
      onStderr() {},
    }) as unknown as ExecuteRequest
  const stop = async () => {
    await o.close()
    await served.stop()
  }
  return { o, worker, req, stop, store, cache, served, planner: () => planner }
}

const node = (id: string, deps: string[] = [], platform?: string) =>
  [
    id,
    {
      id,
      deps,
      projectDir: '/ws',
      ...(platform === undefined ? {} : { platform }),
      config: { exec: { command: 'x' } },
    } as unknown as TaskNode,
  ] as const

// Liveness fuzz: usage bun tests/findings-live-fuzz.ts <from> <count> [mode flags]
const rng = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0
  let t = Math.imul(s ^ (s >>> 15), 1 | s)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const PL = ['linux-x64', 'darwin-arm64']
const F = {
  mixed: process.env.MIXED !== '0',
  startFail: Number(process.env.SF ?? 0.25),
  lose: Number(process.env.LOSE ?? 0.1),
  fault: Number(process.env.FAULT ?? 0.03),
  uncached: Number(process.env.UNC ?? 0.4),
  exit: Number(process.env.EXIT ?? 0.12),
}
async function one(seed: number): Promise<string | undefined> {
  const r = rng(seed)
  let n = 3 + Math.floor(r() * 14)
  const nPl = F.mixed && r() < 0.5 ? 2 : 1
  const deps = new Map<string, string[]>()
  const pl = new Map<string, string>()
  const unc = new Set<string>()
  const ids = Array.from({ length: n }, (_, i) => `t${i}`)
  ids.forEach((id, i) => {
    const d = ids.slice(0, i).filter(() => r() < 1.6 / (i + 1))
    deps.set(id, d)
    pl.set(id, PL[Math.floor(r() * nPl)]!)
    if (r() < F.uncached) unc.add(id)
  })
  // groups run nothing; a cached task may turn out a hit, foreseen or not
  const group = new Set(ids.filter((id) => !unc.has(id) && r() < Number(process.env.GROUP ?? 0.15)))
  const hit = new Set(
    ids.filter((id) => !unc.has(id) && !group.has(id) && r() < Number(process.env.HIT ?? 0.2)),
  )
  const expected = new Set(ids.filter((id) => !group.has(id) && r() < (hit.has(id) ? 0.3 : 0.8)))
  // dte() refuses an uncached upstream on another platform only when it names it; keep them alike here
  if (process.env.CROSS === '0')
    for (const id of ids) for (const d of deps.get(id)!) if (pl.get(d) !== pl.get(id)) unc.delete(d)
  if (process.env.G) {
    const g = JSON.parse(process.env.G) as Record<
      string,
      [string, string[], boolean, number, number]
    >
    ids.length = 0
    deps.clear()
    pl.clear()
    unc.clear()
    for (const [id, [p, d, u]] of Object.entries(g)) {
      ids.push(id)
      deps.set(id, d)
      pl.set(id, p === 'mac' ? PL[1]! : PL[0]!)
      if (u) unc.add(id)
    }
  }
  const G = process.env.G
    ? (JSON.parse(process.env.G) as Record<string, [string, string[], boolean, number, number]>)
    : undefined
  const ms = new Map(
    ids.map((id) => [
      id,
      G?.[id]?.[3] ?? (5 + Math.floor(r() * 120)) * (process.env.EXACT ? 5 : 1),
    ]),
  )
  const cores = new Map(
    ids.map((id) => [id, G?.[id]?.[4] ?? (r() < 0.7 ? 0.3 + r() : 1 + Math.floor(r() * 2))]),
  )
  const sizes: PlannerSize[] = []
  if (G)
    for (const [name, platform] of [
      ['linux', PL[0]!],
      ['mac', PL[1]!],
    ] as const)
      sizes.push({
        name,
        max: Number(process.env.MAX ?? 2),
        cores: 2,
        memory: 100,
        platform,
        warmUpMs: process.env.EXACT ? 160 : 30,
      })
  else
    for (let p = 0; p < nPl; p++)
      for (let k = 0; k < (r() < 0.4 ? 2 : 1); k++)
        sizes.push({
          name: `s${p}${k}`,
          max: 1 + Math.floor(r() * 5),
          cores: k === 0 ? 2 : 4,
          memory: 100,
          platform: PL[p]!,
          warmUpMs: process.env.EXACT ? 160 : 30,
        })
  // MEMORY: needs, sizes with a little less than declared, dev servers whose memory only a heartbeat tells
  const pick = <T>(a: T[]): T => a[Math.floor(r() * a.length)]!
  const has = new Map<string, number>()
  for (const [i, z] of sizes.entries()) {
    const m = pick([100, 100, 200])
    sizes[i] = { ...z, memory: m }
    has.set(z.name, m - pick([0, 0, 1]))
  }
  const mem = new Map(ids.map((id) => [id, pick([0, 5, 10, 30, 50, 60, 80, 95])]))
  const filled = new Map(
    ids.flatMap((id) => {
      const fits = sizes.filter((z) => z.platform === pl.get(id))
      return r() < 0.15 && fits.length > 0 ? [[id, has.get(pick(fits).name)!] as const] : []
    }),
  )
  const srv = new Map(ids.filter(() => r() < 0.35).map((id) => [id, `dev${Math.floor(r() * 2)}`]))
  const srvMem = new Map([
    ['dev0', pick([5, 30, 60])],
    ['dev1', pick([5, 30, 60])],
  ])
  const needs = (id: string): Need => ({
    ...(filled.has(id)
      ? {
          cores: Infinity,
          memory: Infinity,
          above: { cores: Infinity, memory: filled.get(id)! },
        }
      : { cores: cores.get(id)!, memory: mem.get(id)! }),
    platform: pl.get(id)!,
    ...(srv.has(id) ? { servers: [{ id: srv.get(id)!, cores: 0 }] } : {}),
  })
  const nodes = new Map(
    ids.map((id) => [
      id,
      {
        id,
        deps: deps.get(id)!,
        projectDir: '/ws',
        platform: pl.get(id),
        config: group.has(id)
          ? {}
          : {
              exec: { command: 'x' },
              ...(unc.has(id) ? {} : { cache: true }),
              outputs: { files: [`${id}/**`] },
            },
      } as unknown as TaskNode,
    ]),
  )
  const tries = new Map(ids.map((id) => [id, Math.floor(r() * 3)]))
  let o: Orchestrator | undefined
  const log: string[] = []
  const t0 = performance.now()
  const say = (m: string) => log.push(`${Math.round(performance.now() - t0)} ${m}`)
  const ran = new Map<string, number>()
  let nth = 0
  let over = false
  if (process.env.V)
    console.log(
      ids
        .map(
          (i) =>
            `${i} ${pl.get(i)!.slice(0, 5)} ${unc.has(i) ? 'UNCACHED' : group.has(i) ? 'group' : hit.has(i) ? 'hit' : 'cached'}${expected.has(i) ? '' : ' unforeseen'} <- ${deps.get(i)}`,
        )
        .join('\n'),
    )
  const known = process.env.EXACT ? true : r() < 0.8
  const h = await harness(
    nodes,
    needs,
    200,
    (id) => (unc.has(id) ? undefined : `k-${id}`),
    known ? (id) => ms.get(id)! : undefined,
    {
      home: PL[0]!,
      stallMs: 1500,
      stalled: (w) => say(`STALLED ${w}`),
      warn: (m) => say(m),
      ...({ adapter: true } as object),
      sizes,
      expected,
      spawn: (size) => {
        const id = `${size}#${++nth}`
        const s = sizes.find((x) => x.name === size)!
        o!.spawned(id, { size, cpu: s.cores, memory: s.memory, platform: s.platform! })
        say(`ask ${id}`)
        const fails = r() < F.startFail
        const wait = process.env.EXACT ? 150 : 5 + r() * 120
        setTimeout(() => {
          if (over) return
          if (fails) {
            say(`startfail ${id}`)
            o!.failed(id, 'install exited 1')
          } else
            void run(id, s).catch((e: Error) => {
              if (!over) say(`worker ${id}: ${e.message}`)
            })
        }, wait)
        return id
      },
    },
  )
  o = h.o
  const wrong: string[] = []
  const ups = (id: string): string[] => {
    const out = new Set<string>()
    const walk = (x: string): void => {
      for (const d of deps.get(x)!) if (!out.has(d)) (out.add(d), walk(d))
    }
    walk(id)
    return [...out]
  }
  const run = async (id: string, s: PlannerSize): Promise<void> => {
    const w = await h.worker(s.cores, id, s.platform!, has.get(s.name)!)
    const now = new Set<string>()
    const up = new Set<string>()
    let batch = 0
    let quiet = performance.now()
    const beat = setInterval(() => {
      if (gone || over) return clearInterval(beat)
      if (performance.now() - quiet < 80) return
      quiet = performance.now()
      let memory = 2
      for (const t of now) memory += filled.has(t) ? filled.get(t)! : mem.get(t)!
      for (const d of up) memory += srvMem.get(d)!
      void w
        .say({
          type: 'report',
          running: [...now],
          batch,
          load: { cpu: now.size * 0.5, memory, tasks: now.size * 0.5 },
        })
        .catch(() => {})
    }, 20)
    ran.set(id, 0)
    say(`join ${id}`)
    let gone = false
    const made = new Set<string>()
    for (;;) {
      if (gone || over) return
      let got
      try {
        got = await w.poll()
      } catch (e) {
        say(`${id} poll ended: ${(e as Error).message}`)
        return
      }
      for (const m of got) {
        const b = m.body as { type: string; tasks?: SentOrder[] }
        if (b.type === 'exit') {
          say(`exit ${id}`)
          gone = true
          await w.leave()
          return
        }
        if (b.type !== 'batch') continue
        batch++
        for (const t of b.tasks!) {
          now.add(t.task)
          if (srv.has(t.task)) up.add(srv.get(t.task)!)
          say(`${id} gets ${t.task}`)
          const lacks = ups(t.task).filter((d) => unc.has(d) && !made.has(d))
          if (lacks.length > 0)
            (wrong.push(`${id} runs ${t.task} without ${lacks}`),
              say(`WRONG ${id} runs ${t.task} without ${lacks}`))
          if (hit.has(t.task) || group.has(t.task)) wrong.push(`${id} runs ${t.task}`)
          const lose = r() < F.lose,
            fault = r() < F.fault
          setTimeout(async () => {
            if (gone || over) return
            now.delete(t.task)
            quiet = performance.now()
            if (lose) {
              gone = true
              say(`LOST ${id} at ${t.task}`)
              await w.leave()
              if (r() < 0.5) o!.failed(id, 'job ended')
              return
            }
            ran.set(id, ran.get(id)! + 1)
            if (fault) {
              say(`fault ${id} ${t.task}`)
              await w.say({ type: 'fault', task: t.task, reason: 'ENOSPC' })
              return
            }
            if (r() < F.exit) {
              say(`${id} EXIT1 ${t.task}`)
              await w.finish(t.task, `k-${t.task}`, { exitCode: 1, durationMs: ms.get(t.task)! })
              return
            }
            say(`${id} ends ${t.task}`)
            made.add(t.task)
            await w.finish(t.task, `k-${t.task}`, { exitCode: 0, durationMs: ms.get(t.task)! })
          }, ms.get(t.task)!)
        }
      }
    }
  }
  const state = new Map<string, string>()
  let last = performance.now()
  const go = (id: string): void => {
    if (state.has(id)) return
    if (deps.get(id)!.some((d) => state.get(d) !== 'ok')) {
      if (deps.get(id)!.some((d) => state.get(d)?.startsWith('fail') === true)) {
        state.set(id, 'fail: dep')
        ids.forEach(go)
      }
      return
    }
    if (group.has(id) || hit.has(id)) {
      state.set(id, 'ok')
      if (hit.has(id)) (h.planner()?.drop(id, 0), h.o.poke())
      last = performance.now()
      ids.forEach(go)
      return
    }
    state.set(id, 'out')
    const again = (attempt: number): Promise<{ exitCode: number }> =>
      h.o
        .execute({
          ...h.req(id, unc.has(id) ? undefined : `k-${id}`),
          platform: pl.get(id),
          ...(attempt > 1 ? { attempt } : {}),
        } as ExecuteRequest)
        .then((x) => (x.exitCode !== 0 && attempt <= tries.get(id)! ? again(attempt + 1) : x))
    void again(1).then(
      (x) => {
        if (x.exitCode !== 0) {
          state.set(id, 'fail: exit')
          say(`failed ${id}`)
          last = performance.now()
          return ids.forEach(go)
        }
        state.set(id, 'ok')
        say(`done ${id}`)
        last = performance.now()
        ids.forEach(go)
      },
      (e: Error) => {
        state.set(id, `fail: ${e.message}`)
        say(`FAILED ${id}: ${e.message}`)
        last = performance.now()
        ids.forEach(go)
      },
    )
  }
  ids.forEach(go)
  const open = () => ids.some((id) => !state.has(id) || state.get(id) === 'out')
  while (open() && performance.now() - last < 5000) await Bun.sleep(20)
  const hung = open()
  const empty = [...ran].filter(([, k]) => k === 0).map(([id]) => id)
  over = true
  const online = (h.o as any).workers.size
  await h.stop().catch(() => {})
  if (nth > 40)
    return `ASKS ${nth} seed ${seed}\n  ${JSON.stringify([...filled])} ${JSON.stringify([...has])}\n  sizes ${JSON.stringify(sizes)}\n  ${log.slice(0, 60).join('\n  ')}`
  const failed = [...state.values()].filter((s) => s.startsWith('fail'))
  const head = `seed ${seed} n=${n} pl=${nPl} asks=${nth} failed=${failed.length} empty=${empty.join(',') || '-'}`
  if (wrong.length > 0) return `WRONG ${head} ${wrong[0]}\n  ${log.join('\n  ')}`
  if (hung)
    return `HANG ${head} online=${online}\n  open: ${ids
      .filter((i) => state.get(i) === 'out' || !state.has(i))
      .map((i) => `${i}(${pl.get(i)!.slice(0, 5)} ${state.get(i) ?? 'unready'})`)
      .join(
        ' ',
      )}\n  mem ${JSON.stringify([...mem])} filled ${JSON.stringify([...filled])} srv ${JSON.stringify([...srv])} ${JSON.stringify([...srvMem])} has ${JSON.stringify([...has])}\n  sizes ${JSON.stringify(sizes)}\n  ${log.join('\n  ')}`
  if (process.env.V) return `${head}\n  ${JSON.stringify([...deps])}\n  ${log.join('\n  ')}`
  const why = failed.find((s) => s !== 'fail: dep')
  return why === undefined && empty.length === 0 ? undefined : `${head}${why ? ` ${why}` : ''}`
}
const from = Number(process.argv[2]),
  count = Number(process.argv[3])
let next = from,
  bad = 0
await Promise.all(
  Array.from({ length: Number(process.env.J ?? 12) }, async () => {
    while (next < from + count) {
      const s = next++
      const m = await one(s).catch((e: Error) => `THREW seed ${s} ${e.stack}`)
      if (m !== undefined) {
        bad++
        console.log(m)
      }
    }
  }),
)
console.log(`seeds ${count} reported ${bad}`)
process.exit(0)
