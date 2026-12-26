// A committed output, or one a tool keeps, while something else happens to it:
// text unstaged under the command, a retry, a folder deleted between two runs.

import { appendFile, mkdir, readFile, rm } from 'node:fs/promises'
import * as fs from 'node:fs'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { expect, it, spyOn } from 'bun:test'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { layWhere, lstatOrAbsent, replaceSeen } from '../src/util/index.js'
import type { Logger } from '../src/report/index.js'
import { at, freshEach, HIT, root, TIMEOUT } from './helpers/committed-adder.js'
import { workspaceWith, writeLocalWorkspace } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { BIN, vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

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
  'text unstaged while the command ran starts the next one',
  async () => {
    await setUp(
      `{ exec: { command: 'cat src/a >> out/page; [ ! -e .t ] || { rm .t; git restore --staged .; }' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }`,
      { 'src/a': 'a\n', 'out/page': 'old text\n' },
    )
    build()
    await Bun.write(at('out/page'), 'new text\n')
    git(root, 'add', '-A')
    build()
    build()
    for (const next of ['b\n', 'c\n']) {
      await Bun.write(at('src/a'), next)
      await Bun.write(at('.t'), '')
      build()
      expect(await text('out/page')).toBe(`new text\n${next}`)
    }
  },
  TIMEOUT,
)

it(
  'a second try of an uncached task that keeps its outputs starts from the committed file',
  async () => {
    await setUp(
      `{ exec: { command: 'echo one >> out/list; [ -e .t ] || { touch .t; exit 1; }', retries: 1 },
         outputs: { files: ['out/**'], clean: false } }`,
      { 'out/list': 'head\n' },
    )
    build()
    expect(await text('out/list')).toBe('head\none\n')
  },
  TIMEOUT,
)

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
  'a second try starts from the committed folder a failed one made a file of',
  async () => {
    await setUp(
      `{ exec: { command: '[ -e .t ] || { touch .t; rm -rf out/sub; echo x > out/sub; exit 1; }; cat src/a >> out/sub/list', retries: 1 },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'], clean: false }, cache: true }`,
      { 'src/a': 'a\n', 'out/sub/list': 'head\n' },
    )
    build()
    expect(await text('out/sub/list')).toBe('head\na\n')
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
  'text saved in a page while the first of two tasks ran is kept with a word after a stash and pop',
  async () => {
    const line = (word: string): string =>
      `grep -v ^${word} docs/list > .t; echo ${word} >> .t; cat .t > docs/list; rm .t`
    await setUp(
      `{ dependsOn: ['docs'], exec: { command: '${line('TOC')}' },
         inputs: { files: ['src/b'] }, outputs: { files: ['docs/**'] } },
       docs: { exec: { command: '[ ! -e .tgo ] || { rm .tgo; echo mine > docs/page; }; ${line('GEN')}' },
         inputs: { files: ['src/a'] }, outputs: { files: ['docs/**'] }, cache: true }`,
      { 'src/a': 'a\n', 'src/b': 'b\n', 'docs/list': 'one\nGEN\nTOC\n', 'docs/page': 'page\n' },
    )
    await Bun.write(
      at('.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    git(root, 'commit', '-q', '-a', '-m', 'rules')
    await Bun.write(at('src/a'), 'a2\n')
    await Bun.write(at('.tgo'), '')
    build()
    build()
    git(root, 'stash', '-q')
    git(root, 'stash', 'pop', '-q')
    build()
    await Bun.write(at('docs/list'), 'two\nGEN\nTOC\n')
    expect(build()).toContain('what it held is kept')
    expect(await text('.vx/cache/committed/replaced/docs/page')).toBe('mine\n')
  },
  TIMEOUT,
)

it(
  'text saved in a page during a build is named by the next one, also where that fails once',
  async () => {
    await setUp(
      `{ exec: { command: '[ ! -e .tsave ] || { rm .tsave; echo mine > docs/guide; }; [ ! -e .tfail ] || { rm .tfail; exit 1; }; cat src/a > docs/api', retries: 1 },
         inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] }, cache: true }`,
      { 'src/a': 'a\n', 'docs/api': 'a\n', 'docs/guide': 'guide\n' },
    )
    for (const f of ['.tsave', '.tfail']) {
      await Bun.write(at('src/a'), `${f}\n`)
      await Bun.write(at(f), '')
      if (f === '.tsave') build()
      else expect(build()).toContain('what it held is kept')
    }
    expect(await text('.vx/cache/committed/replaced/docs/guide')).toBe('mine\n')
  },
  TIMEOUT,
)

it(
  'text unstaged while the first of two tasks ran starts the next build of both',
  async () => {
    await setUp(
      `{ dependsOn: ['gen'], exec: { command: 'echo end >> out/page' }, inputs: { files: ['src/**'] },
         outputs: { files: ['out/**'] }, cache: true },
       gen: { exec: { command: 'cat src/a >> out/page; [ ! -e .t ] || { rm .t; git restore --staged .; }' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`,
      { 'src/a': 'a\n', 'out/page': 'old text\n' },
    )
    await Bun.write(
      at('.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    git(root, 'commit', '-q', '-a', '-m', 'rules')
    build()
    await Bun.write(at('out/page'), 'new text\n')
    git(root, 'add', '-A')
    build()
    for (const next of ['b\n', 'c\n']) {
      await Bun.write(at('src/a'), next)
      await Bun.write(at('.t'), '')
      build()
      expect(await text('out/page')).toBe(`new text\n${next}end\n`)
    }
  },
  TIMEOUT,
)

it(
  'a page saved by hand while the first of two tasks ran stays in the runs after it',
  async () => {
    const outputs = `outputs: { files: ['out/**'], clean: false }, cache: true`
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'rm -f out/*.md; cat src/a > out/a.md; [ ! -e .t ] || { rm .t; echo typed > out/hand; }' },
           inputs: { files: ['src/**'] }, ${outputs} },
         build: { dependsOn: ['gen'], exec: { command: 'cat out/a.md > out/index.md' },
           inputs: { files: ['package.json'] }, ${outputs} } } }`,
    )
    for (const f of ['src/a', 'out/a.md', 'out/index.md']) await Bun.write(at(f), 'a\n')
    await Bun.write(at('out/hand'), 'mine\n')
    await writeLocalWorkspace(root)
    await Bun.write(
      at('.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two tasks')
    build()
    await Bun.write(at('src/a'), 'b\n')
    await Bun.write(at('.t'), '')
    build()
    for (let n = 0; n < 2; n++) {
      build()
      expect(await text('out/hand')).toBe('typed\n')
      expect(await text('out/index.md')).toBe('b\n')
    }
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

it.each([
  ['starts', popInBuild],
  [
    'runs its command',
    async () => {
      await Bun.write(at('.tpop'), '')
      build()
    },
  ],
])(
  'text saved in a page during a first build is named after a stash popped as the next one %s',
  async (_, pop) => {
    await setUpPage()
    await appendFile(at('out/page'), 'mine\n')
    await Bun.write(at('.t'), '')
    await buildOf('b')
    stashPage()
    await pop()
    expect(await text('out/page')).toBe('page\nmine\ntyped\n')
    expect(await buildOf('c')).toContain('.vx/cache/committed/replaced/out/page')
    expect(await text('.vx/cache/committed/replaced/out/page')).toBe('page\nmine\ntyped\n')
  },
  TIMEOUT,
)

it(
  "text saved after a stash popped over the command's own lines is named",
  async () => {
    await setUpPage()
    await appendFile(at('out/page'), 'mine\n')
    await Bun.write(at('.gen'), '')
    for (const src of ['b', 'c', 'd']) await buildOf(src)
    await rm(at('.gen'))
    stashPage()
    await popInBuild()
    await Bun.write(at('.t'), '')
    await buildOf('e')
    expect(await buildOf('f')).toContain('.vx/cache/committed/replaced/out/page')
    expect(await text('.vx/cache/committed/replaced/out/page')).toContain('typed')
  },
  TIMEOUT,
)

it(
  'a command adds its line to a page once after a stash popped as a build starts',
  async () => {
    await setUpPage()
    await appendFile(at('out/page'), 'mine\n')
    await Bun.write(at('.gen'), '')
    await buildOf('b')
    await rm(at('.gen'))
    stashPage()
    await popInBuild()
    await Bun.write(at('.gen'), '')
    expect(await buildOf('c')).not.toContain('is kept')
    expect(await text('out/page')).toBe('page\nmine\ngen\n')
  },
  TIMEOUT,
)

// It was looked at, then renamed over: a line saved in between was in no file and no copy.
it.each([
  ["git's version", false],
  ['the text it started from', true],
])(
  'a line saved as a rebuild lays %s of a committed page is kept',
  async (_, edited) => {
    await setUp(
      `{ cache: true, exec: { command: 'cat src/a >> out/page' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }`,
      { 'src/a': 'a\n', 'out/page': 'old text\n' },
    )
    if (edited) await appendFile(at('out/page'), 'typed\n')
    const go = async (): Promise<void> =>
      expect((await run({ cwd: root, tasks: ['build'], log: nullLogger })).ok).toBe(true)
    await go()
    await Bun.write(at('src/a'), 'b\n')
    const real = fs.lutimesSync
    let saves = 0
    // The last step before the page is laid.
    const spy = spyOn(fs, 'lutimesSync').mockImplementation((f, a, m) => {
      real(f, a, m)
      if (String(f).startsWith(at('out/page.vx-')) && saves++ === 0)
        fs.appendFileSync(at('out/page'), 'by hand\n')
    })
    try {
      await go()
    } finally {
      spy.mockRestore()
    }
    expect(saves).toBeGreaterThan(0)
    expect(await text('out/page')).toContain('by hand\n')
    // Its result holds that line: no entry of this source.
    const r = await run({ cwd: root, tasks: ['build'], log: nullLogger })
    expect(r.outcomes[0]?.status).toBe('success')
    expect(await text('out/page')).toContain('by hand\n')
  },
  TIMEOUT,
)

it('a file is replaced only while it is the one last looked at', async () => {
  const [page, temp] = [at('page'), at('temp')]
  const put = async (seen: string | undefined, now: string | undefined): Promise<unknown[]> => {
    await rm(page, { force: true })
    if (seen !== undefined) await Bun.write(page, seen)
    const was = lstatOrAbsent(page)
    if (now === undefined) await rm(page, { force: true })
    else if (now !== seen) await Bun.write(page, now)
    await Bun.write(temp, 'laid')
    const laid = replaceSeen(temp, page, was)
    return [laid, existsSync(page) ? readFileSync(page, 'utf8') : undefined, existsSync(temp)]
  }
  expect(await put('old', 'old')).toEqual([true, 'laid', false])
  expect(await put('old', 'by hand')).toEqual([false, 'by hand', false])
  expect(await put('old', undefined)).toEqual([false, undefined, false])
  expect(await put(undefined, undefined)).toEqual([true, 'laid', false])
  expect(await put(undefined, 'by hand')).toEqual([false, 'by hand', false])
  // Written over and over by something that is no user: laid all the same.
  let n = 0
  layWhere(
    page,
    () => true,
    (was) => {
      fs.writeFileSync(page, `busy ${String(n++)}`)
      fs.writeFileSync(temp, 'laid')
      return replaceSeen(temp, page, was)
    },
  )
  expect([n, readFileSync(page, 'utf8'), existsSync(temp)]).toEqual([4, 'laid', false])
})

it(
  'a line saved between the copy of a page and its start laid after a kill is kept',
  async () => {
    await setUp(
      `{ exec: { command: 'cat src/a > out/list; [ ! -e .thang ] || { touch .tup; exec sleep 30; }' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`,
      { 'src/a': 'a\n', 'out/list': 'a\n', 'out/page': 'page\n' },
    )
    vxSync(root, ['lock'], { bin: BIN })
    await Bun.write(at('.thang'), '')
    const vx = Bun.spawn([process.execPath, BIN, 'run', 'build'], {
      cwd: root,
      env: { ...process.env, HOME: at('.thome') },
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    while (!existsSync(at('.tup'))) await Bun.sleep(5)
    vx.kill('SIGKILL')
    await vx.exited
    await rm(at('.thang'))
    await appendFile(at('out/page'), 'one\n')
    const copies = at('.vx/cache/committed/replaced/out')
    // Private: what the guard asks right after it made its copies.
    const guard = OutputGuard.prototype as unknown as { wipedNow(): unknown }
    const { wipedNow } = guard
    const spy = spyOn(guard, 'wipedNow').mockImplementation(function (this: OutputGuard) {
      if (existsSync(copies)) fs.appendFileSync(at('out/page'), 'two\n')
      return wipedNow.call(this)
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    const texts = readdirSync(copies).map((f) => readFileSync(`${copies}/${f}`, 'utf8'))
    expect(texts).toContain('page\none\ntwo\n')
  },
  TIMEOUT,
)
