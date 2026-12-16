// Clones naming one cache folder share its history tables: `vx last` in one
// showed the other's run (a failure it never had), `--failed` listed it, and
// `vx why` compared a task with the other clone's run of it.
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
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

it("the workspace that owns the folder reads none of a guest clone's runs", async () => {
  const owner = await makeWorkspace({ prefix: 'vx-last-owner-', rootName: 'top' })
  const other = await makeWorkspace({ prefix: 'vx-last-guest-', rootName: 'other' })
  const same = await makeWorkspace({ prefix: 'vx-last-guest-', rootName: 'top' })
  const third = await makeWorkspace({ prefix: 'vx-last-guest-', rootName: 'third' })
  try {
    await writeFile(
      path.join(owner, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'echo ok' } } } }\n`,
    )
    for (const g of [other, same, third])
      await writeFile(
        path.join(g, 'vx.config.mjs'),
        `export default { tasks: { lint: { exec: { command: 'exit 1' } } } }\n`,
      )
    const own = (...args: string[]) => {
      const p = Bun.spawnSync({ cmd: [process.execPath, BIN, ...args], cwd: owner })
      return p.stdout.toString() + p.stderr.toString()
    }
    const guest = (cwd: string, task: string) =>
      Bun.spawnSync({
        cmd: [process.execPath, BIN, 'run', task],
        cwd,
        env: { ...process.env, VX_CACHE_DIR: path.join(owner, '.vx', 'cache') },
      }).exitCode
    expect(
      Bun.spawnSync({ cmd: [process.execPath, BIN, 'run', 'top#build'], cwd: owner }).exitCode,
    ).toBe(0)
    expect(guest(other, 'other#lint')).toBe(1)
    expect(guest(third, 'third#lint')).toBe(1)
    expect(own('last', '--failed')).toContain('no failed runs')
    // A bare name and an exact id are matched among this workspace's runs.
    expect(own('last', '--log', 'lint')).not.toContain('other#lint')
    expect(own('why', 'lint')).not.toContain('other#lint')
    expect(own('why', 'lint')).not.toContain('third#lint')
    expect(guest(same, 'top#lint')).toBe(1)
    expect(own('why', 'top#lint')).not.toContain('Why top#lint')
  } finally {
    for (const d of [owner, other, same, third]) await rm(d, { recursive: true, force: true })
  }
}, 30_000)

it("another workspace's run id is no run here", () => {
  const theirs = (
    JSON.parse(vx(bad, 'last', '--format', 'json').out) as { invocation: { runId: string } }
  ).invocation.runId
  const r = vx(ok, 'last', theirs)
  expect(r.code).not.toBe(0)
  // Not "was stopped before it finished": the run is the other workspace's.
  expect(r.out + r.err).toContain(`no recorded run ${theirs}`)
})

it('the own cache folder named through a link keeps the bare run’s history', async () => {
  const ws = await makeWorkspace({ prefix: 'vx-last-link-', rootName: 'top' })
  const link = path.join(dir, 'link')
  try {
    await writeFile(
      path.join(ws, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'echo ok' } } } }\n`,
    )
    await symlink(ws, link)
    const p = Bun.spawnSync({
      cmd: [process.execPath, BIN, 'run', 'top#build'],
      cwd: ws,
      env: { ...process.env, VX_CACHE_DIR: path.join(link, '.vx', 'cache') },
    })
    expect(p.exitCode).toBe(0)
    const l = Bun.spawnSync({
      cmd: [process.execPath, BIN, 'last', '--list', '--format', 'json'],
      cwd: ws,
    })
    expect((JSON.parse(l.stdout.toString()) as unknown[]).length).toBe(1)
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}, 30_000)

it("vx info counts only this workspace's task runs", () => {
  expect(vx(ok, 'info').out).toMatch(/task runs \(24h\)\s+1 /)
})
