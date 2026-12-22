// The plugin end to end through the real `run()`: with one worker and two
// chains of identical shape, the chain the workspace's own history says is
// slow starts first. The fixture is local to this package on purpose — a
// test may not read another project's files, and the sandbox enforces it.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type Logger } from '@vzn/vx'
import { run } from '@vzn/vx/testing'
import { localWorkspaceSource } from './helpers/local-workspace.js'

const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')
const CORE_BIN = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
const TIMEOUT = 30_000
let root: string

/**
 * These rows need vx to have RECORDED a peak for the task, which core now
 * guarantees on any runtime: it measures whether `resourceUsage().maxRSS`
 * arrives in bytes or the kernel's kilobytes and scales accordingly (item
 * 437). This file used to probe the runtime itself and refuse to run when
 * it answered kilobytes — the right question while core trusted the
 * runtime's normalization, and the wrong one once core stopped. Core's
 * `resourceUsageToCpuRss` rows are where the unit is pinned; if a peak
 * ever goes missing again, that is the canary, not this.
 */
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-history-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true }))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function pkg(name: string, config: string): Promise<void> {
  const dir = path.join(root, 'packages', name)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  // Core reads no package.json: the config names the project.
  await writeFile(
    path.join(dir, 'vx.config.mjs'),
    config.replace('export default {', `export default { name: ${JSON.stringify(name)},`),
  )
}

function timed(): Logger & { spans: Map<string, { start: number; end: number }> } {
  const spans = new Map<string, { start: number; end: number }>()
  return {
    spans,
    status() {},
    taskStart(node: { id: string }) {
      spans.set(node.id, { start: Bun.nanoseconds(), end: 0 })
    },
    taskStdout() {},
    taskStderr() {},
    taskComplete(node: { id: string }) {
      const s = spans.get(node.id)
      if (s) s.end = Bun.nanoseconds()
    },
  } as Logger & { spans: Map<string, { start: number; end: number }> }
}

function silent(): Logger & { started: string[] } {
  const started: string[] = []
  return {
    started,
    status() {},
    taskStart(node: { id: string }) {
      started.push(node.id)
    },
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
  } as Logger & { started: string[] }
}

describe('vx-history plugin end to end', () => {
  it(
    'orders by the critical path learned from this workspace’s own run history',
    async () => {
      // Two independent chains of identical shape. Chain B is slow in
      // history, chain A trivial; with one worker the plugin must start B.
      // Insertion order (a first) would start A — so the plugin has to
      // reverse the insertion order, or the pin proves nothing.
      await pkg(
        'a',
        "export default { tasks: { build: { exec: { command: 'true' } }, test: { dependsOn: ['build'], exec: { command: 'true' } } } }\n",
      )
      await pkg(
        'b',
        "export default { tasks: { build: { exec: { command: 'sleep 0.15' } }, test: { dependsOn: ['build'], exec: { command: 'sleep 0.15' } } } }\n",
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory()']),
      )
      // Run 1 records the durations (no history yet → insertion order).
      const first = silent()
      await run({ cwd: root, tasks: ['test'], concurrency: 1, log: first, handleSignals: false })
      expect(first.started[0]).toBe('a#build')
      // Run 2: history says chain B is the critical path → B's head first.
      const second = silent()
      const summary = await run({
        cwd: root,
        tasks: ['test'],
        concurrency: 1,
        log: second,
        handleSignals: false,
      })
      expect(summary.ok).toBe(true)
      expect(second.started[0]).toBe('b#build')
    },
    TIMEOUT,
  )

  it(
    'a reservation learned from history keeps two memory-hungry tasks from running together',
    async () => {
      // Two tasks that each hold ~200 MB for a moment, under the plugin's
      // 512 MB budget and two workers. Run 1 has no history: nothing is
      // reserved, both run at once (their spans overlap). Run 2 has each
      // task's peak RSS: ~250 MB × 1.25 → 320 MB each, 640 > 512, so the
      // second waits for the first (no overlap). The differential is the
      // overlap itself; a run that reserved nothing would overlap both times.
      const hog =
        'export default { tasks: { build: { exec: { command: \'bun -e "const b = Buffer.alloc(200 * 1024 * 1024, 1); await Bun.sleep(400); console.log(b.length)"\' } } } }\n'
      await pkg('a', hog)
      await pkg('b', hog)
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory({ memory: 512 })']),
      )
      const spans = (log: ReturnType<typeof timed>): boolean => {
        const [x, y] = [log.spans.get('a#build')!, log.spans.get('b#build')!]
        return x.start < y.end && y.start < x.end
      }
      const first = timed()
      const r1 = await run({
        cwd: root,
        tasks: ['build'],
        concurrency: 2,
        cache: { localRead: false, localWrite: true, remoteRead: false, remoteWrite: false },
        log: first,
        handleSignals: false,
      })
      expect(r1.ok).toBe(true)
      expect(spans(first)).toBe(true)
      const second = timed()
      const r2 = await run({
        cwd: root,
        tasks: ['build'],
        concurrency: 2,
        cache: { localRead: false, localWrite: true, remoteRead: false, remoteWrite: false },
        log: second,
        handleSignals: false,
      })
      expect(r2.ok).toBe(true)
      expect(spans(second)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    '`vx history` shows what the plugin learned per task and the reservation it packs',
    async () => {
      // One ~200 MB task and two trivial tasks, run once; then the verb,
      // through the real dispatcher. The hog's row carries its peak RSS
      // and a learned reservation (its peak × 1.25, up to 64 MB); a
      // declared reservation shows as declared.
      await pkg(
        'a',
        'export default { tasks: { build: { exec: { command: \'bun -e "const b = Buffer.alloc(200 * 1024 * 1024, 1); await Bun.sleep(50); console.log(b.length)"\' } } } }\n',
      )
      await pkg('b', "export default { tasks: { build: { exec: { command: 'true' } } } }\n")
      await pkg('c', "export default { tasks: { build: { exec: { command: 'true' } } } }\n")
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource([
            "vxHistory({ memory: 4096, reservations: { 'c#build': { memory: 1024, cpus: 2 } } })",
          ]),
      )
      const r1 = await run({
        cwd: root,
        tasks: ['build'],
        concurrency: 2,
        log: silent(),
        handleSignals: false,
      })
      expect(r1.ok).toBe(true)
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      expect(json.exitCode).toBe(0)
      const out = JSON.parse(json.stdout.toString()) as {
        window: number
        budgets: { cpus: number; memory: number }
        tasks: {
          id: string
          runs: number
          maxPeakRssBytes: number | null
          reservation: { memory?: number; cpus?: number } | null
          declared: boolean
        }[]
      }
      expect(out.window).toBe(20)
      expect(out.budgets.memory).toBe(4096)
      expect(out.budgets.cpus).toBeGreaterThanOrEqual(1)
      const byId = new Map(out.tasks.map((t) => [t.id, t]))
      const a = byId.get('a#build')!
      expect(a.runs).toBe(1)
      expect(a.maxPeakRssBytes).toBeGreaterThan(200 * 1024 * 1024)
      expect(a.reservation?.memory).toBeGreaterThanOrEqual(256)
      expect(a.reservation?.memory).toBeLessThanOrEqual(640)
      expect(a.reservation!.memory! % 64).toBe(0)
      expect(a.reservation?.cpus).toBeUndefined()
      expect(a.declared).toBe(false)
      // Every learned reservation is the estimator's rule over the peak the
      // same row shows: × 1.25, up to the next 64 MB, absent under one step.
      for (const t of out.tasks.filter((t) => !t.declared && t.maxPeakRssBytes !== null)) {
        const mb = (t.maxPeakRssBytes! * 1.25) / (1024 * 1024)
        const expected = mb >= 64 ? Math.ceil(mb / 64) * 64 : undefined
        expect(t.reservation?.memory).toBe(expected)
      }
      const b = byId.get('b#build')!
      expect(b.runs).toBe(1)
      expect(b.reservation?.cpus).toBeUndefined()
      const c = byId.get('c#build')!
      expect(c.runs).toBe(1)
      // `true` is lighter than vx itself: on Linux its peak is the shell's
      // own few megabytes (vx-measure forks it); elsewhere unknown (the
      // runner reports a peak only above its own footprint).
      if (process.platform === 'linux') {
        expect(c.maxPeakRssBytes).toBeGreaterThan(0)
        expect(c.maxPeakRssBytes!).toBeLessThan(16 * 1024 * 1024)
      } else expect(c.maxPeakRssBytes).toBeNull()
      expect(c.reservation).toEqual({ memory: 1024, cpus: 2 })
      expect(c.declared).toBe(true)
      const pretty = Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'history'], cwd: root })
      expect(pretty.exitCode).toBe(0)
      const text = Bun.stripANSI(pretty.stdout.toString())
      expect(text).toContain('budgets')
      expect(text).toMatch(/a#build\s+1\s+\S+\s+\d+ MB\s+\S+\s+\d+ MB$/m)
      // Its few megabytes (Linux) are under one 64 MB step: no reservation.
      expect(text).toMatch(
        process.platform === 'linux'
          ? /b#build\s+1\s+\S+\s+\d+(\.\d+)? MB\s+\S+\s+—$/m
          : /b#build\s+1\s+\S+\s+—\s+\S+\s+—$/m,
      )
      expect(text).toMatch(/c#build\s+1\s+.*1024 MB · 2 cores \(declared\)$/m)
    },
    TIMEOUT,
  )

  // Its own test: twelve vx launches in one passed the 30 s guard on a
  // loaded machine (2026-11-24).
  it(
    '`vx history` refuses a bad argument as core verbs do, and takes --help',
    async () => {
      await pkg('a', "export default { tasks: { build: { exec: { command: 'true' } } } }\n")
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory()']),
      )
      const bad = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--nope'],
        cwd: root,
      })
      expect(bad.exitCode).not.toBe(0)
      expect(bad.stderr.toString()).toContain('unknown flag: --nope')
      // Worded as core verbs word theirs: a positional is no flag, and a
      // bad --format says what it takes as `vx last --format xml` does.
      const said = (args: string[]) => {
        const r = Bun.spawnSync({
          cmd: [process.execPath, CORE_BIN, 'history', ...args],
          cwd: root,
          env: { ...process.env, NO_COLOR: '1' },
        })
        return [r.exitCode, Bun.stripANSI(r.stderr.toString())]
      }
      expect([
        said(['--nope']),
        said(['extra']),
        said(['--format', 'xml']),
        said(['--format']),
      ]).toEqual([
        [1, '✗ vx history  unknown flag: --nope\n\n  see vx history --help\n'],
        [1, '✗ vx history  unexpected argument: extra\n\n  see vx history --help\n'],
        [1, '✗ vx history  --format must be pretty or json (got xml)\n\n  see vx history --help\n'],
        [1, '✗ vx history  --format requires a value: pretty or json\n\n  see vx history --help\n'],
      ])
      // A flag the verb does not take is a usage refusal, as core's are.
      const badJson = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format=json', '--nope'],
        cwd: root,
      })
      expect([badJson.exitCode, JSON.parse(badJson.stdout.toString()).error.code]).toEqual([
        1,
        'VX_E_USAGE',
      ])
      // `vx completions` offers `--help` for every plugin verb; it was refused.
      for (const flag of ['--help', '-h']) {
        const help = Bun.spawnSync({
          cmd: [process.execPath, CORE_BIN, 'history', flag],
          cwd: root,
        })
        const text = Bun.stripANSI(help.stdout.toString())
        expect([help.exitCode, text.split('\n')[0]]).toEqual([
          0,
          'Usage: vx history [--format pretty|json]',
        ])
        // Core help is written at 80 columns; this ran to 95.
        expect(text.split('\n').filter((l) => l.length > 80)).toEqual([])
      }
    },
    TIMEOUT,
  )

  // A run reads only the rows of a task as it is now (`taskDefinitions`);
  // the verb read every definition's, so it showed a reservation the run
  // no longer packs.
  it(
    '`vx history` shows a task whose command changed with none of its old rows',
    async () => {
      const config = (command: string) =>
        `export default { tasks: { build: { exec: { command: ${JSON.stringify(command)} } }, other: { exec: { command: 'true' } } } }\n`
      await pkg('a', config('true'))
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory()']),
      )
      const r1 = await run({
        cwd: root,
        tasks: ['build', 'other'],
        log: silent(),
        handleSignals: false,
      })
      expect(r1.ok).toBe(true)
      await pkg('a', config('true # changed'))
      Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      expect(json.exitCode).toBe(0)
      const runs = Object.fromEntries(
        (JSON.parse(json.stdout.toString()) as { tasks: { id: string; runs: number }[] }).tasks.map(
          (t) => [t.id, t.runs],
        ),
      )
      expect(runs).toEqual({ 'a#build': 0, 'a#other': 1 })
    },
    TIMEOUT,
  )

  it(
    '`vx history` reads the window and the headroom the plugin was given',
    async () => {
      // Item 805: the window and the headroom were each read in two places,
      // a run's and the verb's, and either copy could drift unseen. One
      // helper now reads each; this row turns both knobs.
      await pkg(
        'a',
        'export default { tasks: { build: { exec: { command: \'bun -e "const b = Buffer.alloc(200 * 1024 * 1024, 1); await Bun.sleep(50); console.log(b.length)"\' } } } }\n',
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource([
            'vxHistory({ window: 1, resources: { headroom: 2 }, memory: 8192 })',
          ]),
      )
      for (let i = 0; i < 2; i++) {
        const r = await run({ cwd: root, tasks: ['build'], log: silent(), handleSignals: false })
        expect(r.ok).toBe(true)
      }
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      expect(json.exitCode).toBe(0)
      const out = JSON.parse(json.stdout.toString()) as {
        window: number
        tasks: {
          id: string
          runs: number
          maxPeakRssBytes: number | null
          reservation: { memory?: number } | null
        }[]
      }
      const a = out.tasks.find((t) => t.id === 'a#build')!
      expect({ window: out.window, runs: a.runs }).toEqual({ window: 1, runs: 1 })
      expect(a.maxPeakRssBytes).toBeGreaterThan(200 * 1024 * 1024)
      const mb = (a.maxPeakRssBytes! * 2) / (1024 * 1024)
      expect(a.reservation).toEqual({ memory: Math.ceil(mb / 64) * 64 })
      const pretty = Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'history'], cwd: root })
      expect(Bun.stripANSI(pretty.stdout.toString())).toContain(' · 8192 MB (the memory option)\n')
      // The same history with learning off and no memory option: nothing is
      // learned, and the budget says where it came from.
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory({ resources: false })']),
      )
      const off = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      const offOut = JSON.parse(off.stdout.toString()) as typeof out
      expect(offOut.tasks.find((t) => t.id === 'a#build')!.reservation).toBeNull()
      const offPretty = Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'history'], cwd: root })
      expect(Bun.stripANSI(offPretty.stdout.toString())).toContain(
        ' MB (what this process may use)\n',
      )
    },
    TIMEOUT,
  )

  it(
    '`vx history` reads a task as it is now, as the schedule does',
    async () => {
      // The hog's command is replaced: the run reads only the new
      // definition's rows and reserves nothing, so the verb shows none.
      const hog =
        'bun -e "const b = Buffer.alloc(200 * 1024 * 1024, 1); await Bun.sleep(50); console.log(b.length)"'
      const build = (command: string): string =>
        `export default { tasks: { build: { exec: { command: ${JSON.stringify(command)} } } } }\n`
      await pkg('a', build(hog))
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory({ memory: 4096 })']),
      )
      const r = await run({ cwd: root, tasks: ['build'], log: silent(), handleSignals: false })
      expect(r.ok).toBe(true)
      await pkg('a', build('true'))
      Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      const out = JSON.parse(json.stdout.toString()) as {
        tasks: { id: string; runs: number; maxPeakRssBytes: number | null; reservation: unknown }[]
      }
      const { id, runs, maxPeakRssBytes, reservation } = out.tasks[0]!
      expect({ id, runs, maxPeakRssBytes, reservation }).toEqual({
        id: 'a#build',
        runs: 0,
        maxPeakRssBytes: null,
        reservation: null,
      })
    },
    TIMEOUT,
  )

  // The window bounds the peaks, not the times: a run still orders by one
  // older than it, and the verb counted the task as unknown.
  it(
    '`vx history` shows a time a run still orders by, and names an id no task has',
    async () => {
      const task = "export default { tasks: { build: { exec: { command: 'sleep 0.05' } } } }\n"
      await pkg('a', task)
      await pkg('b', task)
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource([
            "vxHistory({ window: 1, reservations: { 'a#biuld': { memory: 64 } }, assume: { 'c#build': 5, 'b#build': 5 } })",
          ]),
      )
      const warned: string[] = []
      for (const id of ['a#build', 'b#build'])
        await run({
          cwd: root,
          tasks: [id],
          log: { ...silent(), status: (m: string) => void warned.push(m) },
          handleSignals: false,
        })
      // A run of a part of the workspace is no place to say it.
      expect(warned.join('')).not.toContain('a#biuld')
      const r = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      const { tasks } = JSON.parse(r.stdout.toString()) as {
        tasks: { id: string; runs: number; p50DurationMs: number | null }[]
      }
      expect(tasks.map((t) => [t.id, t.runs, (t.p50DurationMs ?? 0) >= 50])).toEqual([
        ['a#build', 0, true],
        ['b#build', 1, true],
      ])
      expect(r.stderr.toString()).toContain(
        '[vx] vx-history: no task with a command is named by reservations["a#biuld"], assume["c#build"]',
      )
    },
    TIMEOUT,
  )

  // A group runs no command, so it has no timing to learn: `vx history`
  // listed each (the default `build` of a project with none) as a task
  // "with no execution in the window", one the schedule never asks about.
  it(
    '`vx history` lists no group, as the schedule asks about none',
    async () => {
      await pkg(
        'a',
        "export default { tasks: { build: { exec: { command: 'true' } }, all: { dependsOn: ['build'] } } }\n",
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory()']),
      )
      Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
      const r = await run({ cwd: root, tasks: ['all'], log: silent(), handleSignals: false })
      expect(r.ok).toBe(true)
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      const out = JSON.parse(json.stdout.toString()) as { tasks: { id: string }[] }
      expect(out.tasks.map((t) => t.id)).toEqual(['a#build'])
      const pretty = Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'history'], cwd: root })
      expect(pretty.stdout.toString()).not.toContain('no execution in the window')
    },
    TIMEOUT,
  )

  it(
    'an assumed duration orders the very first run, before any history exists',
    async () => {
      // The same two chains, no history: the case above pins that this run
      // starts A (insertion order). `assume` names B's head as long, so the
      // cold run starts B — what a fresh CI runner needs.
      await pkg(
        'a',
        "export default { tasks: { build: { exec: { command: 'true' } }, test: { dependsOn: ['build'], exec: { command: 'true' } } } }\n",
      )
      await pkg(
        'b',
        "export default { tasks: { build: { exec: { command: 'true' } }, test: { dependsOn: ['build'], exec: { command: 'true' } } } }\n",
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(["vxHistory({ assume: { 'b#build': 30000 } })"]),
      )
      const first = silent()
      const summary = await run({
        cwd: root,
        tasks: ['test'],
        concurrency: 1,
        log: first,
        handleSignals: false,
      })
      expect(summary.ok).toBe(true)
      expect(first.started[0]).toBe('b#build')
    },
    TIMEOUT,
  )

  // `memory: Number(process.env.X)` with X unset is NaN: no reservation
  // fits it, so every task that reserved memory ran alone; a NaN
  // `headroom` dropped every learned reservation. Both run on the default.
  it(
    'a `memory` or `headroom` that is no number above 0 is the default, named on stderr',
    async () => {
      await pkg(
        'a',
        'export default { tasks: { build: { exec: { command: \'bun -e "const b = Buffer.alloc(200 * 1024 * 1024, 1); await Bun.sleep(50); console.log(b.length)"\' } } } }\n',
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource([
            'vxHistory({ memory: Number(undefined), resources: { headroom: Number(undefined) } })',
          ]),
      )
      const r1 = await run({ cwd: root, tasks: ['build'], log: silent(), handleSignals: false })
      expect(r1.ok).toBe(true)
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      expect(json.exitCode).toBe(0)
      const out = JSON.parse(json.stdout.toString()) as {
        budgets: { memory: number | null }
        tasks: { id: string; maxPeakRssBytes: number; reservation: { memory?: number } | null }[]
      }
      expect(out.budgets.memory).toBeGreaterThan(64)
      const a = out.tasks.find((t) => t.id === 'a#build')!
      expect(a.reservation?.memory).toBe(
        Math.ceil((a.maxPeakRssBytes * 1.25) / (1024 * 1024) / 64) * 64,
      )
      expect(Bun.stripANSI(json.stderr.toString())).toContain(
        '[vx] vx-history: ignores memory NaN (using what this process may use), resources.headroom NaN (using 1.25) — each must be a finite number above 0',
      )
    },
    TIMEOUT,
  )

  // Item 930: a NaN or a string assumption became a weight core refuses as
  // a UserError, so an ordering hint failed the run.
  it(
    'an assumption that is no finite number is dropped by name; the run and the rest stand',
    async () => {
      await pkg(
        'a',
        "export default { tasks: { build: { exec: { command: 'true' } }, test: { dependsOn: ['build'], exec: { command: 'true' } } } }\n",
      )
      await pkg(
        'b',
        "export default { tasks: { build: { exec: { command: 'true' } }, test: { dependsOn: ['build'], exec: { command: 'true' } } } }\n",
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource([
            "vxHistory({ assume: { 'a#build': Number(undefined), 'a#test': '50000', 'b#build': 30000 } })",
          ]),
      )
      const lines: string[] = []
      const log = { ...silent(), status: (m: string) => lines.push(m) }
      const summary = await run({
        cwd: root,
        tasks: ['test'],
        concurrency: 1,
        log,
        handleSignals: false,
      })
      expect(summary.ok).toBe(true)
      expect(log.started[0]).toBe('b#build')
      expect(lines.filter((l) => l.includes('vx-history'))).toEqual([
        '[vx] vx-history: assume ignores "a#build", "a#test" — each must be a number of ms from 0 to 2^53−1',
      ])
    },
    TIMEOUT,
  )

  // Item 1068: the verb budgeted the machine's cores, 4 beside a workspace
  // that says `run.concurrency: 1`, which is what a run there uses.
  it(
    '`vx history` budgets the worker count a run here uses',
    async () => {
      await pkg('a', "export default { tasks: { build: { exec: { command: 'true' } } } }\n")
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          'export default { run: { concurrency: 1 }, plugins: [vxHistory()] }\n',
      )
      // `vx history` reads configs from the lock, as a run does.
      expect(Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root }).exitCode).toBe(
        0,
      )
      const json = Bun.spawnSync({
        cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
        cwd: root,
      })
      expect(json.exitCode).toBe(0)
      expect(
        (JSON.parse(json.stdout.toString()) as { budgets: { cpus: number } }).budgets.cpus,
      ).toBe(1)
    },
    TIMEOUT,
  )

  // The run reads only the rows of a task as it is now (its command and
  // `env.define`); the verb read every definition's, so a task whose
  // command changed showed a reservation the run would never pack.
  it(
    '`vx history` shows a task as a run reads it: a changed command starts over',
    async () => {
      const hog =
        'bun -e "const b = Buffer.alloc(200 * 1024 * 1024, 1); await Bun.sleep(50); console.log(b.length)"'
      await pkg('a', `export default { tasks: { build: { exec: { command: '${hog}' } } } }\n`)
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        `import { vxHistory } from ${JSON.stringify(PLUGIN_INDEX)}\n` +
          localWorkspaceSource(['vxHistory()']),
      )
      const r1 = await run({ cwd: root, tasks: ['build'], log: silent(), handleSignals: false })
      expect(r1.ok).toBe(true)
      const history = () => {
        // `vx history` reads configs from the lock, as a run does.
        Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
        const out = Bun.spawnSync({
          cmd: [process.execPath, CORE_BIN, 'history', '--format', 'json'],
          cwd: root,
        })
        return (
          JSON.parse(out.stdout.toString()) as {
            tasks: { id: string; runs: number; reservation: unknown }[]
          }
        ).tasks.find((t) => t.id === 'a#build')
      }
      expect(history()).toEqual(
        expect.objectContaining({ runs: 1, reservation: expect.anything() }),
      )
      await pkg('a', "export default { tasks: { build: { exec: { command: 'true' } } } }\n")
      expect(history()).toEqual(expect.objectContaining({ runs: 0, reservation: null }))
    },
    TIMEOUT,
  )
})
