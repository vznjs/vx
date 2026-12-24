// What git does to a committed output around and during a run (a reset, a pull,
// a checkout, a filter), and what a user saves at its edges, stays right.

import { appendFileSync, existsSync, lstatSync, readFileSync, rmSync, readdirSync } from 'node:fs'
import { appendFile, chmod, readdir, readFile, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, spyOn } from 'bun:test'
import {
  GitFilesCache,
  ofACommit,
  populateGitFilesCache,
  writeBlobsTo,
} from '../src/cache/git-inputs.js'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { identityOf, noteAt, noteCommitted } from '../src/orchestrator/committed-notes.js'
import { acquireRunLock } from '../src/orchestrator/run-lock.js'
import type { Logger } from '../src/report/index.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { BIN, vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

const nullLogger: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

freshEach()

for (const [what, stage, undo] of [
  ['git add', [['add', '-A']], ['reset', '-q']],
  ['a commit', [['commit', '-q', '-a', '-m', 'built']], ['reset', '-q', 'HEAD~1']],
] as const)
  it(
    `a command that adds to a committed file adds no line more once ${what} is undone`,
    async () => {
      await adder()
      await Bun.write(at('src/a.txt'), 'b\n')
      build()
      for (const args of stage) git(root, ...args)
      build()
      const built = await list()
      git(root, ...undo)
      build()
      expect(await list()).toBe(built)
      await Bun.write(at('src/a.txt'), 'c\n')
      build()
      expect(await list()).toBe('base b c')
    },
    TIMEOUT,
  )

for (const [what, attr] of [
  ['line ends', 'text eol=crlf'],
  ['a filter', 'filter=up'],
] as const)
  for (const step of ['staged', 'committed'] as const)
    it(
      `a command that adds to a committed file git stores through ${what} keeps the result ${step} since`,
      async () => {
        git(root, 'config', 'filter.up.clean', 'tr a-z A-Z')
        git(root, 'config', 'filter.up.smudge', 'tr A-Z a-z')
        await adder()
        await Bun.write(at('.gitattributes'), `out/list ${attr}\n`)
        git(root, 'add', '-A')
        git(root, 'commit', '-q', '-m', 'attributes')
        await rm(at('out/list'))
        git(root, 'checkout', '-q', 'out/list')
        build()
        git(root, 'add', '-A')
        if (step === 'committed') git(root, 'commit', '-q', '-m', 'built')
        build()
        await Bun.write(at('src/a.txt'), 'b\n')
        build()
        expect((await list()).replaceAll('\r', '')).toBe('base a b')
      },
      TIMEOUT,
    )

it(
  'text saved in a file its task wrote, once vx laid what the command starts from, is there after the next run',
  async () => {
    await adder('', 'cat src/a.txt >> out/list; cat src/a.txt >> out/page')
    // An edit of the user's, not committed, is what each build starts from.
    await Bun.write(at('out/list'), 'base\nmine\n')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    // The edit is laid first: the user saves while git gives the page's version.
    await Bun.write(
      at('.tbin/git'),
      `#!/bin/sh\ncase "$*" in *cat-file*--filters*) echo typed >> ${at('out/list')};; esac\nexec ${Bun.which('git')} "$@"\n`,
    )
    await chmod(at('.tbin/git'), 0o755)
    const said = vxSync(root, ['run', 'build'], {
      env: { PATH: `${at('.tbin')}:${process.env['PATH']}` },
    }).text
    expect(await list()).toBe('base mine typed b')
    expect(said).toContain("out/list was changed after the task's key was taken")
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await list()).toBe('base mine typed c')
  },
  TIMEOUT,
)

it(
  'text saved in a committed output its task left alone, just after the command, is there after the next run',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    // The user saves once vx has looked at what the command left.
    const { noteLeft } = OutputGuard.prototype
    const looked = spyOn(OutputGuard.prototype, 'noteLeft').mockImplementation(async function (
      this: OutputGuard,
      passed: boolean,
    ) {
      await noteLeft.call(this, passed)
      await appendFile(at('out/page'), 'typed\n')
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(looked).toHaveBeenCalledTimes(1)
    } finally {
      looked.mockRestore()
    }
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\ntyped\n')
  },
  TIMEOUT,
)

it(
  'text saved in a committed output between a failed try and its retry stays',
  async () => {
    await adder(
      ', retries: 1',
      'cat src/a.txt >> out/list; if [ -f .tfail ]; then rm .tfail; exit 1; fi',
    )
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tfail'), '')
    // The user saves once vx has laid the start of the retry.
    const guard = OutputGuard.prototype as unknown as { putBackFound(): void }
    const { putBackFound } = guard
    const back = spyOn(guard, 'putBackFound').mockImplementation(function (this: OutputGuard) {
      putBackFound.call(this)
      appendFileSync(at('out/list'), 'mine\n')
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(back).toHaveBeenCalledTimes(1)
    } finally {
      back.mockRestore()
    }
    expect(await list()).toBe('base mine b')
  },
  TIMEOUT,
)

it('a committed output saved over since vx judged it gets no note', async () => {
  await adder()
  const abs = at('out/list')
  const st = lstatSync(abs)
  const note = (seen: string) => {
    noteCommitted(root, [{ abs, start: undefined, seen }], undefined)
    return noteAt(root, abs, st)
  }
  expect(note(identityOf(st))).toBeDefined()
  expect(note('1:1')).toBeUndefined()
})

for (const [what, change, held] of [
  ['changed', 'echo theirs > out/page', 'theirs\n'],
  ['added', 'echo theirs > out/new', 'page\n'],
  ['removed', 'rm out/page', undefined],
] as const)
  it(
    `a committed output a git pull ${what} while an attempt fails stays so, and the task is not retried`,
    async () => {
      // The first attempt stands in for the user who pulls, then fails.
      await adder(
        ', retries: 1',
        'cat src/a.txt >> out/list; if [ -f .tpull ]; then rm .tpull; git merge -q theirs; exit 1; fi',
      )
      git(root, 'checkout', '-q', '-b', 'theirs')
      await Bun.$`sh -c ${change}`.cwd(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'theirs')
      git(root, 'checkout', '-q', '-')
      await Bun.write(at('.tpull'), '')
      const said = build()
      expect(said).toContain('r#build is not retried: git changed out/')
      expect(existsSync(at('out/page')) ? await readFile(at('out/page'), 'utf8') : undefined).toBe(
        held,
      )
      expect(existsSync(at('out/new'))).toBe(what === 'added')
      build()
      expect(await list()).toBe('base a')
      expect(git(root, 'status', '--short', '-uno').trim()).toBe('M out/list')
    },
    TIMEOUT,
  )

for (const [what, change, held] of [
  ['changed', 'echo mine > out/page', 'mine\n'],
  ['removed', 'rm out/page', undefined],
  ['renamed', 'mv out/page out/new', undefined],
] as const)
  it(
    `a page the user ${what} and committed while an attempt fails stays so`,
    async () => {
      // The attempt stands in for the user, then fails.
      await adder(
        ', retries: 1',
        `cat src/a.txt > out/list; if [ -f .tgit ]; then rm .tgit; ${change}; git add out; git commit -qm mine; exit 1; fi`,
      )
      build()
      await Bun.write(at('src/a.txt'), 'b\n')
      await Bun.write(at('.tgit'), '')
      build()
      expect(existsSync(at('out/page')) ? await readFile(at('out/page'), 'utf8') : undefined).toBe(
        held,
      )
      expect(existsSync(at('out/new'))).toBe(what === 'renamed')
    },
    TIMEOUT,
  )

it('git lists a big repository once when its index moves during a run, not once a folder', async () => {
  const dirs = Array.from({ length: 30 }, (_, i) => `p${i}/dist`)
  for (const d of dirs) await Bun.write(at(`${d}/a`), 'a')
  git(root, 'add', '-A')
  const cache = new GitFilesCache()
  await populateGitFilesCache(
    root,
    dirs.map((d) => at(path.dirname(d))),
    cache,
  )
  for (const d of dirs) await Bun.write(at(`${d}/new`), 'n')
  git(root, 'add', '-A')
  const spawned = spyOn(Bun, 'spawnSync')
  try {
    for (const _ of [1, 2])
      for (const d of dirs) {
        const committed = cache.committedIn(at(d))
        expect([committed(at(`${d}/new`)), committed(at(`${d}/none`))]).toEqual([true, false])
      }
    expect(spawned.mock.calls.length).toBeLessThan(12)
  } finally {
    spawned.mockRestore()
  }
})

it(
  'a commit of what an attempt left, made before it fails, keeps its retry',
  async () => {
    // The command stands in for the user who commits beside it.
    await adder(
      ', retries: 1',
      'cat src/a.txt >> out/list; if [ -f .tonce ]; then rm .tonce; git commit -qam wip; exit 1; fi',
    )
    await Bun.write(at('.tonce'), '')
    const said = build()
    expect(said).toContain('retrying r#build (attempt 2/2)')
    expect(said).not.toContain('not retried')
    expect(await list()).toBe('base a')
  },
  TIMEOUT,
)

it(
  'a new page staged while an attempt fails stays, with what was typed since, and in no entry',
  async () => {
    // The first attempt stands in for the user, then fails.
    await adder(
      ', retries: 1',
      'cat src/a.txt > out/list; if [ -f .tadd ]; then rm .tadd; echo mine > out/new; git add out/new; echo more >> out/new; exit 1; fi',
    )
    await Bun.write(at('.tadd'), '')
    const said = build()
    expect(said).toContain('retrying r#build (attempt 2/2)')
    expect(said).toContain('out/new was changed while an attempt that failed ran')
    expect(await readFile(at('out/new'), 'utf8')).toBe('mine\nmore\n')
  },
  TIMEOUT,
)

it(
  'a command that stages its own output is retried',
  async () => {
    await adder(
      ', retries: 1',
      'cat src/a.txt >> out/list; git add out/list; if [ -f .tonce ]; then rm .tonce; exit 1; fi',
    )
    await Bun.write(at('.tonce'), '')
    const said = build()
    expect(said).toContain('retrying r#build (attempt 2/2)')
    expect(said).not.toContain('not retried')
  },
  TIMEOUT,
)

it(
  'a file a git pull brings into the outputs of a task still waiting its turn stays, and no entry holds it',
  async () => {
    await adder()
    // `slow` stands in for the user who pulls while it runs.
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: '[ ! -f .tpull ] || { rm .tpull; git merge -q theirs; }' }, cache: false },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt > out/list' },
           inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    git(root, 'checkout', '-q', '-b', 'theirs')
    await Bun.write(at('out/new'), 'theirs\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'theirs')
    git(root, 'checkout', '-q', '-')
    await Bun.write(at('.tpull'), '')
    // Left by an earlier build: the clean still takes it.
    await Bun.write(at('out/old'), 'old\n')
    build()
    expect(await readFile(at('out/new'), 'utf8')).toBe('theirs\n')
    expect(existsSync(at('out/old'))).toBe(false)
    git(root, 'reset', '-q', '--hard', 'HEAD~1')
    build()
    expect(existsSync(at('out/new'))).toBe(false)
  },
  TIMEOUT,
)

it(
  'text saved in a committed output while its task waits is not written over by a hit',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: '[ ! -f .ttype ] || { rm .ttype; echo typed >> out/page; }' }, inputs: { files: ['lib/**'] }, outputs: { files: [] }, cache: true },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt > out/list' },
           inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('lib/a'), 'a')
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    build()
    git(root, 'checkout', '-q', '--', 'out')
    await Bun.write(at('.ttype'), '')
    await Bun.write(at('lib/a'), 'b')
    const said = build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('page\ntyped\n')
    expect(said).toContain(
      "out/page, a committed output, was changed since the task's key was taken",
    )
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'a dist git puts back is not saved, once the built one was staged during the run',
  async () => {
    await adder()
    // `slow` and the build stand in for the user's two git commands.
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: '[ ! -f .tgit ] || git add -A' }, cache: false },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt > out/list; [ ! -f .tgit ] || { rm .tgit out/list; git checkout -q out/list; }' },
           inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out/list'] }, cache: true } } }`,
    )
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('git put out/list back while it ran')
    expect(await list()).toBe('a')
    build()
    expect(await list()).toBe('b')
  },
  TIMEOUT,
)

it(
  'a new file its command stages is saved at once',
  async () => {
    await adder('', 'cat src/a.txt > out/new; git add out')
    const said = build()
    expect(said).not.toContain('not saved')
    expect(said).toMatch(/local +1↑/)
  },
  TIMEOUT,
)

it(
  'a page a git pull changes while the run waits for another run is built beside, and saved',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'commit', '-q', '-am', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    const release = await acquireRunLock(root, { log: () => {} })
    const waited = Bun.spawn([process.execPath, BIN, 'run', 'build'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, NO_COLOR: '1' },
    })
    let heard = ''
    const hear = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      for await (const chunk of stream) {
        const before = heard.includes('waiting for another vx run')
        heard += new TextDecoder().decode(chunk)
        if (before || !heard.includes('waiting for another vx run')) continue
        await Bun.write(at('out/page'), 'theirs\n')
        git(root, 'commit', '-q', '-m', 'theirs', '--', 'out/page')
        await release()
      }
    }
    await Promise.all([hear(waited.stdout), hear(waited.stderr)])
    expect(heard).toContain('waiting for another vx run')
    expect(heard).not.toContain('not saved')
    expect(await readFile(at('out/page'), 'utf8')).toBe('theirs\n')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a checkout of a dist during a build is never saved, however often',
  async () => {
    await adder(
      '',
      'cat src/a.txt > out/list; [ ! -f .tgit ] || { rm .tgit out/list; git checkout -q out/list; }',
    )
    for (const between of [false, false, true]) {
      await Bun.write(at('.tgit'), '')
      expect(build('--force')).toContain('git put out/list back while it ran')
      expect(await list()).toBe('base')
      if (!between) continue
      build('--force')
      expect(await list()).toBe('a')
    }
  },
  TIMEOUT,
)

it(
  'a commit during a run asks git once, not once for each folder of the output',
  async () => {
    await adder(
      '',
      'cat src/a.txt > other; git add other; for d in out/d*; do rm $d/f; cp src/a.txt $d/f; done',
    )
    for (let i = 0; i < 30; i++) await Bun.write(at(`out/d${i}/f`), 'old\n')
    git(root, 'add', 'out')
    git(root, 'commit', '-q', '-m', 'folders')
    const calls = at('.tgit/calls')
    await Bun.write(
      at('.tgit/git'),
      `#!/bin/sh\necho "$@" >> ${calls}\nexec ${Bun.which('git')} "$@"\n`,
    )
    await chmod(at('.tgit/git'), 0o755)
    const r = vxSync(root, ['run', 'build'], {
      env: { PATH: `${at('.tgit')}:${process.env.PATH}` },
    })
    expect(r.code, r.text).toBe(0)
    const listings = (await readFile(calls, 'utf8')).split('\n').filter((l) => /ls-files/.test(l))
    expect(listings.length, listings.join('\n')).toBeLessThan(9)
    // Asked at all: the index moved.
    expect(listings.length).toBeGreaterThan(1)
  },
  TIMEOUT,
)

for (const typed of [false, true])
  it(
    `a branch switched to while a half-generated file is built keeps its text${typed ? ', the text typed before committed' : ''}`,
    async () => {
      // The command stands in for the user first, then rewrites its own line in place.
      await adder(
        '',
        'if [ -f .tgit ]; then sh .tgit; rm .tgit; fi; t=$(grep -v ^LIST out/list); echo "$t LIST" | sed "s/ LIST//" > out/list; echo "LIST $(cat src/a.txt)" >> out/list',
      )
      git(root, 'checkout', '-q', '-b', 'mate')
      await Bun.write(at('out/list'), 'theirs\n')
      git(root, 'commit', '-q', '-a', '-m', 'mate')
      git(root, 'checkout', '-q', '-')
      if (typed) await Bun.write(at('out/list'), 'typed\n')
      const mine = typed ? 'typed' : 'base'
      await Bun.write(
        at('.tgit'),
        `git commit -qm typed out/list; git branch mine; git checkout -q mate\n`,
      )
      expect(build()).toContain('git changed out/list while it ran')
      expect(await list()).toBe('theirs LIST a')
      // Another source, then the first again: a colleague's text stays.
      await Bun.write(at('src/a.txt'), 'b\n')
      build()
      expect(await list()).toBe('theirs LIST b')
      // And no entry of the other branch's holds it.
      git(root, 'checkout', '-q', '-f', 'mine')
      await Bun.write(at('src/a.txt'), 'a\n')
      build()
      expect(await list()).toBe(`${mine} LIST a`)
    },
    TIMEOUT,
  )

it(
  'git status while a build holds the bytes git has is no checkout',
  async () => {
    const same = 'cat src/a.txt > out/list; rm out/page; echo page > out/page; sleep 0.8'
    await adder('', `${same}; git status > .tsaid`)
    const said = build()
    expect(said).not.toContain('back while it ran')
    expect(build()).toMatch(HIT)
    // One git did write is refused still. Dated back: git takes a file of the
    // same second, size and inode for its own, and writes nothing.
    await adder('', `${same}; touch -t 200001010000 out/page; git checkout -q -- out/page`)
    expect(build('--force')).toContain('git put out/page back while it ran')
  },
  TIMEOUT,
)

it(
  'a command that stages its output and writes on is saved',
  async () => {
    await adder('', 'cat src/a.txt >> out/list; git add out/list; echo end >> out/list')
    expect(build()).not.toContain('not saved')
    expect(build()).toMatch(HIT)
    await Bun.write(at('src/a.txt'), 'b\n')
    expect(build()).not.toContain('not saved')
    expect(await list()).toBe('base b end')
  },
  TIMEOUT,
)

it(
  'a stash taken and popped before a command adds to a committed file leaves no line of the last source',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: '[ ! -f .tgit ] || { rm .tgit; git stash -q; git stash pop -q; }' }, cache: false },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt >> out/list' },
           inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out/list'] }, cache: true } } }`,
    )
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tgit'), '')
    build()
    expect(await list()).toBe('base b')
    build()
    expect(await list()).toBe('base b')
  },
  TIMEOUT,
)

it(
  'a dist git puts back between the look at it and its save is not saved',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    const { own } = OutputGuard.prototype
    const spy = spyOn(OutputGuard.prototype, 'own').mockImplementation(async function (
      this: OutputGuard,
      key: string,
    ) {
      const mine = await own.call(this, key)
      await rm(at('out/list'))
      git(root, 'checkout', '-q', 'out/list')
      return mine
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    expect(await list()).toBe('base')
    build()
    expect(await list()).toBe('b')
  },
  TIMEOUT,
)

it(
  'a file staged while vx lists the files builds no finished package again',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await Bun.write(at('other'), 'x')
    const real = Bun.which('git')
    await Bun.write(
      at('.tgit/git'),
      `#!/bin/sh\ncase "$*" in *status*) ${real} "$@"; r=$?; env -i ${real} -C ${root} add other; exit $r;; esac\nexec ${real} "$@"\n`,
    )
    await chmod(at('.tgit/git'), 0o755)
    const r = vxSync(root, ['run', 'build'], {
      env: { PATH: `${at('.tgit')}:${process.env.PATH}` },
    })
    expect(git(root, 'status', '--short')).toContain('A  other')
    expect(r.text).toMatch(HIT)
  },
  TIMEOUT,
)

for (const again of ['', ', retries: 1'])
  it(
    `text thrown away with git checkout while a build runs stays away${again}`,
    async () => {
      // The command stands in for the user, then fails.
      await adder(
        again,
        `t=$(grep -v ^LIST out/list); echo "$t" > out/list; echo "LIST $(cat src/a.txt)" >> out/list; if [ -f .tgit ]; then sh .tgit; rm .tgit; exit ${again === '' ? 0 : 1}; fi`,
      )
      await Bun.write(at('out/list'), 'typed\n')
      build()
      expect(await list()).toBe('typed LIST a')
      await Bun.write(at('src/a.txt'), 'b\n')
      await Bun.write(at('.tgit'), 'git checkout -q -- out/list\n')
      build()
      await Bun.write(at('src/a.txt'), 'a\n')
      build()
      expect(await list()).toBe('base LIST a')
    },
    TIMEOUT,
  )

it(
  'a command that writes in the moment vx laid its start keeps the file it made again',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    await rm(at('out/list'))
    await Bun.write(at('src/a.txt'), 'bb\n')
    const { noteLeft } = OutputGuard.prototype
    // One inode, one millisecond: only size and date tell the write.
    const spy = spyOn(OutputGuard.prototype, 'noteLeft').mockImplementation(function (
      this: OutputGuard,
      passed: boolean,
    ) {
      const { starts } = this as unknown as { starts?: Map<string, { at?: string }> }
      for (const [abs, start] of starts ?? []) start.at = identityOf(lstatSync(abs))
      return noteLeft.call(this, passed)
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    expect(await list()).toBe('bb')
  },
  TIMEOUT,
)

it(
  'each file a branch switch brings during a run is asked for, not the first alone',
  async () => {
    await adder('', 'git switch -q other; echo mine > out/x1; cat src/a.txt > out/list')
    git(root, 'switch', '-q', '-c', 'other')
    await Bun.write(at('out/x1'), 'theirs')
    await Bun.write(at('out/x2'), 'theirs')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'other')
    git(root, 'switch', '-q', '-')
    expect(build()).toContain('not saved')
  },
  TIMEOUT,
)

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
  'a committed file git puts back under a build that then adds to it is not saved',
  async () => {
    // The command stands in for the user who runs git between its two writes.
    await adder(
      '',
      'cat src/a.txt > out/list; if [ -f .tgit ]; then rm .tgit; git checkout -q -- out/list; fi; echo tail >> out/list',
    )
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('git changed out/list while it ran')
    build()
    expect(await list()).toBe('b tail')
  },
  TIMEOUT,
)

it(
  'a note a power cut left as zeros still tells the result from an edit',
  async () => {
    await adder('', 'cat src/a.txt >> out/list')
    build()
    expect(await list()).toBe('base a')
    // ext4 keeps the size and dates of what it had not written yet.
    const zero = async (file: string, from = 0): Promise<void> => {
      const bytes = new Uint8Array(await Bun.file(file).arrayBuffer())
      await Bun.write(file, bytes.fill(0, from))
    }
    await zero(at('out/list'), 5)
    const notes = at('.vx/cache/committed')
    for (const e of await readdir(notes, { withFileTypes: true }))
      if (e.isFile()) await zero(path.join(notes, e.name))
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await list()).toBe('base b')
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

for (const [what, act, file, held] of [
  ['taken from another branch', 'git checkout -q mate -- out/page', 'out/page', 'mate'],
  ['changed by a pull that stops at a conflict', 'git merge -q mate || true', 'out/page', 'mate'],
  ['added by a pull that stops at a conflict', 'git merge -q mate || true', 'out/new', 'mate'],
] as const)
  it(
    `a page ${what} while an attempt fails stays so, and the task is not retried`,
    async () => {
      await adder(
        ', retries: 1',
        'cat src/a.txt >> out/list; if [ -f .tgit ]; then sh .tgit; rm .tgit; exit 1; fi',
      )
      git(root, 'checkout', '-q', '-b', 'mate')
      await Bun.write(at(file), 'mate\n')
      await Bun.write(at('note'), 'mate\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'mate')
      git(root, 'checkout', '-q', '-')
      await Bun.write(at('note'), 'mine\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'mine')
      await Bun.write(at('.tgit'), `${act}\n`)
      expect(build()).toContain(`r#build is not retried: git changed ${file}`)
      expect(await readFile(at(file), 'utf8')).toBe(`${held}\n`)
    },
    TIMEOUT,
  )

for (const [what, act] of [
  ['taken from another branch', 'git checkout -q mate -- out/list'],
  ['merged by a pull that stops at a conflict', 'git merge -q mate || true'],
] as const)
  it(
    `a page ${what} while a build runs is in no entry`,
    async () => {
      // The command stands in for the user first, then rewrites its own line in place.
      await adder(
        '',
        'if [ -f .tgit ]; then sh .tgit; rm .tgit; fi; t=$(grep -v ^LIST out/list); echo "$t" > out/list; echo "LIST $(cat src/a.txt)" >> out/list',
      )
      await Bun.write(at('out/list'), 'top\n\n\n\nbase\nLIST a\n')
      git(root, 'commit', '-q', '-am', 'lines')
      git(root, 'checkout', '-q', '-b', 'mate')
      await Bun.write(at('out/list'), 'theirs\n\n\n\nbase\nLIST a\n')
      await Bun.write(at('note'), 'theirs\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'mate')
      git(root, 'checkout', '-q', '-')
      await Bun.write(at('out/list'), 'top\n\n\n\nmine\n\n\nLIST a\n')
      await Bun.write(at('note'), 'mine\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'mine')
      await Bun.write(at('src/a.txt'), 'b\n')
      await Bun.write(at('.tgit'), `${act}\n`)
      expect(build()).toContain('git changed out/list while it ran')
      expect(await list()).toStartWith('theirs')
      build()
      expect(await list()).toStartWith('theirs')
      git(root, 'checkout', '-q', '-f', 'HEAD', '--', '.')
      await Bun.write(at('src/a.txt'), 'b\n')
      build()
      expect(await list()).toStartWith('top')
    },
    TIMEOUT,
  )

it(
  'a page saved while the second of two tasks fills their committed folder is kept beside',
  async () => {
    // `toc` stands in for the user who saves their page while it runs.
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cp src/a.txt out/list' },
           inputs: { files: ['src/a.txt'] }, outputs: { files: ['out/**'] }, cache: true },
         build: { dependsOn: ['gen'],
           exec: { command: 'cp src/b.txt out/toc; if [ -f .tsave ]; then rm .tsave; echo mine > out/page; fi' },
           inputs: { files: ['src/b.txt'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    for (const f of ['src/a.txt', 'src/b.txt', 'out/list', 'out/toc', 'out/page'])
      await Bun.write(at(f), 'a\n')
    await writeLocalWorkspace(root)
    await Bun.write(
      at('.vx/workspace.ts'),
      'export default { run: { rules: { exclusiveOutputs: false } } }\n',
    )
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two')
    build()
    for (const f of ['src/a.txt', 'src/b.txt']) await Bun.write(at(f), 'b\n')
    await Bun.write(at('.tsave'), '')
    build()
    expect(await readFile(at('out/page'), 'utf8')).toBe('mine\n')
    await Bun.write(at('src/a.txt'), 'c\n')
    expect(build()).toContain('what it held is kept: .vx/cache/committed/replaced/out/page')
    expect(await readFile(at('.vx/cache/committed/replaced/out/page'), 'utf8')).toBe('mine\n')
  },
  TIMEOUT,
)

it(
  'a pull that conflicts in the very page a build rewrites puts no conflict marks in an entry',
  async () => {
    // The command stands in for the user first, then rewrites its own line in place.
    await adder(
      '',
      'if [ -f .tgit ]; then rm .tgit; git merge -q mate; fi; t=$(grep -v ^LIST out/list); echo "$t" > out/list; echo "LIST $(cat src/a.txt)" >> out/list',
    )
    git(root, 'checkout', '-q', '-b', 'mate')
    await Bun.write(at('out/list'), 'theirs\n')
    git(root, 'commit', '-q', '-am', 'mate')
    git(root, 'checkout', '-q', '-')
    await Bun.write(at('out/list'), 'mine\n')
    git(root, 'commit', '-q', '-am', 'mine')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('git changed out/list while it ran')
    expect(await list()).toContain('<<<<<<<')
    git(root, 'merge', '--abort')
    build()
    expect(await list()).toBe('mine LIST a')
  },
  TIMEOUT,
)

it(
  "a kept copy of an edit that a power cut left as zeros is not laid over the user's text",
  async () => {
    await adder('', 'cat src/a.txt >> out/list')
    build()
    await appendFile(at('out/list'), 'mine\n')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await list()).toBe('base a mine b')
    const notes = at('.vx/cache/committed')
    const copies = (await readdir(notes)).filter((f) => f.endsWith('.start'))
    expect(copies.length).toBe(1)
    const copy = path.join(notes, copies[0]!)
    await Bun.write(copy, new Uint8Array(Bun.file(copy).size))
    // The lines after the edit can no longer be told from it: they stay.
    await Bun.write(at('src/a.txt'), 'c\n')
    build()
    expect(await list()).toBe('base a mine b c')
    await Bun.write(at('src/a.txt'), 'd\n')
    build()
    expect(await list()).toBe('base a mine b d')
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

it(
  'a committed page deleted by hand leaves the start of the ones that are there',
  async () => {
    await adder()
    build()
    await rm(at('out/page'))
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await list()).toBe('base b')
    expect(build()).toMatch(HIT)
    await rm(at('out'), { recursive: true })
    build()
    expect(await list()).toBe('base b')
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

it('git is asked once which of many staged files some commit holds', async () => {
  const files = Array.from({ length: 30 }, (_, i) => at(`many/f${i}`))
  for (const f of files) await Bun.write(f, `${f}\n`)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'many')
  await Bun.sleep(20)
  const begun = Date.now()
  // The clock of the disk ticks behind.
  await Bun.sleep(20)
  for (const f of files.slice(1)) await Bun.write(f, `new ${f}\n`)
  git(root, 'add', '-A')
  const staged = new Map(
    files.map((f) => [f, git(root, 'rev-parse', `:${path.relative(root, f)}`).trim()]),
  )
  const spawned = spyOn(Bun, 'spawnSync')
  try {
    // Written since the run began, an object is in no commit: no walk of the history.
    expect([...ofACommit(root, new Map([...staged].slice(1)), begun)]).toEqual([])
    expect(spawned.mock.calls.length).toBe(1)
    spawned.mockClear()
    expect([...ofACommit(root, staged, Date.now())]).toEqual([files[0]!])
    expect(spawned.mock.calls.length).toBe(2)
  } finally {
    spawned.mockRestore()
  }
})

it(
  'a committed link a retry makes again is saved',
  async () => {
    await adder(
      ', retries: 1',
      'ln -sfn "$(cat src/a.txt)" out/cur; if [ -f .tfail ]; then rm .tfail; exit 1; fi',
    )
    await rm(at('out/cur'), { force: true })
    await symlink('x', at('out/cur'))
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'link')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tfail'), '')
    expect(build()).not.toContain('not saved')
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

it(
  'a committed page nothing builds stays deleted beside a build that keeps its outputs',
  async () => {
    await adder('', 'cp src/a.txt out/list', ', clean: false')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    await rm(at('out/page'))
    for (const text of [undefined, undefined, 'c\n']) {
      if (text !== undefined) await Bun.write(at('src/a.txt'), text)
      build()
      expect(readdirSync(at('out'))).toEqual(['list'])
    }
  },
  TIMEOUT,
)

it.each(['', ', clean: false'])(
  'a build that turns a committed folder into a file is cached%s',
  async (kept) => {
    await adder('', 'rm -rf out; mkdir out; cp src/a.txt out/pages', kept)
    await rm(at('out/page'))
    await Bun.write(at('out/pages/old'), 'old\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'a folder')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    build()
    expect(build()).toMatch(HIT)
    expect(await readFile(at('out/pages'), 'utf8')).toBe('b\n')
  },
  TIMEOUT,
)

it(
  'a cached formatter over the committed files of a generator that declares nothing is a hit once built',
  async () => {
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cp schema out/api' }, inputs: { files: ['schema'] } },
         fmt: { exec: { command: 'sed -i.t s/^/fmt-/ out/api; rm out/api.t; echo x >> .tran' }, dependsOn: ['gen'], inputs: { files: ['rules'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('schema'), 'a\n')
    await Bun.write(at('rules'), 'r\n')
    await Bun.write(at('out/api'), 'fmt-a\n')
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'formatted')
    const fmt = async (): Promise<[string, string]> => {
      const said = vxSync(root, ['run', 'fmt']).text
      expect(await readFile(at('out/api'), 'utf8')).toBe('fmt-a\n')
      return [await readFile(at('.tran'), 'utf8'), said]
    }
    expect((await fmt())[1]).not.toContain('not saved')
    expect((await fmt())[0]).toBe('x\n')
    // As a fresh checkout has it.
    await rm(at('out/api'))
    git(root, 'checkout', '-q', '.')
    expect((await fmt())[0]).toBe('x\n')
  },
  TIMEOUT,
)

// The task failed as an internal error before its command began.
it('a committed output folder removed while git is asked for its files is made again', async () => {
  await adder()
  const clean = (): void => rmSync(at('out'), { recursive: true, force: true })
  const oid = git(root, 'rev-parse', 'HEAD:out/page').trim()
  class Cleaned extends Map<string, string> {
    override *[Symbol.iterator](): MapIterator<[string, string]> {
      yield* super[Symbol.iterator]()
      clean()
    }
  }
  writeBlobsTo(new Cleaned([[at('out/page'), `100644:${oid}`]]), (abs) => {
    clean()
    return abs
  })
  expect(readFileSync(at('out/page'), 'utf8')).toBe('page\n')
})

it(
  "a committed output git wrote after vx looked, laid before the task's dependency is over, is a hit",
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
        check: { exec: { command: 'sleep 0.3; cat src/a.txt' }, inputs: { files: ['src/**'] },
          outputs: { files: [] }, cache: true },
        build: { dependsOn: ['check'], exec: { command: 'cat src/a.txt > out/list' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/list'] }, cache: true },
      } }\n`,
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'one')
    build()
    git(root, 'checkout', '-q', '-b', 'other')
    await Bun.write(at('src/a.txt'), 'two\n')
    build()
    git(root, 'commit', '-q', '-a', '-m', 'two')
    git(root, 'checkout', '-q', '-')
    // The disk's clock ahead of vx's, as in a container on a laptop.
    const now = Date.now
    const behind = spyOn(Date, 'now').mockImplementation(() => now() - 60_000)
    try {
      const { outcomes } = await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
    } finally {
      behind.mockRestore()
    }
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'a task built on an uncached one that keeps its committed folder is saved',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
        gen: { exec: { command: 'cat src/a.txt > out/.t; cat out/.t > out/list; rm out/.t' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/**'], clean: false } },
        build: { dependsOn: ['gen'], exec: { command: 'mkdir -p .tdist; cat out/list > .tdist/o' },
          inputs: { files: ['src/**'] }, outputs: { files: ['.tdist/**'] }, cache: true },
      } }\n`,
    )
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    const said = build()
    expect(said).not.toContain('was changed while it ran')
    expect(said).toMatch(HIT)
  },
  TIMEOUT,
)
