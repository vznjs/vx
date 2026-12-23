// A committed output's command starts each run from git's version, or from
// the user's edit it first ran over. What a user saves in one, and what a task
// before it laid there, is never written over.

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git, gitInit } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
const HIT = /build[^\n]*(up-to-date|restored)/

let root: string
const at = (rel: string) => path.join(root, rel)
const build = (...args: string[]) => vxSync(root, ['run', 'build', ...args]).text

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-'))
  await Bun.write(at('package.json'), '{"name":"r","private":true}')
  await Bun.write(at('.gitignore'), '.vx/cache/\n.t*\n')
  gitInit(root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** `out/list` holds `base` and is committed; `build` adds `src/a.txt` to it, whatever `more` says. */
async function adder(more = '', command = 'cat src/a.txt >> out/list'): Promise<void> {
  await Bun.write(
    at('vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: '${command}' ${more} },
       inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
  )
  await Bun.write(at('src/a.txt'), 'a\n')
  await Bun.write(at('out/list'), 'base\n')
  await Bun.write(at('out/page'), 'page\n')
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'adder')
}
const list = async () => (await readFile(at('out/list'), 'utf8')).trim().split('\n').join(' ')

for (const autocrlf of ['input', 'true'])
  it(
    `a command that adds to a committed file adds once under core.autocrlf ${autocrlf}`,
    async () => {
      git(root, 'config', 'core.autocrlf', autocrlf)
      git(root, 'config', 'core.safecrlf', 'false')
      await adder()
      build()
      expect(build()).toMatch(HIT)
      for (const v of ['b', 'c', 'a']) {
        await Bun.write(at('src/a.txt'), `${v}\n`)
        build()
        expect((await list()).replaceAll('\r', '')).toBe(`base ${v}`)
      }
    },
    TIMEOUT,
  )

it(
  'text saved in a committed output while its task waits is there after the next run',
  async () => {
    await adder('', 'echo made > out/list')
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: 'echo more >> out/page', }, cache: false },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt > out/list' },
           inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    build()
    const typed = await readFile(at('out/page'), 'utf8')
    expect(typed).toBe('page\nmore\n')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\nmore\nmore\n')
  },
  TIMEOUT,
)

it(
  'text saved in a committed output its task leaves alone is kept when saved while the command runs',
  async () => {
    // The command stands in for the user: it writes the page once.
    await adder('', 'cat src/a.txt > out/list; if [ -f .type ]; then echo typed >> out/page; fi')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    await rm(at('.type'))
    await Bun.write(at('src/a.txt'), 'c\n')
    const said = build()
    expect(said).toContain('.vx/cache/committed/replaced/out/page')
    expect(await readFile(at('.vx/cache/committed/replaced/out/page'), 'utf8')).toBe(
      'page\ntyped\n',
    )
    await Bun.write(at('src/a.txt'), 'd\n')
    expect(build()).not.toContain('replaced')
  },
  TIMEOUT,
)

const retried = `if [ ! -f .tried ]; then touch .tried; echo typed >> out/page; exit 1; fi; cat src/a.txt > out/list`
it(
  'an edit made while a failed attempt ran is kept by the retry: beside, or in place where the last pass left the file alone',
  async () => {
    await adder(', retries: 1', retried)
    const said = build()
    expect(said).toContain('.vx/cache/committed/replaced/out/page')
    expect(await readFile(at('.vx/cache/committed/replaced/out/page'), 'utf8')).toBe(
      'page\ntyped\n',
    )
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\n')
    await rm(at('.tried'))
    await Bun.write(at('src/a.txt'), 'b\n')
    expect(build()).toContain('out/page was changed while an attempt that failed ran')
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\ntyped\n')
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\ntyped\n')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a committed link a build points elsewhere is built once an edit',
  async () => {
    await adder('', 'ln -sfn $(cat src/a.txt)$(date +%N) out/link')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'link')
    build()
    expect(build()).toMatch(HIT)
    await Bun.write(at('src/a.txt'), 'b\n')
    expect(build()).not.toMatch(HIT)
    expect(build()).toMatch(HIT)
    await Bun.write(at('src/a.txt'), 'a\n')
    expect(build()).toMatch(HIT)
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a task judged by file times builds an edit made before it, not git’s version of its output',
  async () => {
    await adder('', '[ out/list -nt src/a.txt ] || cp src/a.txt out/list')
    for (const v of ['b', 'c', 'd']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build()
      expect(await list()).toBe(v)
    }
    // Laid back and left alone, it is as old as a zip takes.
    expect((await stat(at('out/list'))).mtime.getUTCFullYear()).toBeGreaterThanOrEqual(1980)
  },
  TIMEOUT,
)

for (const second of ['cat src/s > out/stamp', 'cat src/s >> out/list'])
  it(
    `a second task over the same folder (${second}) keeps what the first made`,
    async () => {
      await Bun.write(at('src/s'), 's\n')
      await adder()
      await Bun.write(
        at('.vx/workspace.mjs'),
        `export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }`,
      )
      const out = `outputs: { files: ['out/**'] }, cache: true`
      await Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: {
           first: { exec: { command: 'cat src/a.txt >> out/list' }, inputs: { files: ['src/a.txt'] }, ${out} },
           build: { dependsOn: ['first'], exec: { command: '${second}' }, inputs: { files: ['src/s'] }, ${out} } } }`,
      )
      expect(vxSync(root, ['lock']).code).toBe(0)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'two')
      const tail = second.includes('list') ? ' s' : ''
      for (const v of ['a', 'b', 'a']) {
        await Bun.write(at('src/a.txt'), `${v}\n`)
        for (let i = 0; i < 3; i++) {
          build()
          expect(await list()).toBe(`base ${v}${tail}`)
        }
      }
    },
    TIMEOUT,
  )
