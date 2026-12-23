// What git does to a committed output around and during a run (a reset, a pull,
// a checkout, a filter), and what a user saves at its edges, stays right.

import { existsSync, lstatSync } from 'node:fs'
import { appendFile, chmod, readFile, rm } from 'node:fs/promises'
import { expect, it, spyOn } from 'bun:test'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { identityOf, noteAt, noteCommitted } from '../src/orchestrator/committed-notes.js'
import type { Logger } from '../src/report/index.js'
import { adder, at, build, freshEach, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

const nullLogger: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

freshEach()

for (const [what, stage, undo] of [
  ['git add', [['add', '-A']], ['reset', '-q']],
  ['a commit', [['commit', '-q', '-a', '-m', 'built']], ['reset', '-q', 'HEAD~1']],
] as const)
  it(
    `a command that adds to a committed file adds no line more once ${what} is undone`,
    async () => {
      await adder()
      await Bun.write(at('src/a.txt'), 'b\n')
      build()
      for (const args of stage) git(root, ...args)
      build()
      const built = await list()
      git(root, ...undo)
      build()
      expect(await list()).toBe(built)
      await Bun.write(at('src/a.txt'), 'c\n')
      build()
      expect(await list()).toBe('base b c')
    },
    TIMEOUT,
  )

for (const [what, attr] of [
  ['line ends', 'text eol=crlf'],
  ['a filter', 'filter=up'],
] as const)
  for (const step of ['staged', 'committed'] as const)
    it(
      `a command that adds to a committed file git stores through ${what} keeps the result ${step} since`,
      async () => {
        git(root, 'config', 'filter.up.clean', 'tr a-z A-Z')
        git(root, 'config', 'filter.up.smudge', 'tr A-Z a-z')
        await adder()
        await Bun.write(at('.gitattributes'), `out/list ${attr}\n`)
        git(root, 'add', '-A')
        git(root, 'commit', '-q', '-m', 'attributes')
        await rm(at('out/list'))
        git(root, 'checkout', '-q', 'out/list')
        build()
        git(root, 'add', '-A')
        if (step === 'committed') git(root, 'commit', '-q', '-m', 'built')
        build()
        await Bun.write(at('src/a.txt'), 'b\n')
        build()
        expect((await list()).replaceAll('\r', '')).toBe('base a b')
      },
      TIMEOUT,
    )

it(
  'text saved in a file its task wrote, once vx laid what the command starts from, is there after the next run',
  async () => {
    await adder('', 'cat src/a.txt >> out/list; cat src/a.txt >> out/page')
    // An edit of the user's, not committed, is what each build starts from.
    await Bun.write(at('out/list'), 'base\nmine\n')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    // The edit is laid first: the user saves while git gives the page's version.
    await Bun.write(
      at('.tbin/git'),
      `#!/bin/sh\ncase "$*" in *cat-file*--filters*) echo typed >> ${at('out/list')};; esac\nexec ${Bun.which('git')} "$@"\n`,
    )
    await chmod(at('.tbin/git'), 0o755)
    const said = vxSync(root, ['run', 'build'], {
      env: { PATH: `${at('.tbin')}:${process.env['PATH']}` },
    }).text
    expect(await list()).toBe('base mine typed b')
    expect(said).toContain("out/list was changed after the task's key was taken")
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await list()).toBe('base mine typed c')
  },
  TIMEOUT,
)

it(
  'text saved in a committed output its task left alone, just after the command, is there after the next run',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    // The user saves once vx has looked at what the command left.
    const { noteLeft } = OutputGuard.prototype
    const looked = spyOn(OutputGuard.prototype, 'noteLeft').mockImplementation(async function (
      this: OutputGuard,
      passed: boolean,
    ) {
      await noteLeft.call(this, passed)
      await appendFile(at('out/page'), 'typed\n')
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(looked).toHaveBeenCalledTimes(1)
    } finally {
      looked.mockRestore()
    }
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\ntyped\n')
  },
  TIMEOUT,
)

it('a committed output saved over since vx judged it gets no note', async () => {
  await adder()
  const abs = at('out/list')
  const st = lstatSync(abs)
  const note = (seen: string) => {
    noteCommitted(root, [{ abs, start: undefined, seen }], undefined)
    return noteAt(root, abs, st)
  }
  expect(note(identityOf(st))).toBeDefined()
  expect(note('1:1')).toBeUndefined()
})

for (const [what, change, held] of [
  ['changed', 'echo theirs > out/page', 'theirs\n'],
  ['added', 'echo theirs > out/new', 'page\n'],
  ['removed', 'rm out/page', undefined],
] as const)
  it(
    `a committed output a git pull ${what} while an attempt fails stays so, and the task is not retried`,
    async () => {
      // The first attempt stands in for the user who pulls, then fails.
      await adder(
        ', retries: 1',
        'cat src/a.txt >> out/list; if [ -f .tpull ]; then rm .tpull; git merge -q theirs; exit 1; fi',
      )
      git(root, 'checkout', '-q', '-b', 'theirs')
      await Bun.$`sh -c ${change}`.cwd(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'theirs')
      git(root, 'checkout', '-q', '-')
      await Bun.write(at('.tpull'), '')
      const said = build()
      expect(said).toContain('r#build is not retried: git changed out/')
      expect(existsSync(at('out/page')) ? await readFile(at('out/page'), 'utf8') : undefined).toBe(
        held,
      )
      expect(existsSync(at('out/new'))).toBe(what === 'added')
      build()
      expect(await list()).toBe('base a')
      expect(git(root, 'status', '--short', '-uno').trim()).toBe('M out/list')
    },
    TIMEOUT,
  )

it(
  'a command that stages its own output is retried',
  async () => {
    await adder(
      ', retries: 1',
      'cat src/a.txt >> out/list; git add out/list; if [ -f .tonce ]; then rm .tonce; exit 1; fi',
    )
    await Bun.write(at('.tonce'), '')
    const said = build()
    expect(said).toContain('retrying r#build (attempt 2/2)')
    expect(said).not.toContain('not retried')
  },
  TIMEOUT,
)
