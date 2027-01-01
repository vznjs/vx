// A checkout writes hundreds of files and its index last, while builds end
// and wait for their saves: git's old files were saved as the new build. A
// `rm -rf packages/*/dist` then left apps saved that found no library.

import { rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { afterEach, expect, it, mock, spyOn } from 'bun:test'
import { run } from '../src/index.js'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git } from './helpers/workspace.js'

freshEach()
afterEach(() => mock.restore())

it(
  'a build that writes its committed output alike is saved while a commit waits in its editor',
  async () => {
    // `git commit -a` has written its index to the lock, and holds it on.
    await adder('', 'head -n 1 src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'a\nmore\n')
    await Bun.write(at('.git/index.lock'), 'DIRC')
    await Bun.sleep(30)
    const out = build()
    expect(out).not.toContain('back while it ran')
    await rm(at('.git/index.lock'))
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

/** `lib` writes the committed `out/list`; `app` builds on it. */
async function two(): Promise<void> {
  await adder()
  await Bun.write(
    at('vx.config.mjs'),
    `export default { tasks: {
       lib: { exec: { command: 'cat src/a.txt > out/list' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/list'] }, cache: true },
       app: { dependsOn: ['lib'], exec: { command: 'cat out/list > out/page || true' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/page'] }, cache: true } } }`,
  )
  await writeLocalWorkspace(root)
  // `vxSync` writes the lock; `run()` only reads it.
  build()
  await go()
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'two')
  await Bun.write(at('src/a.txt'), 'b\n')
}
const quiet = {
  status() {},
  taskStart() {},
  taskStdout() {},
  taskStderr() {},
  taskComplete() {},
}
const go = () => run({ cwd: root, tasks: ['app'], log: quiet, handleSignals: false })

const ACTS = {
  'git puts back': (): unknown => {
    // Past the kernel clock's grain: a new file on the freed inode number
    // within it is the command's own to every stamp.
    Bun.sleepSync(20)
    return git(root, 'checkout', '-q', '--', 'out/list')
  },
  'a clean removes': (): unknown => rmSync(at('out/list'), { force: true }),
}
it(
  'nothing is saved over a committed output that was gone when its save began',
  async () => {
    await two()
    const own = OutputGuard.prototype.own
    spyOn(OutputGuard.prototype, 'own').mockImplementation(function (this: OutputGuard) {
      ACTS['a clean removes']()
      return own.call(this)
    })
    const first = await go()
    expect(first.outcomes.map((o) => o.cache?.saved === true)).toEqual([false, false])
    mock.restore()
    await go()
    expect([await list(), (await Bun.file(at('out/page')).text()).trim()]).toEqual(['b', 'b'])
  },
  TIMEOUT,
)

it(
  'what is built on a library that removes a page still in git is saved',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         lib: { exec: { command: 'rm -f out/*; cp src/* out/' },
           inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true },
         build: { dependsOn: ['lib'], exec: { command: 'mkdir -p made; cat out/* > made/app' },
           inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['made/**'] }, cache: true } } }`,
    )
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'made')
    expect(build()).toMatch(/1↑|2↑/)
    git(root, 'checkout', '-q', '--', 'out')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)
