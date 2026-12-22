// `.vx/cache` as its own mount (a container's cache volume): the folder
// cannot be removed, and `vx cache clean` crashed on EBUSY with the store's
// entries left. Unsafe: a mount, made with no privilege by bubblewrap.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { BIN } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const BWRAP = Bun.which('bwrap')

let root: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-clean-mount-' })
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && echo built > dist/out.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }\n`,
    files: { 'src/i.txt': 'x\n' },
  })
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it.skipIf(BWRAP === null && process.env['VX_REQUIRE_SANDBOX'] !== '1')(
  'cache clean empties a cache folder that is a mount point, and the store',
  async () => {
    const vx = `${process.execPath} ${BIN}`
    const cache = path.join(root, '.vx', 'cache')
    const proc = Bun.spawn(
      [
        BWRAP!,
        ...['--dev-bind', '/', '/', '--tmpfs', cache, '--chdir', root, '/bin/sh', '-ec'],
        `${vx} lock >/dev/null; ${vx} run build --all >/dev/null
         ${vx} cache clean --format json; ls -A ${cache}; ${vx} cache clean --dry --format json`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [out, err] = await Promise.all([proc.stdout.text(), proc.stderr.text()])
    expect([await proc.exited, err]).toEqual([0, ''])
    const [cleared, ...rest] = out.trim().split('\n')
    expect(JSON.parse(cleared!).bytesFreed).toBeGreaterThan(0)
    // Nothing between the two answers: the folder is empty.
    expect(rest).toHaveLength(1)
    expect(JSON.parse(rest[0]!).bytesFreed).toBe(0)
  },
  30_000,
)
