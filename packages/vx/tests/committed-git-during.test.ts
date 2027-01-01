// What a run does over committed outputs while git changes them, or its index:
// what is staged, switched to, laid and left alone meanwhile stays right.

import { readdirSync } from 'node:fs'
import { readdir, readFile, rm, symlink } from 'node:fs/promises'
import { expect, it } from 'bun:test'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

freshEach()

it(
  'a deleted committed output whose deletion is staged during the run is made again',
  async () => {
    await writeLocalWorkspace(root)
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         first: { exec: { command: '[ ! -e go ] || { rm go; git add -A; echo edit >> src/b.txt; }; mkdir -p one; cat src/b.txt > one/o' },
           inputs: { files: ['src/b.txt'] }, outputs: { files: ['one/**'] }, cache: true },
         build: { dependsOn: ['first'], exec: { command: 'mkdir -p out; cat one/o src/a.txt > out/list' },
           inputs: { files: ['src/a.txt'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    for (const f of ['a', 'b']) await Bun.write(at(`src/${f}.txt`), `${f}\n`)
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await rm(at('one'), { recursive: true })
    await rm(at('out'), { recursive: true })
    await Bun.write(at('src/b.txt'), 'b2\n')
    await Bun.write(at('go'), '')
    const r = vxSync(root, ['run', 'build'])
    expect(r.code, r.text).toBe(0)
    expect(await list()).toBe('b2 edit a')
  },
  TIMEOUT,
)

it(
  'a generated file laid as git has it and left alone is newer than what was built from its last version',
  async () => {
    // `app` stands in for `make`: it goes by file time.
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cmp -s src/a.txt out/list || cp src/a.txt out/list' },
           inputs: { files: ['src/**'] }, outputs: { files: ['out/list'] }, cache: true },
         build: { dependsOn: ['gen'], cache: false,
           exec: { command: 'if [ ! -e app ] || [ out/list -nt app ]; then cat out/list > app; fi' } } } }`,
    )
    await Bun.write(at('src/a.txt'), 'a\n')
    await Bun.write(at('out/list'), 'a\n')
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'gen')
    for (const text of ['b\n', 'a\n']) {
      await Bun.write(at('src/a.txt'), text)
      build()
      expect(await readFile(at('app'), 'utf8')).toBe(text)
      await Bun.sleep(20)
    }
  },
  TIMEOUT,
)

it(
  'a build over generated files that are staged and new to git is saved',
  async () => {
    await adder('', 'cat src/a.txt > out/list; cat src/a.txt > out/gen')
    const config = await readFile(at('vx.config.mjs'), 'utf8')
    await Bun.write(
      at('vx.config.mjs'),
      config.replace('src/**', '**').replace("['out/**']", "['out/**'], clean: false"),
    )
    for (const f of ['out/gen', 'out/list']) await Bun.write(at(f), 'a\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    git(root, 'rm', '-q', 'out/gen', 'out/list')
    git(root, 'commit', '-q', '-m', 'without')
    build()
    git(root, 'add', '-A')
    build()
    const said = build('--force')
    expect(said).not.toContain('was changed after')
    expect(said).toContain('1↑')
  },
  TIMEOUT,
)

it(
  'a build that keeps its outputs and removes a committed one is not saved for who still has it',
  async () => {
    await adder(
      '',
      'rm -rf out; mkdir out; cp src/a.txt out/list; cp src/a.txt "out/$(cat src/a.txt)"',
    )
    const config = await readFile(at('vx.config.mjs'), 'utf8')
    await Bun.write(
      at('vx.config.mjs'),
      config.replace("files: ['out/**']", "files: ['out/**'], clean: false"),
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    build()
    // As a colleague's clone has it: the committed pages, the new source.
    git(root, 'checkout', '-q', '--', 'out')
    build()
    expect((await readdir(at('out'))).toSorted()).toEqual(['b', 'list'])
  },
  TIMEOUT,
)

it(
  'a build writes no committed output through a link to the sources that stands in its place',
  async () => {
    await adder('', 'rm -rf out/pages; mkdir -p out/pages; cp src/pages/* out/pages')
    await Bun.write(at('src/pages/a'), 'v1\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/pages/a'), 'v2\n')
    build()
    await rm(at('out/pages'), { recursive: true })
    await symlink('../src/pages', at('out/pages'))
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await readFile(at('src/pages/a'), 'utf8')).toBe('v2\n')
  },
  TIMEOUT,
)

it.each(['', 'git rev-parse HEAD > .git/CHERRY_PICK_HEAD'])(
  'a command that stages an output some commit holds and writes on is cached (%s)',
  async (stopped) => {
    await adder(
      '',
      'cat src/a.txt > out/list; git add out/list; echo tail >> out/list; echo done > out/page',
    )
    await Bun.write(at('out/list'), 'b\n')
    git(root, 'commit', '-q', '-am', 'older')
    await Bun.write(at('out/list'), 'base\n')
    git(root, 'commit', '-q', '-am', 'newer')
    await Bun.write(at('src/a.txt'), 'b\n')
    if (stopped !== '') await Bun.$`sh -c ${stopped}`.cwd(root)
    // Refused twice, as git may have done it: its start is then its own last bytes.
    build()
    build()
    build()
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a file that stands where a committed output has its folder stops no build',
  async () => {
    await Bun.write(at('src/pages/a'), 'v1\n')
    await adder('', 'rm -rf out/pages; mkdir -p out/pages; cp src/pages/* out/pages')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/pages/a'), 'v2\n')
    build()
    await rm(at('out/pages'), { recursive: true })
    await Bun.write(at('out/pages'), 'a file\n')
    await Bun.write(at('src/a.txt'), 'b\n')
    expect(build()).not.toContain('EEXIST')
    expect(await readFile(at('out/pages/a'), 'utf8')).toBe('v2\n')
  },
  TIMEOUT,
)

it.each(['', ', clean: false'])(
  "rm -rf of a committed dist takes a deleted source's page out for good%s",
  async (kept) => {
    await Bun.write(at('src/old'), 'old\n')
    await adder('', 'mkdir -p out; cp src/* out/', kept)
    await rm(at('out'), { recursive: true })
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await rm(at('src/old'))
    build()
    await rm(at('out'), { recursive: true })
    for (const text of [undefined, undefined, 'b\n', undefined]) {
      if (text !== undefined) await Bun.write(at('src/a.txt'), text)
      build()
      expect(readdirSync(at('out'))).toEqual(['a.txt'])
    }
  },
  TIMEOUT,
)
