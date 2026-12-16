// A sparse checkout leaves a locked project's config out of the worktree
// (skip-worktree in the index). It is not a deleted config: `vx lock`
// dropped the project from the committed lock, and a dependant ran or
// hit without its dependency. A run that needs it names the sparse
// checkout; one that does not proceeds; `vx lock` and `--check` refuse.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { packagesSource, pluginSource } from './helpers/plugin.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { BIN, vx as spawnVx } from './helpers/vx.js'

const BUILD = `export default { tasks: { build: { exec: { command: 'echo built' }, dependsOn: ['^build'] } } }\n`

const vx = (root: string, args: string[]) => spawnVx(root, args, { bin: BIN })

const REFUSAL =
  '✗ vx run  packages/lib ("lib") is outside this sparse checkout, but this run needs it — run `git sparse-checkout add packages/lib`'

let root: string
beforeEach(async () => {
  // With no manifest left, the excluded project is named by its path, as
  // core names it; a lockfile plugin gives the edge by directory.
  root = await makeWorkspace({ prefix: 'vx-sparse-', edges: { app: ['lib', 'packages/lib'] } })
  for (const name of ['app', 'lib', 'other']) await addProject(root, name, { config: BUILD })
  const lock = await vx(root, ['lock'])
  expect(`${lock.code}\n${lock.err}`).toStartWith('0\n')
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/packages/lib/')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

it('a run that selects the excluded project names the sparse checkout', async () => {
  expect(await Bun.file(path.join(root, 'packages/lib/vx.config.mjs')).exists()).toBe(false)
  const r = await vx(root, ['run', 'build', '--all'])
  expect([r.code, r.err.trim()]).toEqual([1, REFUSAL])
}, 30_000)

it('a left-out project whose directory still holds its ignored files is refused', async () => {
  // `git sparse-checkout set` keeps a directory holding untracked or ignored
  // files (an install's node_modules): the run read it as there.
  await Bun.write(path.join(root, 'packages/lib/node_modules/.keep'), '')
  const r = await vx(root, ['run', 'build', '--all'])
  expect([r.code, r.out.includes('built'), r.err.trim()]).toEqual([1, false, REFUSAL])
}, 30_000)

it('a left-out config-less project whose directory still stands is refused', async () => {
  // A `project` plugin's tasks (turbo()'s) have no config file to miss: the
  // directory kept for its node_modules read as there, and the task ran on
  // no sources.
  const git = gitIn(root)
  git('sparse-checkout', 'disable')
  await addProject(root, 'svc', {})
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource([
      packagesSource({ app: ['lib', 'packages/lib'] }),
      pluginSource(
        'gen',
        `{ project(config, ctx) {
          if (ctx.name === 'svc') config.tasks.build = { exec: { command: 'echo built' } }
        } }`,
      ),
    ]),
  )
  expect((await vx(root, ['lock'])).code).toBe(0)
  git('add', '-A')
  git('commit', '-q', '-m', 'svc')
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/packages/svc/')
  await Bun.write(path.join(root, 'packages/svc/node_modules/.keep'), '')
  const r = await vx(root, ['run', 'build', '--filter', 'svc'])
  expect([r.code, r.out.includes('built'), r.err.trim()]).toEqual([
    1,
    false,
    '✗ vx run  packages/svc ("svc") is outside this sparse checkout, but this run needs it — run `git sparse-checkout add packages/svc`',
  ])
  // Not discovered there, it left the committed lock.
  const lockFile = path.join(root, '.vx/projects.lock')
  const before = await Bun.file(lockFile).text()
  for (const args of [['lock'], ['lock', '--check']]) {
    const l = await vx(root, args)
    expect([l.code, l.err]).toEqual([
      1,
      expect.stringContaining(
        'packages/svc is outside this sparse checkout, so vx lock cannot read what the lock holds there — run `git sparse-checkout add packages/svc`',
      ),
    ])
  }
  expect(await Bun.file(lockFile).text()).toBe(before)
  // Brought back, it runs.
  git('sparse-checkout', 'disable')
  expect((await vx(root, ['run', 'build', '--filter', 'svc'])).code).toBe(0)
}, 30_000)

it('a run whose task depends on the excluded project is refused', async () => {
  const r = await vx(root, ['run', 'build', '--filter', 'app'])
  expect([r.code, r.out.includes('built'), r.err.trim()]).toEqual([1, false, REFUSAL])
}, 30_000)

it('a run that does not need the excluded project proceeds', async () => {
  const r = await vx(root, ['run', 'build', '--filter', 'other', '--output-logs=full'])
  expect(`${r.code}\n${r.err}`).toStartWith('0\n')
  expect(r.out).toContain('built')
}, 30_000)

it('a task whose project has another task needing the excluded project proceeds', async () => {
  // Refused at load: a project's config naming `lib#build` in any task
  // pulled lib in, though the task asked for needs nothing of it.
  const git = gitIn(root)
  git('sparse-checkout', 'disable')
  await Bun.write(
    path.join(root, 'packages/app/vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: 'echo built' }, dependsOn: ['lib#build'] }, lint: { exec: { command: 'echo linted' } } } }\n`,
  )
  expect((await vx(root, ['lock'])).code).toBe(0)
  git('add', '-A')
  git('commit', '-q', '-m', 'lint')
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/packages/lib/')
  const lint = await vx(root, ['run', 'app#lint', '--output-logs=full'])
  expect([lint.code, lint.out.includes('linted'), lint.err]).toEqual([
    0,
    true,
    expect.not.stringContaining('sparse'),
  ])
  const build = await vx(root, ['run', 'app#build'])
  expect([build.code, build.out.includes('built'), build.err.trim()]).toEqual([1, false, REFUSAL])
  // A `graph` hook's task of the left-out project is refused as well.
  git('sparse-checkout', 'disable')
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource([
      packagesSource({ app: ['lib', 'packages/lib'] }),
      pluginSource(
        'gen',
        `{ graph(nodes) {
          const a = nodes.get('app#lint')
          if (a === undefined) return
          nodes.set('lib#gen', { ...a, id: 'lib#gen', projectName: 'lib', projectDir: a.projectDir.replace(/app$/, 'lib'), taskName: 'gen', requested: false, deps: [] })
          a.deps.push('lib#gen')
        } }`,
      ),
    ]),
  )
  const hl = await vx(root, ['lock'])
  expect(`${hl.code}\n${hl.err}`).toStartWith('0\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'hook')
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/packages/lib/')
  const hooked = await vx(root, ['run', 'app#lint', '--output-logs=full'])
  expect([hooked.code, hooked.out.includes('linted'), hooked.err.trim()]).toEqual([
    1,
    false,
    REFUSAL,
  ])
}, 30_000)

it('--affected refuses the excluded project only when what it reaches needs it', async () => {
  // Every --affected run, and every graph-walking filter, loaded each
  // project and refused the left-out one, though the diff reached none of it.
  const nothing = await vx(root, ['run', 'build', '--affected=HEAD'])
  expect([nothing.code, nothing.err]).toEqual([0, expect.stringContaining('nothing affected')])
  const walk = await vx(root, ['run', 'build', '--filter', '...other', '--output-logs=full'])
  expect([walk.code, walk.out.includes('built')]).toEqual([0, true])
  await Bun.write(path.join(root, 'packages/other/src.txt'), 'edit')
  const other = await vx(root, ['run', 'build', '--affected=HEAD', '--output-logs=full'])
  expect([other.code, other.out.includes('other#build'), other.err]).toEqual([
    0,
    true,
    expect.not.stringContaining('sparse'),
  ])
  // app's build depends on lib's: the run needs lib.
  await Bun.write(path.join(root, 'packages/app/src.txt'), 'edit')
  const app = await vx(root, ['run', 'build', '--affected=HEAD'])
  expect([app.code, app.out.includes('built'), app.err.trim()]).toEqual([1, false, REFUSAL])
}, 30_000)

it('vx show lists and prints the excluded project as the lock holds it', async () => {
  // Every `vx show` but one of a kept project was refused.
  const list = await vx(root, ['show', '--format', 'json'])
  expect([list.code, JSON.parse(list.out).map((p: { name: string }) => p.name)]).toEqual([
    0,
    ['app', 'lib', 'other'],
  ])
  for (const target of ['lib', 'lib#build', 'build']) {
    const r = await vx(root, ['show', target])
    expect([target, r.code, r.out.includes('lib#build'), r.err]).toEqual([target, 0, true, ''])
  }
}, 30_000)

it('vx lock and its --check refuse what the sparse checkout left out, the lock untouched', async () => {
  const lockFile = path.join(root, '.vx/projects.lock')
  const before = await Bun.file(lockFile).text()
  const said =
    'packages/lib is outside this sparse checkout, so vx lock cannot read its vx.config.mjs — run `git sparse-checkout add packages/lib`'
  for (const args of [['lock'], ['lock', '--check']]) {
    const r = await vx(root, args)
    expect([r.code, r.err.includes(said)]).toEqual([1, true])
  }
  expect(await Bun.file(lockFile).text()).toBe(before)
}, 30_000)

it('every left-out project is named in one command, by a run and by vx lock', async () => {
  gitIn(root)('sparse-checkout', 'set', '--no-cone', '/*', '!/packages/lib/', '!/packages/other/')
  const run = await vx(root, ['run', 'build', '--all'])
  expect([run.code, run.err.trim()]).toEqual([
    1,
    '✗ vx run  packages/lib ("lib"), packages/other ("other") are outside this sparse checkout, but this run needs them — run `git sparse-checkout add packages/lib packages/other`',
  ])
  const lock = await vx(root, ['lock'])
  expect([lock.code, lock.err]).toEqual([
    1,
    expect.stringContaining(
      'packages/lib, packages/other are outside this sparse checkout, so vx lock cannot read their configs — run `git sparse-checkout add packages/lib packages/other`',
    ),
  ])
}, 30_000)

// Cone mode keeps the root's files, not its directories: `.vx` is left out,
// and `vx init` would have written a new workspace file over the real one.
it('a cone checkout without .vx names the sparse checkout, and vx init writes nothing', async () => {
  gitIn(root)('sparse-checkout', 'set', '--cone', 'packages/app')
  expect(await Bun.file(path.join(root, '.vx/workspace.mjs')).exists()).toBe(false)
  for (const args of [['run', 'build'], ['init']]) {
    const r = await vx(path.join(root, 'packages/app'), args)
    expect([args[0], r.code, r.err.trim().split('\n').filter(Boolean)]).toEqual([
      args[0],
      1,
      [
        `✗ vx ${args[0]}  \`.vx/workspace.mjs\` is outside this sparse checkout`,
        '  fix  git sparse-checkout add .vx',
      ],
    ])
  }
  expect(await Bun.file(path.join(root, '.vx/workspace.ts')).exists()).toBe(false)
  expect(await Bun.file(path.join(root, '.vx/workspace.mjs')).exists()).toBe(false)
}, 30_000)
