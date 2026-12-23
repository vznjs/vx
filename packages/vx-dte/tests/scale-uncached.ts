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
import { joinOffLoop } from '../src/wire-thread.js'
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
      return saved.get(key) ?? (process.env.RURL ? [{ text: 'x', err: false }] : null)
    },
    async output(key) {
      return saved.get(key) ?? (process.env.RURL ? [{ text: 'x', err: false }] : null)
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
  const url = process.env.RURL ?? served.url
  // off the loop, as dte() joins
  const me = await joinOffLoop(url, R, null, undefined)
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
  const worker = async (cores: number, id?: string, platform?: string) => {
    const me = await join(
      url,
      R,
      'worker',
      { v: 1, cores, memory: 100, tree: 'c', id, ...(platform === undefined ? {} : { platform }) },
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


// scale: bun tests/scale-uncached.ts <projects> <uncached 0|1> <workers>: how long the run's own planning takes with fake workers that answer at once
if (process.env.APART && !process.env.RURL) {
  // relay and workers in this process, the orchestrator in a child: its long plans leave them free
  const served = servedRelay({ heartbeatMs: 2000 })
  const kid = Bun.spawn(['bun', ...process.argv.slice(1)], { env: { ...process.env, RURL: served.url }, stdout: 'inherit', stderr: 'inherit' })
  await Bun.sleep(3000)
  let gone = 0
  for (let w = 0; w < Number(process.argv[4]); w++) {
    const x = await join(served.url, R, 'worker', { v: 1, cores: 4, memory: 100, tree: 'c', id: `w${w}` }, undefined)
    void (async () => {
      const t0 = performance.now()
      for (;;) {
        let got
        try { got = await x.poll() } catch (e) { gone++; console.log(`worker w${w} gave up after ${((performance.now() - t0) / 1000).toFixed(0)} s: ${(e as Error).message}`); return }
        for (const m of got) {
          const b = m.body as { type: string; tasks?: SentOrder[] }
          if (b.type !== 'batch') continue
          for (const t of b.tasks!) setTimeout(() => void x.send('orchestrator', { type: 'end', task: t.task, key: `k-${t.task}`, result: { exitCode: 0, durationMs: 1 } }).catch(() => {}), Number(process.env.MS ?? 20))
        }
      }
    })()
  }
  const rc = await kid.exited
  console.log(`run rc ${rc}, workers that gave up: ${gone}`)
  process.exit(0)
}
const [N, U, WK] = process.argv.slice(2).map(Number) as [number, number, number]
const unc = new Set<string>(), deps = new Map<string, string[]>()
let seed = 7
const r = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
for (let i = 0; i < N; i++) {
  deps.set(`gen${i}`, [])
  if (U) unc.add(`gen${i}`)
  const ups = new Set<number>()
  const L = Number(process.env.LAYERS ?? 0), size = N / (L || 1), layer = Math.floor(i / size)
  for (let k = 0; k < 3 && i > 0; k++) if (L === 0) ups.add(Math.floor(r() * i)); else if (layer > 0) ups.add(Math.floor((layer - 1 + r()) * size))
  deps.set(`build${i}`, [`gen${i}`, ...[...ups].map((u) => `build${u}`)])
}
const ids = [...deps.keys()]
const nodes = new Map(ids.map((id) => [id, { id, deps: deps.get(id)!, projectDir: '/ws', config: { exec: { command: 'x' }, ...(unc.has(id) ? {} : { cache: true }), outputs: { files: [`${id}/**`] } } } as unknown as TaskNode]))
const h = await harness(nodes, () => ({ cores: 1, memory: 1 }), 2000, (id) => (unc.has(id) ? undefined : `k-${id}`), () => 100, { sizes: [], stallMs: 60000, warn: (m) => console.log('run says:', m), status: (m) => console.log('run says:', m) })
let over = false
const TASKMS = Number(process.env.MS ?? 20)
let runs = 0
for (let w = 0; !process.env.RURL && w < WK; w++) {
  const x = await h.worker(4, `w${w}`)
  void (async () => { while (!over) { let got; try { got = await x.poll() } catch { return } for (const m of got) { const b = m.body as { type: string; tasks?: SentOrder[] }; if (b.type !== 'batch') continue; for (const t of b.tasks!) setTimeout(() => { runs++; if (!over) void x.finish(t.task, `k-${t.task}`, { exitCode: 0, durationMs: TASKMS }).catch(() => {}) }, TASKMS) } } })()
}
const left = new Map(ids.map((id) => [id, deps.get(id)!.length])), down = new Map<string, string[]>()
for (const [id, d] of deps) for (const x of d) (down.get(x) ?? down.set(x, []).get(x)!).push(id)
const o = h.o as any, pump = o.pump.bind(o)
let over1 = 0, spent = 0, n = 0, worst = 0
o.pump = () => { const t = performance.now(); pump(); const d = performance.now() - t; spent += d; n++; worst = Math.max(worst, d); if (d > 1000) over1++ }
const t0 = performance.now()
await new Promise<void>((done) => {
  let todo = ids.length
  const go = (id: string): void => void h.o.execute(h.req(id, unc.has(id) ? undefined : `k-${id}`)).then(() => { if (--todo === 0) return done(); for (const d of down.get(id) ?? []) { left.set(d, left.get(d)! - 1); if (left.get(d) === 0) go(d) } }, (e: Error) => { console.log(id, e.message); process.exit(1) })
  for (const id of ids) if (left.get(id) === 0) go(id)
})
console.log(`tasks ${ids.length} uncached ${unc.size} workers ${WK}: wall ${((performance.now() - t0) / 1000).toFixed(1)} s, runs ${runs}, plans ${n}, planning ${(spent / 1000).toFixed(1)} s, longest ${worst.toFixed(0)} ms, over 1 s: ${over1}`)
over = true
process.exit(0)
