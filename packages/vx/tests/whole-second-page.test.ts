// A disk that keeps whole seconds (ext3, HFS+, exFAT, a share from one) dates a
// save as it dated vx's own write earlier in that second. The notes on
// committed pages went by inode and ctime, so a line saved right after a build
// read as the task's, and the next build put the page back without it, with no
// copy. The stamps are simulated, as in `whole-second-stamps.test.ts`.

import * as fs from 'node:fs'
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { FoundOutputs } from '../src/orchestrator/found-outputs.js'
import { stampCommitted } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const quiet: Logger = {
  status: () => {},
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}
const realLstat = fs.lstatSync

let root: string
/** Only here: a source edited in the second a build starts is a case of its own. */
let docs: string
/** From here on every write is dated `second`: a slow machine's build ends in it too. */
let from: number
let second: number

async function sameSecond(): Promise<void> {
  // The kernel stamps up to a tick behind the clock.
  await Bun.sleep(20)
  from = Date.now() - 10
  second = Math.ceil(from / 1000) * 1000
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-second-page-' })
  docs = path.join(root, 'packages/p/docs/')
  from = Infinity
  const cut = (ms: number): number => (ms >= from ? second : ms)
  spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
    const st = realLstat(p, o as never) as fs.Stats | undefined
    if (st === undefined || !String(p).startsWith(docs)) return st
    return Object.assign(st, { ctimeMs: cut(st.ctimeMs), mtimeMs: cut(st.mtimeMs) })
  }) as typeof fs.lstatSync)
})
afterEach(() => {
  ;(fs.lstatSync as unknown as { mockRestore(): void }).mockRestore()
  rmSync(root, { recursive: true, force: true })
})

it.each([
  ['a build', false],
  ['a cached build', true],
])('a line saved in a committed page in the second %s ended in is kept', async (_, cache) => {
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: { build: { cache: ${cache}, exec: { command: 'echo api $(cat src/a) > docs/api.md' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] } } } }`,
    files: { 'src/a': '0\n', 'docs/guide.md': 'guide\n', 'docs/api.md': 'old\n' },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  const page = path.join(dir, 'docs/guide.md')
  const build = async (src: string): Promise<void> => {
    writeFileSync(path.join(dir, 'src/a'), src)
    expect((await run({ cwd: root, tasks: ['build'], log: quiet })).ok).toBe(true)
  }
  await sameSecond()
  appendFileSync(page, 'first line\n')
  await build('1\n')
  appendFileSync(page, 'second line\n')
  await build('2\n')
  expect(readFileSync(page, 'utf8')).toBe('guide\nfirst line\nsecond line\n')
})

it('a page edited in the second a build starts is no change since its key', async () => {
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: { build: { cache: true, exec: { command: 'echo api $(cat src/a) > docs/api.md' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] } } } }`,
    files: { 'src/a': '0\n', 'docs/guide.md': 'guide\n', 'docs/api.md': 'old\n' },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  const build = async (): Promise<string | undefined> =>
    (await run({ cwd: root, tasks: ['build'], log: quiet })).outcomes[0]?.status
  // Early in a second, for the key to be taken in it too.
  await Bun.sleep(1010 - (Date.now() % 1000))
  second = Math.floor(Date.now() / 1000) * 1000
  from = second
  appendFileSync(path.join(dir, 'docs/guide.md'), 'first line\n')
  expect(await build()).toBe('success')
  expect(await build()).toBe('cache-hit')
})

it("a generator's page written in the second a build is keyed is no change since its key", async () => {
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: {
      pre: { cache: true, exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/pre.md'] } },
      gen: { dependsOn: ['pre'], exec: { command: 'echo gen $(cat src/a) > docs/api.md' }, inputs: { files: ['src/**'] } },
      build: { cache: true, dependsOn: ['gen'], exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/api.md'] } } } }`,
    files: { 'src/a': '0\n', 'docs/api.md': 'old\n', 'docs/pre.md': 'old\n' },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  await Bun.sleep(1010 - (Date.now() % 1000))
  second = Math.floor(Date.now() / 1000) * 1000
  from = second
  for (const f of ['pre.md', 'api.md']) writeFileSync(path.join(dir, 'docs', f), 'edited\n')
  const said: string[] = []
  await run({ cwd: root, tasks: ['build'], log: { ...quiet, warn: (m) => void said.push(m) } })
  expect(said).toEqual([])
})

it('a file written in the second a retry put it back is a change, a link to it is none', async () => {
  const page = path.join(docs, 'page.md')
  const link = path.join(docs, 'latest.md')
  fs.mkdirSync(docs, { recursive: true })
  await sameSecond()
  writeFileSync(page, 'one\n')
  fs.symlinkSync('page.md', link)
  const found = new FoundOutputs(root)
  try {
    const before = stampCommitted([page, link], () => true)
    found.keep(before.keys())
    writeFileSync(page, 'two\n')
    expect(found.moved(before)).toEqual([page])
    const after = found.putBack(before)
    expect(readFileSync(page, 'utf8')).toBe('one\n')
    expect(found.moved(after)).toEqual([])
    writeFileSync(page, 'two\n')
    expect(found.moved(after)).toEqual([page])
  } finally {
    found.drop()
  }
})

// Saved in the very page the task wrote, once its bytes were judged the task's.
it('a line saved between the end of a command and the save of its entry is no part of it', async () => {
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: { build: { cache: true, exec: { command: 'echo api $(cat src/a) > docs/api.md' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] } } } }`,
    files: { 'src/a': '0\n', 'docs/api.md': 'old\n' },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  const page = path.join(dir, 'docs/api.md')
  await sameSecond()
  const real = OutputGuard.prototype.noteLeft
  const judged = spyOn(OutputGuard.prototype, 'noteLeft').mockImplementation(async function (
    this: OutputGuard,
    passed: boolean,
  ) {
    await real.call(this, passed)
    appendFileSync(page, 'by hand\n')
  })
  const said: string[] = []
  try {
    const log = {
      ...quiet,
      warn: (m: string) => void said.push(m),
      status: (m: string) => void said.push(m),
    }
    await run({ cwd: root, tasks: ['build'], log })
  } finally {
    judged.mockRestore()
  }
  expect(said.join('\n')).toContain('docs/api.md was changed after')
  expect(readFileSync(page, 'utf8')).toBe('api 0\nby hand\n')
})

// The second task's line has the length of its last one: within one second no stamp tells that it wrote.
it('a line saved as the first of two tasks writes their page leaves a copy', async () => {
  const task = (n: number, more: string): string =>
    `g${n}: { cache: true, ${more} exec: { command: 'if [ -e t${n} ]; then echo by hand >> docs/page.md; fi; grep -v "^GEN ${n}" docs/page.md > .new; echo "GEN ${n} $(cat src/a)" >> .new; cat .new > docs/page.md' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/page.md'] } }`
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: { ${task(1, '')}, ${task(2, "dependsOn: ['g1'],")} } }`,
    files: { 'src/a': '0\n', 'docs/page.md': 'top\n' },
  })
  writeFileSync(
    path.join(root, '.vx/workspace.ts'),
    'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }',
  )
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  const page = path.join(dir, 'docs/page.md')
  const build = async (src: string): Promise<void> => {
    writeFileSync(path.join(dir, 'src/a'), src)
    expect((await run({ cwd: root, tasks: ['g1', 'g2'], log: quiet })).ok).toBe(true)
  }
  await build('1\n')
  appendFileSync(page, 'first line\n')
  await sameSecond()
  await build('2\n')
  // Stands in for a person who saves while the first task runs.
  writeFileSync(path.join(dir, 't1'), '')
  await sameSecond()
  await build('3\n')
  rmSync(path.join(dir, 't1'))
  await build('4\n')
  const kept = path.join(root, '.vx/cache/committed/overwritten/packages/p/docs')
  const copies = fs.existsSync(kept) ? fs.readdirSync(kept) : []
  expect(copies.map((f) => readFileSync(path.join(kept, f), 'utf8')).join('')).toContain('by hand')
})

// In place and as long as what it replaces: only the bytes say the second task wrote it.
it('what a second task fills in within the second its page was written is in its entry', async () => {
  const task = (command: string, more: string): string =>
    `{ cache: true, ${more} exec: { command: '${command}' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/app.js'] } }`
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: {
      bundle: ${task('mkdir -p docs; echo v=X > docs/app.js', '')},
      stamp: ${task('echo v=1 1<> docs/app.js', "dependsOn: ['bundle'],")} } }`,
    files: { 'src/a': '0\n', '.gitignore': 'docs\n' },
  })
  writeFileSync(
    path.join(root, '.vx/workspace.ts'),
    'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }',
  )
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  await sameSecond()
  const build = async (): Promise<(string | undefined)[]> =>
    (await run({ cwd: root, tasks: ['stamp'], log: quiet })).outcomes.map((o) => o.status)
  await build()
  expect(readFileSync(path.join(docs, 'app.js'), 'utf8')).toBe('v=1\n')
  rmSync(docs, { recursive: true })
  expect(await build()).toEqual(['cache-hit', 'cache-hit'])
  expect(readFileSync(path.join(dir, 'docs/app.js'), 'utf8')).toBe('v=1\n')
})

it('a second task that only makes a page executable within its second has it in its entry', async () => {
  const task = (command: string, more: string): string =>
    `{ cache: true, ${more} exec: { command: '${command}' }, inputs: { files: ['src/**'] }, outputs: { files: ['docs/cli.js'] } }`
  await addProject(root, 'p', {
    config: `export default { tasks: {
      bundle: ${task('mkdir -p docs; echo cli > docs/cli.js; chmod 644 docs/cli.js', '')},
      stamp: ${task('chmod 755 docs/cli.js', "dependsOn: ['bundle'],")} } }`,
    files: { 'src/a': '0\n', '.gitignore': 'docs\n' },
  })
  writeFileSync(
    path.join(root, '.vx/workspace.ts'),
    'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }',
  )
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  await sameSecond()
  const build = async (): Promise<(string | undefined)[]> =>
    (await run({ cwd: root, tasks: ['stamp'], log: quiet })).outcomes.map((o) => o.status)
  await build()
  rmSync(docs, { recursive: true })
  expect(await build()).toEqual(['cache-hit', 'cache-hit'])
  expect(fs.statSync(path.join(docs, 'cli.js')).mode & 0o777).toBe(0o755)
})

it("a second task's page dated in the second the first one ended is not in the first one's entry", async () => {
  const dir = await addProject(root, 'p', {
    config: `export default { tasks: {
      lib: { cache: true, exec: { command: 'mkdir -p docs; [ -e docs/lib ] || echo > docs/lib' }, inputs: { files: ['src/lib'] }, outputs: { files: ['docs/**'], clean: false } },
      page: { cache: true, dependsOn: ['lib'], exec: { command: 'echo > docs/$(cat src/page)' }, inputs: { files: ['src/page'] }, outputs: { files: ['docs/**'] } } } }`,
    files: { 'src/lib': '0\n', 'src/page': 'old\n', '.gitignore': 'docs\n' },
  })
  writeFileSync(
    path.join(root, '.vx/workspace.ts'),
    'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }',
  )
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  await sameSecond()
  const build = async (cache: boolean): Promise<void> => {
    const { ok } = await run({
      cwd: root,
      tasks: ['page'],
      log: quiet,
      ...(cache ? {} : { cacheFlags: { noCache: true } }),
    })
    expect(ok).toBe(true)
  }
  await build(false)
  // The disk dates the first command's end in that second too.
  const notes = path.join(root, '.vx/cache/kept')
  for (const f of fs.readdirSync(notes).filter((n) => n.endsWith('.end')))
    writeFileSync(path.join(notes, f), `${second}\n`)
  await build(true)
  rmSync(docs, { recursive: true })
  writeFileSync(path.join(dir, 'src/page'), 'new\n')
  await build(true)
  expect(fs.readdirSync(docs).toSorted()).toEqual(['lib', 'new'])
})
