// A root link to a folder a dependency writes (`shared -> packages/lib/gen`):
// read by that name, the reader's key was taken before the dependency ran, and
// the app held the files of the run before.

import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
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

for (const [name, link, glob, cached, own = 'tasks: []'] of [
  ['the folder', 'packages/lib/gen', 'shared/**', true],
  ['the folder of a task its key folds', 'packages/lib/gen', 'shared/**', true, ''],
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
         inputs: { files: ['src/**'], workspaceFiles: ['${glob}'], ${own} },
         outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    gitInit(root)
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'initial')
    for (const source of ['a', 'b', 'a', 'c']) {
      await Bun.write(at('packages/lib/want'), source)
      expect(vxSync(root, ['run', 'build', '--all']).text).not.toContain('not saved')
      expect(await readFile(at('packages/app/out/o'), 'utf8')).toBe(source)
    }
  }, 60_000)

it('what stands above a reader of a link is saved when its folder is made anew, in folders alone', async () => {
  await Bun.write(at('package.json'), '{"name":"r","private":true,"workspaces":["packages/*"]}')
  await Bun.write(at('.gitignore'), '.vx/cache/\nout\ngen\n')
  for (const p of ['lib', 'app'])
    await Bun.write(at(`packages/${p}/package.json`), `{"name":"${p}"}`)
  await Bun.write(at('packages/lib/want'), 'a')
  await Bun.write(at('packages/app/own'), 'a')
  await symlink('packages/lib/gen', at('shared'))
  await Bun.write(
    at('packages/lib/vx.config.mjs'),
    `export default { tasks: { gen: { exec: { command: 'mkdir -p gen/sub; cp want gen/sub/g.txt' },
       inputs: { files: ['want'] }, outputs: { files: ['gen/**'] } } } }`,
  )
  await Bun.write(
    at('packages/app/vx.config.mjs'),
    `export default { tasks: {
       build: { dependsOn: ['lib#gen'], exec: { command: 'mkdir -p out; cp ../lib/gen/sub/g.txt out/o' },
         inputs: { files: [], workspaceFiles: ['shared/**'], tasks: [] }, outputs: { files: ['out/o'] }, cache: true },
       pack: { dependsOn: ['build'], exec: { command: 'mkdir -p out; cat own out/o > out/p' },
         inputs: { files: ['own'] }, outputs: { files: ['out/p'] }, cache: true } } }`,
  )
  gitInit(root)
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'initial')
  const pack = () => vxSync(root, ['run', 'pack', '--all']).text
  pack()
  await rm(at('packages/lib/gen'), { recursive: true })
  await Bun.write(at('packages/app/own'), 'b')
  expect(pack()).not.toContain('not saved')
  expect(await readFile(at('packages/app/out/p'), 'utf8')).toBe('ba')
}, 60_000)

for (const [link, to, read] of [
  ['shared', 'packages/lib/gen', `files: ['own'], workspaceFiles: ['shared/**']`],
  ['links/lib', '../packages/lib/gen', `files: ['own'], workspaceFiles: ['links/**']`],
  ['packages/app/src/sh', '../../../made', `files: ['own', 'src/**']`],
] as const)
  it(`--affected on a fresh clone reaches what reads built files through the link ${link}`, async () => {
    await Bun.write(at('package.json'), '{"name":"r","private":true,"workspaces":["packages/*"]}')
    await Bun.write(at('.gitignore'), '.vx/cache/\nout\ngen\nmade\n')
    for (const p of ['lib', 'app'])
      await Bun.write(at(`packages/${p}/package.json`), `{"name":"${p}"}`)
    await Bun.write(at('packages/lib/want'), 'a')
    await Bun.write(at('packages/app/own'), 'a')
    await mkdir(path.dirname(at(link)), { recursive: true })
    await symlink(to, at(link))
    await Bun.write(
      at('packages/lib/vx.config.mjs'),
      `export default { tasks: { gen: { exec: { command: 'mkdir -p gen ../../made; cp want gen/g.txt; cp want ../../made/g.txt' },
         inputs: { files: ['want'] }, outputs: { files: ['gen/g.txt'], workspaceFiles: ['made/g.txt'] }, cache: true } } }`,
    )
    await Bun.write(
      at('packages/app/vx.config.mjs'),
      `export default { tasks: { build: { dependsOn: ['lib#gen'],
         exec: { command: 'mkdir -p out; cp ../lib/gen/g.txt out/o' },
         inputs: { ${read}, tasks: [] },
         outputs: { files: ['out/o'] }, cache: true } } }`,
    )
    gitInit(root)
    await writeLocalWorkspace(root)
    vxSync(root, ['lock'])
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'initial')
    await Bun.write(at('packages/lib/want'), 'b')
    git(root, 'commit', '-qam', 'edit')
    vxSync(root, ['run', 'build', '--affected=HEAD~1'])
    expect(await readFile(at('packages/app/out/o'), 'utf8')).toBe('b')
  }, 60_000)

for (const link of ['shared/**', 'links/**', 'again/out.css'])
  it(`a generated file git ignores beside committed ones is read as built, by ${link}`, async () => {
    await Bun.write(at('package.json'), '{"name":"r","private":true,"workspaces":["packages/*"]}')
    await Bun.write(at('.gitignore'), '.vx/cache/\nout\n*.css\n')
    for (const p of ['lib', 'app'])
      await Bun.write(at(`packages/${p}/package.json`), `{"name":"${p}"}`)
    await Bun.write(at('packages/lib/want'), 'a')
    await Bun.write(at('packages/lib/src/keep'), 'k')
    await mkdir(at('links'))
    await symlink('packages/lib/src', at('shared'))
    await symlink('../packages/lib/src', at('links/lib'))
    await symlink('shared', at('again'))
    await Bun.write(
      at('packages/lib/vx.config.mjs'),
      `export default { tasks: { css: { exec: { command: 'cp want src/out.css' },
         inputs: { files: ['want'] }, outputs: { files: ['src/out.css'] }, cache: true } } }`,
    )
    await Bun.write(
      at('packages/app/vx.config.mjs'),
      `export default { tasks: { build: { dependsOn: ['lib#css'],
         exec: { command: 'mkdir -p out; cp ../lib/src/out.css out/o' },
         inputs: { files: [], workspaceFiles: ['${link}'], tasks: [] },
         outputs: { files: ['out/o'] }, cache: true } } }`,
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

it('what stands above a reader of a link is saved, though an uncached task writes the folder each run', async () => {
  await Bun.write(at('package.json'), '{"name":"r","private":true,"workspaces":["packages/*"]}')
  await Bun.write(at('.gitignore'), '.vx/cache/\nout\ntypes\n!/types\n')
  for (const p of ['lib', 'ui', 'app'])
    await Bun.write(at(`packages/${p}/package.json`), `{"name":"${p}"}`)
  await Bun.write(at('packages/lib/want'), 'a')
  await Bun.write(at('packages/app/own'), 'a')
  await symlink('packages/lib/types', at('types'))
  await Bun.write(
    at('packages/lib/vx.config.mjs'),
    `export default { tasks: { gen: { exec: { command: 'mkdir -p types; cp want types/t' },
       inputs: { files: ['want'] }, outputs: { files: ['types/t'] } } } }`,
  )
  await Bun.write(
    at('packages/ui/vx.config.mjs'),
    `export default { tasks: { build: { dependsOn: ['lib#gen'],
       exec: { command: 'mkdir -p out; cp ../lib/types/t out/o' },
       inputs: { files: [], workspaceFiles: ['types/t'], tasks: [] }, outputs: { files: ['out/o'] }, cache: true } } }`,
  )
  await Bun.write(
    at('packages/app/vx.config.mjs'),
    `export default { tasks: { build: { dependsOn: ['ui#build'],
       exec: { command: 'mkdir -p out; cat own ../ui/out/o > out/p' },
       inputs: { files: ['own'] }, outputs: { files: ['out/p'] }, cache: true } } }`,
  )
  gitInit(root)
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'initial')
  const build = () => vxSync(root, ['run', 'build', '--all']).text
  build()
  await Bun.write(at('packages/app/own'), 'b')
  expect(build()).not.toContain('not saved')
  expect(await readFile(at('packages/app/out/p'), 'utf8')).toBe('ba')
}, 60_000)
