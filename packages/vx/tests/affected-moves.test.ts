// --affected owners across moves, deletes and nesting, as Turbo and Nx
// own a change: a renamed or moved file counts for both its old and new
// project, a moved project is selected where it now lives, a deleted one
// selects nothing, and a nested project owns its own files, not its
// parent. Probed end to end on a pnpm-style chain; these rows pin it.
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { affectedProjects } from '../src/workspace/affected.js'
import { lock } from './helpers/orchestrator.js'
import { addProject, gitIn, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
let git: (...args: string[]) => string

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-aff-moves-')))
  for (const p of ['a', 'b', 'c']) {
    await mkdir(path.join(root, 'packages', p), { recursive: true })
    await writeFile(path.join(root, 'packages', p, 'x.txt'), `${p}\n`)
  }
  gitInitCommit(root)
  git = gitIn(root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const projectsAt = (dirs: Record<string, string>) =>
  Object.entries(dirs).map(([name, dir]) => ({
    name,
    dir: path.join(root, dir),
    packageJson: { name } as never,
    configPath: null,
  }))

const commit = (message: string) => {
  git('add', '-A')
  git('commit', '-q', '-m', message)
}

const owners = async (projects: ReturnType<typeof projectsAt>) =>
  [...(await affectedProjects({ workspaceRoot: root, since: 'HEAD~1', projects }))].sort()

const ABC = { a: 'packages/a', b: 'packages/b', c: 'packages/c' }

it('a file renamed inside a project selects that project alone', async () => {
  git('mv', 'packages/c/x.txt', 'packages/c/y.txt')
  commit('rename')
  expect(await owners(projectsAt(ABC))).toEqual(['c'])
})

it('a file moved between projects selects both', async () => {
  git('mv', 'packages/c/x.txt', 'packages/b/moved.txt')
  commit('move')
  expect(await owners(projectsAt(ABC))).toEqual(['b', 'c'])
})

it('a deleted file selects the project it left', async () => {
  git('rm', '-q', 'packages/a/x.txt')
  commit('delete')
  expect(await owners(projectsAt(ABC))).toEqual(['a'])
})

it('a moved project is selected where it now lives', async () => {
  await rename(path.join(root, 'packages', 'c'), path.join(root, 'packages', 'cc'))
  commit('move project')
  expect(await owners(projectsAt({ ...ABC, c: 'packages/cc' }))).toEqual(['c'])
})

it('a deleted project selects nothing that remains', async () => {
  git('rm', '-rq', 'packages/c')
  commit('drop c')
  expect(await owners(projectsAt({ a: 'packages/a', b: 'packages/b' }))).toEqual([])
})

it('a nested project owns its files; its parent owns the rest', async () => {
  await mkdir(path.join(root, 'packages', 'b', 'nested'), { recursive: true })
  await writeFile(path.join(root, 'packages', 'b', 'nested', 'f.txt'), '1\n')
  commit('nest')
  const nested = projectsAt({ ...ABC, n: 'packages/b/nested' })
  await writeFile(path.join(root, 'packages', 'b', 'nested', 'f.txt'), '2\n')
  commit('nested change')
  expect(await owners(nested)).toEqual(['n'])
  await writeFile(path.join(root, 'packages', 'b', 'x.txt'), 'b2\n')
  commit('parent change')
  expect(await owners(nested)).toEqual(['b'])
  // CONTROL: the same directory, no longer a project, is the parent's.
  await writeFile(path.join(root, 'packages', 'b', 'nested', 'f.txt'), '3\n')
  commit('unlisted nested change')
  expect(await owners(projectsAt(ABC))).toEqual(['b'])
})

it('a change outside every project selects none', async () => {
  await writeFile(path.join(root, 'README.md'), 'r\n')
  commit('readme')
  expect(await owners(projectsAt(ABC))).toEqual([])
})

// The rows above have no project config, so the branch that reads a
// config the base had never ran. A moved one selected every project.
const withConfigs = async () => {
  for (const p of ['a', 'b', 'c'])
    await writeFile(path.join(root, 'packages', p, 'vx.config.mjs'), 'export default {}\n')
  commit('configs')
}

it('a moved project with a config is selected where it now lives, alone', async () => {
  await withConfigs()
  git('mv', 'packages/c', 'packages/cc')
  commit('move project')
  expect(await owners(projectsAt({ ...ABC, c: 'packages/cc' }))).toEqual(['c'])
})

it('a deleted project with a config selects every project: who held an edge to it is gone', async () => {
  await withConfigs()
  git('rm', '-rq', 'packages/c')
  commit('drop c')
  expect(await owners(projectsAt({ a: 'packages/a', b: 'packages/b' }))).toEqual(['a', 'b'])
})

// Under `.vx` no config is a project (discovery skips it), so one deleted
// there removed no project: it selected every project.
it('a config deleted under .vx selects nothing', async () => {
  await withConfigs()
  await mkdir(path.join(root, '.vx', 'x'), { recursive: true })
  await writeFile(path.join(root, '.vx', 'x', 'vx.config.mjs'), 'export default {}\n')
  commit('state')
  git('rm', '-rq', '.vx/x')
  commit('drop state')
  expect(await owners(projectsAt(ABC))).toEqual([])
})

const LINT = `export default { tasks: { lint: {
  exec: { command: 'true' }, inputs: { files: ['**'] }, outputs: { files: [] }, cache: true,
} } }
`

it.each([
  ['deleted', LINT, []],
  ['deleted', undefined, []],
  ['moved', LINT, ['c#lint']],
  ['kept without its manifest', LINT, ['fixture-root#lint']],
])('the root over every file, with a package %s', async (how, config, expected) => {
  const ws = await realpath(await makeWorkspace({ prefix: 'vx-aff-root-', git: false }))
  try {
    await writeFile(path.join(ws, 'vx.config.mjs'), LINT)
    await writeFile(path.join(ws, '.gitignore'), '.vx/cache\n')
    await addProject(ws, 'a', { config: LINT, files: { 'x.txt': 'a\n' } })
    const spec = { files: { 'x.txt': 'c\n', 'src/y.txt': 'c\n' } }
    const dir = await addProject(ws, 'c', config === undefined ? spec : { ...spec, config })
    await lock(ws)
    gitInitCommit(ws)
    if (how === 'deleted') await rm(dir, { recursive: true })
    else if (how === 'moved') await rename(dir, path.join(ws, 'packages', 'd'))
    else {
      await rm(path.join(dir, 'package.json'))
      await rm(path.join(dir, 'vx.config.mjs'))
    }
    const p = Bun.spawnSync({
      cmd: [process.execPath, BIN, 'run', 'lint', '--affected=HEAD', '--dry', '--format=json'],
      cwd: ws,
    })
    expect(p.exitCode).toBe(0)
    const plan = JSON.parse(p.stdout.toString()) as { tasks: { id: string }[] }
    expect(plan.tasks.map((t) => t.id).sort()).toEqual(expected)
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})
