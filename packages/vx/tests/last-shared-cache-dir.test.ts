// Clones naming one cache folder share its history tables: `vx last` in one
// showed the other's run (a failure it never had), `--failed` listed it, and
// `vx why` compared a task with the other clone's run of it.
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let dir = ''
let ok = ''
let bad = ''
const vx = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync({
    cmd: [process.execPath, BIN, ...args],
    cwd,
    env: { ...process.env, VX_CACHE_DIR: path.join(dir, 'cache') },
  })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}
const workspace = async (exit: number): Promise<string> => {
  const root = await makeWorkspace({ prefix: 'vx-last-shared-', rootName: 'top' })
  await writeFile(
    path.join(root, 'vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: 'echo built; exit ${exit}' } } } }\n`,
  )
  return root
}

beforeAll(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-last-shared-dir-')))
  ok = await workspace(0)
  bad = await workspace(1)
  expect(vx(ok, 'run', 'top#build').code).toBe(0)
  expect(vx(bad, 'run', 'top#build').code).toBe(1)
}, 30_000)
afterAll(async () => {
  for (const d of [dir, ok, bad]) await rm(d, { recursive: true, force: true })
})

const runs = (cwd: string) =>
  (JSON.parse(vx(cwd, 'last', '--list', '--format', 'json').out) as { exitOk: boolean }[]).map(
    (r) => r.exitOk,
  )

it("vx last lists only this workspace's runs", () => {
  expect(runs(ok)).toEqual([true])
  expect(runs(bad)).toEqual([false])
})

it("vx last --failed finds no other workspace's failure", () => {
  const r = vx(ok, 'last', '--failed')
  expect(r.out + r.err).toContain('no failed runs')
})

it('vx why has no previous run from another workspace', () => {
  expect(vx(ok, 'why', 'top#build').out).toContain('first recorded run of this task')
})
