// What git does to a committed output around and during a run (a reset, a pull,
// a checkout, a filter), and what a user saves at its edges, stays right.

import { appendFileSync, existsSync, lstatSync } from 'node:fs'
import { appendFile, chmod, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, spyOn } from 'bun:test'
import { GitFilesCache, populateGitFilesCache } from '../src/cache/git-inputs.js'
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
      git(root, ...undo)
      build()
      // As a clean checkout builds: what the task made and git held since is no edit.
      expect(await list()).toBe('base b')
      await Bun.write(at('src/a.txt'), 'c\n')
      build()
      expect(await list()).toBe('base c')
    },
    TIMEOUT,
  )

it(
  'a build stashed for a run of the older source is a hit once popped',
  async () => {
    // Writes the file whole, as a generator does.
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    git(root, 'stash', '-q')
    expect(build()).toMatch(HIT)
    git(root, 'stash', 'pop', '-q')
    expect(await list()).toBe('b')
    expect(build()).toMatch(HIT)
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

it(
  'text saved in a committed output between two failed tries is where the last one starts from',
  async () => {
    await adder(
      ', retries: 2',
      'cat src/a.txt >> out/list; if [ -f .tfail ]; then mv .tfail .again; exit 1; fi; if [ -f .again ]; then rm .again; echo junk > out/list; exit 1; fi',
    )
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tfail'), '')
    const guard = OutputGuard.prototype as unknown as { putBackFound(): void }
    const { putBackFound } = guard
    let times = 0
    const back = spyOn(guard, 'putBackFound').mockImplementation(function (this: OutputGuard) {
      putBackFound.call(this)
      if (++times === 1) appendFileSync(at('out/list'), 'mine\n')
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(back).toHaveBeenCalledTimes(2)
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
  'a page saved while a task that declares no outputs runs keeps no line of an older build',
  async () => {
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         lint: { exec: { command: 'test ! -e typed || cp typed out/page' }, inputs: { files: ['schema'] } },
         docs: { exec: { command: 'cat schema >> out/page' }, dependsOn: ['lint'], inputs: { files: ['schema'] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('schema'), 'one\n')
    await Bun.write(at('out/page'), 'hand\n')
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'page')
    // As an editor's save during `lint`.
    await Bun.write(at('typed'), 'my text\n')
    vxSync(root, ['run', 'docs'])
    expect(await readFile(at('out/page'), 'utf8')).toBe('my text\none\n')
    await rm(at('typed'))
    await Bun.write(at('schema'), 'two\n')
    vxSync(root, ['run', 'docs'])
    expect(await readFile(at('out/page'), 'utf8')).toBe('my text\ntwo\n')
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

it('an uncached command that passed stays passed where its outputs cannot be listed', async () => {
  await adder('', 'cat src/a.txt >> out/list', ', clean: false')
  const config = at('vx.config.mjs')
  await Bun.write(
    config,
    (await Bun.file(config).text())
      .replace('cache: true', 'cache: false')
      .replace("'out/**'", "'out/list', 'out/page'"),
  )
  const guard = OutputGuard.prototype as unknown as { noteLeft(passed: boolean): Promise<void> }
  const { noteLeft } = guard
  const looked = spyOn(guard, 'noteLeft').mockImplementation(async function (
    this: OutputGuard,
    passed: boolean,
  ) {
    ;(this as unknown as { globsNow(): Promise<never> }).globsNow = () =>
      Promise.reject(Object.assign(new Error('EACCES: out'), { code: 'EACCES' }))
    await noteLeft.call(this, passed)
  })
  try {
    const { outcomes } = await run({ cwd: root, tasks: ['build'], log: nullLogger })
    expect(looked).toHaveBeenCalled()
    expect(outcomes.map((o) => o.status)).toEqual(['success'])
  } finally {
    looked.mockRestore()
  }
})

it('a page a worker removed from a folder tasks share is no longer read as git holds it', async () => {
  await Bun.write(at('out/list'), 'base\n')
  const marked: string[] = []
  const gitFilesCache = {
    markWorkspaceOutputsChanged: (_: string, rels: string[]) => marked.push(...rels),
  }
  const guard = {
    committedKept: [],
    removedBefore: new Set(),
    stampedBefore: new Map([at('out/list'), at('out/gone')].map((f) => [f, {}])),
    args: { run: { workspaceRoot: root, gitFilesCache } },
  }
  expect(OutputGuard.prototype.markWent.call(guard as never)).toEqual([])
  expect(marked).toEqual(['out/gone'])
})

it(
  'a note follows a page whose change time a build moves and nothing else of',
  async () => {
    // As the sandbox does, which links each page into its own copy of the folder.
    await adder('', 'cat src/a.txt > out/list; ln out/page .tl; rm .tl')
    build()
    const st = lstatSync(at('out/page'))
    noteCommitted(root, [{ abs: at('out/page'), left: 'laid' }], undefined)
    expect(noteAt(root, at('out/page'), st)).toBeDefined()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    const now = lstatSync(at('out/page'))
    expect(now.ctimeMs).not.toBe(st.ctimeMs)
    expect(noteAt(root, at('out/page'), now)).toBeDefined()
  },
  TIMEOUT,
)

it(
  'a build over files copied with their dates in the second git looked is saved',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    // Both land in one second, past the one the files were written in.
    await Bun.sleep(1020)
    await Bun.sleep(1020 - (Date.now() % 1000))
    Bun.spawnSync(['sh', '-c', 'cp -a out out.t && rm -r out && mv out.t out'], { cwd: root })
    git(root, 'update-index', '-q', '--refresh')
    await Bun.write(at('src/new.txt'), 'n\n')
    const said = build()
    expect(said).not.toContain('was changed after')
    expect(said).toContain('1↑')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)
