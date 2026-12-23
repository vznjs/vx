// A checkout writes hundreds of files and its index last, while builds end
// and wait for their saves: git's old files were saved as the new build. A
// `rm -rf packages/*/dist` then left apps saved that found no library.

import { rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { afterEach, expect, it, mock, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { run } from '../src/index.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git } from './helpers/workspace.js'

freshEach()
afterEach(() => mock.restore())

it(
  'a committed output put back under a lock git still holds is not saved',
  async () => {
    // The command stands in for the checkout: git's bytes, the lock held on.
    await adder(
      '',
      'cat src/a.txt > out/list; if [ -f .late ]; then touch .git/index.lock; git cat-file blob :out/list > .t; rm out/list; mv .t out/list; fi',
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.late'), '')
    expect(build()).toContain('git put out/list back while it ran')
    await rm(at('.late'))
    await rm(at('.git/index.lock'))
    expect(build()).not.toMatch(HIT)
    expect(await list()).toBe('b')
  },
  TIMEOUT,
)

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
for (const [who, act] of Object.entries(ACTS))
  for (const when of ['before its save looks', 'as its save packs it'])
    it(
      `nothing above a library is saved whose file ${who} ${when}`,
      async () => {
        await two()
        const save = Cache.prototype.save
        spyOn(Cache.prototype, 'save').mockImplementation(async function (this: Cache, args) {
          if (args.entry.taskId.endsWith('#lib')) {
            if (when === 'before its save looks') act()
            else {
              const { writtenOver } = args
              args = {
                ...args,
                writtenOver: () => {
                  const over = writtenOver?.()
                  act()
                  return over
                },
              }
            }
          }
          return save.call(this, args)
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
  'nothing is saved over a committed output that was gone when its save began',
  async () => {
    // The commands stand in for `rm -rf out` in another terminal.
    await adder()
    const write = (lib: string): Promise<number> =>
      Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: {
           lib: { exec: { command: 'cat src/a.txt > out/list; echo 2 > out/two; if [ -f .late ]; then ${lib}; fi' },
             inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true },
           build: { dependsOn: ['lib'], exec: { command: 'mkdir -p made; cat out/* > made/app' },
             inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['made/**'] }, cache: true } } }`,
      )
    await write('rm out/two')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.late'), '')
    expect(build()).toContain('which its key no longer describes')
    await rm(at('.late'))
    build()
    expect(await Bun.file(at('made/app')).text()).toBe('b\npage\n2\n')
  },
  TIMEOUT,
)

it(
  'nothing is saved over an uncached generator whose committed file git puts back while it runs',
  async () => {
    // The command stands in for the user's `git checkout out/list`.
    const lib = (back: string): Promise<number> =>
      Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: {
           lib: { exec: { command: 'cat src/a.txt > out/list; if [ -f .late ]; then ${back}; fi' },
             inputs: { files: ['src/**'] }, outputs: { files: ['out/list'] }, cache: false },
           build: { dependsOn: ['lib'], exec: { command: 'mkdir -p made; cat out/list > made/app' },
             inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['made/**'] }, cache: true } } }`,
      )
    await adder()
    await Bun.write(at('.gitignore'), '.vx/cache/\n.late\nmade\n')
    await lib('git checkout -q -- out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.late'), '')
    expect(build()).toContain('out/list was put back by git while it ran')
    await rm(at('.late'))
    build()
    expect((await Bun.file(at('made/app')).text()).trim()).toBe('b')
    // As the generator left it, what is built on it is saved.
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)
