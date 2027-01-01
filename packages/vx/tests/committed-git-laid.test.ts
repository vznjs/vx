// The second half of committed-git-during.test.ts, in a file of its own for its time.

import { cpSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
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
  ['an `rm` takes away comes back', () => rmSync(at('out/old'), { recursive: true })],
  [
    'an `rm` takes away beside a commit still in its editor comes back',
    () => {
      cpSync(at('.git/index'), at('.git/index.lock'))
      rmSync(at('out/old'), { recursive: true })
    },
  ],
])(
  'while a hit is laid, a page %s',
  async (_, take) => {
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
    expect([laid, await list(), existsSync(at('out/old/page'))]).toEqual([1, 'a', true])
  },
  TIMEOUT,
)
