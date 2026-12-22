// The scripts migration's last line is the next thing to type. It said
// `vx run build --all` in a directory with no git work tree (the run refuses: vx keys
// inputs on git's view) and in a workspace whose packages had no scripts
// (the run refuses: no task declared, and its hint says run `vx init`).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const roots: string[] = []

afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

async function workspace(scripts: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-next-'))
  roots.push(root)
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
  await mkdir(path.join(root, 'packages', 'app'), { recursive: true })
  await writeFile(
    path.join(root, 'packages', 'app', 'package.json'),
    JSON.stringify({ name: 'app', scripts }),
  )
  return root
}

function nextLine(root: string): string | undefined {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env['npm_config_user_agent']
  const r = Bun.spawnSync({
    cmd: [process.execPath, '--no-install', BIN, '--dry'],
    cwd: root,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect({ code: r.exitCode, err: r.stderr.toString() }).toEqual({ code: 0, err: '' })
  return r.stdout
    .toString()
    .trimEnd()
    .split('\n')
    .at(-1)
    ?.replace(/^ {2}next {6}/, 'next: ')
}

function gitInit(root: string): void {
  expect(Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root }).exitCode).toBe(0)
}

describe('the scripts migration — the next: line is a step that run would not refuse', () => {
  it('names git init outside a git work tree, and drops it inside one', async () => {
    const root = await workspace({ build: 'tsc' })
    expect(nextLine(root)).toBe('next: git init, then vx run build --all')
    gitInit(root)
    expect(nextLine(root)).toBe('next: vx run build --all')
  })

  it('with no scripts mapped, names declaring a task first', async () => {
    const root = await workspace({})
    expect(nextLine(root)).toBe(
      'next: git init, declare a task as the example shows, then vx run build --all',
    )
    gitInit(root)
    expect(nextLine(root)).toBe(
      'next: declare a task as the example shows, then vx run build --all',
    )
  })

  // A `build` script added after the package got its config is in no config.
  it('names a task a kept config declares, not one its scripts gained since', async () => {
    const root = await workspace({ build: 'tsc', clean: 'rm -rf dist' })
    gitInit(root)
    const config = path.join(root, 'packages', 'app', 'vx.config.mjs')
    const declares = (tasks: string) => writeFile(config, `export default { tasks: ${tasks} }\n`)
    await declares("{ clean: { exec: { command: 'rm -rf dist' } } }")
    expect(nextLine(root)).toBe('next: vx run clean --all')
    await declares(
      "{ 'build:js': { exec: { command: 'tsc' } }, clean: { exec: { command: 'x' } } }",
    )
    expect(nextLine(root)).toBe('next: vx run clean --all')
    await declares("{ build: { exec: { command: 'tsc' } } }")
    expect(nextLine(root)).toBe('next: vx run build --all')
  })
})
