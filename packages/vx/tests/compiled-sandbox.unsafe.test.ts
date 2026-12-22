// The published vx is a compiled binary, and the sandbox is a plugin
// (`@vzn/vx-sandbox`) it loads from the workspace's install. Its helpers
// (SRT's `apply-seccomp`, vx's observer) are files of that install: a
// compiled vx must find them there and run them in place, or a refused
// write is reported by nothing (0.0.655: "EROFS … mkdir dist", no word of
// the sandbox, no fix). Built as the release builds it (vx.config.ts).

import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { applySeccompPath } from '@vzn/vx-sandbox/testing'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('compiled sandbox test')
const pkg = path.resolve(import.meta.dir, '..')

describe.skipIf(!available || process.platform !== 'linux')('a compiled vx', () => {
  let tmp = ''
  let bin = ''
  let root = ''
  const env = (): Record<string, string> => ({
    PATH: process.env['PATH'] ?? '',
    HOME: path.join(tmp, 'home'),
    XDG_CACHE_HOME: path.join(tmp, 'xdg'),
    NO_COLOR: '1',
    // A compiled vx hands off to the workspace's own install.
    VX_HANDED_OFF: '1',
  })
  const vx = (...args: string[]): { code: number; out: string } => run({}, ...args)
  const run = (extra: Record<string, string>, ...args: string[]): { code: number; out: string } => {
    const p = Bun.spawnSync({ cmd: [bin, ...args], cwd: root, env: { ...env(), ...extra } })
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
  }

  beforeAll(async () => {
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-compiled-sb-')))
    bin = path.join(tmp, 'vx')
    const built = Bun.spawnSync({
      cmd: [
        process.execPath,
        'build',
        '--compile',
        '--no-compile-autoload-dotenv',
        '--compile-exec-argv=--define=process.env.NODE_ENV:process.env.NODE_ENV',
        '--no-compile-autoload-bunfig',
        '--compile-autoload-package-json',
        '--compile-autoload-tsconfig',
        '--minify',
        '--bytecode',
        '--compile-jit-policy=16',
        '--format=esm',
        '--splitting',
        'src/bin.ts',
        '--outfile',
        bin,
      ],
      cwd: pkg,
      stderr: 'pipe',
    })
    if (built.exitCode !== 0) throw new Error(built.stderr.toString())
    root = realpathSync(await makeWorkspace({ prefix: 'vx-compiled-sb-ws-' }))
    await addProject(root, 'app', {
      files: { 'src/a.txt': 'a' },
      config: `export default { tasks: {
        leak: { exec: { command: 'echo x > out.txt', sandbox: { allow: { read: ['.'] } } } },
        quiet: { exec: { command: '{ echo x > out.txt; } 2>/dev/null; true', sandbox: { allow: { read: ['.'] } } } },
        narrow: { exec: { command: 'mkdir -p dist && cat src/a.txt > dist/a.txt', sandbox: { allow: { read: ['src'], write: ['dist/'] } } } },
      } }\n`,
    })
    await gitInitCommit(root)
    const locked = vx('lock')
    if (locked.code !== 0) throw new Error(locked.out)
  }, 120_000)
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  })

  it('names a refused write and its grant', () => {
    const r = vx('run', 'leak', '--all')
    expect(r.code).toBe(1)
    expect(r.out).toContain(`openat(${root}/packages/app/out.txt) = a write no grant covers`)
    expect(r.out).toContain('fix: exec.sandbox.allow: { write:')
  }, 60_000)

  it('fails a task that swallowed its refused write', () => {
    const r = vx('run', 'quiet', '--all')
    expect(r.out).toContain('a write no grant covers')
    expect(r.code).toBe(1)
  }, 60_000)

  // Run in place from the plugin's install: nothing copied out, so a task
  // granted only `src` still reaches them (2026-12-14: copies under a cache
  // home inside the workspace were hidden, exit 127).
  it('runs the helpers in place, copying none out', () => {
    const r = run({ XDG_CACHE_HOME: path.join(root, '.cache') }, 'run', 'narrow', '--all')
    expect(r.out).not.toContain('No such file or directory')
    expect(r.code).toBe(0)
    expect(existsSync(path.join(root, '.cache', 'vx', 'helpers'))).toBe(false)
  }, 60_000)
})

it.skipIf(process.platform !== 'linux')('the seccomp helper is SRT’s vendored file', async () => {
  const p = await applySeccompPath()
  expect(p).toMatch(/sandbox-runtime\/vendor\/seccomp\/(x64|arm64)\/apply-seccomp$/)
  expect(existsSync(p!)).toBe(true)
})
