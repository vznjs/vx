// What a worker says and does on the wire, led by hand: a real worker in this
// process, on a real checkout, and a test that speaks as its orchestrator.

import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Load, RunOrder, ToOrchestrator, ToWorker } from '../src/messages.js'
import { runKey } from '../src/orchestrator.js'
import { sealOrchestrator, secretProof } from '../src/seal.js'
import { join } from '../src/wire.js'
import { runWorker } from '../src/worker.js'
import { CORE_BIN, CORE_INDEX } from './local-e2e-fixture.js'
import { servedRelay } from './served-relay.js'

const R = '00000000-0000-4000-8000-000000000001'

/** The remote cache every workspace here declares: this process's, a fresh one each test. */
interface Remote {
  readonly held: Map<string, Blob>
  /** Each call, `has <key>` and so on, in order. */
  readonly calls: string[]
  has: (key: string) => Promise<object | null>
  get: (key: string) => Promise<object | null>
  put: (key: string, body: Blob) => Promise<void>
}
const shared = globalThis as unknown as { vxDteTestRemote?: Remote }
function remote(): Remote {
  const held = new Map<string, Blob>()
  const calls: string[] = []
  return {
    held,
    calls,
    async has(key) {
      calls.push(`has ${key}`)
      return held.has(key) ? {} : null
    },
    async get(key) {
      calls.push(`get ${key}`)
      const body = held.get(key)
      return body === undefined ? null : { body, durationMs: 1 }
    },
    async put(key, body) {
      calls.push(`put ${key}`)
      held.set(key, body)
    },
  }
}

// A worker that ends with an error leaves its log under TMPDIR.
let tmpRoot = ''
const before = { TMPDIR: process.env['TMPDIR'], VX_CACHE_DIR: process.env['VX_CACHE_DIR'] }
const setEnv = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
beforeAll(async () => {
  tmpRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-dte-protocol-')))
  process.env['TMPDIR'] = tmpRoot
  delete process.env['VX_CACHE_DIR']
})
afterAll(async () => {
  for (const [name, value] of Object.entries(before)) setEnv(name, value)
  await rm(tmpRoot, { recursive: true, force: true })
})
afterEach(() => {
  delete shared.vxDteTestRemote
})

/** A checkout of one project, `p`, with `tasks` (each its source in the config). */
async function checkout(tasks: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(tmpRoot, 'ws-'))
  const files = {
    'package.json': JSON.stringify({ name: 'ws', private: true, workspaces: ['p'] }),
    '.gitignore': 'dist\n*.out\n.vx/cache\n',
    '.vx/workspace.mjs': `import { definePlugin } from ${JSON.stringify(CORE_INDEX)}
export default { cache: { dir: '.vx/cache' }, plugins: [definePlugin({ dir: import.meta.dir }, { cache: () => globalThis.vxDteTestRemote })] }
`,
    'p/package.json': JSON.stringify({ name: 'p' }),
    'p/src/a': 'a',
    'p/vx.config.mjs': `export default { tasks: {
${Object.entries(tasks)
  .map(([name, source]) => `  '${name}': ${source},\n`)
  .join('')}} }
`,
  }
  for (const [f, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true })
    await writeFile(path.join(root, f), text)
  }
  for (const argv of [
    ['git', 'init', '-q'],
    [CORE_BIN, 'lock'],
    ['git', 'add', '-A'],
    ['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i'],
  ]) {
    const r = Bun.spawnSync(argv, { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0)
      throw new Error(`${argv.join(' ')}: ${r.stdout.toString()}${r.stderr.toString()}`)
  }
  return root
}

const task = (command: string, rest = ''): string =>
  `{ exec: { command: ${JSON.stringify(command)} }, ${rest} }`
/** Keyed on `src/**`, its output in the folder `out`. */
const cached = (out: string, rest = ''): string =>
  `inputs: { files: ['src/**'] }, outputs: { files: ['${out}/**'] }, cache: true, ${rest}`

/** An order for `p#name`, which its worker keys itself. */
const order = (name: string, more: Partial<RunOrder> = {}): RunOrder => ({
  task: `p#${name}`,
  runKey: runKey(R, `p#${name}`),
  deps: [],
  ...more,
})

type Said = ToOrchestrator & { load?: Load }
type End = Extract<ToOrchestrator, { type: 'end' }>

/** A relay, this test as its orchestrator, and workers that join it. */
async function led(root: string, heartbeatMs?: number) {
  shared.vxDteTestRemote ??= remote()
  /** The worker hears nothing more of its orchestrator. */
  let silent = false
  const served = servedRelay(heartbeatMs === undefined ? {} : { heartbeatMs }, (frame) => {
    if (!silent) return frame
    const f = JSON.parse(frame) as { sends?: { to: string }[] }
    if (f.sends === undefined) return frame
    return JSON.stringify({ ...f, sends: f.sends.filter((one) => one.to === 'host') })
  })
  const o = sealOrchestrator(
    await join(served.url, R, 'orchestrator', null, undefined),
    R,
    secretProof('s'),
  )
  const joins: string[] = []
  /** Every frame a worker sent, as it sent it. */
  const frames: Said[] = []
  const flat = (): Said[] =>
    frames.flatMap((m) => (m.type === 'together' ? (m.messages as Said[]) : [m]))
  /** Hears what comes until `done`. */
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 300 && !done(); i++)
      for (const { from, body } of await o.poll()) {
        const m = body as { type: string; id?: string }
        if (from !== 'relay') frames.push(body as Said)
        else if (m.type === 'joined') joins.push(m.id!)
      }
    if (!done()) throw new Error(`heard ${JSON.stringify(frames)}`)
  }
  const send = (m: ToWorker): Promise<void> => o.send(joins.at(-1)!, m)
  let batches = 0
  return {
    served,
    o,
    joins,
    frames,
    flat,
    until,
    send,
    silence: (on: boolean) => void (silent = on),
    work: () =>
      runWorker({
        relay: served.url,
        run: R,
        root,
        token: async () => undefined,
        proof: secretProof('s'),
      }),
    /** Takes the `n`th worker that joins, as the run does. */
    async welcome(n = 1, asked: string[] = [], settings?: Record<string, string>): Promise<void> {
      await until(() => joins.length >= n)
      const run = { tasks: asked.map((t) => `p#${t}`), root, env: {}, salt: 's' }
      await send({ type: 'led', text: JSON.stringify(run) })
      await send({
        type: 'welcome',
        name: 'a',
        cache: { refs: [], lent: {} },
        ...(settings === undefined ? {} : { settings }),
      })
    },
    batch: (...tasks: RunOrder[]) => send({ type: 'batch', n: ++batches, tasks }),
    /** The end of each of these tasks, once all ended. */
    async ends(...names: string[]): Promise<End[]> {
      const of = (name: string): End | undefined =>
        flat().find((m): m is End & Said => m.type === 'end' && m.task === `p#${name}`)
      await until(() => names.every((n) => of(n) !== undefined))
      return names.map((n) => of(n)!)
    },
  }
}

/** What this process writes to stderr while `run` runs. */
async function stderrOf(run: (written: () => string) => Promise<void>): Promise<void> {
  const written: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    await run(() => written.join(''))
  } finally {
    process.stderr.write = write
  }
}
const waitFor = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(20)
}

// A worker that ended on its orchestrator's silence stopped every task it
// ran and left with no word: its CI job green, the cause found only in the
// run's profile (CI run 40886829588, 2026-10-29). It says why. Then it joins
// again: main 612c755's mac#1 lost its orchestrator for 6 s and left, and
// the run went on one Mac short. Once the run is over, it exits 0.
it('a worker its orchestrator went silent on says so, joins again, and exits 0 at the run end', async () => {
  const h = await led(await checkout(), 100)
  try {
    await stderrOf(async (written) => {
      const code = h.work()
      await h.welcome()
      h.silence(true)
      await waitFor(() => written().includes('went silent'))
      expect(written()).toContain(
        'the orchestrator went silent: the tasks running here were stopped, and the run gives them to other workers; joining it again',
      )
      h.silence(false)
      await h.welcome(2)
      await h.o.leave()
      expect(await code).toBe(0)
    })
  } finally {
    await h.served.stop()
  }
})

// An orchestrator held ~10 s as its workers joined went silent on each before
// it took one, and each left: the run then waited for a worker for good. A
// first join silent before it is taken joins once more.
it('a worker its orchestrator went silent on before taking it joins again', async () => {
  const h = await led(await checkout(), 100)
  try {
    await stderrOf(async (written) => {
      h.silence(true)
      const code = h.work()
      await waitFor(() => written().includes('went silent'))
      expect(written()).toContain(
        'the orchestrator went silent before it took this worker; joining it again',
      )
      h.silence(false)
      await h.welcome(2)
      await h.o.leave()
      expect(await code).toBe(0)
    })
  } finally {
    await h.served.stop()
  }
})

// Taken, then silenced, it joins again; that join silenced too before it is
// taken (the orchestrator still held) joins once more, as a first one does.
it('a worker silenced again before its rejoin is taken joins once more', async () => {
  const h = await led(await checkout(), 100)
  try {
    await stderrOf(async (written) => {
      const code = h.work()
      await h.welcome()
      h.silence(true)
      await h.until(() => h.joins.length === 3)
      h.silence(false)
      await h.welcome(3)
      expect(written()).toContain(
        'the orchestrator went silent before it took this worker; joining it again',
      )
      await h.o.leave()
      expect(await code).toBe(0)
    })
  } finally {
    await h.served.stop()
  }
})

// Every worker whose hello came a heartbeat late warned "sending report to
// the orchestrator failed: no session with the orchestrator yet": its
// heartbeat, before the run took it, had no one to tell.
it('a worker says no heartbeat failed before the run takes it', async () => {
  const h = await led(await checkout(), 100)
  try {
    await stderrOf(async (written) => {
      const code = h.work()
      // Its hello waits on this side's next poll: heartbeats pass first.
      await Bun.sleep(300)
      await h.welcome()
      await h.send({ type: 'exit' })
      expect(await code).toBe(0)
      expect(written()).not.toContain('sending report')
    })
  } finally {
    await h.served.stop()
  }
})

it('a task a worker stops on its orchestrator’s silence is neither saved nor ended', async () => {
  const root = await checkout({
    t: task('mkdir -p dist && echo x > dist/x && sleep 30', cached('dist')),
  })
  const h = await led(root, 100)
  try {
    const code = h.work()
    await h.welcome(1, ['t'])
    await h.batch(order('t'))
    await h.until(() => existsSync(path.join(root, 'p/dist/x')))
    h.silence(true)
    await h.until(() => h.joins.length === 2)
    await h.o.leave()
    expect(await code).toBe(0)
    expect(h.flat().filter((m) => m.type === 'end')).toEqual([])
    expect(shared.vxDteTestRemote!.calls.filter((c) => c.startsWith('put'))).toEqual([])
  } finally {
    await h.served.stop()
  }
}, 30_000)

// The relay restarts, storing nothing, while a worker runs a task, and the
// orchestrator is back only a heartbeat later: the task's end still
// arrives, and the run never noticed (2026-10-25: "offline
// orchestrator or relay does not matter to the system").
it('a task a worker runs across a relay restart and its orchestrator’s absence ends as if neither happened', async () => {
  const h = await led(await checkout({ t: task('sleep 1.5') }), 1_000)
  try {
    const code = h.work()
    await h.welcome(1, ['t'])
    await h.batch(order('t'))
    // Taken, it runs: the relay restarts under it.
    await Bun.sleep(200)
    h.served.refuse = (r) => decodeURIComponent(r.url).includes('"role":"host"')
    h.served.restart()
    setTimeout(() => (h.served.refuse = undefined), 500)
    const [end] = await h.ends('t')
    await h.send({ type: 'exit' })
    expect([end!.result.exitCode, h.joins.length, await code]).toEqual([0, 1, 0])
  } finally {
    await h.served.stop()
  }
})

// 2026-11-01: "You do minimum comms. You group whatever can be. You send
// data at least every 2s." A quiet worker's heartbeat is its live report;
// a `ran` is never sent alone (2026-11-03: "send run with next heartbeat or
// event, never alone, unless end is faster"), and each says its times.
it('a worker reports when quiet, names a task until its end, and its ran rides the next frame', async () => {
  const store = (shared.vxDteTestRemote = remote())
  const release = Promise.withResolvers<void>()
  const { put } = store
  store.put = async (key, body) => {
    await release.promise
    await put(key, body)
  }
  // t1's command ends at once and saves until t2 has ended and a report passed.
  const h = await led(
    await checkout({
      t1: task('mkdir -p dist && echo x > dist/x', cached('dist')),
      t2: task('sleep 0.5'),
    }),
    500,
  )
  try {
    const code = h.work()
    await h.welcome(1, ['t1', 't2'])
    // Its first report, idle: then both tasks.
    await h.until(() => h.frames.length > 0)
    await h.batch(order('t1'), order('t2'))
    await h.ends('t2')
    const at = h.frames.length
    await h.until(() => h.frames.length > at)
    release.resolve()
    await h.ends('t1')
    await h.send({ type: 'exit' })
    const said = (m: Said): unknown =>
      m.type === 'together'
        ? (m.messages as Said[]).map(said)
        : m.type === 'report'
          ? `report ${m.running.join(',')}`
          : 'task' in m
            ? `${m.type} ${m.task}`
            : m.type
    const seen = h.frames.map(said)
    expect(seen[0]).toBe('report ')
    expect(seen[at]).toBe('report p#t1')
    // Every frame carries its machine's load (2026-11-03: "with each
    // event we should always send resources").
    const last = (m: Said): Said => (m.type === 'together' ? (m.messages as Said[]).at(-1)! : m)
    expect(h.frames.filter((m) => last(m).load?.at === undefined)).toEqual([])
    expect(seen.filter((m) => !String(m).startsWith('report'))).toEqual([
      ['ran p#t1', 'end p#t2'],
      'end p#t1',
    ])
    for (const m of h.flat()) {
      if (m.type !== 'ran' && m.type !== 'end') continue
      expect(m.startedAt).toBeLessThanOrEqual(m.ranAt)
      if (m.type === 'end') expect(m.ranAt).toBeLessThanOrEqual(m.endedAt)
    }
    expect(await code).toBe(0)
  } finally {
    await h.served.stop()
  }
})

it('a worker sent a task it runs already does not run it again', async () => {
  const root = await checkout({ t: task('echo ran >> runs.out && sleep 1') })
  const h = await led(root)
  try {
    const code = h.work()
    await h.welcome(1, ['t'])
    await h.batch(order('t'))
    await h.batch(order('t'))
    await h.ends('t')
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    expect(await readFile(path.join(root, 'p/runs.out'), 'utf8')).toBe('ran\n')
    expect(h.flat().filter((m) => m.type === 'end')).toHaveLength(1)
  } finally {
    await h.served.stop()
  }
})

// A task runs in a process group of its own: a Ctrl-C reaches the worker
// (local() starts it in the terminal's group) but not the task, and a
// worker that died of it left the task running.
it('a worker stopped by a signal stops its tasks before it exits', async () => {
  const root = await checkout({ t: task('echo $$ > pid.out && exec sleep 30') })
  const h = await led(root)
  let pid: number | undefined
  try {
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, 'worker-child.ts'), h.served.url, R, root],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    )
    await h.welcome(1, ['t'])
    await h.batch(order('t'))
    const file = path.join(root, 'p/pid.out')
    for (let i = 0; i < 300 && pid === undefined; i++) {
      const text = await readFile(file, 'utf8').catch(() => '')
      if (text.endsWith('\n')) pid = Number(text)
      else await Bun.sleep(20)
    }
    expect(pid).toBeDefined()
    child.kill('SIGTERM')
    expect(await child.exited).toBe(143)
    expect(() => process.kill(pid!, 0)).toThrow()
  } finally {
    if (pid !== undefined)
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // gone: as it should be
      }
    await h.served.stop()
  }
}, 30_000)

// A worker asked the remote before each upload (a HEAD per task on
// turboCache()), though the run's probe had found the key in no cache:
// requests the Vercel free tier's 300 a minute refused (2026-10-25).
it('a worker uploads a key the run found missing, and its run key, asking the remote nothing first', async () => {
  const h = await led(
    await checkout({
      t: task('mkdir -p dist && echo x > dist/x', cached('dist')),
      v: task('mkdir -p out && echo x > out/x.out', `outputs: { files: ['out/**'] }`),
    }),
  )
  try {
    const code = h.work()
    await h.welcome(1, ['t', 'v'])
    await h.batch(order('t', { absent: true }), order('v'))
    const [t, v] = await h.ends('t', 'v')
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    expect(v!.result.settled!.entry).toBe(runKey(R, 'p#v'))
    expect(shared.vxDteTestRemote!.calls.toSorted()).toEqual(
      [`put ${t!.result.settled!.entry}`, `put ${runKey(R, 'p#v')}`].toSorted(),
    )
  } finally {
    await h.served.stop()
  }
})

// A build over the cache server's upload limit was its worker's fault: it was
// built again on a second one, and both left the run (12-22). The limit is the
// run's, which its environment names: given to the run's alone, a worker's
// refused what the run allowed.
it('ends a task no remote can take once, by the limit the run sets: failed, or passed where nothing reads its files', async () => {
  const big = (out: string): string =>
    task(`mkdir -p ${out} && head -c 300000 /dev/urandom > ${out}/x`, cached(out))
  const h = await led(
    await checkout({
      big: big('dist/big'),
      spare: big('dist/spare'),
      ok: task('mkdir -p dist/ok && echo x > dist/ok/x', cached('dist/ok')),
    }),
  )
  const was = {
    VX_CACHE_ARTIFACT_CEILING: process.env['VX_CACHE_ARTIFACT_CEILING'],
    VX_DTE_OTHER: process.env['VX_DTE_OTHER'],
  }
  try {
    const code = h.work()
    await h.welcome(1, ['big', 'spare', 'ok'], {
      VX_CACHE_ARTIFACT_CEILING: '100000B',
      VX_DTE_OTHER: '1',
    })
    await h.batch(order('big'), order('spare', { spare: true }), order('ok'))
    const ends = await h.ends('big', 'spare', 'ok')
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    expect(
      ends.map(({ result: r }) => [
        r.exitCode,
        r.unsent !== undefined,
        r.settled!.entry !== undefined,
      ]),
    ).toEqual([
      [1, false, false],
      [0, true, false],
      [0, false, true],
    ])
    expect(ends[0]!.log!.map((c) => c.text).join('')).toContain(
      'files cannot reach the run’s other machines'.replace('’', "'"),
    )
    expect(process.env['VX_DTE_OTHER']).toBe(was.VX_DTE_OTHER)
  } finally {
    for (const [name, value] of Object.entries(was)) setEnv(name, value)
    await h.served.stop()
  }
})

it('a worker faults a task no remote took the upload of, and ends the rest', async () => {
  const store = (shared.vxDteTestRemote = remote())
  const { put } = store
  let lost = ''
  store.put = async (key, body) => {
    lost ||= key
    if (key === lost) throw new Error('503')
    await put(key, body)
  }
  const h = await led(
    await checkout({
      t: task('mkdir -p dist/t && echo x > dist/t/x', cached('dist/t')),
      u: task('mkdir -p dist/u && echo x > dist/u/x', cached('dist/u')),
    }),
  )
  try {
    const code = h.work()
    await h.welcome(1, ['t', 'u'])
    await h.batch(order('t'))
    await h.until(() => h.flat().some((m) => m.type === 'fault'))
    await h.batch(order('u'))
    await h.ends('u')
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    expect(h.flat().filter((m) => m.type === 'fault')).toMatchObject([
      { task: 'p#t', reason: expect.stringContaining('no remote cache took its entry') },
    ])
  } finally {
    await h.served.stop()
  }
}, 30_000)

// The key keeps what it holds, and this run's machines restore what this run built.
it('a forced run’s worker saves a success under its key and the run key too', async () => {
  const h = await led(await checkout({ t: task('mkdir -p dist && date > dist/x', cached('dist')) }))
  try {
    const code = h.work()
    await h.welcome(1, ['t'])
    await h.batch(order('t', { fresh: true }))
    const [t] = await h.ends('t')
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    expect(t!.result.settled!.entry).toBe(runKey(R, 'p#t'))
    const { held } = shared.vxDteTestRemote!
    expect([held.size, held.has(runKey(R, 'p#t'))]).toEqual([2, true])
  } finally {
    await h.served.stop()
  }
})

/** `lib1` and `lib2` built by a worker of a checkout of its own: their entries. */
async function built(from: string): Promise<Record<string, { key: string; entry: string }>> {
  const root = `${from}-2`
  Bun.spawnSync(['git', 'clone', '-q', from, root])
  const h = await led(root)
  try {
    const code = h.work()
    await h.welcome(1, ['app'])
    await h.batch(order('lib1'), order('lib2'))
    const ends = await h.ends('lib1', 'lib2')
    await h.send({ type: 'exit' })
    await code
    shared.vxDteTestRemote!.calls.length = 0
    return Object.fromEntries(
      ends.map((e) => [e.task, { key: e.result.settled!.entry!, entry: e.result.settled!.entry! }]),
    )
  } finally {
    await h.served.stop()
  }
}
const lib = (n: number): string =>
  task(`mkdir -p dist/lib${n} && echo ${n} > dist/lib${n}/x`, cached(`dist/lib${n}`))
const APP = {
  lib1: lib(1),
  lib2: lib(2),
  app: task('cat dist/lib1/x dist/lib2/x', `dependsOn: ['lib1', 'lib2']`),
  more: task('cat dist/lib1/x', `dependsOn: ['lib1']`),
}

it('a worker takes its dependencies’ entries side by side and once, whether told of them ahead or with the order', async () => {
  const root = await checkout(APP)
  const of = await built(root)
  const store = shared.vxDteTestRemote!
  // Neither is answered until both are asked for.
  const both = Promise.withResolvers<void>()
  const { get } = store
  store.get = async (key) => {
    const got = get(key)
    if (store.calls.filter((c) => c.startsWith('get')).length === 2) both.resolve()
    await Promise.race([
      both.promise,
      Bun.sleep(5_000).then(() => Promise.reject(new Error('alone'))),
    ])
    return got
  }
  const h = await led(root)
  try {
    const code = h.work()
    await h.welcome(1, ['app', 'more'])
    await h.send({ type: 'deps', deps: [{ task: 'p#lib1', ...of['p#lib1'] }] })
    await h.batch(order('app', { deps: [{ task: 'p#lib2', ...of['p#lib2'] }] }), order('more'))
    const [app, more] = await h.ends('app', 'more')
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    expect([app, more].map((e) => e!.log!.map((c) => c.text).join(''))).toEqual(['1\n2\n', '1\n'])
    expect(store.calls.filter((c) => c.startsWith('get'))).toHaveLength(2)
  } finally {
    await h.served.stop()
  }
}, 30_000)

it('a worker fails a task whose dependency is in no cache it reads, naming it, lays the others and stays', async () => {
  const root = await checkout(APP)
  const of = await built(root)
  const gone = of['p#lib2']!.entry
  const body = shared.vxDteTestRemote!.held.get(gone)!
  shared.vxDteTestRemote!.held.delete(gone)
  const h = await led(root)
  try {
    const code = h.work()
    await h.welcome(1, ['app'])
    const lib2 = { task: 'p#lib2', ...of['p#lib2'] }
    await h.batch(order('app', { deps: [lib2, { task: 'p#lib1', ...of['p#lib1'] }] }))
    const [app] = await h.ends('app')
    expect([app!.result.exitCode, app!.result.unread]).toEqual([1, [gone]])
    expect(app!.log!.map((c) => c.text).join('')).toBe(
      `p#lib2's entry ${gone}, as the run has it, is in no cache this worker reads\n`,
    )
    expect(existsSync(path.join(root, 'p/dist/lib1/x'))).toBe(true)
    // Sent whole again, it is laid again.
    shared.vxDteTestRemote!.held.set(gone, body)
    h.frames.length = 0
    await h.batch(order('app', { deps: [lib2] }))
    const [again] = await h.ends('app')
    await h.send({ type: 'exit' })
    expect([again!.result.exitCode, await code]).toEqual([0, 0])
  } finally {
    await h.served.stop()
  }
}, 30_000)

// A worker answering a cancel the run sent as it closed failed its CI job
// on the relay's `410 run closed` (2026-10-22).
it('a worker whose answer meets a closed run exits 0', async () => {
  const store = (shared.vxDteTestRemote = remote())
  const putting = Promise.withResolvers<void>()
  store.put = async () => {
    putting.resolve()
    await Bun.sleep(100)
  }
  const h = await led(
    await checkout({
      t1: task('sleep 2'),
      t2: task('mkdir -p dist && echo x > dist/x', cached('dist')),
    }),
  )
  try {
    const code = h.work()
    await h.welcome(1, ['t1', 't2'])
    await h.batch(order('t1'), order('t2'))
    await putting.promise
    // The close may come first: the relay then refuses this.
    void h.send({ type: 'cancel', task: 'p#t1' }).catch(() => {})
    await h.o.leave()
    expect(await code).toBe(0)
  } finally {
    await h.served.stop()
  }
})

// Its key differed once the stop was given: the worker asked for another key
// and heard neither the stop nor an answer, and its job ran until its limit.
it('a task stopped while its key is taken ends, though the key differs', async () => {
  const began = path.join(tmpRoot, `began-${crypto.randomUUID()}`)
  const h = await led(
    await checkout({
      t: task(
        'mkdir -p dist && echo x > dist/x',
        `inputs: { files: ['src/**'], runtime: ['touch ${began}; sleep 1'] }, outputs: { files: ['dist/**'] }, cache: true`,
      ),
    }),
  )
  try {
    const code = h.work()
    await h.welcome(1, ['t'])
    await h.batch(order('t', { key: 'f'.repeat(16) }))
    await waitFor(() => existsSync(began))
    await h.send({ type: 'cancel', task: 'p#t' })
    const [end] = await h.ends('t')
    expect(end!.result.exitCode).not.toBe(0)
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
  } finally {
    await h.served.stop()
  }
}, 30_000)

// One `end` with a sandboxed task's 9000 violations was over the relay's 1 MiB,
// and the run waited for it. Here it names every file an uncached task left
// beside its outputs.
it('sends a result too long for one relay frame in parts, all of it arriving', async () => {
  const names = Array.from({ length: 3000 }, (_, i) => `${'n'.repeat(200)}${i}`)
  const h = await led(
    await checkout({
      t: task(`for i in $(seq 0 2999); do : > ${'n'.repeat(200)}$i; done`),
      reader: task('mkdir -p dist', cached('dist', `dependsOn: ['t']`)),
    }),
  )
  try {
    const code = h.work()
    await h.welcome(1, ['reader'])
    await h.batch(order('t'))
    const part = (m: Said): m is Said & { type: 'part' } => m.type === 'part'
    await h.until(() => h.frames.some((m) => part(m) && m.last === true))
    await h.send({ type: 'exit' })
    expect(await code).toBe(0)
    const parts = h.frames.filter(part)
    expect(parts.length).toBeGreaterThan(1)
    const end = JSON.parse(parts.map((p) => p.text).join('')) as End
    expect([...end.result.settled!.changed!].toSorted()).toEqual(
      names.map((n) => `p/${n}`).toSorted(),
    )
  } finally {
    await h.served.stop()
  }
}, 30_000)
