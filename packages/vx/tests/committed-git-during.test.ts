// What a run does over committed outputs while git changes them, or its index:
// what is staged, switched to, laid and left alone meanwhile stays right.

import { lstatSync, readdirSync, renameSync } from 'node:fs'
import { appendFile, readdir, readFile, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, spyOn } from 'bun:test'
import { GitFilesCache, ofACommit } from '../src/cache/git-inputs.js'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import { identityOf } from '../src/orchestrator/committed-notes.js'
import type { Logger } from '../src/report/index.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { workspaceWith, writeLocalWorkspace } from './helpers/local-workspace.js'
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

it.each([
  [
    'a page no step makes stays',
    'out/hand',
    false,
    'a\ntyped\n',
    'changed while an attempt that failed ran',
  ],
  // Half written by the failed try, or typed: nothing tells, and the step's page is right.
  ["the first step's page is left aside", 'out/a.md', false, 'a\n', undefined],
  // The entry does not say which of its pages the first step made.
  [
    'a page of a step that never ran here is left aside',
    'out/hand',
    true,
    'a\n',
    'if you saved there',
  ],
])(
  'text saved while a second step fails, the first from the cache: %s',
  async (_, page, fresh, left, said) => {
    // The first try stands in for the user, who writes in a page, then fails.
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cat src/a > out/a.md' }, inputs: { files: ['src/**'] },
           outputs: { files: ['out/**'] }, cache: true },
         build: { dependsOn: ['gen'], outputs: { files: ['out/**'] }, cache: true, inputs: { files: ['b'] },
           exec: { retries: 1, command: 'cat b > out/b.md; [ ! -e .t ] || { rm .t; echo typed >> ${page}; exit 1; }' } } } }`,
    )
    for (const f of ['src/a', 'b', 'out/a.md', 'out/b.md', 'out/hand'])
      await Bun.write(at(f), 'a\n')
    await writeLocalWorkspace(root)
    await Bun.write(
      at('.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two steps')
    build()
    if (fresh) await rm(at('.vx/cache/committed'), { recursive: true })
    await Bun.write(at('b'), 'b\n')
    await Bun.write(at('.t'), '')
    const text = build()
    expect(text).toMatch(/cache +local 1↓/)
    if (said === undefined) expect(text).not.toContain('not saved')
    else expect(text).toContain(said)
    expect(await readFile(at(page), 'utf8')).toBe(left)
    expect(await readFile(at('out/b.md'), 'utf8')).toBe('b\n')
    const kept = at('.vx/cache/committed')
    const copies = (await readdir(kept, { recursive: true }))
      .filter((n) => /^(overwritten|replaced)\/.*\d$/.test(n))
      .map((n) => Bun.file(path.join(kept, n)).text())
    expect(
      page === 'out/hand' && !fresh ? 'typed' : (await Promise.all(copies)).join(''),
    ).toContain('typed')
  },
  TIMEOUT,
)

it(
  'a line saved as a second step ends stays, the first from the cache',
  async () => {
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'cat src/a > out/a.md' }, inputs: { files: ['src/**'] },
           outputs: { files: ['out/**'] }, cache: true },
         build: { dependsOn: ['gen'], outputs: { files: ['out/**'] }, cache: true, inputs: { files: ['b'] },
           exec: { command: 'cat b > out/b.md' } } } }`,
    )
    for (const f of ['src/a', 'b', 'out/a.md', 'out/b.md', 'out/hand'])
      await Bun.write(at(f), 'a\n')
    await writeLocalWorkspace(root)
    await Bun.write(
      at('.vx/workspace.mjs'),
      workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
    )
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two steps')
    build()
    await Bun.write(at('b'), 'b\n')
    const { noteLeft } = OutputGuard.prototype
    const spy = spyOn(OutputGuard.prototype, 'noteLeft').mockImplementation(async function (
      this: OutputGuard,
      passed: boolean,
    ) {
      await noteLeft.call(this, passed)
      await Bun.sleep(20)
      await appendFile(at('out/hand'), 'typed\n')
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
    const hand = () => readFile(at('out/hand'), 'utf8')
    expect(await hand()).toBe('a\ntyped\n')
    await Bun.write(at('b'), 'c\n')
    build()
    expect(await hand()).toBe('a\ntyped\n')
  },
  TIMEOUT,
)

it.each([
  ['with git stays moved', () => git(root, 'mv', 'out/list', 'out/moved'), 'moved'],
  // Git does not know its new name, so the clean takes that one.
  ['by a plain `mv` is laid back', () => renameSync(at('out/list'), at('out/moved')), 'list'],
])(
  'a committed output moved as vx writes what a build starts from: one moved %s',
  async (_, move, left) => {
    await adder('', '[ ! -e out/list ] || cat src/a.txt >> out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    const guard = OutputGuard.prototype as unknown as { writeStarts(...a: unknown[]): unknown }
    const { writeStarts } = guard
    const { isFiltered } = GitFilesCache.prototype
    let moved = false
    const spy = spyOn(guard, 'writeStarts').mockImplementation(function (this: unknown, ...args) {
      // Asked of each file right before git is asked for its bytes.
      const asked = spyOn(GitFilesCache.prototype, 'isFiltered').mockImplementation(function (
        this: GitFilesCache,
        abs,
      ) {
        if (!moved) move()
        moved = true
        return isFiltered.call(this, abs)
      })
      try {
        return writeStarts.apply(this, args)
      } finally {
        asked.mockRestore()
      }
    })
    try {
      await run({ cwd: root, tasks: ['build'], log: nullLogger })
    } finally {
      spy.mockRestore()
    }
    expect(moved).toBe(true)
    expect((await readdir(at('out'))).sort()).toEqual([left, 'page'])
  },
  TIMEOUT,
)
