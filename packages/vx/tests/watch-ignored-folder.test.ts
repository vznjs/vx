// A folder git ignores whole (`.venv`, `target`) was walked and watched like
// any other: 40,000 files in one held a polling watch at a whole core, and
// took the OS's watches from the sources. Entered only where a task may read.

import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { gitIn } from './helpers/workspace.js'
import {
  SETTLE_MS,
  executions,
  initialOnly,
  startWatch,
  until,
  useWatchFixture,
} from './helpers/watch-loop.js'

const FOLDERS = 150

/** The inotify watches `pid` holds. */
function watches(pid: number): number {
  let n = 0
  for (const fd of readdirSync(`/proc/${pid}/fdinfo`))
    try {
      n += readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8').split('inotify wd:').length - 1
    } catch {
      // Closed since.
    }
  return n
}

describe.skipIf(process.platform !== 'linux')('vx watch and a folder git ignores whole', () => {
  const f = useWatchFixture()

  const start = async (inputs: string, gitignore = 'dist\n.venv\n'): Promise<void> => {
    for (let i = 0; i < FOLDERS; i++)
      await mkdir(path.join(f.dir, '.venv', String(i)), { recursive: true })
    await writeFile(path.join(f.dir, '.venv', '1', 'a.txt'), 'v1\n')
    await writeFile(path.join(f.root, '.gitignore'), gitignore)
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'echo run >> ${f.log}' }${inputs} } } }\n`,
    )
    // Dumpable, or only root may read what it watches in /proc.
    f.watch = startWatch(f.root, ['--all'], { VX_DEBUG_DUMPABLE: '1' })
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
  }
  const cached = (files: string): string =>
    `, inputs: { files: [${files}] }, outputs: { files: [] }, cache: true`

  it('is not entered; un-ignored, it is', async () => {
    await start(cached(`'**/*.txt'`))
    const w = f.watch!
    expect(watches(w.proc.pid)).toBeLessThan(FOLDERS / 2)
    await writeFile(path.join(f.root, '.gitignore'), 'dist\n')
    await until(async () => (await executions(f.log)) === 2, 'the build with the folder')
    await Bun.sleep(SETTLE_MS)
    await writeFile(path.join(f.dir, '.venv', '1', 'a.txt'), 'v2\n')
    await until(async () => (await executions(f.log)) === 3, 'the build on the edit in it')
  }, 40_000)

  it('is watched where git ignores only the files in it now', async () => {
    // Beside a tracked file, or git names the folder above it.
    gitIn(f.root)('add', '-A')
    await mkdir(path.join(f.dir, 'src', 'gen'))
    await writeFile(path.join(f.dir, 'src', 'gen', 'x.log'), 'log\n')
    await start(cached(`'src/**'`), 'dist\n.venv\n*.log\n')
    // Past the look at what changed while the watches were armed.
    await Bun.sleep(SETTLE_MS)
    await writeFile(path.join(f.dir, 'src', 'gen', 'new.txt'), 'v1\n')
    await until(async () => (await executions(f.log)) === 2, 'the build with the new file')
  }, 40_000)

  for (const [who, inputs] of [
    ['an input names a file in it', cached(`'src/**', '.venv/1/a.txt'`)],
    ['a task with no inputs may read it', ''],
  ] as const)
    it(`is watched where ${who}`, async () => {
      await start(inputs)
      await Bun.sleep(200)
      await writeFile(path.join(f.dir, '.venv', '1', 'a.txt'), 'v2\n')
      await until(async () => (await executions(f.log)) === 2, 'the run on the edit in it')
    }, 40_000)
})
