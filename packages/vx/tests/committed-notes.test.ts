// A committed output is keyed by what git holds while a stamp proves its
// bytes are the task's own. A run that saves nothing stamps nothing, so one
// failed build read its own write as a hand edit and never hit again.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
  await Bun.write(
    at('vx.config.mjs'),
    `export default { tasks: { build: {
       exec: { command: 'mkdir -p dist && od -An -N8 -tx8 /dev/urandom > dist/map && ! grep -q bad src/a.txt' },
       inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
  )
  await Bun.write(at('src/a.txt'), 'a')
  await Bun.write(at('dist/map'), 'committed')
  await Bun.write(at('.gitignore'), '.vx/cache/\n')
  gitInit(root)
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'initial')
  build()
  expect(build()).toMatch(HIT)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const unsaved: [string, () => Promise<void>][] = [
  [
    'a failed build',
    async () => {
      await Bun.write(at('src/a.txt'), 'bad')
      expect(build()).toMatch(/failed/)
      await Bun.write(at('src/a.txt'), 'b')
    },
  ],
  ['a --no-cache build', async () => void build('--no-cache')],
  ['its output folder removed', () => rm(at('dist'), { recursive: true })],
]

for (const [what, leave] of unsaved)
  it(
    `hits again by the second run after ${what}`,
    async () => {
      await leave()
      build()
      expect(build()).toMatch(HIT)
      expect(build()).toMatch(HIT)
    },
    TIMEOUT,
  )

it(
  'a hand edit after a failed build still moves the key',
  async () => {
    await Bun.write(at('src/a.txt'), 'bad')
    build()
    await Bun.write(at('src/a.txt'), 'a')
    await Bun.write(at('dist/map'), 'by hand')
    expect(build('--dry')).not.toMatch(HIT)
    expect(await readFile(at('dist/map'), 'utf8')).toBe('by hand')
    expect(build()).not.toMatch(HIT)
  },
  TIMEOUT,
)
