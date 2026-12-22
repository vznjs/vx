// A symlinked input keys the content behind it (linked-inputs.test.ts), so
// an edit there is an edit: `vx watch` armed only the project trees, and a
// link's target outside them (elsewhere in the workspace, or outside it)
// changed the key while the loop ran nothing.

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  SETTLE_MS,
  executions,
  initialOnly,
  startWatch,
  until,
  useWatchFixture,
} from './helpers/watch-loop.js'
import { addProject, gitIn } from './helpers/workspace.js'

describe('vx watch and a symlinked input', () => {
  const f = useWatchFixture()
  let outside = ''
  beforeEach(async () => {
    outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-linked-'))
  })
  afterEach(async () => {
    await rm(outside, { recursive: true, force: true })
  })

  it('an edit behind a file link outside the workspace starts a cycle', async () => {
    await writeFile(path.join(outside, 'o.txt'), 'o1\n')
    await symlink(path.join(outside, 'o.txt'), path.join(f.dir, 'src', 'o.txt'))
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(outside, 'o.txt'), 'o2\n')
    await until(() => w.cycles() === 1, 'the cycle for the edit behind the link')
    expect(w.out()).toContain('changed app src/o.txt')
    await until(async () => (await executions(f.log)) === 2, 'the rebuild')
  }, 40_000)

  it('an edit behind a directory link elsewhere in the workspace starts a cycle', async () => {
    await mkdir(path.join(f.root, 'shared', 'd'), { recursive: true })
    await writeFile(path.join(f.root, 'shared', 'd', 'x.txt'), 'x1\n')
    await symlink('../../../shared/d', path.join(f.dir, 'src', 'd'))
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.root, 'shared', 'd', 'x.txt'), 'x2\n')
    await until(() => w.cycles() === 1, 'the cycle for the edit behind the link')
    expect(w.out()).toContain('changed app src/d')
  }, 40_000)

  // `src/www -> ../dist`: the task's own outputs behind a link are no input,
  // so its write there starts nothing. Followed, every cycle wrote `dist`,
  // and `www` started the next one, without end (2026-12-01).
  it('a link to its own outputs: an edit runs once, its write starts nothing', async () => {
    await symlink('../dist', path.join(f.dir, 'src', 'www'))
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
    await until(async () => (await executions(f.log)) === 2, 'the rebuild')
    await Bun.sleep(SETTLE_MS * 2)
    expect(await executions(f.log), w.out()).toBe(2)
    expect(w.cycles(), w.out()).toBe(1)
  }, 40_000)

  // `dist -> out`: the output folder is the link, so a write through it is
  // the task's own. The link's arm (out ignored) or the project's (out
  // untracked) judged `out/out.txt` by its real path, which no output glob
  // names, and started one more cycle per build (2026-12-05).
  for (const ignored of [true, false])
    it(`an output folder that is a link: its write starts nothing (target ${ignored ? 'ignored' : 'untracked'})`, async () => {
      await mkdir(path.join(f.dir, 'out'))
      await symlink('out', path.join(f.dir, 'dist'))
      if (ignored) await writeFile(path.join(f.root, '.gitignore'), 'out/\n')
      gitIn(f.root)('add', '-A', '--', ':!app/out')
      f.watch = startWatch(f.root)
      const w = f.watch
      await until(() => w.out().includes('watching '), 'the watching marker')
      await initialOnly(w, f.log)
      await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
      await until(async () => (await executions(f.log)) === 2, 'the rebuild')
      await Bun.sleep(SETTLE_MS * 2)
      expect(w.cycles(), w.out()).toBe(1)
    }, 40_000)

  // `dist -> out` under `dist/assets/**`: the link is above the glob's folder.
  it('an output folder below a link: its write starts nothing', async () => {
    await writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: {
        exec: { command: 'mkdir -p dist/assets && cat src/*.txt > dist/assets/out.txt && echo run >> ${f.log}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/assets/**'] }, cache: true } } }\n`,
    )
    await mkdir(path.join(f.dir, 'out'))
    await symlink('out', path.join(f.dir, 'dist'))
    await writeFile(path.join(f.root, '.gitignore'), 'out/\n')
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.dir, 'src', 'a.txt'), 'a2\n')
    await until(async () => (await executions(f.log)) === 2, 'the rebuild')
    await Bun.sleep(SETTLE_MS * 2)
    expect(w.cycles(), w.out()).toBe(1)
  }, 40_000)

  // A file behind a directory link judged by its bytes, as one in the
  // project is: read by size and times, a save with no change (or a touch)
  // started an "up-to-date" cycle (2026-12-05).
  it('a file behind a directory link rewritten with the same bytes starts nothing', async () => {
    await mkdir(path.join(f.root, 'shared', 'd'), { recursive: true })
    await writeFile(path.join(f.root, 'shared', 'd', 'x.txt'), 'x1\n')
    await symlink('../../../shared/d', path.join(f.dir, 'src', 'd'))
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await Bun.sleep(200)
    await writeFile(path.join(f.root, 'shared', 'd', 'x.txt'), 'x1\n')
    await Bun.sleep(SETTLE_MS)
    expect(w.cycles(), w.out()).toBe(0)
    // Control: new bytes there are an edit.
    await writeFile(path.join(f.root, 'shared', 'd', 'x.txt'), 'x2\n')
    await until(() => w.cycles() === 1, 'the cycle for the edit behind the link')
  }, 40_000)

  // Control: the target rewritten with its own bytes is no change.
  it('the target rewritten with the same bytes starts nothing', async () => {
    await writeFile(path.join(outside, 'o.txt'), 'o1\n')
    await symlink(path.join(outside, 'o.txt'), path.join(f.dir, 'src', 'o.txt'))
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(outside, 'o.txt'), 'o1\n')
    await Bun.sleep(SETTLE_MS)
    expect(w.cycles()).toBe(0)
  }, 40_000)

  /** Watches, then edits `file` and waits for the build that reads it. */
  const heard = async (file: string, label: string): Promise<void> => {
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(file, 'edited\n')
    await until(() => w.cycles() === 1, `the cycle for ${label}`)
    expect(w.out()).toContain(`changed ${label}`)
    await until(async () => (await executions(f.log)) === 2, 'the rebuild')
  }
  /** `app#build` with other inputs. */
  const inputs = (declared: string): Promise<void> =>
    writeFile(
      path.join(f.dir, 'vx.config.mjs'),
      `export default { tasks: { build: {
        exec: { command: 'echo run >> ${f.log}' },
        inputs: { ${declared} }, outputs: { files: [] }, cache: true } } }\n`,
    )

  // The root `.env` linked into a package and git-ignored: git lists no
  // ignored link, so its target had no watcher.
  it('an edit behind a git-ignored link an input names starts a cycle', async () => {
    await inputs(`files: ['src/**', '.env']`)
    await writeFile(path.join(f.root, '.gitignore'), '.env\n')
    await writeFile(path.join(f.root, '.env'), 'A=1\n')
    await symlink('../../.env', path.join(f.dir, '.env'))
    gitIn(f.root)('add', '-A')
    await heard(path.join(f.root, '.env'), 'app .env')
  }, 40_000)

  it('an edit behind a git-ignored folder link an input names starts a cycle', async () => {
    await inputs(`files: ['src/**', 'conf/**']`)
    await writeFile(path.join(f.root, '.gitignore'), 'conf\n')
    await Bun.write(path.join(f.root, 'shared', '.env'), 'A=1\n')
    await symlink('../../shared', path.join(f.dir, 'conf'))
    gitIn(f.root)('add', '-A')
    await heard(path.join(f.root, 'shared', '.env'), 'app conf')
  }, 40_000)

  for (const where of ['the workspace', 'a folder outside it'])
    for (const kind of ['file', 'folder'])
      it(`an edit behind a ${kind} link in a linked folder of ${where} starts a cycle`, async () => {
        const at = where === 'the workspace' ? path.join(f.root, 'shared') : outside
        await Bun.write(path.join(at, 'cfg', 'a.txt'), 'a\n')
        await Bun.write(path.join(at, 'three', 't.txt'), 't1\n')
        await symlink(kind === 'file' ? '../three/t.txt' : '../three', path.join(at, 'cfg', 'in'))
        await symlink(path.join(at, 'cfg'), path.join(f.dir, 'src', 'cfg'))
        gitIn(f.root)('add', '-A')
        await heard(path.join(at, 'three', 't.txt'), 'app src/cfg')
      }, 40_000)

  it('an edit behind a root link `workspaceFiles` names starts a cycle, one behind another link none', async () => {
    await inputs(`files: ['src/**'], workspaceFiles: ['tsconfig.json']`)
    await Bun.write(path.join(f.root, 'shared', 'tsconfig.json'), '{}\n')
    await Bun.write(path.join(f.root, 'shared', 'other.json'), '{}\n')
    await symlink('shared/tsconfig.json', path.join(f.root, 'tsconfig.json'))
    await symlink('shared/other.json', path.join(f.root, 'other.json'))
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.root, 'shared', 'other.json'), '[]\n')
    await Bun.sleep(SETTLE_MS)
    expect(w.cycles(), w.out()).toBe(0)
    await writeFile(path.join(f.root, 'shared', 'tsconfig.json'), '[]\n')
    await until(() => w.cycles() === 1, 'the cycle for the edit behind the link')
    expect(w.out()).toContain('changed root tsconfig.json')
  }, 40_000)

  // Heard by its own path, which lies in no project, it was dropped.
  it('an edit behind a link while another task of the first run is under way starts a cycle', async () => {
    const go = path.join(outside, 'go')
    await writeFile(go, '')
    await Bun.write(path.join(f.root, 'shared', 'd', 'x.txt'), 'x1\n')
    await symlink('../../../shared/d', path.join(f.dir, 'src', 'd'))
    await addProject(
      f.root,
      'slow',
      `export default { tasks: { build: { exec: { command: 'while [ -f ${go} ]; do sleep 0.02; done' } } } }`,
    )
    gitIn(f.root)('add', '-A')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(async () => (await executions(f.log)) === 1, 'the first build')
    await Bun.sleep(500)
    await writeFile(path.join(f.root, 'shared', 'd', 'x.txt'), 'x2\n')
    await rm(go)
    await until(async () => (await executions(f.log)) === 2, 'the rebuild')
    expect(w.out()).toContain('changed app src/d')
  }, 40_000)
})
