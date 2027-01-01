// The hooks in the order core calls them: the executor, its demand, then
// `schedule`, which reads the history a plan sizes workers by.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { Cache, type TaskNode } from '@vzn/vx'
import { serveRelay } from '@vzn/vx-dte-server'
import { dte } from '../src/index.js'

/** A local cache whose history read fails: closed, so the read throws. */
function noHistory(root: string): Cache {
  const cache = new Cache(path.join(root, '.vx', 'cache'))
  cache.close()
  return cache
}

// Main 49adc41, 2026-10-23: the first ask came before `schedule` read
// history, booked a whole worker for each of 122 tasks, 0 measured, and
// 13 of the 14 it started were cancelled.
it('asks for no worker before schedule has read history', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-order-'))
  const relay = serveRelay({ port: 0, hostname: '127.0.0.1' })
  const env = { run: process.env['VX_DTE_RUN'], secret: process.env['VX_DTE_SECRET'] }
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  process.env['VX_DTE_SECRET'] = 'order-secret'
  const spawned: string[] = []
  let reads = 0
  const plugin = dte({
    relay: relay.url,
    workers: { linux: { machines: { small: { max: 2, cpu: 1, memory: '1GB' } } } },
    adapter: { spawn: (a) => void spawned.push(a.id) },
  })
  try {
    await writeFile(path.join(root, 'f'), 'x')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
        cwd: root,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'r')
    const graph = new Map(
      ['t1', 't2'].map((id) => [
        id,
        {
          id,
          deps: [],
          projectDir: root,
          config: { exec: { command: 'true' } },
        } as unknown as TaskNode,
      ]),
    )
    // Each history read fails and says so once: the count of reads.
    const warn = (m: string) => {
      if (m.startsWith('[vx] dte: tasks are packed one core each')) reads++
    }
    const ex = (await plugin.executor!({
      workspaceRoot: root,
      cacheDir: root,
      warn,
      concurrency: 1,
      artifacts: {},
      cacheFacts: () => ({}),
    } as never))!.distribution as {
      demand(remaining: ReadonlySet<string>, misses: ReadonlySet<string>): void
    }
    const ids = new Set(graph.keys())
    ex.demand(ids, ids)
    await Bun.sleep(50)
    expect(spawned).toEqual([])
    await plugin.schedule!(graph, {
      workspaceRoot: root,
      cacheDir: root,
      warn,
      branch: null,
      localCache: noHistory(root),
      refine: () => {},
      onRefine: () => {},
      flaky: () => {},
      refining: async () => {},
    } as never)
    for (let i = 0; i < 40 && spawned.length === 0; i++) await Bun.sleep(25)
    expect(spawned.length).toBeGreaterThan(0)
    // Read again once the refines promised landed: one that landed before
    // `onRefine` listened left the first read's empty history (main 49adc41).
    expect(reads).toBe(2)
  } finally {
    await plugin.teardown?.({} as never)
    await relay.stop()
    if (env.run === undefined) delete process.env['VX_DTE_RUN']
    else process.env['VX_DTE_RUN'] = env.run
    if (env.secret === undefined) delete process.env['VX_DTE_SECRET']
    else process.env['VX_DTE_SECRET'] = env.secret
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

// Cold run 3, 2026-10-23: one count across sizes started mac#1 first and
// M asked where small#1 was.
it('numbers workers within their size', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-order-'))
  const relay = serveRelay({ port: 0, hostname: '127.0.0.1' })
  const env = { run: process.env['VX_DTE_RUN'], secret: process.env['VX_DTE_SECRET'] }
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  process.env['VX_DTE_SECRET'] = 'order-secret'
  const spawned: string[] = []
  const plugin = dte({
    relay: relay.url,
    workers: {
      linux: {
        machines: {
          big: { max: 2, cpu: 2, memory: '2GB' },
          small: { max: 2, cpu: 1, memory: '1GB' },
        },
      },
    },
    adapter: { spawn: (a) => void spawned.push(a.id) },
  })
  try {
    await writeFile(path.join(root, 'f'), 'x')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
        cwd: root,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'r')
    // As many unmeasured tasks as the four workers have cores.
    const graph = new Map(
      ['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => [
        id,
        {
          id,
          deps: [],
          projectDir: root,
          config: { exec: { command: 'true' } },
        } as unknown as TaskNode,
      ]),
    )
    const warn = () => {}
    const ex = (await plugin.executor!({
      workspaceRoot: root,
      cacheDir: root,
      warn,
      concurrency: 1,
      artifacts: {},
      cacheFacts: () => ({}),
    } as never))!.distribution as {
      demand(remaining: ReadonlySet<string>, misses: ReadonlySet<string>): void
    }
    const ids = new Set(graph.keys())
    ex.demand(ids, ids)
    await plugin.schedule!(graph, {
      workspaceRoot: root,
      cacheDir: root,
      warn,
      branch: null,
      localCache: noHistory(root),
      refine: () => {},
      onRefine: () => {},
      flaky: () => {},
      refining: async () => {},
    } as never)
    for (let i = 0; i < 40 && spawned.length < 4; i++) await Bun.sleep(25)
    expect(spawned.toSorted()).toEqual([
      'linux.big#1',
      'linux.big#2',
      'linux.small#1',
      'linux.small#2',
    ])
  } finally {
    await plugin.teardown?.({} as never)
    await relay.stop()
    if (env.run === undefined) delete process.env['VX_DTE_RUN']
    else process.env['VX_DTE_RUN'] = env.run
    if (env.secret === undefined) delete process.env['VX_DTE_SECRET']
    else process.env['VX_DTE_SECRET'] = env.secret
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

// `spawn` may return void: one that threw at once escaped the plan, which
// runs in a timer, and ended the process with a stack, not the run's
// "no worker could start".
it('takes an adapter spawn that throws as a worker that could not start', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-order-'))
  const relay = serveRelay({ port: 0, hostname: '127.0.0.1' })
  const env = { run: process.env['VX_DTE_RUN'], secret: process.env['VX_DTE_SECRET'] }
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  process.env['VX_DTE_SECRET'] = 'order-secret'
  try {
    await writeFile(path.join(root, 'f'), 'x')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
        cwd: root,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'r')
    const graph = new Map([
      ['t1', { id: 't1', deps: [], projectDir: root, config: { exec: { command: 'true' } } }],
    ]) as unknown as Map<string, TaskNode>
    const warn = () => {}
    // CONTROL: one that rejects was always heard.
    for (const sync of [false, true]) {
      const spawned: string[] = []
      const plugin = dte({
        relay: relay.url,
        workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } },
        adapter: {
          spawn: (a) => {
            spawned.push(a.id)
            if (sync) throw new Error('no quota')
            return Promise.reject(new Error('no quota'))
          },
        },
      })
      try {
        const ex = (await plugin.executor!({
          workspaceRoot: root,
          cacheDir: root,
          warn,
          concurrency: 1,
          artifacts: {},
          cacheFacts: () => ({}),
        } as never))!.distribution as {
          demand(remaining: ReadonlySet<string>, misses: ReadonlySet<string>): void
        }
        await plugin.schedule!(graph, {
          workspaceRoot: root,
          cacheDir: root,
          warn,
          branch: null,
          localCache: noHistory(root),
          refine: () => {},
          onRefine: () => {},
          flaky: () => {},
          refining: async () => {},
        } as never)
        ex.demand(new Set(graph.keys()), new Set(graph.keys()))
        // A start that failed gets another go: the failure was heard.
        for (let i = 0; i < 40 && spawned.length < 2; i++) await Bun.sleep(25)
        expect({ sync, again: spawned.slice(0, 2) }).toEqual({
          sync,
          again: ['linux.small#1', 'linux.small#2'],
        })
      } finally {
        await plugin.teardown?.({} as never)
      }
    }
  } finally {
    await relay.stop()
    if (env.run === undefined) delete process.env['VX_DTE_RUN']
    else process.env['VX_DTE_RUN'] = env.run
    if (env.secret === undefined) delete process.env['VX_DTE_SECRET']
    else process.env['VX_DTE_SECRET'] = env.secret
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

// A worker let go before it joined that its adapter could not stop
// (github(): its job had a runner) joins all the same: the run counts it
// against its size's max again, rather than start one more beside it.
it('counts a worker its adapter left running against its size again', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-order-'))
  const relay = serveRelay({ port: 0, hostname: '127.0.0.1' })
  const env = { run: process.env['VX_DTE_RUN'], secret: process.env['VX_DTE_SECRET'] }
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  process.env['VX_DTE_SECRET'] = 'order-secret'
  const spawned: string[] = []
  const cancels: string[][] = []
  const plugin = dte({
    relay: relay.url,
    workers: { linux: { machines: { small: { max: 1, cpu: 1, memory: '1GB' } } } },
    adapter: {
      spawn: (a) => void spawned.push(a.id),
      cancel: async (ids) => {
        cancels.push([...ids])
        return ids
      },
    },
  })
  try {
    await writeFile(path.join(root, 'f'), 'x')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
        cwd: root,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'r')
    const graph = new Map(
      ['t1', 't2'].map((id) => [
        id,
        {
          id,
          deps: [],
          projectDir: root,
          config: { exec: { command: 'true' } },
        } as unknown as TaskNode,
      ]),
    )
    const warn = () => {}
    const ex = (await plugin.executor!({
      workspaceRoot: root,
      cacheDir: root,
      warn,
      concurrency: 1,
      artifacts: {},
      cacheFacts: () => ({}),
    } as never))!.distribution as {
      demand(remaining: ReadonlySet<string>, misses: ReadonlySet<string>): void
    }
    await plugin.schedule!(graph, {
      workspaceRoot: root,
      cacheDir: root,
      warn,
      branch: null,
      localCache: noHistory(root),
      refine: () => {},
      onRefine: () => {},
      flaky: () => {},
      refining: async () => {},
    } as never)
    ex.demand(new Set(['t1']), new Set(['t1']))
    for (let i = 0; i < 40 && spawned.length === 0; i++) await Bun.sleep(25)
    expect(spawned).toEqual(['linux.small#1'])
    // Its work gone before it joined (a task of no project here is none): let go.
    ex.demand(new Set(['elsewhere']), new Set())
    for (let i = 0; i < 40 && cancels.length === 0; i++) await Bun.sleep(25)
    expect(cancels).toEqual([['linux.small#1']])
    await Bun.sleep(100)
    ex.demand(new Set(['t2', 'elsewhere']), new Set(['t2']))
    await Bun.sleep(200)
    expect({ spawned, cancels }).toEqual({
      spawned: ['linux.small#1'],
      cancels: [['linux.small#1']],
    })
  } finally {
    await plugin.teardown?.({} as never)
    await relay.stop()
    if (env.run === undefined) delete process.env['VX_DTE_RUN']
    else process.env['VX_DTE_RUN'] = env.run
    if (env.secret === undefined) delete process.env['VX_DTE_SECRET']
    else process.env['VX_DTE_SECRET'] = env.secret
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

// Main a1950a2, 2026-11-07: core's pool for dte() was twice every
// machine's cores, 104 tasks shared by all platforms, filled in core's
// order. The 2 s arm task ranked last and waited 79 s behind x64 work
// with the arm worker idle; two Macs idled 20 s and 56 s the same way.
it('hands every ready task over, whatever its machines hold', async () => {
  const relay = serveRelay({ port: 0, hostname: '127.0.0.1' })
  const env = { run: process.env['VX_DTE_RUN'], secret: process.env['VX_DTE_SECRET'] }
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  process.env['VX_DTE_SECRET'] = 'pool-secret'
  const plugin = dte({
    relay: relay.url,
    workers: {
      hosted: {
        machines: {
          small: { max: 1, cpu: 1, memory: '1GB' },
          arm: { max: 1, cpu: 1, memory: '1GB', platform: 'linux-arm64' },
        },
      },
    },
    adapter: { spawn: () => {} },
  })
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-pool-'))
  try {
    await writeFile(path.join(root, 'f'), 'x')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
        cwd: root,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'r')
    const ex = (await plugin.executor!({
      workspaceRoot: root,
      cacheDir: root,
      warn: () => {},
      concurrency: 1,
      artifacts: {},
      cacheFacts: () => ({}),
    } as never))!.capabilities as { capacity?: number }
    expect(ex.capacity).toBe(Number.MAX_SAFE_INTEGER)
  } finally {
    await plugin.teardown?.({} as never)
    await relay.stop()
    if (env.run === undefined) delete process.env['VX_DTE_RUN']
    else process.env['VX_DTE_RUN'] = env.run
    if (env.secret === undefined) delete process.env['VX_DTE_SECRET']
    else process.env['VX_DTE_SECRET'] = env.secret
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * What `schedule` says of `nodes` (`[id, deps, exec, placed]` each, `cache`
 * those with ids in it) under a dte() of `workers`: undefined, or its error.
 */
async function plans(
  workers: NonNullable<NonNullable<Parameters<typeof dte>[0]>['workers']>,
  nodes: [string, string[], Record<string, unknown>, Partial<TaskNode>][],
  cached: string[] = [],
  adapter = true,
): Promise<string | undefined> {
  const relay = serveRelay({ port: 0, hostname: '127.0.0.1' })
  const env = { run: process.env['VX_DTE_RUN'], secret: process.env['VX_DTE_SECRET'] }
  process.env['VX_DTE_RUN'] = crypto.randomUUID()
  process.env['VX_DTE_SECRET'] = 'place-secret'
  const plugin = dte({
    relay: relay.url,
    workers,
    ...(adapter ? { adapter: { spawn: () => {} } } : {}),
  })
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-place-'))
  try {
    await writeFile(path.join(root, 'f'), 'x')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
        cwd: root,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'r')
    await plugin.executor!({
      workspaceRoot: root,
      cacheDir: root,
      warn: () => {},
      concurrency: 1,
      artifacts: {},
      cacheFacts: () => ({}),
    } as never)
    const graph = new Map(
      nodes.map(([id, deps, exec, placed]) => [
        id,
        {
          id,
          deps,
          projectDir: root,
          config: { cache: cached.includes(id), exec: { command: 'true', ...exec } },
          ...placed,
        } as unknown as TaskNode,
      ]),
    )
    return await Promise.resolve(
      plugin.schedule!(graph, {
        workspaceRoot: root,
        cacheDir: root,
        warn: () => {},
        branch: null,
        localCache: noHistory(root),
        refine: () => {},
        onRefine: () => {},
        flaky: () => {},
        refining: async () => {},
      } as never),
    ).then(
      () => undefined,
      (err: Error) => err.message,
    )
  } finally {
    await plugin.teardown?.({} as never)
    await relay.stop()
    if (env.run === undefined) delete process.env['VX_DTE_RUN']
    else process.env['VX_DTE_RUN'] = env.run
    if (env.secret === undefined) delete process.env['VX_DTE_SECRET']
    else process.env['VX_DTE_SECRET'] = env.secret
    await rm(root, { recursive: true, force: true })
  }
}

// An uncached upstream naming exec.worker 'alpha' ran there, then again
// on 'beta' for its dependant there, a worker type it does not name: the
// run gave it the dependant's place (2026-11-08).
it('refuses a plan whose task reads an uncached upstream’s files from a worker type it cannot run on', async () => {
  const machines = { small: { max: 1, cpu: 1, memory: '1GB' } }
  const workers = { alpha: { machines }, beta: { machines } }
  const graph = (worker?: string): Parameters<typeof plans>[1] => [
    ['g#gen', [], worker === undefined ? {} : { worker }, { worker: 'alpha' }],
    ['h#use', ['g#gen'], { worker: 'beta' }, { worker: 'beta' }],
  ]
  expect(await plans(workers, graph('alpha'))).toMatch(
    /h#use runs on beta:\S+ and may read what uncached g#gen leaves where it runs, which cannot be there: its exec.worker or exec.platforms say alpha:/,
  )
  // Cached, its files go by the cache to any worker.
  expect(await plans(workers, graph('alpha'), ['g#gen'])).toBeUndefined()
  // Naming no type, it runs again on the dependant's.
  expect(await plans(workers, graph())).toBeUndefined()
}, 30_000)

// A server runs beside the task that needs it, so its type binds both.
it('refuses a plan whose task reads what an uncached upstream leaves beside a server of another worker type', async () => {
  const machines = { small: { max: 1, cpu: 1, memory: '1GB' } }
  const graph: Parameters<typeof plans>[1] = [
    ['g#db', [], { worker: 'beta', persistent: { readyWhen: 'UP' } }, {}],
    ['g#gen', ['g#db'], {}, { worker: 'beta' }],
    ['h#use', ['g#gen'], {}, { worker: 'alpha' }],
  ]
  const workers = { alpha: { machines }, beta: { machines } }
  expect(await plans(workers, graph)).toMatch(
    /h#use runs on alpha:\S+ and may read what uncached g#gen leaves/,
  )
  expect(await plans(workers, graph, ['g#gen'])).toBeUndefined()
  // A server that may run beside the dependant keeps nothing off.
  const arm = { max: 1, cpu: 1, memory: '1GB', platform: 'linux-arm64' as const }
  const x64 = { ...arm, platform: 'linux-x64' as const }
  const either = (...platforms: string[]): Parameters<typeof plans>[1] => [
    ['g#db', [], { platforms, persistent: { readyWhen: 'UP' } }, {}],
    ['g#gen', ['g#db'], {}, { platform: 'linux-x64' }],
    ['h#use', ['g#gen', 'g#db'], { platforms: ['linux-arm64'] }, { platform: 'linux-arm64' }],
  ]
  const both = { hosted: { machines: { x64, arm } } }
  expect(await plans(both, either('linux-x64', 'linux-arm64'))).toBeUndefined()
  expect(await plans(both, either('linux-x64'))).toMatch(/h#use runs on linux-arm64 and may read/)
}, 30_000)

// With no adapter a worker joins as the first type of its platform: a task
// naming another type waited forever for a worker none could start, unsaid.
it('refuses a task naming a worker type no worker can join as, with no adapter', async () => {
  const machines = { small: { max: 1, cpu: 1, memory: '1GB' } }
  const workers = { linux: { machines }, gpu: { machines } }
  const graph = (worker: string): Parameters<typeof plans>[1] => [
    ['a#one', [], {}, { worker: 'linux' }],
    ['a#two', ['a#one'], { worker }, { worker }],
  ]
  expect(await plans(workers, graph('gpu'), [], false)).toMatch(
    /a#two runs on worker type 'gpu' \(exec.worker\), and with no adapter every worker joins on its own as the first type of its platform \(linux:/,
  )
  expect(await plans(workers, graph('linux'), [], false)).toBeUndefined()
  expect(await plans(workers, graph('gpu'))).toBeUndefined()
}, 30_000)

it('refuses a plan whose task reads an uncached upstream’s files from a platform it does not declare', async () => {
  const workers = {
    hosted: {
      machines: {
        small: { max: 1, cpu: 1, memory: '1GB', platform: 'linux-x64' as const },
        arm: { max: 1, cpu: 1, memory: '1GB', platform: 'linux-arm64' as const },
      },
    },
  }
  const graph = (platforms?: string[]): Parameters<typeof plans>[1] => [
    ['g#gen', [], platforms === undefined ? {} : { platforms }, { platform: 'linux-x64' }],
    ['h#use', ['g#gen'], { platforms: ['linux-arm64'] }, { platform: 'linux-arm64' }],
  ]
  expect(await plans(workers, graph(['linux-x64']))).toMatch(
    /h#use runs on linux-arm64 and may read what uncached g#gen leaves where it runs, which cannot be there: its exec.worker or exec.platforms say linux-x64/,
  )
  expect(await plans(workers, graph())).toBeUndefined()
}, 30_000)
