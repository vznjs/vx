// A member directory the committed .gitignore ignores, with a manifest git
// does not track, is machine-local: the manager installs it, so the
// lockfile lists it, and the lock held it as a project. A fresh clone,
// where it is not, then refused every run (`vx lock --check`). A member
// the lock holds is one every clone has.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { commitAll } from './helpers/affected.js'

const CORE_BIN = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')

const made: string[] = []
afterEach(async () => {
  for (const d of made.splice(0)) {
    await rm(d, { recursive: true, force: true })
    await rm(`${d}-cache`, { recursive: true, force: true })
  }
})

async function member(root: string, name: string): Promise<void> {
  await mkdir(path.join(root, 'packages', name), { recursive: true })
  await writeFile(
    path.join(root, 'packages', name, 'package.json'),
    JSON.stringify({ name, version: '1.0.0' }),
  )
}

/** `bun install`, then `vx lock`; the two locks' text. */
async function locked(root: string): Promise<string> {
  for (const cmd of [
    [process.execPath, 'install', '--silent'],
    [process.execPath, CORE_BIN, 'lock'],
  ]) {
    // The sandbox mounts the user's install cache read-only.
    const env = {
      ...process.env,
      BUN_INSTALL_CACHE_DIR: path.join(root, '..', `${path.basename(root)}-cache`),
    }
    const r = Bun.spawnSync({ cmd, cwd: root, env })
    if (r.exitCode !== 0) throw new Error(`${cmd[1]}: ${new TextDecoder().decode(r.stderr)}`)
  }
  return readLocks(root)
}

async function readLocks(root: string): Promise<string> {
  const read = (f: string) => readFile(path.join(root, '.vx', f), 'utf8')
  return `${await read('projects.lock')}\n${await read('dependencies.lock')}`
}

// `workspaces: ["packages/**"]` and a build that writes dist/cjs/package.json:
// `vx lock` refused the lockfile as out of date, and the install it asked
// for wrote the build output into it.
it('a gitignored manifest a build wrote after the install refuses nothing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-lockfile-built-manifest-'))
  made.push(root)
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/**'] }),
  )
  await writeFile(path.join(root, '.gitignore'), 'node_modules\ndist\n')
  await member(root, 'a')
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
  )
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  commitAll(root)
  const before = await locked(root)
  const lock = (): string => {
    const r = Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
    return r.exitCode === 0 ? 'ok' : new TextDecoder().decode(r.stderr)
  }
  await member(root, 'a/dist/cjs')
  expect(lock()).toBe('ok')
  expect(await readLocks(root)).toBe(before)
  // CONTROL: one no .gitignore names is a workspace the lockfile lacks.
  await member(root, 'a/out')
  expect(lock()).toContain('it does not list the workspace packages/a/out')
}, 30_000)

it('a gitignored, untracked member is no project; a force-added one is', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-lockfile-ignored-member-'))
  made.push(root)
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'] }),
  )
  await writeFile(path.join(root, '.gitignore'), 'node_modules\npackages/local\npackages/kept\n')
  await member(root, 'a')
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
  )
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  commitAll(root)
  const clone = await locked(root)
  await member(root, 'local')
  expect(await locked(root)).toBe(clone)
  // Tracked despite the rule: every clone has it.
  await member(root, 'kept')
  Bun.spawnSync({ cmd: ['git', 'add', '-f', 'packages/kept/package.json'], cwd: root })
  expect(await locked(root)).toContain('packages/kept')
}, 30_000)

// One path per member: git held each index entry against every one of them.
it('asks git for the manifests by name, however many members there are', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-lockfile-asks-'))
  made.push(root)
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'] }),
  )
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n')
  for (let i = 0; i < 12; i++) await member(root, `m${i}`)
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
  )
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  commitAll(root)
  const bin = path.join(`${root}-cache`, 'git-shim')
  const log = path.join(bin, 'log')
  await mkdir(bin, { recursive: true })
  await writeFile(
    path.join(bin, 'git'),
    `#!/bin/sh\necho "$*" >> ${log}\nPATH=\${PATH#*:} exec git "$@"\n`,
    { mode: 0o755 },
  )
  const before = process.env['PATH']
  process.env['PATH'] = `${bin}:${before}`
  try {
    await locked(root)
  } finally {
    process.env['PATH'] = before
  }
  const asked = await readFile(log, 'utf8')
  expect(asked).toContain(':(glob)**/package.json')
  expect(asked).not.toContain('packages/m7/package.json')
}, 60_000)
