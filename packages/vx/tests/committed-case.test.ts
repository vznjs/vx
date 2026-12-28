import path from 'node:path'
import { describe, expect, it, spyOn } from 'bun:test'
import { GitFilesCache } from '../src/cache/index.js'

describe('a committed file is told by path as git compares it', () => {
  const dir = path.resolve('/w/app')
  const committed = (ignorecase: string) => {
    const cache = new GitFilesCache()
    cache.setGitVars(`core.ignorecase=${ignorecase}\n`)
    cache.noteTracked([dir], [path.join(dir, 'data/Sponsors.json')])
    return cache.committedIn(dir)
  }

  it('under core.ignorecase, a case-only rename git never saw is still committed', () => {
    // macOS: renamed in Finder, git still lists `Sponsors.json`, the disk walk
    // finds `sponsors.json`; the clean deleted it.
    expect(committed('true')(path.join(dir, 'data/sponsors.json'))).toBe(true)
  })

  it('on a case-sensitive repository the two names are two files', () => {
    expect(committed('false')(path.join(dir, 'data/sponsors.json'))).toBe(false)
  })
})

// A git that failed listed nothing, so every file read as uncommitted and an
// output clean could delete committed ones: the "never delete a committed
// file" check failed open (2026-10-28). It refuses instead.
describe('a git that cannot list the tracked files', () => {
  it('refuses, naming git, and an untracked directory lists nothing', async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
    const os = await import('node:os')
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-'))
    try {
      const git = (...args: string[]) =>
        Bun.spawnSync(['git', ...args], {
          cwd: root,
          env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        })
      git('init', '-q')
      await mkdir(path.join(root, 'dist'))
      await writeFile(path.join(root, 'dist', 'keep.txt'), 'x')
      git('add', '.')
      const keep = path.join(root, 'dist', 'keep.txt')
      expect(new GitFilesCache().committedIn(path.join(root, 'dist'))(keep)).toBe(true)
      await writeFile(path.join(root, '.git', 'index'), 'not an index, but long enough to be read')
      let said: unknown
      try {
        new GitFilesCache().committedIn(path.join(root, 'dist'))(keep)
      } catch (err) {
        said = err
      }
      expect([(said as { code?: string })?.code, (said as Error)?.message]).toEqual([
        'VX_E_GIT',
        expect.stringContaining('git ls-files failed (exit 128)'),
      ])
      // CONTROL: outside a work tree nothing is tracked, as before.
      const bare = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-bare-'))
      expect(new GitFilesCache().committedIn(bare)(path.join(bare, 'x'))).toBe(false)
      await rm(bare, { recursive: true, force: true })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// A project at a checked-out submodule's root: the workspace's enumeration
// holds the submodule as one gitlink, at the project's own directory, so no
// file under it read as committed and the output clean deleted the
// submodule's committed `dist/logo.txt` on the first run. Its own git
// answers.
describe('a project in a checked-out submodule', () => {
  it('keeps the files the submodule commits as committed, and no other', async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
    const os = await import('node:os')
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-sub-'))
    try {
      const sub = path.join(root, 'packages', 'sub')
      await mkdir(path.join(sub, 'dist'), { recursive: true })
      await writeFile(path.join(sub, 'dist', 'logo.txt'), 'x')
      Bun.spawnSync(['git', 'init', '-q'], {
        cwd: sub,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      })
      Bun.spawnSync(['git', 'add', '.'], { cwd: sub })
      await writeFile(path.join(sub, 'dist', 'out.txt'), 'y')
      const cache = new GitFilesCache()
      cache.noteTracked([root], [path.join(root, '.gitmodules'), sub])
      cache.noteGitlinks(root, [sub])
      const committed = cache.committedIn(sub)
      expect(committed(path.join(sub, 'dist', 'logo.txt'))).toBe(true)
      expect(committed(path.join(sub, 'dist', 'out.txt'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// `dist` committed as a file, then replaced by a `dist/` directory: the
// tracked path read as a gitlink, so every untracked file under it was
// "committed", kept from the output clean and folded into the key (each run
// after a save or restore restored again).
describe('a tracked file a directory replaced', () => {
  it('holds no committed file; a gitlink still does', async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
    const os = await import('node:os')
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-committed-typechange-'))
    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'user.email=a@b', '-c', 'user.name=a', ...args], {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      })
    try {
      git(root, 'init', '-q')
      await writeFile(path.join(root, 'dist'), 'a file once')
      git(root, 'add', '.')
      git(root, 'commit', '-qm', 'dist as a file')
      await rm(path.join(root, 'dist'))
      await mkdir(path.join(root, 'dist'))
      await writeFile(path.join(root, 'dist', 'out.js'), 'built')
      expect(new GitFilesCache().committedIn(root)(path.join(root, 'dist', 'out.js'))).toBe(false)
      // CONTROL: an embedded repository's gitlink still covers its files.
      const sub = path.join(root, 'vendor')
      await mkdir(sub)
      git(sub, 'init', '-q')
      await writeFile(path.join(sub, 'lib.js'), 'x')
      git(sub, 'add', '.')
      git(sub, 'commit', '-qm', 'sub')
      git(root, 'add', 'vendor')
      expect(new GitFilesCache().committedIn(root)(path.join(sub, 'lib.js'))).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// A restore asks it of each file it lays, and each asked git's list again
// about every folder above it.
it('the files of a folder share the look at the folders above, until git lists more', () => {
  const dir = path.resolve('/w/app')
  const cache = new GitFilesCache()
  cache.noteTracked([dir], [path.join(dir, 'src/a.ts')])
  const asked = spyOn(cache as unknown as { isTracked(abs: string): boolean }, 'isTracked')
  const committed = cache.committedIn(dir)
  const file = (i: number) => path.join(dir, 'dist/a/b/c', `${i}.js`)
  for (let i = 0; i < 100; i++) expect(committed(file(i))).toBe(false)
  // Each file, and the four folders once.
  expect(asked).toHaveBeenCalledTimes(104)
  expect(committed(path.join(dir, 'src/a.ts'))).toBe(true)
  asked.mockClear()
  cache.noteTracked([], [file(7)])
  expect(committed(file(7))).toBe(true)
  expect(committed(file(8))).toBe(false)
  expect(asked).toHaveBeenCalledTimes(6)
})

// After its command a step asks which pages of a shared `dist` are committed, from the workspace
// root too: git then listed every file of the repository, in a run that had asked of one project.
it('a file in a folder git was asked of needs no list of the whole repository', async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile } = await import('node:fs/promises')
  const os = await import('node:os')
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-committed-asked-')))
  const at = (rel: string) => path.join(root, rel)
  const git = (cwd: string, ...args: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.email=a@b', '-c', 'user.name=a', ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    })
  const spawns = spyOn(Bun, 'spawnSync')
  try {
    git(root, 'init', '-q')
    for (const d of ['p/src', 'p/vendor', 'q']) await mkdir(at(d), { recursive: true })
    for (const f of ['p/src/a', 'p/vendor/lib', 'q/b']) await writeFile(at(f), 'x')
    git(at('p/vendor'), 'init', '-q')
    git(at('p/vendor'), 'add', '.')
    git(at('p/vendor'), 'commit', '-qm', 'sub')
    git(root, 'add', '.')
    const cache = new GitFilesCache()
    cache.noteGitlinks(root, [at('p/vendor')])
    cache.noteTracked([at('p')], [at('p/src/a'), at('p/vendor')])
    const committed = cache.committedIn(root)
    spawns.mockClear()
    expect([committed(at('p/dist/x')), committed(at('p/src/a'))]).toEqual([false, true])
    expect(spawns).toHaveBeenCalledTimes(0)
    // CONTROL: one elsewhere, and one of a repository inside.
    expect([committed(at('q/b')), committed(at('q/c'))]).toEqual([true, false])
    expect(spawns).toHaveBeenCalledTimes(1)
    expect(committed(at('p/vendor/lib'))).toBe(true)
  } finally {
    spawns.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})
