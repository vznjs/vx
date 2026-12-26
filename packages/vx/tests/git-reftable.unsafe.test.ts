// A repository whose refs are in reftable storage (`git init
// --ref-format=reftable`, git 2.45). Its `.git/HEAD` reads
// `ref: refs/heads/.invalid` and its refs live in `.git/reftable/`, so any
// code that reads refs from the files answers wrong or nothing. vx asks git
// for every ref but one: the run context's HEAD reader, which reads `.git`
// to save a spawn. Each row runs the same workspace twice, files and
// reftable, and asks for the same answers; the shared store's repository
// id is read from `.git` too (`repo-id.ts`), and held the same way. Unsafe: it needs the host's git
// (2.45 or later), which CI requires with VX_REQUIRE_REFTABLE.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { GitFilesCache } from '../src/cache/git-inputs.js'
import type { RunSummary } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { lock, run } from './helpers/orchestrator.js'
import { captureGitContext, localBranchScope } from '../src/orchestrator/run-context.js'
import { repoIdOf } from '../src/workspace/repo-id.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const TIMEOUT = 60_000
const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

function gitVersion(): [number, number] | null {
  const p = Bun.spawnSync(['git', '--version'], { stdout: 'pipe', stderr: 'ignore' })
  const m = /(\d+)\.(\d+)/.exec(p.stdout.toString())
  return m === null ? null : [Number(m[1]), Number(m[2])]
}
const version = gitVersion()
const reftable = version !== null && (version[0] > 2 || (version[0] === 2 && version[1] >= 45))

it('the host git can make a reftable repository where VX_REQUIRE_REFTABLE asks', () => {
  // A skip is a silent pass: CI sets the variable, so a git too old to
  // run the rows below fails there instead of skipping them.
  if (process.env['VX_REQUIRE_REFTABLE'] === '1')
    expect({ git: version, reftable }).toEqual({ git: version, reftable: true })
})

const logger: Logger = {
  status: () => {},
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

const CONFIG = `export default {
  tasks: {
    build: {
      exec: { command: 'mkdir -p dist && cat src/x.txt > dist/out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    },
  },
}`

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

/** Two projects committed in one repository, refs in `format`, objects in `objects`; returns the root. */
async function workspace(
  format: 'files' | 'reftable',
  objects: 'sha1' | 'sha256' = 'sha1',
): Promise<string> {
  const root = await makeWorkspace({ prefix: `vx-reftable-${format}-${objects}-`, git: false })
  roots.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  for (const name of ['a', 'b']) {
    await addProject(root, name, { config: CONFIG, files: { 'src/x.txt': name } })
  }
  const git = gitIn(root)
  git('init', '-q', `--ref-format=${format}`, `--object-format=${objects}`, '-b', 'main')
  git('config', 'user.email', 'test@vx.local')
  git('config', 'user.name', 'vx test')
  await lock(root)
  git('add', '-A')
  // One date, so both formats make the same commit.
  git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'init', '--date=2026-01-01T00:00:00Z')
  return root
}

async function build(root: string): Promise<Map<string, string>> {
  const r: RunSummary = await run({ cwd: root, tasks: ['build'], log: logger })
  expect(r.ok).toBe(true)
  return new Map(r.outcomes.map((o) => [o.node.id, o.hash ?? '']))
}

describe.skipIf(!reftable)('a reftable repository', () => {
  // Git moves neither `HEAD` nor `refs/` there: a build that read another
  // branch's files was saved as this one's.
  it.each<[string, string, string, 'success' | 'cache-hit']>([
    ['a switch and back', 'git checkout -q other', 'git checkout -q main', 'success'],
    [
      'a switch and back, both dated long ago',
      'GIT_COMMITTER_DATE=2020-01-01T00:00:00Z git checkout -q other',
      'GIT_COMMITTER_DATE=2020-01-01T00:00:00Z git checkout -q main',
      'success',
    ],
    ['a stash and its pop', 'git stash -q', 'git stash pop -q', 'success'],
    ['a rebase and its abort', 'git rebase -q other', 'git rebase --abort', 'success'],
    [
      'a commit of another file',
      'echo 1 > ../../note && git add ../../note',
      'git commit -qm note',
      'cache-hit',
    ],
    ['a new branch', 'git branch new', 'true', 'cache-hit'],
  ])(
    'after %s while a build runs, the next run is as it should be',
    async (what, there, back, next) => {
      const root = await workspace('reftable')
      const git = gitIn(root)
      const command = `test ! -e ../../go || { ${there}; }; mkdir -p dist && cat src/* > dist/out.txt; test ! -e ../../go || { ${back}; }; rm -f ../../go`
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\ngo\n')
      await writeFile(
        path.join(root, 'packages/a/vx.config.mjs'),
        CONFIG.replace(/'mkdir[^']*'/, JSON.stringify(command)),
      )
      await writeFile(path.join(root, 'shared'), 'base\n')
      const stashed = path.join(root, 'packages/a/src/z.txt')
      if (what.includes('stash')) await writeFile(stashed, 'dropped')
      await lock(root)
      git('add', '-A')
      git('commit', '-qm', 'config')
      git('checkout', '-q', '-b', 'other')
      await writeFile(path.join(root, 'packages/a/src/y.txt'), 'theirs')
      await writeFile(path.join(root, 'shared'), 'theirs\n')
      git('add', '-A')
      git('commit', '-qm', 'theirs')
      git('checkout', '-q', 'main')
      if (what.includes('rebase')) {
        await writeFile(path.join(root, 'shared'), 'ours\n')
        git('commit', '-qam', 'ours')
      }
      await rm(stashed, { force: true })
      await writeFile(path.join(root, 'go'), '')
      const status = async () => {
        const r = await run({ cwd: root, tasks: ['build'], projects: ['a'], log: logger })
        return r.outcomes.map((o) => o.status)
      }
      await status()
      const out = path.join(root, 'packages/a/dist/out.txt')
      expect(await readFile(out, 'utf8')).toBe(
        next === 'cache-hit' ? 'a' : what.includes('stash') ? 'adropped' : 'atheirs',
      )
      expect(await status()).toEqual([next])
      expect(await readFile(out, 'utf8')).toBe('a')
    },
    TIMEOUT,
  )

  it('has the cache scope of its branch, none on the default one', async () => {
    const root = await workspace('reftable')
    const git = gitIn(root)
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
    expect(localBranchScope(root, undefined, {})).toBeUndefined()
    git('checkout', '-q', '-b', 'feat')
    expect(localBranchScope(root, undefined, {})).toBe('acme/app:feat')
  })

  it(
    'reports HEAD as git does, attached and detached, and never from the files',
    async () => {
      const root = await workspace('reftable')
      const git = gitIn(root)
      expect(await readFile(path.join(root, '.git', 'HEAD'), 'utf8')).toBe(
        'ref: refs/heads/.invalid\n',
      )
      const sha = git('rev-parse', 'HEAD').trim()
      expect(captureGitContext(root)).toEqual({ commitSha: sha, branch: 'main', dirty: null })
      // A `packed-refs` left by a hand migration names the branch HEAD
      // seems to point at: read as the answer, it put another commit on
      // the run.
      await writeFile(
        path.join(root, '.git', 'packed-refs'),
        `${'1'.repeat(40)} refs/heads/.invalid\n`,
      )
      expect(captureGitContext(root).commitSha).toBe(sha)
      git('checkout', '-q', '--detach')
      expect(captureGitContext(root)).toEqual({ commitSha: sha, branch: null, dirty: null })
    },
    TIMEOUT,
  )

  it(
    'keys every task as the files repository does, and hits on the second run',
    async () => {
      const files = await build(await workspace('files'))
      const root = await workspace('reftable')
      const keys = await build(root)
      expect(Object.fromEntries(keys)).toEqual(Object.fromEntries(files))
      const r = await run({ cwd: root, tasks: ['build'], log: logger })
      expect(r.outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
    },
    TIMEOUT,
  )

  it(
    'selects --affected from the reftable history',
    async () => {
      const root = await workspace('reftable')
      const git = gitIn(root)
      await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'a2')
      git('commit', '-qam', 'edit a')
      const p = Bun.spawnSync(
        [process.execPath, BIN, 'run', 'build', '--affected=HEAD~1', '--dry'],
        {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, NO_COLOR: '1', CI: '' },
        },
      )
      const out = p.stdout.toString() + p.stderr.toString()
      expect(p.exitCode).toBe(0)
      expect(out).toContain('a#build')
      expect(out).not.toContain('b#build')
    },
    TIMEOUT,
  )

  it(
    'names the shared store as the files repository does, and none when shallow',
    async () => {
      const files = await workspace('files')
      const id = await repoIdOf(files)
      const clone = path.join(os.tmpdir(), `vx-reftable-clone-${process.pid}-${Date.now()}`)
      const shallow = `${clone}-shallow`
      roots.push(clone, shallow)
      const git = gitIn(os.tmpdir())
      git('clone', '-q', '--ref-format=reftable', files, clone)
      git('clone', '-q', '--ref-format=reftable', '--depth=1', `file://${files}`, shallow)
      for (const dir of [clone, shallow]) gitIn(dir)('remote', 'remove', 'origin')
      expect(await readFile(path.join(clone, '.git', 'HEAD'), 'utf8')).toBe(
        'ref: refs/heads/.invalid\n',
      )
      expect([id, await repoIdOf(clone), await repoIdOf(shallow)]).toEqual([
        expect.stringMatching(/^[0-9a-f]{16}$/),
        id,
        null,
      ])
    },
    TIMEOUT,
  )

  it(
    'works in a linked worktree of a reftable repository',
    async () => {
      const root = await workspace('reftable')
      const git = gitIn(root)
      const wt = path.join(os.tmpdir(), `vx-reftable-wt-${process.pid}-${Date.now()}`)
      roots.push(wt)
      git('worktree', 'add', '-q', wt, '-b', 'side')
      const sha = gitIn(wt)('rev-parse', 'HEAD').trim()
      expect(captureGitContext(wt)).toEqual({ commitSha: sha, branch: 'side', dirty: null })
      const keys = await build(wt)
      expect([...keys.values()].every((k) => /^[0-9a-f]{16}$/.test(k))).toBe(true)
      await mkdir(path.join(wt, 'packages', 'a', 'src'), { recursive: true })
      await writeFile(path.join(wt, 'packages', 'a', 'src', 'x.txt'), 'a3')
      const moved = await build(wt)
      expect(moved.get('a#build')).not.toBe(keys.get('a#build'))
      expect(moved.get('b#build')).toBe(keys.get('b#build'))
    },
    TIMEOUT,
  )
})

// Git 3.0 makes both the default: reftable refs and sha256 object names
// (64 hex, so every index OID, commit and in-process blob hash is too).
describe.skipIf(!reftable)("a repository in Git 3's defaults (reftable, sha256)", () => {
  it(
    'keys from the sha256 index, hits on the second run, and a staged edit keys as committed',
    async () => {
      const root = await workspace('reftable', 'sha256')
      const git = gitIn(root)
      expect(git('rev-parse', '--show-object-format').trim()).toBe('sha256')
      expect(git('ls-files', '-s', 'packages/a/src/x.txt')).toMatch(/^100644 [0-9a-f]{64} 0\t/)
      const sha = git('rev-parse', 'HEAD').trim()
      expect(captureGitContext(root)).toEqual({ commitSha: sha, branch: 'main', dirty: null })
      expect(sha).toMatch(/^[0-9a-f]{64}$/)
      const keys = await build(root)
      const again = await run({ cwd: root, tasks: ['build'], log: logger })
      expect(again.outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
      // A staged edit is hashed in-process and the same bytes committed
      // come from the index: the keys agree only if vx hashes as sha256.
      await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'a2')
      git('add', '-A')
      const staged = await build(root)
      expect(staged.get('a#build')).not.toBe(keys.get('a#build'))
      expect(staged.get('b#build')).toBe(keys.get('b#build'))
      git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'edit a')
      expect(Object.fromEntries(await build(root))).toEqual(Object.fromEntries(staged))
    },
    TIMEOUT,
  )

  it(
    'selects --affected from the history and names the shared store',
    async () => {
      const root = await workspace('reftable', 'sha256')
      const git = gitIn(root)
      expect(await repoIdOf(root)).toMatch(/^[0-9a-f]{16}$/)
      await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'a2')
      git('commit', '-qam', 'edit a')
      const p = Bun.spawnSync(
        [process.execPath, BIN, 'run', 'build', '--affected=HEAD~1', '--dry'],
        {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, NO_COLOR: '1', CI: '' },
        },
      )
      const out = p.stdout.toString() + p.stderr.toString()
      expect(p.exitCode).toBe(0)
      expect(out).toContain('a#build')
      expect(out).not.toContain('b#build')
    },
    TIMEOUT,
  )

  it(
    'knows a stash that is out from one that was popped',
    async () => {
      const root = await workspace('reftable')
      const git = gitIn(root)
      await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'older')
      git('stash', '-q')
      const marks = new GitFilesCache()
      await marks.noteGitMarks(root)
      await writeFile(path.join(root, 'packages', 'a', 'src', 'x.txt'), 'a2')
      git('stash', '-q')
      expect(marks.awayStill(Date.now() + 5000)).toBe(true)
      git('stash', 'pop', '-q')
      expect(marks.awayStill(Date.now() + 5000)).toBe(false)
      // Another in place of the older one: as many as before.
      git('stash', 'drop', '-q')
      git('stash', '-q')
      expect(marks.awayStill(Date.now() + 5000)).toBe(true)
    },
    TIMEOUT,
  )
})
