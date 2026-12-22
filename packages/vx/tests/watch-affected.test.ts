// `vx watch --affected` end to end: each cycle diffs anew, so it runs what
// the branch and the edits so far reach, and what an earlier cycle ran.
// Fixture and markers: `helpers/watch-loop.ts`.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { lock } from './helpers/orchestrator.js'
import { gitIn } from './helpers/workspace.js'
import { SETTLE_MS, executions, startWatch, until, useWatchFixture } from './helpers/watch-loop.js'

describe('vx watch --affected (e2e)', () => {
  const f = useWatchFixture()

  it('an edit after the start runs the task the startup diff left out (X-37)', async () => {
    // The startup diff touches only `docs`'s input, so the initial run
    // executes nothing. Every cycle used to judge against that same diff,
    // so the `src` edit below never ran `build`.
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cat src/*.txt > dist/out.txt && echo run >> ${f.log}' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        docs: {
          exec: { command: 'true' },
          inputs: { files: ['notes.md'] }, outputs: { files: [] }, cache: true,
        },
      } }\n`,
    )
    await writeFile(path.join(f.dir, 'notes.md'), 'n1\n')
    const git = gitIn(f.root)
    await lock(f.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    await writeFile(path.join(f.dir, 'notes.md'), 'n2\n')

    f.watch = startWatch(f.root, ['--affected=HEAD'])
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(await executions(f.log)).toBe(0)

    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
    await until(() => w.cycles() === 1, 'the cycle the edit starts')
    await until(async () => (await executions(f.log)) === 1, 'the build the edit runs')
    await Bun.sleep(SETTLE_MS)
    expect({ cycles: w.cycles(), runs: await executions(f.log) }).toEqual({ cycles: 1, runs: 1 })
  }, 40_000)
  it('a save runs what the branch and the edits reach, no other project', async () => {
    const project = (name: string) => path.join(f.root, 'packages', name)
    for (const name of ['b', 'c']) {
      await mkdir(path.join(project(name), 'src'), { recursive: true })
      await writeFile(path.join(project(name), 'src', 'a.txt'), '1\n')
      await writeFile(path.join(project(name), 'package.json'), JSON.stringify({ name }))
      await writeFile(
        path.join(project(name), 'vx.config.mjs'),
        `export default { tasks: { build: {
          exec: { command: 'cat src/a.txt > out.txt; echo ${name} >> ${f.log}' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true,
        } } }\n`,
      )
    }
    const git = gitIn(f.root)
    await lock(f.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const src = (name: string) => path.join(project(name), 'src', 'a.txt')
    await writeFile(src('b'), '2\n')

    f.watch = startWatch(f.root, ['--affected=HEAD'])
    const w = f.watch
    const ran = async () => (await readFile(f.log, 'utf8').catch(() => '')).split('\n').slice(0, -1)
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(await ran()).toEqual(['b'])

    await writeFile(src('b'), '3\n')
    await until(() => w.cycles() === 1, 'the cycle the save starts')
    await Bun.sleep(SETTLE_MS)
    expect(await ran()).toEqual(['b', 'b'])

    // A project the branch never touched joins by the edit.
    await writeFile(src('c'), '2\n')
    await until(() => w.cycles() === 2, 'the cycle in c')
    await Bun.sleep(SETTLE_MS)
    expect(await ran()).toEqual(['b', 'b', 'c'])

    // Undone, nothing of c differs from HEAD, yet its output is the edit's.
    await writeFile(src('c'), '1\n')
    await until(() => w.cycles() === 3, 'the cycle that undoes it')
    await Bun.sleep(SETTLE_MS)
    expect(await readFile(path.join(project('c'), 'out.txt'), 'utf8')).toBe('1\n')
    expect(await ran()).toEqual(['b', 'b', 'c', 'c'])
  }, 60_000)

  // Git names no ignored file, so the diff alone left this edit out.
  it('an edit to an ignored input runs its task, in a project the branch never touched', async () => {
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: {
        exec: { command: 'cat .env.local > out.txt; echo run >> ${f.log}' },
        inputs: { files: ['.env.local'] }, outputs: { files: ['out.txt'] }, cache: true,
      } } }\n`,
    )
    await writeFile(path.join(f.root, '.gitignore'), '.env.local\nout.txt\n')
    await writeFile(path.join(f.dir, '.env.local'), '1\n')
    const other = path.join(f.root, 'packages', 'other')
    await mkdir(other, { recursive: true })
    await writeFile(path.join(other, 'package.json'), JSON.stringify({ name: 'other' }))
    await writeFile(
      path.join(other, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
    )
    const git = gitIn(f.root)
    await lock(f.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    await writeFile(path.join(other, 'a.txt'), 'edited\n')
    f.watch = startWatch(f.root, ['--affected=HEAD'])
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    expect(await executions(f.log)).toBe(0)
    await writeFile(path.join(f.dir, '.env.local'), '2\n')
    await until(async () => (await executions(f.log)) === 1, 'the build on the edit')
  }, 40_000)
})
