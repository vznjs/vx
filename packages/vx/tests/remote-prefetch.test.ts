// `startRemotePrefetch` driven directly over a prepared run, with a layer
// that records what the pass asks of it. The e2e rows in
// `orchestrator-remote.test.ts` see the pass only through the wire, where
// execute-task's own lookups race it: its GETs overlap the pool's, and its
// context wins a pull the pass did not start. These rows see the pass alone
// (C-31).

import { rm } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import type { CacheLayer } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { prepareRun } from './helpers/orchestrator.js'
import { startRemotePrefetch } from '../src/orchestrator/remote-prefetch.js'

const TIMEOUT = 30_000

const quiet: Logger = {
  status() {},
  taskStdout() {},
  taskStderr() {},
  taskComplete() {},
}

const CACHED = (command: string, outputs: string): string => `
  export default {
    tasks: {
      build: {
        exec: { command: ${JSON.stringify(command)} },
        inputs: { files: ['src/**'] }, outputs: ${outputs}, cache: true,
      },
    },
  }
`

interface Recorded {
  prefetched: [string, Parameters<CacheLayer['prefetch']>[1]][]
  probed: string[][]
  maxInFlight: number
}

/**
 * The prepared cache with the three calls the pass makes answered here.
 * `present` undefined: the layer has no batch probe, so every stable key is
 * pulled. Each pull stays pending past a macrotask, so every pump the pass
 * starts is in flight at once before any settles.
 */
function recording(
  cache: CacheLayer,
  present?: (hashes: readonly string[]) => Set<string>,
): { layer: CacheLayer; rec: Recorded } {
  const rec: Recorded = { prefetched: [], probed: [], maxInFlight: 0 }
  let inFlight = 0
  const overrides: Partial<CacheLayer> = {
    async prefetch(hash, ctx) {
      rec.prefetched.push([hash, ctx])
      inFlight++
      rec.maxInFlight = Math.max(rec.maxInFlight, inFlight)
      await new Promise((r) => setImmediate(r))
      inFlight--
      return false
    },
    markRemoteAbsent() {},
    ...(present === undefined
      ? {}
      : {
          async remoteHasMany(hashes: readonly string[]) {
            rec.probed.push([...hashes])
            return new Map([...present(hashes)].map((h) => [h, {}]))
          },
        }),
  }
  const layer = new Proxy(cache, {
    get(target, prop, receiver) {
      if (prop in overrides) return overrides[prop as keyof CacheLayer]
      if (prop === 'remoteHasMany') return undefined
      const v: unknown = Reflect.get(target, prop, receiver)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  return { layer, rec }
}

describe('startRemotePrefetch', () => {
  let root: string

  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-prefetch-' })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function prefetchWith(
    concurrency: number,
    present?: (hashes: readonly string[]) => Set<string>,
    shape: (args: Parameters<typeof startRemotePrefetch>[0]) => typeof args = (a) => a,
  ): Promise<{ rec: Recorded; handle: Promise<void> }> {
    const prepared = await prepareRun({ cwd: root, tasks: ['build'], log: quiet }, quiet)
    const { layer, rec } = recording(prepared.cache, present)
    const handle = startRemotePrefetch(
      shape({
        nodes: prepared.nodes,
        cache: layer,
        workspaceRoot: prepared.workspaceRoot,
        claimedFiles: prepared.fingerprintWatch.names,
        nestedDirsByProject: prepared.nestedDirsByProject,
        gitFilesCache: prepared.gitFilesCache,
        hashCache: prepared.hashCache,
        concurrency,
        remoteRead: true,
        remoteWrite: true,
      }),
    )
    // Settled before the close, whatever the handle does.
    await handle.then(
      () => {},
      () => {},
    )
    prepared.cache.close()
    return { rec, handle }
  }

  it(
    'keeps as many pulls in flight as the run has workers, and no more',
    async () => {
      for (const name of ['a', 'b', 'c']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const two = await prefetchWith(2)
      expect(new Set(two.rec.prefetched.map(([h]) => h)).size).toBe(3)
      expect(two.rec.maxInFlight).toBe(2)
      // Control: the same three with four workers are all in flight at once.
      const four = await prefetchWith(4)
      expect(four.rec.prefetched).toHaveLength(3)
      expect(four.rec.maxInFlight).toBe(3)
    },
    TIMEOUT,
  )

  it(
    'pulls a task that writes inside the dist of another, and those above it',
    async () => {
      // Left to its own turn, each layer of packages waited for one answer.
      for (const [name, deps] of [
        ['a', ''],
        ['b', `, 'a#build'`],
      ] as const)
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: `export default { tasks: {
            types: { exec: { command: 'mkdir -p dist/types; echo t > dist/types/t' }, cache: true,
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/types/**'] } },
            build: { dependsOn: ['types'${deps}], exec: { command: 'mkdir -p dist; echo b > dist/b' }, cache: true,
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**', '!dist/types/**'] } },
          } }`,
        })
      const { rec } = await prefetchWith(4)
      expect(
        rec.prefetched.map(([, ctx]) => ctx?.taskId).toSorted((a, b) => (a! < b! ? -1 : 1)),
      ).toEqual(['a#build', 'a#types', 'b#build', 'b#types'])
    },
    TIMEOUT,
  )

  it(
    'tells the layer the task id, its command and both kinds of declared output',
    async () => {
      // The context is what a pulled artifact's entry row is written from and
      // the only names it may carry (item 942): an empty `workspaceFiles`
      // turns every remote hit of a task declaring one into a refused miss.
      await addProject(root, 'a', {
        files: { 'src/in.txt': 'a' },
        config: CACHED(
          'echo built > out.txt && echo g > ../../gen.txt',
          `{ files: ['out.txt'], workspaceFiles: ['gen.txt'] }`,
        ),
      })
      const { rec } = await prefetchWith(4)
      expect(rec.prefetched.map(([, ctx]) => ctx)).toEqual([
        {
          taskId: 'a#build',
          command: 'echo built > out.txt && echo g > ../../gen.txt',
          outputs: { files: ['out.txt'], workspaceFiles: ['gen.txt'] },
        },
      ])
    },
    TIMEOUT,
  )

  it(
    'with no stable key the remote is not asked at all',
    async () => {
      // An uncached task derives no key; a batch probe of nothing is a round
      // trip for no answer. Control: one cached task is probed.
      await addProject(
        root,
        'a',
        `
        export default { tasks: { build: { exec: { command: 'true' } } } }
      `,
      )
      const none = await prefetchWith(4, () => new Set())
      expect(none.rec.probed).toEqual([])
      expect(none.rec.prefetched).toEqual([])

      await addProject(root, 'b', {
        files: { 'src/in.txt': 'b' },
        config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
      })
      const one = await prefetchWith(4, () => new Set())
      expect(one.rec.probed.map((b) => b.length)).toEqual([1])
      // Pulled before the probe answered, as the first pool's worth is.
      expect(one.rec.prefetched).toHaveLength(1)
    },
    TIMEOUT,
  )

  it(
    'tells held which stable tasks a store holds, once',
    async () => {
      // Demand settles on this answer: a held task restores, and an executor
      // that sized for it started agents that ran nothing.
      for (const name of ['a', 'b']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const told = async (present: (h: readonly string[]) => Set<string>) => {
        const calls: string[][] = []
        await prefetchWith(4, present, (a) => ({
          ...a,
          held: (ids) => calls.push([...ids].sort()),
        }))
        return calls
      }
      expect(await told((h) => new Set(h))).toEqual([['a#build', 'b#build']])
      expect(await told(() => new Set())).toEqual([[]])
    },
    TIMEOUT,
  )

  it(
    "puts the keys' derivation and the batch probe in --profile's spans",
    async () => {
      // A CI run's probe answered ~1.6 s after its first task started, and
      // no trace said where that went (2026-10-24).
      await addProject(root, 'a', {
        files: { 'src/in.txt': 'a' },
        config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
      })
      const spans: Record<string, unknown>[] = []
      await prefetchWith(
        4,
        (h) => new Set(h),
        (a) => ({ ...a, spans }),
      )
      expect(spans.map((e) => [e['name'], e['args']])).toEqual([
        ['stable keys', { keys: 1 }],
        ['remote probe', { keys: 1, held: 1 }],
      ])
      for (const e of spans) expect(e['dur']).toBeGreaterThanOrEqual(0)
    },
    TIMEOUT,
  )

  // A fresh CI runner's index is empty: trusted, it called every task a
  // miss before the probe answered, and main 75f58f9 asked 15 workers for
  // 97 tasks, 16 of which ran (2026-10-23). An index that knows none of the
  // keys says nothing; the probe does.
  it(
    'an index that knows none of the keys waits for the probe, not calling each a miss',
    async () => {
      for (const name of ['a', 'b']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const calls: [string[], string[]][] = []
      await prefetchWith(
        4,
        (h) => new Set(h),
        (a) => ({
          ...a,
          cache: new Proxy(a.cache, {
            get: (t, prop, r) =>
              prop === 'remoteKnown' ? () => new Map() : (Reflect.get(t, prop, r) as unknown),
          }),
          held: (ids, missed) => calls.push([[...ids].sort(), [...missed]]),
        }),
      )
      expect(calls).toEqual([[['a#build', 'b#build'], []]])
    },
    TIMEOUT,
  )

  // An index that kept some of the keys called the rest misses before the
  // probe answered; the PR's CI had stored the merged tree, so main 7391c93
  // asked 14 workers for 71 tasks and 17 ran (2026-10-23). With a probe on
  // its way, demand waits for it.
  it(
    'an index that kept some keys waits for the probe, not calling the rest misses',
    async () => {
      for (const name of ['a', 'b']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const calls: [string[], string[]][] = []
      await prefetchWith(
        4,
        (h) => new Set(h),
        (a) => ({
          ...a,
          cache: new Proxy(a.cache, {
            get: (t, prop, r) =>
              prop === 'remoteKnown'
                ? (hashes: readonly string[]) => new Map([[hashes[0]!, {}]])
                : (Reflect.get(t, prop, r) as unknown),
          }),
          held: (ids, missed) => calls.push([[...ids].sort(), [...missed]]),
        }),
      )
      expect(calls).toEqual([[['a#build', 'b#build'], []]])
    },
    TIMEOUT,
  )

  it(
    'keys that ask a command behind a build are pulled ahead at once, and called missed only behind a miss',
    async () => {
      for (const i of [0, 1, 2]) {
        await addProject(root, `p${i}`, {
          files: { 'src/in.txt': `${i}` },
          config: `export default { tasks: { build: { exec: { command: 'echo built > out.txt' }, cache: true,
            dependsOn: ${i === 0 ? '[]' : `['p${i - 1}#build']`}, outputs: { files: ['out.txt'] },
            inputs: { files: ['src/**'], workspaceRuntime: ['echo v1'] } } } }`,
        })
      }
      const prefetch = async (present: (hashes: readonly string[]) => Set<string>) => {
        const calls: [string[], string[]][] = []
        const early: string[] = []
        const { rec, handle } = await prefetchWith(4, present, (a) => ({
          ...a,
          held: (ids, missed) => calls.push([[...ids], [...missed]]),
          earlyHeld: (hits) => early.push(...hits.map((k) => k.node.id)),
        }))
        await handle
        return { asked: rec.probed.map((p) => p.length), calls, early }
      }
      const above = ['p1#build', 'p2#build']
      expect(await prefetch((hashes) => new Set(hashes))).toEqual({
        asked: [1, 2],
        calls: [[['p0#build', ...above], []]],
        early: above,
      })
      // Above a miss they are asked for at once too, not one by one as each
      // runs, and one held under the early answer waits for its own key.
      for (const holds of [() => new Set<string>(), (h: readonly string[]) => new Set(h.slice(1))])
        expect(await prefetch(holds)).toEqual({
          asked: [1, 2],
          calls: [[[], ['p0#build', ...above]]],
          early: [],
        })
    },
    TIMEOUT,
  )

  it(
    'a remote that never answers holds the tasks waiting on early hits for run.pluginTimeout only',
    async () => {
      await addProject(root, 'p0', {
        files: { 'src/in.txt': 'x' },
        config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
      })
      const before = process.env['VX_RUN_PLUGIN_TIMEOUT']
      process.env['VX_RUN_PLUGIN_TIMEOUT'] = '50ms'
      try {
        // The remote answers only once the tasks were told: without the bound, never.
        const told = Promise.withResolvers<null>()
        const early: number[] = []
        await prefetchWith(4, undefined, (a) => ({
          ...a,
          cache: new Proxy(a.cache, {
            get: (t, prop, r) =>
              prop === 'remoteHasMany' ? () => told.promise : (Reflect.get(t, prop, r) as unknown),
          }),
          earlyHeld: (hits) => {
            early.push(hits.length)
            told.resolve(null)
          },
        }))
        expect(early[0]).toBe(0)
      } finally {
        if (before === undefined) delete process.env['VX_RUN_PLUGIN_TIMEOUT']
        else process.env['VX_RUN_PLUGIN_TIMEOUT'] = before
      }
    },
    TIMEOUT,
  )

  // Such a task's key reads none of the files the other writes in its folder:
  // its download waits for no answer, and one behind a miss is a miss too.
  it(
    'tasks that share an output folder are pulled ahead at once, and told missed behind a miss',
    async () => {
      const task = (outputs: string, deps: string, extra = '') =>
        `{ exec: { command: 'true' }, cache: true, dependsOn: ${deps},
          inputs: { files: ['src/**']${extra} }, outputs: { files: ${outputs} } }`
      const add = (name: string, tasks: string) =>
        addProject(root, name, {
          files: { 'src/in.txt': name },
          config: `export default { tasks: { ${tasks} } }`,
        })
      for (const i of [0, 1])
        await add(
          `p${i}`,
          `types: ${task(`['dist/types/**']`, '[]')},
           build: ${task(`['dist/**', '!dist/types/**']`, i === 0 ? `['types']` : `['types', 'p0#build']`)}`,
        )
      // Its key folds no other's, and its command may answer otherwise once they ran.
      await add(
        'p2',
        `build: ${task(`['out/**']`, `['p1#build']`, `, tasks: [], workspaceRuntime: ['echo v1']`)}`,
      )
      const prefetch = async (present: (hashes: readonly string[]) => Set<string>) => {
        const missed: string[] = []
        const { rec, handle } = await prefetchWith(4, present, (a) => ({
          ...a,
          held: (_, m) => missed.push(...m),
        }))
        await handle
        return { asked: rec.probed[0]!.length, missed: missed.toSorted() }
      }
      const folded = ['p0#build', 'p0#types', 'p1#build', 'p1#types']
      expect(await prefetch((hashes) => new Set(hashes))).toEqual({ asked: 4, missed: [] })
      expect(await prefetch(() => new Set())).toEqual({ asked: 4, missed: folded })
    },
    TIMEOUT,
  )

  // Main f71b377 (2026-10-23): the remote answered no batch query, so demand
  // heard of no hit: 15 workers were asked for 116 tasks, 107 restored, and
  // small#1 joined to nothing. With demand waiting, each key is asked on its
  // own; a run that plans nothing asks no more than before.
  it(
    'with no batch answer, demand hears each key asked on its own; a run without it asks none',
    async () => {
      for (const name of ['a', 'b']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const run = async (plans: boolean) => {
        const calls: [string[], string[]][] = []
        let each = 0
        await prefetchWith(4, undefined, (a) => ({
          ...a,
          cache: new Proxy(a.cache, {
            get: (t, prop, r) => {
              if (prop === 'remoteHasMany') return async () => null
              if (prop === 'remoteHasEach')
                return async (hashes: readonly string[]) => {
                  each++
                  return new Map([[hashes[0]!, {}]])
                }
              return Reflect.get(t, prop, r) as unknown
            },
          }),
          ...(plans ? { held: (ids, missed) => void calls.push([[...ids], [...missed]]) } : {}),
        }))
        return { calls, each }
      }
      const planned = await run(true)
      expect(planned.each).toBe(1)
      expect(planned.calls).toHaveLength(1)
      expect(planned.calls[0]!.map((ids) => ids.length)).toEqual([1, 1])
      expect((await run(false)).each).toBe(0)
    },
    TIMEOUT,
  )

  // CI's probe answered ~490 ms in, a GET ~250 ms: a hit's dependant then
  // waited on its own GET once its upstream hit landed (2026-10-24).
  it(
    'pulls the first pool of keys before the probe answers, and no more',
    async () => {
      for (const name of ['a', 'b', 'c', 'd', 'e']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const { rec } = await prefetchWith(2, () => new Set())
      // Every key a miss: one pool's worth of GETs is all it cost.
      expect(rec.probed.map((b) => b.length)).toEqual([5])
      expect(rec.prefetched).toHaveLength(2)
      const all = await prefetchWith(2, (h) => new Set(h))
      expect(new Set(all.rec.prefetched.map(([h]) => h)).size).toBe(5)
      expect(all.rec.prefetched).toHaveLength(5)
    },
    TIMEOUT,
  )

  // 2026-10-23: "We wait for remote before we plan. We need data to
  // plan. We don't wait for remote without dte". The kept hit's pull starts
  // before the probe answers either way; only demand (an executor that
  // plans, `held`) hears after it.
  it(
    'a kept hit is pulled before the probe answers; demand alone waits for it',
    async () => {
      for (const name of ['a', 'b']) {
        await addProject(root, name, {
          files: { 'src/in.txt': name },
          config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
        })
      }
      const order = async (plans: boolean): Promise<string[]> => {
        const seen: string[] = []
        await prefetchWith(
          4,
          (h) => new Set(h),
          (a) => ({
            ...a,
            cache: new Proxy(a.cache, {
              get: (t, prop, r) => {
                if (prop === 'remoteKnown')
                  return (hashes: readonly string[]) => new Map([[hashes[0]!, {}]])
                if (prop === 'prefetch')
                  return (...args: Parameters<CacheLayer['prefetch']>) => {
                    seen.push('pull')
                    return t.prefetch(...args)
                  }
                if (prop === 'remoteHasMany')
                  return async (hashes: readonly string[]) => {
                    await new Promise((r) => setTimeout(r, 20))
                    seen.push('answer')
                    return t.remoteHasMany!(hashes)
                  }
                return Reflect.get(t, prop, r) as unknown
              },
            }),
            ...(plans ? { held: () => void seen.push('held') } : {}),
          }),
        )
        return seen
      }
      // The kept hit, then the first pool's worth, all before the answer.
      expect(await order(false)).toEqual(['pull', 'pull', 'answer'])
      expect(await order(true)).toEqual(['pull', 'pull', 'answer', 'held'])
    },
    TIMEOUT,
  )

  it(
    'a run whose tasks are done waits for no probe, where it writes no remote',
    async () => {
      // Off the VPN the server takes no connection: a 0.2 s run ended when
      // the probe gave up, 60 s later.
      await addProject(root, 'a', {
        files: { 'src/in.txt': 'a' },
        config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
      })
      let asked = 0
      const { handle } = await prefetchWith(4, undefined, (args) => ({
        ...args,
        remoteWrite: false,
        ended: Bun.sleep(20),
        cache: new Proxy(args.cache, {
          get(t, prop, r) {
            if (prop !== 'remoteHasMany') return Reflect.get(t, prop, r) as unknown
            return () => {
              asked++
              return new Promise(() => {})
            }
          },
        }),
      }))
      await handle
      expect(asked).toBe(1)
    },
    TIMEOUT,
  )

  it(
    'a key derivation that throws leaves the handle resolved',
    async () => {
      // run() awaits the handle before it closes the cache, outside any
      // catch: a rejection there would end a run whose tasks all passed.
      await addProject(root, 'a', {
        files: { 'src/in.txt': 'a' },
        config: CACHED('echo built > out.txt', `{ files: ['out.txt'] }`),
      })
      let derived = 0
      const { rec, handle } = await prefetchWith(4, undefined, (args) => ({
        ...args,
        gitFilesCache: new Proxy(args.gitFilesCache, {
          get() {
            derived++
            throw new Error('git snapshot exploded')
          },
        }),
      }))
      const settled = await handle.then(
        (v) => ['resolved', v],
        (e: unknown) => ['rejected', String(e)],
      )
      expect(settled).toEqual(['resolved', undefined])
      expect(derived).toBe(1)
      expect(rec.prefetched).toEqual([])
    },
    TIMEOUT,
  )
})
