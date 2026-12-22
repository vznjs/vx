// Two servers, one on the other: a task on the upper is a hit here, a task on
// the lower a hit only the remote holds. The lower was held for the upper, idle
// for its own dependant, and the run never ended.

import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import type { TaskNode } from '../src/graph/index.js'
import { runGraph } from '../src/graph/scheduler.js'
import { run } from './helpers/orchestrator.js'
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
