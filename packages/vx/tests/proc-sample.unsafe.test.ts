// The live sampler reads the host's process table: under the sandbox's
// own pid namespace /proc is a table of strangers, so this is unsafe.
import * as fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { psTimeMs, sampleTrees } from '../src/exec/proc-sample.js'
import { run } from './helpers/orchestrator.js'
import {
  createTelemetrySource,
  type RunContextRecord,
  type TelemetryRecord,
} from '../src/orchestrator/telemetry.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { gitInitCommit } from './helpers/workspace.js'

const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** A root `sh` that waits on a grandchild burning one core. */
function burner(): ReturnType<typeof Bun.spawn> {
  return Bun.spawn(['sh', '-c', 'sh -c "while :; do :; done" & wait'], {
    stdout: 'ignore',
    stderr: 'ignore',
    detached: true,
  })
}

const BURN_MS = 500

/**
 * A root `sh` that waits on a grandchild Bun which burns until its own CPU
 * reaches BURN_MS, writes `done` to `marker`, then idles: a known quantity
 * of work, however far contention stretches the wall.
 */
function fixedBurner(marker: string): ReturnType<typeof Bun.spawn> {
  const script = `
    const want = ${BURN_MS} * 1000
    for (;;) { const u = process.cpuUsage(); if (u.user + u.system >= want) break }
    require('node:fs').writeFileSync(process.env.MARKER, 'done')
    setInterval(() => {}, 1 << 30)
  `
  return Bun.spawn(['sh', '-c', '"$0" -e "$1" & wait', process.execPath, script], {
    env: { ...process.env, MARKER: marker },
    stdout: 'ignore',
    stderr: 'ignore',
    detached: true,
  })
}

function stop(child: ReturnType<typeof Bun.spawn>): void {
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

describe('sampleTrees', () => {
  it("sums a tree's CPU in ms and memory in bytes, the grandchild's included", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vx-proc-sample-'))
    roots.push(dir)
    const marker = path.join(dir, 'burned')
    const child = fixedBurner(marker)
    try {
      while (!existsSync(marker) || readFileSync(marker, 'utf8') !== 'done') await Bun.sleep(20)
      const usage = (await sampleTrees([child.pid])).get(child.pid)
      // The idle root spends ~0: the CPU is the grandchild's, which stopped
      // burning at BURN_MS of its own. A wrong tick (100 Hz assumed) or a
      // tree that stops at the root reads 10× off or 0. Bounded by the work
      // done, not the wall: a descheduled child accrues wall but not CPU.
      expect(usage).toBeDefined()
      expect(usage!.cpuMs).toBeGreaterThan(BURN_MS * 0.9)
      expect(usage!.cpuMs).toBeLessThan(BURN_MS * 2)
      // A shell and a Bun: above 256 KiB and far below 1 GiB, whatever the unit was.
      expect(usage!.rssBytes).toBeGreaterThan(256 * 1024)
      expect(usage!.rssBytes).toBeLessThan(1024 ** 3)
    } finally {
      stop(child)
    }
  }, 30_000)

  it('has no entry for a root that is gone, and one for a live root beside it', async () => {
    const gone = Bun.spawn(['true'])
    await gone.exited
    const live = burner()
    try {
      const usage = await sampleTrees([gone.pid, live.pid])
      expect([usage.has(gone.pid), usage.has(live.pid)]).toEqual([false, true])
    } finally {
      stop(live)
    }
  })

  it.skipIf(process.platform !== 'linux')(
    "lists a process's threads only where it has more than one, and finds a child of any",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'vx-proc-threads-'))
      roots.push(dir)
      const marker = path.join(dir, 'started')
      // The child is the second thread's, which `/proc` lists under that thread.
      const script = `
        const own = "const c = Bun.spawn(['sleep', '60']); require('node:fs').writeFileSync(process.env.MARKER, String(c.pid))"
        new Worker(URL.createObjectURL(new Blob([own])))
        setInterval(() => {}, 1 << 30)
      `
      const child = Bun.spawn(['sh', '-c', '"$0" -e "$1" & wait', process.execPath, script], {
        env: { ...process.env, MARKER: marker },
        stdout: 'ignore',
        stderr: 'ignore',
        detached: true,
      })
      const lists = spyOn(fs, 'readdirSync')
      try {
        while (!existsSync(marker) || readFileSync(marker, 'utf8') === '') await Bun.sleep(20)
        const started = Number(readFileSync(marker, 'utf8'))
        lists.mockClear()
        const usage = (await sampleTrees([child.pid])).get(child.pid)
        expect(usage!.pids).toContain(started)
        const listed = lists.mock.calls.map(([dir]) => dir)
        expect(listed).toHaveLength(1)
        expect(listed).not.toContain(`/proc/${child.pid}/task`)
      } finally {
        lists.mockRestore()
        stop(child)
      }
    },
  )

  // A look reads every process's stat on the machine, 4 times a second while
  // any task runs. A promise per file cost 1.3 ms of vx's thread a look at 84
  // processes, against 0.44 read in place: such a look ends before a timer
  // queued beside it gets a turn.
  it.skipIf(process.platform !== 'linux')(
    'reads the process table in place, with no turn of the loop per file',
    async () => {
      const live = burner()
      try {
        let turned = false
        const immediate = setImmediate(() => (turned = true))
        const usage = await sampleTrees([live.pid])
        clearImmediate(immediate)
        expect([usage.has(live.pid), turned]).toEqual([true, false])
      } finally {
        stop(live)
      }
    },
  )
})

it("reads ps's time column, macOS hundredths (either decimal point) and days included", () => {
  expect(['0:01.50', '0:01,50', '01:02:03', '2-00:00:01', '12:34', 'x', '1'].map(psTimeMs)).toEqual(
    [1_500, 1_500, 3_723_000, 172_801_000, 754_000, undefined, undefined],
  )
})

const RUN: RunContextRecord = {
  runId: 'r',
  vxVersion: '0.0.0',
  workspaceId: 'w',
  workspaceName: 'ws',
  command: 'vx run x',
  requestedTasks: ['x'],
  cachePolicy: '',
  concurrency: 1,
  flow: 'focused',
  commitSha: null,
  branch: null,
  defaultBranch: null,
  dirty: false,
  ci: false,
  ciProvider: null,
  host: 'h',
  os: 'linux',
  arch: 'x64',
}

describe('the telemetry source samples a tracked task', () => {
  it('only when a sink wants task.sample: otherwise there is nothing to track with', () => {
    const plain = createTelemetrySource({ sinks: [{ onRecord: () => {} }], run: RUN })
    const wanting = createTelemetrySource({
      sinks: [{ wants: ['task.sample'], onRecord: () => {} }],
      run: RUN,
    })
    expect([plain.track === undefined, typeof wanting.track]).toEqual([true, 'function'])
  })

  it('a task untracked before its first look reports no load', () => {
    const source = createTelemetrySource({
      sinks: [{ wants: ['task.sample'], onRecord: () => {} }],
      run: RUN,
      every: () => () => {},
    })
    expect(source.track!('p#t', process.pid)()).toBeUndefined()
  })

  it('each second until untracked, then never again', async () => {
    // The clock is ticked by hand: a 2.3 s wall sleep saw one sample, not
    // two, on a slow macOS runner. The period is asserted, the ticks driven.
    const clock: { ms: number[]; fire?: () => Promise<void>; stops: number } = { ms: [], stops: 0 }
    const records: TelemetryRecord[] = []
    const source = createTelemetrySource({
      sinks: [{ wants: ['task.sample'], onRecord: (r) => void records.push(r) }],
      run: RUN,
      every: (ms, fn) => {
        clock.ms.push(ms)
        clock.fire = fn
        return () => void clock.stops++
      },
    })
    const child = burner()
    try {
      const untrack = source.track!('p#t', child.pid)
      expect([clock.ms, records.length]).toEqual([[1_000], 0])
      await clock.fire!()
      // The second look comes once the tree has burned 10 ms more, however slow
      // the host: a Mac counts in microseconds, and a look in the first one's
      // millisecond has no time to divide by.
      const first = (records[0] as Extract<TelemetryRecord, { kind: 'task.sample' }>).cpuMs
      while (((await sampleTrees([child.pid])).get(child.pid)?.cpuMs ?? 0) <= first + 10) {
        await Bun.sleep(20)
      }
      await clock.fire!()
      expect([records.length, clock.stops]).toEqual([2, 0])
      const load = untrack()
      expect(clock.stops).toBe(1)
      // A burning tree shows cores at its peak and memory on average.
      expect(load!.peakCores).toBeGreaterThan(0)
      expect(load!.avgRssBytes).toBeGreaterThan(0)
      // A tick already due when the timer stopped delivers nothing.
      await clock.fire!()
      expect([clock.ms, records.length]).toEqual([[1_000], 2])
      const [a, b] = records as Extract<TelemetryRecord, { kind: 'task.sample' }>[]
      expect([a!.kind, a!.taskId, a!.runId]).toEqual(['task.sample', 'p#t', 'r'])
      // Cumulative CPU of a burning tree rises between looks.
      expect(b!.cpuMs).toBeGreaterThan(a!.cpuMs)
    } finally {
      stop(child)
    }
  }, 30_000)
})

it('a run hands each spawned task to the sampler, keyed by its id', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'vx-sample-'))
  roots.push(root)
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', workspaces: ['pkg-a'] }),
  )
  await writeLocalWorkspace(root)
  await Bun.write(path.join(root, 'pkg-a/package.json'), JSON.stringify({ name: 'pkg-a' }))
  await Bun.write(
    path.join(root, 'pkg-a/vx.config.mjs'),
    `export default { tasks: { burn: { exec: { command: 'sleep 1.6' } } } }`,
  )
  gitInitCommit(root)
  const records: TelemetryRecord[] = []
  const result = await run({
    cwd: root,
    projects: ['pkg-a'],
    tasks: ['burn'],
    handleSignals: false,
    telemetrySinks: [{ wants: ['task.sample'], onRecord: (r) => void records.push(r) }],
  })
  expect(result.ok).toBe(true)
  const samples = records.filter((r) => r.kind === 'task.sample')
  expect(samples.length).toBeGreaterThan(0)
  expect([...new Set(samples.map((r) => r.taskId))]).toEqual(['pkg-a#burn'])
  // The history keeps what the samples saw.
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'), { readonly: true })
  try {
    const row = db.query('SELECT peak_cores, avg_rss_bytes FROM runs').get() as {
      peak_cores: number | null
      avg_rss_bytes: number | null
    }
    expect(row.peak_cores).toBeGreaterThanOrEqual(0)
    expect(row.avg_rss_bytes).toBeGreaterThan(0)
  } finally {
    db.close()
  }
}, 30_000)
