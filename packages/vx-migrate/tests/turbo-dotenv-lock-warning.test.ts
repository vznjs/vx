// turbo() keys a package's gitignored `.env` files through a runtime probe
// that prints each file's name and bytes, yet `vx lock` said the file was
// left out of a `.env*` glob (git ignores it). A probe that names the
// file keys it, so the note is not said.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { useTurboWorkspace } from './helpers/turbo-workspace.js'

const CORE = path.resolve(import.meta.dir, '../node_modules/.bin/vx')

const ws = useTurboWorkspace({ tasks: { build: { outputs: ['dist/**'] } } })

async function lock(inputs: readonly string[]): Promise<string> {
  const root = ws.root
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({ tasks: { build: { inputs, outputs: ['dist/**'] } } }),
  )
  await writeFile(path.join(root, '.gitignore'), 'dist\n.env*\n')
  await writeFile(path.join(root, 'packages', 'app', '.env'), 'A=1\n')
  await writeFile(path.join(root, 'packages', 'lib', '.env.local'), 'A=2\n')
  Bun.spawnSync({ cmd: ['git', 'add', '-A'], cwd: root })
  const r = Bun.spawnSync([process.execPath, CORE, 'lock'], {
    cwd: root,
    env: { ...process.env, HOME: root },
    stderr: 'pipe',
  })
  expect(r.exitCode).toBe(0)
  return r.stderr.toString()
}

describe('turbo(): vx lock and a probed .env', () => {
  it('names no .env the probe keys', async () => {
    expect(await lock(['src/**', '.env*'])).not.toContain('.env')
  }, 30_000)

  it('names no .env the probe keys beside $TURBO_DEFAULT$', async () => {
    expect(await lock(['$TURBO_DEFAULT$', '.env*'])).not.toContain('.env')
  }, 30_000)
})
