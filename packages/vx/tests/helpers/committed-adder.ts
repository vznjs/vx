// A workspace whose one task adds to, or remakes, a committed output.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach } from 'bun:test'
import { writeLocalWorkspace } from './local-workspace.js'
import { git, gitInit } from './workspace.js'
import { vxSync } from './vx.js'

export const TIMEOUT = 60_000
export const HIT = /build[^\n]*(up-to-date|restored)/

export let root: string
export const at = (rel: string) => path.join(root, rel)
export const build = (...args: string[]) => vxSync(root, ['run', 'build', ...args]).text

/** Call it once in each file: a fresh workspace per test. */
export function freshEach(): void {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-'))
    await Bun.write(at('package.json'), '{"name":"r","private":true}')
    await Bun.write(at('.gitignore'), '.vx/cache/\n.t*\n.late\n')
    gitInit(root)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })
}

/** `out/list` holds `base` and is committed; `build` adds `src/a.txt` to it, whatever `more` says. */
export async function adder(
  more = '',
  command = 'cat src/a.txt >> out/list',
  clean = '',
): Promise<void> {
  await Bun.write(
    at('vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: '${command}' ${more} },
       inputs: { files: ['src/**'] }, outputs: { files: ['out/**']${clean} }, cache: true } } }`,
  )
  await Bun.write(at('src/a.txt'), 'a\n')
  await Bun.write(at('out/list'), 'base\n')
  await Bun.write(at('out/page'), 'page\n')
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'adder')
}
export const list = async () =>
  (await readFile(at('out/list'), 'utf8')).trim().split('\n').join(' ')
