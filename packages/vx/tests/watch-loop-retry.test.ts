// A cycle a plugin refused retries on a timer: the install it asked for can
// write only where the watch hears nothing (pnpm links a workspace package
// into an ignored node_modules), and the loop stayed idle on the old build
// until the next save. The gate here is a file outside the workspace, which
// no watcher hears.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { executions, startWatch, until, useWatchFixture } from './helpers/watch-loop.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

describe('vx watch retries a failed cycle', () => {
  const f = useWatchFixture()
  let outside = ''
  afterEach(async () => {
    if (outside !== '') await rm(outside, { recursive: true, force: true })
  })

  it('a refusal lifted where the watch hears nothing re-runs with no save', async () => {
    outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-gate-'))
    const gate = path.join(outside, 'closed')
    await writeFile(
      path.join(f.root, '.vx', 'workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/gate',
          `{ setup() { if (process.getBuiltinModule('node:fs').existsSync(${JSON.stringify(gate)})) throw new Error('gate closed') } }`,
        ),
      ]),
    )
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await until(async () => (await executions(f.log)) === 1, 'the initial run')
    await writeFile(gate, '')
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
    await until(() => w.err().includes('gate closed'), 'the refused cycle')
    await rm(gate)
    await until(async () => (await executions(f.log)) === 2, 'the retry once the gate opens')
    expect(await readFile(path.join(f.dir, 'dist', 'out.txt'), 'utf8')).toBe('a2\n')
    // Said once: the retries that met the same refusal said nothing.
    expect(w.err().split('gate closed').length - 1).toBe(1)
  }, 40_000)
})
