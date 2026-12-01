// The workspace file marks the root: with it gone, `vx run` refuses, and a
// watch cycle did not — it ran on with no workspace config, its plugins
// gone, the task under another name (`packages/app#build`).

import { cp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  SETTLE_MS,
  executions,
  initialOnly,
  startWatch,
  until,
  useWatchFixture,
} from './helpers/watch-loop.js'

describe('vx watch: the workspace file removed', () => {
  const f = useWatchFixture()

  it('a cycle refuses as a run would, and runs again once it is back', async () => {
    f.watch = startWatch(f.root, ['--all'])
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    const ws = path.join(f.root, '.vx', 'workspace.mjs')
    const source = await Bun.file(ws).text()
    await rm(ws)
    await until(() => w.cycles() === 1, 'the cycle the removal starts')
    await until(() => w.err().includes('no .vx/workspace.ts'), 'the refusal')
    await Bun.sleep(SETTLE_MS)
    expect(await executions(f.log)).toBe(1)
    expect(w.out()).not.toContain('packages/app#build')

    await writeFile(ws, source)
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'back\n')
    await until(async () => (await executions(f.log)) === 2, 'the run once it is back')
  }, 40_000)

  it('the whole .vx folder put back is a cycle, so an edit made while it was gone builds', async () => {
    // A checkout or stash that restores `.vx/` made a new folder the old arm
    // never heard: the edit the gap refused stayed unbuilt until the next save.
    // Put back by a rename, one event for `.vx` alone, as a macOS clone is.
    // The cache outside `.vx`: the initial run's late cache writes made
    // `.vx/cache` again in the gap, and the folder could not be put back (CI).
    f.watch = startWatch(f.root, ['--all'], { VX_CACHE_DIR: `${f.log}.cache` })
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    const dotVx = path.join(f.root, '.vx')
    const kept = `${f.log}.vx`
    await cp(dotVx, kept, { recursive: true })
    await rm(dotVx, { recursive: true })
    await until(() => w.err().includes('no .vx/workspace.ts'), 'the refusal')
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'gap\n')
    await until(() => w.cycles() === 2, 'the edit made meanwhile, refused')
    await Bun.sleep(SETTLE_MS)
    await rename(kept, dotVx)
    await until(async () => (await executions(f.log)) === 2, 'the run once .vx is back')
    expect(await readFile(path.join(f.dir, 'dist', 'out.txt'), 'utf8')).toBe('gap\n')
  }, 40_000)
})
