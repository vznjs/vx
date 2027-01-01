// A run keys a claimed lockfile from `.vx/dependencies.lock`, as it
// takes configs from `.vx/projects.lock`: the claimant's digests now,
// memoized by the file's hash since `vx lock` wrote them, must be what the
// lock records, so a warm run parses nothing. A digest that moved since, a
// lock with no record of a present file, or no lock at all refuses with
// `vx lock` as the fix. A file the digests read (a `link:` directory, edited
// with no install) that moved since makes the record stale for the
// claimant, which digests anew. The fixture's claim counts its parses on `globalThis` (the
// workspace file evaluates in this process) and throws once told a run
// must not parse.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { type Logger } from '../src/index.js'
import { lock } from './helpers/orchestrator.js'
import { planRun } from '../src/orchestrator/index.js'
import { CORE_INDEX, localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

const TIMEOUT = 30_000
const CLI = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const LOCK = '.vx/dependencies.lock'
const g = globalThis as { __vxParses?: number; __vxNoParse?: boolean }
let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-locked-digests-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true }))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }))
  await writeFile(
    path.join(dir, 'vx.config.mjs'),
    "export default { tasks: { build: { exec: { command: 'echo b' }, inputs: { files: [] }, outputs: { files: [] }, cache: true } } }\n",
  )
  // Lines `dir=digest`; `extra:<path>` names a file the digests read.
  const prelude = `import { lockfileClaim } from ${JSON.stringify(CORE_INDEX)}
const claim = lockfileClaim({
  file: 'deps.lock',
  version: 1,
  extraFiles: (text) => text.split('\\n').filter((l) => l.startsWith('extra:')).map((l) => l.slice(6)),
  digest: (text, files) => {
    globalThis.__vxParses = (globalThis.__vxParses ?? 0) + 1
    if (globalThis.__vxNoParse) throw new Error('deps.lock parsed by a run')
    // A digest ending in '@' folds the extras' hashes, as a linked package's.
    const extras = [...files.values()].join(',')
    return new Map(text.split('\\n').filter((l) => l.includes('=')).map((l) => l.split('=')).map(([k, v]) => [k, v.endsWith('@') ? v + extras : v]))
  },
})
`
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [pluginSource('org/claim', '{ fingerprint: claim.fingerprint, key: claim.key }')],
      prelude,
    ),
  )
  await claimed('packages/a=a1\nextra:patches/p.patch\n')
  await mkdir(path.join(root, 'patches'))
  await writeFile(path.join(root, 'patches', 'p.patch'), 'one')
  g.__vxParses = 0
  g.__vxNoParse = false
})
afterEach(async () => {
  delete g.__vxParses
  delete g.__vxNoParse
  await rm(root, { recursive: true, force: true })
})

const claimed = (text: string) => writeFile(path.join(root, 'deps.lock'), text)

function silent(): Logger {
  return {
    runStart() {},
    taskStart() {},
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
    runStatus() {},
    runEnd() {},
    status() {},
  } as never
}

/** Rewrites one recorded digest in the lock, as only a hand edit would. */
async function plant(from: string, to: string): Promise<void> {
  const text = await readFile(path.join(root, LOCK), 'utf8')
  expect(text).toContain(`\t=${from}`)
  await writeFile(path.join(root, LOCK), text.replace(`\t=${from}`, `\t=${to}`))
}

/** The claim's key part on a#build, from a run that may not parse unless told. */
async function part(parse = false): Promise<string | undefined> {
  g.__vxNoParse = !parse
  const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
  return plan.tasks[0]!.node.keyParts?.find(([n]) => n === 'org/claim/deps')?.[1]
}

it(
  'a run keys from the recorded digests and never parses the file',
  async () => {
    await lock(root)
    expect(g.__vxParses).toBeGreaterThan(0)
    expect(await part()).toBe('a1')
    // A record the file does not digest to refuses: the lock is checked, not trusted.
    await plant('a1', 'planted')
    await expect(part()).rejects.toThrow('deps.lock changed since `vx lock`: run `vx lock`')
  },
  TIMEOUT,
)

it(
  'a file changed since `vx lock` refuses, named, until `vx lock`',
  async () => {
    await lock(root)
    await claimed('packages/a=a2\nextra:patches/p.patch\n')
    await expect(part(true)).rejects.toThrow('deps.lock changed since `vx lock`: run `vx lock`')
    await lock(root)
    expect(await part()).toBe('a2')
  },
  TIMEOUT,
)

// --affected answered "nothing affected" and exited 0 where any run that
// keys refuses; a change that moves no recorded digest, a run keys alike.
it(
  '--affected refuses a claimed file whose digests moved since `vx lock`, as a run does',
  async () => {
    await lock(root)
    const git = (...args: string[]) =>
      Bun.spawnSync({
        cmd: [
          'git',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.email=t@vx',
          '-c',
          'user.name=t',
          ...args,
        ],
        cwd: root,
      })
    git('add', '-A')
    git('commit', '-qm', 'init')
    const affected = () =>
      Bun.spawnSync({
        cmd: [process.execPath, CLI, 'run', 'build', '--affected=HEAD'],
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
      })
    // CONTROL: a member no project is moves no digest a run keys on.
    await claimed('packages/a=a1\npackages/z=z1\nextra:patches/p.patch\n')
    expect(affected().exitCode).toBe(0)
    await claimed('packages/a=a2\nextra:patches/p.patch\n')
    const r = affected()
    expect(new TextDecoder().decode(r.stderr)).toContain(
      'deps.lock changed since `vx lock`: run `vx lock`',
    )
    expect(r.exitCode).not.toBe(0)
    // Committed, it moves nothing --affected diffs; an extra moved then,
    // which keys no project, selects nothing: the record still refuses.
    git('commit', '-qam', 'bump')
    await writeFile(path.join(root, 'patches', 'p.patch'), 'two')
    const moved = affected()
    expect(new TextDecoder().decode(moved.stderr)).toContain(
      'deps.lock changed since `vx lock`: run `vx lock`',
    )
    expect(moved.exitCode).not.toBe(0)
    // CONTROL: the extra alone moved, the file as locked.
    await claimed('packages/a=a1\nextra:patches/p.patch\n')
    git('commit', '-qam', 'back')
    expect(affected().exitCode).toBe(0)
  },
  TIMEOUT,
)

it(
  'a file its digests read, changed since `vx lock`, is digested anew: the record is stale',
  async () => {
    await claimed('packages/a=a1@\nextra:patches/p.patch\n')
    await lock(root)
    const locked = await part()
    expect(locked).toStartWith('a1@')
    await writeFile(path.join(root, 'patches', 'p.patch'), 'two')
    const anew = await part(true)
    expect(anew).toStartWith('a1@')
    expect(anew).not.toBe(locked)
    // The parses are memoised like any: the next run reads the memos.
    expect(await part()).toBe(anew)
    // CONTROL: extras as locked, a moved digest refuses.
    await writeFile(path.join(root, 'patches', 'p.patch'), 'one')
    await claimed('packages/a=a2@\nextra:patches/p.patch\n')
    await expect(part(true)).rejects.toThrow('deps.lock changed since `vx lock`')
  },
  TIMEOUT,
)

// A pnpm install over a moved `link:` directory: the run proved nothing
// of the lockfile while an extra had moved, so a stale record keyed it.
it(
  'a file changed since `vx lock` refuses though an extra moved too',
  async () => {
    await lock(root)
    await writeFile(path.join(root, 'patches', 'p.patch'), 'two')
    await claimed('packages/a=a2\nextra:patches/p.patch\n')
    await expect(part(true)).rejects.toThrow('deps.lock changed since `vx lock`: run `vx lock`')
    // CONTROL: the extra alone moved, the file as locked: digested anew.
    await claimed('packages/a=a1\nextra:patches/p.patch\n')
    expect(await part(true)).toBe('a1')
  },
  TIMEOUT,
)

it(
  'a file removed since `vx lock` refuses',
  async () => {
    await lock(root)
    await rm(path.join(root, 'deps.lock'))
    await expect(part()).rejects.toThrow('deps.lock changed since `vx lock`: run `vx lock`')
  },
  TIMEOUT,
)

it(
  'no dependencies lock, or none recording a present file, refuses: never a parse',
  async () => {
    await lock(root)
    await rm(path.join(root, LOCK))
    await expect(part()).rejects.toThrow(`no ${LOCK}: run \`vx lock\``)
    // A lock written before the file was there records none of it.
    g.__vxNoParse = false
    await rm(path.join(root, 'deps.lock'))
    await lock(root)
    expect(await part()).toBeUndefined()
    await claimed('packages/a=a1\n')
    await expect(part()).rejects.toThrow(`deps.lock is not in ${LOCK}: run \`vx lock\``)
  },
  TIMEOUT,
)

// The plugin that claimed a file gone (`bun()` dropped from the workspace
// file), the run keyed no task on its dependencies and ran green under a
// lock that still recorded them; adding one is refused (the row above).
it(
  'a recorded file no plugin claims any more refuses, until `vx lock`',
  async () => {
    await lock(root)
    await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource([]))
    // The run asks no workspace file whether it moved: the key path names
    // the record it cannot key on.
    await expect(part()).rejects.toThrow(
      `deps.lock is in ${LOCK} but no plugin claims it: run \`vx lock\``,
    )
    await lock(root)
    expect(await part()).toBeUndefined()
  },
  TIMEOUT,
)

it(
  '`vx lock --check` passes after an edit to a file the digests read, fails a digest the file moved',
  async () => {
    const check = (...args: string[]): [number | null, string] => {
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          path.resolve(import.meta.dir, '..', 'src', 'bin.ts'),
          'lock',
          ...args,
        ],
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      return [p.exitCode, p.stderr.toString()]
    }
    expect(check()).toEqual([0, ''])
    expect(check('--check')).toEqual([0, ''])
    await writeFile(path.join(root, 'patches', 'p.patch'), 'two')
    expect(check('--check')).toEqual([0, ''])
    // A digest the claimed file moved fails, extras as locked or not.
    await claimed('packages/a=a2\nextra:patches/p.patch\n')
    expect(check('--check')[0]).toBe(1)
    await writeFile(path.join(root, 'patches', 'p.patch'), 'one')
    expect(check('--check')[0]).toBe(1)
    // A digest that moved under unchanged file and extras hashes (a plugin
    // upgrade, a hand edit) fails: a run keys from the record, not afresh.
    await claimed('packages/a=a1\nextra:patches/p.patch\n')
    expect(check()).toEqual([0, ''])
    await plant('a1', 'planted')
    const [code, err] = check('--check')
    expect(code).toBe(1)
    expect(err).toContain(`${LOCK} is not what the dependencies resolve to here — run 'vx lock'`)
  },
  TIMEOUT,
)

// A claim written without `lockfileClaim` cannot digest as of the recorded
// extras: with one moved nothing was checked, and the old build replayed.
it(
  'a claim with digests of its own refuses once they move, an extra file with them',
  async () => {
    const own = `import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const patchOf = (v) => 'patches/' + v + '.patch'
const own = {
  files: ['deps.lock'],
  affected: () => undefined,
  digests(file, ctx) {
    const at = (f) => join(ctx.workspaceRoot, f)
    const version = readFileSync(at(file), 'utf8').trim()
    const patched = existsSync(at(patchOf(version)))
    const digest = version + (patched ? readFileSync(at(patchOf(version)), 'utf8') : '')
    return {
      hash: Bun.hash(version).toString(16),
      projects: Object.fromEntries(ctx.projects.map((p) => [p.name, digest])),
      extras: patched ? [patchOf(version)] : [],
    }
  },
}
const key = async (task, ctx) => ({ deps: (await ctx.locked('deps.lock')).digest(task.projectDir) })
`
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([pluginSource('org/claim', '{ fingerprint: own, key }')], own),
    )
    const refuses = () =>
      expect(part()).rejects.toThrow('deps.lock changed since `vx lock`: run `vx lock`')
    await claimed('1\n')
    await lock(root)
    expect(await part()).toBe('1')
    // To a version with a patch, the patch edited, and off it again.
    await claimed('p\n')
    await refuses()
    await lock(root)
    expect(await part()).toBe('pone')
    await writeFile(path.join(root, 'patches', 'p.patch'), 'two')
    await refuses()
    await lock(root)
    expect(await part()).toBe('ptwo')
    await claimed('3\n')
    await refuses()
  },
  TIMEOUT,
)
