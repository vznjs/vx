// An input edited while a cycle runs its task, then put back to the state
// watch last judged (save, then undo and save while the build runs): the
// task read the edit, warned "the next cycle runs on it", and no cycle ran,
// since the settled file equalled what the judge last saw. Watch sat green
// over output built from bytes no longer on disk.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { SETTLE_MS, startWatch, until, type Watch } from './helpers/watch-loop.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
let watch: Watch | undefined
afterEach(async () => {
  watch?.proc.kill('SIGTERM')
  await watch?.proc.exited
  watch = undefined
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

it('an input edited and put back during a cycle starts the next cycle', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-edit-undone-' })
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-edit-undone-out-'))
  made.push(root, outside)
  const gate = path.join(outside, 'gate')
  const started = path.join(outside, 'started')
  const go = path.join(outside, 'go')
  const read = path.join(outside, 'read')
  const done = path.join(outside, 'done')
  // Gated, the command waits for `go`, builds, says `read`, then waits for `done`.
  const wait = (f: string): string => `while [ ! -f ${f} ]; do sleep 0.02; done`
  const dir = await addProject(
    root,
    'app',
    `export default { tasks: { build: {
      exec: { command: 'if [ -f ${gate} ]; then touch ${started}; ${wait(go)}; fi; mkdir -p dist && cat src/a.txt > dist/out.txt; if [ -f ${gate} ]; then touch ${read}; ${wait(done)}; fi' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
  )
  const src = path.join(dir, 'src', 'a.txt')
  const out = (): Promise<string> =>
    readFile(path.join(dir, 'dist', 'out.txt'), 'utf8').catch(() => '')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(src, 'A\n')
  watch = startWatch(root, ['--all'])
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await until(async () => (await out()) === 'A\n', 'the initial build')

  await writeFile(gate, '')
  await writeFile(src, 'B\n')
  await until(() => Bun.file(started).exists(), 'the cycle for B to start the task')
  await writeFile(src, 'C\n')
  await writeFile(go, '')
  await until(() => Bun.file(read).exists(), 'the task to build from C')
  // Back to B, the state the judgement that started this cycle recorded.
  await writeFile(src, 'B\n')
  await rm(gate)
  await writeFile(done, '')
  await until(() => w.err().includes('the next cycle runs on it'), 'the drift warning')
  await until(async () => (await out()) === 'B\n', 'the output built from B again')
}, 60_000)

// The re-check before a save is what found the edit: a task that failed or
// saves nothing makes none, and its result stood for files no longer there.
for (const cached of [true, false])
  for (const exit of [0, 1]) {
    if (cached && exit === 0) continue // The case above.
    it(`an input edited and put back while a ${cached ? 'cached' : 'uncached'} task that exits ${exit} runs starts the next cycle, once`, async () => {
      const root = await makeWorkspace({ prefix: 'vx-watch-edit-undone-' })
      const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-edit-undone-out-'))
      made.push(root, outside)
      const gate = path.join(outside, 'gate')
      const log = path.join(outside, 'log')
      const dir = await addProject(
        root,
        'app',
        `export default { tasks: { check: {
          exec: { command: 'cat src/a.txt >> ${log}; while [ -f ${gate} ]; do sleep 0.02; done; exit ${exit}' },
          inputs: { files: ['src/**'] },${cached ? ' outputs: { files: [] }, cache: true,' : ''}
        } } }`,
      )
      const src = path.join(dir, 'src', 'a.txt')
      const read = async (): Promise<string> => await readFile(log, 'utf8').catch(() => '')
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(src, 'A\n')
      watch = startWatch(root, ['--all'], {}, 'check')
      const w = watch
      await until(() => w.out().includes('watching '), 'the watching marker')
      await writeFile(gate, '')
      await writeFile(src, 'B\n')
      await until(async () => (await read()) === 'A\nB\n', 'the cycle for B')
      await writeFile(src, 'C\n')
      await Bun.sleep(300)
      await writeFile(src, 'B\n')
      await Bun.sleep(300)
      await rm(gate)
      await until(async () => (await read()) === 'A\nB\nB\n', 'the cycle for the undone edit')
      await Bun.sleep(SETTLE_MS)
      expect(await read()).toBe('A\nB\nB\n')
    }, 60_000)
  }
