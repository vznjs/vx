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
import { nestedIn, Orchestrator, runKey } from '../src/orchestrator.js'
import type { Need, PlanTask, Size } from '../src/plan/model.js'
import { advise } from '../src/plan/advise.js'
import { replay } from '../src/plan/replay.js'
import { playAside } from '../src/replays.js'
import { Planner, type PlannerSize } from '../src/plan/planner.js'
import { names, outputFiles } from '../src/outputs.js'
import { Usage } from '../src/usage.js'
import { join, RelayError } from '../src/wire.js'
import { sealOrchestrator, secretProof } from '../src/seal.js'
import type { DepOrder, RunOrder, SentOrder, ToWorker, WiredResult } from '../src/messages.js'
import { snapshot } from '../src/tree.js'
import { servedRelay } from './served-relay.js'

/** Run ids: random UUIDs, as the relay takes. */
const R = '00000000-0000-4000-8000-000000000001'

// A worker that ends with an error leaves its log in a `vx-dte-logs-*`
// under TMPDIR, the user's to read: here, under a TMPDIR of this file's.
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'vx-dte-units-'))
const savedTmp = process.env['TMPDIR']
process.env['TMPDIR'] = tmpRoot
afterAll(() => {
  if (savedTmp === undefined) delete process.env['TMPDIR']
  else process.env['TMPDIR'] = savedTmp
  rmSync(tmpRoot, { recursive: true, force: true })
})

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-unit-'))
  dirs.push(d)
  return d
}

/** A worker's frames as their messages: `together` holds several. */
const flat = <M extends { from: string; body: unknown }>(frames: M[]): M[] =>
  frames.flatMap((f) => {
    const b = f.body as { type?: string; messages?: unknown[] }
    return b.type === 'together' ? b.messages!.map((body) => ({ ...f, body })) : [f]
  })

/** A tmp dir that is a git checkout, as a worker's root is: a save is
 *  withheld where git cannot diff the task's project. */
const checkout = async (): Promise<string> => {
  const d = await tmp()
  // Each step checked: a fixture git refused read as a save withheld.
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], {
      cwd: d,
      stderr: 'pipe',
    })
    if (r.exitCode !== 0) throw new Error(`git ${a[0]}: ${r.stderr.toString()}`)
  }
  // A tracked file, as a worker's checkout has: of an empty tree, CI's git
  // (2.56) took no snapshot, so every save was withheld; 2.43 took one.
  await writeFile(path.join(d, 'README'), '')
  git('init', '-q')
  git('add', 'README')
  git('commit', '-q', '-m', 'i')
  return d
}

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
    sent?: Map<string, number>
    pinWaitMs?: number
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
  return { o, worker, req, stop, store, cache, served }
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

const PLAT = { small: 'linux-x64', mac: 'darwin-arm64' } as Record<string, string>
async function rig(
  tasks: [string, string][],
  sizes: [string, number, number][],
  stalled: string[],
  deps: Record<string, string[]> = {},
  cached: string[] = [],
  measured = true,
) {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const of = new Map(tasks.map(([id, s]) => [id, PLAT[s]!]))
  const h = await harness(
    new Map(
      tasks.map(([id, s]) => {
        const n = node(id, deps[id] ?? [], PLAT[s]!)[1]
        return [
          id,
          cached.includes(id) ? ({ ...n, config: { ...n.config, cache: true } } as TaskNode) : n,
        ]
      }),
    ),
    (id) => ({ cores: 1, memory: 10, platform: of.get(id) }),
    400,
    undefined,
    measured ? () => 60_000 : undefined,
    {
      home: 'linux-x64',
      stallMs: 500,
      stalled: (w) => stalled.push(w),
      ...({ adapter: true } as object),
      sizes: sizes.map(([name, max, cores]) => ({
        name,
        max,
        cores,
        memory: 100,
        platform: PLAT[name]!,
        warmUpMs: 10,
      })),
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, { size, cpu: 2, memory: 100, platform: PLAT[size]! })
        asked.push(id)
        return id
      },
    },
  )
  o = h.o
  const ends = new Map<string, string>()
  const run = (id: string) =>
    void h.o.execute({ ...h.req(id), platform: of.get(id) } as ExecuteRequest).then(
      () => ends.set(id, 'passed'),
      (e: Error) => ends.set(id, `failed: ${e.message}`),
    )
  return { h, asked, ends, run }
}

const until = async (f: () => boolean, ms = 3000): Promise<boolean> => {
  for (const end = performance.now() + ms; performance.now() < end; await Bun.sleep(20))
    if (f()) return true
  return f()
}

// D1 (org/hardening-findings/distributed.md)
it('D1: an uncached task read by a Linux and a Mac task runs once on each, not for good', async () => {
  const { h, asked, ends, run } = await rig(
    [
      ['gen', 'small'],
      ['lin', 'small'],
      ['mac', 'mac'],
    ],
    [
      ['small', 2, 2],
      ['mac', 2, 2],
    ],
    [],
    { lin: ['gen'], mac: ['gen'] },
    ['lin', 'mac'],
  )
  let gens = 0
  let over = false
  const joined = new Set<string>()
  /** Every worker asked joins and runs each task sent in 20 ms. */
  const work = async (id: string): Promise<void> => {
    const w = await h.worker(2, id, PLAT[id.split('#')[0]!]!)
    for (;;) {
      const got = await w.poll().catch(() => undefined)
      if (got === undefined || over) return
      for (const { body } of got) {
        const m = body as { type: string; tasks?: SentOrder[] }
        if (m.type === 'exit') return void (await w.leave())
        for (const t of m.type === 'batch' ? m.tasks! : []) {
          if (t.task === 'gen') gens++
          setTimeout(() => void w.finish(t.task).catch(() => {}), 20)
        }
      }
    }
  }
  const joining = setInterval(() => {
    for (const id of asked) if (!joined.has(id)) void (joined.add(id), work(id))
  }, 20)
  try {
    run('gen')
    expect(await until(() => ends.has('gen'))).toBe(true)
    run('lin')
    run('mac')
    await until(() => ends.size === 3, 3000)
    expect([[...ends].sort(), gens]).toEqual([
      [
        ['gen', 'passed'],
        ['lin', 'passed'],
        ['mac', 'passed'],
      ],
      2,
    ])
  } finally {
    over = true
    clearInterval(joining)
    await h.stop()
  }
}, 30_000)

// D2
it('D2: a Mac task fails once no Mac worker can start, a Linux worker online or not', async () => {
  const { h, asked, ends, run } = await rig(
    [
      ['lin', 'small'],
      ['mac', 'mac'],
    ],
    [
      ['small', 1, 2],
      ['mac', 9, 2],
    ],
    [],
  )
  try {
    run('lin')
    run('mac')
    await until(() => asked.length >= 2)
    const a = await h.worker(
      2,
      asked.find((x) => x.startsWith('small'))!,
      PLAT['small'],
    )
    expect(await a.batches()).toEqual([['lin']])
    const done = new Set<string>()
    await until(() => {
      for (const x of asked)
        if (x.startsWith('mac') && !done.has(x)) {
          done.add(x)
          h.o.failed(x, 'install exited 1')
        }
      return done.size === 4
    })
    expect(done.size).toBe(4)
    await a.finish('lin')
    // The Linux worker is told to exit; nothing is online or starting.
    expect(await a.types()).toContain('exit')
    await until(() => ends.has('mac'), 3000)
    expect(ends.get('mac')).toMatch(/^failed: no worker could start/)
  } finally {
    await h.stop()
  }
}, 30_000)

// D3: no task measured yet, as on a repo's first runs.
it('D3: a faulted Mac worker of a size with max 1 is replaced, a Linux worker online', async () => {
  const { h, asked, ends, run } = await rig(
    [
      ['lin', 'small'],
      ['mac', 'mac'],
    ],
    [
      ['small', 1, 2],
      ['mac', 1, 2],
    ],
    [],
    {},
    ['lin', 'mac'],
    false,
  )
  try {
    run('lin')
    run('mac')
    await until(() => asked.length >= 2)
    const l = await h.worker(
      2,
      asked.find((x) => x.startsWith('small'))!,
      PLAT['small'],
    )
    const m = await h.worker(
      2,
      asked.find((x) => x.startsWith('mac'))!,
      PLAT['mac'],
    )
    expect(await l.batches()).toEqual([['lin']])
    expect(await m.batches()).toEqual([['mac']])
    await m.say({ type: 'fault', task: 'mac', reason: 'ENOSPC' })
    // Another is asked, or the task fails: not a wait for good.
    const moved = () => asked.filter((x) => x.startsWith('mac')).length > 1 || ends.has('mac')
    await until(moved, 4000)
    expect(moved()).toBe(true)
  } finally {
    await h.stop()
  }
}, 30_000)

// D6: gitlab() cannot see a worker's job end, so the refusal is all the run hears.
it('D6: a started worker refused for its tree counts as a failed start', async () => {
  const { h, asked, ends, run } = await rig([['lin', 'small']], [['small', 9, 2]], [])
  try {
    run('lin')
    const refusedAll = new Set<string>()
    const end = performance.now() + 6000
    while (performance.now() < end && !ends.has('lin')) {
      for (const id of asked)
        if (!refusedAll.has(id)) {
          refusedAll.add(id)
          const w = await join(
            h.served.url,
            R,
            'worker',
            { v: 1, cores: 2, memory: 100, tree: 'other', id, platform: PLAT['small'] },
            undefined,
          )
          // It exits on the refusal, as `vx dte worker` does.
          for (let i = 0; i < 20; i++) {
            const got = await w.poll()
            if (got.some((m) => (m.body as { type: string }).type === 'refused')) break
          }
          await w.leave()
        }
      await Bun.sleep(20)
    }
    expect(refusedAll.size).toBeGreaterThan(0)
    // Three more tries, as for any failed start, then the run says why.
    expect(ends.get('lin')).toMatch(/^failed: no worker could start/)
  } finally {
    await h.stop()
  }
}, 30_000)

/** `a` and `b` on a worker each, `x` after both; `a`'s command ends, and its worker says so (`ran`) while it saves. */
async function saving(cached: string[], ran: boolean) {
  const r = await rig(
    [
      ['a', 'small'],
      ['b', 'small'],
      ['x', 'small'],
    ],
    [['small', 2, 1]],
    [],
    { x: ['a', 'b'] },
    cached,
  )
  const { h, asked, run } = r
  run('a')
  run('b')
  await until(() => asked.length >= 2)
  const one = await h.worker(1, asked[0], PLAT['small'])
  const two = await h.worker(1, asked[1], PLAT['small'])
  const [t1] = (await one.batches()).flat()
  const [t2] = (await two.batches()).flat()
  expect([t1, t2].sort()).toEqual(['a', 'b'])
  if (ran) await one.say({ type: 'ran', task: t1, startedAt: Date.now() - 50, ranAt: Date.now() })
  await Bun.sleep(300)
  await one.finish(t1!)
  await until(() => r.ends.has(t1!))
  return { ...r, one, two, t2: t2! }
}

// critical-distributed-run-waits-forever-after-a-worker-saves
for (const ran of [false, true])
  it(`a task after two uncached ones runs, the first's worker ${ran ? 'said its command ended, then saved' : 'only said it ended'}`, async () => {
    const { h, asked, ends, run, one, two, t2 } = await saving(['x'], ran)
    let over = false
    const work = async (w: Awaited<ReturnType<typeof h.worker>>): Promise<void> => {
      for (;;) {
        const got = await w.poll().catch(() => undefined)
        if (got === undefined || over) return
        for (const { body } of got) {
          const m = body as { type: string; tasks?: SentOrder[] }
          if (m.type === 'exit') return void (await w.leave())
          for (const t of m.type === 'batch' ? m.tasks! : [])
            setTimeout(() => void w.finish(t.task).catch(() => {}), 20)
        }
      }
    }
    try {
      await two.finish(t2)
      await until(() => ends.has(t2))
      run('x')
      void work(one)
      void work(two)
      const joined = new Set(asked)
      // 15 s: past the 10 s a task waits for the worker holding its files
      await until(() => {
        for (const id of asked)
          if (!joined.has(id)) void (joined.add(id), h.worker(1, id, PLAT['small']).then(work))
        return ends.has('x')
      }, 15_000)
      expect(ends.get('x')).toBe('passed')
    } finally {
      over = true
      await h.stop()
    }
  }, 40_000)

// major-distributed-idle-worker-kept-to-the-end
for (const ran of [false, true])
  it(`an idle worker no task needs is let go, ${ran ? 'having said its command ended, then saved' : 'having only said it ended'}`, async () => {
    const { h, one } = await saving(['a', 'b', 'x'], ran)
    try {
      let exited = false
      void one.types().then((t) => (exited = t.includes('exit')))
      await until(() => exited, 3000)
      expect(exited).toBe(true)
    } finally {
      await h.stop()
    }
  }, 40_000)

// major-distributed-run-fails-when-its-only-worker-is-lost-between-tasks
for (const cached of [true, false])
  it(`a run whose only worker is lost between two tasks goes on, the first ${cached ? 'cached' : 'uncached'}`, async () => {
    const { h, asked, ends, run } = await rig(
      [
        ['a', 'small'],
        ['x', 'small'],
      ],
      [['small', 3, 2]],
      [],
      { x: ['a'] },
      cached ? ['a', 'x'] : ['x'],
    )
    let over = false
    const work = async (w: Awaited<ReturnType<typeof h.worker>>): Promise<void> => {
      for (;;) {
        const got = await w.poll().catch(() => undefined)
        if (got === undefined || over) return
        for (const { body } of got) {
          const m = body as { type: string; tasks?: SentOrder[] }
          if (m.type === 'exit') return void (await w.leave())
          for (const t of m.type === 'batch' ? m.tasks! : [])
            setTimeout(() => void w.finish(t.task).catch(() => {}), 20)
        }
      }
    }
    try {
      run('a')
      await until(() => asked.length > 0)
      const one = await h.worker(2, asked[0], PLAT['small'])
      expect(await one.batches()).toEqual([['a']])
      await one.finish('a')
      await until(() => ends.has('a'))
      // Its job died (a runner shut down, a spot machine taken back).
      h.o.failed(asked[0]!, 'job cancelled')
      const joined = new Set(asked.slice(0, 1))
      run('x')
      await until(() => {
        for (const id of asked)
          if (!joined.has(id)) void (joined.add(id), h.worker(2, id, PLAT['small']).then(work))
        return ends.has('x')
      }, 5000)
      expect(ends.get('x')).toBe('passed')
    } finally {
      over = true
      await h.stop()
    }
  }, 30_000)
