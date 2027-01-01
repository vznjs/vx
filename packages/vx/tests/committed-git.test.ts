// What git does to a committed output around and during a run (a reset, a pull,
// a checkout, a filter), and what a user saves at its edges, stays right.

import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, spyOn } from 'bun:test'
import { GitFilesCache, populateGitFilesCache } from '../src/cache/git-inputs.js'
import { acquireRunLock } from '../src/orchestrator/run-lock.js'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { BIN, vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

freshEach()

for (const [what, attr] of [
  ['line ends', 'text eol=crlf'],
  ['a filter', 'filter=up'],
] as const)
  it(
    `a command that adds to a committed file git stores through ${what} keeps the result staged since`,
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
      build()
      await Bun.write(at('src/a.txt'), 'b\n')
      build()
      expect((await list()).replaceAll('\r', '')).toBe('base a b')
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
  'a committed link pointed elsewhere while its task waits is not laid over by a hit',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: '[ ! -f .ttype ] || { rm .ttype; ln -sfn list out/now; }' }, inputs: { files: ['lib/**'] }, outputs: { files: [] }, cache: true },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt > out/list' },
           inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('lib/a'), 'a')
    await symlink('page', at('out/now'))
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    build()
    git(root, 'checkout', '-q', '--', 'out')
    await Bun.write(at('.ttype'), '')
    await Bun.write(at('lib/a'), 'b')
    build()
    expect(await readlink(at('out/now'))).toBe('list')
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

// A folder git lists nothing in answers for each file in it at once, where a
// walk up per file cost a restore 20 ms of 12,000 files.
it('a folder with nothing committed answers for its files, beside ones with a committed file', () => {
  const dir = '/w/app'
  const cache = new GitFilesCache()
  cache.noteTrackedSorted([dir], '/w/', ['app/dist/a/b/kept', 'app/dist/c', 'app/distant/x'])
  const committed = cache.committedIn(dir)
  const ask = (rel: string) => committed(path.join(dir, rel))
  for (let round = 0; round < 2; round++)
    expect(
      ['dist/a/b/new', 'dist/a/b/kept', 'dist/a/new', 'dist/new', 'dist/c', 'dist/o/'].map(ask),
    ).toEqual([false, true, false, false, true, false])
  expect(['gen/one', 'gen/two', 'gen/x/one'].map(ask)).toEqual([false, false, false])
  // A list that names more is heeded, one of another git's included.
  cache.noteTrackedLater([dir], () => [path.join(dir, 'gen/two')])
  expect(['gen/one', 'gen/two'].map(ask)).toEqual([false, true])
})

it('git writing files is seen by its index, a submodule by its own', async () => {
  const top = await mkdtemp(path.join(os.tmpdir(), 'vx-git-wrote-'))
  try {
    const sub = path.join(top, 'sub')
    await mkdir(sub)
    await writeFile(path.join(sub, 'f'), 'x')
    const inSub = (...args: string[]) =>
      expect(
        Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: sub })
          .exitCode,
      ).toBe(0)
    inSub('init', '-q')
    inSub('add', '.')
    inSub('commit', '-qm', 'f')
    const cache = new GitFilesCache()
    cache.noteGitlinks(top, [sub])
    await Bun.sleep(50)
    const since = Date.now()
    await writeFile(path.join(sub, 'f'), 'longer')
    expect(cache.wroteFilesSince(since, top)).toBe(false)
    inSub('checkout', '-q', '--', 'f')
    expect(cache.wroteFilesSince(since, top)).toBe(true)
  } finally {
    await rm(top, { recursive: true, force: true })
  }
})
