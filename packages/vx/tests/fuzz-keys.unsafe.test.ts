// The stale-hit fuzzer is run by hand (docs/design/key-fuzzer-2026-10.md),
// so nothing noticed when its first `git stash` took a lock away and every
// seed stopped there (2026-12-22). This seed stashes at step 0.
//
// `.unsafe`: it drives git and real runs in a workspace of its own.
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'

it('the key fuzzer goes on past a stash', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-fuzz-'))
  try {
    const script = path.resolve(import.meta.dir, '../scripts/fuzz-keys.ts')
    const r = Bun.spawnSync([process.execPath, script, path.join(dir, 'w'), '2', '7701'], {
      env: { ...process.env, HOME: dir },
    })
    expect(r.stderr.toString() + r.stdout.toString()).toEndWith(
      '2 steps, seed 7701: no stale hit\n',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
