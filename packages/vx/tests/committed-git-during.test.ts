// What a run does over committed outputs while git changes them, or its index:
// what is staged, switched to, laid and left alone meanwhile stays right.

import { cpSync, existsSync, lstatSync, readFileSync, rmSync, readdirSync } from 'node:fs'
import { appendFile, readdir, readFile, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { ofACommit, writeBlobsTo } from '../src/cache/git-inputs.js'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { identityOf } from '../src/orchestrator/committed-notes.js'
import type { Logger } from '../src/report/index.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

const nullLogger: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

freshEach()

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
    await adder('', 'mkdir -p out; cat src/a.txt >> out/list')
    build()
    await rm(at('out/page'))
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    expect(await list()).toBe('base b')
    expect(build()).toMatch(HIT)
    // The whole folder: the command starts from nothing.
    await rm(at('out'), { recursive: true })
    build()
    expect(await list()).toBe('b')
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
    expect(spawned.mock.calls.length).toBe(3)
  } finally {
    spawned.mockRestore()
  }
})

it("a version that only a merge holds is a commit's", async () => {
  const f = at('page')
  const save = async (text: string, message: string) => {
    await Bun.write(f, text)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', message)
  }
  await save('1\n2\n3\n4\n5\n', 'base')
  git(root, 'branch', 'mate')
  await save('mine\n2\n3\n4\n5\n', 'mine')
  git(root, 'switch', '-q', 'mate')
  await save('1\n2\n3\n4\ntheirs\n', 'theirs')
  git(root, 'merge', '-q', '-m', 'merged', '-')
  const merged = git(root, 'rev-parse', ':page').trim()
  expect([...ofACommit(root, new Map([[f, merged]]), Date.now() + 1000)]).toEqual([f])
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

it(
  'text saved in a page while a build of it failed is there after the next builds',
  async () => {
    const gen = 'grep -v ^GEN out/list > .tl; echo GEN $(cat src/a.txt) >> .tl; cat .tl > out/list'
    await adder(
      '',
      `[ ! -e .tf ] || { rm .tf; echo mine > out/page; exit 1; }; ${gen}`,
      ', clean: false',
    )
    await Bun.write(at('out/list'), 'typed\nGEN a\n')
    build()
    git(root, 'add', '-A')
    await Bun.write(at('.tf'), '')
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    for (let i = 0; i < 3; i++) {
      build()
      expect(await readFile(at('out/page'), 'utf8')).toBe('mine\n')
    }
  },
  TIMEOUT,
)

// Each remakes the file with git's own bytes; `sleep`: the kernel dates files by ticks.
for (const [what, command] of [
  ['its command stages', 'rm out/list; echo base > out/list; sleep 0.05; git add out'],
  [
    'made while another git command held the index lock',
    'cp .git/index .git/index.lock; sleep 0.05; rm out/list; echo base > out/list; sleep 0.05; mv .git/index.lock .git/index; sleep 0.5; git status >/dev/null',
  ],
] as const)
  // Only Linux tells vx each time git writes its index.
  it.skipIf(process.platform !== 'linux')(
    `a committed output ${what} is saved the first time`,
    async () => {
      await adder('', command)
      expect(build()).not.toContain('not saved')
      expect(build()).toMatch(HIT)
    },
    TIMEOUT,
  )

it(
  'a page taken from another branch right after the command wrote it is not saved',
  async () => {
    // The command stands in for the user who runs git before it ends.
    await adder(
      '',
      'cat src/a.txt > .t1; mv .t1 out/list; sleep 0.1; if [ -f .tgit ]; then rm .tgit; git checkout -q other -- out/list; fi',
    )
    git(root, 'branch', 'other')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('not saved')
    expect(await list()).toBe('base')
    build()
    expect(await list()).toBe('b')
  },
  TIMEOUT,
)

it(
  'a page git puts back while an uncached task that keeps its folder runs is in no entry above it',
  async () => {
    // The command of `gen` stands in for the user who runs git before it ends.
    const mine = `inputs: { files: ['src/a.txt'] }, outputs: { files: ['out/**'], clean: false }`
    await writeLocalWorkspace(root)
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cat src/a.txt > out/list; sleep 0.1; if [ -f .tgit ]; then rm .tgit; git checkout -q -- out; fi' }, ${mine} },
         build: { dependsOn: ['gen'], exec: { command: 'mkdir -p app; cat out/list > app/list' },
           inputs: { files: ['src/b.txt'] }, outputs: { files: ['app/**'] }, cache: true } } }`,
    )
    for (const [f, text] of [
      ['src/a.txt', 'b'],
      ['src/b.txt', 'b'],
      ['out/list', 'a'],
    ] as const)
      await Bun.write(at(f), `${text}\n`)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('nothing built on it is saved')
    build()
    expect(await readFile(at('app/list'), 'utf8')).toBe('b\n')
  },
  TIMEOUT,
)

it(
  'text taken from another branch as the first of two tasks in a page ends stays',
  async () => {
    // Each task keeps the hand-written line and writes its own. The first one's
    // command stands in for the user who runs git before it ends.
    const line = (name: string, more = '') =>
      `cat out/list > .t1; grep -v ^${name} .t1 > out/list; echo ${name} $(cat src/${name}) >> out/list${more}`
    const outputs = `outputs: { files: ['out/**'] }, cache: true`
    const took = '; sleep 0.1; if [ -f .tgit ]; then rm .tgit; git checkout -q other -- out; fi'
    await writeLocalWorkspace(root)
    await Bun.write(
      at('.vx/workspace.ts'),
      'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }\n',
    )
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: '${line('gen', took)}' }, inputs: { files: ['src/gen'] }, ${outputs} },
         build: { dependsOn: ['gen'], exec: { command: '${line('toc')}' }, inputs: { files: ['src/toc'] }, ${outputs} } } }`,
    )
    await Bun.write(at('src/gen'), 'a\n')
    await Bun.write(at('src/toc'), 'a\n')
    await Bun.write(at('out/list'), 'theirs\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'theirs')
    git(root, 'branch', 'other')
    await Bun.write(at('out/list'), 'mine\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'mine')
    build()
    await Bun.write(at('src/gen'), 'b\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).toContain('not saved')
    for (const _ of [1, 2]) {
      build()
      expect(await list()).toBe('theirs gen b toc a')
    }
  },
  TIMEOUT,
)

it(
  'a page the command writes while `git add` holds the index lock is saved',
  async () => {
    await adder(
      '',
      `if [ -f .tgit ]; then rm .tgit; git add -A & while [ ! -e .git/index.lock ]; do sleep 0.01; done; cat src/a.txt > .t1; mv .t1 out/list; wait; else cat src/a.txt > out/list; fi`,
    )
    // Git reads it for a second, before it comes to `out`.
    git(root, 'config', 'filter.slow.clean', 'sleep 1; cat')
    await Bun.write(at('.gitattributes'), 'aslow filter=slow\n')
    await Bun.write(at('aslow'), 'old\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'slow')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    build()
    await Bun.write(at('src/a.txt'), 'c\n')
    await Bun.write(at('aslow'), 'new\n')
    await Bun.write(at('.tgit'), '')
    expect(build()).not.toContain('not saved')
    expect(await list()).toBe('c')
  },
  TIMEOUT,
)

it.each([
  ['beside it', false],
  ['with its deleted folder', true],
])(
  'a page saved while a hit is laid %s stays, also in the next run',
  async (_, gone) => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'mkdir -p made; cat src/a.txt > made/x; cat src/a.txt > out/list' },
         inputs: { files: ['src/**'] }, outputs: { files: ['made/**', 'out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('.gitignore'), '.vx/cache/\nmade/\n')
    await Bun.write(at('out/guide'), 'guide\n')
    vxSync(root, ['lock'])
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'guide')
    const a = await Bun.file(at('src/a.txt')).text()
    await Bun.write(at('src/a.txt'), 'bb\n')
    build()
    await Bun.write(at('src/a.txt'), a)
    build()
    await Bun.write(at('src/a.txt'), 'bb\n')
    if (gone) await rm(at('out'), { recursive: true })
    const { restoreOutputs } = Cache.prototype
    const spy = spyOn(Cache.prototype, 'restoreOutputs').mockImplementation(async function (
      this: Cache,
      ...args
    ) {
      await restoreOutputs.apply(this, args)
      await Bun.write(at('out/guide'), 'typed\n')
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    const guide = () => readFile(at('out/guide'), 'utf8')
    expect([await list(), await guide()]).toEqual(['bb', 'typed\n'])
    build()
    expect(await guide()).toBe('typed\n')
  },
  TIMEOUT,
)

it.each([
  ['a pull removes stays gone', () => git(root, 'rm', '-qrf', 'out/old'), false],
  ['an `rm` takes away comes back', () => rmSync(at('out/old'), { recursive: true }), true],
  [
    'an `rm` takes away beside a commit still in its editor comes back',
    () => {
      cpSync(at('.git/index'), at('.git/index.lock'))
      rmSync(at('out/old'), { recursive: true })
    },
    true,
  ],
])(
  'while a hit is laid, a page %s',
  async (_, take, there) => {
    await adder('', 'cat src/a.txt > out/list; mkdir -p out/old; cp src/a.txt out/old/page')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    const a = await Bun.file(at('src/a.txt')).text()
    for (const text of ['bb\n', a, 'bb\n']) {
      await Bun.write(at('src/a.txt'), text)
      build()
    }
    await Bun.write(at('src/a.txt'), a)
    const { restoreOutputs } = Cache.prototype
    let laid = 0
    const spy = spyOn(Cache.prototype, 'restoreOutputs').mockImplementation(async function (
      this: Cache,
      ...args
    ) {
      laid++
      take()
      await restoreOutputs.apply(this, args)
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    expect([laid, await list(), existsSync(at('out/old/page'))]).toEqual([1, 'a', there])
  },
  TIMEOUT,
)
