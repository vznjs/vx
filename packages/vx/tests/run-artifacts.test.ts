// The `--profile` artifact. `run-artifacts.ts` is a pure writer; we feed it
// synthetic outcomes and parse the resulting JSON to verify the shape
// chrome://tracing depends on.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  graphPath,
  isDistributionGraph,
  runGraphLines,
  runMachines,
  writeRunProfile,
} from '../src/orchestrator/run-artifacts.js'
import type { TaskOutcome } from '../src/graph/outcome.js'
import type { TaskNode } from '../src/graph/task-graph.js'
import { type Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

function makeNode(
  project: string,
  taskName: string,
  opts: { exec?: { command: string } | undefined } = {},
): TaskNode {
  return {
    id: `${project}#${taskName}`,
    projectName: project,
    projectDir: `/tmp/${project}`,
    taskName,
    deps: [],
    requested: true,
    config: {
      ...(opts.exec === undefined ? {} : { exec: opts.exec }),
    },
  }
}

function execNode(project: string, taskName: string): TaskNode {
  return makeNode(project, taskName, { exec: { command: 'noop' } })
}

function groupNode(project: string, taskName: string): TaskNode {
  return makeNode(project, taskName, { exec: undefined })
}

describe('writeRunProfile', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'vx-profile-'))
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  const outcome = (overrides: Partial<TaskOutcome> & { node: TaskNode }): TaskOutcome =>
    ({
      status: 'success',
      exitCode: 0,
      durationMs: 100,
      ...overrides,
    }) as TaskOutcome

  it('emits a Chrome-trace JSON shape with one complete event per task', async () => {
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        outcome({
          node: execNode('app', 'build'),
          timing: { startNs: 100_000n, endNs: 200_000n },
          hash: 'h1',
        }),
      ],
    })
    expect(out).toBe(path.join(tmp, 'profile.json'))
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<Record<string, unknown>>
    }
    expect(parsed.traceEvents).toHaveLength(1)
    const ev = parsed.traceEvents[0]!
    expect(ev['name']).toBe('app#build')
    expect(ev['ph']).toBe('X')
    expect(ev['cat']).toBe('success')
    expect(ev['pid']).toBe(1)
    expect(typeof ev['tid']).toBe('number')
    expect(ev['ts']).toBe(100) // 100_000 ns / 1000 = 100 us
    expect(ev['dur']).toBe(100) // (200_000 - 100_000) / 1000 = 100 us
  })

  // A distributed run's workers, in time (2026-10-23): an executor's
  // events join the run's, its processes after the run's own, on one clock.
  it('adds each executor’s events after the run’s process, on the runner’s clock', async () => {
    const now = performance.now()
    const hr = process.hrtime.bigint()
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [outcome({ node: execNode('a', 'build'), timing: { startNs: hr, endNs: hr } })],
      executors: [
        [
          { ph: 'M', name: 'process_name', pid: 1, tid: 0, args: { name: 'orchestrator' } },
          { ph: 'X', name: 'a#build', pid: 2, tid: 1, ts: now * 1000, dur: 5 },
        ],
        [{ ph: 'X', name: 'other', pid: 1, tid: 1, ts: now * 1000, dur: 5 }],
      ],
    })
    const ev = (
      JSON.parse(await readFile(out, 'utf8')) as {
        traceEvents: Array<Record<string, unknown>>
      }
    ).traceEvents
    expect(ev[0]).toEqual({ ph: 'M', name: 'process_name', pid: 1, tid: 0, args: { name: 'run' } })
    expect(ev.filter((e) => e['ph'] !== 'M').map((e) => [e['name'], e['pid']])).toEqual([
      ['a#build', 1],
      ['a#build', 3],
      ['other', 4],
    ])
    const runTs = ev[1]!['ts'] as number
    const workerTs = ev.find((e) => e['pid'] === 3)!['ts'] as number
    expect(Math.abs(workerTs - runTs)).toBeLessThan(5_000)
  })

  it('assigns a distinct tid per project (so parallel tasks land on separate lanes)', async () => {
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        outcome({
          node: execNode('a', 'build'),
          timing: { startNs: 0n, endNs: 1_000n },
        }),
        outcome({
          node: execNode('a', 'test'),
          timing: { startNs: 1_000n, endNs: 2_000n },
        }),
        outcome({
          node: execNode('b', 'build'),
          timing: { startNs: 0n, endNs: 1_000n },
        }),
      ],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ name: string; tid: number }>
    }
    const byName = Object.fromEntries(parsed.traceEvents.map((e) => [e.name, e.tid]))
    // Both tasks in `a` share a lane.
    expect(byName['a#build']).toBe(byName['a#test'])
    // `b` gets its own.
    expect(byName['b#build']).not.toBe(byName['a#build'])
  })

  // Two tasks of one project side by side shared its tid, and slices on
  // one thread must nest: Perfetto drew one and dropped the other.
  it('a task beside another of its project takes the next lane, never one in use', async () => {
    const span = (project: string, task: string, from: bigint, to: bigint): TaskOutcome =>
      outcome({ node: execNode(project, task), timing: { startNs: from, endNs: to } })
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        span('a', 'test', 2_000_000n, 6_000_000n),
        span('a', 'lint', 0n, 3_000_000n),
        span('a', 'types', 1_000_000n, 2_000_000n),
        span('a', 'docs', 3_000_000n, 4_000_000n),
        span('b', 'build', 0n, 1_000_000n),
      ],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ name: string; tid: number }>
    }
    expect(Object.fromEntries(parsed.traceEvents.map((e) => [e.name, e.tid]))).toEqual({
      'a#lint': 1,
      'b#build': 2,
      'a#types': 3,
      'a#test': 3,
      'a#docs': 1,
    })
  })

  // Tasks are timed from the run's start, an executor's events and the
  // run's own spans on performance.now(): a CI run's DTE marks and cache
  // probe sat the run's setup late beside its tasks (2026-10-24).
  it('an event and a task taken at one moment land at one ts', async () => {
    const runStartNs = process.hrtime.bigint()
    await Bun.sleep(30)
    const nowNs = process.hrtime.bigint() - runStartNs
    const nowUs = performance.now() * 1000
    const out = await writeRunProfile({
      runStartNs,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        outcome({ node: execNode('pkg', 'build'), timing: { startNs: nowNs, endNs: nowNs } }),
      ],
      spans: [{ name: 'probe', ph: 'X', ts: nowUs, dur: 0, pid: 1, tid: 0 }],
      executors: [[{ name: 'mark', ph: 'i', ts: nowUs, pid: 1, tid: 1 }]],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ name: string; ts?: number }>
    }
    const ts = Object.fromEntries(parsed.traceEvents.map((e) => [e.name, e.ts]))
    expect(Math.abs(ts['probe']! - ts['pkg#build']!)).toBeLessThan(2_000)
    expect(Math.abs(ts['mark']! - ts['pkg#build']!)).toBeLessThan(2_000)
  })

  it('omits tasks without hrtime spans (group tasks, legacy outcomes)', async () => {
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        // No hrtime → excluded.
        outcome({ node: groupNode('pkg', 'ci') }),
        outcome({
          node: execNode('pkg', 'build'),
          timing: { startNs: 0n, endNs: 1_000n },
        }),
      ],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ name: string }>
    }
    expect(parsed.traceEvents.map((e) => e.name)).toEqual(['pkg#build'])
  })

  it('an outcome with a start and no end is not an event: its duration is unknown', async () => {
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [outcome({ node: execNode('pkg', 'cut'), timing: { startNs: 5_000n } })],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as { traceEvents: unknown[] }
    expect(parsed.traceEvents).toEqual([])
  })

  it('a relative target resolves against cwd, not the process directory', async () => {
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join('nested', 'profile.json'),
      cwd: tmp,
      outcomes: [],
    })
    expect(out).toBe(path.join(tmp, 'nested', 'profile.json'))
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({ traceEvents: [] })
  })

  it('includes cpuMs / peakRssBytes / hash inside the args object when available', async () => {
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        outcome({
          node: execNode('pkg', 'build'),
          timing: { startNs: 0n, endNs: 1_000n },
          usage: { cpuMs: 50, peakRssBytes: 1_000_000 },
          hash: 'abc',
        }),
      ],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ args: Record<string, unknown> }>
    }
    expect(parsed.traceEvents[0]!.args).toMatchObject({
      exitCode: 0,
      hash: 'abc',
      cpuMs: 50,
      peakRssBytes: 1_000_000,
    })
  })

  it('cat field reflects every outcome status verbatim', async () => {
    const make = (status: TaskOutcome['status']): TaskOutcome =>
      outcome({
        node: execNode('pkg', `t-${status}`),
        status,
        timing: { startNs: 0n, endNs: 1_000n },
      })
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        make('success'),
        make('failed'),
        make('cache-hit'),
        make('cache-hit-remote'),
        make('skipped'),
      ],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ name: string; cat: string }>
    }
    const cats = Object.fromEntries(parsed.traceEvents.map((e) => [e.name, e.cat]))
    expect(cats['pkg#t-success']).toBe('success')
    expect(cats['pkg#t-failed']).toBe('failed')
    expect(cats['pkg#t-cache-hit']).toBe('cache-hit')
    expect(cats['pkg#t-cache-hit-remote']).toBe('cache-hit-remote')
    expect(cats['pkg#t-skipped']).toBe('skipped')
  })

  it('produces JSON without bigint leak (round-trips through JSON.parse)', async () => {
    // If the writer leaked a raw bigint into the JSON stringification,
    // either the serialize would throw OR a number > 2^53 would lose
    // precision silently. Pin: very-large hrtime values survive.
    const out = await writeRunProfile({
      runStartNs: 0n,
      target: path.join(tmp, 'profile.json'),
      cwd: tmp,
      outcomes: [
        outcome({
          node: execNode('pkg', 'build'),
          timing: { startNs: 9_007_199_254_741_000n, endNs: 9_007_199_254_742_000n }, // > 2^53
        }),
      ],
    })
    const parsed = JSON.parse(await readFile(out, 'utf8')) as {
      traceEvents: Array<{ ts: number; dur: number }>
    }
    expect(parsed.traceEvents[0]!.dur).toBe(1) // (1000ns / 1000) = 1us
    // ts is necessarily lossy past 2^53 us, but should not be NaN.
    expect(Number.isFinite(parsed.traceEvents[0]!.ts)).toBe(true)
  })
})

// `--profile`'s second file: the run's graph with no name in it, for planner
// tests anyone can share (profile.jsonl).
describe('runGraphLines', () => {
  const at = (id: string, deps: string[], over: Partial<TaskOutcome> = {}): TaskOutcome =>
    ({
      status: 'success',
      exitCode: 0,
      durationMs: 1000.5,
      ...over,
      node: {
        ...execNode(...(id.split('#') as [string, string])),
        deps,
        config: { exec: { command: 'x' }, cache: true },
      },
    }) as TaskOutcome
  const local = runMachines([undefined], 0, 'linux-x64')
  const size = (over: Record<string, unknown> = {}) => ({
    cores: 4,
    memoryBytes: 16e9,
    max: 9,
    platform: 'linux-x64',
    startupHistMs: 31_000,
    startupRealMs: 28_500.5,
    joinSpreadMs: 400,
    pace: 1.1,
    paceSpread: 0.2,
    ...over,
  })

  it('writes the header, the sizes, the workers, then one exact row per task', () => {
    const lines = runGraphLines({
      outcomes: [
        at('a#build', [], { usage: { cpuMs: 2001, peakRssBytes: 123_456_789 } }),
        at('a#test', ['a#build'], { status: 'cache-hit', durationMs: 12.25 }),
      ],
      history: new Map([
        [
          'a#build',
          { ms: 900.5, slowMs: 1200, cores: 1.75, peakBytes: 100_000_001, hitRate: 0.25 },
        ],
      ]),
      machines: {
        max: 12,
        sizes: [size(), size({ cores: 2, max: 3, platform: 'darwin-arm64', pace: null })],
        workers: [{ size: 0, askedMs: 3.5, joinedMs: 28_504, lostMs: null }],
        tasks: {
          'a#build': {
            platform: 'darwin-arm64',
            worker: 0,
            restoreMs: 20,
            saveMs: 300.5,
            realServersMs: 7,
          },
          'a#test': { platform: 'linux-x64', histServersMs: 14_000 },
        },
        local: false,
      },
      random: () => 0,
    })
    expect(lines).toEqual([
      [2, 12],
      ['s', 4, 16_000, 9, 0, 31_000, 28_500.5, 400, 1.1, 0.2],
      ['s', 2, 16_000, 3, 1, 31_000, 28_500.5, 400, null, 0.2],
      ['w', 0, 3.5, 28_504, null],
      [
        1000.5,
        900.5,
        299.5,
        1.75,
        2001 / 1000.5,
        100.000001,
        123.456789,
        0.25,
        0,
        [],
        1,
        0,
        null,
        null,
        20,
        300.5,
        null,
        7,
      ],
      [
        12.25,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        1,
        [0],
        0,
        null,
        null,
        null,
        null,
        null,
        14_000,
        null,
      ],
    ])
  })

  it('names nothing: no id, path, hash or command reaches a line', () => {
    const text = JSON.stringify(
      runGraphLines({
        outcomes: [at('secret-app#build', [], { hash: 'deadbeef' } as Partial<TaskOutcome>)],
        history: new Map(),
        machines: local,
      }),
    )
    for (const leak of ['secret', 'build', 'deadbeef', '/tmp', 'noop'])
      expect(text).not.toContain(leak)
  })

  it('leaves groups and no-ops out: their dependants depend on what they depend on', () => {
    const group = { ...groupNode('a', 'ci'), deps: ['a#build'] }
    const lines = runGraphLines({
      outcomes: [
        at('a#build', []),
        { status: 'success', exitCode: 0, durationMs: 0, node: group } as TaskOutcome,
        at('a#deploy', ['a#ci']),
      ],
      history: new Map(),
      machines: local,
      random: () => 0,
    })
    const tasks = lines.slice(3)
    expect(tasks).toHaveLength(2)
    expect(tasks[1]![9]).toEqual([0])
  })

  it('orders rows topologically, shuffled among ready tasks', () => {
    const outcomes = [at('a#x', []), at('a#y', []), at('a#z', ['a#x', 'a#y'])]
    const firsts = new Set<number>()
    for (const r of [0, 0.99]) {
      const rows = runGraphLines({
        outcomes,
        history: new Map(),
        machines: local,
        random: () => r,
      }).slice(3)
      expect(rows[2]![9]).toEqual([0, 1])
      firsts.add(rows[0]![0] as number)
    }
    // Every row is a task's: same durations, so the order is held by deps only.
    expect(firsts.size).toBe(1)
  })

  it('a stopped task has no times: they end at its stop', () => {
    const stopped = at('a#b', [], {
      status: 'aborted',
      usage: { cpuMs: 5, peakRssBytes: 1e6 },
    } as Partial<TaskOutcome>)
    const [row] = runGraphLines({ outcomes: [stopped], history: new Map(), machines: local }).slice(
      3,
    )
    expect([row![0], row![4], row![6]]).toEqual([null, null, null])
  })

  it('a skipped task has no times; an uncached task has no hit', () => {
    const skipped = at('a#b', [], { status: 'skipped' } as Partial<TaskOutcome>)
    const uncached = at('a#c', [])
    ;(uncached.node.config as { cache?: boolean }).cache = false
    const rows = runGraphLines({
      outcomes: [skipped, uncached],
      history: new Map(),
      machines: local,
      random: () => 0,
    }).slice(3)
    expect(rows.map((r) => [r[0], r[8]])).toContainEqual([null, null])
    expect(rows.map((r) => [r[0], r[8]])).toContainEqual([1000.5, null])
  })

  it('moves an executor’s times to the run’s start, else is this machine', () => {
    const g = {
      max: null,
      sizes: [size({ max: null })],
      workers: [
        { size: 0, askedAt: 1100, joinedAt: 2000, lostAt: 2500 },
        { size: null, askedAt: null, joinedAt: 1500, lostAt: null },
      ],
      tasks: {},
    }
    expect(runMachines([undefined, g], 1000, 'linux-x64').workers).toEqual([
      { size: 0, askedMs: 100, joinedMs: 1000, lostMs: 1500 },
      { size: null, askedMs: null, joinedMs: 500, lostMs: null },
    ])
    const here = runMachines([undefined], 1000, 'linux-x64')
    expect([here.max, here.sizes.length, here.sizes[0]!.platform, here.workers]).toEqual([
      1,
      1,
      'linux-x64',
      [{ size: 0, askedMs: 0, joinedMs: 0, lostMs: null }],
    ])
  })

  it('a run on this machine: every task on platform 0, a ran one on worker 0, unless run elsewhere', () => {
    const rows = runGraphLines({
      outcomes: [
        at('a#b', [], {
          timing: { startNs: 1_500_000n, endNs: 3_000_000n },
        } as Partial<TaskOutcome>),
        at('a#c', ['a#b'], { status: 'cache-hit' }),
        // Run elsewhere by an executor with no graph (remote execution): unknown.
        at('a#d', ['a#c'], { placement: { where: 'reapi-1' } } as Partial<TaskOutcome>),
      ],
      history: new Map(),
      machines: local,
      random: () => 0,
    }).slice(3)
    expect(rows.map((r) => r.slice(10, 14))).toEqual([
      [0, 0, 1.5, 3],
      [0, null, null, null],
      [null, null, null, null],
    ])
  })

  it('takes an executor’s graph only whole: every number finite, every size in range', () => {
    const s = size({ startupHistMs: null, pace: null })
    const worker = { size: 0, askedAt: 1, joinedAt: null, lostAt: null }
    const tasks = { 'a#b': { platform: 'linux-x64', worker: 0 } }
    expect(isDistributionGraph({ max: 3, sizes: [s], workers: [worker], tasks })).toBe(true)
    for (const bad of [
      null,
      { max: 'x', sizes: [], workers: [], tasks: {} },
      { max: Infinity, sizes: [], workers: [], tasks: {} },
      { max: 1, sizes: [s], workers: [null], tasks: {} },
      { max: 1, sizes: [s], workers: [{ ...worker, size: 1 }], tasks: {} },
      { max: 1, sizes: [{ ...s, cores: NaN }], workers: [], tasks: {} },
      { max: 1, sizes: [{ ...s, platform: 3 }], workers: [], tasks: {} },
      { max: 1, sizes: [s], workers: [worker] },
      { max: 1, sizes: [s], workers: [worker], tasks: { 'a#b': { worker: 1 } } },
      { max: 1, sizes: [s], workers: [worker], tasks: { 'a#b': { saveMs: -1 } } },
    ])
      expect(isDistributionGraph(bad)).toBe(false)
  })

  it('is written beside the profile, under its base name', () => {
    expect(graphPath('/w/profile.json')).toBe('/w/profile.jsonl')
    expect(graphPath('/w/nightly.json')).toBe('/w/nightly.jsonl')
    expect(graphPath('/w/trace')).toBe('/w/trace.jsonl')
  })
})

describe('--profile writes profile.jsonl beside profile.json', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-run-graph-' })
    await addProject(
      root,
      'app',
      "export default { tasks: { build: { exec: { command: 'true' } }, test: { dependsOn: ['build'], exec: { command: 'true' } } } }\n",
    )
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('one line per size, worker and task, this machine as the one worker', async () => {
    const summary = await run({
      cwd: root,
      tasks: ['test'],
      profile: path.join(root, 'profile.json'),
      handleSignals: false,
    })
    expect(summary.ok).toBe(true)
    const text = await readFile(path.join(root, 'profile.jsonl'), 'utf8')
    const lines = text
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l) as unknown[])
    expect(lines[0]).toEqual([2, 1])
    expect([lines[1]![0], lines[1]![3], lines[1]![4]]).toEqual(['s', 1, 0])
    expect(lines[2]).toEqual(['w', 0, 0, 0, null])
    expect(lines.slice(3).map((r) => [r[9], r[10], r[11]])).toEqual([
      [[], 0, 0],
      [[0], 0, 0],
    ])
    expect(text).not.toContain('app')
  }, 30_000)
})

// The writers above are pinned; the CALLER's failure handling was not.
// `--profile` is asked for explicitly, so when the write fails the user gets no file — and the status line is the only
// thing that says why. Silencing both broke nothing in the repo (item
// 458), which is the same shape as 444, 450 and 457: a message that
// exists because the failure is otherwise inexplicable, held by
// nothing. A failed artifact write must also NOT fail the run: the
// tasks did their work.
describe('an artifact write that fails is a status line, not a failed run', () => {
  let root: string

  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-artifact-fail-' })
    await addProject(
      root,
      'app',
      "export default { tasks: { build: { exec: { command: 'true' } } } }\n",
    )
    // A FILE where a directory has to be: the writer's mkdir gets ENOTDIR.
    await writeFile(path.join(root, 'blocker'), 'not a directory\n')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const statuses = (): { log: Logger; lines: string[] } => {
    const lines: string[] = []
    return {
      lines,
      log: {
        status(line: string) {
          lines.push(line)
        },
        taskStart() {},
        taskStdout() {},
        taskStderr() {},
        taskComplete() {},
      } as unknown as Logger,
    }
  }

  it('names the profile it could not write, and the run still succeeds', async () => {
    const { log, lines } = statuses()
    const summary = await run({
      cwd: root,
      tasks: ['build'],
      profile: path.join(root, 'blocker', 'out.json'),
      log,
      handleSignals: false,
    })
    // The run is green: the task ran, only the artifact did not land.
    expect(summary.ok).toBe(true)
    const said = lines.filter((l) => l.includes('failed to write profile'))
    expect(said).toHaveLength(1)
    // Actionable means naming the cause, not just the verb.
    expect(said[0]).toMatch(/blocker/)
  }, 30_000)
})
