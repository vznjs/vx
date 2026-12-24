// A committed output's command starts each run from git's version, or from
// the user's edit it first ran over. What a user saves in one, and what a task
// before it laid there, is never written over.

import { chmod, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { BIN, vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

freshEach()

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

it(
  'text saved in a committed output while a command ran is kept when a hit writes over it',
  async () => {
    await adder('', 'cat src/a.txt > out/list; if [ -f .type ]; then echo typed >> out/page; fi')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    await rm(at('.type'))
    await Bun.write(at('src/a.txt'), 'a\n')
    const said = build()
    expect(said).toMatch(HIT)
    expect(said).toContain('.vx/cache/committed/replaced/out/page')
    expect(await readFile(at('.vx/cache/committed/replaced/out/page'), 'utf8')).toBe(
      'page\ntyped\n',
    )
  },
  TIMEOUT,
)

it(
  'text saved while a task ran for the first time is kept and named, what the command wrote is not',
  async () => {
    await adder('', 'cat src/a.txt > out/list; if [ -f .type ]; then echo typed >> out/page; fi')
    await Bun.write(at('.type'), '')
    build()
    await rm(at('.type'))
    await Bun.write(at('src/a.txt'), 'b\n')
    const said = build()
    expect(said).toContain('a committed output changed')
    expect(said).toContain('.vx/cache/committed/replaced/out/page')
    expect(await readdir(at('.vx/cache/committed/replaced/out'))).toEqual(['page'])
    await Bun.write(at('src/a.txt'), 'c\n')
    expect(build()).not.toContain('replaced')
  },
  TIMEOUT,
)

it(
  'each edit made while attempts failed is kept as it was, however many files moved',
  async () => {
    await adder(
      ', retries: 2',
      `n=$(cat .tn 2>/dev/null); echo x$n > .tn; case x$n in
         x) echo edit >> out/A; echo edit >> out/B; exit 1;;
         xx) echo out/A > out/A; echo edit >> out/C; exit 1;; esac; cat src/a.txt > out/list`.replaceAll(
        '\n',
        ' ',
      ),
    )
    for (const f of ['out/A', 'out/B', 'out/C']) await Bun.write(at(f), `${f}\n`)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'three')
    build()
    for (const f of ['out/B', 'out/C'])
      expect(await readFile(at(`.vx/cache/committed/replaced/${f}`), 'utf8')).toBe(`${f}\nedit\n`)
  },
  TIMEOUT,
)

it(
  'a retry starts from what the key folded though the failed attempt staged the file',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         other: { exec: { command: 'sleep 0.2' } },
         all: { dependsOn: ['build', 'other'] },
         build: { exec: { retries: 1, command: 'if [ -e .try ]; then rm .try; git add out/list; sleep 0.6; exit 1; fi; cat src/a.txt >> out/list' },
           inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'retry')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.try'), '')
    const r = vxSync(root, ['run', 'all'])
    expect(r.code, r.text).toBe(0)
    expect(await list()).toBe('base b')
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
  'a command killed with its vx adds to a committed file once, and an edit made after is kept beside',
  async () => {
    await adder('', 'cat src/a.txt >> out/list; [ -f .thang ] && touch .tup && sleep 30; true')
    vxSync(root, ['lock'], { bin: BIN })
    const killed = async () => {
      await Bun.write(at('.thang'), '')
      const vx = Bun.spawn([process.execPath, BIN, 'run', 'build'], {
        cwd: root,
        env: { ...process.env, HOME: at('.thome') },
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      while (!(await Bun.file(at('.tup')).exists())) await Bun.sleep(20)
      vx.kill('SIGKILL')
      await vx.exited
      await rm(at('.thang'))
      await rm(at('.tup'))
    }

    await killed()
    expect(await list()).toBe('base a')
    expect(build()).toContain('during or after a run that was killed')
    expect(await list()).toBe('base a')
    expect(build()).toMatch(HIT)

    await Bun.write(at('src/a.txt'), 'b\n')
    await killed()
    await Bun.write(at('out/list'), 'base\nb\nmine\n')
    build()
    expect(await list()).toBe('base b')
    expect(await readFile(at('.vx/cache/committed/replaced/out/list.3'), 'utf8')).toBe(
      'base\nb\nmine\n',
    )
    // Told by a run since: an edit now is the user's.
    await Bun.write(at('out/list'), 'base\nmine\n')
    build()
    expect(await list()).toBe('base mine b')
  },
  TIMEOUT,
)

it(
  'a command that adds adds once, uncached, after its result and an edit were committed',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      (await readFile(at('vx.config.mjs'), 'utf8')).replace('cache: true', 'cache: false'),
    )
    await Bun.write(at('out/list'), 'base\nmine\n')
    build()
    expect(await list()).toBe('base mine a')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'edited')
    for (const v of ['b', 'c', 'd']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build()
      expect(await list()).toBe(`base mine a ${v}`)
    }
  },
  TIMEOUT,
)

it(
  'a hit over a first run’s own build is not said to have written over a save',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    // Another checkout of the same store: its first run, then a hit on `a`.
    await rm(at('.vx/cache/committed'), { recursive: true, force: true })
    git(root, 'checkout', '-q', 'out')
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    await Bun.write(at('src/a.txt'), 'a\n')
    const said = build()
    expect(said).toMatch(HIT)
    expect(said).not.toContain('replaced')
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'an edit is kept in place after a killed task was renamed',
  async () => {
    await adder('', 'echo b >> out/list')
    build()
    const running = at('.vx/cache/committed/running')
    await Bun.write(path.join(running, 'old'), JSON.stringify([['out/list', { at: '1:1' }]]))
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await readdir(running)).toEqual([])
    await Bun.write(at('out/list'), 'base\nmine\n')
    build()
    expect(await list()).toBe('base mine b')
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

it(
  'text saved in a file its task wrote, just before the command starts, is there after the run',
  async () => {
    await adder()
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    await Bun.write(at('src/a.txt'), 'c\n')
    // The user saves while git gives the version the command would start from.
    await Bun.write(
      at('.tbin/git'),
      `#!/bin/sh\ncase "$*" in *cat-file*--filters*) echo typed >> ${at('out/list')};; esac\nexec ${Bun.which('git')} "$@"\n`,
    )
    await chmod(at('.tbin/git'), 0o755)
    const said = vxSync(root, ['run', 'build'], {
      env: { PATH: `${at('.tbin')}:${process.env['PATH']}` },
    }).text
    expect(await list()).toBe('base a b typed c')
    expect(said).toContain("out/list was changed after the task's key was taken")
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
