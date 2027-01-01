// Tasks read one list of the root's files. One task's look at it answered for
// the next, though a branch switched to and left again meanwhile
// had laid one more file there: the next was saved with it, and served from
// then on.
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { BIN, vx } from './helpers/vx.js'
import { addProject, gitIn, gitInit, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

let root: string
const at = (f: string): string => path.join(root, f)
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-shared-switch-', edges: { a: [], b: [], c: [], d: [] } })
  const task = (command: string): string =>
    `export default { tasks: { t: { cache: true, exec: { command: ${JSON.stringify(command)} },
      inputs: { files: ['src/**'], workspaceFiles: ['shared/**'] }, outputs: { files: ['dist/**'] } } } }`
  const read = 'mkdir -p dist; cat ../../shared/* > dist/o'
  const held = (mark: string): string =>
    `touch ../../in-${mark}; while [ ! -e ../../go-${mark} ]; do sleep 0.02; done`
  await addProject(root, 'a', { config: task(read), files: { 'src/s': 'a' } })
  await addProject(root, 'b', {
    config: task(`${held('b')}; ${read}`),
    files: { 'src/s': 'b' },
  })
  await addProject(root, 'd', {
    config: task(`${held('d')}; ${read}`),
    files: { 'src/s': 'd' },
  })
  await addProject(root, 'c', {
    config: `export default { tasks: { t: { dependsOn: ['b#t', 'd#t'], exec: { command: ${JSON.stringify(held('c'))} }, inputs: { files: ['src/**'] } } } }`,
    files: { 'src/s': 'c' },
  })
  await Bun.write(at('shared/base'), 'base\n')
  await writeFile(at('.gitignore'), '.vx/cache/\n.vx/tmp/\ndist/\nin-*\ngo-*\n')
  expect((await vx(root, ['lock'], { bin: BIN })).code).toBe(0)
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  git('branch', '-m', 'main')
  git('switch', '-q', '-c', 'feature')
  await writeFile(at('shared/new'), 'feature\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'two')
  git('switch', '-q', 'main')
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function sharedAsSubmodule(): Promise<void> {
  gitIn(root)('rm', '-rq', '--cached', 'shared')
  gitInit(at('shared'))
  const git = gitIn(at('shared'))
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  git('branch', '-m', 'main')
  git('switch', '-q', '-c', 'feature')
  await writeFile(at('shared/new'), 'feature\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'two')
  git('switch', '-q', 'main')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'submodule')
  await Bun.sleep(100)
}

async function until(file: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!existsSync(at(file))) {
    if (Date.now() > deadline) throw new Error(`${file} never came`)
    await Bun.sleep(5)
  }
}

it.each([
  ['the run ended', false, false],
  ['the run was killed', true, false],
  ['the run ended, the files in a submodule', false, true],
])(
  'a build made beside another branch is not kept: %s',
  async (_, killed, submodule) => {
    if (submodule) await sharedAsSubmodule()
    const repo = submodule ? at('shared') : root
    const env = { ...process.env, VX_CACHE_DIR: at('.vx/cache') }
    const run = Bun.spawn([process.execPath, BIN, 'run', 't', '--all'], {
      cwd: root,
      env,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    await until('in-b')
    await until('in-d')
    // The look `a`'s save takes is what answered for `b`.
    await until('packages/a/dist/o')
    await Bun.sleep(300)
    // By hand where the run is killed: no switch tells the next one.
    if (killed) await writeFile(at('shared/new'), 'by hand\n')
    else gitIn(repo)('switch', '-q', 'feature')
    await writeFile(at('go-b'), '')
    await until('packages/b/dist/o')
    await Bun.sleep(300)
    await writeFile(at('go-d'), '')
    await until('in-c')
    if (killed) {
      run.kill('SIGKILL')
      await run.exited
      await rm(at('shared/new'))
    } else gitIn(repo)('switch', '-q', 'main')
    await writeFile(at('go-c'), '')
    await run.exited
    expect((await vx(root, ['run', 't', '--all'], { bin: BIN, env })).code).toBe(0)
    for (const p of ['b', 'd'])
      expect([p, await readFile(at(`packages/${p}/dist/o`), 'utf8')]).toEqual([p, 'base\n'])
  },
  60_000,
)
