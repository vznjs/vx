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
import { bytes, changedSinceParent, homeOf, needOf, pace } from '../src/plugin.js'
import { isUserError, type Platform, UserError } from '@vzn/vx'
import {
  type CacheFacts,
  type CapturedChunk,
  type ExecuteRequest,
  type TaskArtifacts,
  type TaskNode,
  ui,
} from '@vzn/vx'
import { apart, Orchestrator, runKey, wallsOf } from '../src/orchestrator.js'
import { type Need, type PlanTask, serversOf, type Size, sized } from '../src/plan/model.js'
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

// How long advice may take here, ms: its own 100 is up on a busy machine.
const WHOLE = 60_000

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

it('a worker clears the files a task’s outputs match, links included, before it runs it', async () => {
  const from = await tmp()
  await mkdir(path.join(from, 'p/out/deep'), { recursive: true })
  await writeFile(path.join(from, 'p/out/deep/a.sh'), 'echo hi\n')
  await symlink('deep/a.sh', path.join(from, 'p/out/link'))
  await writeFile(path.join(from, 'p/out/skip.map'), '')
  expect(
    await outputFiles(from, 'p', { files: ['out/**', '!out/*.map'], workspaceFiles: [] }),
  ).toEqual(['p/out/deep/a.sh', 'p/out/link'])
})

// Keyed unset on the orchestrator, a host name the worker filled with its
// own ran on a value the key never folded.
it('a worker leaves unset a host name the key folds as unset', () => {
  const saved = process.env['XDG_CONFIG_HOME']
  process.env['XDG_CONFIG_HOME'] = '/worker/config'
  try {
    const env = localEnv({ X: '1' }, '/orc/ws', '/worker/ws', ['XDG_CONFIG_HOME'])
    expect('XDG_CONFIG_HOME' in env).toBe(false)
    expect(localEnv({ X: '1' }, '/orc/ws', '/worker/ws')['XDG_CONFIG_HOME']).toBe('/worker/config')
  } finally {
    if (saved === undefined) delete process.env['XDG_CONFIG_HOME']
    else process.env['XDG_CONFIG_HOME'] = saved
  }
})

it('a worker keeps a PATH the task defines or keys, its root swapped', () => {
  const saved = process.env['PATH']
  process.env['PATH'] = '/usr/bin'
  try {
    const env = { PATH: '/orc/ws/node_modules/.bin:/tool:/bin' }
    expect(localEnv(env, '/orc/ws', '/worker/ws', [], true)['PATH']).toBe(
      '/worker/ws/node_modules/.bin:/tool:/bin',
    )
    expect(localEnv(env, '/orc/ws', '/worker/ws')['PATH']).toBe(
      '/worker/ws/node_modules/.bin:/usr/bin',
    )
  } finally {
    process.env['PATH'] = saved
  }
})

it('a worker runs the orchestrator’s env with its own root, host names and PATH', () => {
  const saved = {
    HOME: process.env['HOME'],
    PATH: process.env['PATH'],
    XDG_DATA_HOME: process.env['XDG_DATA_HOME'],
  }
  process.env['HOME'] = '/worker/home'
  process.env['XDG_DATA_HOME'] = '/worker/data'
  process.env['PATH'] = '/usr/bin'
  try {
    expect(
      localEnv(
        {
          // Sent only when the task's `env.define` sets it.
          TMPDIR: '/defined/tmp',
          PATH: '/orc/ws/node_modules/.bin:/orc/ws2/bin:/orc/ws:/opt/orc',
          VX_RUN_WORKSPACE: '/orc/ws',
          X: '1',
          // A path beside the root or holding it is not under it: a plain replace moved both.
          SIBLING: '/orc/ws2/cache',
          HOLDS: '/private/orc/ws/x',
        },
        '/orc/ws',
        '/worker/ws',
      ),
    ).toMatchObject({
      HOME: '/worker/home',
      XDG_DATA_HOME: '/worker/data',
      TMPDIR: '/defined/tmp',
      PATH: '/worker/ws/node_modules/.bin:/worker/ws:/usr/bin',
      VX_RUN_WORKSPACE: '/worker/ws',
      X: '1',
      SIBLING: '/orc/ws2/cache',
      HOLDS: '/private/orc/ws/x',
    })
  } finally {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
  }
})

it('a worker swaps each root once, the first pair naming it winning', () => {
  expect(
    swapRoots({ a: '/ws/p/x', b: ['/ws', '/ws2/q', '/private/ws/r'], c: 'x:/ws/b' }, [
      ['/ws', '/worker/ws'],
      ['/ws2', '/ws'],
    ]),
  ).toEqual({
    a: '/worker/ws/p/x',
    b: ['/worker/ws', '/ws/q', '/private/ws/r'],
    c: 'x:/worker/ws/b',
  })
})

it('a worker with other tracked files than the run is refused', async () => {
  const served = servedRelay()
  const url = served.url
  try {
    const o = new Orchestrator({
      me: await join(url, R, 'orchestrator', null, undefined),
      root: '/ws',
      tree: 'aaa',
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    const worker = await join(
      url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 1, tree: 'bbb' },
      undefined,
    )
    let got: unknown[] = []
    for (let i = 0; i < 20 && got.length === 0; i++) got = await worker.poll()
    expect(got).toEqual([
      {
        from: 'orchestrator',
        body: { type: 'refused', reason: 'checked out tree bbb, the run is on aaa' },
      },
    ])
    // Two hashes alone left a run whose prepare rewrote bun.lock with no
    // lead (2026-11-11): the worker names the tracked files it changed.
    const changed = await join(
      url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 1, tree: 'bbb', changed: ['bun.lock', 'a', 'b', 'c'] },
      undefined,
    )
    got = []
    for (let i = 0; i < 20 && got.length === 0; i++) got = await changed.poll()
    expect(got).toEqual([
      {
        from: 'orchestrator',
        body: {
          type: 'refused',
          reason:
            'checked out tree bbb, the run is on aaa: it changed tracked bun.lock, a, b and more after checkout, as a prepare step (an install) can',
        },
      },
    ])
    await o.close()
  } finally {
    await served.stop()
  }
})

// The relay carries a worker's frames: a null body, or a `part` list that
// was no array, threw out of the orchestrator's loop and ended the run.
it('a worker message of the wrong shape is dropped, and the run hears the next', async () => {
  const served = servedRelay()
  const url = served.url
  const warned: string[] = []
  try {
    const o = new Orchestrator({
      me: await join(url, R, 'orchestrator', null, undefined),
      root: '/ws',
      tree: 'aaa',
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
      warn: (m) => warned.push(m),
    })
    const worker = await join(
      url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 1, tree: 'aaa' },
      undefined,
    )
    const bad = [
      null,
      5,
      { type: 'together', messages: 5 },
      { type: 'together', messages: [null] },
      { type: 'report', batch: 0, load: {} },
      { type: 'part', task: 't', violations: 5 },
      { type: 'end', task: 't' },
      { type: 'ran', task: 't', load: 5 },
    ]
    for (const body of bad) await worker.send('orchestrator', body)
    for (let i = 0; i < 50 && warned.length < bad.length; i++) await Bun.sleep(20)
    expect(warned.filter((m) => m.includes('not its protocol'))).toHaveLength(bad.length)
    const other = await join(
      url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 1, tree: 'bbb' },
      undefined,
    )
    let got: unknown[] = []
    for (let i = 0; i < 20 && got.length === 0; i++) got = await other.poll()
    expect(got).toEqual([
      {
        from: 'orchestrator',
        body: { type: 'refused', reason: 'checked out tree bbb, the run is on aaa' },
      },
    ])
    await o.close()
  } finally {
    await served.stop()
  }
})

// A package added without `git add` is not in a worktree, so its
// prepare's install rewrote bun.lock and every worker was refused by two
// hashes; only the new project's own task said `git add` (2026-11-11).
it('a refusal names a project of the run its tree lacks first, as the likely cause', async () => {
  const root = await checkout()
  await mkdir(path.join(root, 'packages/new'), { recursive: true })
  await writeFile(path.join(root, 'packages/new/package.json'), '{}')
  const tree = Bun.spawnSync(['git', 'rev-parse', 'HEAD^{tree}'], { cwd: root })
    .stdout.toString()
    .trim()
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root,
      tree,
      nodes: () =>
        new Map([
          [
            'new#build',
            { id: 'new#build', deps: [], projectDir: path.join(root, 'packages/new'), config: {} },
          ],
          ['root#build', { id: 'root#build', deps: [], projectDir: root, config: {} }],
        ] as unknown as [string, TaskNode][]),
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    const worker = await join(
      served.url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 1, tree: 'bbb', changed: ['bun.lock'] },
      undefined,
    )
    let got: unknown[] = []
    for (let i = 0; i < 20 && got.length === 0; i++) got = await worker.poll()
    expect(got).toEqual([
      {
        from: 'orchestrator',
        body: {
          type: 'refused',
          reason: `checked out tree bbb, the run is on ${tree}: packages/new is untracked, so no worker has it: git add its project (and commit it for workers on CI); it changed tracked bun.lock after checkout, as a prepare step (an install) can`,
        },
      },
    ])
    await o.close()
  } finally {
    await served.stop()
  }
})

// 2026-10-23: a fault is at least a warning. The orchestrator dropped
// every send the relay would not take; a refusal lost left the worker idle.
it('a send to a worker the relay would not take is said', async () => {
  const served = servedRelay()
  try {
    const me = await join(served.url, R, 'orchestrator', null, undefined)
    const said: string[] = []
    const o = new Orchestrator({
      me: {
        id: me.id,
        heartbeatMs: me.heartbeatMs,
        online: true,
        resumed: () => {},
        quiet: () => {},
        poll: (signal) => me.poll(signal),
        remove: (id) => me.remove(id),
        leave: () => me.leave(),
        send: () => Promise.reject(new RelayError(503, 'relay: 503 overloaded')),
      },
      root: '/ws',
      tree: 'aaa',
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
      warn: (m) => said.push(m),
    })
    const worker = await join(
      served.url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 1, tree: 'bbb' },
      undefined,
    )
    for (let i = 0; i < 40 && said.length < 2; i++) await Bun.sleep(50)
    expect(said).toEqual([
      `[vx] dte: refused worker ${worker.id}: checked out tree bbb, the run is on aaa`,
      `[vx] dte: sending refused to ${worker.id} failed: relay: 503 overloaded`,
    ])
    await o.close()
  } finally {
    await served.stop()
  }
})

// CI starts workers beside the orchestrator; on a warm run it can finish
// before a slow runner's worker joins, and that worker's job is not a failure.
// The relay keeps nothing of a run that ended: a worker late for it joins
// an empty run, which closes when no orchestrator joins (120 heartbeats).
it('a worker late for a run that ended exits 0', async () => {
  const served = servedRelay({ heartbeatMs: 20 })
  const url = served.url
  try {
    await (await join(url, R, 'orchestrator', null, undefined)).leave()
    const code = await runWorker({
      relay: url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: { psk: async () => new Uint8Array(32), mismatch: 'no key' },
      artifacts: () => fakeArtifacts().artifacts,
    })
    expect(code).toBe(0)
  } finally {
    await served.stop()
  }
})

// A worker that ended on its orchestrator's silence stopped every task it
// ran and left with no word: its CI job green, the cause found only in the
// run's profile (CI run 40886829588, 2026-10-29). It says why. Then it joins
// again: main 612c755's mac#1 lost its orchestrator for 6 s and left, and
// the run went on one Mac short. Once the run is over, it exits 0.
it('a worker its orchestrator went silent on says so, joins again, and exits 0 at the run end', async () => {
  let silent = false
  const served = servedRelay({ heartbeatMs: 100 }, (frame) => {
    if (!silent) return frame
    const f = JSON.parse(frame) as { sends?: { to: string }[] }
    if (f.sends === undefined) return frame
    return JSON.stringify({ ...f, sends: f.sends.filter((one) => one.to === 'host') })
  })
  const written: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    // Each join welcomed, as the run takes a worker.
    const welcomes = async (): Promise<void> => {
      for (let i = 0; i < 200; i++)
        for (const { from, body } of flat(await o.poll())) {
          const m = body as { type: string; id?: string }
          if (from !== 'relay' || m.type !== 'joined') continue
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          return
        }
      throw new Error('no worker joined')
    }
    await welcomes()
    silent = true
    for (let i = 0; i < 100 && !written.join('').includes('went silent'); i++) await Bun.sleep(20)
    expect(written.join('')).toContain(
      'the orchestrator went silent: the tasks running here were stopped, and the run gives them to other workers; joining it again',
    )
    silent = false
    await welcomes()
    await o.leave()
    expect(await code).toBe(0)
  } finally {
    process.stderr.write = write
    await served.stop()
  }
})

// An orchestrator held ~10 s as its workers joined went silent on each before
// it took one, and each left: the run then waited for a worker for good. A
// first join silent before it is taken joins once more.
it('a worker its orchestrator went silent on before taking it joins again', async () => {
  let silent = true
  const served = servedRelay({ heartbeatMs: 100 }, (frame) => {
    if (!silent) return frame
    const f = JSON.parse(frame) as { sends?: { to: string }[] }
    if (f.sends === undefined) return frame
    return JSON.stringify({ ...f, sends: f.sends.filter((one) => one.to === 'host') })
  })
  const written: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    for (let i = 0; i < 150 && !written.join('').includes('went silent'); i++) await Bun.sleep(20)
    expect(written.join('')).toContain(
      'the orchestrator went silent before it took this worker; joining it again',
    )
    silent = false
    // The second join, taken.
    const joins: string[] = []
    for (let i = 0; i < 200 && joins.length < 2; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay' && m.type === 'joined') joins.push(m.id!)
      }
    expect(joins.length).toBe(2)
    await o.send(joins[1]!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
    await o.leave()
    expect(await code).toBe(0)
  } finally {
    process.stderr.write = write
    await served.stop()
  }
})

// Taken, then silenced, it joins again; that join silenced too before it is
// taken (the orchestrator still held) joins once more, as a first one does.
it('a worker silenced again before its rejoin is taken joins once more', async () => {
  let silent = false
  const served = servedRelay({ heartbeatMs: 100 }, (frame) => {
    if (!silent) return frame
    const f = JSON.parse(frame) as { sends?: { to: string }[] }
    if (f.sends === undefined) return frame
    return JSON.stringify({ ...f, sends: f.sends.filter((one) => one.to === 'host') })
  })
  const written: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    const joins: string[] = []
    const joined = async (n: number): Promise<void> => {
      for (let i = 0; i < 300 && joins.length < n; i++)
        for (const { from, body } of flat(await o.poll())) {
          const m = body as { type: string; id?: string }
          if (from === 'relay' && m.type === 'joined') joins.push(m.id!)
        }
      expect(joins.length).toBe(n)
    }
    await joined(1)
    await o.send(joins[0]!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
    silent = true
    await joined(3)
    silent = false
    await o.send(joins[2]!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
    expect(written.join('')).toContain(
      'the orchestrator went silent before it took this worker; joining it again',
    )
    await o.leave()
    expect(await code).toBe(0)
  } finally {
    process.stderr.write = write
    await served.stop()
  }
})

// Every worker whose hello came a heartbeat late warned "sending report to
// the orchestrator failed: no session with the orchestrator yet": its
// heartbeat, before the run took it, had no one to tell.
it('a worker says no heartbeat failed before the run takes it', async () => {
  const served = servedRelay({ heartbeatMs: 100 })
  const written: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    // Its hello waits on this side's next poll: heartbeats pass first.
    await Bun.sleep(300)
    let id: string | undefined
    for (let i = 0; i < 200 && id === undefined; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay' && m.type === 'joined') id = m.id
      }
    await o.send(id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
    await o.send(id!, { type: 'exit' })
    expect(await code).toBe(0)
    expect(written.join('')).not.toContain('sending report')
  } finally {
    process.stderr.write = write
    await served.stop()
  }
})

// One never answered again (a hung run) ends at its next silence, not a join loop.
it('a worker whose join the orchestrator never answers ends at its silence', async () => {
  const served = servedRelay({ heartbeatMs: 100 })
  try {
    const o = await join(served.url, R, 'orchestrator', null, undefined)
    const code = await runWorker({
      relay: served.url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: { psk: async () => new Uint8Array(32), mismatch: 'no key' },
      artifacts: () => fakeArtifacts().artifacts,
    })
    expect(code).toBe(0)
    await o.leave()
  } finally {
    await served.stop()
  }
})

// A worker that leaves on its orchestrator's silence stops its tasks, and
// the run gives them to other workers. The stopped task was still saved
// and its `end` (exit 143) still said: one reached the orchestrator and
// failed the run (CI run 41952026507, 2026-11-05).
it('a task a worker stops on its orchestrator’s silence is neither saved nor ended', async () => {
  const root = await tmp()
  let silent = false
  const served = servedRelay({ heartbeatMs: 100 }, (frame) => {
    if (!silent) return frame
    const f = JSON.parse(frame) as { sends?: { to: string }[] }
    if (f.sends === undefined) return frame
    return JSON.stringify({ ...f, sends: f.sends.filter((one) => one.to === 'host') })
  })
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const { artifacts } = fakeArtifacts()
    const saves: string[] = []
    artifacts.save = async (key) => void saves.push(key)
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      deps: [],
      nested: [],
      command: 'sleep 30',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    const seen: string[] = []
    let done = false
    void code.then(() => (done = true))
    for (let i = 0; i < 200 && !done; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; running?: string[] }
        seen.push(m.type)
        // It runs the task: the orchestrator goes silent.
        if (m.running?.includes('t') === true) silent = true
        if (from !== 'relay' || m.type !== 'joined') continue
        await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
        await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
      }
    expect(await code).toBe(0)
    expect([silent, saves, seen.includes('end')]).toEqual([true, [], false])
  } finally {
    await served.stop()
  }
}, 30_000)

// A relay restart its orchestrator does not join again within two
// heartbeats loses the worker. The run gave its tasks to others; the
// worker's CI job is no failure (mac#1 on #3895).
it('a worker the relay lost exits 0', async () => {
  const served = servedRelay({ heartbeatMs: 500 })
  const url = served.url
  try {
    const o = await join(url, R, 'orchestrator', null, undefined)
    const code = runWorker({
      relay: url,
      run: R,
      root: process.cwd(),
      token: async () => undefined,
      proof: { psk: async () => new Uint8Array(32), mismatch: 'no key' },
      artifacts: () => fakeArtifacts().artifacts,
    })
    for (let i = 0; i < 50 && (await o.poll()).length === 0; i++);
    served.refuse = (r) => decodeURIComponent(r.url).includes('"role":"host"')
    served.restart()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// The relay restarts, storing nothing, while a worker runs a task, and the
// orchestrator is back only a heartbeat later: the task's end still
// arrives, and the run never noticed (2026-10-25: "offline
// orchestrator or relay does not matter to the system").
it('a task a worker runs across a relay restart and its orchestrator’s absence ends as if neither happened', async () => {
  const root = await tmp()
  const served = servedRelay({ heartbeatMs: 1_000 })
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      deps: [],
      nested: [],
      command: 'sleep 1.5',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    const seen: string[] = []
    for (let i = 0; i < 100 && !seen.includes('end'); i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay') {
          seen.push(m.type)
          if (m.type !== 'joined') continue
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
          // Taken, it runs: the relay restarts under it.
          await Bun.sleep(200)
          served.refuse = (r) => decodeURIComponent(r.url).includes('"role":"host"')
          served.restart()
          setTimeout(() => (served.refuse = undefined), 500)
          continue
        }
        seen.push(m.type)
        if (m.type === 'end') await o.send(from, { type: 'exit' })
      }
    // A `ran` rides a report when one falls between the command's end and
    // the `end` (a heartbeat here is 1 s): the protocol's, not a redo.
    expect(seen.filter((t) => t !== 'report' && t !== 'ran')).toEqual(['joined', 'end'])
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// 2026-11-01: "You do minimum comms. You group whatever can be. You send
// data at least every 2s." A quiet worker's heartbeat is its live report;
// a `ran` is never sent alone (2026-11-03: "send run with next heartbeat or
// event, never alone, unless end is faster"), and each says its times.
it('a worker reports when quiet, and its ran rides the next frame or its own end says it', async () => {
  const root = await tmp()
  const served = servedRelay({ heartbeatMs: 500 })
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const { artifacts } = fakeArtifacts()
    let release!: () => void
    const t2Ended = new Promise<void>((r) => (release = r))
    artifacts.save = async (_key, task) => {
      if (task.id === 't1') await t2Ended
    }
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order = (task: string): RunOrder => ({
      task,
      key: `k-${task}`,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      // t1's command ends at once and saves until t2 ends.
      command: task === 't1' ? 'true' : 'sleep 0.1',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    type Said = {
      type: string
      task?: string
      messages?: Said[]
      running?: string[]
      load?: { at?: number }
      startedAt?: number
      ranAt?: number
      endedAt?: number
    }
    const seen: unknown[] = []
    const unloaded: unknown[] = []
    const timed: Said[] = []
    let worker = ''
    const said = (m: Said): unknown =>
      m.type === 'together'
        ? m.messages!.map(said)
        : m.type === 'report'
          ? `report ${m.running!.join(',')}`
          : `${m.type} ${m.task}`
    for (let i = 0; i < 100 && !seen.some((m) => String(m) === 'end t1'); i++)
      for (const { from, body } of await o.poll()) {
        const m = body as Said & { id?: string }
        if (from === 'relay') {
          if (m.type !== 'joined') continue
          worker = m.id!
          await o.send(worker, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          continue
        }
        seen.push(said(m))
        const all = m.type === 'together' ? m.messages! : [m]
        // Every frame carries its machine's load (2026-11-03: "with each
        // event we should always send resources").
        if (all.at(-1)?.load?.at === undefined) unloaded.push(said(m))
        timed.push(...all.filter((x) => x.type === 'ran' || x.type === 'end'))
        // Its first report, idle: then both tasks.
        if (seen.length === 1)
          await o.send(worker, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [order('t1'), order('t2')],
          })
        if (all.some((x) => x.type === 'end' && x.task === 't2')) release()
      }
    await o.send(worker, { type: 'exit' })
    expect(seen[0]).toBe('report ')
    expect(unloaded).toEqual([])
    const events = seen.filter((m) => !String(m).startsWith('report'))
    expect(events).toEqual([['ran t1', 'end t2'], 'end t1'])
    for (const t of timed) {
      expect(t.startedAt!).toBeLessThanOrEqual(t.ranAt!)
      if (t.type === 'end') expect(t.ranAt!).toBeLessThanOrEqual(t.endedAt!)
    }
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

it('a worker sent a task it runs already does not run it again', async () => {
  const root = await tmp()
  const served = servedRelay({ heartbeatMs: 500 })
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      deps: [],
      nested: [],
      command: 'echo ran >> runs.txt && sleep 1',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    const seen: string[] = []
    for (let i = 0; i < 100 && !seen.includes('end'); i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        seen.push(m.type)
        if (from === 'relay') {
          if (m.type !== 'joined') continue
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
          await o.send(m.id!, { type: 'batch', n: 2, root, realRoot: root, tasks: [order] })
          continue
        }
        if (m.type === 'end') await o.send(from, { type: 'exit' })
      }
    expect(await code).toBe(0)
    expect(await readFile(path.join(root, 'runs.txt'), 'utf8')).toBe('ran\n')
    expect(seen.filter((t) => t === 'end')).toHaveLength(1)
  } finally {
    await served.stop()
  }
})

// A task runs in a process group of its own: a Ctrl-C reaches the worker
// (local() starts it in the terminal's group) but not the task, and a
// worker that died of it left the task running.
it('a worker stopped by a signal stops its tasks before it exits', async () => {
  const root = await tmp()
  const served = servedRelay()
  let pid: number | undefined
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, 'worker-child.ts'), served.url, R, root],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      deps: [],
      nested: [],
      command: 'echo $$ > pid.txt && exec sleep 30',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    for (let i = 0; i < 100 && pid === undefined; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from !== 'relay' || m.type !== 'joined') continue
        await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
        await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
      }
      const text = await readFile(path.join(root, 'pid.txt'), 'utf8').catch(() => '')
      if (text.endsWith('\n')) pid = Number(text)
    }
    expect(pid).toBeNumber()
    child.kill('SIGINT')
    expect(await child.exited).toBe(130)
    const alive = (): boolean => {
      try {
        process.kill(pid!, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive()).toBe(false)
    pid = undefined
    // Not the task's failure: it runs again on another worker.
    const after = (await o.poll()).map(({ body }) => (body as { type: string }).type)
    expect(after).not.toContain('end')
  } finally {
    if (pid !== undefined) process.kill(pid, 'SIGKILL')
    await served.stop()
  }
})

// A task whose define sets PATH ran its probes there on the run's machine:
// the worker asked its own PATH, found no `tool`, and refused the run.
it('a worker answers a probe on the PATH the task sent as its own', async () => {
  const root = await tmp()
  await Bun.write(path.join(root, 'bin', 'tool'), '#!/bin/sh\necho v9\n')
  await chmod(path.join(root, 'bin', 'tool'), 0o755)
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, 'worker-child.ts'), served.url, R, root],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NO_COLOR: '1' } },
    )
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      deps: [],
      nested: [],
      command: 'echo t >> runs.txt',
      cwd: '',
      project: '',
      env: { PATH: `${root}/node_modules/.bin:${root}/bin:/usr/bin:/bin` },
      path: true,
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
      runtime: [{ command: 'tool', output: 'v9' }],
    }
    const said: { type: string }[] = []
    for (let i = 0; i < 100 && !said.some((m) => ['end', 'differs', 'fault'].includes(m.type)); i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay') {
          if (m.type !== 'joined') continue
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
          continue
        }
        said.push(m)
      }
    child.kill()
    await child.exited
    expect(said.map((m) => m.type)).not.toContain('differs')
    expect(await Bun.file(path.join(root, 'runs.txt')).text()).toBe('t\n')
  } finally {
    await served.stop()
  }
})

// A worker whose keyed runtime fact differs runs nothing of the run: it
// says so once and the orchestrator refuses it (a failed task there failed
// the run while workers that answered alike sat idle).
it('a worker whose runtime probe answers otherwise says so and runs nothing more', async () => {
  const root = await tmp()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, 'worker-child.ts'), served.url, R, root],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NO_COLOR: '1' } },
    )
    const order = (task: string, runtime?: RunOrder['runtime']): RunOrder => ({
      task,
      key: `k-${task}`,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      command: `echo ${task} >> runs.txt`,
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
      ...(runtime === undefined ? {} : { runtime }),
    })
    const said: { type: string; reason?: string }[] = []
    for (let i = 0; i < 100 && !said.some((m) => m.type === 'differs'); i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; reason?: string }
        if (from === 'relay') {
          if (m.type !== 'joined') continue
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [order('t', [{ command: 'echo 1.4.3', output: '1.4.4' }])],
          })
          continue
        }
        said.push(m)
        if (m.type === 'differs') {
          // A batch already on its way: nothing of it runs.
          await o.send(from, { type: 'batch', n: 2, root, realRoot: root, tasks: [order('u')] })
          await o.send(from, { type: 'refused', reason: m.reason! })
        }
      }
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(
      said.filter((m) => ['start', 'ran', 'end', 'fault', 'differs'].includes(m.type)),
    ).toEqual([
      expect.objectContaining({
        type: 'differs',
        task: 't',
        reason:
          '`echo 1.4.3` answers "1.4.3" on this worker, "1.4.4" on the run\'s machine, whose answer its key holds',
      }),
    ])
    expect([code, err]).toEqual([1, expect.stringContaining('refused: `echo 1.4.3` answers')])
    expect(existsSync(path.join(root, 'runs.txt'))).toBe(false)
  } finally {
    await served.stop()
  }
})

// A warm run ended before it took the workers started by hand for it: each
// exited 0 and said nothing, so the terminals read as if nothing happened.
it('a worker started by hand that the run ends before taking says so', async () => {
  const root = await tmp()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, 'worker-child.ts'), served.url, R, root],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NO_COLOR: '1' } },
    )
    let joined = false
    for (let i = 0; i < 100 && !joined; i++)
      for (const { from, body } of flat(await o.poll()))
        if (from === 'relay' && (body as { type: string }).type === 'joined') joined = true
    expect(joined).toBe(true)
    await o.leave()
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect([code, err]).toEqual([
      0,
      expect.stringContaining(`run ${R} ended before it took this worker: nothing was left for it`),
    ])
  } finally {
    await served.stop()
  }
})

it('gives failed worker starts three more workers, then fails the run', async () => {
  const served = servedRelay()
  const url = served.url
  try {
    const freed: string[] = []
    const o = new Orchestrator({
      me: await join(url, R, 'orchestrator', null, undefined),
      root: '/ws',
      tree: 'aaa',
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
      lost: (id) => {
        freed.push(id)
        // As dte() does: the freed place starts the next worker.
        o.spawned(`small#${freed.length + 1}`, { size: 'small', cpu: 1, memory: 1 })
      },
    })
    o.spawned('small#1', { size: 'small', cpu: 1, memory: 1 })
    for (let i = 1; i <= 4; i++) o.failed(`small#${i}`, 'install exited 1: ECONNRESET')
    const run = o.execute({ taskId: 'p#t' } as Parameters<typeof o.execute>[0])
    expect([freed, await run.catch((e: Error) => e.message)]).toEqual([
      ['small#1', 'small#2', 'small#3'],
      'no worker could start: small#4 install exited 1: ECONNRESET',
    ])
    await o.close()
  } finally {
    await served.stop()
  }
})

// small#4's join timed out on the relay and its job's end never reached
// the run: it counted as starting for good, and main's run sat 18 min
// (ee3fc6e, 2026-10-23). With no join deadline (2026-10-23: "no
// timeouts at all"), a job that ends, a success too, is what says so.
it('starts another for a worker whose job ended before it joined, a success too', async () => {
  const served = servedRelay()
  try {
    const freed: string[] = []
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root: '/ws',
      tree: 'aaa',
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
      lost: (id) => freed.push(id),
    })
    o.spawned('small#1', { size: 'small', cpu: 1, memory: 1 })
    await Bun.sleep(50)
    expect(freed).toEqual([])
    o.failed('small#1', 'job success')
    expect(freed).toEqual(['small#1'])
    await o.close()
  } finally {
    await served.stop()
  }
})

// A worker asked and not joined is never given up, however late (2026-11-19):
// given up and asked again, GitHub queued both and later handed over the
// extra runners only for them to be told to exit. Before, one not joined
// within twice its size's first join was cancelled (main db1702f: three
// smalls queued 60 s were given up, joined later and sent away).
it('never gives up a worker that has not joined, however late it joins', async () => {
  const cancelled: string[] = []
  const lost: string[] = []
  const h = await harness(new Map([node('t1')]), undefined, 60_000, undefined, undefined, {
    cancel: (ids) => cancelled.push(...ids),
    lost: (id) => lost.push(id),
    warmUp: () => 1,
  })
  try {
    h.o.spawned('worker#1', { size: 'small', cpu: 1, memory: 1 })
    h.o.spawned('worker#2', { size: 'small', cpu: 1, memory: 1 })
    await h.worker(1, 'worker#1')
    // Past twice the size's first join and its 1 ms warm-up many times over.
    await Bun.sleep(400)
    const late = await h.worker(1, 'worker#2')
    const first = (await late.poll()).map((m) => m.body as { type: string; name?: string })
    expect(first[0]).toMatchObject({ type: 'welcome', name: 'worker#2' })
    expect([cancelled, lost]).toEqual([[], []])
  } finally {
    await h.stop()
  }
})

// A worker that left on its orchestrator's silence joins again under the
// id the run started it as: it is taken, a worker as any other, not turned
// away as one the run already had (main 612c755, 2026-11-19).
it('takes a worker it started again after it left', async () => {
  const h = await harness(new Map([node('t1')]), undefined, 60_000)
  try {
    h.o.spawned('mac#1', { size: 'mac', cpu: 1, memory: 1 })
    const first = await h.worker(1, 'mac#1')
    expect((await first.poll())[0]?.body).toMatchObject({ type: 'welcome', name: 'mac#1' })
    await first.leave()
    const again = await h.worker(1, 'mac#1')
    const body = (await again.poll())[0]?.body as { type: string; name: string }
    expect(body.type).toBe('welcome')
    expect(body.name).not.toBe('mac#1')
  } finally {
    await h.stop()
  }
})

/** A cache by key, in memory: what workers saved, and each restore asked. */
function fakeArtifacts() {
  const saved = new Map<string, CapturedChunk[]>()
  const restored: string[] = []
  const shared: string[] = []
  const artifacts: TaskArtifacts = {
    async save() {},
    async restore(key, task) {
      restored.push(key)
      const log = saved.get(key) ?? null
      if (log !== null) await task.before?.()
      return log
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

/** Sleeps, and how long the test took past them: a busy machine's pauses, which a time the run measured holds too. */
function stopwatch(): { sleep: (ms: number) => Promise<void>; over: () => number } {
  const from = performance.now()
  let slept = 0
  return {
    sleep: async (ms) => {
      slept += ms
      await Bun.sleep(ms)
    },
    over: () => performance.now() - from - slept,
  }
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
    memories?: Map<string, number>
    serverMemory?: (id: string) => number
    placeOf?: (n: TaskNode) => string | undefined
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
        platform: (n) => more.placeOf?.(n) ?? n.platform ?? more.home ?? '',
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

it('a worker reads the cache as the run does, and is lent its remotes’ access again before it ends', async () => {
  const h = await harness(new Map())
  try {
    h.cache.facts = {
      refs: ['refs/heads/feat', 'refs/heads/main'],
      lent: { '@vzn/vx-migrate': 't1' },
      expiresAt: Date.now() + 4 * 60_000 + 300,
    }
    const a = await h.worker(2)
    const got: unknown[] = []
    for (let i = 0; i < 20 && got.length < 2; i++) {
      got.push(...(await a.poll()).map((m) => m.body))
      if (got.length === 1)
        h.cache.facts = { refs: ['refs/heads/feat'], lent: { '@vzn/vx-migrate': 't2' } }
    }
    expect(got).toEqual([
      {
        type: 'welcome',
        name: 'worker#1',
        cache: {
          refs: ['refs/heads/feat', 'refs/heads/main'],
          lent: { '@vzn/vx-migrate': 't1' },
          expiresAt: expect.any(Number),
        },
      },
      { type: 'cache', cache: { refs: ['refs/heads/feat'], lent: { '@vzn/vx-migrate': 't2' } } },
    ])
  } finally {
    await h.stop()
  }
})

// Core's lend lends nothing for a remote whose lend threw (a CI OIDC 5xx):
// the run sent that to its workers, which lost the remote while its token
// still held, and, as that token ended no relend came, for the rest of the run.
it('a relend that lends a remote nothing keeps the token it lent before', async () => {
  const h = await harness(new Map())
  try {
    h.cache.facts = {
      refs: ['refs/heads/main'],
      lent: { '@vzn/vx-cache': 't1' },
      expiresAt: Date.now() + 4 * 60_000 + 200,
    }
    const a = await h.worker(2)
    const got: { type: string; cache?: { lent: Record<string, string> } }[] = []
    const until = Date.now() + 1200
    while (Date.now() < until) {
      got.push(
        ...(await Promise.race([a.poll(), Bun.sleep(until - Date.now()).then(() => [])])).map(
          (m) => m.body as (typeof got)[number],
        ),
      )
      if (got.length === 1) h.cache.facts = { refs: ['refs/heads/main'], lent: {} }
    }
    expect(got[0]?.type).toBe('welcome')
    for (const m of got) expect(m.cache?.lent).toEqual({ '@vzn/vx-cache': 't1' })
  } finally {
    await h.stop()
  }
})

it('a lent token already ended is not lent again at once, in a loop', async () => {
  const h = await harness(new Map())
  try {
    let asked = 0
    // Each ask lends a token that ends as it is lent.
    Object.defineProperty(h.cache, 'facts', {
      get: () => (
        asked++,
        { refs: ['refs/heads/main'], lent: { '@vzn/vx-cache': 't' }, expiresAt: Date.now() }
      ),
    })
    const a = await h.worker(2)
    await a.poll()
    await Bun.sleep(200)
    // Unfloored: 176 asks in 200 ms, each sent to every worker.
    expect(asked).toBe(1)
  } finally {
    await h.stop()
  }
})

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

// Each pump walked every queued task's upstreams and asked every worker of
// each: 2000 queued down one chain spent 4 million walks a pump (2026-10-25).
it('pumps a long queue in time that does not grow with its upstreams', async () => {
  const ids = Array.from({ length: 2000 }, (_, i) => `t${i}`)
  // The worker shares this process's event loop, which 2000 hand-overs hold
  // for seconds on a loaded machine: at the 2 s default, three lost beats
  // read as "the orchestrator went silent" (2026-11-24).
  const h = await harness(
    new Map(ids.map((id, i) => node(id, i === 0 ? [] : [`t${i - 1}`]))),
    undefined,
    60_000,
  )
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    for (const id of ids) void h.o.execute(h.req(id))
    expect((await a.batches()).flat()).toHaveLength(1)
    const pump = (): void => (h.o as unknown as { pump(): void }).pump()
    // The quickest of 20: the sum counted the compiler warming up and the
    // hand-overs' garbage, 1057 ms of 1000 on a loaded worker (2026-12-24).
    let quickest = Infinity
    for (let i = 0; i < 20; i++) {
      const start = process.cpuUsage()
      pump()
      const { user, system } = process.cpuUsage(start)
      quickest = Math.min(quickest, (user + system) / 1000)
    }
    expect(quickest).toBeLessThan(50)
  } finally {
    await h.stop()
  }
})

// Core withdraws a task the executor holds for a machine (`running` answers
// `null`) when `--fail-fast` trips. One still sharing its dependencies
// answered `undefined`, so it was kept, and sent once they were shared
// (2026-11-06).
it('holds a task for a machine from the moment core hands it over, and a stop then sends it nowhere', async () => {
  let shared: () => void = () => {}
  const h = await harness(
    new Map([
      [
        'up',
        {
          id: 'up',
          deps: [],
          projectDir: '/ws',
          config: { exec: { command: 'x' }, cache: true, outputs: { files: ['out/**'] } },
        } as unknown as TaskNode,
      ],
      node('t', ['up']),
    ]),
    undefined,
    undefined,
    (id) => `k-${id}`,
  )
  try {
    h.store.artifacts.share = () => new Promise((resolve) => (shared = () => resolve(true)))
    await h.worker(1)
    const stop = new AbortController()
    const run = h.o.execute({ ...h.req('t'), signal: stop.signal })
    expect(h.o.where('t')).toBeNull()
    stop.abort()
    shared()
    expect([(await run).exitCode, h.o.where('t')]).toEqual([130, undefined])
  } finally {
    await h.stop()
  }
})

// `vx run build`, then `vx run test`, where the policy writes no remote: the
// build is a hit no worker can read, and every test failed (12-22).
it('names a hit by the key it went up under where the policy writes no remote', async () => {
  const h = await harness(
    new Map([
      [
        'up',
        {
          id: 'up',
          deps: [],
          projectDir: '/ws',
          config: { exec: { command: 'x' }, cache: true, outputs: { files: ['out/**'] } },
        } as unknown as TaskNode,
      ],
      node('t', ['up']),
    ]),
    undefined,
    undefined,
    (id) => `k-${id}`,
  )
  try {
    const sent: [string, string][] = []
    h.store.artifacts.share = async () => false
    h.store.artifacts.shareAs = async (key, as) => (sent.push([key, as]), true)
    const a = await h.worker(1)
    void h.o.execute(h.req('t'))
    await a.batches()
    const key = (a.orders[0]!.deps[0] as DepOrder).key
    expect(sent).toEqual([['k-up', key]])
    expect(key).toMatch(/^[0-9a-f]{16}$/)
  } finally {
    await h.stop()
  }
})

it('sends a hit shared under the run’s key again under a new one when a worker could not read it', async () => {
  const up = {
    id: 'up',
    deps: [],
    projectDir: '/ws',
    config: { exec: { command: 'x' }, cache: true, outputs: { files: ['out/**'] } },
  } as unknown as TaskNode
  const h = await harness(
    new Map([['up', up], node('t', ['up'])]),
    undefined,
    undefined,
    (id) => `k-${id}`,
  )
  try {
    const sent: [string, string][] = []
    h.store.artifacts.share = async () => false
    h.store.artifacts.resend = async () => false
    h.store.artifacts.shareAs = async (key, as) => (
      key === 'k-up' && sent.push([key, as]),
      key === 'k-up'
    )
    const a = await h.worker(1)
    void h.o.execute(h.req('t'))
    await a.batches()
    const first = (a.orders[0]!.deps[0] as DepOrder).key
    await a.finish('t', a.orders[0]!.runKey, { exitCode: 1, durationMs: 0, unread: [first] })
    await a.batches()
    const again = (a.orders[1]!.deps[0] as DepOrder).key
    expect(again).not.toBe(first)
    expect(sent).toEqual([
      ['k-up', first],
      ['k-up', again],
    ])
  } finally {
    await h.stop()
  }
})

// Six tasks passed and the run failed, one line each, with no word that no
// remote cache was declared (12-22).
it('says a run has no remote cache before any worker joins, once', async () => {
  const said: string[] = []
  const h = await harness(
    new Map([node('t1'), node('t2')]),
    undefined,
    undefined,
    undefined,
    undefined,
    { warn: (m) => said.push(m) },
  )
  try {
    h.cache.facts = { refs: [], lent: {}, remote: false }
    for (const id of ['t1', 't2']) void h.o.execute(h.req(id))
    await Bun.sleep(20)
    expect(said.filter((m) => m.includes('no remote cache'))).toEqual([
      '[vx] this run has no remote cache, and workers hand files back only through one: declare a cache plugin, such as vxCache(), in .vx/workspace.ts',
    ])
  } finally {
    await h.stop()
  }
})

// M (2026-12-08): "you should use my definitions, and then during the first
// run, as you know, after the startup, what's the use by the system, you can
// adjust that. Either add or remove more". A small declared 3 on a 4-core
// machine takes 3 shards; once it measures 0.25 spent besides them, a fourth.
it("gives a worker its declared cores, then its machine's less what it measures besides", async () => {
  const ids = ['t1', 't2', 't3', 't4']
  const h = await harness(new Map(ids.map((id) => node(id))))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 3, memory: 100 })
    const a = await h.worker(4, 'small#1')
    await Bun.sleep(50)
    for (const id of ids) void h.o.execute(h.req(id))
    expect(await a.batches()).toEqual([['t1', 't2', 't3']])
    await a.say({
      type: 'report',
      running: ['t1', 't2', 't3'],
      batch: 1,
      load: { cpu: 3.25, memory: 0, tasks: 3 },
    })
    expect(await a.batches()).toEqual([['t4']])
  } finally {
    await h.stop()
  }
})

// The other way: declared all 4 of its cores, a small whose machine measures
// 2 spent besides its 2 tasks is given 2, and a third waits for room.
it('takes cores off a worker whose machine measures more spent besides than declared', async () => {
  const ids = ['t1', 't2', 't3']
  const h = await harness(new Map(ids.map((id) => node(id))))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 4, memory: 100 })
    const a = await h.worker(4, 'small#1')
    await Bun.sleep(50)
    for (const id of ids.slice(0, 2)) void h.o.execute(h.req(id))
    expect(await a.batches()).toEqual([['t1', 't2']])
    for (let i = 0; i < 12; i++)
      await a.say({
        type: 'report',
        running: ['t1', 't2'],
        batch: 1,
        load: { cpu: 4, memory: 0, tasks: 2 },
      })
    await Bun.sleep(50)
    void h.o.execute(h.req('t3'))
    expect(await Promise.race([a.batches(), Bun.sleep(1000).then(() => 'none')])).toBe('none')
  } finally {
    await h.stop()
  }
})

// Main 2975e38: a Mac's frame as a task ended read 2.9 of 3 cores busy,
// that task and its save among them, and held the next task for the next
// frame, up to 30 s on.
it('places on a worker by its booking once a task ends: the load it reported counted that task', async () => {
  const h = await harness(new Map([node('t1'), node('t2'), node('t3')]))
  try {
    const a = await h.worker(2)
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    void h.o.execute(h.req('t2'))
    expect(await a.batches()).toEqual([['t1', 't2']])
    await a.say({ type: 'report', running: ['t1', 't2'], batch: 1, load: { cpu: 2, memory: 0 } })
    void h.o.execute(h.req('t3'))
    await Bun.sleep(50)
    expect(h.o.where('t3')).toBeNull()
    await a.say({ type: 'ran', task: 't1', load: { cpu: 2, memory: 0 } })
    expect(await a.batches()).toEqual([['t3']])
  } finally {
    await h.stop()
  }
})

// Main, 2026-10-23: workers read booked 4.2 of 4 cores, each task held
// until its outputs saved: booked is from its start to its command's end.
it('books a worker the cores of a task from its start to its command’s end', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  const a = await h.worker(2)
  await Bun.sleep(50)
  for (const id of ['t1', 't2']) void h.o.execute(h.req(id))
  expect(await a.batches()).toEqual([['t1', 't2']])
  await a.say({ type: 'ran', task: 't1' })
  await a.say({ type: 'ran', task: 't2' })
  await Bun.sleep(300)
  await h.stop()
  const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
  // A bound, not 0.0: the relay's time between begin and ran is booked,
  // and a slow CI runner read 0.1 (2026-10-24). Held to its save, t1 is
  // booked over the sleep, past half.
  const booked = Number(/booked avg ([\d.]+)/.exec(rows.join('\n'))?.[1])
  expect(booked).toBeLessThan(0.3)
})

// A local() run's job summary read online 324ms, idle 35ms, booked 1.6 for
// a worker its footer read online 0.4s, idle 0.1s, booked 1.4: the summary
// took the figures before teardown, the footer after.
it('the job summary and the footer read one snapshot of each worker', async () => {
  const h = await harness(new Map([node('t1')]))
  const a = await h.worker(2)
  await Bun.sleep(50)
  void h.o.execute(h.req('t1'))
  expect(await a.batches()).toEqual([['t1']])
  await a.say({ type: 'ran', task: 't1' })
  await Bun.sleep(50)
  // As the job summary asks: the figures it is sent are the ones kept.
  const [m] = h.o.machines(true)
  await Bun.sleep(300)
  await h.stop()
  expect(h.o.machines()).toEqual([m!])
  const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
  const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`
  expect(rows.find((r) => r.includes('online '))).toContain(
    `online ${s(m!.onlineMs)} · busy ${s(m!.busyMs)} · idle ${s(m!.onlineMs - m!.busyMs)}`,
  )
  expect(rows.find((r) => r.includes('booked avg'))).toContain(
    `booked avg ${m!.bookedAvg!.toFixed(1)}`,
  )
})

it('says each worker’s machine busy average from the loads it sent', async () => {
  const h = await harness(new Map([node('t1')]))
  const a = await h.worker(4)
  await Bun.sleep(50)
  void h.o.execute(h.req('t1'))
  expect(await a.batches()).toEqual([['t1']])
  // Its last frame's average, not the run's of its samples: a worker that
  // sent 3 frames, each as a task started, read 0.6 of 2.0 used (#4313).
  await a.say({ type: 'report', running: ['t1'], batch: 1, load: { cpu: 0.2, memory: 0, avg: 1 } })
  await a.say({ type: 'ran', task: 't1', load: { cpu: 0.2, memory: 0, avg: 3 } })
  await Bun.sleep(50)
  await h.stop()
  const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
  expect(rows.find((r) => r.includes('used avg'))).toContain('· machine avg 3.0 ·')
})

// 2026-11-07: utilization read the tasks' CPU alone, 54% of machines 85%
// busy, and could not say whether a run had room left.
it('says cpu utilization from the machine, not from its tasks alone', async () => {
  const h = await harness(new Map([node('t1')]))
  const a = await h.worker(4)
  void h.o.execute(h.req('t1'))
  expect(await a.batches()).toEqual([['t1']])
  await Bun.sleep(20)
  await a.say({ type: 'ran', task: 't1', load: { cpu: 3, memory: 0, avg: 3, self: 0.2 } })
  await a.finish('t1')
  await Bun.sleep(50)
  await h.stop()
  const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
  const worker = rows.find((r) => r.trim().startsWith('cpu utilization'))
  expect(worker).toContain('cpu utilization machine 75% · tasks 0% · worker 5%')
  expect(rows.find((r) => r.includes('total'))).toContain(
    'cpu utilization machine 75% · tasks 0% · worker 5%',
  )
})

// 2026-11-11: "Allocated cpu but not used counts as used": the run held
// each worker's cores from its ask to its leave, idle or not.
it('counts the CPU each worker held, idle and cancelled ones too', async () => {
  const h = await harness(new Map([node('t1')]))
  h.o.asked(2, 1, 1, 70_000, [])
  const t0 = performance.now()
  h.o.spawned('small#1', { size: 'small', cpu: 2, memory: 4e9 })
  h.o.spawned('big#1', { size: 'big', cpu: 8, memory: 4e9 })
  const t1 = performance.now()
  await h.worker(2, 'small#1')
  await Bun.sleep(40)
  const t2 = performance.now()
  h.o.release(['big#1'])
  const t3 = performance.now()
  await Bun.sleep(40)
  const t4 = performance.now()
  await h.stop()
  const t5 = performance.now()
  const held = h.o.heldMs()
  expect(held).toBeGreaterThanOrEqual(2 * (t4 - t1) + 8 * (t2 - t1))
  expect(held).toBeLessThanOrEqual(2 * (t5 - t0) + 8 * (t3 - t0))
  const rows = h.o
    .footer(
      undefined,
      () => 98_240,
      undefined,
      undefined,
      () => 125_000,
    )
    .map(([, line]) => ui.inline(line, { enabled: false }))
  expect(rows.find((r) => r.startsWith('perfect'))).toMatch(
    /^perfect +98\.2s: its longest chain as long as it took, no task waiting for a worker, holding 2\.1 core-min at least$/,
  )
  expect(rows.find((r) => r.startsWith('total'))).toMatch(/ · held \d+\.\d core-s$/)
})

it('says no worker started once a run that needed none is over', async () => {
  const h = await harness(new Map([node('t1')]))
  expect(h.o.footer()).toEqual([])
  await h.stop()
  expect(h.o.footer().map(([k, line]) => [k, ui.inline(line, { enabled: false })])).toEqual([
    ['workers', 'none started: no task needed one'],
  ])
})

// A task waited on a worker that never joined, and Ctrl-C ended the run:
// the footer said no task needed one (2026-11-06).
it('says a task waited on a worker that never joined, once the run is over', async () => {
  const h = await harness(new Map([node('t1')]))
  void h.o.execute(h.req('t1'))
  await Bun.sleep(50)
  await h.stop()
  expect(h.o.footer().map(([k, line]) => [k, ui.inline(line, { enabled: false })])).toEqual([
    ['workers', 'none joined: a task waited on one'],
  ])
})

// A run with no adapter and no worker yet sat silent on a pipe, and its
// live footer said `4 workers` (this machine's pool) (2026-11-23).
it('says once, as a status line, that it waits for a worker to join, and counts none joined', async () => {
  const said: string[] = []
  const warned: string[] = []
  const h = await harness(new Map([node('t1')]), undefined, undefined, undefined, undefined, {
    status: (m) => said.push(m),
    warn: (m) => warned.push(m),
  })
  try {
    void h.o.execute(h.req('t1'))
    await Bun.sleep(50)
    expect(h.o.footer().map(([k, line]) => [k, ui.inline(line, { enabled: false })])).toEqual([
      ['workers', '0 joined · waiting for a worker to join the relay'],
    ])
    expect(said).toEqual([])
    await Bun.sleep(1_500)
    expect(said).toEqual([`[vx] waiting for a worker to join run ${R} on the relay…`])
    expect(warned).toEqual([])
  } finally {
    await h.stop()
  }
})

// A worker on another tree was refused while a task waited: only the
// worker heard why, and the footer said none joined (2026-11-07).
it('says a worker it refused, as it refuses and once the run is over', async () => {
  const said: string[] = []
  const h = await harness(new Map([node('t1')]), undefined, undefined, undefined, undefined, {
    warn: (m) => said.push(m),
  })
  void h.o.execute(h.req('t1'))
  const w = await join(
    h.served.url,
    R,
    'worker',
    { v: 1, cores: 1, memory: 1, tree: 'x', id: 'ci#1' },
    undefined,
  )
  let got: unknown[] = []
  for (let i = 0; i < 20 && got.length === 0; i++) got = await w.poll()
  expect(said).toEqual(['[vx] dte: refused worker ci#1: checked out tree x, the run is on c'])
  await h.stop()
  expect(h.o.footer().map(([k, line]) => [k, ui.inline(line, { enabled: false })])).toEqual([
    ['workers', 'none joined: 1 refused (checked out tree x, the run is on c)'],
  ])
})

// The relay died mid-run: the run failed, and the footer read the worker
// that had run its tasks as `not joined  the run ended first` (2026-11-06).
it('says a worker the run lost with its relay was lost, with what it ran', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.finish('t1')
    await t1
    const t2 = h.o.execute(h.req('t2'))
    expect(await a.batches()).toEqual([['t2']])
    await h.served.stop()
    expect(await t2.catch((e: Error) => e.message)).toStartWith('the relay is unreachable')
    await h.o.close()
    const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows[0]).toMatch(/ lost +1 done · t1$/)
  } finally {
    await h.stop()
  }
}, 30_000)

it('says a worker that never joined did not, once the run is over', async () => {
  const h = await harness(new Map([node('t1')]))
  h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 1 })
  const row = () =>
    h.o
      .footer()
      .map(([, line]) => ui.inline(line, { enabled: false }))
      .find((r) => r.includes('small#1'))
  expect(row()).toContain('starting')
  await h.stop()
  expect(row()).toContain('not joined  the run ended first')
})

// 2026-12-07: `--profile`'s anonymous graph (profile.jsonl) holds the sizes on
// offer and every worker asked, joined or on its own, by no name.
it('reports its sizes and workers for the run graph', async () => {
  const h = await harness(new Map([node('t1')]), undefined, 60_000)
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 1 })
    h.o.spawned('small#2', { size: 'small', cpu: 1, memory: 1 })
    const a = await h.worker(1, 'small#1')
    await h.worker(1)
    const done = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.finish('t1')
    await done
    const sizes = [
      { name: 'big', max: 2, cpu: 8, memory: 32e9, platform: 'darwin-arm64' },
      { name: 'small', max: 3, cpu: 1, memory: 1 },
    ]
    const g = h.o.graph(
      sizes,
      (s) =>
        s === 'small' ? { startupMs: 31_000, joinSpreadMs: 400, pace: 1.2, paceSpread: 0.1 } : {},
      new Map([['t1', { platform: 'linux-x64', histServersMs: 900 }]]),
      'linux-x64',
    )
    expect(g.max).toBe(5)
    expect(
      g.sizes.map((s) => [
        s.cores,
        s.memoryBytes,
        s.max,
        s.platform,
        s.startupHistMs,
        s.joinSpreadMs,
        s.pace,
        s.paceSpread,
      ]),
    ).toEqual([
      [8, 32e9, 2, 'darwin-arm64', null, null, null, null],
      [1, 1, 3, 'linux-x64', 31_000, 400, 1.2, 0.1],
    ])
    const t1 = g.tasks['t1']!
    expect([t1.platform, t1.worker, t1.histServersMs]).toEqual(['linux-x64', 0, 900])
    expect(t1.restoreMs).toBeGreaterThanOrEqual(0)
    expect(t1.saveMs).toBeGreaterThanOrEqual(0)
    expect(g.sizes[0]!.startupRealMs).toBeNull()
    expect(g.sizes[1]!.startupRealMs).toBeGreaterThanOrEqual(0)
    expect(
      g.workers.map((w) => [w.size, w.askedAt === null, w.joinedAt === null, w.lostAt]),
    ).toEqual([
      [1, false, false, null],
      [1, false, true, null],
      [null, true, false, null],
    ])
    expect(JSON.stringify(g)).not.toContain('small')
  } finally {
    await h.stop()
  }
})

it('a size with no max leaves the run graph uncapped; a worker back keeps its ask', async () => {
  const h = await harness(new Map([node('t1')]), undefined, 60_000)
  try {
    h.o.spawned('mac#1', { size: 'mac', cpu: 1, memory: 1 })
    const first = await h.worker(1, 'mac#1')
    await first.poll()
    await first.leave()
    await h.worker(1, 'mac#1')
    const g = h.o.graph(
      [{ name: 'mac', max: Infinity, cpu: 1, memory: 1 }],
      () => ({}),
      new Map(),
      'darwin-arm64',
    )
    expect(g.max).toBeNull()
    expect(g.sizes[0]!.max).toBeNull()
    expect(g.workers.map((w) => [w.size, w.askedAt === null, w.joinedAt === null])).toEqual([
      [0, false, false],
      [0, true, false],
    ])
  } finally {
    await h.stop()
  }
})

// 2026-10-23: "a generated Chrome profile with all workers and tasks
// they executed in time so you could debug better".
it('profiles the run: each worker’s tasks on their own lanes, the run’s waits and restores', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  const a = await h.worker(2)
  await Bun.sleep(50)
  const done = ['t1', 't2'].map((id) => h.o.execute(h.req(id)))
  expect(await a.batches()).toEqual([['t1', 't2']])
  await a.say({
    type: 'report',
    running: ['t1', 't2'],
    batch: 1,
    load: { cpu: 1.5, memory: 0, tasks: 1.2 },
  })
  // What the planner was given, whole: scripts/fixture.ts replays the run from it.
  const input = {
    tasks: [
      { id: 'p#build', ms: 33_240, cores: 2.16, memory: 3.14e9 },
      { id: 'p#new', cores: 1, memory: 0 },
    ],
    warmUps: { mac: 16_900 },
  }
  h.o.planning(input)
  await Bun.sleep(20)
  await a.say({ type: 'ran', task: 't1' })
  await Bun.sleep(20)
  await a.finish('t1')
  // Where its worker says its time after the command went: a save of 5 s
  // read as one stretch named neither the check, the save nor the upload.
  await a.finish('t2', undefined, undefined, { spent: { check: 120, save: 340, upload: 4500 } })
  await Promise.all(done)
  await h.stop()
  const ev = h.o.profile() as unknown as {
    ph: string
    name: string
    cat?: string
    pid: number
    tid: number
    args?: { name?: string; checkMs?: number; saveMs?: number; uploadMs?: number }
  }[]
  const t2 = ev.find((e) => e.ph === 'X' && e.cat === 'task' && e.name === 't2')!.args!
  expect([t2.checkMs, t2.saveMs, t2.uploadMs]).toEqual([120, 340, 4500])
  const pidOf = (name: string) =>
    ev.find((e) => e.ph === 'M' && e.name === 'process_name' && e.args?.name === name)?.pid
  const w = pidOf('worker#1')
  expect(pidOf('orchestrator')).toBe(1)
  expect(w).toBe(2)
  // Both at once on the worker: one row each.
  const tasks = ev.filter(
    (e) => e.ph === 'X' && e.cat === 'task' && e.pid === w && e.name.startsWith('t'),
  )
  expect(Object.fromEntries(tasks.map((e) => [e.name, e.tid]))).toEqual({ t1: 1, t2: 2 })
  for (const part of ['sent', 'restore deps', 'command', 'save'])
    expect(ev.some((e) => e.ph === 'X' && e.pid === w && e.name === part)).toBe(true)
  const run = ev.filter((e) => e.ph === 'X' && e.pid === 1)
  expect(
    run
      .filter((e) => e.cat === 'queue')
      .map((e) => e.name)
      .sort(),
  ).toEqual(['t1', 't2'])
  expect(
    run
      .filter((e) => e.cat === 'restore')
      .map((e) => e.name)
      .sort(),
  ).toEqual(['t1', 't2'])
  expect(ev.some((e) => e.ph === 'i' && e.pid === w && e.name === 'stopped')).toBe(true)
  expect(ev.some((e) => e.ph === 'C' && e.pid === w && e.name === 'cores')).toBe(true)
  // What its machine had busy, its tasks' or not: what a full Mac queued on.
  expect(
    ev
      .filter((e) => e.ph === 'C' && e.pid === w && e.name === 'machine')
      .map((e) => e.args as unknown),
  ).toContainEqual({ busy: 1.5, tasks: 1.2 })
  const plan = ev.find((e) => e.ph === 'i' && e.pid === 1 && e.name === 'plan') as
    | { args: { tasks: number; input: string } }
    | undefined
  expect(plan?.args.tasks).toBe(2)
  expect(JSON.parse(plan!.args.input)).toEqual(input)
})

// Main, 2026-10-23: vx-docs#build (41 s, then its test) got ready 3 s in,
// behind 46 shards ready at once, and began 47 s in: the run's end.
it('places the queued task the most of the run waits on first, not the first asked', async () => {
  const ids = ['t1', 's1', 's2', 's3', 'build']
  const tail = (id: string) => (id === 'build' ? 45_000 : 35_000)
  const h = await harness(new Map(ids.map((id) => node(id))), undefined, undefined, undefined, tail)
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    for (const id of ids) void h.o.execute(h.req(id))
    expect(await a.batches()).toEqual([['build']])
    await a.finish('build')
    expect(await a.batches()).toEqual([['t1']])
  } finally {
    await h.stop()
  }
})

// Main 1c91c9d, 2026-11-07: the roots joined the queue before the default
// branch's timings landed, each ranked as an unknown task; shards ready
// later ranked by history and went first, and test.wire (73 s) began 129 s in.
it('ranks the waiting again when history lands, not as they joined', async () => {
  let learned = false
  const tail = (id: string) =>
    !learned ? 30_000 : id === 'wire' ? 73_000 : id.startsWith('s') ? 40_000 : 30_000
  const ids = ['t1', 'wire', 's1', 's2']
  const h = await harness(new Map(ids.map((id) => node(id))), undefined, undefined, undefined, tail)
  try {
    void h.o.execute(h.req('t1'))
    void h.o.execute(h.req('wire'))
    await Bun.sleep(20)
    learned = true
    h.o.rerank()
    void h.o.execute(h.req('s1'))
    void h.o.execute(h.req('s2'))
    await Bun.sleep(20)
    const a = await h.worker(1)
    expect(await a.batches()).toEqual([['wire']])
  } finally {
    await h.stop()
  }
})

// 2026-10-21: check.bun, ahead of 8 shards, sat in a busy worker's
// queue as its prefetch while workers that joined later stood idle. None
// waits in a worker's queue now: it waits here for the first that is free.
it('a task no worker fits waits here, and goes to the first one free', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    for (const id of ['t1', 't2']) void h.o.execute(h.req(id))
    expect(await a.batches()).toEqual([['t1']])
    const b = await h.worker(1)
    expect(await b.batches()).toEqual([['t2']])
  } finally {
    await h.stop()
  }
})

// 2026-10-23: "If workers joined and nothing is queued anymore orch
// should ... close them": one started and not needed is cancelled, and
// told to exit should it join anyway.
it('a worker cancelled before it joined is told to exit when it joins, and never counted', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 100 })
    // Another size: small#1's join, a few ms here, would give it up first.
    h.o.spawned('small#2', { size: 'big', cpu: 1, memory: 100 })
    await h.worker(1, 'small#1')
    await Bun.sleep(50)
    expect(h.o.release(['small#2'])).toEqual(['small#2'])
    const b = await h.worker(1, 'small#2')
    expect(await b.types()).toEqual(['exit'])
    h.o.failed('small#2', 'job cancelled')
    expect(h.o.machines().map((m) => m.name)).toEqual(['small#1'])
  } finally {
    await h.stop()
  }
})

// Let go before it joined, but its adapter could not stop it (github():
// its job had a runner): told to exit, small#3 left two tasks waiting on
// a core (2026-10-29). Kept, it counts as starting again and takes what
// waits when it joins. One that already joined and was told to exit is
// gone, and stays so.
it('a worker let go that its adapter left running is taken when it joins', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 100 })
    h.o.spawned('small#2', { size: 'big', cpu: 1, memory: 100 })
    h.o.spawned('small#3', { size: 'big', cpu: 1, memory: 100 })
    const a = await h.worker(1, 'small#1')
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    void h.o.execute(h.req('t2'))
    expect(h.o.release(['small#2', 'small#3'])).toEqual(['small#2', 'small#3'])
    const c = await h.worker(1, 'small#3')
    expect(await c.types()).toEqual(['exit'])
    expect(h.o.leftRunning(['small#2', 'small#3'])).toEqual(['small#2'])
    // Not let go again: it joins and takes what waits.
    expect(h.o.release(['small#2'])).toEqual([])
    const b = await h.worker(1, 'small#2')
    expect(await b.batches()).toEqual([['t2']])
  } finally {
    await h.stop()
  }
})

// exec.platforms (2026-10-23): a task core placed on a platform goes
// only to a worker of it, and a worker whose size says another is refused.
it('a task on a platform goes only to a worker of it', async () => {
  const h = await harness(new Map([node('t1', [], 'darwin-arm64')]))
  try {
    await h.worker(4, undefined, 'linux-x64')
    const b = await h.worker(4, undefined, 'darwin-arm64')
    await Bun.sleep(50)
    void h.o.execute({ ...h.req('t1'), platform: 'darwin-arm64' })
    expect(await b.batches()).toEqual([['t1']])
  } finally {
    await h.stop()
  }
})

// exec.worker (2026-11-07): with several worker types, a worker's type
// rides its platform, so a Playwright task goes only to the Ubuntu one.
it('a task of a worker type goes only to a worker of it on the same platform', async () => {
  const h = await harness(
    new Map([node('t1', [], 'ubuntu:linux-x64')]),
    undefined,
    undefined,
    undefined,
    undefined,
    {
      joinedPlace: (size, platform) =>
        size === undefined ? platform : `${size.slice(0, size.indexOf('.'))}:${platform}`,
    },
  )
  try {
    const declared = (type: string) => ({
      size: `${type}.small`,
      cpu: 4,
      memory: 100,
      platform: 'linux-x64',
      place: `${type}:linux-x64`,
    })
    h.o.spawned('alpine.small#1', declared('alpine'))
    h.o.spawned('ubuntu.small#1', declared('ubuntu'))
    await h.worker(4, 'alpine.small#1', 'linux-x64')
    const ubuntu = await h.worker(4, 'ubuntu.small#1', 'linux-x64')
    await Bun.sleep(50)
    void h.o.execute({ ...h.req('t1'), platform: 'ubuntu:linux-x64' })
    expect(await ubuntu.batches()).toEqual([['t1']])
  } finally {
    await h.stop()
  }
})

it('a task naming no platform goes only to a worker of the run’s home platform', async () => {
  const h = await harness(new Map([node('t1')]), undefined, undefined, undefined, undefined, {
    home: 'linux-x64',
  })
  try {
    await h.worker(4, undefined, 'darwin-arm64')
    const linux = await h.worker(4, undefined, 'linux-x64')
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    expect(await linux.batches()).toEqual([['t1']])
  } finally {
    await h.stop()
  }
})

it('dte() refuses a worker type with no machines, or a key it does not take', () => {
  const adapter = { spawn() {} }
  expect(refusal(() => dte({ workers: { ubuntu: { machines: {} } }, adapter }))).toContain(
    'dte() option "workers.ubuntu.machines" must be machines by name',
  )
  expect(refusal(() => dte({ workers: { ubuntu: { machine: {} } as never }, adapter }))).toContain(
    'dte() option "workers.ubuntu" has unknown option "machine"',
  )
  expect(
    refusal(() =>
      dte({ workers: { ubuntu: { machines: { x64: { cpu: 0, memory: '1GB' } } } }, adapter }),
    ),
  ).toContain('workers.ubuntu.machines.x64.cpu')
})

it('a run’s home platform is this machine’s only beside another it can start', () => {
  const size = (platform: Platform, max = 1) => ({
    name: platform,
    max,
    cpu: 1,
    memory: 1,
    platform,
  })
  expect(homeOf([size('linux-x64'), size('darwin-arm64')], 'linux-x64')).toBe('linux-x64')
  expect(homeOf([size('linux-x64')], 'linux-x64')).toBeUndefined()
  // None of this machine's: the first size's, or no worker is asked for and the run waits for good.
  expect(homeOf([size('darwin-arm64'), size('linux-arm64')], 'linux-x64')).toBe('darwin-arm64')
  expect(homeOf([size('linux-x64', 0), size('darwin-arm64')], 'linux-x64')).toBe('darwin-arm64')
})

it('a worker whose machine is not its size’s platform is refused', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    h.o.spawned('mac#1', { size: 'mac', cpu: 4, memory: 100, platform: 'darwin-arm64' })
    const a = await h.worker(4, 'mac#1', 'linux-x64')
    const got: unknown[] = []
    for (let i = 0; i < 10 && got.length === 0; i++)
      got.push(
        ...(await a.poll())
          .map((m) => m.body)
          .filter((b) => (b as { type: string }).type === 'refused'),
      )
    expect(got).toEqual([
      { type: 'refused', reason: 'runs on linux-x64, and its size mac says darwin-arm64' },
    ])
  } finally {
    await h.stop()
  }
})

it('an idle worker that faulted is let go', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    const b = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'fault', task: 't1', reason: 'ENOSPC' })
    expect(await b.batches()).toEqual([['t1']])
    h.o.release([])
    expect(await a.bodies()).toEqual([{ type: 'exit' }])
  } finally {
    await h.stop()
  }
})

// A worker's fault was said only in its own log: with workers started by
// hand, the run then waited for another, saying only that (2026-12-19).
it('a worker’s fault is said on the run’s side', async () => {
  const said: string[] = []
  const h = await harness(new Map([node('t1')]), undefined, undefined, undefined, undefined, {
    warn: (m) => said.push(m),
  })
  try {
    const a = await h.worker(1)
    void h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'fault', task: 't1', reason: 'EACCES: permission denied, rm dist/x' })
    for (let i = 0; i < 40 && said.length === 0; i++) await Bun.sleep(25)
    expect(said).toContain(
      '[vx] dte: worker#1 could not run t1: EACCES: permission denied, rm dist/x',
    )
  } finally {
    await h.stop()
  }
})

// A worker that faulted a task, or dropped one it began, failed the run at
// once when it was the only one, its sizes allowing more: a lost worker was
// replaced, as the plan asked again before the run counted who is left.
for (const how of ['fault', 'report'] as const)
  it(`the only worker ${how === 'fault' ? 'faulting a task' : 'dropping a task it began'} is replaced when its size allows another`, async () => {
    const asked: string[] = []
    let o: Orchestrator | undefined
    const h = await harness(new Map([node('t1')]), undefined, 400, undefined, () => 1000, {
      sizes: [{ name: 'small', max: 2, cores: 1, memory: 100, platform: '', warmUpMs: 10 }],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, { size, cpu: 1, memory: 100 })
        asked.push(id)
        return id
      },
    })
    o = h.o
    try {
      const t1 = h.o.execute(h.req('t1'))
      for (let i = 0; i < 40 && asked.length === 0; i++) await Bun.sleep(25)
      const a = await h.worker(1, 'small#1')
      expect(await a.batches()).toEqual([['t1']])
      await a.say(
        how === 'fault'
          ? { type: 'fault', task: 't1', reason: 'ENOSPC' }
          : { type: 'report', running: [], batch: 1, load: { cpu: 0, memory: 0 } },
      )
      for (let i = 0; i < 40 && asked.length === 1; i++) await Bun.sleep(25)
      expect(asked).toEqual(['small#1', 'small#2'])
      const b = await h.worker(1, 'small#2')
      expect(await b.batches()).toEqual([['t1']])
      await b.finish('t1')
      expect((await t1).exitCode).toBe(0)
    } finally {
      await h.stop()
    }
  })

// A worker holding an uncached task's files stayed for them until the run
// ended, though no task to come read them: main's small#3 sat idle 232 s
// after test.bun.examples, which nothing follows (2026-11-30).
// A group after it reads nothing; a likely hit after it may yet miss and read them.
// A group also waiting on a running task kept main's mac#2 idle 137 s after its
// last task (canary.sandbox.cold-build, under `canary` and `main`).
for (const [after, goes] of [
  ['nothing', true],
  ['a group', true],
  ['a group still waiting on a running task', true],
  ['groups ending late', true],
  ['a likely hit', false],
] as const)
  it(`lets go a worker whose kept files no task to come reads: ${after} after it`, async () => {
    const asked: string[] = []
    let o: Orchestrator | undefined
    const group = [
      'g',
      {
        id: 'g',
        deps: after === 'a group' ? ['u'] : ['u', 'long'],
        projectDir: '/ws',
        config: {},
      },
    ] as unknown as readonly [string, TaskNode]
    const h = await harness(
      new Map([
        node('u'),
        node('long'),
        ...(after === 'groups ending late'
          ? ([
              ['canary', { id: 'canary', deps: ['u'], projectDir: '/ws', config: {} }],
              ['deploy', { id: 'deploy', deps: ['long'], projectDir: '/ws', config: {} }],
              ['main', { id: 'main', deps: ['canary', 'deploy'], projectDir: '/ws', config: {} }],
            ] as unknown as [string, TaskNode][])
          : after.startsWith('a group')
            ? [group]
            : after === 'a likely hit'
              ? [node('v', ['u'])]
              : []),
      ]),
      undefined,
      400,
      undefined,
      (id) => (id === 'long' ? 60_000 : 30_000),
      {
        sizes: [{ name: 'small', max: 2, cores: 1, memory: 100, platform: '', warmUpMs: 10 }],
        spawn: (size) => {
          const id = `${size}#${asked.length + 1}`
          o!.spawned(id, { size, cpu: 1, memory: 100 })
          asked.push(id)
          return id
        },
        expected: new Set(['u', 'long']),
      },
    )
    o = h.o
    try {
      const u = h.o.execute(h.req('u'))
      void h.o.execute(h.req('long'))
      for (let i = 0; i < 40 && asked.length < 1; i++) await Bun.sleep(25)
      const a = await h.worker(1, 'small#1')
      // Started by the CI with the run's, as an adapter adopts it.
      h.o.spawned('small#2', { size: 'small', cpu: 1, memory: 100 })
      const b = await h.worker(1, 'small#2')
      const got = [...(await a.batches()), ...(await b.batches())].flat().sort()
      expect(got).toEqual(['long', 'u'])
      const on = a.orders.some((x) => x.task === 'u') ? a : b
      await on.finish('u')
      expect((await u).exitCode).toBe(0)
      if (goes) expect(await on.types()).toContain('exit')
      else expect(await on.types()).not.toContain('exit')
    } finally {
      await h.stop()
    }
  })

// A task that failed or was stopped hands over none of its dependants, yet
// the plan still counted them and asked a worker for them, which joined to
// nothing (a Ctrl-C asked one as the run stopped). The worker t3 needs to hold
// the line is asked at the start (M, 2026-12-06: "you can do upfront if you
// already know you need"); none is asked once t1 ends.
for (const how of ['fails', 'is stopped'] as const)
  it(`asks no worker for the dependants of a task that ${how}`, async () => {
    const asked: string[] = []
    let o: Orchestrator | undefined
    const nodes = new Map([node('t1'), node('t2', ['t1']), node('t3')])
    const h = await harness(nodes, undefined, 400, undefined, () => 1000, {
      sizes: [{ name: 'small', max: 3, cores: 1, memory: 100, platform: '', warmUpMs: 10 }],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, { size, cpu: 1, memory: 100 })
        asked.push(id)
        return id
      },
    })
    o = h.o
    try {
      const stop = new AbortController()
      const t1 = h.o.execute({ ...h.req('t1'), signal: stop.signal })
      void h.o.execute(h.req('t3'))
      for (let i = 0; i < 40 && asked.length === 0; i++) await Bun.sleep(25)
      const a = await h.worker(1, 'small#1')
      expect(await a.batches()).toEqual([['t1']])
      const before = [...asked]
      if (how === 'is stopped') stop.abort()
      await a.finish('t1', 'k-t1', { exitCode: how === 'fails' ? 1 : 143, durationMs: 5 })
      expect((await t1).exitCode).not.toBe(0)
      expect(await a.batches()).toEqual([['t3']])
      await Bun.sleep(100)
      expect(asked).toEqual(before)
    } finally {
      await h.stop()
    }
  })

// A worker lost while a batch of several parts went out: a later part's
// number was set on a task already sent again to another worker, so that
// worker's report no longer showed the task gone, and it waited on it.
it('a task sent again while its lost worker’s batch goes out keeps its new worker’s batch', async () => {
  let held: Promise<void> | undefined
  let slow = ''
  const h = await harness(
    new Map([node('t0'), node('t1'), node('t2')]),
    undefined,
    400,
    undefined,
    undefined,
    {
      sending: async (to, body) => {
        if (to === slow && (body as { n?: number }).n === 2) await held
      },
    },
  )
  try {
    const a = await h.worker(2)
    slow = a.id
    await Bun.sleep(50)
    void h.o.execute(h.req('t0'))
    expect(await a.batches()).toEqual([['t0']])
    await a.finish('t0')
    await Bun.sleep(50)
    let release = () => {}
    held = new Promise((r) => (release = r))
    // Two orders past one frame: two parts, a's batches 2 and 3, the first held.
    const big = { BIG: 'x'.repeat(300 * 1024) }
    for (const id of ['t1', 't2']) void h.o.execute({ ...h.req(id), env: big })
    await Bun.sleep(100)
    h.o.failed('worker#1', 'exited 137')
    const b = await h.worker(2)
    expect([...(await b.batches()), ...(await b.batches())]).toEqual([['t1'], ['t2']])
    release()
    await Bun.sleep(100)
    // b read both of its batches and runs t1 alone: t2 goes back at once.
    await b.say({ type: 'report', running: ['t1'], batch: 2, load: { cpu: 0, memory: 0 } })
    for (let i = 0; i < 20 && h.o.where('t2') !== null; i++) await Bun.sleep(25)
    expect(h.o.where('t2')).toBeNull()
  } finally {
    await h.stop()
  }
})

// Growth, 2026-10-21: four local() workers of 1 core on a 4-core host each
// reported the host and took 4 tasks plus a prefetch, 16 wide on 4 cores.
// Its load is its host's, so the run counts what it booked.
it('a worker of a declared size is sent work for that size, not its machine', async () => {
  const h = await harness(new Map([node('t1'), node('t2'), node('t3')]))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 100 })
    const a = await h.worker(4, 'small#1')
    await Bun.sleep(50)
    for (const id of ['t1', 't2', 't3']) void h.o.execute(h.req(id))
    // 1 core: one at a time.
    expect(await a.batches()).toEqual([['t1']])
  } finally {
    await h.stop()
  }
})

// 2026-10-21: 16 rows said running while 4 workers ran 4 of them; and
// a worker's cores and memory belong to the final summary only. A worker
// runs what it is sent at once (2026-11-03: "accepting order means it's
// running"): a task sent runs there, one not sent waits.
it('a task sent to a worker runs there, one not sent waits; the live rows leave out its machine', async () => {
  const h = await harness(new Map([node('t1'), node('t2'), node('t3'), node('t4')]))
  try {
    const a = await h.worker(2)
    await Bun.sleep(50)
    for (const id of ['t1', 't2', 't3', 't4']) void h.o.execute(h.req(id))
    expect(await a.batches()).toEqual([['t1', 't2']])
    for (let i = 0; i < 40 && h.o.where('t1') === null; i++) await Bun.sleep(25)
    expect(['t1', 't2', 't3', 't4'].map((t) => h.o.where(t))).toEqual([
      'worker#1',
      'worker#1',
      null,
      null,
    ])
    expect(h.o.where('other')).toBeUndefined()
    const live = JSON.stringify(h.o.footer())
    expect(live).toContain('2 running')
    expect(live).not.toMatch(/\dc\//)
  } finally {
    await h.stop()
  }
})

// Its job ending after it left (a success: adapters report every end now)
// counted it as a start that failed, and could start another.
it('a worker that left is not failed or replaced when its job then ends', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    h.o.release([a.id])
    expect(await a.types()).toContain('exit')
    h.o.failed('worker#1', 'job success')
    expect(h.o.machines().map((m) => [m.name, m.status])).toEqual([['worker#1', 'ok']])
  } finally {
    await h.stop()
  }
})

// A Ctrl-C's worker read `0` tasks on the job summary: the one the stop
// killed was in no count the summary is given.
it("a worker's report counts the task the stop killed as aborted", async () => {
  const h = await harness(new Map([node('t1'), node('t2'), node('t3')]))
  try {
    const w = await h.worker(4)
    await Bun.sleep(50)
    const runs = ['t1', 't2', 't3'].map((id) => h.o.execute(h.req(id)))
    await w.batches()
    await w.finish('t1')
    await w.finish('t2', 'k-t2', { exitCode: 2, durationMs: 1 })
    await w.finish('t3', 'k-t3', { exitCode: 130, signal: 'SIGTERM', durationMs: 1 })
    await Promise.allSettled(runs)
    const [m] = h.o.machines()
    expect([m!.done, m!.failed, m!.aborted]).toEqual([1, 1, 1])
  } finally {
    await h.stop()
  }
})

// Its span read 1.7 s for a 0.4 s task behind a worker's warm-up, queued
// 1 ms: the wait for a worker is the task's queue time.
it('says how long a task waited for a worker to join', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const at = performance.now()
    const run = h.o.execute(h.req('t1'))
    await Bun.sleep(300)
    const w = await h.worker(1)
    await w.batches()
    const sent = performance.now() - at
    await w.finish('t1')
    const r = await run
    expect(r.queuedMs).toBeGreaterThanOrEqual(300)
    expect(r.queuedMs).toBeLessThanOrEqual(Math.ceil(sent))
  } finally {
    await h.stop()
  }
})

// 2026-10-23: "we need the ideal time possible taking into account actual run numbers".
it('the perfect end is the longest chain of what each task took', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    expect(h.o.perfectMs(() => [])).toBeUndefined()
    const w = await h.worker(4)
    await Bun.sleep(50)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await w.batches()
    const done = { exitCode: 0, durationMs: 200, cpuMs: 200 }
    await w.finish('t1', 'k-t1', done)
    await w.finish('t2', 'k-t2', { ...done, durationMs: 400, cpuMs: 400 })
    await Promise.all(runs)
    // Side by side the longer ends it; one after the other, both.
    expect(h.o.perfectMs(() => [])).toBe(400)
    expect(h.o.perfectMs((id) => (id === 't2' ? ['t1'] : []))).toBe(600)
  } finally {
    await h.stop()
  }
})

// The ideal was a replay on the sizes' workers under the run's own
// placing rule, and main's run ended before it (170.5 s against 181.8 s).
// It is the floor: no task waits for room.
it('the perfect end is a floor no run beats: no task in it waits for room', async () => {
  const ids = ['t1', 't2', 't3', 't4']
  const h = await harness(new Map(ids.map((id) => node(id))))
  try {
    const w = await h.worker(4)
    await Bun.sleep(50)
    const runs = ids.map((id) => h.o.execute(h.req(id)))
    await w.batches()
    for (const id of ids)
      await w.finish(id, `k-${id}`, { exitCode: 0, durationMs: 400, cpuMs: 100 })
    await Promise.all(runs)
    // Four on a worker with room for two: a replay there read 800.
    const perfect = h.o.perfectMs(() => [])!
    expect(perfect).toBe(400)
    // 2026-11-18: "we shoud have a ideal time with current configuration
    // not perfect". Ideal: the four's 1,600 core-ms on the one 2-core
    // worker its size allows, from that worker's warm-up.
    const size = (max: number, cpu: number) => [{ name: 'small', max, cpu, memory: 16e9 }]
    expect(h.o.idealMs(() => [], size(1, 2))! - perfect).toBeGreaterThanOrEqual(400)
    // CONTROL: sizes with room for all four end it at its perfect end.
    expect(h.o.idealMs(() => [], size(4, 4))).toBe(perfect)
    expect(h.o.idealMs(() => [], [])).toBe(perfect)
  } finally {
    await h.stop()
  }
})

// 2026-11-05: "what would be the optimal number and spec of workers for
// the simulated run, and what would be optimal numbers based on provided
// specification".
it('advises the workers that would have run it best, from the same replay', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const sizes = [{ name: 'small', max: 2, cpu: 4, memory: 1e10 }]
    expect(h.o.advice(() => [], sizes)).toEqual([])
    const w = await h.worker(4)
    await Bun.sleep(50)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await w.batches()
    const done = { exitCode: 0, durationMs: 200, cpuMs: 200 }
    await w.finish('t1', 'k-t1', done)
    await w.finish('t2', 'k-t2', done)
    await Promise.all(runs)
    // Two one-core tasks: one small takes both; of any cores, the least is two.
    const advice = h.o.advice(() => [], sizes, WHOLE)
    expect(advice.map((a) => [a.of, a.workers])).toEqual([
      ['declared', [{ count: 1, cores: 4, memoryBytes: 1e10, size: 'small' }]],
      ['any', [{ count: 1, cores: 2, memoryBytes: 5e9 }]],
    ])
    // Both end as the ideal does: every worker the sizes allow ends it no sooner.
    expect(advice.map((a) => a.endMs)).toEqual([200, 200])
  } finally {
    await h.stop()
  }
})

// Cut by its time budget, the advice is no number at all: a fleet cut short
// read as no better fleet, and `any` named the cheapest of those that
// finished as if exact. Saying so was a line of the footer nobody can use.
it('gives no advice when its replays ran out of time, and works it out once', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const sizes = [{ name: 'small', max: 2, cpu: 4, memory: 1e10 }]
    h.o.asked(1, 2, 2, 400, [])
    const w = await h.worker(4)
    await Bun.sleep(50)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await w.batches()
    const done = { exitCode: 0, durationMs: 200, cpuMs: 200 }
    await w.finish('t1', 'k-t1', done)
    await w.finish('t2', 'k-t2', done)
    await Promise.all(runs)
    await h.stop()
    expect(h.o.advice(() => [], sizes, 0)).toEqual([])
    const rows = h.o
      .footer(undefined, undefined, () => h.o.advice(() => [], sizes, 0))
      .map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows.filter((r) => /(best|more|any|not worked out)/.test(r))).toEqual([])
    // The summary asked first: the footer plays nothing again, however long it may take.
    expect(h.o.advice(() => [], sizes)).toEqual([])
  } finally {
    await h.stop()
  }
})

// Workers that joined on their own, none asked for: the footer hid its
// ideal, perfect and advice, kept for a run that asked (2026-11-24). The
// workers that joined stand for the sizes: one 1-core worker ends two
// 1-core tasks no sooner than one after the other.
it('works out ideal, perfect and advice from the workers that joined unasked', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const w = await h.worker(1)
    await Bun.sleep(50)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await w.batches()
    const done = { exitCode: 0, durationMs: 200, cpuMs: 200 }
    await w.finish('t1', 'k-t1', done)
    await w.finish('t2', 'k-t2', done)
    await Promise.all(runs)
    await h.stop()
    const perfect = h.o.perfectMs(() => [])!
    expect(h.o.idealMs(() => [], [])! - perfect).toBeGreaterThanOrEqual(200)
    const rows = h.o
      .footer(
        () => h.o.idealMs(() => [], []),
        () => h.o.perfectMs(() => []),
        () => h.o.advice(() => [], [], WHOLE),
      )
      .map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows.map((r) => /^(\w+) /.exec(r)?.[1]).filter((k) => k !== undefined)).toEqual(
      expect.arrayContaining(['ideal', 'perfect', 'best']),
    )
  } finally {
    await h.stop()
  }
})

// No task ran to its end on a worker: nothing to replay, and the footer says so
// rather than leave the rows out.
it('says ideal is not worked out when no task on a worker ran to its end', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    await h.worker(1)
    await Bun.sleep(50)
    await h.stop()
    const rows = h.o
      .footer(
        () => h.o.idealMs(() => [], []),
        () => h.o.perfectMs(() => []),
        () => h.o.advice(() => [], [], WHOLE),
      )
      .map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows.filter((r) => r.startsWith('ideal'))).toEqual([
      'ideal     not worked out: no task on a worker ran to its end',
    ])
  } finally {
    await h.stop()
  }
})

// A task stopped on its worker ran there: "no task ran on a worker" was
// false. A stopped task is no replay's length, so the footer says that.
it('names a task stopped on its worker as not run to its end', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const w = await h.worker(1)
    await Bun.sleep(50)
    const stop = new AbortController()
    const t1 = h.o.execute({ ...h.req('t1'), signal: stop.signal })
    expect(await w.batches()).toEqual([['t1']])
    stop.abort()
    await w.finish('t1', 'k-t1', { exitCode: 143, durationMs: 5 })
    await t1
    await h.stop()
    const rows = h.o
      .footer(
        () => h.o.idealMs(() => [], []),
        () => h.o.perfectMs(() => []),
      )
      .map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows.filter((r) => r.startsWith('ideal'))).toEqual([
      'ideal     not worked out: no task on a worker ran to its end',
    ])
  } finally {
    await h.stop()
  }
})

// 2026-11-20: advice's eight replays took 15 s of one core on a
// 200-task run once the uncapped fleets planned again; played side by
// side they must say what one thread says.
it('advises the same from replays played side by side', () => {
  const tasks: PlanTask[] = Array.from({ length: 24 }, (_, i) => ({
    id: `t${i}`,
    ms: 1000 + 137 * i,
    cores: 1 + (i % 3),
    memory: 1e9,
    deps: i < 4 ? [] : [`t${i % 4}`],
    platform: i % 5 === 0 ? 'darwin-arm64' : 'linux-x64',
  }))
  const sizes: Size[] = [
    { name: 'small', max: 3, cpu: 4, memory: 16e9, platform: 'linux-x64' },
    { name: 'mac', max: 1, cpu: 2, memory: 7e9, platform: 'darwin-arm64' },
  ]
  const warm = (): number => 500
  const one = advise(tasks, sizes, warm)
  expect(one.more).toBeDefined()
  expect(one.any).toBeDefined()
  expect(advise(tasks, sizes, warm, playAside(tasks, warm))).toEqual(one)
})

// A 1,000-project run (2,000 tasks) printed every task and then never
// exited: the footer's replays grow faster than the run, and held its end
// for good (12 min, killed). Past its deadline a replay ends as one that
// cannot finish: the advice it would give is left out.
it('advises nothing past its deadline, rather than hold the run’s end', () => {
  const tasks: PlanTask[] = Array.from({ length: 24 }, (_, i) => ({
    id: `t${i}`,
    ms: 1000 + 137 * i,
    cores: 1,
    memory: 1e9,
    deps: i < 4 ? [] : [`t${i % 4}`],
    platform: 'linux-x64',
  }))
  const sizes: Size[] = [{ name: 'small', max: 3, cpu: 4, memory: 16e9, platform: 'linux-x64' }]
  const warm = (): number => 500
  expect(advise(tasks, sizes, warm, playAside(tasks, warm)).declared).toBeDefined()
  expect(advise(tasks, sizes, warm, playAside(tasks, warm, Date.now() - 1))).toEqual({
    declared: undefined,
    more: undefined,
    any: undefined,
  })
})

// Main 5c2463f: the least held read 14.9 core-min, its tasks and one
// warm-up, where ending by the ideal took 4 smalls and a Mac, each warming
// up: 26 at least. As many workers as end the work by then, each warmed.
it('counts the warm-up of each worker the ideal end needs in the least held', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `t${i + 1}`)
  const h = await harness(new Map(ids.map((id) => node(id))))
  try {
    const sizes = [{ name: 'small', max: 9, cpu: 4, memory: 1e10 }]
    h.o.spawned('small#1', { size: 'small', cpu: 4, memory: 1e10 })
    await Bun.sleep(40)
    const w = await h.worker(4, 'small#1')
    await Bun.sleep(50)
    const runs = ids.map((id) => h.o.execute(h.req(id)))
    await w.batches()
    for (const id of ids)
      await w.finish(id, `k-${id}`, { exitCode: 0, durationMs: 400, cpuMs: 400 })
    await Promise.all(runs)
    // Eight one-core tasks of 400 ms: 3200 core-ms, 1600 a small by an end a warm-up and 400 ms on.
    const loose = h.o.leastHeldMs(() => [], sizes, 1e9)! - 3200
    expect(loose).toBeGreaterThan(4 * 30)
    const tight = h.o.leastHeldMs(() => [], sizes, loose / 4 + 400)! - 3200
    expect(tight).toBeCloseTo(2 * loose)
  } finally {
    await h.stop()
  }
})

// Main 6a7224f: ideal 127.8 s above real 111.0 s. Mac shards ran five
// side by side at a 0.22 share; the replay kept their crowded length and
// booked the cores they would use free, so it ran them one at a time.
// PR #5036's CI: ideal 799 ms. The orchestrator marks a task begun once
// its batch's send resolves, which can be after its worker began it: it
// saw 399.5 ms of a 400 ms task on 400 ms of CPU, 1.001 cores each, and
// the two no longer fit side by side on their 2 cores. No sleep here: the
// orchestrator sees each for ~0 ms of the 400 ms its worker timed.
it('replays a crowded task with the cores it used, never above the real run', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const w = await h.worker(2)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await w.batches()
    const crowded = { exitCode: 0, durationMs: 400, cpuMs: 400, cpuShare: 0.5 }
    await w.finish('t1', 'k-t1', crowded)
    await w.finish('t2', 'k-t2', crowded)
    await Promise.all(runs)
    expect(h.o.finished(() => undefined).map((t) => t.took)).toEqual([400, 400])
    expect(h.o.perfectMs(() => [])).toBe(400)
  } finally {
    await h.stop()
  }
})

// 2026-11-11: main 547694b ended 70 s past its ideal, and the summary
// did not say why: four workers joined ~100 s after their ask.
it('names what kept the run from its ideal: a worker joining late, then no room on it', async () => {
  const clock = stopwatch()
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    // The footer's plan rows, the ideal's among them, follow an ask.
    h.o.asked(1, 2, 2, 1_000, [])
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await clock.sleep(300)
    // One core: t2 waits for t1's.
    const w = await h.worker(1)
    await w.batches()
    await clock.sleep(300)
    await w.finish('t1', 'k-t1', { exitCode: 0, durationMs: 300, cpuMs: 300 })
    await w.batches()
    await w.finish('t2', 'k-t2', { exitCode: 0, durationMs: 10, cpuMs: 10 })
    await Promise.all(runs)
    const over = clock.over()
    const d = h.o.driftOf(() => [])!
    expect([
      d.joining >= 250 && d.joining < 450 + over,
      d.room >= 250 && d.room < 450 + over,
    ]).toEqual([true, true])
    await h.stop()
    const rows = h.o
      .footer(
        () => 10,
        () => 10,
        undefined,
        () => h.o.driftOf(() => []),
      )
      .map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows.filter((r) => r.startsWith('drift'))).toEqual([
      expect.stringMatching(
        /^drift +\+\d+\.\ds past ideal, \+\d+\.\ds past perfect: workers joining \d\.\ds · waiting for room \d\.\ds( · sending inputs \d+\.\ds)?( · after the last task \d+\.\ds)?$/,
      ),
    ])
  } finally {
    await h.stop()
  }
})

// Main 7fc6691 (2026-11-13): three CI runs at once, six of its workers
// queued 58-216 s at GitHub, and the run ended 109 s past its ideal as
// `workers joining 0.2s · waiting for room 231.6s`: its last task's own
// worker had joined on time. The room it waited for was the late ones'.
it('names a wait for room as joining while a worker asked for is still to join', async () => {
  const clock = stopwatch()
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const small = { size: 'small', cpu: 1, memory: 1e10 }
    h.o.asked(2, 2, 2, 1_000, [])
    h.o.spawned('small#1', small)
    h.o.spawned('small#2', small)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    // One core: t2 waits for t1's, small#2 never joining.
    const w = await h.worker(1, 'small#1')
    await w.batches()
    await clock.sleep(300)
    await w.finish('t1', 'k-t1', { exitCode: 0, durationMs: 300, cpuMs: 300 })
    await w.batches()
    await w.finish('t2', 'k-t2', { exitCode: 0, durationMs: 10, cpuMs: 10 })
    await Promise.all(runs)
    const over = clock.over()
    const d = h.o.driftOf(() => [])!
    expect([d.joining >= 250 && d.joining < 450 + over, d.room < 50 + over]).toEqual([true, true])
  } finally {
    await h.stop()
  }
})

// Main f04866b: 6.0 s past its ideal, 4.4 s of it between a task's end on
// its worker and the run handing over its dependant, and no part said so.
it("names the time a dependency's files took to come home", async () => {
  const clock = stopwatch()
  const h = await harness(new Map([node('t1'), node('t2', ['t1'])]))
  try {
    h.o.asked(1, 2, 2, 1_000, [])
    const w = await h.worker(2)
    const first = h.o.execute(h.req('t1'))
    await w.batches()
    await w.finish('t1', 'k-t1', { exitCode: 0, durationMs: 10, cpuMs: 10 })
    await first
    // As long as t1's files took to come to this machine.
    await clock.sleep(300)
    const second = h.o.execute(h.req('t2'))
    await w.batches()
    await w.finish('t2', 'k-t2', { exitCode: 0, durationMs: 10, cpuMs: 10 })
    await second
    const depsOf = (id: string) => (id === 't2' ? ['t1'] : [])
    const over = clock.over()
    const d = h.o.driftOf(depsOf)!
    expect(d.home >= 250 && d.home < 450 + over).toBe(true)
    await h.stop()
    const rows = h.o
      .footer(
        () => 10,
        () => 10,
        undefined,
        () => h.o.driftOf(depsOf),
      )
      .map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows.filter((r) => r.startsWith('drift'))).toEqual([
      expect.stringMatching(/past perfect: files coming home \d\.\ds/),
    ])
  } finally {
    await h.stop()
  }
})

// CI run 50791473575: its last task failed at 318 s and passed again, and the footer read "files coming home 293.2s".
it("names a retried task's failed attempts, not files coming home", async () => {
  const clock = stopwatch()
  const h = await harness(new Map([node('t')]))
  try {
    h.o.asked(1, 1, 1, 1_000, [])
    const w = await h.worker(2)
    const first = h.o.execute(h.req('t'))
    await w.batches()
    await clock.sleep(300)
    await w.finish('t', 'k-t', { exitCode: 1, durationMs: 300 })
    await first
    // Core hands it over again, a job of its own.
    const again = h.o.execute(h.req('t'))
    await w.batches()
    await w.finish('t', 'k-t', { exitCode: 0, durationMs: 1 })
    await again
    const over = clock.over()
    const d = h.o.driftOf(() => [])!
    expect(d.failed >= 250 && d.failed < 500 + over).toBe(true)
    expect(d.home).toBe(0)
  } finally {
    await h.stop()
  }
})

// The wait for the first attempt's worker read as failed attempts: only the
// last attempt's own wait was split.
it("names a late worker before a retried task's first attempt as joining", async () => {
  const clock = stopwatch()
  const h = await harness(new Map([node('t')]))
  try {
    h.o.asked(1, 1, 1, 1_000, [])
    const first = h.o.execute(h.req('t'))
    await clock.sleep(600)
    const w = await h.worker(2)
    await w.batches()
    await clock.sleep(100)
    await w.finish('t', 'k-t', { exitCode: 1, durationMs: 100 })
    await first
    const again = h.o.execute(h.req('t'))
    await w.batches()
    await w.finish('t', 'k-t', { exitCode: 0, durationMs: 1 })
    await again
    const over = clock.over()
    const d = h.o.driftOf(() => [])!
    expect(d.joining).toBeGreaterThanOrEqual(550)
    expect(d.failed >= 90 && d.failed < 400 + over).toBe(true)
  } finally {
    await h.stop()
  }
})

// 92 of 687 of this repository's runs ended before the ideal "no run could beat": it counted 2 declared cores where the
// machine gave its tasks 4.
it("counts its ideal on the cores the run's workers had", async () => {
  const ids = ['t1', 't2', 't3', 't4']
  const h = await harness(new Map(ids.map((id) => node(id))))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 2, memory: 100 })
    const a = await h.worker(4, 'small#1')
    const runs = ids.map((id) => h.o.execute(h.req(id)))
    await a.batches()
    await a.say({
      type: 'report',
      running: ['t1', 't2'],
      batch: 1,
      load: { cpu: 2, memory: 0, tasks: 2 },
    })
    await a.batches()
    for (const id of ids) await a.finish(id, `k-${id}`, { exitCode: 0, durationMs: 400 })
    await Promise.all(runs)
    // On the 2 declared, two at a time: 400 ms later.
    const small = [{ name: 'small', max: 1, cpu: 2, memory: 16e9 }]
    expect(h.o.idealMs(() => [], small)! - h.o.perfectMs(() => [])!).toBeLessThan(300)
    // What to declare is said in the cores declared.
    expect(h.o.advice(() => [], small, WHOLE)[0]!.workers).toMatchObject([{ count: 1, cores: 2 }])
  } finally {
    await h.stop()
  }
})

// Main 643d38d: docs#build.live's worker left, the deploy had it made
// again in 18 s, and the footer read "files coming home 118.8s": the
// second run took the task's place in the timeline, so the time from its
// dependencies' end to that second ask counted as their files coming.
it('names the time a dependant waited on a dependency made again', async () => {
  const clock = stopwatch()
  const h = await harness(new Map([node('d'), node('g'), node('x'), node('y'), node('u', ['g'])]))
  const done = { exitCode: 0, durationMs: 10, cpuMs: 10 }
  try {
    h.o.asked(1, 5, 5, 1_000, [])
    const a = await h.worker(1, 'a')
    for (const id of ['d', 'g']) {
      const ran = h.o.execute(h.req(id))
      await a.batches()
      await a.finish(id, runKey(R, id), done)
      await ran
    }
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    const y = h.o.execute(h.req('y'))
    expect(await b.batches()).toEqual([['y']])
    // As long as the run's other work took before the dependant was ready.
    await clock.sleep(400)
    await b.finish('y', runKey(R, 'y'), done)
    await y
    const u = h.o.execute(h.req('u'))
    expect(await b.batches()).toEqual([['g']])
    await clock.sleep(300)
    await b.finish('g', runKey(R, 'g', 1), done)
    expect(await b.batches()).toEqual([['u']])
    await b.finish('u', runKey(R, 'u'), done)
    await u
    // The run's graph past the files read: g came after d, and u waited on y too.
    const deps: Record<string, string[]> = { g: ['d'], u: ['g', 'y'] }
    const over = clock.over()
    const d = h.o.driftOf((id) => deps[id] ?? [])!
    expect(d.again >= 250 && d.again < 500 + over).toBe(true)
    // Not the 400 ms from d's end to g's second ask.
    expect(d.home).toBeLessThan(150 + over)
  } finally {
    await h.stop()
  }
})

// 2026-10-21: a worker the run's end stopped still read `online`, and
// a size's machines were a `!` line apart from its workers.
it('the final summary says how each worker ended, its size and machine under it', async () => {
  const h = await harness(new Map([node('t1')]))
  const small = { size: 'small', cpu: 2, memory: 4e9 }
  h.o.probed(3, 1)
  h.o.probed(9, 9)
  h.o.asked(2, 3, 1, 70_000, ['p#a', 'p#b'])
  h.o.spawned('small#1', small)
  h.o.spawned('big#1', { size: 'big', cpu: 4, memory: 4e9 })
  const a = await h.worker(2, 'small#1')
  const b = await h.worker(4, 'big#1')
  const c = await h.worker(1)
  await Bun.sleep(50)
  await c.leave()
  for (let i = 0; i < 40 && !JSON.stringify(h.o.footer()).includes('lost'); i++) await Bun.sleep(25)
  h.o.release([b.id])
  expect(await b.types()).toContain('exit')
  await h.stop()
  const rows = h.o
    .footer(
      () => 120_500,
      () => 98_240,
    )
    .map(([, line]) => ui.inline(line, { enabled: false }))
  const at = (label: string) => rows.findIndex((r) => r.startsWith(label + ' '))
  expect(rows[at('worker#1')]).toMatch(/^worker#1 +lost/)
  expect(rows[at('small#1')]).toMatch(/^small#1 +stopped/)
  expect(rows[at('small#1') + 1]).toMatch(/^ +declared 2c\/4G · actual 2c\/0G$/)
  expect(rows[at('big#1')]).toMatch(/^big#1 +left/)
  expect(rows.some((r) => r.trimStart().startsWith('!'))).toBe(false)
  expect(rows.filter((r) => /^\S+ +online/.test(r))).toEqual([])
  // What the cache probe left to run, the first answer only: why the asks counted what they did.
  expect(rows.filter((r) => r.startsWith('probe'))).toEqual([
    expect.stringMatching(/^probe +at 0\.\ds: 3 tasks left to run, 1 known miss$/),
  ])
  // When the run asked for workers, for which work, and when its plan ended: why it had as many as it did.
  expect(rows.filter((r) => r.startsWith('asked'))).toEqual([
    expect.stringMatching(/^asked +2 at 0\.\ds for 3 tasks \(1 measured\), estimate 70\.0s$/),
  ])
  // Every log carries how close the run came, beside core's time row
  // (2026-10-23): to the best its sizes allow, and with no cap (2026-11-18).
  expect(rows.filter((r) => /^(ideal|perfect) /.test(r))).toEqual([
    expect.stringMatching(
      /^ideal +120\.5s: the best the workers it may start allow, its longest chain or each platform's work on all their cores$/,
    ),
    expect.stringMatching(
      /^perfect +98\.2s: its longest chain as long as it took, no task waiting for a worker$/,
    ),
  ])
  // Main 68b851d: 41 of 119 unmeasured, each a whole worker, and the
  // summary said only how many (2026-10-23).
  expect(rows.filter((r) => r.startsWith('unmeasured'))).toEqual(['unmeasured  p#a, p#b'])
  // Tasks that reported no memory read `memory peak 0 B`.
  expect(rows.filter((r) => r.includes('memory peak'))).toEqual([])
  // A few hundred bytes read `0 KB`.
  expect(rows.filter((r) => r.includes(' 0 KB'))).toEqual([])
  expect(rows.some((r) => /^ +sent \d+ messages? · \d+ B, received/.test(r))).toBe(true)
  void a
})

// small#7 held 3.9 cores 61 s for one task using 0.3, and the summary
// did not say which task (main 68b851d, 2026-10-23).
it('the final summary names the tasks of a worker that ran few', async () => {
  const h = await harness(new Map([node('t1')]), undefined, 60_000)
  const a = await h.worker(1, 'small#7')
  await Bun.sleep(50)
  const t1 = h.o.execute(h.req('t1'))
  expect(await a.batches()).toEqual([['t1']])
  await a.finish('t1')
  expect((await t1).exitCode).toBe(0)
  await h.stop()
  const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
  expect(rows.find((r) => r.includes('done'))).toMatch(/1 done · t1$/)
})

// A worker lost (Ctrl-C, a crash) while it ran a task read `busy 0.0s ·
// idle 6.1s`: only a task it finished counted, so the time it spent on the
// one it lost read as idle.
it('counts a task a worker was lost in as busy', async () => {
  const h = await harness(new Map([node('t1')]), undefined, 60_000)
  const a = await h.worker(1)
  await Bun.sleep(50)
  const t1 = h.o.execute(h.req('t1'))
  expect(await a.batches()).toEqual([['t1']])
  await Bun.sleep(300)
  await a.leave()
  // Lost, its task runs again on the next worker.
  const b = await h.worker(1)
  expect(await b.batches()).toEqual([['t1']])
  await b.finish('t1')
  await t1
  await h.stop()
  const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
  const at = rows.findIndex((r) => /^worker#1 +lost/.test(r))
  const busy = /busy (\d+\.\d)s/.exec(rows.slice(at).find((r) => r.includes('busy'))!)![1]
  expect(Number(busy)).toBeGreaterThanOrEqual(0.3)
})

// Live, the workers that left are one line, so the rows that run fit.
it('lists the workers that left as one line while the run goes', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(4)
    const b = await h.worker(2)
    const c = await h.worker(2)
    await Bun.sleep(50)
    h.o.release([b.id, c.id])
    expect(await b.types()).toContain('exit')
    expect(await c.types()).toContain('exit')
    const rows = h.o.footer().map(([, line]) => ui.inline(line, { enabled: false }))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/^worker#1 +online/)
    expect(rows[1]).toMatch(/^2 workers +left +0 done$/)
    void a
  } finally {
    await h.stop()
  }
})

// A lost worker says nothing of its task (M 2026-11-27: "If all tasks passed
// but workers failed, this is not a failed DD"): main's run failed two
// passing shards, each on two workers the relay lost at once.
it('a task lost with two workers runs on a third and passes', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    h.store.saved.set('k-t1', [])
    const t1 = h.o.execute(h.req('t1')).then(
      (r) => `exit ${r.exitCode}`,
      (e: Error) => e.message,
    )
    for (const _ of [1, 2]) {
      const w = await h.worker(1)
      expect(await w.batches()).toEqual([['t1']])
      await Bun.sleep(50)
      await w.leave()
    }
    const c = await h.worker(1)
    expect(await c.batches()).toEqual([['t1']])
    await c.say({ type: 'end', task: 't1', key: 'k-t1', result: { exitCode: 0, durationMs: 1 } })
    expect(await t1).toBe('exit 0')
  } finally {
    await h.stop()
  }
})

// Bounded: a task that kills each worker it runs on starts no workers without end.
it('a task lost with four workers fails naming them', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    // Its failure lands while the last leaves, before the test awaits it.
    const t1 = h.o.execute(h.req('t1')).then(
      () => '',
      (e: Error) => e.message,
    )
    for (const _ of [1, 2, 3, 4]) {
      const w = await h.worker(1)
      expect(await w.batches()).toEqual([['t1']])
      await Bun.sleep(50)
      await w.leave()
    }
    expect(await t1).toBe(
      't1: failed on 4 workers: worker#1 lost, worker#2 lost, worker#3 lost, worker#4 lost',
    )
  } finally {
    await h.stop()
  }
})

// An adapter that saw its worker's process or job end says so: its tasks
// went back when the relay stopped hearing it, 20 s later (2026-10-23).
it('a worker its adapter says exited is lost at once, its task run again', async () => {
  const h = await harness(new Map([node('t1')]), undefined, 60_000)
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await Bun.sleep(50)
    h.o.failed('worker#1', 'exited 137')
    const b = await h.worker(1)
    expect(await b.batches()).toEqual([['t1']])
    await b.finish('t1')
    expect((await t1).exitCode).toBe(0)
    expect(h.o.machines().map((m) => [m.name, m.status])).toEqual([
      ['worker#2', 'ok'],
      ['worker#1', 'failed'],
    ])
  } finally {
    await h.stop()
  }
})

// Asked before the run's end, a worker still there read online 1 ms and
// booked 433802 of 4 (main, 2026-10-23).
it('reports a worker still there at the summary online until then', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const a = await h.worker(1)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await Bun.sleep(100)
    await a.finish('t1')
    expect((await t1).exitCode).toBe(0)
    const [m] = h.o.machines()
    expect(m!.status).toBe('ok')
    // A failed task is the task's, not its worker's (2026-10-23).
    const t2 = h.o.execute(h.req('t2'))
    expect(await a.batches()).toEqual([['t2']])
    h.store.saved.set('k-t2', [])
    await a.say({ type: 'end', task: 't2', key: 'k-t2', result: { exitCode: 1, durationMs: 1 } })
    expect((await t2).exitCode).toBe(1)
    expect(h.o.machines()[0]!.status).toBe('ok')
    expect(m!.onlineMs).toBeGreaterThanOrEqual(100)
    expect(m!.bookedAvg).toBeLessThanOrEqual(m!.cores)
  } finally {
    await h.stop()
  }
})

// A worker whose upload failed (a remote's 500) was told to share a remote
// it already shared (2026-10-25).
it('a task whose entry reached no cache this machine reads names the upload first', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'end', task: 't1', key: 'k-t1', result: { exitCode: 0, durationMs: 1 } })
    expect(
      await t1.then(
        () => '',
        (e: Error) => e.message,
      ),
    ).toBe(
      't1: worker#1 ran it, and no cache this machine reads gave its entry: a download failed (warned above), or the workers and this machine share no remote cache the workers write',
    )
    // Asked once here: the cache's `getSaved` does the asking again.
    expect(h.store.restored).toEqual(['k-t1'])
  } finally {
    await h.stop()
  }
})

it('a worker that could not run a task it began gets no more; two such fail it', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'fault', task: 't1', reason: 'ENOSPC' })
    const b = await h.worker(2)
    expect(await b.batches()).toEqual([['t1']])
    void h.o.execute(h.req('t2'))
    expect(await b.batches()).toEqual([['t2']])
    await b.say({ type: 'fault', task: 't1', reason: 'unpack failed' })
    expect(
      await t1.then(
        () => '',
        (e: Error) => e.message,
      ),
    ).toBe('t1: failed on 2 workers: worker#1 ENOSPC, worker#2 unpack failed')
  } finally {
    await h.stop()
  }
})

// A report is the worker's whole state (2026-11-01: "the other reports
// live"): a task it names no more goes back at once, not at a lease's
// end. One of a batch it had not read when it reported, or ended, is not
// missing.
it('a task its worker’s report names no more goes back at once', async () => {
  const beat = 300
  const h = await harness(new Map([node('t1'), node('t2')]), undefined, beat)
  try {
    const a = await h.worker(2)
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    void h.o.execute(h.req('t2'))
    expect(await a.batches()).toEqual([['t1', 't2']])
    // Its report crossed the batch: it had read none, neither moves.
    await a.say({ type: 'report', running: [], batch: 0, load: { cpu: 0, memory: 0 } })
    await a.finish('t2')
    await Bun.sleep(50)
    expect(h.o.where('t1')).toBe('worker#1')
    const b = await h.worker(1)
    await a.say({ type: 'report', running: [], batch: 1, load: { cpu: 0, memory: 0 } })
    const said = performance.now()
    expect(await b.batches()).toEqual([['t1']])
    expect(performance.now() - said).toBeLessThan(beat)
  } finally {
    await h.stop()
  }
})

// The relay restarts while a worker runs t1, and the orchestrator is away
// a heartbeat; another worker polls past the time a lease used to end. It
// stays the worker's, not run again elsewhere (2026-10-25: "make sure on
// rejoin we don't repeat work").
it('a task begun across a relay restart stays its worker’s', async () => {
  const beat = 800
  const h = await harness(new Map([node('t1')]), undefined, beat)
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'report', running: ['t1'], batch: 1, load: { cpu: 1, memory: 0 } })
    const heldAt = performance.now()
    const b = await h.worker(1)
    h.served.refuse = (r) => decodeURIComponent(r.url).includes('"role":"host"')
    h.served.restart()
    // One heartbeat refused of the two a rejoin has: a redial waits a
    // jitter of up to half a beat, and a 500 ms refusal of 600 left a
    // loaded runner 100 ms for it and the dial (CI, PR #4867).
    setTimeout(() => (h.served.refuse = undefined), beat)
    // Past the lease of 3 heartbeats this once had.
    const until = heldAt + beat * 3.5
    const got: string[] = []
    while (performance.now() < until)
      for (const m of await b.poll()) got.push((m.body as { type: string }).type)
    expect(got.filter((t) => t === 'batch')).toEqual([])
  } finally {
    await h.stop()
  }
})

// Main 32f73ed: a run stuck 13 min said nothing of what it waited on
// (2026-10-23).
it('a task whose command ended stays its worker’s while it saves, and a quiet run says what it waits on', async () => {
  const waiting: string[] = []
  // A quiet worker is lost at 1.9 heartbeats: at 100 ms, 40 ms of a loaded
  // runner's stall lost the new worker (CI, 2026-10-25).
  const beat = 200
  const h = await harness(new Map([node('t1')]), undefined, beat, undefined, undefined, {
    stalled: (w) => waiting.push(w),
    stallMs: 300,
  })
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    // Reported each beat, as a worker says it.
    const alive = setInterval(
      () => void a.say({ type: 'report', running: ['t1'], batch: 1, load: { cpu: 0, memory: 0 } }),
      beat,
    )
    try {
      await a.say({ type: 'ran', task: 't1' })
      const b = await h.worker(1)
      // Saving, it still runs t1: t1 stays.
      expect(await b.batches()).toEqual([])
      expect(await b.batches()).toEqual([])
    } finally {
      clearInterval(alive)
    }
    expect(h.o.where('t1')).toBe('worker#1')
    expect(waiting[0]).toMatch(/^t1 on worker#1: saving its outputs for \d+ s$/)
  } finally {
    await h.stop()
  }
}, 30_000)

// A failed-jobs rerun of PR 6175's CI sat 25 min with a task no worker took
// and said nothing: the stall named only tasks on workers (2026-12-08).
// Review of the fix above: an idle worker takes any task, but two that each
// need all of it are not sent there in one pass.
it('sends an idle worker one task that needs all its memory at a time', async () => {
  const h = await harness(new Map([node('h1'), node('h2')]), () => ({ cores: 1, memory: 1e12 }))
  try {
    const a = await h.worker(4, 'small#1')
    await a.say({ type: 'report', running: [], batch: 0, load: { cpu: 0.1, memory: 10, tasks: 0 } })
    await Bun.sleep(50)
    void h.o.execute(h.req('h1'))
    void h.o.execute(h.req('h2'))
    expect(await a.batches()).toEqual([['h1']])
  } finally {
    await h.stop()
  }
}, 30_000)

it('a quiet run names a task no idle worker took', async () => {
  const waiting: string[] = []
  const beat = 200
  // It filled a 2-core worker: it waits for the bigger one asked, which never joins.
  const h = await harness(
    new Map([node('heavy')]),
    () => ({ cores: Infinity, memory: Infinity, above: { cores: 2, memory: 100 } }),
    beat,
    undefined,
    undefined,
    { stalled: (w) => waiting.push(w), stallMs: 300 },
  )
  try {
    const a = await h.worker(2)
    h.o.spawned('big#2', { size: 'big', cpu: 8, memory: 1000 })
    void h.o.execute(h.req('heavy'))
    const alive = setInterval(
      () => void a.say({ type: 'report', running: [], batch: 0, load: { cpu: 0, memory: 0 } }),
      beat,
    )
    try {
      const until = performance.now() + 10_000
      while (performance.now() < until && !waiting.some((w) => w.startsWith('heavy:')))
        await Bun.sleep(100)
    } finally {
      clearInterval(alive)
    }
    expect(waiting.join('\n')).toMatch(/^heavy: waiting for a worker for \d+ s$/m)
  } finally {
    await h.stop()
  }
}, 30_000)

// With no adapter a Mac task waited for good beside the Linux worker that
// had joined, and the run said nothing: no Mac worker joins unless someone
// starts one.
it('a quiet run with no adapter names a task no worker here can take', async () => {
  const waiting: string[] = []
  const beat = 200
  const h = await harness(
    new Map([node('mac', [], 'darwin-arm64')]),
    undefined,
    beat,
    undefined,
    undefined,
    {
      stalled: (w) => waiting.push(w),
      stallMs: 300,
    },
  )
  try {
    const a = await h.worker(2, undefined, 'linux-x64')
    void h.o.execute({ ...h.req('mac'), platform: 'darwin-arm64' } as ExecuteRequest)
    const alive = setInterval(
      () => void a.say({ type: 'report', running: [], batch: 0, load: { cpu: 0, memory: 0 } }),
      beat,
    )
    try {
      const until = performance.now() + 10_000
      while (performance.now() < until && !waiting.some((w) => w.startsWith('mac:')))
        await Bun.sleep(100)
    } finally {
      clearInterval(alive)
    }
    expect(waiting.join('\n')).toMatch(
      /^mac: waiting \d+ s for a worker of darwin-arm64 to join run \S+ on the relay$/m,
    )
  } finally {
    await h.stop()
  }
}, 30_000)

// An additive task rewrites its upstream's file: restored after it, the
// upstream put the old bytes back (2026-10-25).
it('an order lists each dependency after its own dependencies', async () => {
  const cached = (id: string, deps: string[] = []) =>
    [
      id,
      {
        id,
        deps,
        projectDir: '/ws/a',
        config: { exec: { command: 'x' }, outputs: { files: ['dist/**'] }, cache: true },
      } as unknown as TaskNode,
    ] as const
  const h = await harness(
    new Map([cached('one'), cached('two', ['one']), cached('three', ['two', 'one'])]),
    undefined,
    undefined,
    (id) => `k-${id}`,
  )
  try {
    const a = await h.worker(1)
    void h.o.execute(h.req('three', 'k-three'))
    expect(await a.batches()).toEqual([['three']])
    expect(a.orders[0]!.deps.map((d) => d.task)).toEqual(['one', 'two'])
  } finally {
    await h.stop()
  }
})

// 2026-10-21: files go through the cache, the relay carries only
// orders and status.
it('an order names its key and each dependency’s; the result comes back by the key its worker saved', async () => {
  const cached = (id: string, deps: string[] = []) =>
    [
      id,
      {
        id,
        deps,
        projectDir: `/ws/${id}`,
        config: { exec: { command: 'x' }, outputs: { files: ['dist/**'] }, cache: true },
      } as unknown as TaskNode,
    ] as const
  const h = await harness(
    new Map([
      cached('lib'),
      cached('mid', ['lib']),
      cached('app', ['mid']),
      cached('top', ['mid']),
    ]),
    undefined,
    undefined,
    (id) => (id === 'lib' ? 'k-lib-hit' : undefined),
  )
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const mid = h.o.execute(h.req('mid', 'k-mid'))
    expect(await a.batches()).toEqual([['mid']])
    expect(a.orders[0]).toMatchObject({
      task: 'mid',
      key: 'k-mid',
      runKey: runKey(R, 'mid'),
      deps: [{ task: 'lib', key: 'k-lib-hit', project: 'lib', outputs: { files: ['dist/**'] } }],
    })
    // A failure is saved under its run key.
    await a.finish('mid', runKey(R, 'mid'))
    const got = await mid
    expect(got.stdout).toBe('mid out\n')
    expect(h.store.restored).toEqual([runKey(R, 'mid')])
    void h.o.execute(h.req('app', 'k-app'))
    expect(await a.batches()).toEqual([['app']])
    // Named though it holds them: the worker restores each key once.
    expect(a.orders.find((o) => o.task === 'app')!.deps.map((d) => [d.task, d.key])).toEqual([
      ['lib', 'k-lib-hit'],
      ['mid', runKey(R, 'mid')],
    ])
    const b = await h.worker(1)
    await Bun.sleep(50)
    // Another worker, with room where the first has none, is sent both.
    void h.o.execute(h.req('top', 'k-top'))
    expect(await b.batches()).toEqual([['top']])
    expect(b.orders[0]!.deps.map((d) => [d.task, d.key])).toEqual([
      ['lib', 'k-lib-hit'],
      ['mid', runKey(R, 'mid')],
    ])
    // The hit, held here, put where workers read before its first order;
    // the key a worker saved is there already.
    expect(h.store.shared).toEqual(['k-lib-hit'])
  } finally {
    await h.stop()
  }
})

// A defined HOME ran with the worker's own, saved under a key that folded
// the defined one (2026-10-24).
it('sends a host name such as HOME only when the task’s env.define sets it', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute({
      ...h.req('t1'),
      env: { HOME: '/orc/home', XDG_RUNTIME_DIR: '/run/user/1', TMPDIR: '/defined/tmp', X: '1' },
      envDefine: { TMPDIR: '/defined/tmp' },
    })
    expect(await a.batches()).toEqual([['t1']])
    expect(a.orders[0]!.env).toEqual({ TMPDIR: '/defined/tmp', X: '1' })
  } finally {
    await h.stop()
  }
})

// A host name the task keys in inputs.env folded the orchestrator's value,
// and the worker ran with its own under that key.
it('sends a host name the task keys in inputs.env, with the value keyed', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute({
      ...h.req('t1'),
      env: { XDG_CONFIG_HOME: '/orc/config', HOME: '/orc/home', X: '1' },
      inputs: {
        files: [],
        env: [
          { name: 'XDG_CONFIG_HOME', value: '/orc/config' },
          { name: 'TMPDIR', value: undefined },
        ],
        runtime: [],
        workspaceRuntime: [],
        upstream: [],
        configDigest: 'c',
      },
    } as unknown as ExecuteRequest)
    expect(await a.batches()).toEqual([['t1']])
    expect(a.orders[0]!.env).toEqual({ XDG_CONFIG_HOME: '/orc/config', X: '1' })
    expect(a.orders[0]!.unset).toEqual(['TMPDIR'])
  } finally {
    await h.stop()
  }
})

// An inputs.env pattern keys only the names it matches here: TMP* with no
// TMPDIR set keyed none, and the worker ran with its own TMPDIR under that key.
it('leaves unset a host name an inputs.env pattern covers and the orchestrator lacks', async () => {
  const [id, n] = node('t1')
  const keyedBy = {
    ...n,
    config: { exec: { command: 'x' }, inputs: { files: [], env: ['TMP*', 'XDG_*_HOME'] } },
  } as unknown as TaskNode
  const h = await harness(new Map([[id, keyedBy]]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute({
      ...h.req('t1'),
      env: { XDG_CONFIG_HOME: '/orc/config', HOME: '/orc/home', X: '1' },
      inputs: {
        files: [],
        env: [{ name: 'XDG_CONFIG_HOME', value: '/orc/config' }],
        runtime: [],
        workspaceRuntime: [],
        upstream: [],
        configDigest: 'c',
      },
    } as unknown as ExecuteRequest)
    expect(await a.batches()).toEqual([['t1']])
    expect(a.orders[0]!.env).toEqual({ XDG_CONFIG_HOME: '/orc/config', X: '1' })
    expect(a.orders[0]!.unset).toEqual([
      'TMPDIR',
      'TMP',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_STATE_HOME',
    ])
  } finally {
    await h.stop()
  }
})

// A `!` in the task's own lists: TEMP is no longer keyed, so it is the
// worker's again; HOME its passThrough takes back, so no machine's reaches it.
it('reads a `!` of an env list as this machine does', async () => {
  const [id, n] = node('t1')
  const excluding = {
    ...n,
    config: {
      exec: { command: 'x', env: { passThrough: ['!HO*', '!PATH'] } },
      inputs: { files: [], env: ['T*MP*', '!TEMP'] },
    },
  } as unknown as TaskNode
  const [dev, d] = node('dev')
  const server = {
    ...d,
    config: { exec: { command: 'x', persistent: {}, env: { passThrough: ['!SHELL', '!PATH'] } } },
  } as unknown as TaskNode
  const h = await harness(
    new Map([
      [id, excluding],
      [dev, server],
    ]),
  )
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    void h.o.execute({
      ...h.req('t1'),
      env: { TEMP: '/orc/tmp', X: '1' },
      servers: [{ taskId: dev, command: 'x', cwd: h.req('t1').cwd, env: {} }],
    })
    expect(await a.batches()).toEqual([['t1']])
    expect(a.orders[0]!.env).toEqual({ X: '1' })
    expect(a.orders[0]!.unset).toEqual(['HOME', 'TMPDIR', 'TMP'])
    expect(a.orders[0]!.servers![0]!.unset).toEqual(['SHELL'])
  } finally {
    await h.stop()
  }
})

// A worker swapped a defined or keyed PATH for its own: the task ran
// without the defined tools and saved that under the key (2026-11-10).
it('marks an order whose PATH the task defines or keys', async () => {
  const h = await harness(new Map([node('t1'), node('t2'), node('t3')]))
  try {
    const a = await h.worker(3)
    await Bun.sleep(50)
    void h.o.execute({ ...h.req('t1'), env: { PATH: '/tool' }, envDefine: { PATH: '/tool' } })
    void h.o.execute({
      ...h.req('t2'),
      env: { PATH: '/orc/bin' },
      inputs: {
        files: [],
        env: [{ name: 'PATH', value: '/orc/bin' }],
        runtime: [],
        workspaceRuntime: [],
        upstream: [],
        configDigest: 'c',
      },
    } as unknown as ExecuteRequest)
    void h.o.execute({ ...h.req('t3'), env: { PATH: '/orc/bin' } })
    await a.batches()
    const by = new Map(a.orders.map((o) => [o.task, o]))
    expect(by.get('t1')!.path).toBe(true)
    expect(by.get('t2')!.path).toBe(true)
    expect(by.get('t3')!.path).toBeUndefined()
  } finally {
    await h.stop()
  }
})

// A plain object's `__proto__` is the setter: the name a task defined was
// keyed and never sent.
it('sends a name `__proto__` as any other name', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const env: NodeJS.ProcessEnv = Object.create(null)
    env['__proto__'] = 'P1'
    void h.o.execute({ ...h.req('t1'), env, envDefine: { ['__proto__']: 'P1' } })
    expect(await a.batches()).toEqual([['t1']])
    expect(Object.getOwnPropertyDescriptor(a.orders[0]!.env, '__proto__')?.value).toBe('P1')
  } finally {
    await h.stop()
  }
})

// A remote keeps the first bytes put under a key: a retry saved under its
// first attempt's run key replayed that failure under a green result
// (2026-10-24).
it('saves each send of a task under a run key of its own', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const first = h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    await a.finish('t', a.orders[0]!.runKey)
    await first
    void h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    expect(a.orders.map((o) => o.runKey)).toEqual([runKey(R, 't'), runKey(R, 't', 1)])
    expect(runKey(R, 't', 1)).not.toBe(runKey(R, 't'))
  } finally {
    await h.stop()
  }
})

// A dependency's remote copy that did not read back (a truncated upload)
// failed its dependant on every worker and every run: the remote said it
// held the key, so this machine's copy never went over it (2026-10-25).
it('sends a dependency a worker could not read over the remotes’ copy, and the task again', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const ran = h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    const unread = { exitCode: 1, durationMs: 0, unread: ['k-d'] }
    await a.finish('t', a.orders[0]!.runKey, unread)
    expect(await a.batches()).toEqual([['t']])
    expect(h.store.shared).toEqual(['k-d again'])
    // Sent once: the next fails the task.
    await a.finish('t', a.orders[1]!.runKey, unread)
    expect((await ran).exitCode).toBe(1)
    expect(h.store.shared).toEqual(['k-d again'])
  } finally {
    await h.stop()
  }
})

// A worker that could not pull a sound dependency in time (a slow cache
// Worker: "under 1 MiB a second") failed the distributed run: no remote
// took this machine's copy over the one it held, so the task never ran
// again (2026-12-02).
it('runs a task again once over a dependency it could not read that no remote took again', async () => {
  const h = await harness(new Map([node('t')]))
  h.store.artifacts.resend = async () => false
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const ran = h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    const unread = { exitCode: 1, durationMs: 0, unread: ['k-d'] }
    await a.finish('t', a.orders[0]!.runKey, unread)
    expect(await a.batches()).toEqual([['t']])
    await a.finish('t', a.orders[1]!.runKey, unread)
    expect((await ran).exitCode).toBe(1)
  } finally {
    await h.stop()
  }
})

// This machine kept last week's build of the library, the remote holds this
// week's of the same key: the worker built the app on that one.
it('names the copy it took to each worker, and hands on its own where the remote keeps another', async () => {
  const d = node('d')
  d[1].config = { ...d[1].config, outputs: { files: ['dist/**'] }, cache: true }
  const h = await harness(new Map([d, node('t', ['d'])]), undefined, undefined, (id) =>
    id === 'd' ? 'k-d' : undefined,
  )
  Object.assign(h.store.artifacts, {
    copyOf: async (k: string) => `copy of ${k}`,
    resend: async () => false,
    shareAs: async () => true,
  })
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const ran = h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    const of = (i: number) => a.orders[i]!.deps.map((d) => [d.key, d.copy])
    expect(of(0)).toEqual([['k-d', 'copy of k-d']])
    await a.finish('t', a.orders[0]!.runKey, { exitCode: 1, durationMs: 0, unread: ['k-d'] })
    expect(await a.batches()).toEqual([['t']])
    expect(of(1)).toEqual([[runKey(R, 'k-d'), 'copy of k-d']])
    await a.finish('t')
    expect((await ran).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
})

// The run's own save of a worker's build replaced it in the folder both use:
// the next worker found another copy there than named, and the run failed.
it('names no copy where the run has no remote', async () => {
  const d = node('d')
  d[1].config = { ...d[1].config, outputs: { files: ['dist/**'] }, cache: true }
  const h = await harness(new Map([d, node('t', ['d'])]), undefined, undefined, (id) =>
    id === 'd' ? 'k-d' : undefined,
  )
  h.cache.facts = { refs: [], lent: {}, remote: false }
  h.store.artifacts.copyOf = async (k) => `copy of ${k}`
  try {
    const a = await h.worker(1)
    void h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    expect(a.orders[0]!.deps.map((d) => [d.key, d.copy])).toEqual([['k-d', undefined]])
  } finally {
    await h.stop()
  }
})

// A worker ended its task and held it no more while this machine sent a
// dependency it could not read again, longer than a lease: the lease
// ending meanwhile called the worker faulty and gave the task to another.
for (const sent of [true, false])
  it(`a task ended while its dependency is sent again goes to no other worker (${sent ? 'sent' : 'not sent'})`, async () => {
    const beat = 300
    const faults: string[] = []
    const h = await harness(new Map([node('t')]), undefined, beat, undefined, undefined, {
      faulted: () => faults.push('faulted'),
    })
    // Past the lease of 3 heartbeats.
    h.store.artifacts.resend = async () => (await Bun.sleep(4 * beat), sent)
    try {
      const a = await h.worker(1)
      await Bun.sleep(50)
      const ran = h.o.execute(h.req('t'))
      expect(await a.batches()).toEqual([['t']])
      const b = await h.worker(1)
      await a.finish('t', a.orders[0]!.runKey, { exitCode: 1, durationMs: 0, unread: ['k-d'] })
      const until = performance.now() + 6 * beat
      const toB: string[] = []
      while (performance.now() < until)
        for (const m of await b.poll()) toB.push((m.body as { type: string }).type)
      expect(toB.filter((t) => t === 'batch')).toEqual([])
      expect(faults).toEqual([])
      expect(await a.batches()).toEqual([['t']])
      await a.finish('t')
      expect((await ran).exitCode).toBe(0)
    } finally {
      await h.stop()
    }
  })

// Its worker lost meanwhile, the task went back to the queue, and the end
// that waited on the resend still resolved it: it ran again on another
// worker for a run that had moved on.
it('a task whose worker is lost while its dependency is sent again ends once', async () => {
  const h = await harness(new Map([node('t')]))
  let sending!: () => void
  const sent = new Promise<void>((r) => (sending = r))
  h.store.artifacts.resend = async () => (await sent, false)
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    let ends = 0
    const ran = h.o.execute(h.req('t')).then((r) => (ends++, r))
    expect(await a.batches()).toEqual([['t']])
    await a.finish('t', a.orders[0]!.runKey, { exitCode: 1, durationMs: 0, unread: ['k-d'] })
    await Bun.sleep(100)
    await a.leave()
    for (let i = 0; i < 50 && h.o.where('t') === undefined; i++) await Bun.sleep(20)
    expect(h.o.where('t')).toBeNull()
    sending()
    await Bun.sleep(100)
    expect(ends).toBe(0)
    expect(h.o.where('t')).toBeNull()
    const b = await h.worker(1)
    expect(await b.batches()).toEqual([['t']])
    await b.finish('t', b.orders[0]!.runKey)
    expect((await ran).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
})

// A batch the relay refused failed its task and left it booked on its
// worker, with no lease to end it: the worker's cores were gone for the
// run, and the next task waited on them for good.
it('a task whose batch the relay refused leaves its worker’s cores free', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  const me = (h.o as unknown as { o: { me: { send: (to: string, b: unknown) => Promise<void> } } })
    .o.me
  const send = me.send.bind(me)
  let refuse = true
  me.send = async (to, body) => {
    if (refuse && (body as { type: string }).type === 'batch') {
      refuse = false
      throw new RelayError(413, 'relay send: 413 too large')
    }
    return send(to, body)
  }
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(
      await t1.then(
        () => '',
        (e: Error) => e.message,
      ),
    ).toBe('relay send: 413 too large')
    expect(h.o.where('t1')).toBeUndefined()
    void h.o.execute(h.req('t2'))
    expect(await a.batches()).toEqual([['t2']])
  } finally {
    await h.stop()
  }
})

it('a refused batch fails only its own tasks, not those of a part sent before it', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  const me = (h.o as unknown as { o: { me: { send: (to: string, b: unknown) => Promise<void> } } })
    .o.me
  const send = me.send.bind(me)
  let batches = 0
  me.send = async (to, body) => {
    if ((body as { type: string }).type === 'batch' && ++batches === 2)
      throw new RelayError(413, 'relay send: 413 too large')
    return send(to, body)
  }
  // Each order past half the batch limit: two parts.
  const big = (id: string) => ({ ...h.req(id), env: { BIG: 'x'.repeat(300 * 1024) } })
  try {
    const a = await h.worker(2)
    await Bun.sleep(50)
    let first = 'pending'
    void h.o.execute(big('t1')).then(
      () => (first = 'ended'),
      (e: Error) => (first = e.message),
    )
    const t2 = h.o.execute(big('t2')).then(
      () => '',
      (e: Error) => e.message,
    )
    expect(await a.batches()).toEqual([['t1']])
    expect(await t2).toBe('relay send: 413 too large')
    expect(first).toBe('pending')
    // Sent, it runs there.
    expect(h.o.where('t1')).toBe('worker#1')
  } finally {
    await h.stop()
  }
})

// A task sent again over a dependency it could not read left its cores
// booked on its worker for the rest of the run: the summary's booked avg
// climbed while the worker sat idle.
it('a task sent again over a dependency it could not read gives its booked cores back', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const ran = h.o.execute(h.req('t'))
    expect(await a.batches()).toEqual([['t']])
    await a.finish('t', a.orders[0]!.runKey, { exitCode: 1, durationMs: 0, unread: ['k-d'] })
    expect(await a.batches()).toEqual([['t']])
    await a.finish('t')
    expect((await ran).exitCode).toBe(0)
    const before = h.o.machines()[0]!.bookedAvg!
    await Bun.sleep(300)
    expect(h.o.machines()[0]!.bookedAvg).toBeLessThan(before)
  } finally {
    await h.stop()
  }
})

// Two dependants of one dependency fail to read it together: the first's
// end sent it again and ran it again, the second's found the key sent and
// failed its task, though the copy it could not read was now replaced.
it('runs again each task that could not read a dependency sent again for them', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    const a = await h.worker(2)
    await Bun.sleep(50)
    const ran = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    expect((await a.batches()).flat().sort()).toEqual(['t1', 't2'])
    const unread = { exitCode: 1, durationMs: 0, unread: ['k-d'] }
    const key = (t: string) => a.orders.find((o) => o.task === t)!.runKey
    await a.finish('t1', key('t1'), unread)
    await a.finish('t2', key('t2'), unread)
    const t2 = await Promise.race([ran[1]!.then((r) => r.exitCode), Bun.sleep(300)])
    expect(t2).toBeUndefined()
    const again: string[] = []
    while (again.length < 2) {
      const b = (await a.batches()).flat()
      if (b.length === 0) break
      again.push(...b)
    }
    expect(again.sort()).toEqual(['t1', 't2'])
    expect(h.store.shared).toEqual(['k-d again'])
    const resends = a.orders.slice(2)
    for (const o of resends) await a.finish(o.task, o.runKey)
    expect((await Promise.all(ran)).map((r) => r.exitCode)).toEqual([0, 0])
  } finally {
    await h.stop()
  }
})

// `VX_DTE_RUN` exported once names each `vx run` after it, and `vx watch`
// runs again under one: the next run's task was saved under the last one's run
// key, which a remote holds the first bytes of, and brought those home.
it('never gives two runs with one run id the same run key', async () => {
  const keys: string[] = []
  for (let i = 0; i < 2; i++) {
    const h = await harness(new Map([node('t')]), undefined, undefined, undefined, undefined, {
      keys: undefined,
    })
    try {
      const a = await h.worker(1)
      await Bun.sleep(50)
      void h.o.execute(h.req('t'))
      expect(await a.batches()).toEqual([['t']])
      keys.push(a.orders[0]!.runKey)
    } finally {
      await h.stop()
    }
  }
  expect(new Set(keys).size).toBe(2)
})

it('sends a task to the worker that holds its dependency’s outputs', async () => {
  const h = await harness(new Map([node('x'), node('y', ['x'])]))
  try {
    const small = await h.worker(1)
    await Bun.sleep(50)
    const ran = h.o.execute(h.req('x'))
    expect(await small.batches()).toEqual([['x']])
    await small.finish('x')
    await ran
    const big = await h.worker(8)
    await Bun.sleep(50)
    void h.o.execute(h.req('y'))
    expect(await small.batches()).toEqual([['y']])
    void big
  } finally {
    await h.stop()
  }
})

// A worker that gave a task back had never run it, yet the orchestrator
// counted its outputs there: a dependant sent to that worker was ordered
// with no dependency to restore, and ran without its files (2026-10-22).
it('an order names every dependency, held by its worker or not', async () => {
  const cached = (id: string, deps: string[] = []) =>
    [
      id,
      {
        id,
        deps,
        projectDir: `/ws/${id}`,
        config: { exec: { command: 'x' }, outputs: { files: ['dist/**'] }, cache: true },
      } as unknown as TaskNode,
    ] as const
  const h = await harness(new Map([cached('t1'), cached('x'), cached('w'), cached('y', ['x'])]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    void h.o.execute(h.req('x', 'k-x'))
    const b = await h.worker(1)
    expect(await b.batches()).toEqual([['x']])
    await b.finish('x', 'k-x')
    void h.o.execute(h.req('w'))
    expect(await b.batches()).toEqual([['w']])
    await a.finish('t1')
    await t1
    void h.o.execute(h.req('y'))
    expect(await a.batches()).toEqual([['y']])
    expect(a.orders.find((o) => o.task === 'y')!.deps.map((d) => [d.task, d.key])).toEqual([
      ['x', 'k-x'],
    ])
  } finally {
    await h.stop()
  }
})

// An uncached task declares no outputs, so no cache carries its files:
// two generators ran on two workers and their dependant, on one, did not
// find the other's file (#4407). Its dependants go where its files are;
// with them on two workers, one runs again beside the other (2026-10-25).
it('an uncached task’s dependant goes to the worker holding its files, made again there when split', async () => {
  const h = await harness(new Map([node('g1'), node('g2'), node('u', ['g1', 'g2'])]))
  try {
    const a = await h.worker(1, 'a')
    const b = await h.worker(1, 'b')
    const g1 = h.o.execute(h.req('g1'))
    const g2 = h.o.execute(h.req('g2'))
    const [onA, onB] = [await a.batches(), await b.batches()]
    expect([...onA, ...onB].flat().sort()).toEqual(['g1', 'g2'])
    const [first, second] = onA.flat()[0] === 'g1' ? [a, b] : [b, a]
    await first.finish('g1', runKey(R, 'g1'))
    await second.finish('g2', runKey(R, 'g2'))
    await Promise.all([g1, g2])
    const u = h.o.execute(h.req('u'))
    // g2 again where g1 lies, then u there: never u beside one alone.
    expect(await first.batches()).toEqual([['g2']])
    await first.finish('g2', runKey(R, 'g2', 1))
    expect(await first.batches()).toEqual([['u']])
    await first.finish('u', runKey(R, 'u'))
    expect((await u).exitCode).toBe(0)
    expect(second.orders.map((o) => o.task)).toEqual(['g2'])
  } finally {
    await h.stop()
  }
})

// Files kept on a worker that is lost are gone with it: the dependant has
// them made again on the worker it goes to, not wait for the lost one.
it('an uncached task’s dependant has its files made again when their worker is lost', async () => {
  const h = await harness(new Map([node('g'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'))
    await g
    h.o.failed('worker#1', 'exited 137')
    const b = await h.worker(1, 'b')
    const u = h.o.execute(h.req('u'))
    expect(await b.batches()).toEqual([['g']])
    await b.finish('g', runKey(R, 'g', 1))
    expect(await b.batches()).toEqual([['u']])
    await b.finish('u', runKey(R, 'u'))
    expect((await u).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
})

it('an uncached task’s dependant waits on its worker, then has it made again on another', async () => {
  const h = await harness(new Map([node('g'), node('x'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 200 })
    await g
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    const began = performance.now()
    const u = h.o.execute(h.req('u'))
    // a stays full with x: once u waited as long as g takes, b makes its own copy.
    expect(await b.batches()).toEqual([['g']])
    expect(performance.now() - began).toBeGreaterThanOrEqual(150)
    await b.finish('g', runKey(R, 'g', 1))
    expect(await b.batches()).toEqual([['u']])
    await b.finish('u', runKey(R, 'u'))
    expect((await u).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
})

// The worker holding its files may be the one it may not go to: every other
// waited for that one's free room, and the run hung beside idle workers.
it('an uncached task’s dependant makes its own copy elsewhere when a retry leaves the worker holding it', async () => {
  const h = await harness(new Map([node('g'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 200 })
    await g
    const first = h.o.execute(h.req('u'))
    expect(await a.batches()).toEqual([['u']])
    await a.finish('u', runKey(R, 'u'), { exitCode: 1, durationMs: 1 })
    expect((await first).exitCode).toBe(1)
    const b = await h.worker(1, 'b')
    void h.o.execute({ ...h.req('u'), attempt: 2 } as ExecuteRequest)
    expect(await b.batches()).toEqual([['g']])
    await b.finish('g', runKey(R, 'g', 1))
    expect(await b.batches()).toEqual([['u']])
  } finally {
    await h.stop()
  }
}, 30_000)

it('asks the bigger worker a task needs when one it filled holds its uncached files', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('g'), node('u', ['g'])]),
    (id) =>
      id === 'u'
        ? { cores: 1, memory: 10, above: { cores: 1, memory: 100 } }
        : { cores: 1, memory: 10 },
    400,
    undefined,
    () => 1000,
    {
      sizes: [
        { name: 'small', max: 1, cores: 1, memory: 100, platform: '', warmUpMs: 10 },
        { name: 'big', max: 1, cores: 4, memory: 400, platform: '', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, { size, cpu: size === 'big' ? 4 : 1, memory: size === 'big' ? 400 : 100 })
        asked.push(id)
        return id
      },
    },
  )
  o = h.o
  try {
    h.o.spawned('small#0', { size: 'small', cpu: 1, memory: 100 })
    const a = await h.worker(1, 'small#0')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    // A copy takes longer than a new worker's start.
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 180_000 })
    await g
    void h.o.execute(h.req('u'))
    for (let i = 0; i < 40 && !asked.some((x) => x.startsWith('big')); i++) await Bun.sleep(25)
    expect(asked.filter((x) => x.startsWith('big'))).toHaveLength(1)
  } finally {
    await h.stop()
  }
}, 30_000)

// Made again on the worker its dependant's other upstreams lie on, and that
// worker lost before it took it: the pin outlived the worker, and the task
// waited beside an idle one for good (an orchestrator held 9 s mid-run while a
// worker was killed, fz8 82107).
it('an uncached task made again for a worker that is then lost runs on another', async () => {
  const h = await harness(
    new Map([node('g1'), node('g2'), node('g3'), node('x'), node('u', ['g1', 'g2', 'g3'])]),
  )
  try {
    const a = await h.worker(1, 'a')
    for (const g of ['g1', 'g3']) {
      const done = h.o.execute(h.req(g))
      expect(await a.batches()).toEqual([[g]])
      await a.finish(g, runKey(R, g))
      await done
    }
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    const g2 = h.o.execute(h.req('g2'))
    expect(await b.batches()).toEqual([['g2']])
    await b.finish('g2', runKey(R, 'g2'))
    await g2
    // u reads g1 and g3 on a, which x fills, and g2 on b.
    const u = h.o.execute(h.req('u'))
    await Bun.sleep(100)
    await a.leave()
    const sends = new Map<string, number>()
    for (let i = 0; i < 10; i++) {
      const got = (await b.batches()).flat()
      if (got.length === 0) break
      for (const t of got) {
        const n = sends.get(t) ?? 0
        sends.set(t, n + 1)
        await b.finish(t, runKey(R, t, n + (t === 'g2' ? 1 : 0)))
      }
      if (got.includes('u')) break
    }
    // Copies of g1 and g3 (a's), then u; x again.
    expect([...sends.keys()].sort()).toEqual(['g1', 'g3', 'u', 'x'])
    expect((await u).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
})

it('an uncached task made again for its dependant and failing fails the dependant, saying why', async () => {
  const h = await harness(new Map([node('g'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'))
    await g
    h.o.failed('worker#1', 'exited 137')
    const b = await h.worker(1, 'b')
    const said: string[] = []
    const u = h.o.execute({
      ...h.req('u'),
      onStderr: (t: string) => said.push(t),
    } as ExecuteRequest)
    expect(await b.batches()).toEqual([['g']])
    await b.finish('g', runKey(R, 'g', 1), { exitCode: 2, durationMs: 1 })
    const got = await u
    expect(got.exitCode).toBe(1)
    // With what it printed: its own row is over, so nothing else shows it.
    expect(got.stderr).toBe('g ran again for it and failed (exit 2):\ng out\n')
    // The row's frame shows what its stream carried.
    expect(said).toEqual(['g ran again for it and failed (exit 2):\ng out\n'])
  } finally {
    await h.stop()
  }
})

it('an uncached task’s dependant waits for the worker that has its files when a copy elsewhere fails', async () => {
  const h = await harness(new Map([node('g'), node('x'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'))
    await g
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    const u = h.o.execute(h.req('u'))
    expect(await b.batches()).toEqual([['g']])
    await b.finish('g', runKey(R, 'g', 1), { exitCode: 2, durationMs: 1 })
    await Bun.sleep(50)
    await a.finish('x', runKey(R, 'x'))
    expect(await a.batches()).toEqual([['u']])
    await a.finish('u', runKey(R, 'u'))
    expect((await u).exitCode).toBe(0)
    expect(b.orders.map((o) => o.task)).toEqual(['g'])
  } finally {
    await h.stop()
  }
})

/** Runs each task sent in 20 ms, naming each: until the run ends. */
async function serving(
  w: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['worker']>>,
  sent: string[],
): Promise<void> {
  for (;;) {
    // quiet: the run is over
    const got = await w.poll().catch(() => undefined)
    if (got === undefined) return
    for (const { body } of got) {
      const m = body as { type: string; tasks?: SentOrder[] }
      if (m.type === 'exit') return
      for (const t of m.type === 'batch' ? m.tasks! : []) {
        sent.push(t.task)
        setTimeout(
          () =>
            void w.finish(t.task, `k-${t.task}`, { exitCode: 0, durationMs: 20 }).catch(() => {}),
          20,
        )
      }
    }
  }
}

// Each reader still waiting after 10 s had it made on the other worker, the
// two taking turns: 12 readers, 9 runs of it (12-21).
it('an uncached task read by many runs once on each worker, at the same time', async () => {
  const readers = Array.from({ length: 12 }, (_, i) => `r${i}`)
  const h = await harness(new Map([node('g'), ...readers.map((r) => node(r, ['g']))]))
  try {
    const a = await h.worker(2, 'a')
    const b = await h.worker(2, 'b')
    const g = h.o.execute(h.req('g'))
    // The idle one makes its own copy while the first runs.
    const [onA, onB] = await Promise.all([a.batches(), b.batches()])
    expect([onA, onB]).toEqual([[['g']], [['g']]])
    // The copy ends first: its worker, idle again, makes no second.
    const [first, last] = a.orders[0]!.runKey === runKey(R, 'g') ? [b, a] : [a, b]
    await first.finish('g')
    await Bun.sleep(50)
    await last.finish('g')
    await g
    const sent: [string[], string[]] = [[], []]
    void serving(a, sent[0])
    void serving(b, sent[1])
    await Promise.all(readers.map((r) => h.o.execute(h.req(r))))
    expect(sent.map((s) => s.filter((t) => t === 'g'))).toEqual([[], []])
    expect(sent.every((s) => s.length > 0)).toBe(true)
  } finally {
    await h.stop()
  }
})

// An idle machine of another type made one too, and its tool was not there (2026-12-24).
it('an uncached task gets its copy ahead only where a reader of it may run', async () => {
  const readers = Array.from({ length: 12 }, (_, i) => `r${i}`)
  const h = await harness(
    new Map([node('g'), ...readers.map((r) => node(r, ['g']))]),
    undefined,
    undefined,
    undefined,
    undefined,
    { placeOf: () => 'big' },
  )
  try {
    const other = await h.worker(2, 'other', 'small')
    const a = await h.worker(2, 'a', 'big')
    const b = await h.worker(2, 'b', 'big')
    const seen: string[] = []
    void serving(other, seen)
    const g = h.o.execute({ ...h.req('g'), platform: 'big' })
    expect(await Promise.all([a.batches(), b.batches()])).toEqual([[['g']], [['g']]])
    await a.finish('g', a.orders[0]!.runKey)
    await b.finish('g', b.orders[0]!.runKey)
    await g
    expect(seen).toEqual([])
  } finally {
    await h.stop()
  }
})

it('an uncached task gets a copy ahead for the readers of another type its worker takes none of', async () => {
  const at = (type: string): string[] => Array.from({ length: 6 }, (_, i) => `${type}${i}`)
  const h = await harness(
    new Map([node('g'), ...[...at('big'), ...at('small')].map((r) => node(r, ['g']))]),
    undefined,
    undefined,
    undefined,
    undefined,
    { placeOf: (n) => (n.id.startsWith('small') ? 'small' : 'big') },
  )
  try {
    const big = await h.worker(8, 'b', 'big')
    const small = await h.worker(4, 's', 'small')
    const g = h.o.execute({ ...h.req('g'), platform: 'big' })
    expect(await Promise.all([big.batches(), small.batches()])).toEqual([[['g']], [['g']]])
    await big.finish('g', big.orders[0]!.runKey)
    await small.finish('g', small.orders[0]!.runKey)
    await g
  } finally {
    await h.stop()
  }
})

// A copy made the first worker's forgotten, so readers of other sets had it
// made back there: 6 libraries and 18 apps took 105 runs (12-21).
it('uncached tasks read in many sets each run at most once a worker', async () => {
  const libs = Array.from({ length: 6 }, (_, i) => `l${i}`)
  const apps = Array.from({ length: 18 }, (_, i) => `a${i}`)
  const h = await harness(
    new Map([
      ...libs.map((l) => node(l)),
      ...apps.map((x, i) =>
        node(
          x,
          [0, 1, 3].map((k) => libs[(i + k) % 6]!),
        ),
      ),
    ]),
  )
  try {
    const sent: [string[], string[]] = [[], []]
    void serving(await h.worker(2, 'a'), sent[0])
    void serving(await h.worker(2, 'b'), sent[1])
    await Promise.all(libs.map((l) => h.o.execute(h.req(l))))
    const got = await Promise.all(apps.map((x) => h.o.execute(h.req(x))))
    expect(got.every((r) => r.exitCode === 0)).toBe(true)
    for (const s of sent) expect(s.length).toBe(new Set(s).size)
  } finally {
    await h.stop()
  }
})

// Every test shard depends, through install, on an uncached sandboxed
// version check: pinned to its worker, the run's mac shards waited on a
// linux worker for 12 minutes (#4425's CI). A sandbox with no write grant
// leaves no file, so nothing follows it.
it('an uncached sandboxed task with no write grant leaves nothing: its dependant goes anywhere', async () => {
  const gate = (id: string) =>
    [
      id,
      {
        id,
        deps: [],
        projectDir: '/ws',
        config: { exec: { command: 'x', sandbox: { allow: { read: ['.'] } } } },
      },
    ] as unknown as readonly [string, TaskNode]
  const h = await harness(new Map([gate('g'), node('x'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'))
    await g
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    void h.o.execute(h.req('u'))
    expect(await b.batches()).toEqual([['u']])
  } finally {
    await h.stop()
  }
})

/** An uncached task with its own `exec` and config. */
const uncached = (
  id: string,
  deps: string[],
  exec: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
) =>
  [
    id,
    { id, deps, projectDir: '/ws', config: { ...config, exec: { command: 'x', ...exec } } },
  ] as unknown as readonly [string, TaskNode]
const NO_WRITE = { sandbox: { allow: { read: ['.'] } } }
const SERVER = { persistent: { readyWhen: 'up' } }

// Idle workers started a library's publish while the first still ran: one
// version went out three times, or the registry refused the second (12-24).
it('an uncached task that declares no files runs once, whatever waits for it', async () => {
  const readers = ['r1', 'r2', 'r3', 'r4']
  const h = await harness(
    new Map([
      uncached('g', [], {}, { outputs: { files: [] } }),
      ...readers.map((r) => node(r, ['g'])),
    ]),
  )
  try {
    const a = await h.worker(1, 'a')
    const b = await h.worker(1, 'b')
    const sent: [string[], string[]] = [[], []]
    void serving(a, sent[0])
    void serving(b, sent[1])
    await h.o.execute(h.req('g'))
    await Promise.all(readers.map((r) => h.o.execute(h.req(r))))
    expect(sent.flat().sort()).toEqual(['g', ...readers])
    expect(sent.every((s) => s.length > 0)).toBe(true)
  } finally {
    await h.stop()
  }
})

// Each worker starts its own database: a sandboxed migration ran on one, and
// the tests on the others met no tables (12-24).
it.each([
  ['sandboxed with no write grant', NO_WRITE, {}],
  ['declaring no files', {}, { outputs: { files: [] } }],
])(
  'a migration %s runs on each worker whose server a task after it uses',
  async (_, exec, config) => {
    const h = await harness(
      new Map([
        uncached('db', [], SERVER),
        uncached('g', ['db'], exec, config),
        node('x'),
        node('u', ['db', 'g']),
      ]),
    )
    try {
      const a = await h.worker(1, 'a')
      const g = h.o.execute(h.req('g'))
      expect(await a.batches()).toEqual([['g']])
      await a.finish('g', runKey(R, 'g'))
      await g
      void h.o.execute(h.req('x'))
      expect(await a.batches()).toEqual([['x']])
      const b = await h.worker(1, 'b')
      void h.o.execute(h.req('u'))
      expect(await b.batches()).toEqual([['g']])
      await b.finish('g', runKey(R, 'g', 1))
      expect(await b.batches()).toEqual([['u']])
    } finally {
      await h.stop()
    }
  },
)

it('a task that used a server leaves nothing a task without that server needs', async () => {
  const h = await harness(
    new Map([
      uncached('db', [], SERVER),
      uncached('e2e', ['db'], NO_WRITE),
      node('x'),
      node('u', ['e2e']),
    ]),
  )
  try {
    const a = await h.worker(1, 'a')
    const e2e = h.o.execute(h.req('e2e'))
    expect(await a.batches()).toEqual([['e2e']])
    await a.finish('e2e', runKey(R, 'e2e'))
    await e2e
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    void h.o.execute(h.req('u'))
    expect(await b.batches()).toEqual([['u']])
  } finally {
    await h.stop()
  }
})

// `u` needs only the files of `gen`, but a copy of `gen` needs the tables.
// Its server, said unused before, stayed up and booked until the run ended.
it('a copy that needs a migration has it run there first, then its server stops', async () => {
  const toB: string[] = []
  let noting = false
  const servers = [{ id: 'db', cores: 0.5 }]
  const h = await harness(
    new Map([
      uncached('db', [], SERVER),
      uncached('g', ['db'], NO_WRITE),
      node('gen', ['db', 'g']),
      node('x'),
      node('y'),
      node('u', ['gen']),
    ]),
    (id) => ({
      cores: id === 'y' ? 1.5 : 1,
      memory: 10,
      ...(id.startsWith('g') ? { servers } : {}),
    }),
    undefined,
    undefined,
    (id) => (id === 'x' || id === 'y' ? 60_000 : 1000),
    {
      sending: async (_, body) => {
        const m = body as { type: string; tasks?: { task: string }[] }
        if (!noting) return
        if (m.type === 'batch') toB.push(...m.tasks!.map((t) => t.task))
        if (m.type === 'unserve') toB.push('unserve')
      },
    },
  )
  try {
    const a = await h.worker(1, 'a')
    for (const id of ['g', 'gen']) {
      const done = h.o.execute(h.req(id))
      expect(await a.batches()).toEqual([[id]])
      await a.finish(id, runKey(R, id))
      await done
    }
    h.o.unneeded('db')
    void h.o.execute(h.req('x'))
    expect(await a.batches()).toEqual([['x']])
    noting = true
    const w = await h.worker(2, 'b')
    void h.o.execute(h.req('u'))
    expect(await w.batches()).toEqual([['g']])
    // It takes the room between the two copies: the tables stay up for the second.
    void h.o.execute(h.req('y'))
    await w.finish('g', runKey(R, 'g', 1))
    expect(await w.batches()).toEqual([['y']])
    await w.finish('y', runKey(R, 'y'))
    expect(await w.batches()).toEqual([['gen']])
    expect(toB).not.toContain('unserve')
    await w.finish('gen', runKey(R, 'gen', 1))
    expect(await w.batches()).toEqual([['u']])
    for (let n = 0; n < 40 && !toB.includes('unserve'); n++) await Bun.sleep(25)
    expect(toB.filter((m) => m === 'unserve')).toHaveLength(1)
  } finally {
    await h.stop()
  }
})

const ANYWHERE_ELSE = { root: '/ws', apart: () => true }
it('a task needs what a server it uses was set up with, and refuses a place without it', () => {
  const [, u] = uncached('u', ['web'])
  const nodes = new Map([
    uncached('db', [], SERVER),
    uncached('g', ['db'], { ...NO_WRITE, worker: 'big' }),
    uncached('web', ['g'], SERVER),
    ['u', u] as const,
  ])
  expect(apart(nodes, ANYWHERE_ELSE)).toEqual({ upstream: 'g', dependant: 'u' })
  // Published from the worker that may: what follows it runs anywhere.
  const once = new Map([
    uncached('g', [], { worker: 'big' }, { outputs: { files: [] } }),
    uncached('u', ['g']),
  ])
  expect(apart(once, ANYWHERE_ELSE)).toBeUndefined()
})

// A Linux bundle behind a cached Mac build was refused for the setup that
// build alone reads (2026-12-24).
it('a setup of another worker type is not needed behind the cached task that reads it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-apart-'))
  await mkdir(path.join(root, 'web'))
  await symlink('../lib/gen', path.join(root, 'web', 'linked'))
  await mkdir(path.join(root, 'app'))
  await symlink(path.join(root, 'lib', 'gen'), path.join(root, 'app', 'whole'))
  Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
  Bun.spawnSync(['git', 'add', '-A'], { cwd: root })
  const at = {
    root,
    apart: (up: TaskNode, d: TaskNode) => up.config.exec?.worker !== d.config.exec?.worker,
  }
  const MAC = { worker: 'mac' }
  const gen = (glob: string) => ({ outputs: { files: [glob] } })
  const reads = (...workspaceFiles: string[]) => ({
    cache: true,
    inputs: { files: ['src/**'], workspaceFiles, tasks: [] as string[] },
  })
  const run = (
    bundle: Record<string, unknown>,
    { setup = gen('gen/**'), build = { cache: true }, server = {} } = {},
  ) => {
    const nodes = [
      uncached('setup', [], MAC, setup),
      uncached('build', ['setup'], MAC, build),
      uncached('web', ['build'], SERVER, { ...reads('lib/dist/**'), cache: false, ...server }),
      uncached('bundle', ['web'], {}, bundle),
    ].map(([id, n]) => {
      const projectDir = path.join(root, id === 'bundle' ? 'web' : 'lib')
      return [id, { ...n, projectDir }] as const
    })
    return apart(new Map(nodes), at)
  }
  const refused = { upstream: 'setup', dependant: 'bundle' }
  try {
    expect(run(reads('lib/dist/**'))).toBeUndefined()
    // What may read the setup's files is refused still, however it says so.
    for (const glob of [
      'lib/gen/v',
      'lib/**',
      './lib/gen/**',
      'web/linked/**',
      'web/**',
      'app/whole/**',
    ])
      expect(run(reads(glob))).toEqual(refused)
    expect(run(reads('lib/gen/v'), { setup: gen('gen/') })).toEqual(refused)
    expect(run(reads('lib/dist/**'), { setup: {} as never })).toEqual(refused)
    expect(run({})).toEqual(refused)
    // Its key folds the setup's, so it may read those files unnamed: saved
    // without them, the build went out wrong (2026-12-24).
    for (const inputs of [{ files: ['src/**'] }, { files: ['src/**'], tasks: ['build'] }])
      expect(run({ cache: true, inputs })).toEqual(refused)
    expect(run(reads('lib/dist/**'), { server: reads('lib/gen/v') })).toEqual(refused)
    // An uncached build's files don't travel: it is made beside the bundle, and its setup too.
    expect(run(reads('lib/dist/**'), { build: { cache: false } })).toEqual(refused)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A dependant's sandbox list was walked on the orchestrator, so it waited
// for each upstream's files to come home (2.6 s after a docs build, main
// f04866b). Its order names the dependencies; the worker lists their files.
it('an order names the dependencies a sandbox may read, not their files', async () => {
  const boxed = [
    'u',
    { id: 'u', deps: [], projectDir: '/ws', config: { exec: { command: 'x', sandbox: {} } } },
  ] as unknown as readonly [string, TaskNode]
  const h = await harness(new Map([boxed]))
  try {
    const a = await h.worker(1, 'a')
    void h.o.execute({
      ...h.req('u'),
      sandbox: {
        config: {},
        baseAllowRead: [],
        baseDenyRead: [],
        reportWithin: [],
        reportLinked: [],
        dependencyReads: ['/ws/tools/out'],
        readableDeps: [
          {
            taskId: 'tools#node',
            projectDir: '/ws/tools',
            outputs: { files: ['out/**'], workspaceFiles: [] },
          },
        ],
      },
    } as unknown as Parameters<typeof h.o.execute>[0])
    await a.batches()
    expect(a.orders[0]!.sandbox).toEqual({
      config: {},
      readable: [{ task: 'tools#node', project: 'tools', files: ['out/**'] }],
    })
  } finally {
    await h.stop()
  }
})

// Main 0c7607b: the run's last task, a test shard that declares no output,
// ended here 0.5 s after its worker said so, its entry read back for
// nothing: its log is all it leaves. Sent with its end, it ends here at once.
for (const sent of [true, false]) {
  it(
    sent
      ? 'a task with no declared output ends on its worker’s word, nothing read back'
      : 'CONTROL: with no output sent, its entry is read back',
    async () => {
      const h = await harness(new Map([node('t')]))
      try {
        const a = await h.worker(1, 'a')
        const t = h.o.execute(h.req('t'))
        await a.batches()
        await a.finish(
          't',
          'k-t',
          { exitCode: 0, durationMs: 1 },
          sent ? { log: [{ text: 'ran\n', err: false }] } : {},
        )
        const res = await t
        expect([res.stdout, res.outputs?.kind ?? 'disk', h.store.restored]).toEqual(
          sent ? ['ran\n', 'disk', []] : ['t out\n', 'disk', ['k-t']],
        )
      } finally {
        await h.stop()
      }
    },
  )
}

// A task ended here only once its files were here: the task that needed them
// on a worker started 2.6 s late behind a 91 MB docs build (main f04866b).
// Asked to let them trail, it ends with the output its worker sent, and a
// dependant's files land after its own.
for (const sent of [true, false]) {
  it(
    sent
      ? 'a trailing task ends before its files are here, and a dependant’s land after them'
      : 'CONTROL: with no output sent, it ends once its entry is read',
    async () => {
      const h = await harness(new Map([node('g'), node('u', ['g'])]))
      try {
        const laid: string[] = []
        let release = (): void => {}
        const gate = new Promise<void>((r) => (release = r))
        const restore = h.store.artifacts.restore.bind(h.store.artifacts)
        const asked: string[] = []
        h.store.artifacts.restore = async (key, task) => {
          asked.push(task.id)
          if (task.id === 'g') await gate
          return restore(key, {
            ...task,
            async before() {
              await task.before?.()
              laid.push(task.id)
            },
          })
        }
        const a = await h.worker(2, 'a')
        const g = h.o.execute({ ...h.req('g'), download: 'trailing' })
        expect(await a.batches()).toEqual([['g']])
        expect(a.orders[0]!.trail).toBe(true)
        await a.finish(
          'g',
          runKey(R, 'g'),
          { exitCode: 0, durationMs: 1 },
          sent ? { log: [{ text: 'made\n', err: false }] } : {},
        )
        if (!sent) {
          const first = await Promise.race([g, Bun.sleep(100).then(() => 'waiting' as const)])
          expect([first, laid]).toEqual(['waiting', []])
          release()
          expect((await g).outputs?.kind).toBe('disk')
          return
        }
        const res = await g
        expect([res.stdout, res.outputs?.kind, laid]).toEqual(['made\n', 'trailing', []])
        const u = h.o.execute(h.req('u'))
        expect(await a.batches()).toEqual([['u']])
        await a.finish('u', runKey(R, 'u'))
        await Bun.sleep(100)
        // Downloaded meanwhile: one after another, a chain took the sum of them.
        expect([asked, laid]).toEqual([['g', 'u'], []])
        release()
        if (res.outputs?.kind === 'trailing') await res.outputs.landed
        await u
        expect(laid).toEqual(['g', 'u'])
      } finally {
        await h.stop()
      }
    },
  )
}

it('an uncached task’s dependant on another platform has it made again on a worker of that one', async () => {
  const h = await harness(new Map([node('g', [], 'linux-x64'), node('u', ['g'], 'darwin-arm64')]))
  try {
    const linux = await h.worker(2, 'l', 'linux-x64')
    const g = h.o.execute({ ...h.req('g'), platform: 'linux-x64' })
    expect(await linux.batches()).toEqual([['g']])
    await linux.finish('g', runKey(R, 'g'))
    await g
    const mac = await h.worker(2, 'm', 'darwin-arm64')
    await Bun.sleep(50)
    const u = h.o.execute({ ...h.req('u'), platform: 'darwin-arm64' })
    expect(await mac.batches()).toEqual([['g']])
    await mac.finish('g', runKey(R, 'g', 1))
    expect(await mac.batches()).toEqual([['u']])
    await mac.finish('u', runKey(R, 'u'))
    expect((await u).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
})

it('a cached task’s dependant goes wherever it fits: a cache carries its outputs', async () => {
  const cached = (id: string, deps: string[] = []) =>
    [
      id,
      {
        id,
        deps,
        projectDir: '/ws',
        config: { exec: { command: 'x' }, outputs: { files: ['out/**'] }, cache: true },
      },
    ] as unknown as readonly [string, TaskNode]
  const h = await harness(new Map([cached('g'), cached('x'), cached('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g', 'k-g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g')
    await g
    void h.o.execute(h.req('x', 'k-x'))
    expect(await a.batches()).toEqual([['x']])
    const b = await h.worker(1, 'b')
    void h.o.execute(h.req('u', 'k-u'))
    expect(await b.batches()).toEqual([['u']])
  } finally {
    await h.stop()
  }
})

// A worker asked the remote before each upload (a HEAD per task on
// turboCache()), though the run's probe had found the key in no cache:
// requests the Vercel free tier's 300 a minute refused (2026-10-25).
it('a worker uploads a key the run found missing, and its run key, asking the remote nothing first', async () => {
  const h = await harness(new Map([node('t'), node('u')]))
  try {
    const a = await h.worker(2)
    h.o.missed = new Set(['t'])
    void h.o.execute(h.req('t', 'k-t'))
    void h.o.execute(h.req('u', 'k-u'))
    expect((await a.batches()).flat().sort()).toEqual(['t', 'u'])
    const of = (id: string) => a.orders.find((o) => o.task === id)
    expect(of('t')?.absent).toBe(true)
    expect(of('u')?.absent).toBeUndefined()
  } finally {
    await h.stop()
  }
  const root = await checkout()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const saved: [string, boolean | undefined][] = []
    const artifacts: TaskArtifacts = {
      async save(key, _task, run) {
        saved.push([key, run.absent])
      },
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        return null
      },
    }
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order = (task: string, command: string, absent: boolean): RunOrder => ({
      task,
      key: `k-${task}`,
      runKey: runKey(R, task),
      ...(absent ? { absent: true as const } : {}),
      deps: [],
      nested: [],
      command,
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    const tasks = [order('t', 'true', true), order('u', 'true', false), order('v', 'exit 1', false)]
    let ended = 0
    for (let i = 0; i < 100 && ended < tasks.length; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 3,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks })
        } else if (m.type === 'end' && ++ended === tasks.length)
          await o.send(from, { type: 'exit' })
      }
    expect(await code).toBe(0)
    expect(new Map(saved)).toEqual(
      new Map<string, boolean | undefined>([
        ['k-t', true],
        ['k-u', undefined],
        [runKey(R, 'v'), true],
      ]),
    )
  } finally {
    await served.stop()
  }
})

// A build over the cache server's upload limit was its worker's fault: it was
// built again on a second one, and both left the run (12-22).
it('ends a task no remote can take once: failed, or passed where nothing reads its files', async () => {
  const root = await checkout()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const saved: [string, number][] = []
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save(key, task) {
          saved.push([key, task.outputs.files.length])
        },
        output: async () => null,
        restore: async () => null,
        share: async () => false,
        resend: async () => false,
        uploaded: async (key) => key !== 'k-big' && key !== 'k-spare',
        refused: async () => 'over the limit',
      }),
    })
    const order = (task: string, more: Partial<RunOrder> = {}): RunOrder => ({
      task,
      key: `k-${task}`,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      command: 'mkdir -p dist && echo x > dist/x',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: ['dist/**'], workspaceFiles: [] },
      cores: 1,
      memory: 0,
      ...more,
    })
    const ends = new Map<string, unknown>()
    const send = [order('big'), order('spare', { spare: true }), order('ok')]
    let to: string | undefined
    for (let i = 0; i < 100 && ends.size < 3; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; task: string; key: string; result: never }
        const next = (): Promise<unknown> =>
          o.send(to!, {
            type: 'batch',
            n: 4 - send.length,
            root,
            realRoot: root,
            tasks: [send.shift()!],
          })
        if (from === 'relay' && m.type === 'joined') {
          to = m.id!
          await o.send(to, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await next()
        } else if (m.type === 'end') {
          const { exitCode, unsent } = m.result as { exitCode: number; unsent?: string }
          ends.set(m.task, [exitCode, unsent, m.key.startsWith('k-')])
          await (send.length > 0 ? next() : o.send(from, { type: 'exit' }))
        }
      }
    expect(await code).toBe(0)
    expect(Object.fromEntries(ends)).toEqual({
      big: [1, undefined, false],
      spare: [0, 'over the limit', false],
      ok: [0, undefined, true],
    })
    // The log alone, under a key no later run asks for.
    expect(saved.map(([, files]) => files)).toEqual([1, 0, 1, 0, 1])
  } finally {
    await served.stop()
  }
})

// A worker whose checkout held an untracked file under a task's inputs
// built with it, and saved the entry under the run's clean key: every later
// run restored it (2026-11-07). The orchestrator refuses one its key reads.
it('a worker saves under the run key a task whose project holds an untracked file', async () => {
  const root = await checkout()
  await mkdir(path.join(root, 'c'))
  for (const f of ['a/src/zz.txt', 'b/out/old.txt', 'd/x.log', 'e/inner/n.txt'])
    await mkdir(path.dirname(path.join(root, f)), { recursive: true }).then(() =>
      writeFile(path.join(root, f), 'STALE\n'),
    )
  await writeFile(path.join(root, '.gitignore'), '*.log\n')
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const saved: string[] = []
    const artifacts: TaskArtifacts = {
      async save(key) {
        saved.push(key)
      },
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        return null
      },
    }
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const WRITE = 'mkdir -p out && echo o > out/o.txt'
    // Each writes its declared output: one that writes none fails.
    const order = (
      task: string,
      project: string,
      command = WRITE,
      nested: string[] = [],
    ): RunOrder => ({
      task,
      key: `k-${task}`,
      runKey: runKey(R, task),
      deps: [],
      nested,
      command,
      cwd: project,
      project,
      env: {},
      outputs: { files: ['out/**'], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    // b's stray is its own output; c leaves a new file, which the run holds
    // to c's inputs; d's is ignored; e's is a nested project's.
    const tasks = [
      order('a', 'a'),
      order('b', 'b'),
      order('c', 'c', `echo new > new.txt && ${WRITE}`),
      order('d', 'd'),
      order('e', 'e', WRITE, ['e/inner']),
    ]
    const ends = new Map<string, unknown>()
    for (let i = 0; i < 100 && ends.size < tasks.length; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as {
          type: string
          id?: string
          task?: string
          result?: { changed?: string[] }
        }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 5,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks })
        } else if (m.type === 'end') {
          ends.set(m.task!, m.result?.changed)
          if (ends.size === tasks.length) await o.send(from, { type: 'exit' })
        }
      }
    expect(await code).toBe(0)
    expect(saved.sort()).toEqual([runKey(R, 'a'), runKey(R, 'c'), 'k-b', 'k-d', 'k-e'].sort())
    expect(ends.get('a')).toEqual(['a/src/zz.txt'])
  } finally {
    await served.stop()
  }
})

// A failed upload was quiet: the task's files stayed on its worker and its
// log rode the socket. Its dependants then waited on that worker alone.
it('a worker faults a task no remote took the upload of, and ends the rest', async () => {
  const root = await checkout()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const artifacts: TaskArtifacts = {
      async save() {},
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        return null
      },
      async uploaded(key) {
        return key === 'k-t' ? false : key === 'k-u' ? true : undefined
      },
    }
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order = (task: string): RunOrder => ({
      task,
      key: `k-${task}`,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      command: `echo ${task}`,
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    const tasks = [order('t'), order('u'), order('v')]
    const ends = new Map<string, WiredResult>()
    const faults = new Map<string, string>()
    for (let i = 0; i < 100 && ends.size + faults.size < tasks.length; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as {
          type: string
          id?: string
          task?: string
          reason?: string
          result?: WiredResult
        }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 3,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks })
        } else if (m.type === 'end' || m.type === 'fault') {
          if (m.type === 'end') ends.set(m.task!, m.result!)
          else faults.set(m.task!, m.reason!)
          if (ends.size + faults.size === tasks.length) await o.send(from, { type: 'exit' })
        }
      }
    expect(await code).toBe(0)
    expect([...faults]).toEqual([
      ['t', "no remote cache took its entry k-t (this worker's log says why)"],
    ])
    expect([...ends.keys()].sort()).toEqual(['u', 'v'])
  } finally {
    await served.stop()
  }
})

// Under `--force` a held key kept its entry, and the orchestrator restored
// the bytes the run bypassed over the ones its worker built (2026-10-25).
it('a forced run’s order is fresh, and its worker saves a success under the run key too', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    void h.o.execute({ ...h.req('t', 'k-t'), refresh: true } as ExecuteRequest)
    expect(await a.batches()).toEqual([['t']])
    expect(a.orders[0]).toMatchObject({ key: 'k-t', fresh: true })
  } finally {
    await h.stop()
  }
  const root = await checkout()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const saved: string[] = []
    const artifacts: TaskArtifacts = {
      async save(key) {
        saved.push(key)
      },
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        return null
      },
    }
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      fresh: true,
      deps: [],
      nested: [],
      command: 'true',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    let ended: string | undefined
    for (let i = 0; i < 100 && ended === undefined; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; key?: string }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') {
          ended = m.key
          await o.send(from, { type: 'exit' })
        }
      }
    expect(await code).toBe(0)
    expect(saved).toEqual(['k-t', runKey(R, 't')])
    expect(ended).toBe(runKey(R, 't'))
  } finally {
    await served.stop()
  }
})

it('a worker’s output is saved and replayed in the order the task wrote it', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    const seen: string[] = []
    const t = h.o.execute({
      ...h.req('t', 'k-t'),
      onStdout: (s: string) => seen.push(`out ${s}`),
      onStderr: (s: string) => seen.push(`err ${s}`),
    } as ExecuteRequest)
    expect(await a.batches()).toEqual([['t']])
    h.store.saved.set('k-t', [
      { text: 'a\n', err: false },
      { text: 'b\n', err: true },
      { text: 'c\n', err: false },
    ])
    await a.say({ type: 'end', task: 't', key: 'k-t', result: { exitCode: 0, durationMs: 1 } })
    const got = await t
    expect(seen).toEqual(['out a\n', 'err b\n', 'out c\n'])
    expect([got.stdout, got.stderr]).toEqual(['a\nc\n', 'b\n'])
  } finally {
    await h.stop()
  }
  const root = await tmp()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    let output: readonly CapturedChunk[] = []
    const artifacts: TaskArtifacts = {
      async save(_key, _task, run) {
        output = run.output
      },
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        return null
      },
    }
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order: RunOrder = {
      task: 't',
      key: 'k-t',
      runKey: runKey(R, 't'),
      deps: [],
      nested: [],
      command: 'echo a; sleep 0.2; echo b >&2; sleep 0.2; echo c',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    let ended = false
    for (let i = 0; i < 100 && !ended; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') {
          ended = true
          await o.send(from, { type: 'exit' })
        }
      }
    expect(await code).toBe(0)
    expect(output).toEqual([
      { text: 'a\n', err: false },
      { text: 'b\n', err: true },
      { text: 'c\n', err: false },
    ])
  } finally {
    await served.stop()
  }
})

// Two tasks begun together needing one dependency: the one whose order
// did not carry it ran before the other had restored it (2026-10-22).
it('a worker restores a dependency once, before any task that needs it runs', async () => {
  const root = await tmp()
  const served = servedRelay()
  const url = served.url
  try {
    const o = sealOrchestrator(
      await join(url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    let restores = 0
    const artifacts: TaskArtifacts = {
      async save() {},
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        restores++
        await Bun.sleep(100)
        await writeFile(path.join(root, 'dep.txt'), 'd')
        return []
      },
    }
    const code = runWorker({
      relay: url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order = (task: string): RunOrder => ({
      task,
      runKey: runKey(R, task),
      deps: [
        {
          task: 'd',
          key: 'k-d',
          project: '',
          outputs: { files: ['dep.txt'], workspaceFiles: [] },
          nested: [],
        },
      ],
      nested: [],
      command: 'test -f dep.txt',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    const ends: { task: string; exitCode: number }[] = []
    for (let i = 0; i < 100 && ends.length < 2; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as {
          type: string
          id?: string
          task?: string
          result?: { exitCode: number }
        }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [order('t1'), order('t2')],
          })
        } else if (m.type === 'end') {
          ends.push({ task: m.task!, exitCode: m.result!.exitCode })
          if (ends.length === 2) await o.send(from, { type: 'exit' })
        }
      }
    }
    expect(await code).toBe(0)
    expect(ends.toSorted((x, y) => x.task.localeCompare(y.task))).toEqual([
      { task: 't1', exitCode: 0 },
      { task: 't2', exitCode: 0 },
    ])
    expect(restores).toBe(1)
  } finally {
    await served.stop()
  }
})

// A dependency in no cache the worker read was its fault: each worker it
// reached was dropped, and the run waited on one that never came
// (2026-10-24).
it('a worker fails a task whose dependency is in no cache it reads, and stays', async () => {
  const root = await tmp()
  const served = servedRelay()
  const url = served.url
  try {
    const o = sealOrchestrator(
      await join(url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const saved: string[] = []
    const artifacts: TaskArtifacts = {
      async save(key) {
        saved.push(key)
      },
      async output() {
        return null
      },
      async share() {
        return false
      },
      async resend() {
        return false
      },
      async restore() {
        return null
      },
    }
    const code = runWorker({
      relay: url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => artifacts,
    })
    const order: RunOrder = {
      task: 't1',
      key: 'k-t1',
      runKey: runKey(R, 't1'),
      deps: [
        {
          task: 'd',
          key: 'k-d',
          project: '',
          outputs: { files: ['dep.txt'], workspaceFiles: [] },
          nested: [],
        },
      ],
      nested: [],
      command: 'true',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    const got: { type: string; key?: string; result?: { exitCode: number } }[] = []
    for (let i = 0; i < 100 && got.length === 0; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; key?: string; result?: { exitCode: number } }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end' || m.type === 'fault') {
          got.push(m)
          await o.send(from, { type: 'exit' })
        }
      }
    }
    expect(await code).toBe(0)
    expect(got).toMatchObject([
      { type: 'end', key: runKey(R, 't1'), result: { exitCode: 1, unread: ['k-d'] } },
    ])
    expect(saved).toEqual([runKey(R, 't1')])
  } finally {
    await served.stop()
  }
})

// A task whose outputs overlap a restored dependency's cleared its files,
// and a later task that needed them ran without them: the worker still
// counted them restored (2026-10-22).
it('a worker restores a dependency again after a task cleared its files', async () => {
  const root = await tmp()
  const served = servedRelay()
  const url = served.url
  try {
    const o = sealOrchestrator(
      await join(url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    let restores = 0
    const code = runWorker({
      relay: url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(_key, task) {
          restores++
          await task.before?.()
          await mkdir(path.join(root, 'p/dist'), { recursive: true })
          await writeFile(path.join(root, 'p/dist/a.txt'), 'd')
          return []
        },
      }),
    })
    const dist: RunOrder['outputs'] = { files: ['dist/**'], workspaceFiles: [] }
    const order = (
      task: string,
      deps: boolean,
      outputs: RunOrder['outputs'] = { files: [], workspaceFiles: [] },
    ) =>
      ({
        task,
        runKey: runKey(R, task),
        deps: deps ? [{ task: 'd', key: 'k-d', project: 'p', outputs: dist, nested: [] }] : [],
        nested: [],
        command: deps ? 'test -f p/dist/a.txt' : 'true',
        cwd: '',
        project: 'p',
        env: {},
        outputs,
        cores: 1,
        memory: 0,
      }) as RunOrder
    const tasks = [order('t1', true), order('t2', false, dist), order('t3', true)]
    const ends: { task: string; exitCode: number }[] = []
    for (let i = 0; i < 100 && ends.length < 3; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as {
          type: string
          id?: string
          task?: string
          result?: { exitCode: number }
        }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [tasks[0]!] })
        } else if (m.type === 'end') {
          ends.push({ task: m.task!, exitCode: m.result!.exitCode })
          // One at a time, as the run sends a worker of 1 core.
          if (ends.length === 3) await o.send(from, { type: 'exit' })
          else
            await o.send(from, {
              type: 'batch',
              n: 1,
              root,
              realRoot: root,
              tasks: [tasks[ends.length]!],
            })
        }
      }
    }
    expect(await code).toBe(0)
    expect(ends).toEqual([
      { task: 't1', exitCode: 0 },
      { task: 't2', exitCode: 0 },
      { task: 't3', exitCode: 0 },
    ])
    expect(restores).toBe(2)
  } finally {
    await served.stop()
  }
})

// A file left under a dependency's outputs (an earlier run's, a checkout the
// worker reuses) stayed beside its restore, unlike a hit's here: the
// dependant read it, and its entry replayed it everywhere (2026-12-19).
it('a worker lays a dependency’s outputs exactly as its entry holds them', async () => {
  const root = await tmp()
  await mkdir(path.join(root, 'p/dist'), { recursive: true })
  await mkdir(path.join(root, 'p/n/dist'), { recursive: true })
  await mkdir(path.join(root, 'p/dist/types'), { recursive: true })
  await writeFile(path.join(root, 'p/dist/stale.txt'), 'old')
  await writeFile(path.join(root, 'p/dist/types/stale.d.ts'), 'old')
  await writeFile(path.join(root, 'p/n/dist/kept.txt'), 'nested')
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(key, task) {
          await task.before?.()
          await mkdir(path.join(root, 'p/dist/types'), { recursive: true })
          await writeFile(
            path.join(root, key === 'k-d' ? 'p/dist/a.txt' : 'p/dist/types/t.d.ts'),
            'd',
          )
          return []
        },
      }),
    })
    const order = {
      task: 't',
      runKey: runKey(R, 't'),
      deps: [
        {
          task: 'd',
          key: 'k-d',
          project: 'p',
          outputs: { files: ['**/dist/**'], workspaceFiles: [] },
          nested: ['p/n'],
        },
        // Over the first's outputs, as an additive task's are.
        {
          task: 'd2',
          key: 'k-d2',
          project: 'p',
          outputs: { files: ['dist/types/**'], workspaceFiles: [] },
          nested: [],
        },
      ],
      nested: [],
      command: 'find p/dist -type f | sort > seen.txt && test -f p/n/dist/kept.txt',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    } as unknown as RunOrder
    let end: number | undefined
    for (let i = 0; i < 100 && end === undefined; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; result?: { exitCode: number } }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') {
          end = m.result!.exitCode
          await o.send(from, { type: 'exit' })
        }
      }
    }
    expect(await code).toBe(0)
    expect([end, await readFile(path.join(root, 'seen.txt'), 'utf8')]).toEqual([
      0,
      'p/dist/a.txt\np/dist/types/t.d.ts\n',
    ])
  } finally {
    await served.stop()
  }
})

it('a worker asks for its dependencies’ entries at once and lays them in order', async () => {
  const root = await tmp()
  await mkdir(path.join(root, 'p/dist'), { recursive: true })
  await mkdir(path.join(root, 'p/n/dist'), { recursive: true })
  await mkdir(path.join(root, 'p/dist/types'), { recursive: true })
  await writeFile(path.join(root, 'p/dist/stale.txt'), 'old')
  await writeFile(path.join(root, 'p/dist/types/stale.d.ts'), 'old')
  await writeFile(path.join(root, 'p/n/dist/kept.txt'), 'nested')
  const seen: string[] = []
  const second = Promise.withResolvers<void>()
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(key, task) {
          seen.push(`ask ${key}`)
          // The first one's download ends only after the second's is asked for.
          if (key === 'k-d') await Promise.race([second.promise, Bun.sleep(1000)])
          else second.resolve()
          await task.before?.()
          seen.push(`lay ${key}`)
          await mkdir(path.join(root, 'p/dist/types'), { recursive: true })
          await writeFile(
            path.join(root, key === 'k-d' ? 'p/dist/a.txt' : 'p/dist/types/t.d.ts'),
            'd',
          )
          return []
        },
      }),
    })
    const order = {
      task: 't',
      runKey: runKey(R, 't'),
      deps: [
        {
          task: 'd',
          key: 'k-d',
          project: 'p',
          outputs: { files: ['**/dist/**'], workspaceFiles: [] },
          nested: ['p/n'],
        },
        // Over the first's outputs, as an additive task's are.
        {
          task: 'd2',
          key: 'k-d2',
          project: 'p',
          outputs: { files: ['dist/types/**'], workspaceFiles: [] },
          nested: [],
        },
      ],
      nested: [],
      command: 'find p/dist -type f | sort > seen.txt && test -f p/n/dist/kept.txt',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    } as unknown as RunOrder
    let end: number | undefined
    for (let i = 0; i < 100 && end === undefined; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; result?: { exitCode: number } }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') {
          end = m.result!.exitCode
          await o.send(from, { type: 'exit' })
        }
      }
    }
    expect(await code).toBe(0)
    expect([end, await readFile(path.join(root, 'seen.txt'), 'utf8')]).toEqual([
      0,
      'p/dist/a.txt\np/dist/types/t.d.ts\n',
    ])
    expect(seen).toEqual(['ask k-d', 'ask k-d2', 'lay k-d', 'lay k-d2'])
  } finally {
    await served.stop()
  }
})

it('a worker lays the other dependencies before it says one is in no cache', async () => {
  const root = await tmp()
  await mkdir(path.join(root, 'p/dist'), { recursive: true })
  await mkdir(path.join(root, 'p/n/dist'), { recursive: true })
  await mkdir(path.join(root, 'p/dist/types'), { recursive: true })
  await writeFile(path.join(root, 'p/dist/stale.txt'), 'old')
  await writeFile(path.join(root, 'p/dist/types/stale.d.ts'), 'old')
  await writeFile(path.join(root, 'p/n/dist/kept.txt'), 'nested')
  const seen: string[] = []
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(key, task) {
          if (key === 'k-d') return null
          await Bun.sleep(300)
          await task.before?.()
          seen.push(`lay ${key}`)
          await mkdir(path.join(root, 'p/dist/types'), { recursive: true })
          await writeFile(
            path.join(root, key === 'k-d' ? 'p/dist/a.txt' : 'p/dist/types/t.d.ts'),
            'd',
          )
          return []
        },
      }),
    })
    const order = {
      task: 't',
      runKey: runKey(R, 't'),
      deps: [
        {
          task: 'd',
          key: 'k-d',
          project: 'p',
          outputs: { files: ['**/dist/**'], workspaceFiles: [] },
          nested: ['p/n'],
        },
        // Over the first's outputs, as an additive task's are.
        {
          task: 'd2',
          key: 'k-d2',
          project: 'p',
          outputs: { files: ['dist/types/**'], workspaceFiles: [] },
          nested: [],
        },
      ],
      nested: [],
      command: 'find p/dist -type f | sort > seen.txt && test -f p/n/dist/kept.txt',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    } as unknown as RunOrder
    let end: number | undefined
    for (let i = 0; i < 100 && end === undefined; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; result?: { exitCode: number } }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') {
          end = m.result!.exitCode
          seen.push('end')
          await o.send(from, { type: 'exit' })
        }
      }
    }
    expect(await code).toBe(0)
    expect([end, seen]).toEqual([1, ['lay k-d2', 'end']])
  } finally {
    await served.stop()
  }
})

// Given to the run alone, a worker's upload limit refused what the run
// allowed, and its tasks got the default grace.
it('a worker takes the settings the run’s environment names, no other variable', async () => {
  const names = ['VX_CACHE_ARTIFACT_CEILING', 'VX_RUN_KILL_GRACE', 'VX_OTHER']
  const was = names.map((n) => [n, process.env[n]] as const)
  const root = await tmp()
  const served = servedRelay()
  try {
    process.env['VX_CACHE_ARTIFACT_CEILING'] = '10MiB'
    delete process.env['VX_RUN_KILL_GRACE']
    const h = await harness(new Map([node('t')]))
    const a = await h.worker(1)
    const hello = (await a.poll()).map((m) => m.body as { settings?: object })
    expect(hello[0]!.settings).toEqual({ VX_CACHE_ARTIFACT_CEILING: '10MiB' })
    await h.stop()

    delete process.env['VX_CACHE_ARTIFACT_CEILING']
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    const body = flat(await o.poll())[0]!.body as { id: string }
    await o.send(body.id, {
      type: 'welcome',
      name: 'a',
      cache: { refs: [], lent: {} },
      settings: { VX_RUN_KILL_GRACE: '200ms', VX_OTHER: 'x' },
    })
    await o.send(body.id, { type: 'exit' })
    expect(await code).toBe(0)
    expect(names.map((n) => process.env[n])).toEqual([undefined, '200ms', undefined])
  } finally {
    for (const [n, v] of was)
      if (v === undefined) delete process.env[n]
      else process.env[n] = v
    await served.stop()
  }
})

// An entry keeps an empty folder: one an earlier run left under outputs on a
// worker was saved with the task, or read by a dependant, and replayed by
// every hit (2026-12-19).
it('a worker removes empty folders under outputs, as a hit or a clean here does', async () => {
  const root = await tmp()
  for (const d of ['p/dist/v0', 'p/dist/v9', 'p/out/old', 'p/out/v', 'p/dist/keep/tmp'])
    await mkdir(path.join(root, d), { recursive: true })
  await writeFile(path.join(root, 'p/dist/v9/x.txt'), 'old')
  await writeFile(path.join(root, 'p/out/v/s.txt'), 'old')
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(_key, task) {
          await task.before?.()
          await writeFile(path.join(root, 'p/dist/a.txt'), 'd')
          return []
        },
      }),
    })
    const order = {
      task: 't',
      runKey: runKey(R, 't'),
      deps: [
        {
          task: 'd',
          key: 'k-d',
          project: 'p',
          outputs: { files: ['dist/**', '!dist/keep/**'], workspaceFiles: [] },
          nested: [],
        },
      ],
      nested: [],
      command: 'find p/dist p/out | sort > seen.txt && echo o > p/out/o.txt',
      cwd: '',
      project: 'p',
      env: {},
      outputs: { files: ['out/**'], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    } as unknown as RunOrder
    let end: number | undefined
    for (let i = 0; i < 100 && end === undefined; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; result?: { exitCode: number } }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, { type: 'welcome', name: 'a', cache: { refs: [], lent: {} } })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') {
          end = m.result!.exitCode
          await o.send(from, { type: 'exit' })
        }
      }
    }
    expect(await code).toBe(0)
    expect([end, await readFile(path.join(root, 'seen.txt'), 'utf8')]).toEqual([
      0,
      'p/dist\np/dist/a.txt\np/dist/keep\np/dist/keep/tmp\np/out\n',
    ])
  } finally {
    await served.stop()
  }
})

// A stopped run whose worker was lost before it answered the cancel waited
// on that task forever (2026-10-22).
it('a task stopped while its worker is lost ends as stopped', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const a = await h.worker(1)
    await Bun.sleep(50)
    const stop = new AbortController()
    const t1 = h.o.execute({ ...h.req('t1'), signal: stop.signal })
    expect(await a.batches()).toEqual([['t1']])
    await Bun.sleep(20)
    stop.abort()
    expect(await a.bodies()).toEqual([{ type: 'cancel', task: 't1' }])
    await a.leave()
    // Begun on the lost worker: its row names it, not this machine.
    expect(await t1).toMatchObject({ exitCode: 130, where: 'worker#1' })
  } finally {
    await h.stop()
  }
}, 30_000)

// A task handed over already stopped was queued and run in full: its
// signal's abort had fired before anyone listened (2026-10-22).
it('a task handed over already stopped ends as stopped', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const stop = new AbortController()
    stop.abort()
    expect(await h.o.execute({ ...h.req('t1'), signal: stop.signal })).toMatchObject({
      exitCode: 130,
    })
  } finally {
    await h.stop()
  }
}, 30_000)

// A run's only worker faulted on a task: no worker was left to run it, none
// was starting, and the run waited forever (2026-10-22).
it('a task its only worker could not run fails when no worker is left', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 100 })
    // Its join sets the size's join limit at twice its warm-up: joined at
    // once, small#2 had 0 s on a busy CI machine (PR #4162).
    await Bun.sleep(500)
    const a = await h.worker(1, 'small#1')
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'fault', task: 't1', reason: 'ENOSPC' })
    expect(
      await t1.then(
        () => '',
        (e: Error) => e.message,
      ),
    ).toBe('small#1 could not run t1 (ENOSPC) and no worker is left')
  } finally {
    await h.stop()
  }
}, 30_000)

// Main's macOS run, 2026-10-23: mac#1 let unsafe.shard-1's lease end,
// mac#2 had left, and the run failed rather than start another.
it('a task its only worker failed waits for the worker the run starts for it then', async () => {
  let h: Awaited<ReturnType<typeof harness>>
  h = await harness(new Map([node('t1')]), undefined, undefined, undefined, undefined, {
    faulted: () => h.o.spawned('small#2', { size: 'small', cpu: 1, memory: 100 }),
  })
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 1, memory: 100 })
    // Its join sets small's join limit at twice it: one at once gave
    // small#2 a few ms, and a loaded CI box missed them (PR #4169).
    await Bun.sleep(1_000)
    const a = await h.worker(1, 'small#1')
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'fault', task: 't1', reason: 'ENOSPC' })
    const b = await h.worker(1, 'small#2')
    expect(await b.batches()).toEqual([['t1']])
    await b.finish('t1')
    expect((await t1).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
}, 30_000)

// A batch for a wide worker passed the relay's 1 MiB body limit and every
// task in it failed with `413 body over 1 MiB` (2026-10-22).
it('a batch past the relay’s body limit goes in parts', async () => {
  const h = await harness(new Map([node('t1'), node('t2'), node('t3')]))
  try {
    const a = await h.worker(3)
    await Bun.sleep(50)
    // Random, so it is past the limit compressed too.
    const env = {
      BIG: Buffer.from(crypto.getRandomValues(new Uint8Array(300_000))).toString('base64'),
    }
    for (const id of ['t1', 't2', 't3']) void h.o.execute({ ...h.req(id), env })
    const got: string[] = []
    for (let i = 0; i < 5 && got.length < 3; i++) got.push(...(await a.batches()).flat())
    expect(got.toSorted()).toEqual(['t1', 't2', 't3'])
  } finally {
    await h.stop()
  }
})

// A worker answering a cancel the run sent as it closed failed its CI job
// on the relay's `410 run closed` (2026-10-22).
it('a worker whose answer meets a closed run exits 0', async () => {
  const root = await tmp()
  const served = servedRelay()
  const url = served.url
  try {
    const raw = await join(url, R, 'orchestrator', null, undefined)
    const o = sealOrchestrator(raw, R, secretProof('s'))
    const code = runWorker({
      relay: url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {
          await Bun.sleep(100)
        },
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore() {
          return null
        },
      }),
    })
    const order = (task: string, command: string): RunOrder => ({
      task,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      command,
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    let sent = false
    for (let i = 0; i < 50 && !sent; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from !== 'relay' || m.type !== 'joined') continue
        await o.send(m.id!, {
          type: 'welcome',
          name: 'a',
          cache: { refs: [], lent: {} },
          cores: 1,
          memory: 1e9,
        })
        await o.send(m.id!, {
          type: 'batch',
          n: 1,
          root,
          realRoot: root,
          tasks: [order('t1', 'sleep 2'), order('t2', 'true')],
        })
        await o.send(m.id!, { type: 'cancel', task: 't2' })
        sent = true
      }
    }
    await raw.leave()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// Main, 2026-10-23: workers booked 3.7 cores and used 2.4; a task held its
// cores while its outputs went up to the cache. The next begins once the
// command is done.
it('a worker begins its next task while the last one saves', async () => {
  const root = await tmp()
  const served = servedRelay()
  const url = served.url
  let saved!: () => void
  const saving = new Promise<void>((r) => (saved = r))
  try {
    const raw = await join(url, R, 'orchestrator', null, undefined)
    const o = sealOrchestrator(raw, R, secretProof('s'))
    const code = runWorker({
      relay: url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save(_key, task) {
          if (task.id === 't1') await saving
        },
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore() {
          return null
        },
      }),
    })
    const order = (task: string): RunOrder => ({
      task,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      command: 'true',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    // t2 ends while t1 still saves.
    const seen: string[] = []
    const started = () => seen.includes('end t2')
    for (let i = 0; i < 100 && !started(); i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; task?: string }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 1,
            memory: 1e9,
          })
          await o.send(m.id!, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [order('t1'), order('t2')],
          })
        } else if (m.type === 'end') seen.push(`${m.type} ${m.task}`)
      }
    }
    expect(started()).toBe(true)
    expect(seen).not.toContain('end t1')
    saved()
    await raw.leave()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// A task books the cores it keeps busy on average, to the nearest quarter: a
// shard read at 1.09 took a 2-core Mac alone while one at 1 waited 77 s for
// room (main d155ad8, 2026-11-13). No whole core at least: four 0.7-core
// shards left a 4-core worker 70% busy (M, 2026-12-07: "we should book 0.7").
it('books the cores a task keeps busy on average, to the quarter', () => {
  expect(
    [0.7, 2.4, 0.01, 1.09, 1.03, 1.13, 3.31].map(
      (c) => needOf({ p50DurationMs: 1, maxCpuParallelism: c }).cores,
    ),
  ).toEqual([0.75, 2.5, 0.25, 1, 1, 1.25, 3.25])
  expect(needOf(undefined)).toEqual({ cores: 1, memory: 0, ask: { cores: 2, memory: 4e9 } })
})

// A build that used every core of a 4-core, 16GB worker ran on one again
// next run, with a 16-core size declared: its unsaturated memory read as 0,
// so any worker with memory was "bigger" (2026-11-23, docs sample).
it('sends a task that filled only its cores, or only its memory, to a machine bigger in that one', () => {
  const r = { p50DurationMs: 1, maxCpuParallelism: 3.9 }
  expect(needOf({ ...r, saturatedCores: 4 }).above).toEqual({ cores: 4, memory: Infinity })
  expect(needOf({ ...r, saturatedMemoryBytes: 8e9 }).above).toEqual({
    cores: Infinity,
    memory: 8e9,
  })
  expect(needOf({ ...r, saturatedCores: 4, saturatedMemoryBytes: 8e9 }).above).toEqual({
    cores: 4,
    memory: 8e9,
  })
})

// Main cc5a276, 2026-10-23: check.bun, vx-docs#import and release.sync end
// before the Linux sandbox's first look, so none has a CPU measure; each
// booked a whole worker and small#1 ran at 13%. Wasted: "we can't waste whole
// worker for one task", "pack them where we have free capability".
it('books an unmeasured task next to nothing, and sizes the run by 2 cores and 4GB or what is set', () => {
  const fresh = needOf({ p50DurationMs: 143 })
  expect(fresh).toEqual({ cores: 1, memory: 0, ask: { cores: 2, memory: 4e9 } })
  expect(needOf(undefined, { cores: 1, memory: 5 }).ask).toEqual({ cores: 1, memory: 5 })
  expect(refusal(() => dte({ relay: 'https://r', unmeasured: { cpu: 0, memory: '1GB' } }))).toBe(
    'dte() option "unmeasured.cpu" must be a number above 0, got 0',
  )
  expect(refusal(() => dte({ relay: 'https://r', unmeasured: { cpu: 1, memory: 'lots' } }))).toBe(
    `dte() option "unmeasured.memory" must be bytes above 0 or a size such as '4GB', got "lots"`,
  )
})

it('reads memory as bytes or with a unit', () => {
  expect([
    bytes('8GB'),
    bytes('512MiB'),
    bytes(1024),
    bytes('1.5 gb'),
    bytes('8'),
    bytes(0),
    bytes('0GB'),
  ]).toEqual([8e9, 512 * 1024 ** 2, 1024, 1.5e9, undefined, undefined, undefined])
})

const refusal = (make: () => unknown): string => {
  try {
    make()
    return 'taken'
  } catch (err) {
    return (err as Error).message
  }
}

// Worded as vxCache() and vxHistory() word the same refusal; a value is never printed.
it('refuses a header it cannot send, never printing a value', () => {
  const relay = 'https://r'
  expect(refusal(() => dte({ relay, headers: { authorization: 'x' } }))).toBe(
    'dte() option "headers" cannot set "authorization"',
  )
  expect(refusal(() => dte({ relay, headers: { a: 'x\ny' } }))).toBe(
    'dte() option "headers.a" must be one line of text (its value is not printed)',
  )
  // A name the dial sets itself, in any case, was joined to its own value
  // (Bun's WebSocket sends "a, b"): a joined Relay-Proof proves nothing.
  // vxCache() refuses such names (226034b744).
  for (const name of ['Content-Type', 'Relay-Proof'])
    expect(refusal(() => dte({ relay, headers: { [name]: 'x' } }))).toBe(
      `dte() option "headers" cannot set "${name}"`,
    )
})

it('refuses options it does not read and workers it cannot start', () => {
  const adapter = local()
  const W = { linux: { machines: { s: { cpu: 1, memory: '1GB' } } } }
  expect(refusal(() => dte({ workers: W, adapter, relays: 'x' } as never))).toContain(
    'dte() has unknown option "relays"',
  )
  // Each names the field and the value it got: one line for three fields named none.
  expect(
    refusal(() =>
      dte({ workers: { linux: { machines: { s: { max: 1, cpu: 0, memory: '1GB' } } } }, adapter }),
    ),
  ).toBe('dte() option "workers.linux.machines.s.cpu" must be a whole number ≥ 1, got 0')
  expect(
    refusal(() =>
      dte({
        workers: { linux: { machines: { s: { max: 1, cpu: 1, memory: '8 lots' } } } },
        adapter,
      }),
    ),
  ).toBe(
    `dte() option "workers.linux.machines.s.memory" must be bytes above 0 or a size such as '8GB', got "8 lots"`,
  )
  expect(
    refusal(() =>
      dte({
        workers: { linux: { machines: { s: { max: 1.5, cpu: 1, memory: '1GB' } } } },
        adapter,
      }),
    ),
  ).toBe('dte() option "workers.linux.machines.s.max" must be a whole number ≥ 0, got 1.5')
  expect(
    refusal(() =>
      dte({
        workers: {
          linux: { machines: { s: { cpu: 1, memory: '1GB', platform: 'win32-x64' as never } } },
        },
        adapter,
      }),
    ),
  ).toBe(
    'dte() option "workers.linux.machines.s.platform" must be one of linux-x64, linux-arm64, darwin-x64, darwin-arm64, got "win32-x64"',
  )
  // A size's typo was read as nothing: `maxx: 2` started workers uncapped.
  expect(
    refusal(() =>
      dte({
        workers: { linux: { machines: { s: { maxx: 2, cpu: 1, memory: '1GB' } as never } } },
        adapter,
      }),
    ),
  ).toBe(
    'dte() option "workers.linux.machines.s" has unknown option "maxx" (allowed: cpu, max, memory, platform, runsOn) — did you mean max?',
  )
  expect(
    refusal(() =>
      dte({ relay: 'https://r', unmeasured: { cpu: 1, memory: '1GB', mem: 1 } as never }),
    ),
  ).toContain('dte() option "unmeasured" has unknown option "mem"')
  expect(
    refusal(() =>
      dte({
        workers: {
          linux: {
            machines: { s: { max: 1, cpu: 1, memory: '1GB', platform: undefined } as never },
          },
        },
        adapter,
      }),
    ),
  ).toBe('taken')
  // The planner is one: no scheduler to choose.
  expect(refusal(() => dte({ workers: W, adapter, scheduler: {} } as never))).toContain(
    'dte() has unknown option "scheduler"',
  )
  expect(refusal(() => dte({}))).toBe(
    'dte(): with no adapter, set relay: the workers that join it run the tasks',
  )
  // A .mjs config's bare `dte()` read `options.headers` and threw a TypeError.
  expect(refusal(() => (dte as (o?: unknown) => unknown)())).toBe(
    'dte(): with no adapter, set relay: the workers that join it run the tasks',
  )
  expect(refusal(() => dte({ relay: 'http://relay.test' }))).toBe('taken')
  expect(
    refusal(() =>
      dte({ workers: { linux: { machines: { s: { cpu: 2, memory: '8GB' } } } }, adapter }),
    ),
  ).toBe('taken')
  // An adapter passed as workers was walked as worker types:
  // `dte() option "workers.relay": options must be an object …; got a function`.
  expect(refusal(() => dte({ workers: local() as never }))).toBe(
    'dte() option "workers" got an adapter: pass it as adapter, as in dte({ adapter: github(), workers: { linux: { machines: { small: { cpu: 2, memory: \'8GB\' } } } } })',
  )
  expect(refusal(() => local({ prepar: 'x' } as never))).toContain(
    'local() has unknown option "prepar"',
  )
  // An adapter with no size it may start ran nothing, and the run waited until killed.
  const none =
    "dte(): workers names no machine the adapter may start (one with max above 0), such as linux: { machines: { small: { cpu: 2, memory: '8GB' } } }"
  expect(refusal(() => dte({ workers: {}, adapter }))).toBe(none)
  expect(refusal(() => dte({ adapter }))).toBe(none)
  expect(
    refusal(() =>
      dte({ workers: { linux: { machines: { s: { max: 0, cpu: 1, memory: '1GB' } } } }, adapter }),
    ),
  ).toBe(none)
  expect(refusal(() => docker({} as never))).toBe(
    "docker() needs image: one with Bun and git, such as 'oven/bun:1.4' plus git",
  )
  // A plain Error printed a stack under VX_E_INTERNAL (2026-10-28).
  expect(() => docker({} as never)).toThrow(UserError)
  // A name rides a worker's id into a log file's name and adapters' lists
  // (`a,b`, `t=id`, `<type>.<machine>`): `m/x` named a log in no folder, and
  // the run waited for good on a worker whose end was lost.
  const named = (type: string, machine: string) =>
    refusal(() =>
      dte({ workers: { [type]: { machines: { [machine]: { cpu: 1, memory: '1GB' } } } }, adapter }),
    )
  expect(named('linux', 'm/x')).toBe(
    'dte() option "workers.linux.machines" must be named by letters, digits, _, - and . (not first), got "m/x"',
  )
  expect(named('linux', '..')).toBe(
    'dte() option "workers.linux.machines" must be named by letters, digits, _, - and . (not first), got ".."',
  )
  // A cloud size, as yesterday's configs named it: the type's name has no
  // dot, so `linux.c5.large` splits at its first.
  expect(named('linux', 'c5.large')).toBe('taken')
  expect(named('li.nux', 'small')).toBe(
    'dte() option "workers" must be named by letters, digits, _ and -, got "li.nux"',
  )
  expect(named('arm_64', 'big-1')).toBe('taken')
})

// A run from a git hook inherits the hook's GIT_INDEX_FILE / GIT_DIR. The
// worktree add then wrote the new tree's index over the one being
// committed (the staged change was gone), and every worker in its own
// worktree read the hook's index and repository, not its own.
// A hook in the main worktree sets a relative GIT_INDEX_FILE alone; one in
// a linked worktree sets both, absolute.
for (const hook of ['main', 'linked'] as const)
  it(`local() makes its worktrees and workers under no git hook index or repository (${hook} worktree hook)`, async () => {
    const repo = await realpath(await tmp())
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...args], {
        cwd: repo,
        env: { ...process.env, GIT_INDEX_FILE: undefined, GIT_DIR: undefined },
      })
      if (p.exitCode !== 0) throw new Error(p.stderr.toString())
      return p.stdout.toString().trim()
    }
    git('init', '-q')
    git('config', 'user.email', 't@vx.local')
    git('config', 'user.name', 't')
    await writeFile(path.join(repo, 'a.txt'), 'a')
    git('add', 'a.txt')
    git('commit', '-qm', 'init')
    await writeFile(path.join(repo, 'staged.txt'), 's')
    git('add', 'staged.txt')
    const commit = git('rev-parse', 'HEAD')
    const seen = path.join(await tmp(), 'env.txt')
    const saved = { index: process.env['GIT_INDEX_FILE'], dir: process.env['GIT_DIR'] }
    if (hook === 'main') process.env['GIT_INDEX_FILE'] = '.git/index'
    else {
      process.env['GIT_INDEX_FILE'] = path.join(repo, '.git', 'index')
      process.env['GIT_DIR'] = path.join(repo, '.git')
    }
    // The prepare records the worker's env and fails, so no worker starts.
    const adapter = local({ prepare: `env > ${JSON.stringify(seen)}; exit 1` })
    let failed = ''
    try {
      await adapter.spawn({
        run: R,
        relay: 'http://127.0.0.1:9',
        size: 's',
        max: 1,
        cpu: 1,
        memory: 1e9,
        index: 1,
        id: 's#1',
        workspaceRoot: repo,
        commit,
        env: {},
        exited: () => {},
      })
    } catch (err) {
      failed = (err as Error).message
    } finally {
      if (saved.index === undefined) delete process.env['GIT_INDEX_FILE']
      else process.env['GIT_INDEX_FILE'] = saved.index
      if (saved.dir === undefined) delete process.env['GIT_DIR']
      else process.env['GIT_DIR'] = saved.dir
      await adapter.close?.()
    }
    expect(failed).toStartWith('prepare exited 1')
    expect(git('diff', '--cached', '--name-only')).toBe('staged.txt')
    const env = await readFile(seen, 'utf8')
    expect(env).not.toMatch(/^GIT_(INDEX_FILE|DIR)=/m)
  }, 30_000)

/** A repository with one commit, and git run in it with an identity: its stdout, trimmed. */
const committed = async (files: Record<string, string>) => {
  const repo = await realpath(await tmp())
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(
      [
        'git',
        '-c',
        'user.email=t@vx.local',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: undefined, GIT_DIR: undefined } },
    )
    if (p.exitCode !== 0) throw new Error(p.stderr.toString())
    return p.stdout.toString().trim()
  }
  git('init', '-q')
  for (const [f, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, f)), { recursive: true })
    await writeFile(path.join(repo, f), text)
  }
  git('add', '-A')
  git('commit', '-qm', 'init')
  return { repo, git }
}

/** `local()`'s spawn of one worker `id` of `root` at `commit`: its error, or '' once it started. */
const spawnOne = async (
  adapter: ReturnType<typeof local>,
  root: string,
  commit: string,
  id = 's#1',
  exited: (why: string) => void = () => {},
): Promise<string> => {
  try {
    await adapter.spawn({
      run: R,
      relay: 'http://127.0.0.1:9',
      size: 's',
      max: 1,
      cpu: 1,
      memory: 1e9,
      index: 1,
      id,
      workspaceRoot: root,
      commit,
      env: {},
      exited,
    })
    return ''
  } catch (err) {
    return (err as Error).message
  }
}

// A hook in a linked worktree exports its gitdir as GIT_DIR, and
// `rev-parse --show-prefix` in a workspace in a subdirectory answered ''
// (git took the cwd for the top): the worker ran at its worktree's root,
// where no `.vx/workspace` is.
it('local() runs a worker at the workspace’s place in its worktree under a linked worktree’s hook', async () => {
  const { repo, git } = await committed({ 'ws/.vx/workspace.mjs': 'export default {}\n' })
  const wt = path.join(await realpath(await tmp()), 'wt')
  git('worktree', 'add', '-q', '--detach', wt)
  const seen = path.join(await tmp(), 'pwd.txt')
  // A child of its own: a spawn reads the env vx started with, as a hook set it.
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { local } = await import(${JSON.stringify(path.join(import.meta.dir, 'local-adapter.ts'))})
const adapter = local({ prepare: ${JSON.stringify(`pwd > ${JSON.stringify(seen)}; exit 1`)} })
try {
  await adapter.spawn({ run: ${JSON.stringify(R)}, relay: 'http://127.0.0.1:9', size: 's', max: 1, cpu: 1, memory: 1e9, index: 1, id: 's#1', workspaceRoot: ${JSON.stringify(path.join(wt, 'ws'))}, commit: ${JSON.stringify(git('rev-parse', 'HEAD'))}, env: {}, exited() {} })
} catch (err) {
  console.log(err.message)
} finally {
  await adapter.close()
}`,
    ],
    {
      cwd: path.join(wt, 'ws'),
      env: { ...process.env, GIT_DIR: path.join(repo, '.git/worktrees/wt') },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(out + err).toStartWith('prepare exited 1')
  expect((await readFile(seen, 'utf8')).trim()).toEndWith(`${path.sep}1${path.sep}ws`)
}, 30_000)

// A log the reason could not write (a full temp dir, a name no file takes)
// rejected the exit path: the run never heard the worker end and waited
// for good, and a failed prepare said ENOENT, not why it failed.
it('a worker’s end is reported with its own error line when its log cannot be written', async () => {
  const { reasons } = await import('../src/host.js')
  expect(await reasons()('exited 1', 'no/such/dir', 'error: boom\n')).toBe('exited 1: error: boom')
  const { repo, git } = await committed({ 'a.txt': 'a' })
  const adapter = local({ prepare: 'echo "error: no install" >&2; exit 3' })
  try {
    expect(await spawnOne(adapter, repo, git('rev-parse', 'HEAD'), 'linux.m/x#1')).toBe(
      'prepare exited 3: error: no install',
    )
  } finally {
    await adapter.close?.()
  }
}, 30_000)

// A worker whose spawn threw (its worktree gone under it) was a rejection
// no one caught: the run never heard it end, and waited for good.
it('local() reports a worker it could not start as ended', async () => {
  const { repo, git } = await committed({ 'a.txt': 'a' })
  const adapter = local({ prepare: 'rm -rf "$PWD"' })
  const ended = Promise.withResolvers<string>()
  try {
    expect(await spawnOne(adapter, repo, git('rev-parse', 'HEAD'), 's#1', ended.resolve)).toBe('')
    expect(await Promise.race([ended.promise, Bun.sleep(5_000).then(() => 'never')])).toStartWith(
      'could not start',
    )
  } finally {
    await adapter.close?.()
  }
}, 30_000)

// A run whose vx was killed never closed, and its worktrees stayed in the
// repository for good (2026-11-06). The next local() run removes each
// whose owner is gone, and keeps one whose run is alive.
it('local() reclaims the worktrees of a run whose vx is gone, and keeps a live run’s', async () => {
  const repo = await realpath(await tmp())
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
    if (p.exitCode !== 0) throw new Error(p.stderr.toString())
    return p.stdout.toString().trim()
  }
  git('init', '-q')
  git('config', 'user.email', 't@vx.local')
  git('config', 'user.name', 't')
  await writeFile(path.join(repo, 'a.txt'), 'a')
  git('add', 'a.txt')
  git('commit', '-qm', 'init')
  const commit = git('rev-parse', 'HEAD')
  const done = Bun.spawn(['true'])
  await done.exited
  const left = async (owner: number): Promise<string> => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-'))
    dirs.push(base)
    await writeFile(path.join(base, 'owner'), String(owner))
    git('worktree', 'add', '-q', '--detach', path.join(base, '1'), commit)
    return path.join(base, '1')
  }
  const dead = await left(done.pid)
  const live = await left(process.pid)
  // A base of a repository since deleted: no run there reclaims it.
  const orphan = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-'))
  dirs.push(orphan)
  await writeFile(path.join(orphan, 'owner'), String(done.pid))
  const adapter = local({ prepare: 'exit 1' })
  try {
    await adapter.spawn({
      run: R,
      relay: 'http://127.0.0.1:9',
      size: 's',
      max: 1,
      cpu: 1,
      memory: 1e9,
      index: 1,
      id: 's#1',
      workspaceRoot: repo,
      commit,
      env: {},
      exited: () => {},
    })
  } catch {
    // the prepare fails, so no worker starts
  } finally {
    await adapter.close?.()
  }
  // A reclaim or a close may be pruning while this reads: git then fails
  // on a half-removed admin dir, so read again.
  const trees = async (): Promise<string[]> => {
    for (;;) {
      try {
        return git('worktree', 'list', '--porcelain')
          .split('\n')
          .filter((l) => l.startsWith('worktree '))
          .map((l) => l.slice('worktree '.length))
      } catch {
        await Bun.sleep(20)
      }
    }
  }
  const until = Date.now() + 10_000
  while (((await trees()).includes(dead) || existsSync(orphan)) && Date.now() < until)
    await Bun.sleep(20)
  const after = await trees()
  expect([
    after.includes(dead),
    existsSync(dead),
    after.includes(live),
    existsSync(orphan),
  ]).toEqual([false, false, true, false])
}, 30_000)

it('a worker size or unmeasured with a key dte() does not read is refused', () => {
  // A typo of max left the size uncapped, without a word.
  const adapter = local()
  expect(
    refusal(() =>
      dte({
        workers: { linux: { machines: { s: { cpu: 1, memory: '1GB', maxx: 2 } as never } } },
        adapter,
      }),
    ),
  ).toBe(
    'dte() option "workers.linux.machines.s" has unknown option "maxx" (allowed: cpu, max, memory, platform, runsOn) — did you mean max?',
  )
  expect(
    refusal(() =>
      dte({ relay: 'https://r', unmeasured: { cpu: 1, memory: '1GB', cpus: 2 } as never }),
    ),
  ).toBe(
    'dte() option "unmeasured" has unknown option "cpus" (allowed: cpu, memory) — did you mean cpu?',
  )
})

it('docker() with no options says what it needs, as a user error', () => {
  // A bare docker() threw a TypeError reading options.image: a crash, not a setting to fix.
  for (const options of [undefined, {}, { image: '' }]) {
    let err: unknown
    try {
      docker(options as never)
    } catch (e) {
      err = e
    }
    expect([isUserError(err), (err as Error).message]).toEqual([
      true,
      "docker() needs image: one with Bun and git, such as 'oven/bun:1.4' plus git",
    ])
  }
})

it('a run that is not distributed loads none of it', async () => {
  // Every run evaluates `.vx/workspace.ts`: importing the plugin may not
  // load the orchestrator, the worker or the relay.
  const probe = `
const seen = []
Bun.plugin({ name: 'seen', setup(b) {
  b.onLoad({ filter: /(vx-dte|vx-dte-server)\\/src\\/(plan\\/)?[^/]+\\.ts$/ }, async (a) => {
    seen.push(a.path.slice(a.path.lastIndexOf('/vx-dte') + 1))
    return { contents: await Bun.file(a.path).text(), loader: 'ts' }
  })
} })
const m = await import(process.argv[1])
m.dte({ workers: { linux: { machines: { s: { cpu: 1, memory: '1GB' } } } }, adapter: m.docker({ image: 'oven/bun:1.4' }) })
console.log(JSON.stringify(seen.sort()))
`
  const p = Bun.spawnSync([
    process.execPath,
    '-e',
    probe,
    path.join(import.meta.dir, '..', 'src', 'index.ts'),
  ])
  expect(JSON.parse(p.stdout.toString())).toEqual([
    'vx-dte/src/docker.ts',
    'vx-dte/src/github.ts',
    'vx-dte/src/gitlab.ts',
    'vx-dte/src/host.ts',
    'vx-dte/src/index.ts',
    'vx-dte/src/plan/model.ts',
    'vx-dte/src/plugin.ts',
    'vx-dte/src/printable.ts',
  ])
})

it('docker() starts each worker as a container of its size, on a fresh clone', async () => {
  const ws = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: ws })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'i')
  const sha = git('rev-parse', 'HEAD').stdout.toString().trim()
  await mkdir(path.join(ws, 'sub'))
  // The root through a link, as macOS's /tmp is: git names the real path,
  // and the worker's `cd` climbed out of the clone (a developer Mac, 2026-10-21).
  const link = path.join(await tmp(), 'ws')
  await symlink(ws, link)
  const bin = await tmp()
  const argv = path.join(bin, 'argv')
  await writeFile(path.join(bin, 'docker'), `#!/bin/sh\nprintf '%s\\0' "$@" > ${argv}\n`, {
    mode: 0o755,
  })
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  // docker() mounts ~/.cache/vx/stores: a home of its own, not the real one.
  const home = process.env['HOME']
  const xdg = process.env['XDG_CACHE_HOME']
  process.env['HOME'] = await tmp()
  delete process.env['XDG_CACHE_HOME']
  // As root: as another user a Linux container is told who it is.
  const uid = process.getuid!
  process.getuid = () => 0
  try {
    const d = docker({ image: 'img', prepare: 'bun install' })
    await d.spawn({
      run: R,
      relay: 'http://127.0.0.1:9',
      size: 'small',
      max: 1,
      cpu: 2,
      memory: 8e9,
      index: 3,
      id: 'small#3',
      workspaceRoot: path.join(link, 'sub'),
      commit: sha,
      env: { VX_DTE_RUN: R, VX_DTE_WORKER: 'small#3', VX_DTE_RELAY: 'http://127.0.0.1:9' },
      exited: () => {},
    })
    for (let i = 0; i < 100 && !(await Bun.file(argv).exists()); i++) await Bun.sleep(20)
    const args = (await readFile(argv, 'utf8')).split('\0').slice(0, -1)
    const script = args.at(-1)!
    expect(args.slice(0, 8)).toEqual([
      'run',
      '--rm',
      '--name',
      `vx-dte-${process.pid}-3`,
      '--cpus',
      '2',
      '--memory',
      '8000000000b',
    ])
    expect(args).toContain(`${await realpath(ws)}:/src:ro`)
    expect(args.slice(-4, -2)).toEqual(['img', 'sh'])
    expect(script).toBe(
      [
        'set -e',
        'git clone -q /src /work',
        'cd /work',
        'git remote remove origin',
        `git fetch -q --upload-pack='git -c uploadpack.allowAnySHA1InWant=true upload-pack' /src ${sha}`,
        `git checkout -q --detach ${sha}`,
        "cd 'sub'",
        '{',
        'bun install',
        '} >&2',
        'exec ./node_modules/.bin/vx dte worker',
      ].join('\n'),
    )
    await d.close?.()
  } finally {
    process.env['PATH'] = saved
    process.env['HOME'] = home
    if (xdg !== undefined) process.env['XDG_CACHE_HOME'] = xdg
    process.getuid = uid
  }
})

it('a machine’s usage: peaks of tasks at once, averages over its time online', () => {
  const u = new Usage(0)
  const at = (end: number, durationMs: number, cpuMs: number, peakRssBytes: number) => {
    const now = performance.now
    performance.now = () => end
    try {
      u.record({ exitCode: 0, durationMs, cpuMs, peakRssBytes })
    } finally {
      performance.now = now
    }
  }
  // Two tasks overlap from 500 to 1000; a third starts as the first ends.
  at(1000, 1000, 1000, 100)
  at(1500, 1000, 2000, 200)
  at(2000, 1000, 1000, 50)
  u.failed = 1
  expect(u.stats(4, 4000)).toEqual({
    onlineMs: 4000,
    busyMs: 2000,
    cpuPeak: 3,
    cpuAvg: 1,
    memoryPeak: 300,
    memoryAvg: 87.5,
    utilization: 0.25,
    tasksUtilization: 0.25,
    cpuMs: 4000,
    workMs: 4000,
    workCoreMs: 4000,
    bookedAvg: 0,
    machineAvg: undefined,
  })
})

// A worker restoring and saving between commands read 10 s idle on main
// (2026-10-24): a task holds it from its send to its result.
it('a machine’s busy time: each task from its send, restore and save included', () => {
  const u = new Usage(0)
  const now = performance.now
  try {
    performance.now = () => 5000
    // Sent at 1000, its command 1 s of it: the rest restored and saved.
    u.record({ exitCode: 0, durationMs: 1000, cpuMs: 2000 }, 1000)
    performance.now = () => 9000
    u.record({ exitCode: 0, durationMs: 1000, cpuMs: 2000 }, 5000)
  } finally {
    performance.now = now
  }
  const st = u.stats(4, 10_000)
  expect(st.busyMs).toBe(8000)
  expect(st.cpuMs).toBe(4000)
})

// Main ran 12 workers at 25% with each busy all its time online: what the
// run held on each says whether packing or the tasks left the cores idle.
it('a machine’s booked cores: what the run held for its tasks, averaged over its time online', () => {
  const u = new Usage(0)
  u.book(4, 0)
  u.book(-4, 1000)
  u.book(1, 1000)
  u.book(1, 2000)
  // Still held when the run ends at 4000: 4 + 1 + 2 * 2 core-seconds.
  expect(u.stats(4, 4000).bookedAvg).toBe(2.25)
})

// A Ctrl-C read `0 done · 2 failed` for one failed and one stopped task.
it('counts a task the stop killed as aborted, a timeout as failed', () => {
  const u = new Usage(0)
  u.record({ exitCode: 0, durationMs: 1 })
  u.record({ exitCode: 2, durationMs: 1 })
  u.record({ exitCode: 130, signal: 'SIGTERM', durationMs: 1 })
  u.record({ exitCode: 143, signal: 'SIGTERM', timedOut: true, durationMs: 1 })
  expect([u.done, u.failed, u.aborted]).toEqual([1, 2, 1])
})

// The share a worker reports: its cores over the threads Linux has
// runnable, less the one reading /proc/stat.
it('reads how crowded the CPU is from the run queue', async () => {
  const stat = (n: number) => `cpu  1 2 3\nprocs_running ${n}\nprocs_blocked 0\n`
  expect(crowdShare(stat(13), 4)).toBeCloseTo(4 / 12, 5)
  expect(crowdShare(stat(3), 4)).toBe(1)
  expect(crowdShare('cpu 1 2 3\n', 4)).toBeUndefined()
  let running = 3
  const os = await import('node:os')
  const cores = os.cpus().length
  let ticks = 0
  const full = (): [number, number] => [(ticks += 100), ticks]
  const meter = loadMeter(
    () => stat(running),
    () => 0,
    full,
  )
  try {
    const from = meter.mark()
    await Bun.sleep(450)
    running = cores * 3 + 1
    const crowded = meter.mark()
    await Bun.sleep(450)
    expect(meter.shareSince(crowded)).toBeCloseTo(1 / 3, 2)
    const both = meter.shareSince(from)!
    expect(both).toBeGreaterThan(1 / 3)
    expect(both).toBeLessThan(1)
    // No look since: no correction.
    expect(meter.shareSince(meter.mark())).toBeUndefined()
  } finally {
    meter.stop()
  }
  // 2026-11-07: a run queue longer than the cores while they were 83%
  // busy booked tasks 1.5 times what they used. Not crowded.
  let lent = 0
  const spareLinux = (): [number, number] => [(lent += 80), (lent / 80) * 100]
  const linux = loadMeter(
    () => stat(cores * 3 + 1),
    () => 0,
    spareLinux,
  )
  try {
    const from = linux.mark()
    await Bun.sleep(450)
    expect(linux.shareSince(from)).toBe(1)
  } finally {
    linux.stop()
  }
  // No /proc/stat (macOS): the load average says it, while every core is busy.
  const mac = loadMeter(
    () => undefined,
    () => cores * 2,
    full,
  )
  try {
    const from = mac.mark()
    await Bun.sleep(450)
    expect(mac.shareSince(from)).toBeCloseTo(1 / 2, 2)
  } finally {
    mac.stop()
  }
  // Main 8fa3c98: a macOS runner's load average read 49 with a core idle,
  // and each shard was learned to need the whole machine. Not crowded.
  let spare = 0
  const idle = (): [number, number] => [(spare += 50), spare * 2]
  const roomy = loadMeter(
    () => undefined,
    () => cores * 16,
    idle,
  )
  try {
    const from = roomy.mark()
    await Bun.sleep(450)
    expect(roomy.shareSince(from)).toBe(1)
  } finally {
    roomy.stop()
  }
  // Main 3917881: six shards used 2.3 of a Mac's 3 cores and read a share
  // of 0.22; each wanted at most what it used and the cores left free.
  let busy = 0
  const nine = (): [number, number] => [(busy += 90), (busy / 90) * 100]
  const free = loadMeter(
    () => undefined,
    () => cores * 5,
    nine,
  )
  try {
    const from = free.mark()
    await Bun.sleep(450)
    expect(free.shareSince(from)).toBeCloseTo(0.2, 2)
    expect(free.shareSince(from, 0.4)).toBeCloseTo(0.4 / (0.4 + 0.1 * cores), 2)
  } finally {
    free.stop()
  }
  // Neither (Windows): no correction.
  const none = loadMeter(
    () => undefined,
    () => 0,
  )
  try {
    const from = none.mark()
    await Bun.sleep(250)
    expect(none.shareSince(from)).toBeUndefined()
  } finally {
    none.stop()
  }
})

// #4313's run: a worker's frames were too few to average `cpu` by; each
// frame says the machine's average since the worker started.
it('says the machine’s busy cores on average since the meter started', async () => {
  const cores = (await import('node:os')).cpus().length
  // Half the CPUs' time busy at each read after the first.
  let t = 0
  const half = (): [number, number] => [(t += 50), t * 2]
  const meter = loadMeter(
    () => undefined,
    () => 0,
    half,
  )
  try {
    expect(meter.now().avg).toBeCloseTo(cores / 2, 2)
  } finally {
    meter.stop()
  }
})

// Main c27c238 (2026-10-23): on a crowded worker a task uses its share of
// the CPU, not its need. Booking the next tasks by what it used packed
// them tighter, which crowded the worker more: 9 shards on 4 cores.
it('learns from what a crowded task would have used, and keeps its share for the history', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const w = await h.worker(4)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await w.batches()).toEqual([['t1']])
    await w.finish('t1', 'k-t1', {
      exitCode: 0,
      durationMs: 60_000,
      cpuMs: 21_600,
      cpuShare: 0.36,
    })
    expect(await t1).toMatchObject({ machine: { cores: 4, cpuShare: 0.36 } })
    // It used 0.36 of a core, the share it got of 1: its whole need.
    expect(h.o.booking({ cores: 1, memory: 10 }).cores).toBe(1)
  } finally {
    await h.stop()
  }
})

// PR 6108 review: a run whose tasks used a tenth of their history booked a
// task at the quarter floor (`bookedCores`) two thirds of it (`OVERBOOK`),
// 0.17: the floor is no measure to scale. A task books a quarter at least.
it('books a measured task no less than a quarter of a core, however little the run used', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    const w = await h.worker(4)
    await Bun.sleep(50)
    const t1 = h.o.execute(h.req('t1'))
    expect(await w.batches()).toEqual([['t1']])
    await w.finish('t1', 'k-t1', { exitCode: 0, durationMs: 60_000, cpuMs: 6_000, cpuShare: 1 })
    await t1
    expect(h.o.booking({ cores: 1, memory: 10 }).cores).toBeCloseTo(2 / 3, 9)
    expect(h.o.booking({ cores: 0.25, memory: 10 }).cores).toBe(0.25)
  } finally {
    await h.stop()
  }
})

// Main bb5f317, 2026-11-20: 151.4 s against an ideal of 142.0 s, its 9
// smalls joining 14.1-24.5 s while the ideal had all 9 at 14.1 s. The
// spread of joins is no plan's (2026-11-18: "We should not be penalized
// for that"): each worker counts from its own warm-up.
it('the ideal counts each worker from its own warm-up', async () => {
  const ids = ['t1', 't2', 't3', 't4']
  const h = await harness(new Map(ids.map((id) => node(id))))
  try {
    h.o.spawned('small#1', { size: 'small', cpu: 2, memory: 100 })
    h.o.spawned('small#2', { size: 'small', cpu: 2, memory: 100 })
    const asked = performance.now()
    const w1 = await h.worker(2, 'small#1')
    await Bun.sleep(50)
    const runs = ids.map((id) => h.o.execute(h.req(id)))
    for (let done = 0; done < ids.length;)
      for (const id of (await w1.batches()).flat()) {
        await w1.finish(id, `k-${id}`, { exitCode: 0, durationMs: 400, cpuMs: 100 })
        done++
      }
    // The second joins 400 ms after the first, once the tasks are over.
    await Bun.sleep(Math.max(0, asked + 400 - performance.now()))
    await h.worker(2, 'small#2')
    await Bun.sleep(50)
    await Promise.all(runs)
    const perfect = h.o.perfectMs(() => [])!
    // 1,600 core-ms on 4 cores: 400 ms from the first join, as the
    // perfect end, had both joined then; the second 400 ms later adds 200.
    const size = [{ name: 'small', max: 2, cpu: 2, memory: 16e9 }]
    expect(h.o.idealMs(() => [], size)! - perfect).toBeGreaterThanOrEqual(150)
  } finally {
    await h.stop()
  }
})

it('knows how long a worker took to join', async () => {
  const h = await harness(new Map([node('t1')]))
  try {
    expect(h.o.warmUpMs()).toBeUndefined()
    // One that joined on its own was never asked for: it says nothing.
    await h.worker(2)
    h.o.spawned('small#1', { size: 'small', cpu: 2, memory: 100 })
    await Bun.sleep(120)
    await h.worker(2, 'small#1')
    await Bun.sleep(50)
    expect(h.o.warmUpMs()).toBeGreaterThanOrEqual(100)
    // By the size it was asked as; the one that joined on its own has none.
    expect([...h.o.warmUpsMs().keys()]).toEqual(['small'])
    expect(h.o.warmUpsMs().get('small')).toBe(h.o.warmUpMs()!)
  } finally {
    await h.stop()
  }
})

it('gives a task that filled its worker a bigger one', async () => {
  const h = await harness(new Map([node('heavy')]), () => ({
    cores: Infinity,
    memory: Infinity,
    above: { cores: 2, memory: 100 },
  }))
  try {
    await h.worker(2)
    await Bun.sleep(50)
    // It filled a 2-core worker: the idle one is passed over for the
    // bigger one starting.
    h.o.spawned('big#2', { size: 'big', cpu: 8, memory: 1000 })
    void h.o.execute(h.req('heavy'))
    await Bun.sleep(50)
    const big = await h.worker(8, 'big#2')
    expect(await big.batches()).toEqual([['heavy']])
  } finally {
    await h.stop()
  }
}, 30_000)

// Two 4-core machines declared 3: the first, measured above 3, was the bigger
// one its own failed task's retry waited for, and no worker took it (2026-12-25).
it('a retry of a task that filled its worker does not wait for the worker it leaves', async () => {
  const h = await harness(new Map([node('heavy')]), () => ({
    cores: Infinity,
    memory: Infinity,
    above: { cores: 3, memory: Infinity },
  }))
  try {
    h.o.spawned('s#1', { size: 's', cpu: 3, memory: 100 })
    const a = await h.worker(4, 's#1')
    const first = h.o.execute(h.req('heavy'))
    expect(await a.batches()).toEqual([['heavy']])
    for (let i = 0; i < 6; i++) {
      const load = { cpu: 3.6, memory: 10, tasks: 3.5 }
      await a.say({ type: 'report', running: ['heavy'], batch: 1, load })
      await Bun.sleep(20)
    }
    h.o.spawned('s#2', { size: 's', cpu: 3, memory: 100 })
    const b = await h.worker(4, 's#2')
    await a.finish('heavy', 'k-heavy', { exitCode: 1 })
    expect((await first).exitCode).toBe(1)
    void h.o.execute({ ...h.req('heavy'), attempt: 2 })
    const sent = await Promise.race([b.batches(), Bun.sleep(2_000).then(() => 'none')])
    expect(sent).toEqual([['heavy']])
  } finally {
    await h.stop()
  }
}, 30_000)

// A size that says 8 cores on a 2-core runner: the heavy task waited for a
// bigger one and the run asked that size again and again for good
// (2026-11-23, a docs sample on local()).
it('runs a task that filled its worker on the bigger size even when that size joins no bigger', async () => {
  const h = await harness(new Map([node('heavy')]), () => ({
    cores: Infinity,
    memory: Infinity,
    above: { cores: 2, memory: Infinity },
  }))
  try {
    h.o.spawned('big#1', { size: 'big', cpu: 8, memory: 1000 })
    void h.o.execute(h.req('heavy'))
    await Bun.sleep(50)
    const big = await h.worker(2, 'big#1')
    const sent = await Promise.race([big.batches(), Bun.sleep(2_000).then(() => 'none')])
    expect(sent).toEqual([['heavy']])
  } finally {
    await h.stop()
  }
}, 30_000)

// A bigger worker of another platform cannot take it: a Mac task that
// filled its Mac waited for a Linux worker to join, and then ran on the Mac.
it('a task that filled its worker waits for no bigger one of another platform', async () => {
  const h = await harness(new Map([node('heavy', [], 'darwin-arm64')]), () => ({
    cores: Infinity,
    memory: Infinity,
    above: { cores: 2, memory: 100 },
  }))
  try {
    const mac = await h.worker(2, undefined, 'darwin-arm64')
    h.o.spawned('big#1', { size: 'big', cpu: 8, memory: 1000, platform: 'linux-x64' })
    await Bun.sleep(50)
    void h.o.execute({ ...h.req('heavy'), platform: 'darwin-arm64' })
    const sent = await Promise.race([mac.batches(), Bun.sleep(2_000).then(() => 'none')])
    expect(sent).toEqual([['heavy']])
  } finally {
    await h.stop()
  }
}, 30_000)

// A failed-jobs rerun of PR 6175's CI hung 25 minutes (2026-12-08): its first
// attempt ran @vzn/vx-migrate#test.bun.live on a full worker, so history said
// it filled one, and a whole worker books all its memory. An idle worker's
// machine reads some memory in use, so it never had all of it free: the task
// waited for good, its worker held idle.
it('runs a task that filled its worker on an idle one whose machine uses some memory', async () => {
  const h = await harness(new Map([node('heavy')]), () => ({
    cores: Infinity,
    memory: Infinity,
    above: { cores: 4, memory: Infinity },
  }))
  try {
    const a = await h.worker(4, 'small#1')
    await a.say({ type: 'report', running: [], batch: 0, load: { cpu: 0.1, memory: 10, tasks: 0 } })
    await Bun.sleep(50)
    void h.o.execute(h.req('heavy'))
    const sent = await Promise.race([a.batches(), Bun.sleep(2_000).then(() => 'none')])
    expect(sent).toEqual([['heavy']])
  } finally {
    await h.stop()
  }
}, 30_000)

it('a worker’s reason is its error line, not the hint after it', () => {
  expect([
    errorLine("\u001b[31m✗\u001b[0m vx  'dte' is not a vx command\n  fix  vx run dev --all\n"),
    errorLine('resolving\nerror: cannot find module\n  at x\n'),
    errorLine('just this\n\n'),
    errorLine(''),
    // A worktree whose `.vx/workspace.ts` failed to load: core says why on
    // the lines below the `✗` one, which the row dropped (2026-11-11).
    errorLine(
      "✗ vx  unknown command: dte\n\n  (plugin verbs could not be looked up: .vx/workspace failed to load: cannot find './gen.ts') (see `vx help`)\n",
    ),
    errorLine('✗ vx  refused\n\n  a\n  b\n  c\n  d\n\n  fix  x\n'),
    // git's own, from a container's clone (2026-10-21).
    errorLine(
      "warning: templates not found\nfatal: detected dubious ownership in repository at '/src/.git'\nTo add an exception...\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n",
    ),
  ]).toEqual([
    "✗ vx  'dte' is not a vx command",
    'error: cannot find module',
    'just this',
    '',
    "✗ vx  unknown command: dte (plugin verbs could not be looked up: .vx/workspace failed to load: cannot find './gen.ts') (see `vx help`)",
    '✗ vx  refused a b c',
    "fatal: detected dubious ownership in repository at '/src/.git'",
  ])
})

// Main fd9afe0: a Mac's tasks' exits said 1.8 cores and they ran at half
// their share; the machine's busy cores beside its tasks' trees say where.
it('reads each running task’s process tree every look: the cores its tree used since the last', async () => {
  // One and a half cores of CPU for t1 since it was watched, by the clock:
  // a fixed 30 ms a look read under a core once a loaded machine's timer
  // stretched the 20 ms looks past 60 ms.
  let from = 0
  const trees = treeMeter(async (roots) => {
    const cpu = 1.5 * (performance.now() - from)
    return new Map(roots.map((r) => [r, { cpuMs: r === 7 ? cpu : 0, rssBytes: 0 }]))
  }, 20)
  try {
    from = performance.now()
    trees.watch('t1', 7)
    trees.watch('t2', 8)
    for (let i = 0; i < 500 && trees.now() === 0; i++) await Bun.sleep(20)
    expect(trees.now()).toBeGreaterThan(1)
    trees.drop('t1')
    for (let i = 0; i < 500 && trees.now() > 0; i++) await Bun.sleep(20)
    expect(trees.now()).toBe(0)
  } finally {
    trees.stop()
  }
})

// Tasks of 400 ms read 0 cores: their CPU was taken for the system's, and
// halved the worker's cores.
it('counts the CPU of tasks that started and ended between two looks', async () => {
  const trees = treeMeter(async () => new Map(), 200)
  const from = performance.now()
  try {
    trees.watch('t1', 7)
    trees.drop('t1', 80)
    trees.watch('t2', 8)
    trees.drop('t2', 80)
    expect(trees.now()).toBe(0)
    while (trees.now() === 0 && performance.now() - from < 10_000) await Bun.sleep(5)
    const cores = trees.now()
    // 160 ms over the look, however late a loaded machine's timer made it.
    expect(cores).toBeLessThanOrEqual(0.8)
    expect(cores).toBeGreaterThanOrEqual(Math.floor((160 / (performance.now() - from)) * 90) / 100)
  } finally {
    trees.stop()
  }
})

// Workers run the run's tree: a key that folds an untracked file was
// saved from a run without it, a stale hit for the next run here
// (2026-10-24, untracked a/src/z: the hit replayed the output that lacked it).
it('fails a task whose key folds a file the run’s tree lacks, naming it', async () => {
  const root = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', ...a], { cwd: root })
      .stdout.toString()
      .trim()
  git('init', '-q')
  await mkdir(path.join(root, 'a/src'), { recursive: true })
  await writeFile(path.join(root, 'a/src/x'), 'x\n')
  git('add', '-A')
  git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
  await writeFile(path.join(root, 'a/src/z'), 'z\n')
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root,
      tree: git('rev-parse', 'HEAD^{tree}'),
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    const req = (taskId: string, ...paths: string[]) =>
      ({
        taskId,
        cwd: path.join(root, 'a'),
        inputs: { files: paths.map((p) => ({ path: p, digest: 'd' })) },
      }) as unknown as ExecuteRequest
    await expect(o.execute(req('a#build', 'a/src/x', 'a/src/z'))).rejects.toThrow(
      "a#build keys a/src/z, which git does not track, so no worker has it: git add it (and commit it for workers on CI), or leave it out of the task's inputs",
    )
    await o.close()
    // The advice holds: the run's tree is the tracked files as they are,
    // so `git add` alone puts the file in what local() workers check out.
    git('add', 'a/src/z')
    const { tree } = await snapshot(root)
    expect(git('ls-tree', '-r', '--name-only', tree, 'a/src').split('\n')).toEqual([
      'a/src/x',
      'a/src/z',
    ])
  } finally {
    await served.stop()
  }
})

// A worker runs a task in its project's directory of the run's tree: a
// project whose config is untracked is not there, and every worker failed
// to spawn it, exit 127, saying only that the directory did not exist. A
// plugin's project has no vx.config (turbo() reads package.json): the
// reason named one anyway (2026-11-11).
it('fails a task whose project the run’s tree lacks, naming it', async () => {
  const root = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', ...a], { cwd: root })
      .stdout.toString()
      .trim()
  git('init', '-q')
  await mkdir(path.join(root, 'a/src'), { recursive: true })
  await mkdir(path.join(root, 'e'))
  await writeFile(path.join(root, 'a/src/x'), 'x\n')
  git('add', '-A')
  git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
  await writeFile(path.join(root, 'e/package.json'), '{"name":"e"}\n')
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root,
      tree: git('rev-parse', 'HEAD^{tree}'),
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    await expect(
      o.execute({ taskId: 'e#hi', cwd: path.join(root, 'e') } as unknown as ExecuteRequest),
    ).rejects.toThrow(
      'e#hi runs in e, where git tracks no file, so no worker has it: git add its project (and commit it for workers on CI)',
    )
    await o.close()
  } finally {
    await served.stop()
  }
})

// A project in a submodule: the run's tree holds its gitlink alone, so a
// worker's checkout has the directory empty, and the task ran green there
// on no sources.
it('fails a task whose project is in a submodule, naming it', async () => {
  const root = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', ...a], { cwd: root })
      .stdout.toString()
      .trim()
  git('init', '-q')
  await mkdir(path.join(root, 'a/src'), { recursive: true })
  await mkdir(path.join(root, 'vendor/s/pkg'), { recursive: true })
  await writeFile(path.join(root, 'a/src/x'), 'x\n')
  git('add', '-A')
  git('update-index', '--add', '--cacheinfo', `160000,${'f'.repeat(40)},vendor/s`)
  git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root,
      tree: git('rev-parse', 'HEAD^{tree}'),
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    for (const dir of ['vendor/s', 'vendor/s/pkg'])
      await expect(
        o.execute({ taskId: 's#hi', cwd: path.join(root, dir) } as unknown as ExecuteRequest),
      ).rejects.toThrow(
        `s#hi runs in ${dir}, in submodule vendor/s, whose files workers do not check out, so no worker has it`,
      )
    await o.close()
  } finally {
    await served.stop()
  }
})

// One `end` holds what the task left: a formatter's 24 000 changed files
// (or a sandbox's 9000 violations) made it over the relay's 1 MiB frame,
// and the run waited for an `end` that never came (2026-10-25).
it('sends a result too long for one relay frame in parts, all of it arriving', async () => {
  const root = await tmp()
  // ~1 MB of names, past a 512 KiB frame, in long names: 24 000 short ones
  // outlasted the test's minute on a loaded CI runner (2026-11-10).
  const many = 4_000
  const long = 'n'.repeat(220)
  await mkdir(path.join(root, 'files'))
  await Promise.all(
    Array.from({ length: many }, (_, i) =>
      writeFile(path.join(root, 'files', `${long}-${i}.txt`), '0\n'),
    ),
  )
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'i')
  const served = servedRelay()
  try {
    const o = sealOrchestrator(
      await join(served.url, R, 'orchestrator', null, undefined),
      R,
      secretProof('s'),
    )
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    const order: RunOrder = {
      task: 'fmt',
      key: 'k-fmt',
      runKey: runKey(R, 'fmt'),
      deps: [],
      nested: [],
      command: "find files -type f -print0 | xargs -0 sed -i 's/0/1/'",
      cwd: '',
      project: '',
      env: { PATH: process.env['PATH'] ?? '' },
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    const changed: string[] = []
    let ended = false
    let parts = 0
    for (let i = 0; i < 400 && !ended; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as {
          type: string
          id?: string
          changed?: string[]
          result?: { changed?: string[] }
        }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'part') {
          parts++
          changed.push(...(m.changed ?? []))
        } else if (m.type === 'end') {
          changed.push(...(m.result?.changed ?? []))
          ended = true
          await o.send(from, { type: 'exit' })
        }
      }
    expect(ended).toBe(true)
    expect(parts).toBeGreaterThan(0)
    expect(changed).toHaveLength(many)
    expect(await code).toBe(0)
  } finally {
    await served.stop()
    // Here, under the test's minute: thousands of files outlast the 5 s hook
    // below on a loaded runner, which failed the test after it passed.
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('takes a result’s parts ahead of its end as one result', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    const ran = h.o.execute(h.req('t', 'k-t'))
    expect(await a.batches()).toEqual([['t']])
    const at = new Date(0).toISOString()
    await a.say({
      type: 'part',
      task: 't',
      changed: ['a/1'],
      violations: [{ line: 'v1', timestamp: at }],
    })
    await a.say({ type: 'part', task: 't', changed: ['a/2'] })
    await a.finish('t', 'k-t', {
      exitCode: 0,
      durationMs: 1,
      changed: ['a/3'],
      violations: [{ line: 'v2', timestamp: at }],
    })
    const res = await ran
    expect(res.changed).toEqual(['a/1', 'a/2', 'a/3'])
    expect(res.violations.map((v) => v.line)).toEqual(['v1', 'v2'])
  } finally {
    await h.stop()
  }
})

// A lost worker's parts were held for the rest of the run: its `end` never comes.
it('drops the parts of a result whose worker is lost before its end', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    const ran = h.o.execute(h.req('t', 'k-t'))
    expect(await a.batches()).toEqual([['t']])
    await a.say({ type: 'part', task: 't', changed: ['a/1'] })
    const held = (h.o as unknown as { parts: Map<string, unknown> }).parts
    for (let i = 0; i < 100 && held.size === 0; i++) await Bun.sleep(10)
    expect(held.size).toBe(1)
    h.o.failed('worker#1', 'exited 137')
    expect(held.size).toBe(0)
    const b = await h.worker(1)
    expect(await b.batches()).toEqual([['t']])
    await b.finish('t', 'k-t', { exitCode: 0, durationMs: 1, changed: ['a/2'] })
    expect((await ran).changed).toEqual(['a/2'])
  } finally {
    await h.stop()
  }
})

// A workspace in a repository subdirectory: git named the file from the
// repository's root, which matched no keyed file, and core saved a task's
// rewrite of its own input under its key (2026-10-25).
it('names a tracked file a task changed as the workspace does, in a repository subdirectory', async () => {
  const repo = await tmp()
  const ws = path.join(repo, 'ws')
  await mkdir(path.join(ws, 'a/gen'), { recursive: true })
  await writeFile(path.join(ws, 'a/in.txt'), '1\n')
  await writeFile(path.join(ws, 'a/gen/g.txt'), '1\n')
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: repo })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'i')
  await writeFile(path.join(ws, 'a/in.txt'), '2\n')
  await writeFile(path.join(ws, 'a/gen/g.txt'), '2\n')
  expect(await changedTracked(ws, 'HEAD')).toEqual(['a/gen/g.txt', 'a/in.txt'])
})

// A worker clears what an earlier task left under a task's outputs, but
// never a tracked file. A git that could not list them (a corrupt index)
// read as none tracked, and committed files under `gen/**` were deleted.
it('refuses a checkout whose tracked files git cannot list', async () => {
  const ws = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(
      [
        'git',
        '-c',
        'user.email=t@vx.local',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...a,
      ],
      { cwd: ws },
    )
  await mkdir(path.join(ws, 'a/gen'), { recursive: true })
  await writeFile(path.join(ws, 'a/gen/g.txt'), '1\n')
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'i')
  expect(trackedFiles(ws)).toEqual(new Set(['a/gen/g.txt']))
  await writeFile(path.join(ws, '.git/index'), 'not an index')
  expect(() => trackedFiles(ws)).toThrow(/git ls-files/)
  // Outside git nothing is tracked.
  expect(trackedFiles(await tmp())).toEqual(new Set())
})

// git quotes a path with a quote, a non-ASCII byte or a newline unless
// asked for NUL-separated names: `"a/\303\251.ts"` started with no
// project's directory, and the forecast missed the task it changed.
it('names a changed path as it is, whatever bytes it holds', async () => {
  const ws = await tmp()
  await mkdir(path.join(ws, 'a'), { recursive: true })
  const git = (...a: string[]) =>
    Bun.spawnSync(
      [
        'git',
        '-c',
        'user.email=t@vx.local',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...a,
      ],
      { cwd: ws },
    )
  git('init', '-q')
  await writeFile(path.join(ws, 'a/x.ts'), '1\n')
  git('add', '-A')
  git('commit', '-qm', 'i')
  const odd = ['a/é.ts', 'a/q"uote.ts', 'a/new\nline.ts']
  for (const f of odd) await writeFile(path.join(ws, f), '1\n')
  git('add', '-A')
  git('commit', '-qm', 'ii')
  expect((await changedSinceParent(ws)).toSorted()).toEqual(odd.toSorted())
})

// `git stash create` writes a commit, and git refuses one with no identity
// (a CI runner with none configured): the snapshot fell back to HEAD, and
// the run's workers checked out a tree without its uncommitted changes.
it('snapshots the uncommitted changes in a checkout with no git identity', async () => {
  const ws = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...a], { cwd: ws })
      .stdout.toString()
      .trim()
  git('init', '-q')
  await writeFile(path.join(ws, 'f.txt'), '1\n')
  git('add', '-A')
  git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
  git('config', 'user.name', '')
  git('config', 'user.email', '')
  await writeFile(path.join(ws, 'f.txt'), '2\n')
  const { tree } = await snapshot(ws)
  expect(tree).not.toBe('')
  expect(git('rev-parse', `${tree}:f.txt`)).toBe(git('hash-object', 'f.txt'))
})

// A file edited in the tick its index was written, to the same size, is
// "racily clean": git trusts its stat only while the file is not newer than
// the index. The snapshot's copy of the index had a fresh mtime, so git took
// the edit for clean and the tree held the old blob, the workers building
// bytes the run never had (CI, 2026-10-29).
it('snapshots an edit made in the tick its index was written', async () => {
  const ws = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...a], { cwd: ws })
      .stdout.toString()
      .trim()
  git('init', '-q')
  const f = path.join(ws, 'f.txt')
  await writeFile(f, '1\n')
  git('add', '-A')
  git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
  const tick = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
  await utimes(f, tick, tick)
  await utimes(path.join(ws, '.git', 'index'), tick, tick)
  git('update-index', '--refresh')
  await utimes(path.join(ws, '.git', 'index'), tick, tick)
  await writeFile(f, '2\n')
  await utimes(f, tick, tick)
  const { tree } = await snapshot(ws)
  expect(git('rev-parse', `${tree}:f.txt`)).toBe(git('hash-object', 'f.txt'))
})

// `git stash create` cannot save a tree holding an intent-to-add entry
// (`git add -N`): the snapshot fell back to HEAD, without the changes.
it('snapshots every tracked file as it is on disk, deletions, modes and intent-to-add too', async () => {
  const ws = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(
      [
        'git',
        '-c',
        'user.email=t@vx.local',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...a,
      ],
      { cwd: ws },
    )
      .stdout.toString()
      .trim()
  git('init', '-q')
  for (const f of ['gone.txt', 'mode.sh', 'mod.txt']) await writeFile(path.join(ws, f), '1\n')
  await symlink('mod.txt', path.join(ws, 'link'))
  git('add', '-A')
  git('commit', '-qm', 'i')
  await rm(path.join(ws, 'gone.txt'))
  await chmod(path.join(ws, 'mode.sh'), 0o755)
  await writeFile(path.join(ws, 'mod.txt'), '2\n')
  await rm(path.join(ws, 'link'))
  await symlink('mode.sh', path.join(ws, 'link'))
  await writeFile(path.join(ws, 'new.txt'), 'new\n')
  git('add', '-N', 'new.txt')
  await writeFile(path.join(ws, 'untracked.txt'), 'u\n')
  const { commit, tree } = await snapshot(ws)
  expect(git('rev-parse', `${commit}^{tree}`)).toBe(tree)
  expect(git('ls-tree', '-r', tree).replace(/ [0-9a-f]{40}/g, '')).toBe(
    [
      '120000 blob\tlink',
      '100644 blob\tmod.txt',
      '100755 blob\tmode.sh',
      '100644 blob\tnew.txt',
    ].join('\n'),
  )
  for (const f of ['mod.txt', 'mode.sh', 'new.txt'])
    expect(git('rev-parse', `${tree}:${f}`)).toBe(git('hash-object', f))
  expect(git('cat-file', 'blob', `${tree}:link`)).toBe('mode.sh')
  // The index and the working tree are as they were.
  expect(git('status', '--porcelain')).toBe(
    ['D gone.txt', ' M link', ' M mod.txt', ' M mode.sh', ' A new.txt', '?? untracked.txt'].join(
      '\n',
    ),
  )
})

// A git that failed answered "nothing changed", and the task's rewrite of
// a tracked file was saved under its clean key.
it('a diff git cannot answer names the checkout as changed, never nothing', async () => {
  const ws = await tmp()
  await mkdir(path.join(ws, 'a'), { recursive: true })
  await writeFile(path.join(ws, 'a/in.txt'), '1\n')
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: ws })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'i')
  expect(await changedTracked(ws, 'HEAD')).toEqual([])
  expect(await changedTracked(ws, '0'.repeat(40))).toEqual(['.'])
})

// A worker checkout whose prepare rewrote a tracked file joined on HEAD's
// tree, and a task keyed on the file saved bytes built from the rewrite
// under the clean key: a stale hit on every machine (2026-10-25).
it('refuses a worker whose checkout changed a tracked file', async () => {
  const root = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd: root })
      .stdout.toString()
      .trim()
  git('init', '-q')
  await writeFile(path.join(root, 'shared.txt'), 'committed\n')
  git('add', '-A')
  git('commit', '-qm', 'i')
  await writeFile(path.join(root, 'shared.txt'), 'rewritten\n')
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: sealOrchestrator(
        await join(served.url, R, 'orchestrator', null, undefined),
        R,
        secretProof('s'),
      ),
      root,
      tree: git('rev-parse', 'HEAD^{tree}'),
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => fakeArtifacts().artifacts,
    })
    expect(await Promise.race([code, Bun.sleep(5000).then(() => 'joined')])).toBe(1)
    await o.close()
    await code
  } finally {
    await served.stop()
  }
})

// `inputs.tasks` leaving the upstream out keys its bytes, which its
// worker restores: such a key was refused (2026-10-25).
it('takes a key that reads a dependency’s outputs, which its worker restores', async () => {
  const root = await tmp()
  const git = (...a: string[]) =>
    Bun.spawnSync(['git', ...a], { cwd: root })
      .stdout.toString()
      .trim()
  git('init', '-q')
  await mkdir(path.join(root, 'a/dist'), { recursive: true })
  await writeFile(path.join(root, 'a/x'), 'x\n')
  git('add', '-A')
  git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i')
  await writeFile(path.join(root, 'a/dist/out'), 'built\n')
  await writeFile(path.join(root, 'a/z'), 'z\n')
  const node = (id: string, deps: string[], outputs?: string[]) =>
    [
      id,
      {
        id,
        deps,
        projectDir: path.join(root, 'a'),
        config: outputs === undefined ? {} : { outputs: { files: outputs }, cache: true },
      } as unknown as TaskNode,
    ] as const
  const nodes = new Map([node('a#gen', [], ['dist/**']), node('a#use', ['a#gen'])])
  const blob = (p: string): string => git('rev-parse', `HEAD:${p}`) || 'untracked'
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root,
      tree: git('rev-parse', 'HEAD^{tree}'),
      nodes: () => nodes,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    const req = (...paths: string[]) =>
      ({
        taskId: 'a#use',
        cwd: path.join(root, 'a'),
        // A tracked file's as the commit holds it: one keyed otherwise is refused.
        inputs: { files: paths.map((p) => ({ path: p, digest: blob(p) })) },
      }) as unknown as ExecuteRequest
    const queued = await Promise.race([
      o.execute(req('a/x', 'a/dist/out')).then(
        () => 'ran',
        (err: Error) => err.message,
      ),
      Bun.sleep(200).then(() => 'queued'),
    ])
    expect(queued).toBe('queued')
    await expect(o.execute(req('a/x', 'a/z'))).rejects.toThrow(
      'a#use keys a/z, which git does not track',
    )
    await o.close()
  } finally {
    await served.stop()
  }
})

it('names the submodule of a keyed file the run’s tree holds only as a gitlink', async () => {
  const root = await tmp()
  const git = (cwd: string, ...a: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...a], { cwd })
      .stdout.toString()
      .trim()
  git(root, 'init', '-q')
  const sub = path.join(root, 'a/vendor')
  await mkdir(sub, { recursive: true })
  await writeFile(path.join(sub, 'x'), 'x\n')
  git(sub, 'init', '-q')
  git(sub, 'add', '-A')
  git(sub, 'commit', '-qm', 'v')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'i')
  const served = servedRelay()
  try {
    const o = new Orchestrator({
      me: await join(served.url, R, 'orchestrator', null, undefined),
      root,
      tree: git(root, 'rev-parse', 'HEAD^{tree}'),
      nodes: () => undefined,
      need: () => ({ cores: 1, memory: 0 }),
      artifacts: fakeArtifacts().artifacts,
      cacheFacts: async () => ({ refs: [], lent: {} }),
      run: R,
      keys: R,
      keyOf: () => undefined,
    })
    const req = {
      taskId: 'a#build',
      cwd: path.join(root, 'a'),
      inputs: { files: [{ path: 'a/vendor/x', digest: 'd' }] },
    }
    await expect(o.execute(req as unknown as ExecuteRequest)).rejects.toThrow(
      "a#build keys a/vendor/x, in submodule a/vendor, whose files workers do not check out: leave it out of the task's inputs",
    )
    await o.close()
  } finally {
    await served.stop()
  }
})

// docker(), 2026-10-25: a worker that cannot host a task's sandbox faulted
// it, each worker it reached left the run, and unsandboxed tasks failed with
// no worker left. The task's own error fails the task, as core fails it.
it('fails a task on its own error and keeps the worker', async () => {
  const root = await tmp()
  // A project dir the sandbox refuses: a backslash on Linux (a bracket runs
  // there since 2026-11-22), a bracket on macOS.
  const bad = process.platform === 'linux' ? 'p\\1' : 'p[1]'
  await mkdir(path.join(root, bad))
  const served = servedRelay()
  const url = served.url
  try {
    const raw = await join(url, R, 'orchestrator', null, undefined)
    const o = sealOrchestrator(raw, R, secretProof('s'))
    const code = runWorker({
      relay: url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore() {
          return null
        },
      }),
    })
    const order = (task: string, project: string): RunOrder => ({
      task,
      runKey: runKey(R, task),
      deps: [],
      nested: [],
      command: 'true',
      cwd: project,
      project,
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
      ...(project === '' ? {} : { sandbox: { config: {} } }),
    })
    const ends = new Map<string, number>()
    const seen: string[] = []
    for (let i = 0; i < 100 && ends.size < 2; i++) {
      for (const { from, body } of flat(await o.poll())) {
        const m = body as {
          type: string
          id?: string
          task?: string
          result?: { exitCode: number }
        }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [order('t1', bad), order('t2', '')],
          })
        } else if (m.type === 'end') ends.set(m.task!, m.result!.exitCode)
        else seen.push(m.type)
      }
    }
    expect(seen).not.toContain('fault')
    expect(Object.fromEntries(ends)).toEqual({ t1: 1, t2: 0 })
    await raw.leave()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// 2026-12-15: a task that failed on its own error left the worker's
// `running` before its end was saved; a report sent meanwhile named it no
// more, and the orchestrator ran it again elsewhere as one the worker lost.
it('names a task failing on its own error in each report until its end', async () => {
  const root = await tmp()
  const bad = process.platform === 'linux' ? 'p\\1' : 'p[1]'
  await mkdir(path.join(root, bad))
  const served = servedRelay({ heartbeatMs: 100 })
  try {
    const raw = await join(served.url, R, 'orchestrator', null, undefined)
    const o = sealOrchestrator(raw, R, secretProof('s'))
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        // A save slower than a heartbeat: a report goes out while it lasts.
        async save() {
          await Bun.sleep(600)
        },
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore() {
          return null
        },
      }),
    })
    const seen: string[] = []
    for (let i = 0; i < 200 && !seen.includes('end'); i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; batch?: number; running?: string[] }
        if (from === 'relay' && m.type === 'joined') {
          await o.send(m.id!, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 2,
            memory: 1e9,
          })
          await o.send(m.id!, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [
              {
                task: 't1',
                runKey: runKey(R, 't1'),
                deps: [],
                nested: [],
                command: 'true',
                cwd: bad,
                project: bad,
                env: {},
                outputs: { files: [], workspaceFiles: [] },
                cores: 1,
                memory: 0,
                sandbox: { config: {} },
              },
            ],
          })
        } else if (m.type === 'report') seen.push(`report ${m.batch} [${m.running!.join()}]`)
        else seen.push(m.type)
      }
    expect(seen).toContain('end')
    expect(seen.slice(0, seen.indexOf('end'))).not.toContain('report 1 []')
    await raw.leave()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// 2026-10-25: a task of 9000 dependencies made an order over the relay's
// 1 MiB frame; the send was refused (413) and the task failed. Its deps go
// ahead in parts, joined by the worker.
it('sends an order too long for one frame with its deps ahead, all of them arriving', async () => {
  const ids = Array.from({ length: 9000 }, (_, i) => `some/long-dependency-task-name#build-${i}`)
  const out = { files: ['out/**'] }
  const nodes = new Map<string, TaskNode>(
    [...ids, 'final'].map((id) => [
      id,
      {
        id,
        deps: id === 'final' ? ids : [],
        projectDir: '/ws',
        config: { exec: { command: 'x' }, outputs: out, cache: true },
      } as unknown as TaskNode,
    ]),
  )
  const h = await harness(nodes, undefined, undefined, (id) => `k-${id}`)
  try {
    const a = await h.worker(1)
    void h.o.execute(h.req('final', 'k-final'))
    const deps: string[] = []
    let batch: SentOrder[] | undefined
    for (let i = 0; i < 50 && batch === undefined; i++)
      for (const { body } of await a.poll()) {
        const m = body as ToWorker
        if (m.type === 'deps') deps.push(...m.deps.map((d) => (typeof d === 'string' ? d : d.task)))
        if (m.type === 'batch') batch = m.tasks
      }
    expect(batch?.map((o) => [o.task, o.deps.length])).toEqual([['final', 0]])
    expect(deps).toEqual(ids)
  } finally {
    await h.stop()
  }
}, 30_000)

it('restores the deps sent ahead of an order with its own', async () => {
  const root = await tmp()
  const served = servedRelay()
  const restored: string[] = []
  try {
    const raw = await join(served.url, R, 'orchestrator', null, undefined)
    const o = sealOrchestrator(raw, R, secretProof('s'))
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(key) {
          restored.push(key)
          return []
        },
      }),
    })
    const dep = (i: number) => ({
      task: `d${i}`,
      key: `k-d${i}`,
      project: '',
      outputs: { files: ['out/**'], workspaceFiles: [] },
      nested: [],
    })
    const order: RunOrder = {
      task: 't',
      runKey: runKey(R, 't'),
      deps: [dep(3)],
      nested: [],
      command: 'true',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    }
    let ended = false
    for (let i = 0; i < 100 && !ended; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string }
        if (from === 'relay' && m.type === 'joined') {
          const w = m.id!
          await o.send(w, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 1,
            memory: 1e9,
          })
          await o.send(w, { type: 'deps', task: 't', deps: [dep(1)] })
          await o.send(w, { type: 'deps', task: 't', deps: [dep(2)] })
          await o.send(w, { type: 'batch', n: 1, root, realRoot: root, tasks: [order] })
        } else if (m.type === 'end') ended = true
      }
    expect(ended).toBe(true)
    expect(restored.toSorted()).toEqual(['k-d1', 'k-d2', 'k-d3'])
    await raw.leave()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

// 2026-11-05: an order names a dependency its worker was sent whole by name
// alone. The worker makes it whole again; one it never got whole faults the
// task, never runs it without the dependency.
it('takes a dependency by name once it was sent whole', async () => {
  const root = await tmp()
  const served = servedRelay()
  const restored: string[] = []
  try {
    const raw = await join(served.url, R, 'orchestrator', null, undefined)
    const o = sealOrchestrator(raw, R, secretProof('s'))
    const code = runWorker({
      relay: served.url,
      run: R,
      root,
      token: async () => undefined,
      proof: secretProof('s'),
      artifacts: () => ({
        async save() {},
        async output() {
          return null
        },
        async share() {
          return false
        },
        async resend() {
          return false
        },
        async restore(key) {
          restored.push(key)
          return []
        },
      }),
    })
    const dep = (i: number) => ({
      task: `d${i}`,
      key: `k-d${i}`,
      project: '',
      outputs: { files: ['out/**'], workspaceFiles: [] },
      nested: [],
    })
    const order = (task: string, deps: SentOrder['deps']): SentOrder => ({
      task,
      runKey: runKey(R, task),
      deps,
      nested: [],
      command: 'true',
      cwd: '',
      project: '',
      env: {},
      outputs: { files: [], workspaceFiles: [] },
      cores: 1,
      memory: 0,
    })
    const ended: string[] = []
    const faults: string[] = []
    for (let i = 0; i < 100 && ended.length + faults.length < 3; i++)
      for (const { from, body } of flat(await o.poll())) {
        const m = body as { type: string; id?: string; task?: string; reason?: string }
        if (from === 'relay' && m.type === 'joined') {
          const w = m.id!
          await o.send(w, {
            type: 'welcome',
            name: 'a',
            cache: { refs: [], lent: {} },
            cores: 4,
            memory: 1e9,
          })
          await o.send(w, { type: 'deps', task: 't1', deps: [dep(1)] })
          await o.send(w, {
            type: 'batch',
            n: 1,
            root,
            realRoot: root,
            tasks: [order('t1', [dep(2)]), order('t2', ['d1', 'd2'])],
          })
          await o.send(w, {
            type: 'batch',
            n: 2,
            root,
            realRoot: root,
            tasks: [order('t3', ['d9'])],
          })
        } else if (m.type === 'end') ended.push(m.task!)
        else if (m.type === 'fault') faults.push(`${m.task}: ${m.reason}`)
      }
    expect([ended.toSorted(), faults, restored.toSorted()]).toEqual([
      ['t1', 't2'],
      ['t3: was sent d9 by name, never whole'],
      ['k-d1', 'k-d2'],
    ])
    await raw.leave()
    expect(await code).toBe(0)
  } finally {
    await served.stop()
  }
})

it('stops a task’s outputs where core does, a project with no task in the run included', () => {
  const node = { projectDir: '/r/a', outputWalls: ['/r/a/b'] } as unknown as TaskNode
  expect(wallsOf(node, '/r')).toEqual(['a/b'])
  expect(wallsOf({ projectDir: '/r/c' } as unknown as TaskNode, '/r')).toEqual([])
})

// 2026-10-25: planned after each task's end, 2000 tasks made 1281 plans,
// half the orchestrator's CPU, and its relay found the workers lost.
it('plans at most once a tick, and waits ten times a plan after it', async () => {
  let runs = 0
  const p = pace(() => {
    runs++
    const until = performance.now() + 20
    while (performance.now() < until);
  })
  const end = performance.now() + 300
  while (performance.now() < end) {
    p.soon()
    p.soon()
    await Bun.sleep(5)
  }
  // Each run of 20 ms waits 200 ms: two in 300 ms, three at most.
  expect(runs).toBeGreaterThanOrEqual(1)
  expect(runs).toBeLessThanOrEqual(3)
  const before = runs
  p.now()
  expect(runs).toBe(before + 1)
})

// Audit, 2026-10-28: a removed path through a symlinked output dir deleted
// another project's source and a file outside the workspace.
it('removes a worker’s removed outputs only where no link leads elsewhere', async () => {
  const base = await tmp()
  const ws = path.join(base, 'ws')
  const outside = path.join(base, 'outside')
  await mkdir(path.join(ws, 'pkg/dist'), { recursive: true })
  await mkdir(path.join(ws, 'other/src'), { recursive: true })
  await mkdir(outside)
  await writeFile(path.join(ws, 'other/src/index.ts'), 'src')
  await writeFile(path.join(outside, 'victim'), 'x')
  await writeFile(path.join(ws, 'pkg/dist/stale.js'), 'old')
  await symlink('../../other', path.join(ws, 'pkg/dist/in'))
  await symlink(outside, path.join(ws, 'pkg/dist/out'))
  const served = servedRelay()
  const store = fakeArtifacts()
  store.saved.set('k', [])
  const said: string[] = []
  const nodes = new Map([
    [
      't',
      {
        id: 't',
        deps: [],
        projectDir: path.join(ws, 'pkg'),
        config: { exec: { command: 'x' } },
      } as unknown as TaskNode,
    ],
  ])
  const o = new Orchestrator({
    me: await join(served.url, R, 'orchestrator', null, undefined),
    root: ws,
    tree: 'c',
    nodes: () => nodes,
    need: () => ({ cores: 1, memory: 10 }),
    artifacts: store.artifacts,
    cacheFacts: async () => ({ refs: [], lent: {} }),
    run: R,
    keys: R,
    keyOf: () => undefined,
    warn: (m) => said.push(m),
  })
  try {
    const w = await join(
      served.url,
      R,
      'worker',
      { v: 1, cores: 1, memory: 100, tree: 'c' },
      undefined,
    )
    const run = o.execute({
      taskId: 't',
      workspaceRoot: ws,
      command: 'true',
      forwardArgs: [],
      cwd: path.join(ws, 'pkg'),
      env: {},
      envDefine: {},
      outputs: { files: ['dist/**'], workspaceFiles: [] },
      onStdout() {},
      onStderr() {},
    } as unknown as ExecuteRequest)
    for (let i = 0; i < 20; i++)
      if ((await w.poll()).some((m) => (m.body as { type: string }).type === 'batch')) break
    await w.send('orchestrator', {
      type: 'end',
      task: 't',
      key: 'k',
      result: {
        exitCode: 0,
        durationMs: 1,
        removed: ['pkg/dist/stale.js', 'pkg/dist/in/src/index.ts', 'pkg/dist/out/victim'],
      },
    })
    expect((await run).exitCode).toBe(0)
    expect((await readdir(path.join(ws, 'pkg/dist'))).sort()).toEqual(['in', 'out'])
    expect(await readdir(path.join(ws, 'other/src'))).toEqual(['index.ts'])
    expect(await readdir(outside)).toEqual(['victim'])
    expect(said).toEqual([
      '[vx] dte: t: kept pkg/dist/in/src/index.ts, which the worker removed: a link on its path leads elsewhere',
      '[vx] dte: t: kept pkg/dist/out/victim, which the worker removed: a link on its path leads elsewhere',
    ])
  } finally {
    await o.close()
    await served.stop()
  }
})

it('serversOf names a task’s servers through groups, and the servers they need', () => {
  const node = (id: string, deps: string[], exec?: Record<string, unknown>) =>
    [id, { id, deps, config: exec === undefined ? {} : { exec } } as unknown as TaskNode] as const
  const nodes = new Map([
    node('s#db', [], { command: 'db', persistent: {} }),
    node('s#api', ['s#db'], { command: 'api', persistent: {} }),
    node('s#env', ['s#api']),
    node('s#build', [], { command: 'build' }),
    node('s#e2e', ['s#env', 's#build'], { command: 'e2e' }),
  ])
  expect(serversOf(nodes, 's#e2e').sort((x, y) => x.localeCompare(y))).toEqual(['s#api', 's#db'])
  expect(serversOf(nodes, 's#build')).toEqual([])
  expect(serversOf(undefined, 's#e2e')).toEqual([])
})

// A plan's timer can ask for a worker after the run closed: its folder
// was made after close removed the run's, and nothing removed it.
it('local() makes no worktree folder for a worker asked after close', async () => {
  const dir = await realpath(await tmp())
  const saved = process.env['TMPDIR']
  process.env['TMPDIR'] = dir
  const adapter = local()
  try {
    await adapter.relay!()
    await adapter.close!()
    await adapter.spawn({
      run: R,
      relay: 'http://127.0.0.1:9',
      size: 's',
      max: 1,
      cpu: 1,
      memory: 1e9,
      index: 1,
      id: 's#1',
      workspaceRoot: dir,
      commit: 'HEAD',
      env: {},
      exited: () => {},
    })
  } finally {
    if (saved === undefined) delete process.env['TMPDIR']
    else process.env['TMPDIR'] = saved
  }
  expect(await readdir(dir)).toEqual([])
})

// A stop or timeout cancels a sent task; a worker slow to answer it held it
// past core's grace, and core's retry went to that worker again. The worker
// drops an order for a task it still runs, and its end of the cancelled
// attempt was taken as the retry's: the retry ended with the cancel's exit
// and never ran.
it('a retry waits for the worker still holding its cancelled attempt, and runs after its end', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(2)
    const stop = new AbortController()
    const first = h.o.execute({ ...h.req('t'), signal: stop.signal })
    expect(await a.batches()).toEqual([['t']])
    stop.abort()
    expect(await a.bodies()).toEqual([{ type: 'cancel', task: 't' }])
    const second = h.o.execute({ ...h.req('t'), attempt: 2 } as ExecuteRequest)
    // Sent nothing while it holds the first: the end that comes is the first's.
    await a.finish('t', 'k-t', { exitCode: 143, durationMs: 1 })
    expect((await first).exitCode).toBe(143)
    expect(await a.batches()).toEqual([['t']])
    await a.finish('t', 'k-t', { exitCode: 0, durationMs: 1 })
    expect((await second).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
}, 30_000)

// A stopped run's task that a worker had begun answered its cancel with no
// `where`: the run's row said `local` beside the worker's `1 aborted`.
it('a cancelled attempt names the worker it ran on', async () => {
  const h = await harness(new Map([node('t'), node('u')]))
  try {
    const a = await h.worker(1)
    const ran = h.o.execute(h.req('u'))
    expect(await a.batches()).toEqual([['u']])
    await a.finish('u', 'k-u')
    const label = (await ran).where
    expect(label).toBeString()
    const stop = new AbortController()
    const first = h.o.execute({ ...h.req('t'), signal: stop.signal })
    expect(await a.batches()).toEqual([['t']])
    stop.abort()
    expect(await a.bodies()).toEqual([{ type: 'cancel', task: 't' }])
    await a.finish('t', 'k-t', { exitCode: 143, durationMs: 1 })
    const end = await first
    expect([end.exitCode, end.where]).toEqual([143, label])
    // Its 143 came with no signal: the worker's row read `1 failed` for it.
    const [m] = h.o.machines()
    expect([m!.done, m!.failed, m!.aborted]).toEqual([1, 0, 1])
  } finally {
    await h.stop()
  }
}, 30_000)

// A cancelled attempt's end that comes after its retry ran elsewhere laid
// the cancelled attempt's files over the retry's, and dependants were sent
// its key for their upstream's files.
it('a cancelled attempt that ends after its retry lays nothing and leaves the retry its key', async () => {
  const h = await harness(new Map([node('t'), node('d', ['t'])]))
  try {
    const a = await h.worker(1)
    const stop = new AbortController()
    const first = h.o.execute({ ...h.req('t'), signal: stop.signal })
    expect(await a.batches()).toEqual([['t']])
    stop.abort()
    expect(await a.bodies()).toEqual([{ type: 'cancel', task: 't' }])
    const b = await h.worker(1)
    const second = h.o.execute({ ...h.req('t'), attempt: 2 } as ExecuteRequest)
    expect(await b.batches()).toEqual([['t']])
    await b.finish('t', 'k-retry')
    expect((await second).exitCode).toBe(0)
    await a.finish('t', 'k-cancelled', { exitCode: 143, durationMs: 1 })
    expect((await first).exitCode).toBe(143)
    expect(h.store.restored).not.toContain('k-cancelled')
    void h.o.execute(h.req('d'))
    await Promise.race([a.batches(), b.batches()])
    const sent = [...a.orders, ...b.orders].find((o) => o.task === 'd')
    expect(sent).toBeDefined()
    expect(sent!.deps.map((d) => d.key)).not.toContain('k-cancelled')
  } finally {
    await h.stop()
  }
}, 30_000)

// The cancelled attempt's late end also wrote its time over the retry's:
// a hung attempt cut by its timeout taught later runs the task's pace.
it('a cancelled attempt that ends after its retry leaves the retry its time', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const a = await h.worker(1)
    const stop = new AbortController()
    const first = h.o.execute({ ...h.req('t'), signal: stop.signal })
    expect(await a.batches()).toEqual([['t']])
    stop.abort()
    expect(await a.bodies()).toEqual([{ type: 'cancel', task: 't' }])
    const b = await h.worker(1)
    const second = h.o.execute({ ...h.req('t'), attempt: 2 } as ExecuteRequest)
    expect(await b.batches()).toEqual([['t']])
    await b.finish('t', 'k-retry', { exitCode: 0, durationMs: 400 })
    expect((await second).exitCode).toBe(0)
    await a.finish('t', 'k-cancelled', { exitCode: 143, durationMs: 60_000 })
    expect((await first).exitCode).toBe(143)
    expect(h.o.finished(() => undefined).map((t) => t.took)).toEqual([400])
  } finally {
    await h.stop()
  }
}, 30_000)

// A minute with nothing sent (the run waiting on a worker's warm-up), then
// tasks sent as it joins: that is the run moving. It warned no task began
// or ended for a minute, each just sent listed as "running for 0 s" (main,
// 2026-11-30).
it('says no stall as tasks are sent after a quiet wait', async () => {
  const waiting: string[] = []
  const beat = 200
  const h = await harness(new Map([node('t1')]), undefined, beat, undefined, undefined, {
    stalled: (w) => waiting.push(w),
    stallMs: 1_000,
  })
  try {
    void h.o.execute(h.req('t1'))
    await Bun.sleep(1_200)
    const a = await h.worker(1)
    expect(await a.batches()).toEqual([['t1']])
    await a.say({ type: 'report', running: ['t1'], batch: 1, load: { cpu: 0, memory: 0 } })
    await Bun.sleep(100)
    expect(waiting).toEqual([])
  } finally {
    await h.stop()
  }
}, 30_000)

// Main's runs after 60cd43b still listed tasks "sent 0 s ago, not begun"
// as a stall: a worker that joined after a long warm-up was sent them, and
// the check ran while their batch was still on its way.
it('says no stall as tasks are sent to a worker that joins after a quiet wait', async () => {
  const waiting: string[] = []
  const h = await harness(new Map([node('t1')]), undefined, 100, undefined, undefined, {
    stalled: (w) => waiting.push(w),
    stallMs: 1_000,
    // A batch's send takes its time: sealed, compressed, through the relay.
    sending: async (_, body) => {
      if ((body as { type?: string }).type === 'batch') await Bun.sleep(250)
    },
  })
  try {
    void h.o.execute(h.req('t1'))
    await Bun.sleep(1_200)
    const a = await h.worker(1)
    expect(await a.batches()).toEqual([['t1']])
    expect(waiting).toEqual([])
  } finally {
    await h.stop()
  }
}, 30_000)

// A task core hands over while its upstream's entry is still being shared
// passed the lost check before the run stranded: queued after, no worker
// ever took it and the run hung until its timeout (2026-11-30).
it('a task handed over as the run strands fails with it, not waits for good', async () => {
  const a = [
    'a',
    {
      id: 'a',
      deps: [],
      projectDir: '/ws',
      config: { exec: { command: 'x' }, cache: true, outputs: { files: ['dist/**'] } },
    } as unknown as TaskNode,
  ] as const
  const h = await harness(new Map([a, node('b', ['a'])]), undefined, 60_000, (id) =>
    id === 'a' ? 'k-a' : undefined,
  )
  try {
    let release!: () => void
    h.store.artifacts.share = () => new Promise<boolean>((r) => (release = () => r(true)))
    h.o.spawned('w#1', { size: 'small', cpu: 1, memory: 1 })
    const b = h.o.execute(h.req('b'))
    await Bun.sleep(20)
    h.o.failed('w#1', 'install exited 1')
    expect(h.o.lost).toBe('no worker could start: w#1 install exited 1')
    release()
    const got = await Promise.race([
      b.then(
        () => 'resolved',
        (e: Error) => `rejected: ${e.message}`,
      ),
      Bun.sleep(1500).then(() => 'hung'),
    ])
    expect(got).toContain('rejected')
  } finally {
    await h.stop()
  }
})

// M, 2026-12-07: "we should book 0.7". The replay behind the report's ideal and advice booked a core each at
// least, so it judged a run by bookings the run never made: four half-core tasks on one 2-core worker ran two
// and two (200 ms), where the run books all four at once.
it('replays a run on the cores its tasks used, not a core each at least', () => {
  const tasks: PlanTask[] = ['a', 'b', 'c', 'd'].map((id) => ({
    id,
    deps: [],
    ms: 100,
    cores: 0.5,
    memory: 1e8,
  }))
  const r = replay(tasks, [{ name: 'two', max: 1, cpu: 2, memory: 16e9 }], () => 0)
  expect(r.endMs).toBe(100)
})

const PLAT = { small: 'linux-x64', mac: 'darwin-arm64' } as Record<string, string>
/** The orchestrator and its planner over `tasks` (id, size), its workers asked of `sizes` (name, max, cores). */
async function rig(
  tasks: [string, string][],
  sizes: [string, number, number][],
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

/** Runs each task sent in 20 ms, until told to exit or its run ends. */
async function working(
  w: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['worker']>>,
  begun: (task: string) => void = () => {},
): Promise<void> {
  for (;;) {
    // quiet: the run is over
    const got = await w.poll().catch(() => undefined)
    if (got === undefined) return
    for (const { body } of got) {
      const m = body as { type: string; tasks?: SentOrder[] }
      if (m.type === 'exit') return void (await w.leave())
      for (const t of m.type === 'batch' ? m.tasks! : []) {
        begun(t.task)
        setTimeout(() => void w.finish(t.task).catch(() => {}), 20)
      }
    }
  }
}

// It was one worker's alone: each reader's platform took it from the other for good.
it('an uncached task read by a Linux and a Mac task runs once on each, not for good', async () => {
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
    { lin: ['gen'], mac: ['gen'] },
    ['lin', 'mac'],
  )
  let gens = 0
  const joined = new Set<string>()
  const joining = setInterval(() => {
    for (const id of asked)
      if (!joined.has(id)) {
        joined.add(id)
        void h
          .worker(2, id, PLAT[id.split('#')[0]!]!)
          .then((w) => working(w, (task) => void (task === 'gen' && gens++)))
      }
  }, 20)
  try {
    run('gen')
    expect(await until(() => ends.has('gen'))).toBe(true)
    run('lin')
    run('mac')
    await until(() => ends.size === 3, 3000)
    expect([[...ends].sort(([x], [y]) => x.localeCompare(y)), gens]).toEqual([
      [
        ['gen', 'passed'],
        ['lin', 'passed'],
        ['mac', 'passed'],
      ],
      2,
    ])
  } finally {
    clearInterval(joining)
    await h.stop()
  }
}, 30_000)

// The run waited for good: only one with nothing online or starting failed its tasks.
it('a Mac task fails once no Mac worker can start, a Linux worker online or not', async () => {
  const { h, asked, ends, run } = await rig(
    [
      ['lin', 'small'],
      ['mac', 'mac'],
    ],
    [
      ['small', 1, 2],
      ['mac', 9, 2],
    ],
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
    await until(() => ends.has('mac'), 3000)
    expect(ends.get('mac')).toMatch(/^failed: no worker could start/)
  } finally {
    await h.stop()
  }
}, 30_000)

// Off work, it still held its size's `max`. No task measured yet, as on a repo's first runs.
it('a faulted Mac worker of a size with max 1 is replaced, a Linux worker online', async () => {
  const { h, asked, ends, run } = await rig(
    [
      ['lin', 'small'],
      ['mac', 'mac'],
    ],
    [
      ['small', 1, 2],
      ['mac', 1, 2],
    ],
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

// An adapter that watches no job says nothing more of it.
it('a started worker refused for its tree counts as a failed start', async () => {
  const { h, asked, ends, run } = await rig([['lin', 'small']], [['small', 9, 2]])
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
  expect(new Set([t1, t2])).toEqual(new Set(['a', 'b']))
  if (ran) await one.say({ type: 'ran', task: t1, startedAt: Date.now() - 50, ranAt: Date.now() })
  await Bun.sleep(300)
  await one.finish(t1!)
  await until(() => r.ends.has(t1!))
  return { ...r, one, two, t2: t2! }
}

// A worker saving reads as idle to the planner, which let it go with the files `x` needs.
for (const ran of [false, true])
  it(`a task after two uncached ones runs, the first's worker ${ran ? 'said its command ended, then saved' : 'only said it ended'}`, async () => {
    const { h, asked, ends, run, one, two, t2 } = await saving(['x'], ran)
    try {
      await two.finish(t2)
      await until(() => ends.has(t2))
      run('x')
      void working(one)
      void working(two)
      const joined = new Set(asked)
      // 15 s: past the 10 s a task waits for the worker holding its files
      await until(() => {
        for (const id of asked)
          if (!joined.has(id))
            void (joined.add(id), h.worker(1, id, PLAT['small']).then((w) => working(w)))
        return ends.has('x')
      }, 15_000)
      expect(ends.get('x')).toBe('passed')
    } finally {
      await h.stop()
    }
  }, 40_000)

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

for (const cached of [true, false])
  it(`a run whose only worker is lost between two tasks goes on, the first ${cached ? 'cached' : 'uncached'}`, async () => {
    const { h, asked, ends, run } = await rig(
      [
        ['a', 'small'],
        ['x', 'small'],
      ],
      [['small', 3, 2]],
      { x: ['a'] },
      cached ? ['a', 'x'] : ['x'],
    )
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
          if (!joined.has(id))
            void (joined.add(id), h.worker(2, id, PLAT['small']).then((w) => working(w)))
        return ends.has('x')
      }, 5000)
      expect(ends.get('x')).toBe('passed')
    } finally {
      await h.stop()
    }
  }, 30_000)

it('a retry whose copy elsewhere fails goes back to the worker holding the files', async () => {
  const h = await harness(new Map([node('g'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 200 })
    await g
    const first = h.o.execute(h.req('u'))
    expect(await a.batches()).toEqual([['u']])
    await a.finish('u', runKey(R, 'u'), { exitCode: 1, durationMs: 1 })
    expect((await first).exitCode).toBe(1)
    const b = await h.worker(1, 'b')
    const u = h.o.execute({ ...h.req('u'), attempt: 2 } as ExecuteRequest)
    expect(await b.batches()).toEqual([['g']])
    await b.finish('g', runKey(R, 'g', 1), { exitCode: 2, durationMs: 1 })
    const next = await Promise.race([a.batches(), Bun.sleep(12_000).then(() => 'nothing')])
    expect(next).toEqual([['u']])
    await a.finish('u', runKey(R, 'u', 1))
    expect((await u).exitCode).toBe(0)
  } finally {
    await h.stop()
  }
}, 30_000)

it('a copy that fails on one worker is made on another idle one', async () => {
  const h = await harness(new Map([node('g'), node('x'), node('u', ['g'])]))
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 200 })
    await g
    h.o.failed('worker#1', 'exited 137')
    const b = await h.worker(1, 'b')
    const c = await h.worker(1, 'c')
    await Bun.sleep(50)
    const u = h.o.execute(h.req('u'))
    const one = await Promise.race([
      b.batches().then((x) => [b, x] as const),
      c.batches().then((x) => [c, x] as const),
    ])
    expect(one[1]).toEqual([['g']])
    await one[0].finish('g', runKey(R, 'g', 1), { exitCode: 2, durationMs: 1 })
    const other = one[0] === b ? c : b
    const t0 = performance.now()
    while (other.orders.length === 0 && performance.now() - t0 < 12_000) await Bun.sleep(50)
    expect(other.orders.map((o) => o.task)).toEqual(['g'])
    void u
  } finally {
    await h.stop()
  }
}, 30_000)

it('the Linux worker a task needs is asked for once its uncached Mac upstream ends', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([
      node('g', [], 'darwin-arm64'),
      node('build', ['g'], 'linux-x64'),
      node('test', ['build'], 'linux-x64'),
    ]),
    undefined,
    400,
    undefined,
    () => 60_000,
    {
      sizes: [
        { name: 'mac', max: 1, cores: 2, memory: 100, platform: 'darwin-arm64', warmUpMs: 10 },
        { name: 'linux', max: 2, cores: 2, memory: 100, platform: 'linux-x64', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, {
          size,
          cpu: 2,
          memory: 100,
          platform: size === 'mac' ? 'darwin-arm64' : 'linux-x64',
        })
        asked.push(id)
        return id
      },
    },
  )
  o = h.o
  try {
    const g = h.o.execute({ ...h.req('g'), platform: 'darwin-arm64' })
    for (let i = 0; i < 40 && asked.length < 1; i++) await Bun.sleep(25)
    expect(asked).toEqual(['mac#1'])
    const mac = await h.worker(2, 'mac#1', 'darwin-arm64')
    expect(await mac.batches()).toEqual([['g']])
    // Sooner than history says.
    await mac.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 100 })
    await g
    void h.o.execute({ ...h.req('build'), platform: 'linux-x64' })
    for (let i = 0; i < 200 && asked.length < 2; i++) await Bun.sleep(25)
    expect(asked).toEqual(['mac#1', 'linux#2'])
  } finally {
    await h.stop()
  }
}, 30_000)

for (const max of [1, 2])
  it(`a worker of a size of ${max} that faults one task beside another is replaced once the other ends`, async () => {
    const asked: string[] = []
    let o: Orchestrator | undefined
    const h = await harness(
      new Map([node('t1'), node('t2')]),
      undefined,
      400,
      undefined,
      () => 1000,
      {
        sizes: [{ name: 'small', max, cores: 2, memory: 100, platform: '', warmUpMs: 10 }],
        spawn: (size) => {
          const id = `${size}#${asked.length + 1}`
          o!.spawned(id, { size, cpu: 2, memory: 100 })
          asked.push(id)
          return id
        },
      },
    )
    o = h.o
    try {
      const t1 = h.o.execute(h.req('t1')).then(
        (r) => r.exitCode,
        (e: Error) => e.message,
      )
      const t2 = h.o.execute(h.req('t2')).then(
        (r) => r.exitCode,
        (e: Error) => e.message,
      )
      for (let i = 0; i < 40 && asked.length === 0; i++) await Bun.sleep(25)
      const a = await h.worker(2, 'small#1')
      expect((await a.batches()).flat().sort()).toEqual(['t1', 't2'])
      await a.say({ type: 'fault', task: 't1', reason: 'ENOSPC' })
      await Bun.sleep(200)
      await a.finish('t2')
      expect(await Promise.race([t2, Bun.sleep(3000)])).toBe(0)
      for (let i = 0; i < 80 && asked.length === 1; i++) await Bun.sleep(25)
      expect(asked).toEqual(['small#1', 'small#2'])
      const b = await h.worker(2, 'small#2')
      expect(await b.batches()).toEqual([['t1']])
      await b.finish('t1')
      expect(await t1).toBe(0)
    } finally {
      await h.stop()
    }
  })

it('no worker is asked for a task whose uncached upstream is being made on a free one', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const mac = 'darwin-arm64'
  const h = await harness(
    new Map([
      node('gen', [], mac),
      node('fill', [], mac),
      node('test', ['gen'], 'linux-x64'),
      node('long', [], 'linux-x64'),
    ]),
    undefined,
    400,
    undefined,
    (id) => ({ gen: 300, fill: 60_000, test: 5_000, long: 60_000 })[id]!,
    {
      sizes: [
        { name: 'mac', max: 1, cores: 2, memory: 100, platform: mac, warmUpMs: 2000 },
        { name: 'linux', max: 5, cores: 2, memory: 100, platform: 'linux-x64', warmUpMs: 2000 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        const platform = size === 'mac' ? mac : 'linux-x64'
        o!.spawned(id, { size, cpu: 2, memory: 100, platform })
        asked.push(id)
        return id
      },
    },
  )
  o = h.o
  try {
    const go = (id: string, platform: string) => h.o.execute({ ...h.req(id), platform })
    const gen = go('gen', mac)
    void go('fill', mac)
    void go('long', 'linux-x64')
    for (let i = 0; i < 40 && asked.length < 2; i++) await Bun.sleep(25)
    expect(asked.length).toBe(2)
    const ws = await Promise.all(
      asked.slice(0, 2).map((id) => h.worker(2, id, id.startsWith('mac') ? mac : 'linux-x64')),
    )
    const got = await Promise.all(ws.map(async (w) => (await w.batches()).flat()))
    const holder = got.findIndex((b) => b.includes('gen'))
    await ws[holder]!.finish('gen', runKey(R, 'gen'))
    await gen
    void go('test', 'linux-x64')
    expect(await ws[1 - holder]!.batches()).toEqual([['gen']])
    await Bun.sleep(200)
    expect(asked.length).toBe(2)
  } finally {
    await h.stop()
  }
})

for (const how of ['fault', 'lost'] as const)
  it(`a copy of an uncached task that ends ${how} on every worker ends the run`, async () => {
    const asked: string[] = []
    let o: Orchestrator | undefined
    const mac = 'darwin-arm64'
    const h = await harness(
      new Map([node('gen', [], mac), node('test', ['gen'], 'linux-x64')]),
      undefined,
      400,
      undefined,
      undefined,
      {
        sizes: [
          { name: 'mac', max: 1, cores: 2, memory: 100, platform: mac, warmUpMs: 10 },
          { name: 'linux', max: 1, cores: 2, memory: 100, platform: 'linux-x64', warmUpMs: 10 },
        ],
        spawn: (size) => {
          const id = `${size}#${asked.length + 1}`
          o!.spawned(id, {
            size,
            cpu: 2,
            memory: 100,
            platform: size === 'mac' ? mac : 'linux-x64',
          })
          asked.push(id)
          return id
        },
      },
    )
    o = h.o
    try {
      const gen = h.o.execute({ ...h.req('gen'), platform: mac })
      const m = await h.worker(2, 'mac#1', mac)
      expect(await m.batches()).toEqual([['gen']])
      await m.finish('gen', runKey(R, 'gen'))
      await gen
      let ended: unknown
      void h.o.execute({ ...h.req('test'), platform: 'linux-x64' }).then(
        (r) => (ended = r),
        (e: Error) => (ended = e.message),
      )
      const linux = () => asked.filter((x) => x.startsWith('linux'))
      let tried = 0
      for (let i = 0; i < 400 && ended === undefined && tried < 12; i++) {
        const id = linux()[tried]
        if (id === undefined) {
          await Bun.sleep(25)
          continue
        }
        tried++
        const w = await h.worker(2, id, 'linux-x64')
        expect((await w.batches()).flat()).toContain('gen')
        await w.say({ type: 'start', task: 'gen' })
        if (how === 'fault') await w.say({ type: 'fault', task: 'gen', reason: 'ENOSPC' })
        else {
          await w.leave()
          h.o.failed(id, 'job ended')
        }
      }
      expect(tried).toBeLessThan(12)
      expect(ended).toBeDefined()
    } finally {
      await h.stop()
    }
  }, 30_000)

it('a worker that only keeps a dev server up takes a task bigger than its free memory', async () => {
  const h = await harness(new Map([node('e2e'), node('e2e2')]), () => ({
    cores: 0.25,
    memory: 50,
    servers: [{ id: 'dev', cores: 0 }],
  }))
  try {
    const w = await h.worker(2, 'linux#1')
    const first = h.o.execute(h.req('e2e'))
    expect(await w.batches()).toEqual([['e2e']])
    await w.finish('e2e', runKey(R, 'e2e'))
    await first
    // Quiet for 3 s: its heartbeat says what its machine uses, the server included.
    await w.say({ type: 'report', running: [], batch: 1, load: { cpu: 0, memory: 60, tasks: 0 } })
    await Bun.sleep(50)
    void h.o.execute(h.req('e2e2'))
    expect(await w.batches()).toEqual([['e2e2']])
  } finally {
    await h.stop()
  }
})

it('a task killed for memory every time so far needs the memory it reached', () => {
  const ask = { cores: 2, memory: 4e9 }
  // Only failed runs: a peak, no cores.
  const need = needOf({ p50DurationMs: undefined, maxPeakRssBytes: 2.5e9 } as never, ask)
  expect(need.memory).toBe(2.5e9)
  expect(needOf(undefined, ask).memory).toBe(0)
})

it('a task that filled a small worker, which has a little less than declared, gets the big one', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const size = (name: string, memory: number): PlannerSize => ({
    name,
    max: 2,
    cores: 2,
    memory,
    platform: 'linux-x64',
    warmUpMs: name === 'big' ? 60_000 : 10,
  })
  const h = await harness(
    new Map(['heavy', 'l1', 'l2', 'l3'].map((id) => node(id, [], 'linux-x64'))),
    (id) =>
      id === 'heavy'
        ? {
            cores: Infinity,
            memory: Infinity,
            platform: 'linux-x64',
            above: { cores: Infinity, memory: 100 },
          }
        : { cores: 0.25, memory: 5, platform: 'linux-x64' },
    400,
    undefined,
    () => 2_000,
    {
      sizes: [size('small', 101), size('big', 200)],
      spawn: (name) => {
        const id = `${name}#${asked.length + 1}`
        o!.spawned(id, {
          size: name,
          cpu: 2,
          memory: name === 'big' ? 200 : 101,
          platform: 'linux-x64',
        })
        asked.push(id)
        return id
      },
    },
  )
  o = h.o
  try {
    for (const id of ['heavy', 'l1', 'l2', 'l3'])
      void h.o.execute({ ...h.req(id), platform: 'linux-x64' }).catch(() => {})
    // Every small one that joins has 100, not its 101.
    let joined = 0
    for (let i = 0; i < 200 && asked.length < 6 && !asked.some((a) => a.startsWith('big')); i++) {
      const id = asked[joined]
      if (id === undefined) await Bun.sleep(25)
      else {
        joined++
        await h.worker(2, id, 'linux-x64')
      }
    }
    expect(asked.at(-1)).toStartWith('big')
    expect(asked.length).toBeLessThan(4)
  } finally {
    await h.stop()
  }
}, 30_000)

it('a task killed for filling its worker goes to a bigger one', () => {
  const need = needOf({ p50DurationMs: undefined, maxPeakRssBytes: 4e9, saturatedMemoryBytes: 4e9 })
  expect(need.above).toEqual({ cores: Infinity, memory: 4e9 })
})

// Core hands a retry over a moment after the failure, its outputs cleared
// first: its worker, idle for that moment, was sent home, and the retry
// waited for another to start.
it('a worker whose task failed and may be tried again waits for the retry', async () => {
  for (const retried of [true, false]) {
    const asked: string[] = []
    let o: Orchestrator | undefined
    // Another machine's task keeps the run going.
    const h = await harness(
      new Map([node('t', [], 'linux-x64'), node('other', [], 'darwin-arm64')]),
      (id) => ({ cores: 1, memory: 10, platform: id === 't' ? 'linux-x64' : 'darwin-arm64' }),
      400,
      undefined,
      (id) => (id === 'other' ? 60_000 : 30_000),
      {
        sizes: [
          { name: 'linux', max: 2, cores: 1, memory: 100, platform: 'linux-x64', warmUpMs: 10 },
          { name: 'mac', max: 1, cores: 1, memory: 100, platform: 'darwin-arm64', warmUpMs: 10 },
        ],
        spawn: (size) => {
          const id = `${size}#${asked.length + 1}`
          const platform = size === 'mac' ? 'darwin-arm64' : 'linux-x64'
          o!.spawned(id, { size, cpu: 1, memory: 100, platform })
          asked.push(id)
          return id
        },
      },
    )
    o = h.o
    try {
      const req = { ...h.req('t'), platform: 'linux-x64' as Platform }
      const t = h.o.execute({ ...req, mayRetry: true })
      void h.o.execute({ ...h.req('other'), platform: 'darwin-arm64' as Platform }).catch(() => {})
      for (let i = 0; i < 40 && asked.length < 2; i++) await Bun.sleep(25)
      const at = (name: string) => asked.find((id) => id.startsWith(name))
      const w = await h.worker(1, at('linux'), 'linux-x64')
      await h.worker(1, at('mac'), 'darwin-arm64')
      expect(await w.batches()).toEqual([['t']])
      await w.finish('t', 'k-t', { exitCode: 1, durationMs: 1 })
      expect((await t).exitCode).toBe(1)
      await Bun.sleep(retried ? 300 : 2_300)
      if (retried) {
        void h.o.execute({ ...req, attempt: 2 }).catch(() => {})
        expect(await w.batches()).toEqual([['t']])
      }
      // None came: nothing is left for it.
      else expect(await w.types()).toContain('exit')
      expect(asked.length).toBe(2)
    } finally {
      await h.stop()
    }
  }
}, 30_000)

it('a worker of another place that holds an uncached upstream’s files holds back no worker for its dependant', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('gen'), node('build', ['gen']), node('test', ['gen', 'build'])]),
    (id) => ({ cores: 1, memory: 10, platform: id === 'gen' ? 'mac' : 'linux' }),
    400,
    undefined,
    () => 20_000,
    {
      placeOf: (n) => (n.id === 'gen' ? 'mac' : 'linux'),
      sizes: [
        { name: 'mac', max: 1, cores: 2, memory: 100, platform: 'mac', warmUpMs: 10 },
        { name: 'linux', max: 1, cores: 2, memory: 100, platform: 'linux', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, { size, cpu: 2, memory: 100, platform: size })
        asked.push(id)
        return id
      },
    },
  )
  o = h.o
  try {
    const gen = h.o.execute(h.req('gen'))
    for (let i = 0; i < 40 && asked.length < 1; i++) await Bun.sleep(25)
    const mac = await h.worker(
      2,
      asked.find((a) => a.startsWith('mac')),
      'mac',
    )
    expect((await mac.batches()).flat()).toEqual(['gen'])
    await mac.finish('gen', runKey(R, 'gen'), { exitCode: 0, durationMs: 100 })
    await gen
    void h.o.execute(h.req('build')).catch(() => {})
    for (let i = 0; i < 100 && !asked.some((a) => a.startsWith('linux')); i++) await Bun.sleep(25)
    expect(asked.some((a) => a.startsWith('linux'))).toBe(true)
  } finally {
    await h.stop()
  }
}, 30_000)

it('a size of no `max` has an ideal end', async () => {
  const h = await harness(new Map([node('t1'), node('t2')]))
  try {
    h.o.asked(1, 2, 2, 400, [])
    const w = await h.worker(4)
    const runs = [h.o.execute(h.req('t1')), h.o.execute(h.req('t2'))]
    await w.batches()
    const done = { exitCode: 0, durationMs: 200, cpuMs: 200 }
    await w.finish('t1', 'k-t1', done)
    await w.finish('t2', 'k-t2', done)
    await Promise.all(runs)
    const sizes = (max: number) => [{ name: 'small', max, cpu: 4, memory: 1e10 }]
    expect(h.o.idealMs(() => [], sizes(Infinity))).toBe(h.o.idealMs(() => [], sizes(2)))
  } finally {
    await h.stop()
  }
})

it('a bigger machine that lacks the memory a task took is no bigger one', () => {
  const size = (name: string, cpu: number, memory: number): Size => ({ name, max: 1, cpu, memory })
  const need: Need = {
    cores: Infinity,
    memory: Infinity,
    above: { cores: 2, memory: Infinity },
    peak: 6e9,
  }
  const wide = size('wide', 8, 4e9)
  expect(sized(need, [size('small', 2, 8e9), wide, size('big', 4, 16e9)]).above).toEqual({
    cores: 2,
    memory: Infinity,
    least: 6e9,
  })
  // It filled 4 cores: a size of as many is no bigger one, however much it holds.
  const filled = { ...need, above: { cores: 4, memory: Infinity } }
  const sizes = [size('small', 4, 16e9), wide, size('big', 16, 64e9)]
  expect(sized(filled, sizes).above).toEqual({ cores: 4, memory: Infinity, least: 6e9 })
  // No bigger one holds it, but one as big does.
  expect(sized(filled, [size('small', 4, 16e9), wide]).above?.memory).toBe(6e9 - 1)
  // None holds it: as before.
  expect(sized(need, [wide]).above).toEqual({ cores: 2, memory: Infinity })
})

// Two tasks and their dev server were sent to one worker their own memory
// filled: the server was killed with them, each run again.
it('a server’s memory is booked once on its worker, and the most it held is learned', async () => {
  const memories = new Map([['dev', 40]])
  const h = await harness(
    new Map([node('a'), node('b')]),
    () => ({ cores: 0.25, memory: 35, servers: [{ id: 'dev', cores: 0 }] }),
    undefined,
    undefined,
    undefined,
    { memories, serverMemory: (id) => memories.get(id) ?? 0 },
  )
  try {
    const w = await h.worker(4)
    const a = h.o.execute(h.req('a'))
    void h.o.execute(h.req('b')).catch(() => {})
    // 40 of its 100 for the server, 35 a task.
    expect(await w.batches()).toEqual([['a']])
    await w.say({
      type: 'report',
      running: ['a'],
      batch: 1,
      load: { cpu: 0, memory: 0, tasks: 0, held: { dev: 55, other: 'x' } },
    })
    await w.finish('a')
    await a
    expect(await w.batches()).toEqual([['b']])
    expect([...memories]).toEqual([['dev', 55]])
  } finally {
    await h.stop()
  }
})

it('reads the most memory a server’s processes held', async () => {
  let now = 50
  const trees = treeMeter(
    async (roots) => new Map(roots.map((r) => [r, { cpuMs: 0, rssBytes: now }])),
    10,
  )
  try {
    trees.watch('dev', 7)
    for (let i = 0; i < 500 && trees.memoryOf('dev') === 0; i++) await Bun.sleep(5)
    now = 20
    await Bun.sleep(50)
    expect([trees.memoryOf('dev'), trees.memoryOf('none')]).toEqual([50, 0])
  } finally {
    trees.stop()
  }
})

// Left the job's own, cargo and go looked on the worker for a home it has not.
it('a worker keeps its own tool homes', async () => {
  const h = await harness(new Map([node('t')]))
  try {
    const w = await h.worker(2)
    void h.o
      .execute({
        ...h.req('t'),
        env: { CARGO_HOME: '/job/cargo', GOPATH: '/job/go', RUSTUP_HOME: '/job/rustup', KEPT: '1' },
      })
      .catch(() => {})
    await w.batches()
    expect(w.orders[0]!.env).toEqual({ KEPT: '1' })
  } finally {
    await h.stop()
  }
})

it('a faulty last worker with no other to come fails what waits once its task ends', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('t1'), node('t2')]),
    undefined,
    400,
    undefined,
    () => 1000,
    {
      sizes: [{ name: 'small', max: 1, cores: 2, memory: 100, platform: '', warmUpMs: 10 }],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        o!.spawned(id, { size, cpu: 2, memory: 100 })
        asked.push(id)
        if (asked.length > 1) queueMicrotask(() => o!.failed(id, 'no machine'))
        return id
      },
    },
  )
  o = h.o
  try {
    const t1 = h.o.execute(h.req('t1')).then(
      () => 'passed',
      (e: Error) => e.message,
    )
    const t2 = h.o.execute(h.req('t2'))
    for (let i = 0; i < 40 && asked.length === 0; i++) await Bun.sleep(25)
    const a = await h.worker(2, 'small#1')
    expect((await a.batches()).flat().sort()).toEqual(['t1', 't2'])
    await a.say({ type: 'fault', task: 't1', reason: 'ENOSPC' })
    await Bun.sleep(300)
    await a.finish('t2')
    await t2
    expect(await Promise.race([t1, Bun.sleep(8000)])).toContain('no worker could start')
  } finally {
    await h.stop()
  }
}, 30_000)

// Its first server's idle cores left no room for both: the worker kept the
// server up, ran nothing, and no other was asked.
it('an idle worker keeping a busy server up takes a test that needs a second one', async () => {
  const api = { id: 'api', cores: 1.8 }
  const h = await harness(new Map([node('short'), node('heavy')]), (id) =>
    id === 'short'
      ? { cores: 0.25, memory: 5, servers: [api] }
      : { cores: 2, memory: 5, servers: [api, { id: 'web', cores: 0.5 }] },
  )
  try {
    const w = await h.worker(2)
    const short = h.o.execute(h.req('short'))
    expect(await w.batches()).toEqual([['short']])
    await w.finish('short')
    await short
    void h.o.execute(h.req('heavy')).catch(() => {})
    expect(await w.batches()).toEqual([['heavy']])
  } finally {
    await h.stop()
  }
}, 30_000)

it('a wide task takes a copy on a wide worker, not waiting for a narrow one that holds the files', async () => {
  const h = await harness(
    new Map([node('g'), node('u', ['g'])]),
    (id) => ({
      cores: id === 'u' ? 2 : 1,
      memory: 10,
    }),
    undefined,
    undefined,
    () => 100,
  )
  try {
    const a = await h.worker(1, 'a')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 200 })
    await g
    const b = await h.worker(2, 'b')
    await Bun.sleep(50)
    void h.o.execute(h.req('u')).catch(() => {})
    expect(await b.batches()).toEqual([['g']])
  } finally {
    await h.stop()
  }
}, 30_000)

// Past its replacements a failed start stayed in the plan as starting: a task
// too wide for the worker online waited for it for good.
it('runs a wide task on the narrow worker online when no wide one can start', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('first'), node('heavy')]),
    (id) => ({ cores: id === 'heavy' ? 4 : 1, memory: 10 }),
    undefined,
    undefined,
    () => 1000,
    {
      sizes: [
        { name: 'narrow', max: 1, cores: 1, memory: 100, platform: '', warmUpMs: 10 },
        { name: 'wide', max: 2, cores: 4, memory: 100, platform: '', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        asked.push(id)
        o!.spawned(id, { size, cpu: size === 'wide' ? 4 : 1, memory: 100 })
        if (size === 'wide') setTimeout(() => o!.failed(id, 'install exited 1'), 5)
        return id
      },
    },
  )
  o = h.o
  try {
    h.o.spawned('narrow#0', { size: 'narrow', cpu: 1, memory: 100 })
    const a = await h.worker(1, 'narrow#0')
    void h.o.execute(h.req('heavy')).catch(() => {})
    expect(await a.batches()).toEqual([['heavy']])
    expect(asked).toHaveLength(4)
  } finally {
    await h.stop()
  }
}, 30_000)

// Its entry holds the log alone: laid as whole, a task read a folder that was
// never there, and passed.
it('a file no cache took fails the task on this machine that reads it, with the reason', async () => {
  const h = await harness(new Map([node('gen')]))
  try {
    const w = await h.worker(2)
    const ran = h.o.execute({ ...h.req('gen'), download: 'deferred' } as ExecuteRequest)
    await w.batches()
    await w.finish('gen', 'k-gen', { exitCode: 0, unsent: 'dist/x links out of the workspace' })
    const { exitCode, outputs } = await ran
    expect([exitCode, outputs?.kind]).toEqual([0, 'deferred'])
    const lay = (outputs as { materialize: () => Promise<void> }).materialize()
    expect(await lay.catch((e: Error) => e.message)).toContain('dist/x links out of the workspace')
  } finally {
    await h.stop()
  }
})

// The small one was let go while the task waited for a bigger: the run failed
// at the last start that failed, and asked a small one in the same moment.
it('asks for the smaller size when the bigger one a task waits for cannot start', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('heavy')]),
    () => ({ cores: 1, memory: 50, above: { cores: 1, memory: 100 } }),
    undefined,
    undefined,
    () => 1000,
    {
      home: 'linux-x64',
      sizes: [
        { name: 'small', max: 1, cores: 1, memory: 100, platform: 'linux-x64', warmUpMs: 10 },
        { name: 'big', max: 2, cores: 4, memory: 400, platform: 'linux-x64', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        asked.push(id)
        const big = size === 'big'
        o!.spawned(id, { size, cpu: big ? 4 : 1, memory: big ? 400 : 100, platform: 'linux-x64' })
        if (big) setTimeout(() => o!.failed(id, 'no runner of this size'), 5)
        return id
      },
    },
  )
  o = h.o
  try {
    let failed: unknown
    void h.o.execute(h.req('heavy')).catch((e: unknown) => (failed = e))
    for (let k = 0; k < 100 && !asked.some((id) => id.startsWith('small')); k++) await Bun.sleep(20)
    const small = asked.find((id) => id.startsWith('small'))
    expect(asked).toHaveLength(5)
    const a = await h.worker(1, small, 'linux-x64')
    const sent = await Promise.race([a.batches(), Bun.sleep(2_000).then(() => 'none')])
    expect(sent).toEqual([['heavy']])
    expect(failed).toBeUndefined()
  } finally {
    await h.stop()
  }
}, 30_000)

// No new worker could ever have the files: each was asked, let go as it
// joined, and the next asked, without end.
it('asks no more workers for a task once the copies it needs are given up', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('g'), node('u', ['g'])]),
    (id) =>
      id === 'u'
        ? { cores: 1, memory: 10, above: { cores: 1, memory: 100 } }
        : { cores: 1, memory: 10 },
    undefined,
    undefined,
    () => 1000,
    {
      sizes: [
        { name: 'small', max: 1, cores: 1, memory: 100, platform: '', warmUpMs: 10 },
        { name: 'big', max: 9, cores: 4, memory: 400, platform: '', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        asked.push(id)
        o!.spawned(id, { size, cpu: size === 'big' ? 4 : 1, memory: size === 'big' ? 400 : 100 })
        return id
      },
    },
  )
  o = h.o
  try {
    h.o.spawned('small#0', { size: 'small', cpu: 1, memory: 100 })
    const a = await h.worker(1, 'small#0')
    const g = h.o.execute(h.req('g'))
    expect(await a.batches()).toEqual([['g']])
    await a.finish('g', runKey(R, 'g'), { exitCode: 0, durationMs: 200 })
    await g
    void h.o.execute(h.req('u')).catch(() => {})
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < 100 && asked.length <= i; k++) await Bun.sleep(20)
      const big = await h.worker(4, asked[i])
      expect(await big.batches()).toEqual([['g']])
      await big.say({ type: 'start', task: 'g' })
      await Bun.sleep(50)
      h.o.failed(asked[i]!, 'exited 137')
    }
    expect(await a.batches()).toEqual([['u']])
    expect(asked).toHaveLength(4)
  } finally {
    await h.stop()
  }
}, 30_000)

// A step that works only once per run: its copy, made while the first run went
// on, failed and was made there again about ten times a second.
it('a copy that failed is not made on that worker again while the first run goes on', async () => {
  const readers = Array.from({ length: 6 }, (_, i) => `r${i}`)
  const h = await harness(new Map([node('g'), ...readers.map((r) => node(r, ['g']))]))
  try {
    const a = await h.worker(2, 'a')
    const b = await h.worker(2, 'b')
    const g = h.o.execute(h.req('g'))
    const [onA, onB] = await Promise.all([a.batches(), b.batches()])
    expect([onA, onB]).toEqual([[['g']], [['g']]])
    const [first, copy] = a.orders[0]!.runKey === runKey(R, 'g') ? [a, b] : [b, a]
    await copy.finish('g', copy.orders[0]!.runKey, { exitCode: 1, durationMs: 1 })
    await Bun.sleep(300)
    await first.finish('g', runKey(R, 'g'))
    await g
    const got: string[] = []
    void serving(first, got)
    void serving(copy, got)
    await Promise.all(readers.map((r) => h.o.execute(h.req(r))))
    expect(got.toSorted()).toEqual(readers)
  } finally {
    await h.stop()
  }
}, 30_000)

// Each big worker had one task's files and had failed the other's copy: both
// counted as holding what it reads, so no third was asked, and it waited.
it('asks a third big worker for a task whose copies failed on both online', async () => {
  const asked: string[] = []
  let o: Orchestrator | undefined
  const h = await harness(
    new Map([node('x'), node('g'), node('k'), node('u', ['g', 'k'])]),
    (id) =>
      id === 'u'
        ? { cores: 1, memory: 10, above: { cores: 1, memory: 100 } }
        : { cores: id === 'x' ? 1 : 2, memory: 60 },
    undefined,
    undefined,
    () => 1000,
    {
      sizes: [
        { name: 'small', max: 1, cores: 1, memory: 100, platform: '', warmUpMs: 10 },
        { name: 'w', max: 3, cores: 2, memory: 100, platform: '', warmUpMs: 10 },
      ],
      spawn: (size) => {
        const id = `${size}#${asked.length + 1}`
        asked.push(id)
        o!.spawned(id, { size, cpu: 2, memory: 100 })
        return id
      },
    },
  )
  o = h.o
  try {
    // `u` filled one like it: it waits for a big one.
    h.o.spawned('small#0', { size: 'small', cpu: 1, memory: 100 })
    const small = await h.worker(1, 'small#0')
    void h.o.execute(h.req('x')).catch(() => {})
    expect(await small.batches()).toEqual([['x']])
    for (let i = 0; i < 100 && asked.length < 2; i++) await Bun.sleep(20)
    const a = await h.worker(2, 'w#1')
    const b = await h.worker(2, 'w#2')
    const first = Promise.all([h.o.execute(h.req('g')), h.o.execute(h.req('k'))])
    const ran = await Promise.all([a.batches(), b.batches()])
    expect(ran.flat(2).toSorted()).toEqual(['g', 'k'])
    const slow = { exitCode: 0, durationMs: 500 }
    await a.finish(ran[0][0]![0]!, a.orders[0]!.runKey, slow)
    await b.finish(ran[1][0]![0]!, b.orders[0]!.runKey, slow)
    await first
    void h.o.execute(h.req('u')).catch(() => {})
    // Each makes the copy it lacks, and fails.
    const copies = await Promise.all([a.batches(), b.batches()])
    expect(copies.flat(2).toSorted()).toEqual(['g', 'k'])
    expect(asked).toEqual(['w#1', 'w#2'])
    const failed = { exitCode: 1, durationMs: 1 }
    await a.finish(copies[0][0]![0]!, a.orders[1]!.runKey, failed)
    await b.finish(copies[1][0]![0]!, b.orders[1]!.runKey, failed)
    for (let i = 0; i < 100 && asked.length < 3; i++) await Bun.sleep(50)
    expect(asked).toEqual(['w#1', 'w#2', 'w#3'])
  } finally {
    await h.stop()
  }
}, 30_000)
