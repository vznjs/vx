// `vx-migrate --dry | head -1`, or leaving `less` early, ended in a stack:
// the writes after the reader left raise EPIPE. The verdict is vx-migrate's own.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'

const BIN = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')

it.each(['| true', '2>&1 | true'])(
  'a reader that left (`%s`) is no failure',
  (pipe) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vx-migrate-reader-'))
    try {
      const dir = path.join(root, 'packages', 'a')
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(root, 'package.json'), '{"name":"r","workspaces":["packages/*"]}')
      writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}')
      writeFileSync(path.join(dir, 'package.json'), '{"name":"a","scripts":{"build":"true"}}')
      const p = Bun.spawnSync(
        ['bash', '-c', `set -o pipefail; "$@" ${pipe}`, '_', process.execPath, BIN, '--dry'],
        {
          cwd: root,
          env: { ...process.env, HOME: root, NO_COLOR: '1' },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      expect(p.stderr.toString()).not.toContain('EPIPE')
      expect(p.exitCode).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000,
)
