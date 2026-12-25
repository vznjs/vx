// A checkout writes hundreds of files and its index last, while builds end
// and wait for their saves: git's old files were saved as the new build. A
// `rm -rf packages/*/dist` then left apps saved that found no library.

import { existsSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { afterEach, expect, it, mock, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { GitFilesCache } from '../src/cache/git-inputs.js'
import { run } from '../src/index.js'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { vxSync } from './helpers/vx.js'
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

/** The build waits for `theirs` in `page`; git writes `zslow` after `out`, and takes two seconds over it. */
async function slowOther(page: string, after = ''): Promise<void> {
  // The pause: what the command wrote is no more taken for git's.
  await adder(
    '',
    `mkdir -p out; cat src/a.txt > out/list; if [ -f .tgit ]; then rm .tgit; sleep 0.2; touch .tup; until grep -qs theirs ${page}; do sleep 0.01; done; ${after} fi`,
  )
  await Bun.write(at('.gitattributes'), 'zslow filter=slow\n')
  await Bun.write(at('zslow'), 'ours\n')
}

function commit(message: string): void {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', message)
}

async function theirs(page: string): Promise<void> {
  await Bun.write(at(page), 'theirs\n')
  await Bun.write(at('zslow'), 'theirs\n')
  commit('theirs')
}

/** Whether a build is saved that ends while `git switch other` still writes. */
async function savedMeanwhile(stop = false): Promise<boolean> {
  await rm(at('.vx/cache'), { recursive: true, force: true })
  await Bun.write(at('.tgit'), '')
  const built = run({ cwd: root, tasks: ['build'], log: quiet, handleSignals: false })
  while (!existsSync(at('.tup'))) await Bun.sleep(5)
  const switched = Bun.spawn({
    cmd: ['git', '-c', 'filter.slow.smudge=sleep 2; cat', 'switch', '-q', 'other'],
    cwd: root,
  })
  if (stop) {
    await Bun.sleep(1000)
    switched.kill('SIGINT')
  }
  const r = await built
  expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
  expect((await switched.exited) === 0).toBe(!stop)
  return r.outcomes[0]!.cache?.saved === true
}

it.each([
  ['version of a page', 'out/list'],
  ['own page', 'out/theirs'],
])(
  "another branch's %s, laid by a switch that still goes on, is not saved",
  async (_, page) => {
    await slowOther(page)
    build()
    commit('built')
    git(root, 'switch', '-q', '-c', 'other')
    await theirs(page)
    git(root, 'switch', '-q', '-')
    expect(await savedMeanwhile()).toBe(false)
    git(root, 'switch', '-q', '-')
    build()
    expect(await list()).toBe('a')
    expect(existsSync(at('out/theirs'))).toBe(false)
  },
  TIMEOUT,
)

it(
  "another branch's page is not saved where this branch has no output in git",
  async () => {
    await slowOther('out/theirs')
    vxSync(root, ['lock'])
    git(root, 'rm', '-rq', 'out')
    commit('none built')
    git(root, 'switch', '-q', '-c', 'other')
    await theirs('out/theirs')
    git(root, 'switch', '-q', '-')
    expect(await savedMeanwhile()).toBe(false)
  },
  TIMEOUT,
)

it(
  "another branch's page is not saved when the switch is stopped before its end",
  async () => {
    // Its own page, alike, under git's lock too: that one is no answer for the other.
    await slowOther('out/theirs', 'cat src/a.txt > out/list;')
    build()
    commit('built')
    git(root, 'switch', '-q', '-c', 'other')
    await theirs('out/theirs')
    git(root, 'switch', '-q', '-')
    expect(await savedMeanwhile(true)).toBe(false)
  },
  TIMEOUT,
)

it(
  "another branch's page is not saved when git stores it by other bytes than it lays",
  async () => {
    await slowOther('out/theirs')
    await Bun.write(at('.gitattributes'), 'zslow filter=slow\nout/theirs text eol=crlf\n')
    build()
    commit('built')
    git(root, 'switch', '-q', '-c', 'other')
    await theirs('out/theirs')
    git(root, 'switch', '-q', '-')
    expect(await savedMeanwhile()).toBe(false)
  },
  TIMEOUT,
)

it(
  'a committed output vx restored, put back by git during the next build, is not saved',
  async () => {
    await adder(
      '',
      'mkdir -p out; cat src/a.txt > out/list; if [ -f .late ]; then unset GIT_DIR; git checkout -q -- out/list; fi',
    )
    git(root, 'rm', '-rq', 'out')
    git(root, 'commit', '-qm', 'none built')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await rm(at('out'), { recursive: true })
    expect(build()).toMatch(HIT)
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.late'), '')
    build('--dry')
    // git's listing does not vouch for a file vx restored a moment ago; how
    // long after depends on the second.
    spyOn(GitFilesCache.prototype, 'cleanAtListing').mockReturnValue(undefined)
    const r = await run({ cwd: root, tasks: ['build'], log: quiet, handleSignals: false })
    expect(r.outcomes.map((o) => [o.status, o.cache?.saved === true])).toEqual([['success', false]])
    mock.restore()
    await rm(at('.late'))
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
    await two()
    const own = OutputGuard.prototype.own
    spyOn(OutputGuard.prototype, 'own').mockImplementation(async function (this: OutputGuard, key) {
      ACTS['a clean removes']()
      return own.call(this, key)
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

it(
  'a lock a killed git left keeps no build out of the cache once it is old',
  async () => {
    const page = (n: number): string =>
      `t${n}: { exec: { command: 'head -n 1 src/a.txt > out/p${n}' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/p${n}'] }, cache: true }`
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: { ${page(1)}, ${page(2)},
         build: { dependsOn: ['t1', 't2'] } } }`,
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'a\nmore\n')
    await Bun.write(at('.git/index.lock'), '')
    await Bun.sleep(30)
    const begun = Date.now()
    expect(build()).toContain('put out/p1 back while it ran')
    spyOn(GitFilesCache.prototype, 'indexLocked').mockReturnValue({
      at: begun - 70_000,
      until: Number.POSITIVE_INFINITY,
    })
    const r = await run({ cwd: root, tasks: ['build'], log: quiet, handleSignals: false })
    expect(r.outcomes.filter((o) => o.cache?.saved === true).length).toBe(2)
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

it(
  'nothing is saved over an uncached generator whose page lost its edit while it waited',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: 'echo > .late; sleep 0.5' }, inputs: { files: ['src/**'] },
           outputs: { files: ['.late'] }, cache: false },
         lib: { dependsOn: ['slow'], cache: false,
           exec: { command: 'grep -v GEN out/list > .t; echo GEN >> .t; cat .t > out/list' },
           inputs: { files: ['src/**'] }, outputs: { files: ['out/list'] } },
         build: { dependsOn: ['lib'], exec: { command: 'mkdir -p made; cat out/list > made/app' },
           inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['made/**'] }, cache: true } } }`,
    )
    await Bun.write(at('.gitignore'), '.vx/cache/\n.late\n.t\nmade\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    const app = async () => (await Bun.file(at('made/app')).text()).trim()
    await Bun.write(at('out/list'), 'draft\nGEN\n')
    await rm(at('.late'))
    const running = run({ cwd: root, tasks: ['build'], log: quiet, handleSignals: false })
    while (!existsSync(at('.late'))) await Bun.sleep(5)
    git(root, 'checkout', '-q', '--', 'out/list')
    expect((await running).outcomes.some((o) => o.cache?.saved === true)).toBe(false)
    expect(await app()).toBe('base\nGEN')
    await Bun.write(at('out/list'), 'draft\nGEN\n')
    build()
    expect(await app()).toBe('draft\nGEN')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)
