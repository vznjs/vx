// `vx lock` wrote every lock file and review copy again when nothing had
// changed: each one's mtime moved, so a `vx watch` ran a cycle for it (an
// edit outside every project, which keeps no result) and an editor reloaded
// it. Bytes the file holds already are not written.
import { rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')

async function lock(cwd: string): Promise<number> {
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: '1' }
  delete env['CI']
  delete env['GITHUB_ACTIONS']
  const proc = Bun.spawn([process.execPath, BIN, 'lock'], {
    cwd,
    env,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return proc.exited
}

let root: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-lock-unchanged-' })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a lock that changed nothing leaves every file it wrote as it was', async () => {
  await addProject(
    root,
    'core',
    `export default { tasks: { say: { exec: { command: 'echo a' } } } }\n`,
  )
  const files = [
    path.join(root, '.vx', 'projects.lock'),
    path.join(root, '.vx', 'dependencies.lock'),
    path.join(root, 'packages', 'core', 'vx.lock.json'),
  ]
  expect(await lock(root)).toBe(0)
  const stamps = async () => Promise.all(files.map(async (f) => (await stat(f)).mtimeMs))
  const before = await stamps()
  await Bun.sleep(30)
  expect(await lock(root)).toBe(0)
  expect(await stamps()).toEqual(before)

  // CONTROL: a config edit writes the lock and its review copy.
  await writeFile(
    path.join(root, 'packages', 'core', 'vx.config.mjs'),
    `export default { tasks: { say: { exec: { command: 'echo b' } } } }\n`,
  )
  expect(await lock(root)).toBe(0)
  const after = await stamps()
  expect(after[0]).not.toBe(before[0])
  expect(after[2]).not.toBe(before[2])
})
