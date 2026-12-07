// The files a claimed file's digests read besides it (`FingerprintDigests.extras`,
// recorded by `vx lock`): a `file:` dependency's directory, a patch. A run
// keys them, so a fresh `vx run` missed after an edit to one, and the watch
// heard none of them: it idled over outputs built from the old bytes.
// So did an edit to `.git/info/exclude`, which keys read as a `.gitignore`.

import { link, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { PLUGIN_IMPORT, packagesSource, pluginSource } from './helpers/plugin.js'
import {
  ARMS,
  arms,
  initialOnly,
  startWatch,
  until,
  useWatchFixture,
} from './helpers/watch-loop.js'
import { BIN } from './helpers/vx.js'

const claimant = (extras: readonly string[]): string =>
  `${PLUGIN_IMPORT}export default { plugins: [${packagesSource()}, ${pluginSource(
    'org/claimant',
    `{ fingerprint: { files: ['custom.lock'], affected: () => undefined, digests: () => ({ hash: 'h', projects: {}, extras: ${JSON.stringify(extras)} }) } }`,
  )}] }\n`

// Polling reports a folder renamed in, never the files in it, as macOS's stream may.
const MODES: [string, Record<string, string>][] = [
  ['events', {}],
  ['polling', { VX_WATCH_POLL: '1' }],
]

describe('vx watch and the files a claimed file names', () => {
  const f = useWatchFixture()
  let outside = ''
  afterEach(() => {
    if (outside !== '') rmSync(outside, { recursive: true, force: true })
    outside = ''
  })

  const seed = async (extras: readonly string[]): Promise<void> => {
    await writeFile(path.join(f.root, 'custom.lock'), 'v1\n')
    await mkdir(path.join(f.root, 'vendor/left/lib'), { recursive: true })
    await writeFile(path.join(f.root, 'vendor/left/lib/index.js'), 'L1\n')
    await mkdir(path.join(f.root, 'patches'), { recursive: true })
    await writeFile(path.join(f.root, 'patches/left.patch'), 'p1\n')
    await Bun.write(path.join(f.root, '.vx/workspace.mjs'), claimant(extras))
  }

  it('an edit under a recorded directory is a cycle', async () => {
    await seed(['vendor/left'])
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.root, 'vendor/left/lib/index.js'), 'L2\n')
    await until(() => w.cycles() === 1, 'the cycle for the linked directory')
    expect(w.out()).toContain('changed root vendor/left/lib/index.js')
  }, 40_000)

  it('a recorded directory removed and put back is heard again', async () => {
    // A checkout that restores `vendor/left` makes a new folder: the old arm
    // held the deleted one's inode, and an edit after it was never a cycle.
    await seed(['vendor/left'])
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await rm(path.join(f.root, 'vendor/left'), { recursive: true })
    await until(() => w.cycles() === 1, 'the cycle for the removal')
    await mkdir(path.join(f.root, 'vendor/left/lib'), { recursive: true })
    await writeFile(path.join(f.root, 'vendor/left/lib/index.js'), 'L3\n')
    await until(() => w.cycles() === 2, 'the cycle for the folder put back')
    await writeFile(path.join(f.root, 'vendor/left/lib/index.js'), 'L4\n')
    await until(() => w.cycles() === 3, 'the cycle for an edit in it')
  }, 40_000)

  it('an edit under a recorded directory git ignores is a cycle', async () => {
    // Yarn 1's copy of a `file:` dependency: an install rewrites it under
    // `node_modules`, and the keys that read it move.
    await seed(['node_modules/left'])
    await writeFile(path.join(f.root, '.gitignore'), 'node_modules\n')
    await mkdir(path.join(f.root, 'node_modules/left'), { recursive: true })
    await writeFile(path.join(f.root, 'node_modules/left/index.js'), 'C1\n')
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.root, 'node_modules/left/index.js'), 'C2\n')
    await until(() => w.cycles() === 1, 'the cycle for the ignored copy')
    expect(w.out()).toContain('changed root node_modules/left/index.js')
  }, 40_000)

  it.each(MODES)(
    'a hardlinked copy an install puts back after a source save is a cycle (%s)',
    async (_mode, env) => {
      // pnpm hardlinks a `file:` dependency's files into its copy: a save to
      // the source rewrites the copy with no event on the copy's path. After
      // a checkout, the install that put the copy back to bytes this loop had
      // seen ran nothing, though the last cycle read the source's save.
      await seed(['vendor/left', 'node_modules/left'])
      await writeFile(path.join(f.root, '.gitignore'), 'node_modules\n')
      const source = path.join(f.root, 'vendor/left/lib/index.js')
      const copy = path.join(f.root, 'node_modules/left')
      const tmp = path.join(f.root, 'node_modules/left_tmp')
      await mkdir(copy, { recursive: true })
      await writeFile(path.join(copy, 'index.js'), 'L0\n')
      const install = async (put: (to: string) => Promise<void>): Promise<void> => {
        await mkdir(tmp)
        await put(path.join(tmp, 'index.js'))
        await rm(copy, { recursive: true })
        await rename(tmp, copy)
      }
      f.watch = startWatch(f.root, ['--all'], env)
      const w = f.watch
      await until(() => w.out().includes('watching '), 'the watching marker')
      await initialOnly(w, f.log)
      // An edit inside a cycle is a change whatever it settles to: each waits for the one before to end.
      const ended = (n: number) => () => w.out().split('nothing ran').length - 1 === n
      await install((to) => link(source, to))
      await until(ended(1), 'the cycle for the install')
      await writeFile(source, 'L2\n')
      await until(ended(2), 'the cycle for the source save')
      await install((to) => writeFile(to, 'L1\n'))
      await until(() => w.cycles() === 3, 'the cycle for the copy put back')
    },
    40_000,
  )

  it.each(MODES)(
    'a recorded link whose target folder an install replaces is heard (%s)',
    async (_mode, env) => {
      // pnpm's `node_modules/dep` links into `.pnpm`, and an install renames
      // a new copy over the folder there: the link never moves.
      await seed(['node_modules/left'])
      await writeFile(path.join(f.root, '.gitignore'), 'node_modules\n')
      const store = path.join(f.root, 'node_modules/.store')
      await mkdir(path.join(store, 'left'), { recursive: true })
      await writeFile(path.join(store, 'left/index.js'), 'C1\n')
      await symlink('.store/left', path.join(f.root, 'node_modules/left'))
      f.watch = startWatch(f.root, ['--all'], env)
      const w = f.watch
      await until(() => w.out().includes('watching '), 'the watching marker')
      await initialOnly(w, f.log)
      for (const [n, text] of [
        [1, 'C2\n'],
        [2, 'C3\n'],
      ] as const) {
        await mkdir(path.join(store, 'left_tmp'))
        await writeFile(path.join(store, 'left_tmp/index.js'), text)
        await rm(path.join(store, 'left'), { recursive: true })
        await rename(path.join(store, 'left_tmp'), path.join(store, 'left'))
        await until(() => w.cycles() === n, `the cycle for install ${n}`)
      }
    },
    40_000,
  )

  it('an edit to a recorded patch file is a cycle', async () => {
    await seed(['patches/left.patch'])
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.root, 'patches/left.patch'), 'p2\n')
    await until(() => w.cycles() === 1, 'the cycle for the patch')
    expect(w.out()).toContain('changed root patches/left.patch')
  }, 40_000)

  it('a directory above the root is heard too', async () => {
    outside = mkdtempSync(path.join(os.tmpdir(), 'vx-watch-linked-'))
    await writeFile(path.join(outside, 'index.js'), 'O1\n')
    await seed([path.relative(f.root, outside)])
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(outside, 'index.js'), 'O2\n')
    await until(() => w.cycles() === 1, 'the cycle for the outside directory')
    expect(w.out()).toContain(`changed root ${path.relative(f.root, outside)}/index.js`)
  }, 40_000)

  it('a file a re-lock adds to the record is heard from the re-arm', async () => {
    await seed([])
    f.watch = startWatch(f.root, ['--all'], ARMS)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await Bun.write(path.join(f.root, '.vx/workspace.mjs'), claimant(['patches/left.patch']))
    await until(() => arms(w) === 2, 'the re-arm after the workspace config edit')
    const lock = Bun.spawnSync([process.execPath, BIN, 'lock'], {
      cwd: f.root,
      env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false' },
    })
    expect(lock.exitCode).toBe(0)
    await until(() => arms(w) === 3, 'the re-arm after the re-lock')
    const before = w.cycles()
    await writeFile(path.join(f.root, 'patches/left.patch'), 'p2\n')
    await until(() => w.cycles() === before + 1, 'the cycle for the newly recorded patch')
    expect(w.out()).toContain('changed root patches/left.patch')
  }, 40_000)

  it('an edit to .git/info/exclude is a cycle', async () => {
    f.watch = startWatch(f.root)
    const w = f.watch
    await until(() => w.out().includes('watching '), 'the watching marker')
    await initialOnly(w, f.log)
    await writeFile(path.join(f.root, '.git/info/exclude'), '*.log\n')
    await until(() => w.cycles() === 1, 'the cycle for info/exclude')
    expect(w.out()).toContain('changed root .git/info/exclude')
  }, 40_000)
})
