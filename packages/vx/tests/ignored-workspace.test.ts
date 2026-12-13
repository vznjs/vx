// A `.vx` line in .gitignore (as `.turbo` and `.nx` are ignored) kept the
// workspace config and the locks out of every commit: runs here passed, and a
// clone's CI was told "no .vx/workspace.ts" and to `vx init` one it has.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { findWorkspaceRoot } from '../src/workspace/workspace.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { noticed } from './helpers/notice.js'
import { BIN } from './helpers/vx.js'

const CONFIG = `export default { tasks: { build: { exec: { command: 'true' } } } }\n`

let root: string | undefined
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

const lock = (cwd: string, ...args: string[]): { code: number; err: string } => {
  const p = Bun.spawnSync({ cmd: [process.execPath, BIN, 'lock', ...args], cwd, stderr: 'pipe' })
  return { code: p.exitCode, err: p.stderr.toString() }
}

it('vx lock warns when git ignores the workspace config and the locks', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-ignored-ws-', git: 'init' }))
  await addProject(r, 'a', { config: CONFIG })
  expect(lock(r)).toEqual({ code: 0, err: '' })
  await Bun.write(path.join(r, '.gitignore'), '.vx\n')
  const line =
    ': git ignores .vx/dependencies.lock, .vx/projects.lock, .vx/workspace.mjs, so a clone (CI) finds no workspace — unignore them and commit .vx/; vx keeps .vx/cache ignored itself\n'
  expect(lock(r)).toEqual({ code: 0, err: noticed(`vx lock${line}`, 'warn') })
  expect(lock(r, '--check')).toEqual({ code: 0, err: noticed(`vx lock --check${line}`, 'warn') })
})

it('a clone with no workspace config names the ignore that kept it out', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-ignored-ws-', git: 'init' }))
  await rm(path.join(r, '.vx'), { recursive: true, force: true })
  const deep = path.join(r, 'packages', 'a')
  await Bun.write(path.join(deep, 'package.json'), '{}')
  const refused = () =>
    findWorkspaceRoot(deep).then(
      () => '',
      (err: Error) => err.message,
    )
  expect(await refused()).not.toContain('git ignores')
  await Bun.write(path.join(r, '.gitignore'), '.vx\n')
  expect(await refused()).toContain(
    'up to the git root: git ignores .vx/workspace.ts, so no commit holds it — unignore .vx/workspace.ts and commit .vx/',
  )
})
