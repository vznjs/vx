// A `git` vx runs got vx's whole env, and is readable after its `exec`
// like any child, so a same-user task could read a token vx never passed
// it there (`vx watch` runs git while its tasks run). It now gets what git
// reads and nothing else (`gitEnv`, util/hide-env.ts). Its locale is C: vx
// reads git's messages, and a translated git (German) failed `--affected`.
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
let root: string | undefined

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

it('every git vx runs sees the git variables and the C locale, not the rest', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-git-env-'))
  const real = Bun.which('git')!
  const shim = path.join(root, 'bin')
  const seen = path.join(root, 'seen')
  await mkdir(shim)
  await mkdir(seen)
  await writeFile(
    path.join(shim, 'git'),
    // One file per git run: runs overlap.
    `#!/bin/sh\nf="$(mktemp ${JSON.stringify(seen)}/XXXXXX)"\nenv | grep -E '^(VX_TEST_CANARY|SUDO_UID|GIT_LITERAL_PATHSPECS|GIT_CONFIG_NOSYSTEM|HOME|LANGUAGE)=' | sed 's/=.*//' > "$f"\necho "LC_ALL=$LC_ALL" >> "$f"\nexec ${JSON.stringify(real)} "$@"\n`,
  )
  await chmod(path.join(shim, 'git'), 0o755)
  const ws = path.join(root, 'ws')
  await mkdir(path.join(ws, 'packages', 'a'), { recursive: true })
  await writeFile(
    path.join(ws, 'package.json'),
    JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
  )
  await Bun.write(path.join(ws, '.vx/workspace.mjs'), localWorkspaceSource())
  await writeFile(path.join(ws, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'a' }))
  await writeFile(
    path.join(ws, 'packages', 'a', 'vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true } } }\n`,
  )
  expect(Bun.spawnSync({ cmd: [real, 'init', '-q'], cwd: ws }).exitCode).toBe(0)
  const r = Bun.spawnSync({
    cmd: [process.execPath, BIN, 'run', 'a#build'],
    cwd: ws,
    env: {
      ...process.env,
      PATH: `${shim}${path.delimiter}${process.env['PATH']}`,
      VX_TEST_CANARY: 'secret',
      GIT_CONFIG_NOSYSTEM: '1',
      // Emacs starts a commit's hooks with it: `vx lock` there wrote an empty lock.
      GIT_LITERAL_PATHSPECS: '1',
      // `sudo git` accepts this user's repository; `sudo vx` refused it.
      SUDO_UID: '1000',
      LC_ALL: 'de_DE.UTF-8',
      LANGUAGE: 'de',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  const runs = await Promise.all(
    (await readdir(seen)).map(async (f) =>
      (await readFile(path.join(seen, f), 'utf8')).trim().split('\n').sort().join(' '),
    ),
  )
  expect(runs.length).toBeGreaterThan(0)
  expect([...new Set(runs)]).toEqual(['GIT_CONFIG_NOSYSTEM HOME LC_ALL=C SUDO_UID'])
})

// A linked worktree's pre-commit hook exports GIT_DIR (its gitdir) and no
// GIT_WORK_TREE, and git then takes ITS cwd as the work tree's top. vx runs
// git in the workspace root, here a subfolder: every file read as untracked,
// `--affected` selected every project and the keys moved. A plain `git` in
// the workspace finds the worktree's top; vx's must too.
it('a hook-exported GIT_DIR finds the top-level a plain git does', async () => {
  const top = await mkdtemp(path.join(os.tmpdir(), 'vx-git-dir-'))
  const git = (cwd: string, ...args: string[]): string => {
    const r = Bun.spawnSync({
      cmd: [
        'git',
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
    return r.stdout.toString().trim()
  }
  const vx = (cwd: string, args: string[], env: Record<string, string> = {}): string => {
    const r = Bun.spawnSync({
      cmd: [process.execPath, BIN, ...args],
      cwd,
      env: { ...process.env, CI: '', GITHUB_ACTIONS: '', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    return r.stdout.toString()
  }
  try {
    const repo = path.join(top, 'repo')
    const ws = path.join(repo, 'code')
    for (const name of ['a', 'b']) {
      const dir = path.join(ws, 'packages', name)
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }))
      await writeFile(path.join(dir, 'src', 'in.txt'), name)
      await writeFile(
        path.join(dir, 'vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n`,
      )
    }
    await writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
    )
    await Bun.write(path.join(ws, '.vx/workspace.mjs'), localWorkspaceSource())
    git(repo, 'init', '-q')
    vx(ws, ['lock'])
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'init')
    const linked = path.join(top, 'linked')
    git(repo, 'worktree', 'add', '-q', linked)
    const code = path.join(linked, 'code')
    await writeFile(path.join(code, 'packages', 'a', 'src', 'in.txt'), 'a2')
    const plan = (select: string, env: Record<string, string>): string[] =>
      (
        JSON.parse(vx(code, ['run', 'build', select, '--dry', '--format', 'json'], env)) as {
          tasks: { id: string; hash: string; cacheStatus: string }[]
        }
      ).tasks.map((t) => `${t.id} ${t.hash} ${t.cacheStatus}`)
    const hook = { GIT_DIR: git(linked, 'rev-parse', '--absolute-git-dir') }
    const plain = plan('--affected=HEAD', {})
    expect(plain.map((t) => t.split(' ')[0])).toEqual(['a#build'])
    expect(plan('--affected=HEAD', hook)).toEqual(plain)
    expect(plan('--all', hook)).toEqual(plan('--all', {}))
  } finally {
    await rm(top, { recursive: true, force: true })
  }
}, 30_000)

// A git that may ask origin gets the shell's variables, but not beside a task:
// `vx watch --affected` diffs again while its servers run.
it('a git that asks origin loses the rest once a task has run', () => {
  const src = path.resolve(import.meta.dir, '..', 'src')
  const r = Bun.spawnSync({
    cmd: [
      process.execPath,
      '-e',
      `const { originGitEnv } = await import(${JSON.stringify(path.join(src, 'util', 'index.ts'))})
const { runCommand } = await import(${JSON.stringify(path.join(src, 'exec', 'index.ts'))})
const seen = () => { const e = originGitEnv(); return [e.VX_TEST_CANARY, e.GIT_CONFIG_NOSYSTEM, e.LC_ALL, e.GIT_TERMINAL_PROMPT] }
const before = seen()
await runCommand({ command: 'true', cwd: '/', env: {} })
console.log(JSON.stringify([before, seen()]))`,
    ],
    env: { ...process.env, VX_TEST_CANARY: 'x', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'de_DE.UTF-8' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(r.stderr.toString()).toBe('')
  expect(JSON.parse(r.stdout.toString())).toEqual([
    ['x', '1', 'C', '0'],
    [null, '1', 'C', '0'],
  ])
})
