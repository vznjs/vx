// `vx lock` writes the lock vx reads minified, a pretty `vx.lock.json`
// beside each project's config for review (2026-10-14), and
// `.vx/.gitattributes` so GitHub collapses the machine lock.

import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { noticed } from './helpers/notice.js'
import { readLockfile } from '../src/workspace/lockfile.js'
import { BIN, vxSync } from './helpers/vx.js'

const CONFIG = `export default { tasks: { build: { exec: { command: 'true' } } } }\n`

let root: string | undefined
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

const vx = (cwd: string, ...args: string[]) => vxSync(cwd, args, { bin: BIN })

const text = (p: string): Promise<string | null> =>
  Bun.file(p)
    .text()
    .catch(() => null)

it('writes the lock a line per project, a pretty review copy per config, and .vx/.gitattributes', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  const lock = (await text(path.join(r, '.vx', 'projects.lock')))!
  // The header, the project's line, its task's pointer, JSON and name.
  const lines = lock.trimEnd().split('\n')
  expect(lines).toHaveLength(5)
  expect(lines[1]).toBe('a\t{"path":"packages/a","file":"vx.config.mjs"}')
  expect(lines[2]).toMatch(/^#[0-9a-z]{7}$/)
  expect(lines[3]).toStartWith('{')
  expect(lines[4]).toMatch(/^\tbuild\t[0-9a-z]{4}$/)
  const review = (await text(path.join(dir, 'vx.lock.json')))!
  const locked = (await readLockfile(r))!.projects['packages/a']!.config!
  expect(JSON.parse(review)).toMatchObject(locked)
  expect(review).toStartWith('{\n  "tasks": {')
  expect(await text(path.join(r, '.vx', '.gitattributes'))).toBe(
    'projects.lock linguist-generated=true eol=lf\ndependencies.lock linguist-generated=true eol=lf\n',
  )
  expect(vx(r, 'lock', '--check').code).toBe(0)
})

// A workspace set up by hand and committed after `vx lock` got its
// `.vx/.gitignore` from the first run's cache: an untracked file, a dirty tree.
it('a workspace committed after vx lock stays clean after its first run', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-ignore-' }))
  await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  expect(await text(path.join(r, '.vx', '.gitignore'))).toBe('/cache\n/tmp\n')
  gitIn(r)('add', '-A')
  gitIn(r)('commit', '-q', '-m', 'init')
  const run = vx(r, 'run', 'build', '--all')
  expect(run.code, run.err).toBe(0)
  expect(gitIn(r)('status', '--porcelain')).toBe('')
})

it('vx lock --check fails on a stale or missing review copy', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-stale-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  await Bun.write(path.join(dir, 'vx.lock.json'), '{}\n')
  const stale = vx(r, 'lock', '--check')
  expect([stale.code, stale.err]).toEqual([
    1,
    noticed(
      `vx lock --check: "a" (packages/a/vx.lock.json) is not what its config resolves to here — run 'vx lock'\n`,
    ),
  ])
  await rm(path.join(dir, 'vx.lock.json'))
  const missing = vx(r, 'lock', '--check')
  expect([missing.code, missing.err]).toEqual([
    1,
    noticed(`vx lock --check: "a" has no packages/a/vx.lock.json — run 'vx lock'\n`),
  ])
  expect(vx(r, 'lock').code).toBe(0)
  expect(vx(r, 'lock', '--check').code).toBe(0)
})

it('vx lock --check names a review copy it cannot read, not a missing one', async () => {
  // A directory in the copy's place read as "has no packages/a/vx.lock.json".
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-unread-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  await rm(path.join(dir, 'vx.lock.json'))
  await mkdir(path.join(dir, 'vx.lock.json'))
  const unread = vx(r, 'lock', '--check')
  expect([unread.code, unread.err]).toEqual([
    1,
    noticed(
      `vx lock --check: "a" (packages/a/vx.lock.json) could not be read (EISDIR) — remove it and run 'vx lock'\n`,
    ),
  ])
})

it('vx lock --check fails on a review copy whose config is gone', async () => {
  // Its config deleted, the project kept (its package.json): the copy
  // still showed reviewers tasks nothing runs, and the audit passed.
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-orphan-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  await addProject(r, 'b', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  await rm(path.join(dir, 'vx.config.mjs'))
  expect(vx(r, 'lock').code).toBe(0)
  const orphan = vx(r, 'lock', '--check')
  expect([orphan.code, orphan.err]).toEqual([
    1,
    noticed(`vx lock --check: packages/a/vx.lock.json has no vx.config beside it — delete it\n`),
  ])
  await rm(path.join(dir, 'vx.lock.json'))
  expect(vx(r, 'lock', '--check')).toMatchObject({ code: 0, err: '' })
})

// A config renamed to a name vx does not read (`.json`, `.tsx`, `.jsx`)
// left its copy orphaned, and the notice said only "no vx.config beside
// it — delete it", with the config still there.
it('a review copy beside a config name vx does not read names that file', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-unsupported-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  await addProject(r, 'b', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  for (const name of ['vx.config.json', 'vx.config.tsx', 'vx.config.jsx']) {
    for (const old of ['vx.config.mjs', 'vx.config.json', 'vx.config.tsx', 'vx.config.jsx'])
      await rm(path.join(dir, old), { force: true })
    await Bun.write(path.join(dir, name), CONFIG)
    const line = `packages/a/vx.lock.json has no vx.config beside it: ${name} is not a config vx reads (ts, mts, js, mjs, cts, cjs)\n`
    const lock = vx(r, 'lock')
    expect([lock.code, lock.err]).toEqual([0, noticed(`vx lock: ${line}`, 'warn')])
    const check = vx(r, 'lock', '--check')
    expect([check.code, check.err]).toEqual([1, noticed(`vx lock --check: ${line}`)])
  }
})

// A directory nothing discovers once its config is gone (no package.json,
// no plugin) kept its copy too, and the audit passed: the copy then keyed
// the `**` of the project around it (2026-10-23).
it('vx lock --check names a review copy left where no project is', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-stray-' }))
  await addProject(r, 'a', { config: CONFIG })
  const gone = path.join(r, 'packages', 'a', 'old')
  await Bun.write(path.join(gone, 'vx.config.mjs'), CONFIG)
  expect(vx(r, 'lock').code).toBe(0)
  expect(await text(path.join(gone, 'vx.lock.json'))).not.toBeNull()
  await rm(path.join(gone, 'vx.config.mjs'))
  // `vx lock` names it too: it wrote clean, and the `--check` after it failed.
  const lock = vx(r, 'lock')
  expect([lock.code, lock.err]).toEqual([
    0,
    noticed(
      `vx lock: packages/a/old/vx.lock.json has no vx.config beside it — delete it\n`,
      'warn',
    ),
  ])
  const stray = vx(r, 'lock', '--check')
  expect([stray.code, stray.err]).toEqual([
    1,
    noticed(
      `vx lock --check: packages/a/old/vx.lock.json has no vx.config beside it — delete it\n`,
    ),
  ])
  await rm(path.join(gone, 'vx.lock.json'))
  expect(vx(r, 'lock', '--check')).toMatchObject({ code: 0, err: '' })
})

it('a committed project removed from disk leaves no stray copy to delete', async () => {
  // `rm -rf packages/b` before `git rm`: git still lists its copy, which
  // is already gone, and `vx lock` told the user to delete it.
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-removed-' }))
  await addProject(r, 'a', { config: CONFIG })
  const dir = await addProject(r, 'b', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  gitIn(r)('add', '-A')
  gitIn(r)('commit', '-qm', 'locked')
  await rm(dir, { recursive: true })
  expect(vx(r, 'lock')).toMatchObject({ code: 0, err: '' })
  expect(vx(r, 'lock', '--check')).toMatchObject({ code: 0, err: '' })
})

// git lists a removed project's committed copy until the removal is
// committed: the copy is gone, so there is nothing to delete.
it('a review copy git lists but the worktree deleted is not named', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-gone-' }))
  await addProject(r, 'a', { config: CONFIG })
  const old = await addProject(r, 'old', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  const git = gitIn(r)
  git('add', '-A')
  git('commit', '-q', '-m', 'lock')
  await rm(old, { recursive: true })
  expect(vx(r, 'lock')).toMatchObject({ code: 0, err: '' })
  expect(vx(r, 'lock', '--check')).toMatchObject({ code: 0, err: '' })
})

// A copy that cannot be written crashed with a stack after the new lock
// was already in place: the lock and its copies disagreed.
it('a review copy vx lock cannot write refuses the lock and leaves it as it was', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-blocked-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  const lockPath = path.join(r, '.vx', 'projects.lock')
  const before = await text(lockPath)
  await Bun.write(path.join(dir, 'vx.config.mjs'), CONFIG.replace("'true'", "'false'"))
  await rm(path.join(dir, 'vx.lock.json'))
  await Bun.write(path.join(dir, 'vx.lock.json', 'keep'), '')
  const blocked = vx(r, 'lock')
  expect([blocked.code, blocked.err]).toEqual([
    1,
    '✗ vx lock  lock not written\n\n' +
      '  a review copy could not be written\n' +
      '  EISDIR: packages/a/vx.lock.json\n\n' +
      '  fix  remove what stands at packages/a/vx.lock.json, then run vx lock again\n',
  ])
  expect(await text(lockPath)).toBe(before)
  await rm(path.join(dir, 'vx.lock.json'), { recursive: true })
  expect(vx(r, 'lock').code).toBe(0)
  expect(await text(lockPath)).not.toBe(before)
  expect(vx(r, 'lock', '--check')).toMatchObject({ code: 0, err: '' })
})

it('lock.reviewFiles: false writes none and checks none; an existing .gitattributes stays', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-off-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  await Bun.write(
    path.join(r, '.vx', 'workspace.mjs'),
    'export default { lock: { reviewFiles: false } }\n',
  )
  await Bun.write(path.join(r, '.vx', '.gitattributes'), 'mine\n')
  expect(vx(r, 'lock').code).toBe(0)
  expect(await text(path.join(dir, 'vx.lock.json'))).toBeNull()
  expect(vx(r, 'lock', '--check').code).toBe(0)
  expect(await text(path.join(r, '.vx', '.gitattributes'))).toBe('mine\n')
  // The variable says it too, as every setting's does.
  const p = Bun.spawnSync({
    cmd: [process.execPath, BIN, 'lock'],
    cwd: r,
    env: { ...process.env, VX_LOCK_REVIEW_FILES: 'true' },
  })
  expect(p.exitCode).toBe(0)
  expect(await text(path.join(dir, 'vx.lock.json'))).not.toBeNull()
})

it('vx lock --check reads a review copy as JSON: a formatter may lay it out its own way', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-fmt-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  const file = path.join(dir, 'vx.lock.json')
  await Bun.write(file, JSON.stringify(JSON.parse((await text(file))!)))
  expect(vx(r, 'lock', '--check').code).toBe(0)
})

// A review copy is vx's own output, never read: a re-lock that rewrote
// every one (a new vx, a format change) selected every project under
// --affected, while no key moved. One inside a project's sources is a file.
it('a changed review copy selects nothing under --affected', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-aff-', edges: {} }))
  const cfg = `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['**'] } } } }\n`
  const dir = await addProject(r, 'a', { config: cfg, files: { 'src/vx.lock.json': '1' } })
  expect(vx(r, 'lock').code).toBe(0)
  gitIn(r)('add', '-A')
  gitIn(r)('commit', '-q', '-m', 'init')
  await Bun.write(path.join(dir, 'vx.lock.json'), '{}\n')
  const none = vx(r, 'show', '--affected=HEAD')
  expect(none.err).toContain('nothing affected since HEAD')
  await Bun.write(path.join(dir, 'src/vx.lock.json'), '2')
  expect(vx(r, 'show', '--affected=HEAD').out).toContain('packages/a')
})

// `.vx/.gitattributes` and `.vx/.gitignore` are vx's too, and no key reads
// them: under a root project, an edit to one selected that project whole.
it('vx-written files under .vx select no root project under --affected', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-root-', edges: {} }))
  await Bun.write(
    path.join(r, 'vx.config.mjs'),
    `export default { tasks: { check: { exec: { command: 'true' }, inputs: { files: ['**'] } } } }\n`,
  )
  expect(vx(r, 'lock').code).toBe(0)
  await Bun.write(path.join(r, '.vx', '.gitignore'), '/cache\n/tmp\n')
  gitIn(r)('add', '-A')
  gitIn(r)('commit', '-q', '-m', 'init')
  await Bun.write(path.join(r, '.vx', '.gitattributes'), 'x\n')
  await Bun.write(path.join(r, '.vx', '.gitignore'), '/cache\n')
  expect(vx(r, 'show', '--affected=HEAD').err).toContain('nothing affected since HEAD')
})

// A killed `vx lock` leaves its temps (`<name>.tmp-<pid>-<x>`) beside the
// files it writes: under a root project's `**`, one selected that project.
it('temps a killed vx lock left select no project under --affected', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-review-tmp-', edges: {} }))
  const cfg = `export default { tasks: { check: { exec: { command: 'true' }, inputs: { files: ['**'] } } } }\n`
  await Bun.write(path.join(r, 'vx.config.mjs'), cfg)
  const dir = await addProject(r, 'a', { config: cfg })
  expect(vx(r, 'lock').code).toBe(0)
  gitIn(r)('add', '-A')
  gitIn(r)('commit', '-q', '-m', 'init')
  for (const f of [
    '.vx/projects.lock.tmp-123-abc',
    '.vx/dependencies.lock.tmp-123-abc',
    'vx.lock.json.tmp-123-abc',
  ])
    await Bun.write(path.join(r, f), '{}\n')
  await Bun.write(path.join(dir, 'vx.lock.json.tmp-123-abc'), '{}\n')
  expect(vx(r, 'show', '--affected=HEAD').err).toContain('nothing affected since HEAD')
})

// A repository whose own attributes check text out with CRLF (`* text=auto
// eol=crlf`, or `core.autocrlf=true`) rewrote both locks on every checkout,
// and a run refused them as stale until `vx lock` wrote them again.
it('a checkout under eol=crlf leaves the locks as vx wrote them', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-crlf-' }))
  await addProject(r, 'a', { config: CONFIG })
  await Bun.write(path.join(r, '.gitattributes'), '* text=auto eol=crlf\n')
  expect(vx(r, 'lock').code).toBe(0)
  const git = gitIn(r)
  git('-c', 'core.autocrlf=true', 'add', '-A')
  git('commit', '-q', '-m', 'init')
  for (const f of ['projects.lock', 'dependencies.lock']) await rm(path.join(r, '.vx', f))
  git('-c', 'core.autocrlf=true', 'checkout', '-q', '--', '.')
  for (const f of ['projects.lock', 'dependencies.lock'])
    expect(await text(path.join(r, '.vx', f))).not.toContain('\r')
  expect(vx(r, 'lock', '--check')).toMatchObject({ code: 0 })
  expect(vx(r, 'run', 'build', '--all').code).toBe(0)
})

// Two disks list a folder in two orders: the lock was red on CI, and each
// machine rewrote the other's, though every cache key was the same.
it('a list vx reads as a set, in another order, is no drift and no new lock', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-order-' }))
  const config = (names: string[], files: string[]) =>
    `const exec = { command: 'true' }
export default { tasks: { a: { exec }, b: { exec },
  test: { dependsOn: ${JSON.stringify(names)}, inputs: { files: ${JSON.stringify(files)} }, exec } } }
`
  const dir = await addProject(r, 'p', { config: config(['a', 'b'], ['x.ts', 'y.ts']) })
  const files = [path.join(r, '.vx/projects.lock'), path.join(dir, 'vx.lock.json')]
  expect(vx(r, 'lock').code).toBe(0)
  const before = await Promise.all(files.map(text))
  await Bun.write(path.join(dir, 'vx.config.mjs'), config(['b', 'a'], ['y.ts', 'x.ts']))
  expect(vx(r, 'lock', '--check').code).toBe(0)
  expect(vx(r, 'lock').code).toBe(0)
  expect(await Promise.all(files.map(text))).toEqual(before)
  // CONTROL: a dependency gone is drift.
  await Bun.write(path.join(dir, 'vx.config.mjs'), config(['b'], ['y.ts', 'x.ts']))
  expect(vx(r, 'lock', '--check').code).toBe(1)
})

it('a review copy a formatter laid out its own way is left as it is', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-format-' }))
  const dir = await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  const copy = path.join(dir, 'vx.lock.json')
  const formatted = JSON.stringify(JSON.parse((await text(copy))!), null, 4)
  await Bun.write(copy, formatted)
  expect(vx(r, 'lock').code).toBe(0)
  expect(await text(copy)).toBe(formatted)
})

it('names the copies `lock.reviewFiles: false` left behind', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-left-' }))
  await addProject(r, 'a', { config: CONFIG })
  expect(vx(r, 'lock').code).toBe(0)
  const off = { bin: BIN, env: { VX_LOCK_REVIEW_FILES: 'false' } }
  expect(noticed(vxSync(r, ['lock'], off).err)).toContain(
    'packages/a/vx.lock.json is a review copy vx no longer writes (lock.reviewFiles is off) — delete it',
  )
  await rm(path.join(r, 'packages/a/vx.lock.json'))
  expect(vxSync(r, ['lock'], off).err).toBe('')
})

// Green here and red in every clone, told to run the `vx lock` that had run.
it('names review copies git ignores, here and in the clone that lacks them', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-hidden-' }))
  await addProject(r, 'a', { config: CONFIG })
  await Bun.write(path.join(r, '.gitignore'), 'node_modules\nvx.lock.json\n')
  const here = vx(r, 'lock')
  expect(here.code).toBe(0)
  expect(noticed(here.err)).toContain('git ignores packages/a/vx.lock.json, so `vx lock --check`')
  await rm(path.join(r, 'packages/a/vx.lock.json'))
  const clone = vx(r, 'lock', '--check')
  expect(clone.code).toBe(1)
  expect(noticed(clone.err)).toContain(
    '"a" has no packages/a/vx.lock.json — git ignores it: unignore and commit it',
  )
})

// `retries: process.env.CI ? 2 : 0`: told to run `vx lock`, it wrote the same lock again.
it('--check names CI as what a config read, not another vx lock', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-ci-' }))
  const env = { CI: undefined, GITHUB_ACTIONS: undefined }
  const config = (v: string) =>
    `export default { tasks: { e2e: { exec: { command: 'true', retries: process.env.${v} ? 2 : 0 } } } }\n`
  const dir = await addProject(r, 'a', { config: config('CI') })
  expect(vxSync(r, ['lock'], { bin: BIN, env }).code).toBe(0)
  const ci = vxSync(r, ['lock', '--check'], { bin: BIN, env: { ...env, CI: '1' } })
  expect(ci.code).toBe(1)
  expect(noticed(ci.err)).toContain('evaluates differently on CI and off it')
  expect(ci.err).not.toContain("run 'vx lock'")
  // CONTROL: another variable is drift `vx lock` may fix.
  await Bun.write(path.join(dir, 'vx.config.mjs'), config('OTHER'))
  expect(vxSync(r, ['lock'], { bin: BIN, env }).code).toBe(0)
  const other = vxSync(r, ['lock', '--check'], { bin: BIN, env: { ...env, OTHER: '1' } })
  expect(other.err).toContain("run 'vx lock'")
})
