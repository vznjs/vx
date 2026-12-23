// A root link to a folder a dependency writes (`shared -> packages/lib/gen`):
// read by that name, the reader's key was taken before the dependency ran, and
// the app held the files of the run before.

import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { vxSync } from './helpers/vx.js'
import { git, gitInit } from './helpers/workspace.js'

let root: string
const at = (rel: string) => path.join(root, rel)

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-reader-link-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

for (const [name, link, glob, cached] of [
  ['the folder', 'packages/lib/gen', 'shared/**', true],
  ['the folder of an uncached task', 'packages/lib/gen', 'shared/**', false],
  ['a folder above it', 'packages/lib', 'shared/gen/**', true],
] as const)
  it(`a root link to ${name} a dependency writes is read once it has run`, async () => {
    await Bun.write(at('package.json'), '{"name":"r","private":true,"workspaces":["packages/*"]}')
    await Bun.write(at('.gitignore'), '.vx/cache/\nout\n')
    for (const p of ['lib', 'app'])
      await Bun.write(at(`packages/${p}/package.json`), `{"name":"${p}"}`)
    await Bun.write(at('packages/lib/want'), 'a')
    await Bun.write(at('packages/lib/gen/keep'), 'k')
    await Bun.write(at('packages/app/src/a'), 'a')
    await symlink(link, at('shared'))
    await Bun.write(
      at('packages/lib/vx.config.mjs'),
      `export default { tasks: { gen: { exec: { command: 'cp want gen/g.txt' },
         inputs: { files: ['want'] }, outputs: { files: ['gen/g.txt'] }, cache: ${cached} } } }`,
    )
    await Bun.write(
      at('packages/app/vx.config.mjs'),
      `export default { tasks: { build: { dependsOn: ['lib#gen'],
         exec: { command: 'mkdir -p out; cp ../lib/gen/g.txt out/o' },
         inputs: { files: ['src/**'], workspaceFiles: ['${glob}'], tasks: [] },
         outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    gitInit(root)
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'initial')
    for (const source of ['a', 'b', 'a', 'c']) {
      await Bun.write(at('packages/lib/want'), source)
      vxSync(root, ['run', 'build', '--all'])
      expect(await readFile(at('packages/app/out/o'), 'utf8')).toBe(source)
    }
  }, 60_000)
