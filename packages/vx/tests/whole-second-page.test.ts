// A disk that keeps whole seconds (ext3, HFS+, exFAT, a share from one) dates a
// save as it dated vx's own write earlier in that second. The notes on
// committed pages went by inode and ctime, so a line saved right after a build
// read as the task's, and the next build put the page back without it, with no
// copy. The stamps are simulated, as in `whole-second-stamps.test.ts`.

import * as fs from 'node:fs'
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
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
