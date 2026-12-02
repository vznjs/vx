// `vx watch build > build.log` with the log inside a watched project: each
// cycle's own output was an edit, so one save ran cycle after cycle of hits,
// forever, and the 3-cycle notice blamed a task.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { NOT_CI, SETTLE_MS, executions, until, useWatchFixture } from './helpers/watch-loop.js'

const LOCKED_BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

describe('vx watch writing its output into a watched project', () => {
  const f = useWatchFixture()

  it('its own output file starts no cycle', async () => {
    const log = path.join(f.dir, 'watch.log')
    const proc = Bun.spawn([process.execPath, LOCKED_BIN, 'watch', 'build', '--all'], {
      cwd: f.root,
      stdout: Bun.file(log),
      stderr: Bun.file(log),
      env: { ...process.env, ...NOT_CI, VX_RUN_KILL_GRACE: '200ms' },
    })
    const out = async (): Promise<string> => readFile(log, 'utf8').catch(() => '')
    const cycles = async (): Promise<number> =>
      (await out()).split('\n').filter((l) => l.startsWith('changed ')).length
    try {
      await until(async () => (await out()).includes('watching '), 'the watching marker')
      await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
      await until(async () => (await executions(f.log)) === 2, 'the re-run after the edit')
      await Bun.sleep(SETTLE_MS)
      expect(await cycles()).toBe(1)
      expect(await out()).toContain('changed app src/a.txt')
      expect(await out()).not.toContain('started 3 cycles')
    } finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  }, 40_000)

  // `vx watch build | tee watch.log`: tee, not vx, writes the file (Linux:
  // the pipe's other end is found by /proc).
  it.skipIf(process.platform !== 'linux')(
    'a log tee writes from its output starts no cycle',
    async () => {
      const log = path.join(f.dir, 'watch.log')
      const proc = Bun.spawn(
        [
          'sh',
          '-c',
          `"${process.execPath}" "${LOCKED_BIN}" watch build --all 2>&1 | tee "${log}" >/dev/null`,
        ],
        { cwd: f.root, env: { ...process.env, ...NOT_CI, VX_RUN_KILL_GRACE: '200ms' } },
      )
      const out = async (): Promise<string> => readFile(log, 'utf8').catch(() => '')
      const cycles = async (): Promise<number> =>
        (await out()).split('\n').filter((l) => l.startsWith('changed ')).length
      try {
        await until(async () => (await out()).includes('watching '), 'the watching marker')
        await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
        await until(async () => (await executions(f.log)) === 2, 'the re-run after the edit')
        await Bun.sleep(SETTLE_MS)
        expect(await cycles()).toBe(1)
        expect(await out()).toContain('changed app src/a.txt')
        expect(await out()).not.toContain('started 3 cycles')
      } finally {
        Bun.spawnSync(['pkill', '-TERM', '-P', String(proc.pid)])
        await proc.exited
      }
    },
    40_000,
  )
})
