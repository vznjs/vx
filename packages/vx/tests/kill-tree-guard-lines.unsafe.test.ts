// The guard's lines go one write per turn (2026-11-03): a write per task,
// and a wake of the guard's shell per line, held a cold run's main thread.
// Groups released in one turn are struck in one write, and vx lists a
// spare shell's group itself, beside the turn's other lines, before the
// spare runs a line of its task. strace counts the writes, so this runs
// in the unsafe suite (ptrace does not nest in the sandbox).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'

const KILL_TREE = path.resolve(import.meta.dir, '..', 'src', 'exec', 'kill-tree.ts')
const RUNNER = path.resolve(import.meta.dir, '..', 'src', 'exec', 'runner.ts')
const strace = Bun.which('strace')

it.skipIf(process.platform !== 'linux' || strace === null)(
  'fifty releases in one turn are one write to the guard',
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-strikes-'))
    try {
      const log = path.join(dir, 'strace.log')
      const script = `
        const { releaseGroup, spawnGuarded } = await import(${JSON.stringify(KILL_TREE)})
        await spawnGuarded((g) => Bun.spawn(['true'], { stdio: ['ignore', 'ignore', 'ignore', g] })).exited
        for (let i = 0; i < 50; i++) releaseGroup({ pid: 4_000_000 + i })
        await new Promise((r) => setImmediate(r))
      `
      const proc = Bun.spawn(
        [strace!, '-f', '-e', 'trace=write', '-s', '64', '-o', log, process.execPath, '-e', script],
        { stdout: 'ignore', stderr: 'pipe' },
      )
      expect(await proc.exited).toBe(0)
      const writes = readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => /write\(\d+, "-40000\d\d/.test(l))
      expect(writes.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  20_000,
)

it.skipIf(process.platform !== 'linux' || strace === null)(
  "vx lists a spare shell's group: the shell writes no line of its own",
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-listing-'))
    try {
      const log = path.join(dir, 'strace.log')
      const script = `
        const { runCommand } = await import(${JSON.stringify(RUNNER)})
        const env = { PATH: process.env.PATH ?? '' }
        for (let i = 0; i < 4; i++) {
          const r = await runCommand({ command: 'echo ran', cwd: ${JSON.stringify(dir)}, env })
          if (r.stdout !== 'ran\\n') throw new Error('task output: ' + r.stdout)
        }
      `
      const proc = Bun.spawn(
        [
          strace!,
          '-f',
          '-e',
          'trace=write',
          '-s',
          '256',
          '-o',
          log,
          process.execPath,
          '-e',
          script,
        ],
        { stdout: 'ignore', stderr: 'pipe' },
      )
      expect(await proc.exited).toBe(0)
      const lines = readFileSync(log, 'utf8').split('\n')
      // One write can list several spares: every `+pid` line in it counts.
      const listings = lines.flatMap((l) => {
        const m = /^(\d+)\s+write\(\d+, "(\+[^"]*)"/.exec(l)
        if (m === null) return []
        return [...m[2]!.matchAll(/\+(\d+)/g)].map((p) => ({ writer: m[1], listed: p[1] }))
      })
      // A task on a fresh shell lists itself; a spare is listed by vx. At
      // most the first task runs on a fresh shell.
      const self = listings.filter((l) => l.writer === l.listed)
      expect([listings.length >= 4, self.length <= 1]).toEqual([true, true])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux' || strace === null)(
  "an empty group's strike goes with the next listing, or alone once none comes",
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-strikes-'))
    try {
      const log = path.join(dir, 'strace.log')
      const script = `
        const { writeSync } = await import('node:fs')
        const { groupListed, listGroup, releaseEmptyGroup, spawnGuarded } = await import(${JSON.stringify(KILL_TREE)})
        await spawnGuarded((g) => Bun.spawn(['true'], { stdio: ['ignore', 'ignore', 'ignore', g] })).exited
        releaseEmptyGroup({ pid: 4_000_001 })
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
        listGroup(4_000_002)
        // On the list before its child is handed any work.
        groupListed(4_000_002)
        writeSync(1, 'handed')
        releaseEmptyGroup({ pid: 4_000_002 })
        // Nothing of it waits to be listed: the strike is left to its timer.
        groupListed(4_000_002)
        writeSync(1, 'again')
        await Bun.sleep(300)
        writeSync(1, 'waited')
      `
      const proc = Bun.spawn(
        [strace!, '-f', '-e', 'trace=write', '-s', '64', '-o', log, process.execPath, '-e', script],
        { stdout: 'ignore', stderr: 'pipe' },
      )
      expect(await proc.exited).toBe(0)
      const writes = readFileSync(log, 'utf8')
        .split('\n')
        .flatMap(
          (l) => /write\(\d+, "([-+]400000[12][^"]*|handed|again|waited)"/.exec(l)?.[1] ?? [],
        )
      expect(writes).toEqual(['-4000001\\n+4000002\\n', 'handed', 'again', '-4000002\\n', 'waited'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  20_000,
)
