// A project added since the last `vx lock` is no project to a run, which
// reads the lock. `vx run build` in its directory said "not inside a
// project" beside its vx.config, and `vx run packages/new#build` offered
// `packages/app#build`, the nearest spelling. Both now say to run `vx lock`.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const CONFIG = "export default { tasks: { build: { exec: { command: 'true' } } } }\n"

let root = ''
beforeAll(async () => {
  root = await makeWorkspace({ prefix: 'vx-unlocked-' })
  for (const p of ['app', 'new']) await mkdir(path.join(root, 'packages', p), { recursive: true })
  await writeFile(path.join(root, 'packages', 'app', 'vx.config.mjs'), CONFIG)
  expect(vx(root, 'lock')[0]).toBe(0)
  await writeFile(path.join(root, 'packages', 'new', 'vx.config.mjs'), CONFIG)
  await mkdir(path.join(root, 'packages', 'new', 'src'))
}, 30_000)
afterAll(() => rm(root, { recursive: true, force: true }))

function vx(cwd: string, ...args: string[]): [number, string] {
  const p = Bun.spawnSync({
    cmd: [process.execPath, BIN, ...args],
    cwd,
    env: { ...process.env, NO_COLOR: '1', VX_LOCK_REVIEW_FILES: 'false' },
  })
  return [p.exitCode, p.stderr.toString()]
}

const SAID = 'packages/new/vx.config.mjs is not in the lock: run `vx lock`'

it('a run in the new project, or below it, says to lock', () => {
  for (const dir of ['packages/new', 'packages/new/src']) {
    const [code, err] = vx(path.join(root, dir), 'run', 'build')
    expect(code).toBe(1)
    expect(err).toContain(`not inside a project: ${SAID}`)
  }
}, 30_000)

it('the new project named in a task says to lock, not a nearby project', () => {
  const [code, err] = vx(root, 'run', 'packages/new#build')
  expect(code).toBe(1)
  expect(err).toContain(SAID)
  expect(err).not.toContain('packages/app#build')
}, 30_000)

it('CONTROL: a directory with no vx.config is still no project', () => {
  const [, err] = vx(path.join(root, 'packages'), 'run', 'build')
  expect(err).toContain('not inside a project: run from a project directory')
}, 30_000)
