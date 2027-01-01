// A project inside a submodule or an embedded repository. The workspace
// repository's `git ls-files` holds the nested repository as ONE entry (a
// gitlink, or `dir/` for an untracked one) and none of its files, so the
// project's partition of the workspace-wide enumeration was empty: `inputs
// matched no files`, a key that never moved, and a stale hit under a green run
// after the project's source changed (reproduced 2026-09-16). Such a project
// gets no partition; its own repository's git enumerates it.
//
// The other direction: a nested repository INSIDE a project (a vendored
// submodule under `**`). The same one entry stood for its whole tree, and a
// directory is no input, so its files never reached the key: an edit there
// was a green hit on the old output while `git status` named the path
// (2026-09-27, A-1). Its entry is replaced by what its own git lists.

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GitFilesCache, populateGitFilesCache } from '../src/cache/git-inputs.js'
import { addedInput, resolveInputs } from '../src/cache/inputs.js'
import type { Logger } from '../src/report/index.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { BIN } from './helpers/vx.js'
import { run } from './helpers/orchestrator.js'
import { addProject, git, gitInit, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const TIMEOUT = 60_000
const silent = new Proxy({}, { get: () => () => undefined }) as Logger
const CLI = path.join(import.meta.dir, 'helpers', 'vx-locked.ts')

function initRepo(dir: string): void {
  gitInit(dir)
}

const CONFIG = `export default {
  tasks: {
    build: {
      exec: { command: 'mkdir -p dist && cp src/x.txt dist/out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    },
  },
}`

/**
 * A workspace with three projects: `packages/a` in the workspace repository,
 * `vendor/sub/b` in an embedded repository `git add` took as a gitlink (what a
 * submodule is in the index), and `vendor/nested/c` in an embedded repository
 * left untracked.
 */
async function fixture(root: string): Promise<{ a: string; b: string; c: string }> {
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'r',
      private: true,
      workspaces: ['packages/*', 'vendor/sub/*', 'vendor/nested/*'],
    }),
  )
  initRepo(root)
  const dirs = {
    a: path.join(root, 'packages/a'),
    b: path.join(root, 'vendor/sub/b'),
    c: path.join(root, 'vendor/nested/c'),
  }
  for (const [name, dir] of Object.entries(dirs)) {
    await Bun.write(path.join(dir, 'package.json'), JSON.stringify({ name }))
    await Bun.write(path.join(dir, 'vx.config.mjs'), CONFIG)
    await Bun.write(path.join(dir, 'src/x.txt'), 'one')
  }
  for (const sub of ['vendor/sub', 'vendor/nested']) {
    initRepo(path.join(root, sub))
    git(path.join(root, sub), 'add', '-A')
    git(path.join(root, sub), 'commit', '-qm', 'init')
  }
  // `git add` of an embedded repository records a gitlink, exactly what a
  // submodule is in the index; `vendor/nested` stays untracked.
  git(root, 'add', 'package.json', 'packages', 'vendor/sub')
  git(root, 'commit', '-qm', 'init')
  return dirs
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-nested-repo-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('a project inside a nested repository', () => {
  it(
    'is enumerated by its own repository, whether the workspace holds it as a gitlink or untracked',
    async () => {
      const dirs = await fixture(root)
      const memo = new GitFilesCache()
      await populateGitFilesCache(root, [dirs.a, dirs.b, dirs.c], memo)
      // The workspace repository's project keeps its partition and its OIDs.
      expect(memo.get(dirs.a)).toContain('src/x.txt')
      expect(memo.oidsFor(dirs.a)?.has(path.join(dirs.a, 'src/x.txt'))).toBe(true)
      // The nested ones have no partition here: their listing would be empty.
      expect(memo.has(dirs.b)).toBe(false)
      expect(memo.has(dirs.c)).toBe(false)
      for (const dir of [dirs.b, dirs.c]) {
        const resolved = await resolveInputs({
          projectDir: dir,
          workspaceRoot: root,
          inputs: { files: ['src/**'] },
          ownOutputs: ['dist/**'],
          nestedProjectDirs: [],
          gitFilesCache: memo,
          envSource: {},
        })
        expect(resolved.files).toEqual([path.join(dir, 'src/x.txt')])
      }
    },
    TIMEOUT,
  )

  it(
    "is listed by its own index when a hook's GIT_INDEX_FILE or GIT_DIR names the workspace's",
    async () => {
      // The project's own listing inherited a pre-commit hook's location
      // variables and read the workspace repository's index: a file its own
      // repository tracks under an ignore rule left the inputs (a stale hit).
      const dirs = await fixture(root)
      for (const sub of ['vendor/sub', 'vendor/nested']) {
        const repo = path.join(root, sub)
        await Bun.write(path.join(repo, '.gitignore'), '*.gen\n')
        const project = sub === 'vendor/sub' ? 'b' : 'c'
        await Bun.write(path.join(repo, project, 'src/keep.gen'), 'one')
        git(repo, 'add', '-f', '.gitignore', `${project}/src/keep.gen`)
        git(repo, 'commit', '-qm', 'gen')
      }
      for (const [name, value] of [
        ['GIT_INDEX_FILE', path.join(root, '.git', 'index')],
        ['GIT_DIR', path.join(root, '.git')],
      ] as const) {
        process.env[name] = value
        try {
          const memo = new GitFilesCache()
          await populateGitFilesCache(root, [dirs.a, dirs.b, dirs.c], memo)
          for (const dir of [dirs.b, dirs.c]) {
            const resolved = await resolveInputs({
              projectDir: dir,
              workspaceRoot: root,
              inputs: { files: ['src/**'] },
              ownOutputs: ['dist/**'],
              nestedProjectDirs: [],
              gitFilesCache: memo,
              envSource: {},
            })
            expect(resolved.files).toEqual([
              path.join(dir, 'src/keep.gen'),
              path.join(dir, 'src/x.txt'),
            ])
          }
        } finally {
          delete process.env[name]
        }
      }
    },
    TIMEOUT,
  )

  it(
    "sees a file added during the run by its own index under a hook's GIT_INDEX_FILE",
    async () => {
      // `addedInput`'s git listing inherited the hook's variables and read
      // the workspace repository's index: a file the nested repository
      // tracks under an ignore rule, added while the task ran, was not seen
      // and the entry was saved under a key without it.
      const dirs = await fixture(root)
      const repo = path.join(root, 'vendor/sub')
      await Bun.write(path.join(repo, '.gitignore'), '*.gen\n')
      git(repo, 'add', '.gitignore')
      git(repo, 'commit', '-qm', 'ignore')
      const resolved = await resolveInputs({
        projectDir: dirs.b,
        workspaceRoot: root,
        inputs: { files: ['src/**'] },
        ownOutputs: ['dist/**'],
        nestedProjectDirs: [],
        envSource: {},
      })
      const listedAt = Date.now() - 1000
      const added = path.join(dirs.b, 'src/keep.gen')
      await Bun.write(added, 'one')
      git(repo, 'add', '-f', 'b/src/keep.gen')
      process.env['GIT_INDEX_FILE'] = path.join(root, '.git', 'index')
      try {
        expect(addedInput(resolved.listings, new Set(resolved.files), listedAt)).toBe(added)
      } finally {
        delete process.env['GIT_INDEX_FILE']
      }
    },
    TIMEOUT,
  )

  it(
    'a change to its source is a miss, not a stale hit',
    async () => {
      const dirs = await fixture(root)
      await writeLocalWorkspace(root)
      const run = (): string => {
        const p = Bun.spawnSync({
          cmd: ['bun', CLI, 'run', 'build', '--all'],
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        })
        return new TextDecoder().decode(p.stdout) + new TextDecoder().decode(p.stderr)
      }
      const cold = run()
      expect(cold).not.toContain('matched no files')
      expect(cold).toMatch(/local 3↑/)
      for (const dir of Object.values(dirs)) await Bun.write(path.join(dir, 'src/x.txt'), 'two')
      const warm = run()
      expect(warm).toMatch(/local 3↑/)
      for (const dir of Object.values(dirs)) {
        expect(await readFile(path.join(dir, 'dist/out.txt'), 'utf8')).toBe('two')
      }
    },
    TIMEOUT,
  )
})

/**
 * `packages/a` holding two nested repositories its task reads under `**`:
 * `vendor/lib` taken as a gitlink, `vendor/loose` left untracked, and
 * `vendor/empty`, a gitlink whose repository is not there (a submodule never
 * initialised).
 */
async function vendoredFixture(root: string): Promise<string> {
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
  )
  initRepo(root)
  const a = path.join(root, 'packages/a')
  await Bun.write(path.join(a, 'package.json'), JSON.stringify({ name: 'a' }))
  await Bun.write(
    path.join(a, 'vx.config.mjs'),
    `export default {
      tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cat vendor/lib/x.txt vendor/loose/y.txt > dist/out.txt' },
          inputs: { files: ['**/*'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }`,
  )
  await Bun.write(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  for (const [sub, file] of [
    ['vendor/lib', 'x.txt'],
    ['vendor/loose', 'y.txt'],
    ['vendor/empty', 'z.txt'],
  ] as const) {
    await Bun.write(path.join(a, sub, file), 'one')
    initRepo(path.join(a, sub))
    git(path.join(a, sub), 'add', '-A')
    git(path.join(a, sub), 'commit', '-qm', 'init')
  }
  git(root, 'add', '.gitignore', 'package.json', 'packages/a/package.json')
  git(root, 'add', 'packages/a/vx.config.mjs', 'packages/a/vendor/lib', 'packages/a/vendor/empty')
  git(root, 'commit', '-qm', 'init')
  await rm(path.join(a, 'vendor/empty'), { recursive: true, force: true })
  await mkdir(path.join(a, 'vendor/empty'))
  return a
}

describe('a nested repository inside a project', () => {
  it(
    'lists its files through its own git, gitlink or untracked, with no index OID',
    async () => {
      const a = await vendoredFixture(root)
      for (const workspaceWide of [false, true]) {
        const memo = new GitFilesCache()
        await populateGitFilesCache(root, [a], memo, workspaceWide)
        expect(memo.get(a)).toEqual([
          'package.json',
          'vendor/lib/x.txt',
          'vendor/loose/y.txt',
          'vx.config.mjs',
        ])
        const oids = memo.oidsFor(a)
        expect(oids?.has(path.join(a, 'package.json'))).toBe(true)
        expect(oids?.has(path.join(a, 'vendor/lib/x.txt'))).toBe(false)
      }
      // The per-project spawn a re-enumeration takes lists them the same way.
      const resolved = await resolveInputs({
        projectDir: a,
        workspaceRoot: root,
        inputs: { files: ['vendor/**'] },
        ownOutputs: ['dist/**'],
        nestedProjectDirs: [],
        envSource: {},
      })
      expect(resolved.files).toEqual([
        path.join(a, 'vendor/lib/x.txt'),
        path.join(a, 'vendor/loose/y.txt'),
      ])
    },
    TIMEOUT,
  )

  it(
    "is listed by its own index when a hook's GIT_INDEX_FILE or GIT_DIR names the outer one",
    async () => {
      // A pre-commit hook runs vx with git's location variables set for the
      // OUTER repository. The nested listing inherited them and read the outer
      // index, so a file the nested repository tracks under an ignore rule
      // fell out of the inputs: its edits were a stale hit.
      const a = await vendoredFixture(root)
      const lib = path.join(a, 'vendor/lib')
      await Bun.write(path.join(lib, '.gitignore'), '*.gen\n')
      await Bun.write(path.join(lib, 'keep.gen'), 'one')
      git(lib, 'add', '-f', '.gitignore', 'keep.gen')
      git(lib, 'commit', '-qm', 'gen')
      for (const [name, value] of [
        ['GIT_INDEX_FILE', path.join(root, '.git', 'index')],
        ['GIT_DIR', path.join(root, '.git')],
      ] as const) {
        const memo = new GitFilesCache()
        process.env[name] = value
        try {
          await populateGitFilesCache(root, [a], memo)
        } finally {
          delete process.env[name]
        }
        expect(memo.get(a)).toContain('vendor/lib/keep.gen')
      }
    },
    TIMEOUT,
  )

  it(
    'an edit inside it is a miss, not a stale hit',
    async () => {
      const a = await vendoredFixture(root)
      await writeLocalWorkspace(root)
      const run = (): string => {
        const p = Bun.spawnSync({
          cmd: ['bun', CLI, 'run', 'build', '--all'],
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        })
        return new TextDecoder().decode(p.stdout) + new TextDecoder().decode(p.stderr)
      }
      expect(run()).toMatch(/local 1↑/)
      expect(run()).toMatch(/local 1✓/)
      for (const [sub, file] of [
        ['vendor/lib', 'x.txt'],
        ['vendor/loose', 'y.txt'],
      ] as const) {
        await Bun.write(path.join(a, sub, file), `two ${sub}`)
        expect(run()).toMatch(/local 1↑/)
      }
      expect(await readFile(path.join(a, 'dist/out.txt'), 'utf8')).toBe(
        'two vendor/libtwo vendor/loose',
      )
    },
    TIMEOUT,
  )
})

// Git passes by such a folder's `.git`, and the repository above answers with
// `./` alone: `vx lock` asked there without end, and no file in it was an input.
it.each([
  ['only a HEAD', ['HEAD']],
  ['no `objects`', ['HEAD', 'refs/x']],
])(
  'a new folder whose `.git` holds %s is locked, and an edit in it is built',
  async (_, names) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-broken-git-'))
    const at = (rel: string): string => path.join(root, rel)
    const vx = (...args: string[]): string => {
      const p = Bun.spawnSync({
        cmd: ['bun', BIN, ...args],
        cwd: root,
        env: { ...process.env, VX_CACHE_DIR: at('.vx/cache') },
        timeout: 20_000,
      })
      const out = `${p.stdout.toString()}${p.stderr.toString()}`
      expect(p.exitCode, out).toBe(0)
      return out
    }
    try {
      await Bun.write(at('package.json'), '{"name":"r","private":true}')
      await Bun.write(at('.vx/workspace.ts'), 'export default {}')
      await Bun.write(at('.gitignore'), '.vx/cache/\ndist/\n')
      await Bun.write(at('src/x.txt'), 'x')
      await Bun.write(at('vx.config.mjs'), CONFIG)
      initRepo(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'one')
      await Bun.write(at('src/b/y'), 'one')
      // And one with a project below it, beside one git ignores.
      for (const name of names)
        for (const dir of ['src/b', 'lib'])
          await Bun.write(at(`${dir}/.git/${name}`), 'ref: refs/heads/main\n')
      for (const p of ['pkg', 'dist/old']) {
        await Bun.write(at(`lib/${p}/src/x.txt`), 'x')
        await Bun.write(at(`lib/${p}/vx.config.mjs`), CONFIG)
      }
      vx('lock')
      expect(vx('run', 'build', '--all')).toMatch(/local 2↑/)
      await Bun.write(at('lib/pkg/src/x.txt'), 'two')
      expect(vx('run', 'lib/pkg#build')).toMatch(/local 1↑/)
      await Bun.write(at('src/b/dist/log'), 'ignored')
      expect(vx('run', 'build')).toMatch(/local 1✓/)
      await Bun.write(at('src/b/y'), 'two')
      expect(vx('run', 'build')).toMatch(/local 1↑/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TIMEOUT,
)

// A step that moved git's HEAD (a submodule checked out, a merge) ended before the
// build's key was taken, but git was asked what moved since the run began: never
// saved on a fresh CI checkout.
describe.each([
  ['a repository in the package', 'packages/app/vendor'],
  ['the workspace', '.'],
])('a build behind a step that switches the branch of %s', (_, at) => {
  let root: string
  let repo: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-switched-by-step-' })
    repo = path.join(root, at)
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  async function builds(command: string): Promise<(string | undefined)[]> {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: {
        get: { exec: { command: 'git -C ${repo} checkout -q v2; sleep 0.01' }, inputs: { files: ['src'] } },
        build: { dependsOn: ['get'], cache: true, exec: { command: ${JSON.stringify(command)} },
          inputs: { files: ['vendor/**'] }, outputs: { files: ['dist/**'] } } } }`,
      files: { src: '1', '.gitignore': 'dist\n', 'vendor/f': 'v1\n' },
    })
    gitInitCommit(repo)
    if (at !== '.') gitInitCommit(root)
    git(repo, 'tag', 'v1')
    await Bun.write(path.join(dir, 'vendor/g'), 'v2\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'v2')
    git(repo, 'tag', 'v2')
    const statuses = []
    for (let i = 0; i < 2; i++) {
      // As a fresh checkout has it.
      git(repo, 'checkout', '-q', 'v1')
      const r = await run({ cwd: root, tasks: ['build'], log: silent, handleSignals: false })
      expect(r.ok).toBe(true)
      statuses.push(r.outcomes.find((o) => o.node.id === 'app#build')?.status)
      expect(await readFile(path.join(dir, 'dist/o'), 'utf8')).toBe('v1\nv2\n')
    }
    return statuses
  }

  it('is saved in that run', async () => {
    expect(await builds('mkdir -p dist; cat vendor/* > dist/o')).toEqual(['success', 'cache-hit'])
  })

  it('is not saved when git switches there and back during it', async () => {
    const away = `git -C ${repo} checkout -q v1; git -C ${repo} checkout -q v2`
    expect(await builds(`mkdir -p dist; ${away}; cat vendor/* > dist/o`)).toEqual([
      'success',
      'success',
    ])
  })
})
