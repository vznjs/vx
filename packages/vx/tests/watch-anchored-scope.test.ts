// What `vx watch` watches when a task is anchored (`pkg#task`): the
// anchored task's own project joins the bare tasks' scope, and with only
// anchored tasks it is the whole scope. The scope came from `--filter` /
// the cwd alone, so `vx watch lib#build` watched every project and
// `vx watch test other#test` run in `lib` never heard an edit in `other`.

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { SETTLE_MS, startWatch, until, type Watch } from './helpers/watch-loop.js'
import { BIN } from './helpers/vx.js'
import { noticed } from './helpers/notice.js'

describe('vx watch with anchored tasks (e2e)', () => {
  let root = ''
  let outside = ''
  let log = ''
  let watch: Watch | undefined

  const task = (id: string) =>
    `{ exec: { command: 'echo ${id} >> ${log}' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`
  const ran = async (): Promise<string[]> =>
    (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)

  beforeEach(async () => {
    root = await realpath(await makeWorkspace({ prefix: 'vx-watch-anchored-' }))
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-watch-anchored-log-')))
    log = path.join(outside, 'runs.log')
    await addProject(root, 'lib', {
      config: `export default { tasks: { build: ${task('lib#build')}, test: ${task('lib#test')} } }\n`,
      files: { 'src/a.txt': 'a1\n' },
    })
    await addProject(root, 'other', {
      config: `export default { tasks: { test: ${task('other#test')} } }\n`,
      files: { 'src/a.txt': 'o1\n' },
    })
  })
  afterEach(async () => {
    if (watch !== undefined) {
      watch.proc.kill('SIGTERM')
      await watch.proc.exited
      watch = undefined
    }
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('only anchored tasks watch their own projects, not every project (X-38)', async () => {
    watch = startWatch(root, [], {}, 'lib#build')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(w.out()).toContain('watching 1 project ')

    await writeFile(path.join(root, 'packages', 'other', 'src', 'a.txt'), 'o2\n')
    await Bun.sleep(SETTLE_MS)
    expect(w.cycles()).toBe(0)
    // CONTROL: an edit in the anchored project is heard.
    await writeFile(path.join(root, 'packages', 'lib', 'src', 'a.txt'), 'a2\n')
    await until(() => w.cycles() === 1, 'the cycle the lib edit starts')
    await Bun.sleep(SETTLE_MS)
    expect({ cycles: w.cycles(), ran: await ran() }).toEqual({
      cycles: 1,
      ran: ['lib#build', 'lib#build'],
    })
  }, 40_000)

  it("a bare task beside an anchored one watches the anchored task's project too (X-38)", async () => {
    watch = startWatch(path.join(root, 'packages', 'lib'), ['other#test'], {}, 'test')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(w.out()).toContain('watching 2 projects')

    await writeFile(path.join(root, 'packages', 'other', 'src', 'a.txt'), 'o2\n')
    await until(() => w.cycles() === 1, 'the cycle the other edit starts')
    await until(async () => (await ran()).length === 3, 'the other#test the edit runs')
    await Bun.sleep(SETTLE_MS)
    expect({ cycles: w.cycles(), ran: (await ran()).toSorted() }).toEqual({
      cycles: 1,
      ran: ['lib#test', 'other#test', 'other#test'],
    })
  }, 40_000)

  it("a pkg#task naming no project exits 1 with the run's own refusal (X-38)", async () => {
    watch = startWatch(root, [], {}, 'lbi#build')
    const w = watch
    expect(await w.proc.exited).toBe(1)
    await until(() => w.err().length > 0, 'the refusal')
    expect(w.err()).toBe(
      noticed('vx watch: no projects declare task(s): lbi#build. Did you mean lib#build?\n'),
    )
  }, 40_000)

  // `--filter ./packages/lib` names a folder: read once as the name in it, the
  // watch refused every cycle after the package was renamed.
  it('a package renamed under a folder filter stays in the scope', async () => {
    watch = startWatch(root, ['--filter', './packages/lib'])
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    const manifest = path.join(root, 'packages', 'lib', 'package.json')
    await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('"lib"', '"library"'))
    const lock = Bun.spawnSync([process.execPath, BIN, 'lock'], { cwd: root })
    expect(lock.exitCode, lock.stderr.toString()).toBe(0)
    await until(() => w.cycles() >= 1, 'the cycle of the new lock')
    await writeFile(path.join(root, 'packages', 'lib', 'src', 'a.txt'), 'a2\n')
    await until(async () => (await ran()).length === 2, 'the build under the new name')
    await until(() => w.out().includes('library#build'), 'its line')
  }, 40_000)
})
