// The wall denied only `<workspaceRoot>/.git`. A workspace below the git
// top-level, or a linked worktree (a git worktree), keeps its
// git dir outside the workspace, and a sandboxed task read any project's
// committed bytes through it — the main checkout's working tree too — into
// an output no key answered for: a stale hit.
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { sandboxRequestFor } from '../src/sandbox/request.js'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, gitIn, gitInit, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox outside git test')

describe.skipIf(!available)('a sandboxed task and a git dir outside the workspace', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-outside-git-')))
  })
  afterEach(() => rm(tmp, { recursive: true, force: true }))

  const projects = async (ws: string, peek: string): Promise<void> => {
    await addProject(ws, 'a', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify(`cat src/own; ${peek}; true`)},
        sandbox: { allow: { read: ['.'] } },
      } } } }\n`,
      files: { 'src/own': 'OWN\n' },
    })
    await addProject(ws, 'b', { files: { 'src/secret': 'SECRET\n' } })
  }

  const said = async (ws: string): Promise<[string | undefined, string]> => {
    const out: string[] = []
    const log = {
      status() {},
      taskStdout(_n: unknown, chunk: string) {
        out.push(chunk)
      },
      taskStderr() {},
      taskComplete() {},
    }
    const r = await run({ cwd: ws, tasks: ['a#t'], log })
    return [r.outcomes[0]?.status, out.join('')]
  }

  it('reads neither the git dir nor the rest of the top-level, below the top-level', async () => {
    const repo = path.join(tmp, 'repo')
    await mkdir(path.join(repo, 'other'), { recursive: true })
    gitInit(repo)
    await writeFile(path.join(repo, 'other', 'secret'), 'OTHER\n')
    const ws = await makeWorkspace({ dir: repo, git: false })
    const rel = path.basename(ws)
    await projects(
      ws,
      `git --git-dir=${repo}/.git show HEAD:${rel}/packages/b/src/secret 2>/dev/null; ` +
        `cat ${repo}/other/secret 2>/dev/null`,
    )
    const git = gitIn(repo)
    git('add', '-A')
    git('commit', '-qm', 'init')
    // CONTROL: the peek reads both outside the sandbox.
    const outside = Bun.spawnSync({
      cmd: ['git', `--git-dir=${repo}/.git`, 'show', `HEAD:${rel}/packages/b/src/secret`],
      stdout: 'pipe',
    })
    expect(outside.stdout.toString()).toBe('SECRET\n')
    const [status, out] = await said(ws)
    expect({
      status,
      own: out.includes('OWN'),
      secret: out.includes('SECRET'),
      other: out.includes('OTHER'),
    }).toEqual({ status: 'success', own: true, secret: false, other: false })
  })

  it('refuses a write grant into the git dir outside the workspace', async () => {
    const repo = path.join(tmp, 'repo')
    await mkdir(repo)
    gitInit(repo)
    const ws = await makeWorkspace({ dir: repo, git: false })
    await addProject(ws, 'a', {
      config: `export default { tasks: { t: { exec: {
        command: 'echo planted > ${repo}/.git/hooks/pre-commit',
        sandbox: { allow: { read: ['.'], write: ['${repo}/.git/hooks/'] } },
      } } } }\n`,
    })
    const git = gitIn(repo)
    git('add', '-A')
    git('commit', '-qm', 'init')
    const r = await run({ cwd: ws, tasks: ['a#t'] })
    expect(r.outcomes[0]?.status).toBe('failed')
    expect(existsSync(path.join(repo, '.git', 'hooks', 'pre-commit'))).toBe(false)
    const grant = { allow: { read: ['.'], write: [`${repo}/.git/hooks/`] } }
    const asked = sandboxRequestFor(
      { projectDir: path.join(ws, 'packages', 'a') },
      grant,
      ws,
      undefined,
    )
    await expect(asked).rejects.toThrow(`would make ${repo}/.git writable`)
  })

  it("reads neither the main checkout's git dir nor its working tree, in a linked worktree", async () => {
    const main = await makeWorkspace({ dir: tmp, git: 'init' })
    await projects(
      main,
      `git --git-dir=${main}/.git show HEAD:packages/b/src/secret 2>/dev/null; ` +
        `cat ${main}/packages/b/src/secret 2>/dev/null | sed s/SECRET/TREE/`,
    )
    const git = gitIn(main)
    git('add', '-A')
    git('commit', '-qm', 'init')
    const wt = path.join(tmp, 'wt')
    git('worktree', 'add', '-q', '--detach', wt)
    const [status, out] = await said(wt)
    expect({
      status,
      own: out.includes('OWN'),
      secret: out.includes('SECRET'),
      tree: out.includes('TREE'),
    }).toEqual({ status: 'success', own: true, secret: false, tree: false })
  })

  // A worktree inside its main checkout (`.claude/worktrees/<name>`): each
  // of the checkout's files was a /dev/null that a tool walking up for a
  // `package.json` opened, got EACCES and failed on. Now absent, as the
  // workspace's own walled files are.
  it.skipIf(process.platform !== 'linux')(
    'hides a main checkout around a worktree inside it as absent',
    async () => {
      const main = await makeWorkspace({ dir: tmp, git: 'init' })
      await writeFile(path.join(main, 'root.json'), '{}\n')
      await writeFile(path.join(main, '.gitignore'), '.claude\n')
      await projects(
        main,
        `test -e ${main}/root.json && echo SEEN || echo ABSENT; ` +
          `cat ${main}/packages/b/src/secret 2>/dev/null | sed s/SECRET/TREE/`,
      )
      const git = gitIn(main)
      git('add', '-A')
      git('commit', '-qm', 'init')
      const wt = path.join(main, '.claude', 'worktrees', 'w')
      git('worktree', 'add', '-q', '--detach', wt)
      const [status, out] = await said(wt)
      expect({
        status,
        own: out.includes('OWN'),
        absent: out.includes('ABSENT'),
        tree: out.includes('TREE'),
      }).toEqual({ status: 'success', own: true, absent: true, tree: false })
    },
  )

  // `read: ['.', '../../.git']` stamps a version in the main checkout; in
  // a worktree `.git` is a file naming its git dir outside the workspace,
  // walled, and git said "not a git repository" with no vx line.
  it('reads the repository through a granted .git file, in a linked worktree, and no more', async () => {
    const main = await makeWorkspace({ dir: tmp, git: 'init' })
    await addProject(main, 'a', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify(
          `git rev-parse --verify -q HEAD >/dev/null && echo HEAD-OK; ` +
            `cat ${main}/packages/b/src/secret 2>/dev/null | sed s/SECRET/TREE/; true`,
        )},
        sandbox: { allow: { read: ['.', '../../.git'] } },
      } } } }\n`,
      files: { 'src/own': 'OWN\n' },
    })
    await addProject(main, 'b', { files: { 'src/secret': 'SECRET\n' } })
    const git = gitIn(main)
    git('add', '-A')
    git('commit', '-qm', 'init')
    const wt = path.join(tmp, 'wt')
    git('worktree', 'add', '-q', '--detach', wt)
    const [status, out] = await said(wt)
    expect({ status, head: out.includes('HEAD-OK'), tree: out.includes('TREE') }).toEqual({
      status: 'success',
      head: true,
      tree: false,
    })
  })

  // `git status` over a stale index writes `index.lock` in the git dir: a
  // task that failed after it was told to grant `../../.git/` (in a
  // worktree, the git dir outside the workspace), which vx refuses.
  const refusedGitWrite = async (ws: string): Promise<string[]> => {
    const lines: string[] = []
    const r = await run({
      cwd: ws,
      tasks: ['a#t'],
      log: { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} },
    })
    for (const l of r.outcomes[0]?.sandbox?.lines ?? [])
      if (l.includes('refused writes outside the project')) lines.push(l)
    return lines
  }
  const gitStatus = async (main: string): Promise<void> => {
    await addProject(main, 'a', {
      config: `export default { tasks: { t: { exec: {
        command: 'git status --short >/dev/null; false',
        sandbox: { allow: { read: ['.', '../../.git'] } },
      } } } }\n`,
      files: { 'f.txt': 'x\n' },
    })
    const git = gitIn(main)
    git('add', '-A')
    git('commit', '-qm', 'init')
  }
  const stale = (ws: string) => {
    const later = new Date(Date.now() + 5000)
    return utimes(path.join(ws, 'packages/a/f.txt'), later, later)
  }
  const NOTE = (lock: string) =>
    'vx: the sandbox refused writes outside the project, which are not reported as ' +
    `violations: ${lock}. No grant can cover ${lock}: the repository's git data stays ` +
    'read-only in every task.'

  it.skipIf(process.platform !== 'linux')(
    "names no grant for a refused write to git's data",
    async () => {
      const main = await makeWorkspace({ dir: tmp, git: 'init' })
      await gitStatus(main)
      await stale(main)
      expect(await refusedGitWrite(main)).toEqual([NOTE(`${main}/.git/index.lock`)])
    },
  )

  it.skipIf(process.platform !== 'linux')(
    "names no grant for a refused write to git's data, in a linked worktree",
    async () => {
      const main = await makeWorkspace({ dir: tmp, git: 'init' })
      await gitStatus(main)
      const wt = path.join(tmp, 'wt')
      gitIn(main)('worktree', 'add', '-q', '--detach', wt)
      await stale(wt)
      expect(await refusedGitWrite(wt)).toEqual([NOTE(`${main}/.git/worktrees/wt/index.lock`)])
    },
  )

  // At a root project the git data is in the project: `go build` stamps
  // the build with `git status`, whose index refresh was refused at
  // `.git/index.lock`. The task failed on that violation, and the fix line
  // named `write: ['.git/index.lock']`, which vx refuses.
  const rootStatus = async (
    main: string,
    then: string,
  ): Promise<[string | undefined, string[]]> => {
    await writeFile(
      path.join(main, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: {
        command: 'git status --short >/dev/null; ${then}',
        sandbox: { allow: { read: ['.', '.git'] } },
      } } } }\n`,
    )
    await writeFile(path.join(main, 'f.txt'), 'x\n')
    const git = gitIn(main)
    git('add', '-A')
    git('commit', '-qm', 'init')
    const later = new Date(Date.now() + 5000)
    await utimes(path.join(main, 'f.txt'), later, later)
    const r = await run({
      cwd: main,
      tasks: ['t'],
      log: { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} },
    })
    return [r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]
  }

  it.skipIf(process.platform !== 'linux')(
    "passes a root project's task whose write to git's data was refused",
    async () => {
      const main = await makeWorkspace({ dir: tmp, git: 'init' })
      expect(await rootStatus(main, 'true')).toEqual(['success', []])
    },
  )

  it.skipIf(process.platform !== 'linux')(
    "names no grant for a root project's refused write to git's data",
    async () => {
      const main = await makeWorkspace({ dir: tmp, git: 'init' })
      expect(await rootStatus(main, 'false')).toEqual(['failed', [NOTE(`${main}/.git/index.lock`)]])
    },
  )

  // A JS workspace in a folder of a polyglot repository: in a worktree
  // its `.git` file is at the worktree's top, above the workspace.
  it('reads the repository through a granted .git file above the workspace, in a linked worktree', async () => {
    const repo = path.join(tmp, 'repo')
    await mkdir(repo)
    gitInit(repo)
    const main = await makeWorkspace({ dir: repo, git: false })
    await addProject(main, 'a', {
      config: `export default { tasks: { t: { exec: {
        command: ${JSON.stringify(
          `git rev-parse --verify -q HEAD >/dev/null && echo HEAD-OK; ` +
            `cat ${main}/packages/b/src/secret 2>/dev/null | sed s/SECRET/TREE/; true`,
        )},
        sandbox: { allow: { read: ['.', '../../../.git'] } },
      } } } }\n`,
    })
    await addProject(main, 'b', { files: { 'src/secret': 'SECRET\n' } })
    const git = gitIn(repo)
    git('add', '-A')
    git('commit', '-qm', 'init')
    // CONTROL: the main checkout, where that `.git` is the git dir itself.
    const [inMain, mainOut] = await said(main)
    expect({ inMain, head: mainOut.includes('HEAD-OK') }).toEqual({ inMain: 'success', head: true })
    const wt = path.join(tmp, 'wt')
    git('worktree', 'add', '-q', '--detach', wt)
    const [status, out] = await said(path.join(wt, path.basename(main)))
    expect({ status, head: out.includes('HEAD-OK'), tree: out.includes('TREE') }).toEqual({
      status: 'success',
      head: true,
      tree: false,
    })
  })

  it("refuses a write grant of a worktree's .git file above the workspace", async () => {
    const repo = path.join(tmp, 'repo')
    await mkdir(repo)
    gitInit(repo)
    const main = await makeWorkspace({ dir: repo, git: false })
    await addProject(main, 'a', {})
    const git = gitIn(repo)
    git('add', '-A')
    git('commit', '-qm', 'init')
    const wt = path.join(tmp, 'wt')
    git('worktree', 'add', '-q', '--detach', wt)
    const ws = path.join(wt, path.basename(main))
    const asked = sandboxRequestFor(
      { projectDir: path.join(ws, 'packages', 'a') },
      { allow: { read: ['.'], write: [`${wt}/.git`] } },
      ws,
      undefined,
    )
    await expect(asked).rejects.toThrow('writable')
  })
})
