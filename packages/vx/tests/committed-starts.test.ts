// What a user saves in a committed output its command leaves alone, and what a
// task before it laid there, is never written over.

import { readdir, readFile, rm } from 'node:fs/promises'
import { expect, it } from 'bun:test'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git } from './helpers/workspace.js'

freshEach()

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

for (const how of ['unstaged', 'reset', 'stashed'])
  it(
    `text a run started from is still there once git's index is put back: ${how}`,
    async () => {
      // As a README half typed, half generated.
      await adder('', 'grep -v GEN out/page > .t; echo GEN >> .t; cat .t > out/page')
      build()
      git(root, 'add', '.vx')
      git(root, 'commit', '-q', '-m', 'locks')
      const save = (line: string) => Bun.write(at('out/page'), `${line}\nGEN\n`)
      await save('first')
      git(root, 'add', '-A')
      if (how === 'reset') git(root, 'commit', '-q', '-m', 'first')
      await save('second')
      build()
      if (how === 'unstaged') git(root, 'reset', '-q')
      if (how === 'reset') git(root, 'reset', '-q', 'HEAD~1')
      if (how === 'stashed') {
        git(root, 'stash', '-q')
        build()
        git(root, 'checkout', '-q', '.')
        git(root, 'stash', 'pop', '-q')
      }
      build()
      expect(await readFile(at('out/page'), 'utf8')).toBe('second\nGEN\n')
    },
    TIMEOUT,
  )

it(
  'a hit over git’s version is not said to have written over a save',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    // Another checkout of the same store: its first run, then a hit on `a`.
    git(root, 'checkout', '-q', 'out')
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    git(root, 'checkout', '-q', 'out')
    await Bun.write(at('src/a.txt'), 'a\n')
    const said = build()
    expect(said).toMatch(HIT)
    expect(said).not.toContain('replaced')
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'text built, committed and built again is still there once the commit is undone',
  async () => {
    await adder(
      '',
      '{ grep -v GEN out/page; echo GEN; cat src/a.txt; } > .t; grep -v "^[ab]$" .t > out/page; cat src/a.txt >> out/page',
    )
    build()
    git(root, 'add', '.vx')
    git(root, 'commit', '-q', '-m', 'locks')
    await Bun.write(at('out/page'), 'typed\n')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    git(root, 'commit', '-q', '-a', '-m', 'typed')
    build()
    git(root, 'reset', '-q', 'HEAD~1')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('typed\nGEN\nb\n')
  },
  TIMEOUT,
)

it(
  'a page saved while the command ran, committed and built is still there once the commit is undone',
  async () => {
    await adder('', 'if [ -f .type ]; then echo typed > out/page; fi; cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    await rm(at('.type'))
    git(root, 'commit', '-q', '-a', '-m', 'typed')
    build()
    git(root, 'reset', '-q', 'HEAD~1')
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('typed\n')
  },
  TIMEOUT,
)

// Laid again before each run for the command to delete, the page kept every
// run from being saved until its removal was committed.
it(
  'a command that deletes a committed page whose source is gone is saved by the next run',
  async () => {
    await adder('', 'rm -rf out; mkdir out; for f in src/*; do cp $f out/$(basename $f); done')
    await Bun.write(at('src/b.txt'), 'b\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two')
    await Bun.write(at('src/b.txt'), 'b2\n')
    build()
    await rm(at('src/b.txt'))
    build()
    build()
    expect(build()).toMatch(HIT)
    expect(await readdir(at('out'))).toEqual(['a.txt'])
  },
  TIMEOUT,
)
