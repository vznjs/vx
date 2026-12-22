// A generated file is never written through a symlink the repo carries: a
// committed `vx.config.ts -> /outside/x` made `vx init` create /outside/x.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { open, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'bun:test'
import { applyMigration } from '../src/orchestrator/index.js'
import { writeAllOrNone, writeNoFollow } from '../src/util/index.js'
import type { MigrationPlan } from '../src/workspace/index.js'
import { BIN, vxSync } from './helpers/vx.js'

const CONFIG = `export default { tasks: { build: { exec: { command: 'true' } } } }\n`

let root: string
let outside: string
let victim: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-link-write-')))
  outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-link-outside-')))
  victim = path.join(outside, 'x')
  expect(Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root }).exitCode).toBe(0)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

const vx = (...args: string[]) => vxSync(root, args, { bin: BIN })

const refused = (at: string): string =>
  `refusing to write ${at}: it is a symlink to ${victim}; remove the link and run again`

it('vx init refuses a dangling vx.config.ts link and writes nothing', () => {
  symlinkSync(victim, path.join(root, 'vx.config.ts'))
  const r = vx('init')
  expect([r.code, existsSync(victim)]).toEqual([1, false])
  expect(r.err).toContain(refused(path.join(root, 'vx.config.ts')))
  // Refused before any write: no half-made workspace.
  expect(existsSync(path.join(root, '.vx', 'workspace.ts'))).toBe(false)
})

it('vx init refuses a dangling .vx/.gitignore link', () => {
  mkdirSync(path.join(root, '.vx'))
  symlinkSync(victim, path.join(root, '.vx', '.gitignore'))
  const r = vx('init')
  expect([r.code, existsSync(victim)]).toEqual([1, false])
  expect(r.err).toContain(refused(path.join(root, '.vx', '.gitignore')))
})

it('vx init --force leaves the file a link points at as it was', () => {
  writeFileSync(victim, 'mine\n')
  symlinkSync(victim, path.join(root, 'vx.config.ts'))
  const r = vx('init', '--force')
  expect([r.code, readFileSync(victim, 'utf8')]).toEqual([1, 'mine\n'])
  expect(r.err).toContain(refused(path.join(root, 'vx.config.ts')))
})

const migrate = (force: boolean) => {
  const plan: MigrationPlan = {
    headerNotes: [],
    projects: [{ name: 'a', dir: path.join(root, 'packages', 'a'), importLines: [], tasks: [] }],
    extraFiles: [],
    notes: [],
  }
  return applyMigration({
    root,
    metas: [],
    plan,
    source: 'turbo.json',
    verb: 'vx-migrate',
    dry: false,
    force,
  })
}

for (const [what, existing] of [
  ['a dangling', false],
  ['an existing', true],
] as const) {
  it(`a migration refuses a config that is a link to ${what} file`, async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    if (existing) writeFileSync(victim, 'mine\n')
    mkdirSync(path.join(root, 'packages', 'a'), { recursive: true })
    const at = path.join(root, 'packages', 'a', 'vx.config.ts')
    symlinkSync(victim, at)
    // --force: an existing file's own conflict check would refuse first.
    await expect(migrate(existing)).rejects.toThrow(refused(at))
    expect(existing ? readFileSync(victim, 'utf8') : existsSync(victim)).toEqual(
      existing ? 'mine\n' : false,
    )
    expect(existsSync(path.join(root, '.vx', 'workspace.ts'))).toBe(false)
  })
}

for (const [what, existing] of [
  ['a dangling', false],
  ['an existing', true],
] as const) {
  it(`vx lock refuses a review copy that is a link to ${what} file`, () => {
    mkdirSync(path.join(root, '.vx'))
    writeFileSync(path.join(root, '.vx', 'workspace.mjs'), 'export default { plugins: [] }\n')
    writeFileSync(path.join(root, 'vx.config.mjs'), CONFIG)
    if (existing) writeFileSync(victim, 'mine\n')
    const at = path.join(root, 'vx.lock.json')
    symlinkSync(victim, at)
    const r = vx('lock')
    expect(r.code).toBe(1)
    expect(r.err).toContain(refused(at))
    expect(existing ? readFileSync(victim, 'utf8') : existsSync(victim)).toEqual(
      existing ? 'mine\n' : false,
    )
  })
}

// Only the file's own name was checked: a cloned `.vx -> ../outside`
// made `vx init` write workspace.ts, the locks and their ignores there.
const outsideRefused = (at: string, link: string): string =>
  `refusing to write ${at}: ${link} resolves to ${outside}, outside the workspace; remove the link and run again`

it('vx init refuses a .vx linked outside the workspace and writes nothing there', () => {
  symlinkSync(outside, path.join(root, '.vx'))
  const r = vx('init')
  expect(r.code).toBe(1)
  expect(r.err).toContain(
    outsideRefused(path.join(root, '.vx', 'workspace.ts'), path.join(root, '.vx')),
  )
  expect(readdirSync(outside)).toEqual([])
})

it('vx init --plugin refuses a plugins directory linked outside the workspace', () => {
  mkdirSync(path.join(root, '.vx'))
  writeFileSync(path.join(root, '.vx', 'workspace.mjs'), 'export default { plugins: [] }\n')
  symlinkSync(outside, path.join(root, 'plugins'))
  const r = vx('init', '--plugin', 'executor')
  expect(r.code).toBe(1)
  expect(r.err).toContain(
    outsideRefused(path.join(root, 'plugins', 'package.json'), path.join(root, 'plugins')),
  )
  expect(readdirSync(outside)).toEqual([])
})

it('vx lock refuses a .vx linked outside the workspace and writes no lock there', () => {
  writeFileSync(path.join(outside, 'workspace.mjs'), 'export default { plugins: [] }\n')
  symlinkSync(outside, path.join(root, '.vx'))
  writeFileSync(path.join(root, 'vx.config.mjs'), CONFIG)
  const r = vx('lock')
  expect(r.code).toBe(1)
  expect(r.err).toContain(
    outsideRefused(path.join(root, '.vx', 'projects.lock'), path.join(root, '.vx')),
  )
  expect(readdirSync(outside)).toEqual(['workspace.mjs'])
})

// A network disk says it is full at the sync, not at the write: the half file
// was renamed over the good one, and `vx lock` said it was written.
it('a write the disk refuses at the sync leaves the old file', async () => {
  const file = path.join(root, 'kept')
  writeFileSync(file, 'old')
  const probe = await open(file)
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
  await probe.close()
  const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  vi.spyOn(proto, 'sync').mockRejectedValue(full)
  const code = (e: NodeJS.ErrnoException) => e.code
  expect(await writeAllOrNone([{ file, text: 'new', shown: 'kept' }], root).catch(code)).toBe(
    'ENOSPC',
  )
  expect(await writeNoFollow(file, 'new', root).catch(code)).toBe('ENOSPC')
  expect([readFileSync(file, 'utf8'), readdirSync(root).sort()]).toEqual(['old', ['.git', 'kept']])
})
