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
