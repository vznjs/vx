// The second half of committed-git-during.test.ts, in a file of its own for its time.

import {
  cpSync,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { writeBlobsTo } from '../src/cache/git-inputs.js'
import { identityOf } from '../src/orchestrator/committed-notes.js'
import type { Logger } from '../src/report/index.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

const nullLogger: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

freshEach()

it(
  'a committed page nothing builds stays deleted beside a build that keeps its outputs',
  async () => {
    await adder('', 'cp src/a.txt out/list', ', clean: false')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    await rm(at('out/page'))
    for (const text of [undefined, undefined, 'c\n']) {
      if (text !== undefined) await Bun.write(at('src/a.txt'), text)
      build()
      expect(readdirSync(at('out'))).toEqual(['list'])
    }
  },
  TIMEOUT,
)

it.each(['', ', clean: false'])(
  'a build that turns a committed folder into a file is cached%s',
  async (kept) => {
    await adder('', 'rm -rf out; mkdir out; cp src/a.txt out/pages', kept)
    await rm(at('out/page'))
    await Bun.write(at('out/pages/old'), 'old\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'a folder')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    build()
    expect(build()).toMatch(HIT)
    expect(await readFile(at('out/pages'), 'utf8')).toBe('b\n')
  },
  TIMEOUT,
)

it(
  'a cached formatter over the committed files of a generator that declares nothing is a hit once built',
  async () => {
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cp schema out/api' }, inputs: { files: ['schema'] } },
         fmt: { exec: { command: 'sed -i.t s/^/fmt-/ out/api; rm out/api.t; echo x >> .tran' }, dependsOn: ['gen'], inputs: { files: ['rules'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('schema'), 'a\n')
    await Bun.write(at('rules'), 'r\n')
    await Bun.write(at('out/api'), 'fmt-a\n')
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'formatted')
    const fmt = async (): Promise<[string, string]> => {
      const said = vxSync(root, ['run', 'fmt']).text
      expect(await readFile(at('out/api'), 'utf8')).toBe('fmt-a\n')
      return [await readFile(at('.tran'), 'utf8'), said]
    }
    expect((await fmt())[1]).not.toContain('not saved')
    expect((await fmt())[0]).toBe('x\n')
    // As a fresh checkout has it.
    await rm(at('out/api'))
    git(root, 'checkout', '-q', '.')
    expect((await fmt())[0]).toBe('x\n')
  },
  TIMEOUT,
)

// The task failed as an internal error before its command began.
it('a committed output folder removed while git is asked for its files is made again', async () => {
  await adder()
  const clean = (): void => rmSync(at('out'), { recursive: true, force: true })
  const oid = git(root, 'rev-parse', 'HEAD:out/page').trim()
  class Cleaned extends Map<string, string> {
    override *[Symbol.iterator](): MapIterator<[string, string]> {
      yield* super[Symbol.iterator]()
      clean()
    }
  }
  writeBlobsTo(new Cleaned([[at('out/page'), `100644:${oid}`]]), (abs) => {
    clean()
    return abs
  })
  expect(readFileSync(at('out/page'), 'utf8')).toBe('page\n')
})

it(
  "a committed output git wrote after vx looked, laid before the task's dependency is over, is a hit",
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
        check: { exec: { command: 'sleep 0.3; cat src/a.txt' }, inputs: { files: ['src/**'] },
          outputs: { files: [] }, cache: true },
        build: { dependsOn: ['check'], exec: { command: 'cat src/a.txt > out/list' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/list'] }, cache: true },
      } }\n`,
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'one')
    build()
    git(root, 'checkout', '-q', '-b', 'other')
    await Bun.write(at('src/a.txt'), 'two\n')
    build()
    git(root, 'commit', '-q', '-a', '-m', 'two')
    git(root, 'checkout', '-q', '-')
    // The disk's clock ahead of vx's, as in a container on a laptop.
    const now = Date.now
    const behind = spyOn(Date, 'now').mockImplementation(() => now() - 60_000)
    try {
      const { outcomes } = await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
    } finally {
      behind.mockRestore()
    }
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'a task built on an uncached one that keeps its committed folder is saved',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
        gen: { exec: { command: 'cat src/a.txt > out/.t; cat out/.t > out/list; rm out/.t' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/**'], clean: false } },
        build: { dependsOn: ['gen'], exec: { command: 'mkdir -p .tdist; cat out/list > .tdist/o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['.tdist/**'] }, cache: true },
      } }\n`,
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    const said = build()
    expect(said).not.toContain('was changed while it ran')
    expect(said).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'text saved in a page while a build of it failed is there after the next builds',
  async () => {
    const gen = 'grep -v ^GEN out/list > .tl; echo GEN $(cat src/a.txt) >> .tl; cat .tl > out/list'
    await adder(
      '',
      `[ ! -e .tf ] || { rm .tf; echo mine > out/page; exit 1; }; ${gen}`,
      ', clean: false',
    )
    await Bun.write(at('out/list'), 'typed\nGEN a\n')
    build()
    git(root, 'add', '-A')
    await Bun.write(at('.tf'), '')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    for (let i = 0; i < 3; i++) {
      build()
      expect(await readFile(at('out/page'), 'utf8')).toBe('mine\n')
    }
  },
  TIMEOUT,
)

// Each remakes the file with git's own bytes; `sleep`: the kernel dates files by ticks.
for (const [what, command] of [
  ['its command stages', 'rm out/list; echo base > out/list; sleep 0.05; git add out'],
  [
    'made while another git command held the index lock',
    'cp .git/index .git/index.lock; sleep 0.05; rm out/list; echo base > out/list; sleep 0.05; mv .git/index.lock .git/index; sleep 0.5; git status >/dev/null',
  ],
] as const)
  // Only Linux tells vx each time git writes its index.
  it.skipIf(process.platform !== 'linux')(
    `a committed output ${what} is saved the first time`,
    async () => {
      await adder('', command)
      expect(build()).not.toContain('not saved')
      expect(build()).toMatch(HIT)
    },
    TIMEOUT,
  )

it(
  'a page taken from another branch right after the command wrote it is not saved',
  async () => {
    // The command stands in for the user who runs git before it ends.
    await adder(
      '',
      'cat src/a.txt > .t1; mv .t1 out/list; sleep 0.1; if [ -f .tgit ]; then rm .tgit; git checkout -q other -- out/list; fi',
    )
    git(root, 'branch', 'other')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('not saved')
    expect(await list()).toBe('base')
    build()
    expect(await list()).toBe('b')
  },
  TIMEOUT,
)

it(
  'a page git puts back while an uncached task that keeps its folder runs is in no entry above it',
  async () => {
    // The command of `gen` stands in for the user who runs git before it ends.
    const mine = `inputs: { files: ['src/a.txt'] }, outputs: { files: ['out/**'], clean: false }`
    await writeLocalWorkspace(root)
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cat src/a.txt > out/list; sleep 0.1; if [ -f .tgit ]; then rm .tgit; git checkout -q -- out; fi' }, ${mine} },
         build: { dependsOn: ['gen'], exec: { command: 'mkdir -p app; cat out/list > app/list' },
           inputs: { files: ['src/b.txt'] }, outputs: { files: ['app/**'] }, cache: true } } }`,
    )
    for (const [f, text] of [
      ['src/a.txt', 'b'],
      ['src/b.txt', 'b'],
      ['out/list', 'a'],
    ] as const)
      await Bun.write(at(f), `${text}\n`)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('nothing built on it is saved')
    build()
    expect(await readFile(at('app/list'), 'utf8')).toBe('b\n')
  },
  TIMEOUT,
)

it(
  'text taken from another branch as the first of two tasks in a page ends stays',
  async () => {
    // Each task keeps the hand-written line and writes its own. The first one's
    // command stands in for the user who runs git before it ends.
    const line = (name: string, more = '') =>
      `cat out/list > .t1; grep -v ^${name} .t1 > out/list; echo ${name} $(cat src/${name}) >> out/list${more}`
    const outputs = `outputs: { files: ['out/**'] }, cache: true`
    const took = '; sleep 0.1; if [ -f .tgit ]; then rm .tgit; git checkout -q other -- out; fi'
    await writeLocalWorkspace(root)
    await Bun.write(
      at('.vx/workspace.ts'),
      'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }\n',
    )
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: '${line('gen', took)}' }, inputs: { files: ['src/gen'] }, ${outputs} },
         build: { dependsOn: ['gen'], exec: { command: '${line('toc')}' }, inputs: { files: ['src/toc'] }, ${outputs} } } }`,
    )
    await Bun.write(at('src/gen'), 'a\n')
    await Bun.write(at('src/toc'), 'a\n')
    await Bun.write(at('out/list'), 'theirs\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'theirs')
    git(root, 'branch', 'other')
    await Bun.write(at('out/list'), 'mine\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'mine')
    build()
    await Bun.write(at('src/gen'), 'b\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('not saved')
    for (const _ of [1, 2]) {
      build()
      expect(await list()).toBe('theirs gen b toc a')
    }
  },
  TIMEOUT,
)

it(
  'a page the command writes while `git add` holds the index lock is saved',
  async () => {
    await adder(
      '',
      `if [ -f .tgit ]; then rm .tgit; git add -A & while [ ! -e .git/index.lock ]; do sleep 0.01; done; cat src/a.txt > .t1; mv .t1 out/list; wait; else cat src/a.txt > out/list; fi`,
    )
    // Git reads it for a second, before it comes to `out`.
    git(root, 'config', 'filter.slow.clean', 'sleep 1; cat')
    await Bun.write(at('.gitattributes'), 'aslow filter=slow\n')
    await Bun.write(at('aslow'), 'old\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'slow')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    await Bun.write(at('src/a.txt'), 'c\n')
    await Bun.write(at('aslow'), 'new\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).not.toContain('not saved')
    expect(await list()).toBe('c')
  },
  TIMEOUT,
)

it.each([
  ['beside it', false, undefined],
  ['with its deleted folder', true, undefined],
  // Its change time is the laid page's, to the millisecond.
  ['in the same millisecond', true, 'ctime' as const],
  // Its date and length are: only its change time tells the two apart.
  ['with its date', true, 'mtime' as const],
])(
  'a page saved while a hit is laid %s stays, also in the next run',
  async (_, gone, same) => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'mkdir -p made; cat src/a.txt > made/x; cat src/a.txt > out/list' },
         inputs: { files: ['src/**'] }, outputs: { files: ['made/**', 'out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('.gitignore'), '.vx/cache/\nmade/\n')
    await Bun.write(at('out/guide'), 'guide\n')
    vxSync(root, ['lock'])
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'guide')
    const a = await Bun.file(at('src/a.txt')).text()
    await Bun.write(at('src/a.txt'), 'bb\n')
    build()
    await Bun.write(at('src/a.txt'), a)
    build()
    await Bun.write(at('src/a.txt'), 'bb\n')
    if (gone) await rm(at('out'), { recursive: true })
    const { restoreOutputs } = Cache.prototype
    const spy = spyOn(Cache.prototype, 'restoreOutputs').mockImplementation(async function (
      this: Cache,
      ...args
    ) {
      await restoreOutputs.apply(this, args)
      const { atime, mtime } = lstatSync(at('out/guide'))
      const save = () => {
        writeFileSync(at('out/guide'), 'typed\n')
        if (same === 'mtime') utimesSync(at('out/guide'), atime, mtime)
        return identityOf(lstatSync(at('out/guide')))
      }
      // Past the tick of a coarse clock, or in the millisecond the page is laid in.
      if (same !== 'ctime') await Bun.sleep(20)
      for (let tries = 0, laid = ''; save() !== laid && same === 'ctime' && tries < 1000; tries++) {
        writeFileSync(at('out/guide'), 'guide\n')
        utimesSync(at('out/guide'), atime, mtime)
        args[3]!.laid!(at('out/guide'))
        laid = identityOf(lstatSync(at('out/guide')))
      }
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    const guide = () => readFile(at('out/guide'), 'utf8')
    expect([await list(), await guide()]).toEqual(['bb', 'typed\n'])
    build()
    expect(await guide()).toBe('typed\n')
    await Bun.write(at('src/a.txt'), 'cc\n')
    build()
    expect(await guide()).toBe('typed\n')
  },
  TIMEOUT,
)

it.each([
  ['a pull removes stays gone', () => git(root, 'rm', '-qrf', 'out/old'), false],
  ['an `rm` takes away comes back', () => rmSync(at('out/old'), { recursive: true }), true],
  [
    'an `rm` takes away beside a commit still in its editor comes back',
    () => {
      cpSync(at('.git/index'), at('.git/index.lock'))
      rmSync(at('out/old'), { recursive: true })
    },
    true,
  ],
])(
  'while a hit is laid, a page %s',
  async (_, take, there) => {
    await adder('', 'cat src/a.txt > out/list; mkdir -p out/old; cp src/a.txt out/old/page')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    const a = await Bun.file(at('src/a.txt')).text()
    for (const text of ['bb\n', a, 'bb\n']) {
      await Bun.write(at('src/a.txt'), text)
      build()
    }
    await Bun.write(at('src/a.txt'), a)
    const { restoreOutputs } = Cache.prototype
    let laid = 0
    const spy = spyOn(Cache.prototype, 'restoreOutputs').mockImplementation(async function (
      this: Cache,
      ...args
    ) {
      laid++
      take()
      await restoreOutputs.apply(this, args)
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    expect([laid, await list(), existsSync(at('out/old/page'))]).toEqual([1, 'a', there])
  },
  TIMEOUT,
)
