// A git-ignored file (`.env.local`) written during the initial run, before any
// watcher is armed: a person's save is built, a task's own log is not.

import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { gitIgnoredFilesMeanwhile } from '../src/cli/watch-filter.js'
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

// Git calls no ignored file dirty and no key names it: the build kept the old
// value. The output that build itself rewrites, ignored as well, is no edit.
// An editor that saves by renaming (JetBrains, `sed -i`) makes a file born inside the run.
it.each([
  ['in place', (f: string, text: string) => writeFile(f, text)],
  [
    'by renaming',
    async (f: string, text: string) => {
      await writeFile(`${f}.tmp`, text)
      await rename(`${f}.tmp`, f)
    },
  ],
])(
  'an ignored file saved %s while a cached task runs first is built by a task with no inputs, once',
  async (_how, save) => {
    const root = await makeWorkspace({ prefix: 'vx-watch-initial-ignored-' })
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-ignored-out-'))
    made.push(root, outside)
    const [log, on, go] = ['runs', 'on', 'go'].map((n) => path.join(outside, n)) as [
      string,
      string,
      string,
    ]
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
      build: { exec: { command: 'cat .env.local > out.txt; echo run >> ${log}' } },
      test: {
        exec: { command: 'touch ${on}; while [ ! -f ${go} ]; do sleep 0.02; done' },
        dependsOn: ['build'], inputs: { files: ['src/**'], tasks: [] }, outputs: { files: [] }, cache: true,
      },
    } }`,
    )
    await writeFile(path.join(dir, '.gitignore'), '.env.local\nout.txt\n')
    await writeFile(path.join(dir, '.env.local'), 'KEY=1\n')
    await writeFile(path.join(dir, 'out.txt'), 'old\n')
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'a.txt'), 'a1\n')
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    watch = startWatch(root, ['--all'], {}, 'test')
    await until(() => Bun.file(on).exists(), 'the first run to reach the test')
    await save(path.join(dir, '.env.local'), 'KEY=2\n')
    await Bun.sleep(50)
    await writeFile(go, '')
    await until(
      async () => (await readFile(path.join(dir, 'out.txt'), 'utf8')) === 'KEY=2\n',
      'the build of the saved value',
    )
    await Bun.sleep(1_000)
    expect(await executions(log)).toBe(2)

    // Saved so again in a later cycle, it is built again.
    await rm(go)
    await rm(on)
    await writeFile(path.join(dir, 'src', 'a.txt'), 'a2\n')
    await until(() => Bun.file(on).exists(), 'the next cycle to reach the test')
    await save(path.join(dir, '.env.local'), 'KEY=3\n')
    await Bun.sleep(50)
    await writeFile(go, '')
    await until(
      async () => (await readFile(path.join(dir, 'out.txt'), 'utf8')) === 'KEY=3\n',
      'the build of the value saved in the next cycle',
    )
  },
  40_000,
)

// CONTROL: a log the cached task makes in the first run is no save, and one it
// makes anew in every cycle (a failed task runs in each) is taken for one at
// most twice.
it.each([
  ['made by the first run', false, 1],
  ['made anew in every run', true, 3],
])(
  'an ignored log %s starts no endless cycles',
  async (_how, stood, builds) => {
    const root = await makeWorkspace({ prefix: 'vx-watch-initial-log-' })
    const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-initial-log-out-'))
    made.push(root, outside)
    const log = path.join(outside, 'runs')
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
      build: { exec: { command: 'echo run >> ${log}' } },
      test: {
        exec: { command: 'sleep 0.3; echo $$ > t.tmp; mv t.tmp test.log; sleep 0.3; exit ${stood ? 1 : 0}' },
        dependsOn: ['build'], inputs: { files: ['src/**'], tasks: [] }, outputs: { files: [] }, cache: true,
      },
    } }`,
    )
    await writeFile(path.join(dir, '.gitignore'), 'test.log\nt.tmp\n')
    if (stood) await writeFile(path.join(dir, 'test.log'), 'old\n')
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'a.txt'), 'a1\n')
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    watch = startWatch(root, ['--all'], {}, 'test')
    const w = watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await Bun.sleep(4_000)
    expect(await executions(log)).toBe(builds)
  },
  40_000,
)

it('an ignored file made since the run began is not listed as standing before it', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-initial-list-' })
  made.push(root)
  const dir = await addProject(root, 'app', 'export default { tasks: {} }')
  await writeFile(path.join(dir, '.gitignore'), '.env.local\nfast.log\n')
  await writeFile(path.join(dir, '.env.local'), 'KEY=1\n')
  gitIn(root)('add', '-A')
  await Bun.sleep(50)
  await writeFile(path.join(dir, 'fast.log'), 'ok\n')
  const start = (await stat(path.join(dir, 'fast.log'))).birthtimeMs
  const listed = await gitIgnoredFilesMeanwhile(root, start)
  expect([...listed].filter((p) => p.startsWith(dir)).map((p) => path.basename(p))).toEqual([
    '.env.local',
  ])
})
