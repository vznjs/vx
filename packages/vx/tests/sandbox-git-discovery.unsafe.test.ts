// Every Linux mask and bind is a mount point, and git's discovery stops at
// one: a sandboxed task granted the repository's `.git` read "not a git
// repository … Stopping at filesystem boundary" (2026-10-03).
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox git discovery test')

describe.skipIf(!available || process.platform !== 'linux')('git in a sandboxed task', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-git-disc-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const said = async (read: string, env = '') => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'git rev-parse HEAD',
        ${env}
        sandbox: { allow: { read: ${read} } },
      } } } }\n`,
    })
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-qm', 'app')
    const out: string[] = []
    const log = {
      status() {},
      taskStdout(_n: unknown, chunk: string) {
        out.push(chunk)
      },
      taskStderr() {},
      taskComplete() {},
    }
    const r = await run({ cwd: root, tasks: ['t'], log })
    return [r.outcomes[0]?.status, out.join('').trim() === git('rev-parse', 'HEAD').trim()]
  }

  it('finds the repository whose .git it is granted', async () => {
    expect(await said(`['.', '../../.git']`)).toEqual(['success', true])
  })

  it('finds it where .git is a link to a folder of another name', async () => {
    const away = await mkdtemp(path.join(os.tmpdir(), 'vx-git-away-'))
    try {
      await rename(path.join(root, '.git'), path.join(away, 'gitdata'))
      await symlink(path.join(away, 'gitdata'), path.join(root, '.git'))
      expect(await said(`['.', '../../.git']`)).toEqual(['success', true])
      expect(await said(`['.']`)).toEqual(['failed', false])
    } finally {
      await rm(away, { recursive: true, force: true })
    }
  })

  it('CONTROL: a value the task sets wins', async () => {
    expect(
      await said(
        `['.', '../../.git']`,
        `env: { define: { GIT_DISCOVERY_ACROSS_FILESYSTEM: '0' } },`,
      ),
    ).toEqual(['failed', false])
  })

  it('CONTROL: without the grant, no repository', async () => {
    expect(await said(`['.']`)).toEqual(['failed', false])
  })

  // The schema's version-stamp claim: a file the task may not read is
  // deleted to git status, so describe says dirty unless the whole
  // workspace is granted.
  it('stamps a clean tree dirty unless the whole workspace is readable', async () => {
    // A workspace each: a run rewrites the `.vx` locks the other committed.
    const stamp = async (read: string): Promise<string> => {
      const ws = realpathSync(await makeWorkspace({ prefix: 'vx-git-stamp-' }))
      await addProject(ws, 'b', { files: { 'x.txt': 'x' } })
      await addProject(ws, 'app', {
        config: `export default { tasks: { t: { exec: {
          command: 'git describe --always --dirty',
          sandbox: { allow: { read: ${read} } },
        } } } }\n`,
      })
      const git = gitIn(ws)
      git('add', '-A')
      git('commit', '-qm', 'app')
      const out: string[] = []
      const log = {
        status() {},
        taskStdout(_n: unknown, chunk: string) {
          out.push(chunk)
        },
        taskStderr() {},
        taskComplete() {},
      }
      await run({ cwd: ws, tasks: ['app#t'], log })
      await rm(ws, { recursive: true, force: true })
      return out.join('').trim()
    }
    expect(await stamp(`['.', '../../.git']`)).toEndWith('-dirty')
    expect(await stamp(`['../..', '../../.git']`)).toMatch(/^[0-9a-f]+$/)
  })

  // A read cut around the walls is its entries, and an entry that was a
  // link was bound as its target: a root `CLAUDE.md -> AGENTS.md` read as a
  // file, `docs -> site` as a folder, and git called the tree dirty.
  it('keeps the links of a read cut around the walls', async () => {
    const ws = realpathSync(await makeWorkspace({ prefix: 'vx-git-links-' }))
    await writeFile(path.join(ws, 'AGENTS.md'), 'a\n')
    await symlink('AGENTS.md', path.join(ws, 'CLAUDE.md'))
    await mkdir(path.join(ws, 'site'))
    await writeFile(path.join(ws, 'site/i.md'), 'i\n')
    await symlink('site', path.join(ws, 'docs'))
    await writeFile(
      path.join(ws, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: {
        command: 'readlink CLAUDE.md docs && cat docs/i.md && git describe --always --dirty',
        sandbox: { allow: { read: ['.', '.git'] } },
      } } } }\n`,
    )
    const git = gitIn(ws)
    git('add', '-A')
    git('commit', '-qm', 'links')
    const out: string[] = []
    const log = {
      status() {},
      taskStdout(_n: unknown, chunk: string) {
        out.push(chunk)
      },
      taskStderr() {},
      taskComplete() {},
    }
    const r = await run({ cwd: ws, tasks: ['//#t'], log })
    await rm(ws, { recursive: true, force: true })
    expect([r.outcomes[0]?.status, out.join('').trim().split('\n')]).toEqual([
      'success',
      ['AGENTS.md', 'site', 'i', expect.stringMatching(/^[0-9a-f]+$/)],
    ])
  })

  // A link among them grants nothing past itself: counted as granted, a
  // root `wslink -> packages/other` hid the nested project's refused read.
  it('reports a read of a nested project a root link points at', async () => {
    await addProject(root, 'other', { config: 'export default {}\n' })
    await symlink('packages/other', path.join(root, 'wslink'))
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: {
        command: 'ls packages/other || true',
        sandbox: { allow: { read: ['.'] } },
      } } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['//#t'] })
    const o = r.outcomes[0]
    expect([o?.status, o?.sandbox?.violations, o?.sandbox?.fix?.read]).toEqual([
      'failed',
      1,
      ['packages/other'],
    ])
  })

  // And a write through one lands where its grant says: a root
  // `node_modules -> <store>` with vite's `.vite-temp/` granted there was
  // judged a write through a hidden link, and the fix line named the grant.
  it('lets a granted write through a root link land, unreported', async () => {
    const store = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-git-store-')))
    await symlink(store, path.join(root, 'node_modules'))
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: {
        command: 'mkdir -p node_modules/.t && echo x > node_modules/.t/f',
        sandbox: { allow: { read: ['.'], write: ['${store}/.t/'] } },
      } } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['//#t'] })
    const wrote = await readFile(path.join(store, '.t/f'), 'utf8').catch(() => '')
    await rm(store, { recursive: true, force: true })
    expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.violations, wrote]).toEqual([
      'success',
      undefined,
      'x\n',
    ])
  })

  // A write grant naming such a link lays it itself: laid twice, a root
  // `dist -> build/out` granted `dist/` failed every run in bwrap.
  it('runs a write grant naming a root link to a folder', async () => {
    await mkdir(path.join(root, 'build/out'), { recursive: true })
    await symlink('build/out', path.join(root, 'dist'))
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: {
        command: 'echo x > dist/f',
        sandbox: { allow: { read: ['.'], write: ['dist/'] } },
      } } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['//#t'] })
    const wrote = await readFile(path.join(root, 'build/out/f'), 'utf8').catch(() => '')
    expect([r.outcomes[0]?.status, wrote]).toEqual(['success', 'x\n'])
  })

  it('runs a write grant naming a root link to a file', async () => {
    await mkdir(path.join(root, 'build'))
    await writeFile(path.join(root, 'build/o.txt'), 'old\n')
    await symlink('build/o.txt', path.join(root, 'o.txt'))
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: {
        command: 'echo new > o.txt',
        sandbox: { allow: { read: ['.'], write: ['o.txt'] } },
      } } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['//#t'] })
    const wrote = await readFile(path.join(root, 'build/o.txt'), 'utf8')
    expect([r.outcomes[0]?.status, wrote]).toEqual(['success', 'new\n'])
  })

  it('CONTROL: a task that names no .git does not see the variable', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'echo "v=\${GIT_DISCOVERY_ACROSS_FILESYSTEM-unset}"',
        sandbox: { allow: { read: ['.'] } },
      } } } }\n`,
    })
    const out: string[] = []
    const log = {
      status() {},
      taskStdout(_n: unknown, chunk: string) {
        out.push(chunk)
      },
      taskStderr() {},
      taskComplete() {},
    }
    await run({ cwd: root, tasks: ['t'], log })
    expect(out.join('').trim()).toBe('v=unset')
  })
})
