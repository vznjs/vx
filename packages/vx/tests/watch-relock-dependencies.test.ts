// `.vx/dependencies.lock` alone moved (a checkout of a branch whose install
// differs, a re-lock after one) re-keys tasks, yet the watch heard only
// `.vx/projects.lock`: after `npm install` the cycle refused with "run
// `vx lock`", the user ran it, and nothing built until the next save.

import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { PLUGIN_IMPORT, packagesSource, pluginSource } from './helpers/plugin.js'
import { initialOnly, startWatch, until, useWatchFixture } from './helpers/watch-loop.js'
import { BIN } from './helpers/vx.js'

// Each project's digest is the claimed file's text: a re-lock after an
// edit to it moves `.vx/dependencies.lock` alone.
const claimant = `${PLUGIN_IMPORT}export default { plugins: [${packagesSource()}, ${pluginSource(
  'org/claimant',
  `{ fingerprint: { files: ['custom.lock'], affected: () => undefined, digests: (file, ctx) => { const t = process.getBuiltinModule('node:fs').readFileSync(ctx.workspaceRoot + '/' + file, 'utf8'); return { hash: t, projects: { app: t } } } } }`,
)}] }\n`

const lock = (root: string): void => {
  const p = Bun.spawnSync([process.execPath, BIN, 'lock'], {
    cwd: root,
    env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false' },
  })
  expect(p.exitCode).toBe(0)
}

describe('vx watch and .vx/dependencies.lock', () => {
  const f = useWatchFixture()

  it('is a cycle', async () => {
    const custom = path.join(f.root, 'custom.lock')
    const deps = path.join(f.root, '.vx/dependencies.lock')
    await Bun.write(path.join(f.root, '.vx/workspace.mjs'), claimant)
    await writeFile(custom, 'v2\n')
    lock(f.root)
    const branch = await Bun.file(deps).text()
    await writeFile(custom, 'v1\n')
    lock(f.root)
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    // The checkout: the claimed file first, its record after.
    await writeFile(custom, 'v2\n')
    await until(() => w.cycles() === 1, 'the cycle for the claimed file')
    await writeFile(deps, branch)
    await until(() => w.cycles() === 2, 'the cycle for the record')
    expect(w.out()).toContain('changed root .vx/dependencies.lock')
  }, 40_000)
})
