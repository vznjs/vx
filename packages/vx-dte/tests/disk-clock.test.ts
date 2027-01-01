import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { diskNow } from '../src/disk-clock.js'
import { CORE_BIN } from './local-e2e-fixture.js'
import { CACHED, sh, task, withStore, workspace } from './worker-fixture.js'

it('asks the sources’ disk where the cache folder lies on another', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'vx-clock-'))
  try {
    const own = path.join(root, '.vx')
    mkdirSync(own)
    symlinkSync('/dev', path.join(own, 'cache'))
    // The folder asked takes a file for a moment, which dates it anew.
    utimesSync(own, 1, 1)
    diskNow(root)
    expect(statSync(own).mtimeMs).toBeGreaterThan(1000)
  } finally {
    rmSync(root, { recursive: true })
  }
})

it('takes a kernel’s tick off this machine’s clock where no folder can be asked', () => {
  const from = Date.now()
  const at = diskNow(path.join(tmpdir(), 'vx-clock-none'), 1000)
  expect(at).toBeGreaterThanOrEqual(from - 1000)
  expect(at).toBeLessThanOrEqual(Date.now() - 1000)
})

// A checkout on a network share: its disk dates files by its own clock.
for (const [ahead, disk] of [
  [-3000, 'ahead of'],
  [3000, 'behind'],
] as const)
  it(`saves what one machine would on a disk whose clock is ${disk} the worker's`, async () => {
    await withStore(async () => {
      await workspace(
        {
          'app/src/a': 'a',
          'app/vx.config.mjs': `export default { name: 'app', tasks: {
            build: ${task('mkdir -p dist && cat src/a > dist/o', CACHED)},
            next: ${task('mkdir -p out && cat dist/o > out/o', "dependsOn: ['build'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true")} } }`,
          'back/src/a': 'a',
          'back/vx.config.mjs': `export default { name: 'back', tasks: {
            build: ${task('mkdir -p dist && cp src/a dist/o && echo tmp > src/a && sleep 0.05 && cp dist/o src/a', CACHED)} } }`,
        },
        true,
      )
      // The machine's clock moved, not the disk's: the same distance.
      const preload = path.join(process.env['STORE']!, 'clock.js')
      await writeFile(preload, `const now = Date.now; Date.now = () => now() + ${ahead}\n`)
      const tasks = ['app#next', 'back#build']
      await sh([CORE_BIN, 'run', ...tasks], {
        CI: 'true',
        VX_DTE_RUN: crypto.randomUUID(),
        BUN_OPTIONS: `--preload ${preload}`,
        // `back` rewrites its input: the run goes on, and saves nothing of it.
        VX_INPUTS_STABILITY_SEVERITY: 'warn',
      })
      const dry = await sh([CORE_BIN, 'run', ...tasks, '--dry', '--format=json'], { CI: 'true' })
      const plan = JSON.parse(dry) as { tasks: { id: string; cacheStatus: string }[] }
      expect(
        plan.tasks
          .filter((t) => t.cacheStatus.startsWith('hit'))
          .map((t) => t.id)
          .toSorted(),
      ).toEqual(['app#build', 'app#next'])
    })
  }, 60_000)
