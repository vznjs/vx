// A config the file system would not take ended vx-migrate with source lines
// and a stack; `vx init` says one line. A path that is too long stands for a
// full disk and a read-only folder, which a test cannot make as root.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096

it('says a write the file system refused in one line, under a code of its own', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vx-migrate-fs-'))
  try {
    // `package.json` fits; the temp name a config is written to does not.
    let dir = path.join(root, 'packages')
    const room = PATH_MAX - '/package.json'.length - 2
    while (room - dir.length > 1) dir += `/${'d'.repeat(Math.min(200, room - dir.length - 1))}`
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(root, 'package.json'), '{"name":"r","workspaces":["packages/**"]}')
    writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}')
    writeFileSync(path.join(root, 'turbo.json'), '{"tasks":{"build":{}}}')
    writeFileSync(path.join(dir, 'package.json'), '{"name":"a","scripts":{"build":"true"}}')
    const run = (...args: string[]) => {
      const p = Bun.spawnSync([process.execPath, '--no-install', BIN, '--no-install', ...args], {
        cwd: root,
        env: { ...process.env, HOME: root, NO_COLOR: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
    }
    const r = run()
    expect(r.err).toMatch(/vx-migrate: ENAMETOOLONG: .* — that path is longer than the file system/)
    expect(r.err).not.toContain('    at ')
    expect(r.code).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
