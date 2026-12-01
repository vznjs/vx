// A run out of file descriptors (`EMFILE`) failed every task with
// "projects.lock is invalid, run `vx lock`": the crash path asks whether a
// lock entry broke the task, and that read of the lock was refused by the
// same full table. The CLI's own crash path skipped the question for
// EMFILE; the run's did not. Each task now names the limit to raise.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

const CONFIG = `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cp src/* dist/' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist'] } } } }\n`

let root: string | undefined
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

function vxAt(limit: number | undefined, cwd: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [
      'sh',
      '-c',
      `${limit === undefined ? '' : `ulimit -n ${limit} && `}exec "$0" "$@"`,
      process.execPath,
      BIN,
      ...args,
    ],
    cwd,
    env: { ...process.env, NO_COLOR: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

// Linux: the table's size at which a forced run's clean is refused was measured there.
it.skipIf(process.platform !== 'linux')(
  'a task out of file descriptors names the limit, not a broken lock',
  async () => {
    const r = (root = await makeWorkspace({ prefix: 'vx-run-fds-' }))
    for (let i = 0; i < 22; i++)
      await addProject(r, `p${i}`, { config: CONFIG, files: { 'src/a.txt': `${i}\n` } })
    expect(vxAt(undefined, r, 'lock').exitCode).toBe(0)
    // Outputs on disk: the forced run's clean is the call the full table refuses.
    expect(vxAt(undefined, r, 'run', 'build', '--all').exitCode).toBe(0)
    // Bun's own start needs a machine-dependent share of the table: at 48 a
    // CI runner's bun died before vx ran. A sweep finds a limit vx reaches.
    let named = 0
    for (const limit of [48, 56, 64, 72, 80]) {
      const p = vxAt(limit, r, 'run', 'build', '--all', '--force', '--concurrency', '24')
      const out = p.stdout.toString() + p.stderr.toString()
      expect(out).not.toContain('projects.lock is invalid')
      if (out.includes('out of file descriptors; raise the limit (ulimit -n 4096)')) named++
    }
    expect(named).toBeGreaterThan(0)
  },
  120_000,
)

// A full table answered "not broken", and the run remembers its answer: a
// later crash on a hand-broken entry went unnamed. It cannot tell, so it says so.
it('a full table leaves the lock question open', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-run-fds-lock-' }))
  await addProject(r, 'p', { config: CONFIG, files: { 'src/a.txt': '1\n' } })
  expect(vxAt(undefined, r, 'lock').exitCode).toBe(0)
  const probe = path.join(r, 'probe.ts')
  await Bun.write(
    probe,
    `import { openSync } from 'node:fs'
import { lockEntryBroken } from ${JSON.stringify(path.join(import.meta.dir, '../src/workspace/lockfile.ts'))}
try { for (;;) openSync('/dev/null', 'r') } catch {}
console.log(JSON.stringify([lockEntryBroken(${JSON.stringify(r)}) ?? 'unknown']))
`,
  )
  const p = Bun.spawnSync({
    cmd: ['sh', '-c', 'ulimit -n 64 && exec "$0" "$@"', process.execPath, probe],
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(JSON.parse(p.stdout.toString())).toEqual(['unknown'])
}, 30_000)
