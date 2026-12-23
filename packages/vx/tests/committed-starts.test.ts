// A committed output's command starts each run from git's version, or from
// the user's edit it first ran over. What a user saves in one, and what a task
// before it laid there, is never written over.

import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git, gitInit } from './helpers/workspace.js'
import { BIN, vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
const HIT = /build[^\n]*(up-to-date|restored)/

let root: string
const at = (rel: string) => path.join(root, rel)
const build = (...args: string[]) => vxSync(root, ['run', 'build', ...args]).text

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-'))
  await Bun.write(at('package.json'), '{"name":"r","private":true}')
  await Bun.write(at('.gitignore'), '.vx/cache/\n.t*\n.late\n')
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

it(
  'text saved while an attempt fails is among the last versions when the retry writes the file',
  async () => {
    // The first attempt stands in for the user, then fails.
    await adder(
      ', retries: 1',
      'cat src/a.txt >> out/list; if [ -f .type ]; then rm .type; echo typed >> out/list; exit 1; fi',
    )
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    expect(await list()).toBe('base b')
    const dir = at('.vx/cache/committed/overwritten/out')
    const kept = await Promise.all(
      (await readdir(dir)).map((n) => readFile(path.join(dir, n), 'utf8')),
    )
    expect(kept.join('')).toContain('typed')
  },
  TIMEOUT,
)

it(
  'an edit not committed, saved again while an attempt fails, is there after the retry',
  async () => {
    await adder(
      ', retries: 1',
      'cat src/a.txt > out/list; if [ -f .type ]; then rm .type; echo more >> out/page; exit 1; fi; if [ -f .late ]; then echo later >> out/page; fi',
    )
    await Bun.write(at('out/page'), 'edit\n')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('edit\nmore\n')
    expect(await list()).toBe('b')
    // The page is still one the task leaves alone: a save there is kept.
    await Bun.write(at('src/a.txt'), 'c\n')
    await Bun.write(at('.late'), '')
    build()
    await rm(at('.late'))
    await Bun.write(at('src/a.txt'), 'd\n')
    expect(build()).toContain('.vx/cache/committed/replaced/out/page')
  },
  TIMEOUT,
)

it(
  'files linked aside while a command runs, as a sandbox does, are still ones it leaves alone',
  async () => {
    await adder(
      '',
      'ln out/page .tp; rm .tp; cat src/a.txt > out/list; if [ -f .type ]; then echo typed >> out/page; fi',
    )
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    await rm(at('.type'))
    await Bun.write(at('src/a.txt'), 'c\n')
    expect(build()).toContain('.vx/cache/committed/replaced/out/page')
    expect(await readFile(at('.vx/cache/committed/replaced/out/page'), 'utf8')).toBe(
      'page\ntyped\n',
    )
  },
  TIMEOUT,
)

it(
  'a committed output git takes away and brings back is not said to hold a user’s text',
  async () => {
    await adder('', 'mkdir -p out; cat src/a.txt > out/list')
    git(root, 'rm', '-q', '-r', 'out')
    git(root, 'commit', '-q', '-m', 'none')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    await rm(at('out/list'))
    git(root, 'checkout', '-q', '--', 'out')
    expect(build()).not.toContain('replaced')
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'what git holds of a committed output is not copied before a run goes over it',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    await rm(at('out/list'))
    git(root, 'checkout', '-q', '--', 'out')
    expect(build()).toMatch(HIT)
    expect(existsSync(at('.vx/cache/committed/overwritten'))).toBe(false)
  },
  TIMEOUT,
)

it(
  'a file only the command writes is not kept aside at each change and undo',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    for (const v of ['b', 'c', 'd'])
      for (const text of [v, 'a']) {
        await Bun.write(at('src/a.txt'), `${text}\n`)
        const said = build()
        if (v !== 'b') expect(said).not.toContain('replaced')
        expect(await list()).toBe(text)
      }
  },
  TIMEOUT,
)

for (const [does, tidy] of [
  ['checks it out', 'git checkout -q -- out'],
  ['resets', 'git reset -q --hard'],
])
  it(
    `a committed output git puts back while the command runs is not saved (${does})`,
    async () => {
      // The command stands in for the other terminal.
      await adder('', `cat src/a.txt > out/list; if [ -f .tidy ]; then ${tidy}; fi`)
      await Bun.write(at('src/a.txt'), 'b\n')
      git(root, 'commit', '-q', '-a', '-m', 'b')
      await Bun.write(at('.tidy'), '')
      expect(build()).toContain('git put out/list back while it ran')
      await rm(at('.tidy'))
      expect(build()).not.toMatch(HIT)
      expect(await list()).toBe('b')
      expect(build()).toMatch(HIT)
    },
    TIMEOUT,
  )

it(
  'a command that adds its own committed output to git is saved',
  async () => {
    await adder('', 'rm out/list; cat src/a.txt > out/list; git add out')
    for (const v of ['b', 'c']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build()
      // Git's version moved with the `add`: a new key, and the same bytes.
      build()
      build()
      expect(build()).toMatch(HIT)
      expect(await list()).toBe(v)
    }
    // Written in place with the bytes git has: git only looked at it.
    await adder('', 'cat src/a.txt | cut -c1 > out/list; git add out')
    build()
    await Bun.write(at('src/a.txt'), 'a more\n')
    build()
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a page saved while a dependency builds is kept by the next builds and in no entry',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         lib: { exec: { command: 'if [ -f .type ]; then echo typed > out/page; fi; cat src/a.txt > .tlib' },
           inputs: { files: ['src/**'] }, outputs: { files: ['.tlib'] }, cache: true },
         build: { dependsOn: ['lib'], exec: { command: 'cat src/a.txt > out/list' },
           inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'lib')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.type'), '')
    build()
    await rm(at('.type'))
    // Another checkout of these sources gets the committed page, not the typed one.
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('typed\n')
    git(root, 'checkout', '-q', 'out')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect([await list(), await readFile(at('out/page'), 'utf8')]).toEqual(['b', 'page\n'])
  },
  TIMEOUT,
)

it(
  'a first run copies no committed output git holds as it is',
  async () => {
    await adder('', 'cat src/a.txt > out/list; cat src/a.txt > out/page')
    build()
    expect((await readdir(at('.vx/cache/committed'))).filter((f) => f.endsWith('.start'))).toEqual(
      [],
    )
  },
  TIMEOUT,
)

it(
  'a command that writes a file only when it changes is not said to have written over a save',
  async () => {
    await adder('', '[ "$(cat src/a.txt)" = "$(cat out/list)" ] || cat src/a.txt > out/list')
    await Bun.write(at('src/a.txt'), 'base\n')
    build()
    for (const v of ['b', 'c', 'd']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      expect(build(), v).not.toContain('replaced')
      expect(await list()).toBe(v)
    }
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

it(
  'text saved beside the command’s own write is in one of the versions vx wrote over',
  async () => {
    await adder('', '[ ! -e .tsave ] || echo mine >> out/list; cat src/a.txt >> out/list')
    const dir = at('.vx/cache/committed/overwritten/out')
    const versions = async () =>
      Promise.all((await readdir(dir)).map((f) => readFile(path.join(dir, f), 'utf8')))
    // On the first run here, whose own writes no earlier pass tells, and on a later one.
    for (const [v, next] of [
      ['b', 'c'],
      ['d', 'e'],
    ] as const) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      await Bun.write(at('.tsave'), '')
      build()
      await rm(at('.tsave'))
      expect(await list()).toBe(`base mine ${v}`)
      await Bun.write(at('src/a.txt'), `${next}\n`)
      expect(build()).not.toContain('is kept')
      expect(await list()).toBe(`base ${next}`)
      expect(await versions()).toContain(`base\nmine\n${v}\n`)
    }
    // The last five, however many builds, one of each. `1` is written over
    // again after `5`, so `2` is the oldest when `6` comes.
    for (const v of ['1', '2', '3', '4', '5', '1', '6', 'end']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build('--force')
      build('--force')
    }
    expect((await versions()).sort()).toEqual(
      ['1', '4', '5', '6', 'end'].map((v) => `base\n${v}\n`),
    )
  },
  TIMEOUT,
)

// Keyed without the deleted files, the build was saved under a key no later
// run asks: the next one built again.
it.each(['cat src/a.txt > out/list', 'cat src/a.txt >> out/list'])(
  'a build after a committed output is deleted is the next run’s hit: %s',
  async (command) => {
    await adder('', command)
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await rm(at('out/list'))
    expect(build()).not.toMatch(HIT)
    expect(await list()).toBe(command.includes('>>') ? 'base b' : 'b')
    expect(build()).toMatch(HIT)
    // Committed since: the next edit and delete too.
    git(root, 'commit', '-q', '-a', '-m', 'built')
    build()
    await Bun.write(at('src/a.txt'), 'c\n')
    await rm(at('out/list'))
    build()
    expect(await list()).toBe(command.includes('>>') ? 'base b c' : 'c')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a committed output deleted for good, or that the build never writes, stays deleted',
  async () => {
    await adder('', 'mkdir -p out; for f in src/*; do cp $f out/$(basename $f); done')
    await Bun.write(at('src/b.txt'), 'b\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two')
    await Bun.write(at('src/a.txt'), 'a2\n')
    build()
    // A source goes, and its build with it; the page is a person's.
    await rm(at('src/b.txt'))
    await rm(at('out/b.txt'))
    await rm(at('out/page'))
    for (const run of [1, 2, 3]) {
      build()
      expect((await readdir(at('out'))).sort(), `run ${run}`).toEqual(['a.txt', 'list'])
    }
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)
