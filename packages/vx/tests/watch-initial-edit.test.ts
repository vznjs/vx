// An edit made while the initial run runs a task lands before any watcher
// is armed. The run's re-check leaves the task unsaved; watch then idled,
// its output built from the old bytes, until an unrelated edit.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import { ChangeJudge } from '../src/cli/watch-judge.js'
import * as ui from '../src/ui/index.js'
import { executions, startWatch, until, type Watch } from './helpers/watch-loop.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
let watch: Watch | undefined
afterEach(async () => {
  watch?.proc.kill('SIGTERM')
  await watch?.proc.exited
  watch = undefined
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

it('an edit during the initial run starts a cycle once watch arms', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-initial-edit-' })
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-edit-out-'))
  made.push(root, outside)
  const started = path.join(outside, 'started')
  const go = path.join(outside, 'go')
  const dir = await addProject(
    root,
    'app',
    `export default { tasks: { build: {
      exec: { command: 'touch ${started}; while [ ! -f ${go} ]; do sleep 0.02; done; mkdir -p dist && cat src/a.txt > dist/out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
  )
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(path.join(dir, 'src', 'a.txt'), 'old\n')
  watch = startWatch(root, ['--all'])
  const w = watch
  await until(() => Bun.file(started).exists(), 'the initial run to start the task')
  await writeFile(path.join(dir, 'src', 'a.txt'), 'new\n')
  await writeFile(go, '')
  await until(
    () => w.out().includes('changed app#build, built from files changed during the first run'),
    'a cycle for the edit',
  )
  await until(
    // The cycle clears its outputs before the command: absent meanwhile.
    async () =>
      (await readFile(path.join(dir, 'dist', 'out.txt'), 'utf8').catch(() => '')) === 'new\n',
    'the output built from the edited input',
  )
}, 40_000)

// With no inputs its key names no file, so nothing asked after the run said
// the source it had read moved: the output stayed old until the next save.
it.each(['saved', 'deleted', 'committed'])(
  'a tracked source %s while an uncached task with no inputs runs first is built, once',
  async (how) => {
    const root = await makeWorkspace({ prefix: 'vx-watch-initial-unkeyed-' })
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-unkeyed-out-'))
    made.push(root, outside)
    const [started, go] = [path.join(outside, 'started'), path.join(outside, 'go')]
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { build: {
        exec: { command: 'text=$(cat src/*); touch ${started}; while [ ! -f ${go} ]; do sleep 0.02; done; mkdir -p dist && echo $text > dist/out.txt' },
        outputs: { files: ['dist/**'] },
      } } }`,
    )
    await mkdir(path.join(dir, 'src'), { recursive: true })
    const b = path.join(dir, 'src', 'b.txt')
    await writeFile(path.join(dir, 'src', 'a.txt'), 'a\n')
    await writeFile(b, 'b\n')
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    watch = startWatch(root, ['--all'])
    const w = watch
    await until(() => Bun.file(started).exists(), 'the initial run to start the task')
    if (how === 'deleted') await rm(b)
    else await writeFile(b, 'new\n')
    if (how === 'committed') git('commit', '-q', '-a', '-m', 'edit')
    await writeFile(go, '')
    await until(
      async () =>
        (await readFile(path.join(dir, 'dist', 'out.txt'), 'utf8').catch(() => '')) ===
        (how === 'deleted' ? 'a\n' : 'a new\n'),
      'the output built from the sources as they are',
    )
    await Bun.sleep(1_000)
    expect(w.cycles()).toBe(1)
  },
  40_000,
)

// CONTROL: heard too, and heard again after each cycle, it built for ever with no edit made.
it('an uncached task that writes another text into a tracked file each run comes to rest', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-initial-stamp-' })
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-stamp-out-'))
  made.push(root, outside)
  const log = path.join(outside, 'runs')
  const dir = await addProject(
    root,
    'app',
    `export default { tasks: { build: { exec: { command: 'echo run >> ${log}; cat ${log} > stamp.txt' } } } }`,
  )
  await writeFile(path.join(dir, 'stamp.txt'), 'none\n')
  await writeFile(path.join(dir, 'src.txt'), 'one\n')
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  watch = startWatch(root, ['--all'])
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await until(
    () => w.out().includes('app stamp.txt was written during 8 cycles in a row'),
    'the word that it is taken for the own write',
    30_000,
  )
  await Bun.sleep(1_500)
  expect(await executions(log)).toBe(9)
  // Known as the task's own past another file's edit: that builds once.
  await writeFile(path.join(dir, 'src.txt'), 'two\n')
  await until(async () => (await executions(log)) >= 10, 'the edit to build')
  await Bun.sleep(1_500)
  expect(await executions(log)).toBe(10)
}, 60_000)

// Counted in all, the fourth save made during a build was dropped as the task's own.
it('saves during builds with others between them stay edits', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-saves-'))
  made.push(dir)
  const waits: number[] = []
  const judge = new ChangeJudge({
    workspaceRoot: dir,
    armedAt: Date.now() - 1_000,
    held: () => false,
    uncached: () => new Set(),
    resumeIn: (_, __, ms) => waits.push(ms),
  })
  const file = path.join(dir, 'a.txt')
  let n = 0
  const save = async (inBuild: boolean, heard = false): Promise<string | undefined> => {
    const start = Date.now()
    // A file's stamp runs up to a tick behind the clock.
    await Bun.sleep(30)
    if (inBuild) await writeFile(file, `${++n}\n`)
    if (heard) judge.sawEvent(file)
    await Bun.sleep(60)
    judge.lastCycle = { start, end: Date.now() }
    await Bun.sleep(60)
    if (!inBuild) await writeFile(file, `${++n}\n`)
    judge.pending.set(file, 'app a.txt')
    return judge.judge()
  }
  judge.guess(file)
  for (let i = 0; i < 6; i++) {
    expect(await save(true)).toBe('app a.txt')
    expect(await save(false)).toBe('app a.txt')
  }
  expect(waits).toEqual([])
  // Written by each run in a row, it may be the task's own: each next build
  // waits longer, and is made.
  const resumed = (): string | undefined => {
    expect(judge.resume(file)).toBe(true)
    judge.pending.set(file, 'app a.txt')
    return judge.judge()
  }
  for (let i = 0; i < 3; i++) expect(await save(true)).toBe('app a.txt')
  for (let i = 1; i <= 4; i++) {
    expect(await save(true)).toBeUndefined()
    expect(waits).toHaveLength(i)
    expect(resumed()).toBe('app a.txt')
  }
  expect(waits).toEqual([1_000, 2_000, 4_000, 8_000])
  // Then it is the task's own, also past cycles that leave it alone. Each of
  // those over, the drop is said again: it may be a person's save.
  const said = spyOn(ui, 'say')
  const drops = (): number => said.mock.calls.filter(([, line]) => line.includes('8 cycles')).length
  expect(await save(true)).toBeUndefined()
  expect(await save(true)).toBeUndefined()
  expect(drops()).toBe(1)
  expect(judge.resume(file)).toBe(false)
  for (const text of ['1', '2']) {
    const other = path.join(dir, 'other.txt')
    await writeFile(other, text)
    judge.pending.set(other, 'lib other.txt')
    expect(judge.judge()).toBe('lib other.txt')
    judge.lastCycle = { start: Date.now() + 1, end: Date.now() + 1 }
    await Bun.sleep(30)
  }
  expect(await save(true)).toBeUndefined()
  expect(drops()).toBe(2)
  said.mockRestore()
  // Heard while no command that may write it ran, it is a person's all the same.
  expect(await save(true, true)).toBe('app a.txt')
})

// Dropped after four, the last save stayed unbuilt with no word.
it('a save during each of many builds in a row is built, the last one too', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-initial-many-' })
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-many-out-'))
  made.push(root, outside)
  const log = path.join(outside, 'runs')
  const dir = await addProject(
    root,
    'app',
    `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist; cat src.txt > dist/out.txt; echo run >> ${log}; sleep 0.6' },
      outputs: { files: ['dist/**'] },
    } } }`,
  )
  await writeFile(path.join(dir, 'src.txt'), '0')
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  watch = startWatch(root, ['--all'])
  for (let i = 1; i <= 6; i++) {
    await until(async () => (await executions(log)) >= i, `build ${i}`)
    await Bun.sleep(150)
    await writeFile(path.join(dir, 'src.txt'), String(i))
  }
  await until(
    async () => (await readFile(path.join(dir, 'dist', 'out.txt'), 'utf8').catch(() => '')) === '6',
    'the last save to be built',
  )
}, 40_000)
