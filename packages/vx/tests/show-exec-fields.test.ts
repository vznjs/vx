// `vx show <task>` claims every field the run reads, yet its block left
// out `exec.interactive` (the task holds the terminal) and
// `exec.env.secret` (names masked whatever they are called) (X-47), and
// later `exec.platforms`, `outputs.clean`, `inputs.stability` and
// `exec.worker` (the worker type a distributed run places it on).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { panelTop } from '../src/ui/index.js'

const gradientRule = (c: { enabled: boolean }, title: string): string => panelTop(title, c)

// `vx lock`, then `vx show`: show reads the lock.
const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
let root: string | undefined
let root2: string | undefined
let root3: string | undefined

afterAll(async () => {
  for (const r of [root, root2, root3])
    if (r !== undefined) await rm(r, { recursive: true, force: true })
})

describe('vx show prints every field the run reads', () => {
  it('the pretty block carries each, in the order the run reads them', async () => {
    const ws = (root = await mkdtemp(path.join(os.tmpdir(), 'vx-show-exec-')))
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
    )
    await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource())
    const dir = path.join(root, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'a' }))
    await writeFile(
      path.join(dir, 'vx.config.mjs'),
      `
export default {
  tasks: {
    repl: {
      exec: {
        command: 'node',
        interactive: true,
        env: { passThrough: ['GH_PAT'], secret: ['GH_PAT'] },
      },
    },
    quiet: { exec: { command: 'true', interactive: false, worker: 'ubuntu' } },
    tsc: {
      exec: { command: 'tsc -b', platforms: ['linux-x64', 'darwin-arm64'] },
      inputs: { files: ['src/**'], stability: { strategy: 'mutable', severity: 'error' } },
      outputs: { files: ['dist/**'], clean: false },
      cache: true,
    },
  },
}
`,
    )
    const show = (target: string): string =>
      Bun.spawnSync({
        cmd: [process.execPath, BIN, 'show', target],
        cwd: ws,
        env: { ...process.env },
        stdout: 'pipe',
      }).stdout.toString()
    expect([show('a#repl'), show('a#quiet'), show('a#tsc')]).toEqual([
      [
        gradientRule({ enabled: false }, 'a#repl'),
        '  dir              packages/a',
        '  command          node',
        '  env.passThrough  GH_PAT',
        '  env.secret       GH_PAT',
        '  interactive      yes',
        '',
      ].join('\n'),
      [
        gradientRule({ enabled: false }, 'a#quiet'),
        '  dir          packages/a',
        '  command      true',
        '  worker       ubuntu',
        '  interactive  no',
        '',
      ].join('\n'),
      [
        gradientRule({ enabled: false }, 'a#tsc'),
        '  dir                        packages/a',
        '  command                    tsc -b',
        '  platforms                  linux-x64, darwin-arm64',
        '  inputs.files               src/**',
        '  inputs.stability.strategy  mutable',
        '  inputs.stability.severity  error',
        '  outputs.files              dist/**',
        '  outputs.clean              no',
        '  cache                      yes',
        '',
      ].join('\n'),
    ])
  })
})

// `exec.platforms` skips the task on any other machine, `outputs.clean`
// keeps what a miss would remove, and `inputs.stability` can fail the task:
// each changes what a run does, and the block printed none of them.
describe('vx show prints exec.platforms, outputs.clean and inputs.stability', () => {
  it('the pretty block carries all three', async () => {
    const ws = (root2 = await mkdtemp(path.join(os.tmpdir(), 'vx-show-exec-')))
    await writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
    )
    await Bun.write(path.join(ws, '.vx/workspace.mjs'), localWorkspaceSource())
    const dir = path.join(ws, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'a' }))
    await writeFile(
      path.join(dir, 'vx.config.mjs'),
      `
export default {
  tasks: {
    tsc: {
      exec: { command: 'tsc -b', platforms: ['darwin-arm64', 'linux-x64'] },
      inputs: { files: ['src/**'], stability: { strategy: 'mutable', severity: 'error' } },
      outputs: { files: ['dist/**'], clean: false },
      cache: true,
    },
  },
}
`,
    )
    const out = Bun.spawnSync({
      cmd: [process.execPath, BIN, 'show', 'a#tsc'],
      cwd: ws,
      env: { ...process.env },
      stdout: 'pipe',
    }).stdout.toString()
    expect(out).toBe(
      [
        gradientRule({ enabled: false }, 'a#tsc'),
        '  dir                        packages/a',
        '  command                    tsc -b',
        '  platforms                  darwin-arm64, linux-x64',
        '  inputs.files               src/**',
        '  inputs.stability.strategy  mutable',
        '  inputs.stability.severity  error',
        '  outputs.files              dist/**',
        '  outputs.clean              no',
        '  cache                      yes',
        '',
      ].join('\n'),
    )
  })
})

// A workspace `outputs.clean` / `inputs.stability.strategy` folds into every
// inheriting task's key and decides its clear and its save, yet show printed
// only the task's own value: the task read as cleaned and checked.
describe('vx show prints an inherited workspace default', () => {
  it('fills it in, marked, where the task sets none', async () => {
    const ws = (root3 = await mkdtemp(path.join(os.tmpdir(), 'vx-show-exec-')))
    await writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
    )
    await Bun.write(
      path.join(ws, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [],
        '',
        undefined,
        "outputs: { clean: false }, inputs: { stability: { strategy: 'mutable' } }",
      ),
    )
    const dir = path.join(ws, 'packages', 'a')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'a' }))
    await writeFile(
      path.join(dir, 'vx.config.mjs'),
      `
export default {
  tasks: {
    tsc: {
      exec: { command: 'tsc -b' },
      inputs: { files: ['src/**'] },
      outputs: { files: ['dist/**'] },
    },
    own: {
      exec: { command: 'tsc -b' },
      inputs: { files: ['src/**'], stability: { strategy: 'unchecked' } },
      outputs: { files: ['lib/**'], clean: true },
    },
  },
}
`,
    )
    let env: Record<string, string> = {}
    const show = (...args: string[]): string =>
      Bun.spawnSync({
        cmd: [process.execPath, BIN, 'show', ...args],
        cwd: ws,
        env: { ...process.env, ...env },
        stdout: 'pipe',
      }).stdout.toString()
    // The stability variables beat the workspace's value and the task's own.
    env = { VX_INPUTS_STABILITY_STRATEGY: 'immutable', VX_INPUTS_STABILITY_SEVERITY: 'error' }
    for (const t of ['a#tsc', 'a#own']) {
      expect(show(t)).toContain(
        '  inputs.stability.strategy  immutable (VX_INPUTS_STABILITY_STRATEGY)\n' +
          '  inputs.stability.severity  error (VX_INPUTS_STABILITY_SEVERITY)\n',
      )
    }
    env = {}
    expect([show('a#tsc'), show('a#own')]).toEqual([
      [
        gradientRule({ enabled: false }, 'a#tsc'),
        '  dir                        packages/a',
        '  command                    tsc -b',
        '  inputs.files               src/**',
        '  inputs.stability.strategy  mutable (workspace default)',
        '  outputs.files              dist/**',
        '  outputs.clean              no (workspace default)',
        '',
      ].join('\n'),
      [
        gradientRule({ enabled: false }, 'a#own'),
        '  dir                        packages/a',
        '  command                    tsc -b',
        '  inputs.files               src/**',
        '  inputs.stability.strategy  unchecked',
        '  outputs.files              lib/**',
        '  outputs.clean              yes',
        '',
      ].join('\n'),
    ])
    const json = JSON.parse(show('a#tsc', '--format', 'json')) as {
      config: { inputs: { stability: { strategy: string } }; outputs: { clean: boolean } }
    }
    expect([json.config.inputs.stability.strategy, json.config.outputs.clean]).toEqual([
      'mutable',
      false,
    ])
  })
})
