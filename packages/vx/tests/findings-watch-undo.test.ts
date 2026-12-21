// Hardening find D12 (/mnt/project-files/org/hardening-findings/distributed.md):
// fails on main ef66f29. An uncommitted edit undone while watch's first run
// runs: the file is as committed again, so git lists nothing, and watch keeps
// the output of the edit.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/orchestrator-fixture.js'
import { lock } from './helpers/orchestrator.js'

const BIN = path.join(import.meta.dir, '../src/bin.ts')
let watch: Bun.Subprocess | undefined
afterEach(async () => {
  watch?.kill('SIGINT')
  await watch?.exited
})

it.each([
  ['back to what is committed', 'one'],
  ['to something else', 'three'],
])(
  'D12: an edit made in the first run, %s',
  async (_, then) => {
    const { root } = await makeWorkspace('vx-findings-undo-')
    const state = mkdtempSync('/tmp/vx-findings-undo-state-')
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
      build: { exec: { command: 'cp src.txt out.txt' }, inputs: { files: ['src.txt'] }, outputs: { files: ['out.txt'] }, cache: true },
      test: { dependsOn: ['build'], exec: { command: 'sleep 1' }, inputs: { files: [] } },
    } }`,
    )
    const src = path.join(dir, 'src.txt')
    const out = () => {
      try {
        return readFileSync(path.join(dir, 'out.txt'), 'utf8')
      } catch {
        return ''
      }
    }
    const until = async (want: string) => {
      for (let i = 0; i < 100 && out() !== want; i++) await Bun.sleep(50)
      return out()
    }
    writeFileSync(src, 'one')
    writeFileSync(path.join(root, '.gitignore'), 'out.txt\n')
    await lock(root)
    for (const a of [
      ['add', '-A'],
      ['commit', '-qm', 'i'],
    ])
      Bun.spawnSync(['git', ...a], { cwd: root })
    // The edit someone is working on as they start watch.
    writeFileSync(src, 'two')
    watch = Bun.spawn(['bun', BIN, 'watch', 'test'], {
      cwd: dir,
      env: { ...process.env, VX_CACHE_DIR: path.join(state, 'cache') },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    expect(await until('two')).toBe('two')
    // `build` is done, `test` runs: the first run is still going.
    writeFileSync(src, then)
    expect(await until(then)).toBe(then)
    watch.kill('SIGINT')
    await watch.exited
    await rm(root, { recursive: true, force: true })
    rmSync(state, { recursive: true, force: true })
  },
  30_000,
)
