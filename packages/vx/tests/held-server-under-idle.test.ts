// Two servers, one on the other: a task on the upper is a hit here, a task on
// the lower a hit only the remote holds. The lower was held for the upper, idle
// for its own dependant, and the run never ended.

import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import { RestoreDemoted } from '../src/graph/outcome.js'
import { runGraph } from '../src/graph/scheduler.js'
import { planRun, run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace, silentLogger } from './helpers/orchestrator-fixture.js'

const HUNG = 'the run never ended'
const within = <T>(ms: number, p: Promise<T>): Promise<T | string> =>
  Promise.race([p, Bun.sleep(ms).then(() => HUNG)])

const node = (id: string, deps: string[], persistent = false): [string, TaskNode] => [
  id,
  {
    id,
    projectName: id.split('#')[0]!,
    taskName: id.split('#')[1]!,
    projectDir: '/',
    config: { exec: { command: 'x', ...(persistent ? { persistent: {} } : {}) } },
    deps,
    requested: !persistent,
  } as unknown as TaskNode,
]

it('a held server under an idle server settles', async () => {
  const restoreTier = new Set(['web#e2e'])
  const found = (async () => {
    await Bun.sleep(1)
    restoreTier.add('api#test')
    return ['api#test']
  })()
  const out = await within(
    2_000,
    runGraph({
      nodes: new Map([
        node('db#dev', [], true),
        node('api#dev', ['db#dev'], true),
        node('web#e2e', ['api#dev']),
        node('api#test', ['db#dev']),
      ]),
      concurrency: 2,
      restoreTier,
      heldServers: new Map([['db#dev', found]]),
      execute: async (n) => ({ node: n, status: 'cache-hit', exitCode: 0, durationMs: 0 }),
    }),
  )
  expect(out).not.toBe(HUNG)
})

// `web#build`'s stored file is gone: it runs after all, and needs the server
// that is held until it ends.
it('a hit that must run lets go the server held for its answer', async () => {
  const built = Promise.withResolvers<string[]>()
  const ran: string[] = []
  const out = await within(
    2_000,
    runGraph({
      nodes: new Map([
        node('api#dev', [], true),
        node('web#build', ['api#dev']),
        node('web#test', ['web#build', 'api#dev']),
      ]),
      concurrency: 2,
      restoreTier: new Set(['web#build']),
      heldServers: new Map([['api#dev', built.promise]]),
      onFinish: (o) => {
        if (o.node.id === 'web#build') built.resolve([])
      },
      execute: async (n) => {
        ran.push(n.id)
        if (n.id === 'web#build' && !ran.includes('api#dev')) throw new RestoreDemoted(n.id)
        return { node: n, status: 'success', exitCode: 0, durationMs: 0 }
      },
    }),
  )
  expect(out).not.toBe(HUNG)
  expect(ran).toEqual(['web#build', 'api#dev', 'web#build', 'web#test'])
})

// The report needs the server only through the test, which is held with it.
it('a hit that must run lets go a server a task below it is held for', async () => {
  const back = Promise.withResolvers<string[]>()
  const restoreTier = new Set<string>(['web#lint'])
  const ran: string[] = []
  const out = await within(
    2_000,
    runGraph({
      nodes: new Map([
        node('api#dev', [], true),
        node('web#lint', []),
        node('web#test', ['api#dev']),
        node('docs#report', ['web#test']),
        node('web#e2e', ['docs#report', 'api#dev']),
      ]),
      concurrency: 2,
      restoreTier,
      heldServers: new Map([['api#dev', back.promise]]),
      promoted: [
        (async () => {
          await Bun.sleep(1)
          restoreTier.add('docs#report')
          return ['docs#report']
        })(),
      ],
      onFinish: (o) => {
        if (o.node.id === 'docs#report') back.resolve([])
      },
      execute: async (n) => {
        ran.push(n.id)
        if (n.id === 'docs#report' && !ran.includes('web#test')) throw new RestoreDemoted(n.id)
        return { node: n, status: 'success', exitCode: 0, durationMs: 0 }
      },
    }),
  )
  expect(out).not.toBe(HUNG)
  expect(ran.slice(1)).toEqual(['docs#report', 'api#dev', 'web#test', 'docs#report', 'web#e2e'])
})

// `web#build` is restored already, and holds back what is above it until its server ran.
it('a hit that must run lets go a server a restored hit below it waits for', async () => {
  const back = Promise.withResolvers<string[]>()
  const ran: string[] = []
  const out = await within(
    2_000,
    runGraph({
      nodes: new Map([
        node('api#dev', [], true),
        node('web#build', ['api#dev']),
        node('web#report', ['web#build']),
        node('web#test', ['web#report', 'api#dev']),
      ]),
      concurrency: 2,
      restoreTier: new Set(['web#build', 'web#report']),
      heldServers: new Map([['api#dev', back.promise]]),
      onFinish: (o) => {
        if (o.node.id === 'web#report') back.resolve([])
      },
      execute: async (n) => {
        ran.push(n.id)
        if (n.id === 'web#report' && !ran.includes('api#dev')) {
          await Bun.sleep(5)
          throw new RestoreDemoted(n.id)
        }
        return { node: n, status: 'success', exitCode: 0, durationMs: 0 }
      },
    }),
  )
  expect(out).not.toBe(HUNG)
  expect(ran.slice(2)).toEqual(['api#dev', 'web#report', 'web#test'])
})

it('a hit the remote named before the run began is restored once', async () => {
  const back = Promise.withResolvers<string[]>()
  const ran: string[] = []
  const restoreTier = new Set(['web#build'])
  await runGraph({
    nodes: new Map([
      node('api#dev', [], true),
      node('web#build', ['api#dev']),
      node('web#test', ['web#build', 'api#dev']),
    ]),
    concurrency: 2,
    restoreTier,
    heldServers: new Map([['api#dev', back.promise]]),
    promoted: [Promise.resolve(['web#build'])],
    execute: async (n) => {
      ran.push(n.id)
      await Bun.sleep(10)
      if (n.id === 'web#build') back.resolve([])
      return { node: n, status: 'success', exitCode: 0, durationMs: 0 }
    },
  })
  expect(ran.sort()).toEqual(['api#dev', 'web#build', 'web#test'])
})

// A clean that may delete what a hit of the remote restored before it ran.
it('files a remote hit laid before an uncached clean are there after it', async () => {
  const fixture = await makeWorkspace('vx-held-remote-clean-')
  const abort = new AbortController()
  try {
    const store = new Map<string, Uint8Array>()
    const remoteCache: RemoteCacheLayer = {
      has: async (h) => (store.has(h) ? {} : null),
      async get(h) {
        const b = store.get(h)
        return b === undefined ? null : { body: new Blob([b]), durationMs: undefined }
      },
      async put(h, body) {
        store.set(h, new Uint8Array(await body.arrayBuffer()))
      },
    }
    await addProject(
      fixture.root,
      'api',
      `export default { tasks: { dev: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['a'] } } } }`,
    )
    await addProject(
      fixture.root,
      'tools',
      `export default { tasks: { clean: { exec: { command: 'sleep 0.5; rm -rf ../*/dist' }, inputs: { files: ['a'] } } } }`,
    )
    const web = await addProject(fixture.root, 'web', {
      files: { 'src/a': '1' },
      config: `export default { tasks: { bundle: { dependsOn: ['tools#clean', 'api#dev'],
        exec: { command: 'mkdir -p dist; cp src/a dist/a' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    })
    const go = async (): Promise<string[]> => {
      const r = await run({
        cwd: fixture.root,
        tasks: ['bundle'],
        log: silentLogger(fixture),
        signal: abort.signal,
        remoteCache,
        handoff: { remoteReadOnlyByDefault: false },
      })
      expect(r.ok).toBe(true)
      return r.outcomes.map((o) => o.node.id).sort()
    }
    expect(await go()).toContain('api#dev')
    await rm(path.join(fixture.root, '.vx', 'cache'), { recursive: true, force: true })
    await rm(path.join(web, 'dist'), { recursive: true })
    expect(await go()).toEqual(['tools#clean', 'web#bundle'])
    expect(existsSync(path.join(web, 'dist', 'a'))).toBe(true)
  } finally {
    abort.abort()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30_000)

it('every task a hit, one of them only on the remote', async () => {
  const store = new Map<string, Uint8Array>()
  const remote: RemoteCacheLayer = {
    has: async (h) => (store.has(h) ? {} : null),
    hasMany: async (hs) => new Map(hs.filter((h) => store.has(h)).map((h) => [h, {}])),
    async get(h) {
      await Bun.sleep(300)
      const b = store.get(h)
      return b === undefined ? null : { body: new Blob([b]), durationMs: undefined }
    },
    async put(h, body) {
      store.set(h, new Uint8Array(await body.arrayBuffer()))
    },
  }
  const fixture = await makeWorkspace('vx-held-under-idle-')
  const server = (name: string, deps: string) => `export default { tasks: { dev: {
    dependsOn: [${deps}],
    exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } },
    inputs: { files: ['${name}.txt'] },
  } } }`
  const test = (name: string, dep: string) => `${name}: {
    dependsOn: ['${dep}'],
    exec: { command: 'cat ${name}.txt > ${name}.out' },
    inputs: { files: ['${name}.txt'] }, outputs: { files: ['${name}.out'] }, cache: true,
  },`
  for (const [p, d] of [
    ['db', ''],
    ['api', "'db#dev'"],
  ] as const) {
    const at = await addProject(fixture.root, p, server(p, d))
    await writeFile(path.join(at, `${p}.txt`), p)
  }
  const app = await addProject(
    fixture.root,
    'app',
    `export default { tasks: {${test('e2e', 'api#dev')}${test('unit', 'db#dev')}} }`,
  )
  for (const f of ['e2e', 'unit']) await writeFile(path.join(app, `${f}.txt`), f)
  const abort = new AbortController()
  const vx = (...tasks: string[]) =>
    run({
      cwd: fixture.root,
      tasks,
      log: silentLogger(fixture),
      remoteCache: remote,
      signal: abort.signal,
      handoff: { remoteReadOnlyByDefault: false },
    })
  try {
    // CI fills the remote; this machine has run only `e2e`.
    expect((await vx('e2e', 'unit')).ok).toBe(true)
    await rm(path.join(fixture.root, '.vx', 'cache'), { recursive: true, force: true })
    expect((await vx('e2e')).ok).toBe(true)
    const both = await within(8_000, vx('e2e', 'unit'))
    expect(typeof both === 'string' ? both : both.ok).toBe(true)
  } finally {
    abort.abort()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30_000)

it("a server's failing probe is its own failure, not the run's", async () => {
  const fixture = await makeWorkspace('vx-held-probe-')
  const app = await addProject(
    fixture.root,
    'app',
    `export default { tasks: {
      gen: { exec: { command: 'true' }, cache: false },
      dev: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } },
        inputs: { files: [], runtime: ['cat probe'] } },
      e2e: { dependsOn: ['dev', 'gen'], exec: { command: 'true' },
        inputs: { files: [] }, outputs: { files: [] }, cache: true },
      unit: { exec: { command: 'true' }, inputs: { files: [] }, outputs: { files: [] }, cache: true },
    } }`,
  )
  const vx = async () => {
    const { outcomes } = await run({
      cwd: fixture.root,
      tasks: ['e2e', 'unit'],
      log: silentLogger(fixture),
    })
    return Object.fromEntries([...outcomes.values()].map((o) => [o.node.taskName, o.status]))
  }
  try {
    await writeFile(path.join(app, 'probe'), 'v')
    await vx()
    await rm(path.join(app, 'probe'))
    expect(await vx()).toMatchObject({ dev: 'failed', e2e: 'skipped', unit: 'cache-hit' })
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30_000)

describe('a server whose only test replays is not started, and the plan says so', () => {
  const DEV = `exec: { command: 'echo up >> ../../boots; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['src/**'] }`
  const PREP = `prep: { exec: { command: 'true' }, inputs: { files: ['src/**'] } },`
  const e2e = (deps: string, more = ''): string =>
    `e2e: { dependsOn: [${deps}], exec: { command: 'true' }, inputs: { files: ['src/**']${more} }, outputs: { files: [] }, cache: true }`
  const shapes: Record<string, Record<string, string>> = {
    'through a group': {
      api: `dev: { ${DEV} }, stack: { dependsOn: ['dev'] }`,
      app: `${PREP} ${e2e("'api#stack', 'prep'")}`,
    },
    'through a server': {
      api: `dev: { ${DEV} }`,
      web: `dev: { dependsOn: ['api#dev'], ${DEV} }`,
      app: `${PREP} ${e2e("'web#dev', 'prep'")}`,
    },
    'through a server of its own project': {
      web: `api: { ${DEV} }, dev: { dependsOn: ['api'], ${DEV} }`,
      app: e2e("'web#dev'"),
    },
    'with a command in its key': {
      api: `dev: { ${DEV} }`,
      app: e2e("'api#dev'", `, workspaceRuntime: ['echo v1']`),
    },
  }
  const remote = (store: Map<string, Uint8Array>): RemoteCacheLayer => ({
    has: async (h) => (store.has(h) ? {} : null),
    async get(h) {
      const b = store.get(h)
      return b === undefined ? null : { body: new Blob([b]), durationMs: undefined }
    },
    async put(h, body) {
      store.set(h, new Uint8Array(await body.arrayBuffer()))
    },
  })

  it.each(Object.keys(shapes))(
    '%s',
    async (shape) => {
      const fixture = await makeWorkspace('vx-idle-server-')
      try {
        for (const [name, tasks] of Object.entries(shapes[shape]!)) {
          const at = await addProject(fixture.root, name, `export default { tasks: { ${tasks} } }`)
          await mkdir(path.join(at, 'src'))
          await writeFile(path.join(at, 'src', 'a'), name)
        }
        const store = new Map<string, Uint8Array>()
        const opts = {
          cwd: fixture.root,
          tasks: ['e2e'],
          log: silentLogger(fixture),
          remoteCache: remote(store),
          handoff: { remoteReadOnlyByDefault: false },
        }
        const boots = path.join(fixture.root, 'boots')
        const started = async (): Promise<boolean> => {
          await rm(boots, { force: true })
          expect((await run(opts)).ok).toBe(true)
          return existsSync(boots)
        }
        expect(await started()).toBe(true)
        expect(await started()).toBe(false)
        const planned = await planRun(opts)
        const statusOf = planned.tasks.filter((t) => t.node.config.exec?.persistent !== undefined)
        expect(new Set(statusOf.map((t) => t.cacheStatus))).toEqual(new Set(['not-started']))
        // The next CI job: nothing here, everything on the remote.
        await rm(path.join(fixture.root, '.vx', 'cache'), { recursive: true, force: true })
        expect(await started()).toBe(false)
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )
})

// Each service's server was held for the other's test, which waited for it:
// from the second run on, a green workspace ended on "can never settle".
it('two services whose cached tests need each other’s server', async () => {
  const fixture = await makeWorkspace('vx-held-crossed-')
  const abort = new AbortController()
  try {
    for (const [a, b] of [
      ['users', 'orders'],
      ['orders', 'users'],
    ] as const) {
      await addProject(
        fixture.root,
        `${a}-api`,
        `export default { tasks: { serve: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['a'] } } } }`,
      )
      const cached = `exec: { command: 'true' }, inputs: { files: ['a'] }, outputs: { files: [] }, cache: true`
      await addProject(
        fixture.root,
        `${a}-tests`,
        `export default { tasks: {
          gen: { exec: { command: 'true' }, inputs: { files: ['a'] } },
          test: { dependsOn: ['gen', '${a}-api#serve'], ${cached} },
          e2e: { dependsOn: ['test', '${b}-api#serve'], ${cached} },
        } }`,
      )
    }
    const go = () =>
      run({
        cwd: fixture.root,
        tasks: ['e2e'],
        log: silentLogger(fixture),
        signal: abort.signal,
      })
    expect((await go()).ok).toBe(true)
    const again = await within(8_000, go())
    if (typeof again === 'string') throw new Error(again)
    expect(again.ok).toBe(true)
    expect(again.outcomes.map((o) => `${o.node.taskName} ${o.status}`).sort()).toEqual([
      'e2e cache-hit',
      'e2e cache-hit',
      'gen success',
      'gen success',
      'test cache-hit',
      'test cache-hit',
    ])
  } finally {
    abort.abort()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30_000)

// Held together with a server an uncached task needs, the other one started
// for a cached test on every run.
it('a server beside one an uncached seed needs stays off for a cached test', async () => {
  const fixture = await makeWorkspace('vx-held-seed-')
  const abort = new AbortController()
  try {
    const serve = `exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['a'] }`
    await addProject(
      fixture.root,
      'db',
      `export default { tasks: {
        dev: { ${serve} },
        seed: { dependsOn: ['dev'], exec: { command: 'true' }, inputs: { files: ['a'] } },
      } }`,
    )
    await addProject(
      fixture.root,
      'api',
      `export default { tasks: { serve: { dependsOn: ['db#seed'], ${serve} } } }`,
    )
    await addProject(
      fixture.root,
      'tests',
      `export default { tasks: { e2e: { dependsOn: ['api#serve', 'db#dev'],
        exec: { command: 'true' }, inputs: { files: ['a'] }, outputs: { files: [] }, cache: true } } }`,
    )
    const go = async (): Promise<string[]> => {
      const r = await run({
        cwd: fixture.root,
        tasks: ['e2e'],
        log: silentLogger(fixture),
        signal: abort.signal,
      })
      expect(r.ok).toBe(true)
      return r.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()
    }
    expect(await go()).toContain('api#serve success')
    const again = await go()
    expect(again).toContain('tests#e2e cache-hit')
    expect(again).toContain('db#seed success')
    expect(again).not.toContain('api#serve success')
  } finally {
    abort.abort()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30_000)

// The test's key waits for `dist`: its build needs the server too, and on a
// fresh checkout `dist` is not there yet.
it.each([
  ['its build uses too', `['api#dev']`],
  ['only it uses', '[]'],
])(
  'a cached test that reads dist leaves off a server %s',
  async (_, buildDeps) => {
    const fixture = await makeWorkspace('vx-held-dist-')
    const abort = new AbortController()
    try {
      await addProject(
        fixture.root,
        'api',
        `export default { tasks: { dev: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['a'] } } } }`,
      )
      const web = await addProject(fixture.root, 'web', {
        files: { 'src/a': '1' },
        config: `export default { tasks: {
        build: { dependsOn: ${buildDeps}, exec: { command: 'mkdir -p dist; cp src/a dist/a' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        test: { dependsOn: ['build', 'api#dev'], exec: { command: 'cat dist/a' },
          inputs: { files: ['dist/**'], tasks: ['*', '^*', '!build'] }, outputs: { files: [] }, cache: true },
      } }`,
      })
      const go = async (): Promise<string[]> => {
        const r = await run({
          cwd: fixture.root,
          tasks: ['test'],
          log: silentLogger(fixture),
          signal: abort.signal,
        })
        expect(r.ok).toBe(true)
        return r.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()
      }
      const cached = ['web#build cache-hit', 'web#test cache-hit']
      expect(await go()).toContain('api#dev success')
      expect(await go()).toEqual(cached)
      await rm(path.join(web, 'dist'), { recursive: true })
      expect(await go()).toEqual(cached)
      await writeFile(path.join(web, 'src', 'a'), '2')
      expect(await go()).toEqual(['api#dev success', 'web#build success', 'web#test success'])
    } finally {
      abort.abort()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  30_000,
)

// The task above waited for the server's answer and the test below it, and the
// test for the server its build needs: every second run ended unsettled.
it('a cached task above a build and its test of dist leaves their server off', async () => {
  const fixture = await makeWorkspace('vx-held-above-hit-')
  const abort = new AbortController()
  try {
    await addProject(
      fixture.root,
      'api',
      `export default { tasks: { dev: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['a'] } } } }`,
    )
    const web = await addProject(fixture.root, 'web', {
      files: { 'src/a': '1' },
      config: `export default { tasks: {
        build: { dependsOn: ['api#dev'], exec: { command: 'mkdir -p dist; cp src/a dist/a' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        test: { dependsOn: ['build'], exec: { command: 'cat dist/a' },
          inputs: { files: ['dist/**'], tasks: ['*', '^*', '!build'] }, outputs: { files: [] }, cache: true },
        e2e: { dependsOn: ['api#dev', 'build', 'test'], exec: { command: 'cat src/a' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true },
      } }`,
    })
    const go = async (): Promise<string[]> => {
      const r = await run({
        cwd: fixture.root,
        tasks: ['e2e'],
        log: silentLogger(fixture),
        signal: abort.signal,
      })
      expect(r.ok).toBe(true)
      return r.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()
    }
    const cached = ['web#build cache-hit', 'web#e2e cache-hit', 'web#test cache-hit']
    expect(await go()).toContain('api#dev success')
    expect(await go()).toEqual(cached)
    await rm(path.join(web, 'dist'), { recursive: true })
    expect(await go()).toEqual(cached)
    await writeFile(path.join(web, 'src', 'a'), '2')
    expect(await go()).toContain('web#e2e success')
  } finally {
    abort.abort()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30_000)

// A CI job on an empty machine: the test's key holds what the build writes, so
// it is known only once the build is back from the remote.
it.each([
  ['the build', "dependsOn: ['api#dev'],", ''],
  ['nothing', '', ''],
  ['a cached lint', '', "lint: { dependsOn: ['api#dev'], KEYED },"],
])(
  'a remote-only build and its test of dist leave the server off, used by %s too',
  async (_, buildDeps, lint) => {
    const fixture = await makeWorkspace('vx-held-remote-build-')
    const abort = new AbortController()
    try {
      const store = new Map<string, Uint8Array>()
      let lost = false
      const remoteCache: RemoteCacheLayer = {
        has: async (h) => (store.has(h) ? {} : null),
        async get(h) {
          await Bun.sleep(50)
          const b = store.get(h)
          return b === undefined || lost ? null : { body: new Blob([b]), durationMs: undefined }
        },
        async put(h, body) {
          store.set(h, new Uint8Array(await body.arrayBuffer()))
        },
      }
      await addProject(
        fixture.root,
        'api',
        `export default { tasks: { dev: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }, inputs: { files: ['a'] } } } }`,
      )
      const keyed = `exec: { command: 'cat src/a' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true`
      const web = await addProject(fixture.root, 'web', {
        files: { 'src/a': '1' },
        config: `export default { tasks: {
        build: { ${buildDeps} exec: { command: 'mkdir -p dist; cp src/a dist/a' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        ${lint.replace('KEYED', keyed)}
        test: { dependsOn: ['build', 'api#dev'], exec: { command: 'cat dist/a' },
          inputs: { files: ['dist/**'], tasks: ['*', '^*', '!build'] }, outputs: { files: [] }, cache: true },
      } }`,
      })
      const go = async (): Promise<string[]> => {
        await rm(path.join(fixture.root, '.vx', 'cache'), { recursive: true, force: true })
        await rm(path.join(web, 'dist'), { recursive: true, force: true })
        const r = await run({
          cwd: fixture.root,
          tasks: lint === '' ? ['test'] : ['test', 'lint'],
          log: silentLogger(fixture),
          signal: abort.signal,
          remoteCache,
          handoff: { remoteReadOnlyByDefault: false },
        })
        expect(r.ok).toBe(true)
        return r.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()
      }
      expect(await go()).toContain('api#dev success')
      const again = await go()
      expect(again.filter((l) => !l.includes(' cache-hit'))).toEqual([])
      expect(again).toHaveLength(lint === '' ? 2 : 3)
      // The remote named what it then does not give, and an edit: both run.
      lost = true
      expect(await go()).toContain('api#dev success')
      lost = false
      await writeFile(path.join(web, 'src', 'a'), '2')
      expect(await go()).toContain('api#dev success')
    } finally {
      abort.abort()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  30_000,
)
