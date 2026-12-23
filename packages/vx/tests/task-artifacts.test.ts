// Task entries by key for a task another machine ran (`TaskArtifacts`):
// the machine that ran it saves its files and output under the order's
// key, the one that needs them restores them, and a restored key saved
// again is not uploaded twice.

import { randomBytes } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Cache, type RemoteCacheLayer } from '../src/cache/index.js'
import { BoundedCapture } from '../src/exec/index.js'
import { cacheFacts, resolveCache, taskArtifacts } from '../src/orchestrator/index.js'
import { layeredOver } from './helpers/layered.js'

let dir: string
const caches: Cache[] = []
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vx-task-artifacts-'))
})
afterEach(async () => {
  for (const c of caches.splice(0)) c.close()
  await rm(dir, { recursive: true, force: true })
})

function memoryRemote() {
  const store = new Map<string, Uint8Array>()
  let puts = 0
  const layer: RemoteCacheLayer = {
    async has(hash) {
      return store.has(hash) ? {} : null
    },
    async get(hash) {
      const b = store.get(hash)
      return b === undefined ? null : { body: new Blob([b.slice()]), durationMs: 5 }
    },
    async put(hash, body) {
      puts++
      store.set(hash, await body.bytes())
    },
  }
  return { layer, store, puts: () => puts }
}

/** A machine: its own checkout and cache, over the shared remote. */
async function machine(name: string, remote: RemoteCacheLayer) {
  const root = path.join(dir, name)
  await mkdir(path.join(root, 'app'), { recursive: true })
  const local = new Cache(path.join(root, '.vx', 'cache'), { read: true, write: true }, root)
  caches.push(local)
  return { root, local, artifacts: taskArtifacts(layeredOver(local, remote), root) }
}

const KEY = '0123456789abcdef'

it('restores a task another machine saved by its key: its files and its output, uploaded once', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  await mkdir(path.join(agent.root, 'app', 'dist'), { recursive: true })
  await writeFile(path.join(agent.root, 'app', 'dist', 'out.js'), 'built')
  // Interleaved, as a run writes it: a replay keeps the order.
  const output = [
    { text: 'compiling\n', err: false },
    { text: 'a warning\n', err: true },
    { text: 'compiled\n', err: false },
  ]
  await agent.artifacts.save(KEY, task(agent.root), { output, durationMs: 12 })
  expect(remote.puts()).toBe(1)

  const here = await machine('here', remote.layer)
  expect(await here.artifacts.restore('fedcba9876543210', task(here.root))).toBeNull()
  expect(await here.artifacts.restore(KEY, task(here.root))).toEqual(output)
  expect(await readFile(path.join(here.root, 'app', 'dist', 'out.js'), 'utf8')).toBe('built')
  await here.artifacts.save(KEY, task(here.root), { output: [], durationMs: 12 })
  expect(remote.puts()).toBe(1)
})

// A DTE run whose every task passed failed: the cache Worker sent no bytes
// on both downloads of a worker's entry (2026-11-25). The run's restore of
// it asks again past a stall.
it('a restore asks again past a download that stalled, and lays the files', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  await mkdir(path.join(agent.root, 'app', 'dist'), { recursive: true })
  await writeFile(path.join(agent.root, 'app', 'dist', 'out.js'), 'built')
  const output = [{ text: 'compiled\n', err: false }]
  await agent.artifacts.save(KEY, task(agent.root), { output, durationMs: 12 })
  let gets = 0
  const stalling: RemoteCacheLayer = {
    ...remote.layer,
    get: async (hash) =>
      ++gets === 1
        ? {
            body: new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
            durationMs: 5,
          }
        : remote.layer.get(hash),
  }
  const here = await machine('here', stalling)
  process.env['VX_RUN_PLUGIN_TIMEOUT'] = '20ms'
  try {
    expect(await here.artifacts.restore(KEY, task(here.root))).toEqual(output)
  } finally {
    delete process.env['VX_RUN_PLUGIN_TIMEOUT']
  }
  expect(gets).toBe(2)
  expect(await readFile(path.join(here.root, 'app', 'dist', 'out.js'), 'utf8')).toBe('built')
})

it('masks a secret of the task env out of the stored output', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = {
    id: 'app#t',
    projectDir: path.join(agent.root, 'app'),
    command: 'deploy',
    outputs: { files: [], workspaceFiles: [] },
  }
  const secret = 's3cr3t-value-for-test'
  await agent.artifacts.save(KEY, task, {
    output: [{ text: `token ${secret}\n`, err: false }],
    durationMs: 1,
    env: { DEPLOY_TOKEN: secret },
  })
  const here = await machine('here', remote.layer)
  const got = await here.artifacts.restore(KEY, {
    ...task,
    projectDir: path.join(here.root, 'app'),
  })
  expect(got?.[0]?.text).toBe('token ***\n')
})

it("masks a value the task's env.secret names, whatever its name", async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = {
    id: 'app#t',
    projectDir: path.join(agent.root, 'app'),
    command: 'publish',
    outputs: { files: [], workspaceFiles: [] },
  }
  const pat = 'ghp-personal-access-value'
  await agent.artifacts.save(KEY, task, {
    output: [{ text: `auth ${pat}\n`, err: false }],
    durationMs: 1,
    env: { GH_PAT: pat },
    secret: ['GH_PAT'],
  })
  expect(await agent.artifacts.output(KEY)).toEqual([{ text: 'auth ***\n', err: false }])
})

// A worker's capture is raw: a value its dropped middle cut left a piece
// either side that the whole-value mask missed, stored and replayed.
it('masks the pieces of a secret the capture bound cut', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = {
    id: 'app#t',
    projectDir: path.join(agent.root, 'app'),
    command: 'deploy',
    outputs: { files: [], workspaceFiles: [] },
  }
  const capture = new BoundedCapture(16, 16)
  capture.push(`${'h'.repeat(8)}hunter2-`)
  capture.push('m'.repeat(40), true)
  capture.push('sekret-value tail', true)
  await agent.artifacts.save(KEY, task, {
    output: capture.chunks(),
    durationMs: 1,
    env: { API_TOKEN: 'hunter2-sekret-value' },
  })
  const [head, dropped, tail] = capture.chunks()
  expect(await agent.artifacts.output(KEY)).toEqual([
    { text: `${'h'.repeat(8)}***${dropped!.text}`, err: false },
    { text: '*** tail', err: true },
  ])
  expect([head!.text.endsWith('hunter2-'), tail!.text]).toEqual([true, 'ekret-value tail'])
})

// A run whose tasks run on other machines hands them its facts: its refs,
// so they read as it does, and what its remotes lend, so one with no access
// of its own reaches the remote with the run's.
it('collects what each remote lends, one the policy does not read too, by plugin, and the first end', async () => {
  const lending = (token: string, expiresAt?: number): RemoteCacheLayer => ({
    ...memoryRemote().layer,
    lend: async () => ({ token, ...(expiresAt === undefined ? {} : { expiresAt }) }),
  })
  const said: string[] = []
  const facts = await cacheFacts(
    [
      { remote: lending('a', 2000), plugin: 'pa', read: true, write: true },
      { remote: lending('b', 1000), plugin: 'pb', read: true, write: false },
      { remote: lending('off'), plugin: 'pc', read: false, write: false },
      { remote: lending('injected'), read: true, write: true },
      {
        remote: { ...memoryRemote().layer, lend: () => Promise.reject(new Error('down')) },
        plugin: 'pd',
        read: true,
        write: true,
        onError: (e) => said.push(e.message),
      },
      { remote: memoryRemote().layer, plugin: 'pe', read: true, write: true },
    ],
    ['refs/heads/feat', 'refs/heads/main'],
  )
  expect(facts).toEqual({
    refs: ['refs/heads/feat', 'refs/heads/main'],
    // `--force` reads no remote, and its workers' files still travel by one:
    // lent nothing in a merge queue, they wrote where the run never looked.
    lent: { pa: 'a', pb: 'b', pc: 'off' },
    remote: true,
    expiresAt: 1000,
  })
  // One that cannot lend is said: unsaid, the run's workers went without it.
  expect(said).toEqual(["lend of pd's access failed: down"])
})

// `lend` is a plugin's: a synchronous throw skipped the `.catch` and
// rejected the whole answer, and a `null` or a numeric token met `.token`
// as a TypeError, so no remote's access reached the workers.
it('a lend that throws at once, or answers no token, lends nothing and is said', async () => {
  const said: string[] = []
  const remote = (lend: unknown, plugin: string) => ({
    remote: { ...memoryRemote().layer, lend } as RemoteCacheLayer,
    plugin,
    read: true,
    write: true,
    onError: (e: Error) => said.push(e.message),
  })
  const facts = await cacheFacts(
    [
      remote(() => {
        throw new Error('no session')
      }, 'pa'),
      remote(async () => null, 'pb'),
      remote(async () => ({ token: 5 }), 'pc'),
      remote(async () => ({ token: 'ok', expiresAt: 'soon' }), 'pd'),
      remote(async () => ({ token: 'fine', expiresAt: 900 }), 'pe'),
    ],
    [],
  )
  expect(facts).toEqual({ refs: [], lent: { pe: 'fine' }, remote: true, expiresAt: 900 })
  expect(said).toEqual([
    "lend of pa's access failed: no session",
    "lend of pb's access failed: it answered null, not { token, expiresAt? }",
    "lend of pc's access failed: it answered a token that is not a string",
    "lend of pd's access failed: it answered an expiresAt that is not a time in ms",
  ])
})

it('gives each cache plugin the token lent to it, read when asked', async () => {
  const local = new Cache(path.join(dir, '.vx', 'cache'), { read: true, write: true }, dir)
  caches.push(local)
  const seen: (string | undefined)[] = []
  const plugin = (name: string) => ({
    name,
    cache(ctx: { lent?: () => string | undefined }) {
      return { ...memoryRemote().layer, has: async () => (seen.push(ctx.lent?.()), null) }
    },
  })
  let lent: Record<string, string> = { a: 'ta' }
  const layer = await resolveCache([plugin('a'), plugin('b')] as never, {
    workspaceRoot: dir,
    cacheDir: path.join(dir, '.vx', 'cache'),
    warn() {},
    scope: undefined,
    refs: [],
    localCache: local,
    policy: { localRead: true, localWrite: true, remoteRead: true, remoteWrite: true },
    remotes: [],
    lentBy: () => lent,
  })
  await layer.has(KEY)
  lent = { a: 'ta2', b: 'tb' }
  await layer.has(KEY)
  expect(seen).toEqual(['ta', undefined, 'ta2', 'tb'])
})

it('output resolves the output alone and lays no file', async () => {
  // A remote-only task's files stay off the run's machine; its output does not.
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = {
    id: 'app#install',
    projectDir: path.join(agent.root, 'app'),
    command: 'install',
    outputs: { files: ['node_modules/**'], workspaceFiles: [] },
  }
  await mkdir(path.join(agent.root, 'app', 'node_modules'), { recursive: true })
  await writeFile(path.join(agent.root, 'app', 'node_modules', 'x.js'), 'x')
  await agent.artifacts.save(KEY, task, {
    output: [{ text: 'installed\n', err: false }],
    durationMs: 3,
  })
  const here = await machine('here', remote.layer)
  expect(await here.artifacts.output(KEY)).toEqual([{ text: 'installed\n', err: false }])
  expect(await Bun.file(path.join(here.root, 'app', 'node_modules', 'x.js')).exists()).toBe(false)
})

it('a restore from a remote keeps the task as the entry and refuses a file it does not declare', async () => {
  // Restored with no task, the row read `<key>#unknown` with no command,
  // and the artifact's names went unchecked against the task's outputs.
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string, files: string[]) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files, workspaceFiles: [] },
  })
  await mkdir(path.join(agent.root, 'app', 'dist'), { recursive: true })
  await writeFile(path.join(agent.root, 'app', 'dist', 'out.js'), 'built')
  await agent.artifacts.save(KEY, task(agent.root, ['dist/**']), { output: [], durationMs: 1 })

  const narrow = await machine('narrow', remote.layer)
  expect(await narrow.artifacts.restore(KEY, task(narrow.root, ['lib/**']))).toBeNull()
  expect(await Bun.file(path.join(narrow.root, 'app', 'dist', 'out.js')).exists()).toBe(false)

  // The row's command is masked as a save's is.
  const here = await machine('here', remote.layer)
  process.env['VX_RESTORE_TOKEN'] = 'restore-secret-value'
  try {
    const named = { ...task(here.root, ['dist/**']), command: 'build restore-secret-value' }
    expect(await here.artifacts.restore(KEY, named)).toEqual([])
  } finally {
    delete process.env['VX_RESTORE_TOKEN']
  }
  const row = await here.local.getIngested(KEY)
  expect([row?.taskId, row?.command]).toEqual(['app#build', 'build ***'])
})

// A run restoring what a worker ran (DTE) stored the row's command masked by
// vx's own environment only: a value the task's define or env.secret marks
// was kept whole in cache.db, though the worker's save masked it.
it("a restore masks the row's command by the task's define and env.secret", async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build define-secret-value pat-secret-value',
    outputs: { files: [], workspaceFiles: [] },
  })
  await agent.artifacts.save(KEY, task(agent.root), { output: [], durationMs: 1 })
  const here = await machine('here', remote.layer)
  const restored = await here.artifacts.restore(KEY, {
    ...task(here.root),
    env: { API_KEY: 'define-secret-value', GH_PAT: 'pat-secret-value' },
    secret: ['GH_PAT'],
  })
  expect(restored).toEqual([])
  const row = await here.local.getIngested(KEY)
  expect(row?.command).toBe('build *** ***')
})

it('output keeps what it read, so a later restore downloads nothing', async () => {
  // A deferred task's output is read first and its files laid only when a
  // task here needs them: that second read must not fetch the entry again.
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  await mkdir(path.join(agent.root, 'app', 'dist'), { recursive: true })
  await writeFile(path.join(agent.root, 'app', 'dist', 'out.js'), 'built')
  const output = [{ text: 'done\n', err: false }]
  await agent.artifacts.save(KEY, task(agent.root), { output, durationMs: 1 })
  let gets = 0
  const counted: RemoteCacheLayer = {
    ...remote.layer,
    get: (hash) => {
      gets++
      return remote.layer.get(hash)
    },
  }
  const here = await machine('here', counted)
  expect(await here.artifacts.output(KEY)).toEqual(output)
  expect(await here.artifacts.restore(KEY, task(here.root))).toEqual(output)
  expect(await readFile(path.join(here.root, 'app', 'dist', 'out.js'), 'utf8')).toBe('built')
  expect(gets).toBe(1)
})

it('restores the empty directories under both output namespaces, as a miss save does', async () => {
  // A worker's save under the order's key is the entry every machine hits:
  // it kept a workspace output's empty directory out, so the hit left a
  // tree the miss had not.
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: ['out/**'] },
  })
  await mkdir(path.join(agent.root, 'app', 'dist', 'empty'), { recursive: true })
  await writeFile(path.join(agent.root, 'app', 'dist', 'a.js'), 'a')
  await mkdir(path.join(agent.root, 'out', 'empty'), { recursive: true })
  await writeFile(path.join(agent.root, 'out', 'b.js'), 'b')
  await agent.artifacts.save(KEY, task(agent.root), { output: [], durationMs: 1 })

  const here = await machine('here', remote.layer)
  expect(await here.artifacts.restore(KEY, task(here.root))).toEqual([])
  expect((await stat(path.join(here.root, 'app', 'dist', 'empty'))).isDirectory()).toBe(true)
  expect(await readFile(path.join(here.root, 'out', 'b.js'), 'utf8')).toBe('b')
  expect((await stat(path.join(here.root, 'out', 'empty'))).isDirectory()).toBe(true)
})

// Main b5e0826: a lint's 0.5 s command ended 3.2 s later on its worker,
// its save waiting for a docs build's upload beside it. A save waits for
// its own entry's upload, no other's.
it("a save waits for its own entry's upload, not one still going beside it", async () => {
  const remote = memoryRemote()
  let release = (): void => {}
  const held = new Promise<void>((r) => (release = r))
  const slow = 'aaaaaaaaaaaaaaaa'
  const put = remote.layer.put.bind(remote.layer)
  remote.layer.put = async (hash, body, meta) => {
    if (hash === slow) await held
    return put(hash, body, meta)
  }
  const agent = await machine('agent', remote.layer)
  const task = (id: string) => ({
    id,
    projectDir: path.join(agent.root, 'app'),
    command: id,
    outputs: { files: [], workspaceFiles: [] },
  })
  let big = false
  const first = agent.artifacts
    .save(slow, task('app#build'), { output: [], durationMs: 1 })
    .then(() => (big = true))
  await agent.artifacts.save(KEY, task('app#lint'), { output: [], durationMs: 1 })
  expect([big, remote.store.has(KEY), remote.store.has(slow)]).toEqual([false, true, false])
  release()
  await first
  expect(remote.store.has(slow)).toBe(true)
})

it('leaves the files a task names as others out of its entry', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string, others?: Set<string>) => ({
    id: 'app#add',
    projectDir: path.join(root, 'app'),
    command: 'add',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
    ...(others === undefined ? {} : { others }),
  })
  const dist = path.join(agent.root, 'app', 'dist')
  await mkdir(dist, { recursive: true })
  await writeFile(path.join(dist, 'up.js'), 'upstream')
  await writeFile(path.join(dist, 'mine.js'), 'mine')
  await mkdir(path.join(dist, 'theirs'))
  await writeFile(path.join(dist, 'theirs', 'x'), 'x')
  const foreign = [path.join(dist, 'theirs')]
  const own = { ...task(agent.root, new Set([path.join(dist, 'up.js')])), foreign }
  await agent.artifacts.save(KEY, own, {
    output: [],
    durationMs: 1,
  })
  const here = await machine('here', remote.layer)
  await here.artifacts.restore(KEY, task(here.root))
  const there = path.join(here.root, 'app', 'dist')
  expect([
    await Bun.file(path.join(there, 'mine.js')).exists(),
    await Bun.file(path.join(there, 'up.js')).exists(),
    await Bun.file(path.join(there, 'theirs', 'x')).exists(),
  ]).toEqual([true, false, false])
})

// A DTE worker restores a dependency from the remotes alone: a hit only
// this machine's cache held (the remote evicted it, or this run did not
// write) failed its dependant there.
it('share uploads an entry only this machine holds, and only that one', async () => {
  const remote = memoryRemote()
  const here = await machine('here', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  await mkdir(path.join(here.root, 'app', 'dist'), { recursive: true })
  await writeFile(path.join(here.root, 'app', 'dist', 'out.js'), 'built')
  await here.artifacts.save(KEY, task(here.root), {
    output: [{ text: 'ok\n', err: false }],
    durationMs: 12,
  })
  expect(await here.artifacts.share(KEY)).toBe(true)
  expect(remote.puts()).toBe(1)
  remote.store.delete(KEY)
  const later = taskArtifacts(layeredOver(caches.at(-1)!, remote.layer), here.root)
  expect(await later.share(KEY)).toBe(true)
  expect(remote.puts()).toBe(2)
  expect(await later.share('fedcba9876543210')).toBe(false)

  const worker = await machine('worker', remote.layer)
  expect(await worker.artifacts.restore(KEY, task(worker.root))).toEqual([
    { text: 'ok\n', err: false },
  ])
})

// A remote copy that does not read back failed the dependant on every
// worker, and every run after: the remote said it held the key, so
// nothing sent this machine's good copy over it.
it('share sends the entry over a remote copy another machine found corrupt', async () => {
  const remote = memoryRemote()
  const here = await machine('here', remote.layer)
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  await mkdir(path.join(here.root, 'app', 'dist'), { recursive: true })
  await writeFile(path.join(here.root, 'app', 'dist', 'out.js'), 'built')
  await here.artifacts.save(KEY, task(here.root), {
    output: [{ text: 'ok\n', err: false }],
    durationMs: 12,
  })
  expect(await here.artifacts.share(KEY)).toBe(true)
  remote.store.set(KEY, remote.store.get(KEY)!.slice(0, 40))
  const worker = await machine('worker', remote.layer)
  expect(await worker.artifacts.restore(KEY, task(worker.root))).toBeNull()
  expect(await here.artifacts.resend(KEY)).toBe(true)
  const again = await machine('worker2', remote.layer)
  expect(await again.artifacts.restore(KEY, task(again.root))).toEqual([
    { text: 'ok\n', err: false },
  ])
})

// `vx run build`, then `vx run test`, under a policy that writes no remote:
// the build is a hit this machine alone holds, and every test failed.
it.each([
  ['a small entry', { bytes: 10 }],
  ['one kept as a file', { bytes: 3 << 20 }],
])('shareAs hands %s on under a key of the run, past a read-only policy', async (_, { bytes }) => {
  const remote = memoryRemote()
  const root = path.join(dir, 'pr')
  const task = (at: string) => ({
    id: 'app#build',
    projectDir: path.join(at, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  await mkdir(path.join(root, 'app', 'dist'), { recursive: true })
  const out = randomBytes(bytes)
  await writeFile(path.join(root, 'app', 'dist', 'out.js'), out, { mode: 0o755 })
  await symlink('out.js', path.join(root, 'app', 'dist', 'link.js'))
  const local = new Cache(path.join(root, '.vx', 'cache'), { read: true, write: true }, root)
  caches.push(local)
  const here = taskArtifacts(
    layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: true, remoteWrite: false },
    }),
    root,
  )
  await here.save(KEY, task(root), { output: [{ text: 'ok\n', err: false }], durationMs: 12 })
  expect(await here.share(KEY)).toBe(false)
  expect(await here.shareAs!(KEY, 'aaaabbbbccccdddd')).toBe(true)
  expect([...remote.store.keys()]).toEqual(['aaaabbbbccccdddd'])
  const worker = await machine('worker', remote.layer)
  expect(await worker.artifacts.restore('aaaabbbbccccdddd', task(worker.root))).toEqual([
    { text: 'ok\n', err: false },
  ])
  const at = path.join(worker.root, 'app', 'dist')
  expect(out.equals(await readFile(path.join(at, 'out.js')))).toBe(true)
  expect((await stat(path.join(at, 'out.js'))).mode & 0o111).toBe(0o111)
  expect(await readlink(path.join(at, 'link.js'))).toBe('out.js')
  expect(await worker.artifacts.copyOf!('aaaabbbbccccdddd')).toBe((await here.copyOf!(KEY))!)
})

// A self-hosted worker keeps its cache folder: it held the library's build of
// last week, the run took this week's of the same key off the remote, and the
// app was built on the old one beside the new.
it('a restore told which copy the run took lays no other build of the key', async () => {
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['dist/**'], workspaceFiles: [] },
  })
  const build = async (m: Awaited<ReturnType<typeof machine>>, bytes: string, at: number) => {
    const out = path.join(m.root, 'app', 'dist', 'out.js')
    await mkdir(path.dirname(out), { recursive: true })
    await writeFile(out, bytes)
    await utimes(out, at, at)
    await m.artifacts.save(KEY, task(m.root), { output: [], durationMs: 1 })
    return (await m.artifacts.copyOf!(KEY))!
  }
  const remote = memoryRemote()
  const kept = await machine('kept', memoryRemote().layer)
  const old = await build(kept, 'one', 1_790_000_000.1234)
  const theirs = await build(await machine('other', remote.layer), 'two', 1_790_000_009.5678)
  expect(theirs).not.toBe(old)

  const worker = {
    root: kept.root,
    artifacts: taskArtifacts(layeredOver(kept.local, remote.layer), kept.root),
  }
  const lies = () => readFile(path.join(kept.root, 'app', 'dist', 'out.js'), 'utf8')
  expect(await worker.artifacts.restore(KEY, { ...task(kept.root), copy: old })).toEqual([])
  expect(await lies()).toBe('one')
  expect(await worker.artifacts.restore(KEY, { ...task(kept.root), copy: theirs })).toEqual([])
  expect(await lies()).toBe('two')
  expect(await worker.artifacts.copyOf!(KEY)).toBe(theirs)
  expect(await worker.artifacts.restore(KEY, { ...task(kept.root), copy: 'neither' })).toBeNull()
})

it('share sends to a remote the run writes but does not read', async () => {
  const remote = memoryRemote()
  const root = path.join(dir, 'w')
  await mkdir(path.join(root, 'app'), { recursive: true })
  const task = {
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: [], workspaceFiles: [] },
  }
  const local = new Cache(path.join(root, '.vx', 'cache'), { read: true, write: true }, root)
  caches.push(local)
  const policy = { localRead: true, localWrite: true, remoteRead: false, remoteWrite: true }
  await taskArtifacts(local, root).save(KEY, task, { output: [], durationMs: 1 })
  expect(await taskArtifacts(layeredOver(local, remote.layer, { policy }), root).share(KEY)).toBe(
    true,
  )
  expect([...remote.store.keys()]).toEqual([KEY])
})

// A build over the server's upload limit failed two workers and the run:
// `uploaded` said false alike for it and for a remote that was down.
it('says why no remote can take an entry, and nothing for one that only failed', async () => {
  const task = (root: string) => ({
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: [], workspaceFiles: [] },
  })
  const small = await machine('small', {
    ...memoryRemote().layer,
    put: async () => ({ refused: 'over the limit' }),
  })
  await small.artifacts.save(KEY, task(small.root), { output: [], durationMs: 1 })
  expect(await small.artifacts.uploaded!(KEY)).toBe(false)
  expect(await small.artifacts.refused!(KEY)).toBe('over the limit')
  const down = await machine('down', {
    ...memoryRemote().layer,
    put: async () => Promise.reject(new Error('503')),
  })
  await down.artifacts.save(KEY, task(down.root), { output: [], durationMs: 1 })
  expect(await down.artifacts.uploaded!(KEY)).toBe(false)
  expect(await down.artifacts.refused!(KEY)).toBeUndefined()
})

it('share uploads nothing to a remote the run does not write', async () => {
  const remote = memoryRemote()
  const root = path.join(dir, 'ro')
  await mkdir(path.join(root, 'app'), { recursive: true })
  const local = new Cache(path.join(root, '.vx', 'cache'), { read: true, write: true }, root)
  caches.push(local)
  const ro = taskArtifacts(
    layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: true, remoteWrite: false },
    }),
    root,
  )
  await ro.save(
    KEY,
    {
      id: 'app#t',
      projectDir: path.join(root, 'app'),
      command: 't',
      outputs: { files: [], workspaceFiles: [] },
    },
    { output: [], durationMs: 1 },
  )
  expect(await ro.share(KEY)).toBe(false)
  expect(remote.puts()).toBe(0)
})

// A DTE run of an additive task (its upstream's glob covers its folder)
// whose files shrank: the run's machine laid the new entry beside the old
// file, and saved it there with it (2026-12-03).
it('a restore takes away a file another entry of the task left that this one does not hold', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#post',
    projectDir: path.join(root, 'app'),
    command: 'post',
    outputs: { files: ['dist/post/**'], workspaceFiles: [] },
  })
  const out = path.join(agent.root, 'app', 'dist', 'post')
  await mkdir(out, { recursive: true })
  await writeFile(path.join(out, 'x'), 'x')
  await writeFile(path.join(out, 'y'), 'y1')
  await agent.artifacts.save(KEY, task(agent.root), { output: [], durationMs: 1 })
  await rm(path.join(out, 'x'))
  await writeFile(path.join(out, 'y'), 'y2')
  const K2 = 'fedcba9876543210'
  await agent.artifacts.save(K2, task(agent.root), { output: [], durationMs: 1 })

  const here = await machine('here', remote.layer)
  const app = path.join(here.root, 'app')
  await here.artifacts.restore(KEY, task(here.root))
  // As the run's save of the task here stamps it.
  void here.local.memo.recordOutputStamps(KEY, app, here.root)
  await writeFile(path.join(app, 'dist', 'post', 'z'), 'not an entry file')
  await here.artifacts.restore(K2, task(here.root))
  expect(await readFile(path.join(app, 'dist', 'post', 'y'), 'utf8')).toBe('y2')
  expect(await stat(path.join(app, 'dist', 'post', 'x')).catch(() => null)).toBeNull()
  expect(await readFile(path.join(app, 'dist', 'post', 'z'), 'utf8')).toBe('not an entry file')
})

it('a restore leaves a file another entry of the task held where a dependency holds it too', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#post',
    projectDir: path.join(root, 'app'),
    command: 'post',
    outputs: { files: ['dist/post/**'], workspaceFiles: [] },
  })
  const out = path.join(agent.root, 'app', 'dist', 'post')
  await mkdir(out, { recursive: true })
  await writeFile(path.join(out, 'x'), 'x')
  await writeFile(path.join(out, 'y'), 'y1')
  await agent.artifacts.save(KEY, task(agent.root), { output: [], durationMs: 1 })
  await rm(path.join(out, 'x'))
  await writeFile(path.join(out, 'y'), 'y2')
  const K2 = 'fedcba9876543210'
  await agent.artifacts.save(K2, task(agent.root), { output: [], durationMs: 1 })

  const here = await machine('here', remote.layer)
  const app = path.join(here.root, 'app')
  await here.artifacts.restore(KEY, task(here.root))
  // As the run's save of the task here stamps it.
  void here.local.memo.recordOutputStamps(KEY, app, here.root)
  await here.artifacts.restore(K2, {
    ...task(here.root),
    upstreamHolds: (abs) => abs === path.join(app, 'dist', 'post', 'x'),
  })
  expect(await readFile(path.join(app, 'dist', 'post', 'y'), 'utf8')).toBe('y2')
  expect(await readFile(path.join(app, 'dist', 'post', 'x'), 'utf8')).toBe('x')
})

// A landing left a file it found current as it lay, and only the stamp says
// whose it is: unstamped, the run's save of an additive task here kept only
// what the landing changed, over the worker's whole entry (2026-12-03).
it('a restore stamps the files it lays, as a hit does', async () => {
  const remote = memoryRemote()
  const agent = await machine('agent', remote.layer)
  const task = (root: string) => ({
    id: 'app#post',
    projectDir: path.join(root, 'app'),
    command: 'post',
    outputs: { files: ['dist/post/**'], workspaceFiles: [] },
  })
  const out = path.join(agent.root, 'app', 'dist', 'post')
  await mkdir(out, { recursive: true })
  await writeFile(path.join(out, 'x'), 'x')
  await agent.artifacts.save(KEY, task(agent.root), { output: [], durationMs: 1 })

  const here = await machine('here', remote.layer)
  const app = path.join(here.root, 'app')
  await here.artifacts.restore(KEY, task(here.root))
  const rows = here.local.memo.loadOutputFilesBatch([KEY]).get(KEY) ?? []
  expect(rows.map((r) => [r.path, r.ino !== undefined])).toEqual([['dist/post/x', true]])
  expect(here.local.memo.isOutputsCurrent(app, rows)).toBe(true)
})

// A run looks at what lies under its saves once more at its end, and until
// then answers no other run. A worker is of the run: it was told the key.
it('a worker on the run’s own store reads an entry the run has not looked at yet', async () => {
  const root = path.join(dir, 'shared')
  await mkdir(path.join(root, 'app'), { recursive: true })
  await writeFile(path.join(root, 'app', 'out.js'), 'built')
  const open = (): Cache => {
    const c = new Cache(path.join(root, '.vx', 'cache'), { read: true, write: true }, root)
    caches.push(c)
    return c
  }
  const task = {
    id: 'app#build',
    projectDir: path.join(root, 'app'),
    command: 'build',
    outputs: { files: ['out.js'], workspaceFiles: [] },
  }
  const run = open()
  run.runId = 'run'
  run.sweepsFor(root, Date.now())
  await taskArtifacts(run, root).save(KEY, task, { output: [], durationMs: 1 })
  const other = open()
  other.runId = 'other'
  expect(await taskArtifacts(other, root).restore(KEY, task)).toBeNull()
  const worker = open()
  worker.readsUnswept()
  expect(await taskArtifacts(worker, root).restore(KEY, task)).toEqual([])
})
