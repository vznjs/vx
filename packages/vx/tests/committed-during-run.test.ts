// A committed output, or one a tool keeps, while something else happens to it:
// text unstaged under the command, a retry, a folder deleted between two runs.

import { appendFile, mkdir, readFile, rm } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { expect, it, spyOn } from 'bun:test'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import type { Logger } from '../src/report/index.js'
import { at, freshEach, HIT, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const nullLogger: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

freshEach()

async function setUp(task: string, files: Record<string, string>): Promise<void> {
  await Bun.write(at('vx.config.mjs'), `export default { tasks: { build: ${task} } }`)
  for (const [f, text] of Object.entries(files)) await Bun.write(at(f), text)
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'fixture')
}
const build = (code = 0): string => {
  const r = vxSync(root, ['run', 'build'])
  expect(r.code, r.text).toBe(code)
  return r.text
}
const text = (f: string): Promise<string> => readFile(at(f), 'utf8')

it(
  'an uncached task whose folder went beside its record starts from nothing',
  async () => {
    await setUp(
      `{ exec: { command: 'mkdir -p dist; touch .tinfo; for f in $(ls src); do cmp -s src/$f .t$f || { cp src/$f dist/$f; cp src/$f .t$f; }; done' },
         outputs: { files: ['dist/**', '.t*'], clean: false } }`,
      { 'src/p': 'p\n', 'src/q': 'q\n', '.gitignore': '.vx/cache/\n.t*\ndist\n' },
    )
    build()
    await rm(at('dist'), { recursive: true })
    await Bun.write(at('src/p'), 'p2\n')
    build()
    expect(readdirSync(at('dist')).toSorted()).toEqual(['p', 'q'])
  },
  TIMEOUT,
)

it(
  'a folder moved away and back while the command read it is no build of its key',
  async () => {
    await setUp(
      `{ exec: { command: '[ -e .t ] || { touch .t; mv src .tsrc; mv .tnew src; }; mkdir -p out; cp src/a out/a; [ ! -e .tsrc ] || { mv src .tnew; mv .tsrc src; }' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`,
      { 'src/a': 'a\n', '.gitignore': '.vx/cache/\n.t*\nout\n' },
    )
    await mkdir(at('.tnew'))
    await Bun.write(at('.tnew/a'), 'other\n')
    build()
    expect(build()).not.toMatch(HIT)
    expect(await text('out/a')).toBe('a\n')
    expect(existsSync(at('.tsrc'))).toBe(false)
  },
  TIMEOUT,
)

it(
  'a committed output that a task with no declared outputs writes again alike is saved',
  async () => {
    await setUp(
      `{ dependsOn: ['gen'], exec: { command: 'cat src/a > out/page' }, inputs: { files: ['src/**'] },
         outputs: { files: ['out/page'] }, cache: true },
       gen: { exec: { command: 'sleep 0.05; cp out/page .t; rm out/page; cp .t out/page' }, inputs: { files: ['src/**'] } }`,
      { 'src/a': 'a\n', 'out/page': 'old\n' },
    )
    build()
    await Bun.write(at('src/a'), 'b\n')
    expect(build()).not.toContain('not saved')
  },
  TIMEOUT,
)

/** A build during which, once its key is taken, a stash is popped. */
async function popInBuild(): Promise<void> {
  const { prepare } = OutputGuard.prototype
  const spy = spyOn(OutputGuard.prototype, 'prepare').mockImplementation(function (
    this: OutputGuard,
    ...args
  ) {
    git(root, 'stash', 'pop', '-q')
    return prepare.apply(this, args)
  })
  try {
    await run({ cwd: root, tasks: ['build'], log: nullLogger })
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
  }
}

/** `.gen` has the command add a line of its own to the page, `.t` stands in for the user, who types there. */
const setUpPage = () =>
  setUp(
    `{ exec: { command: '[ ! -e .tpop ] || { rm .tpop; git stash pop -q; }; cat src/a > out/list; [ ! -e .gen ] || echo gen >> out/page; [ ! -e .t ] || { rm .t; echo typed >> out/page; }' },
       inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`,
    { 'src/a': 'a\n', 'out/list': 'a\n', 'out/page': 'page\n' },
  )
const buildOf = async (src: string): Promise<string> => {
  await Bun.write(at('src/a'), `${src}\n`)
  return build()
}
/** Only the page is stashed: the source is committed, so the next build is no hit. */
const stashPage = (): void => {
  git(root, 'commit', '-q', '-m', 'source', 'src')
  git(root, 'stash', '-q')
}

it(
  'text saved in a page while a build ran stays after a stash popped as the next one starts',
  async () => {
    await setUpPage()
    build()
    await appendFile(at('out/page'), 'mine\n')
    build()
    await Bun.write(at('.t'), '')
    await buildOf('b')
    stashPage()
    await popInBuild()
    for (const src of ['c', 'd']) {
      expect(await text('out/page')).toBe('page\nmine\ntyped\n')
      await buildOf(src)
    }
    expect(await text('out/page')).toBe('page\nmine\ntyped\n')
  },
  TIMEOUT,
)
