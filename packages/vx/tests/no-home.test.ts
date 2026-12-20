// A user with no passwd entry and no HOME (a container's arbitrary uid) has
// no home directory, and `os.homedir()` throws there: every `vx run` crashed
// as "a bug in vx" while loading `.vx/workspace.ts`. No home is an answer:
// no shared store (`~/.cache/vx/stores`), no user `.npmrc`, and a `~` path refused by name.
import * as realOs from 'node:os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, mock } from 'bun:test'
import type { SandboxRuntime } from '../src/sandbox/index.js'
import { SANDBOX_SRC } from './helpers/core-index.js'

// `mock.module` holds for the whole test process and a second one does not
// undo it: show-info.test.ts, on a shard with this file, met no home. So
// the mock throws only while this file runs.
let homeless = true
const realHomedir = realOs.homedir
const homedir = (): string => {
  if (!homeless) return realHomedir()
  throw new Error('ENOENT: no such file or directory, uv_os_homedir')
}
await mock.module('node:os', () => ({
  ...realOs,
  default: { ...realOs, homedir },
  homedir,
}))
const { expandHome, loadWorkspaceConfig, resolveCacheDir, resolveStoreRoot } =
  await import('../src/workspace/index.js')
const { homeDir, refuseForeignCacheDir } = await import('../src/util/index.js')
const { resolveRegistry } = await import('../src/cli/registry.js')

const home = process.env['HOME']
const root = mkdtempSync(path.join(realOs.tmpdir(), 'vx-no-home-'))
beforeAll(() => {
  delete process.env['HOME']
  mkdirSync(path.join(root, '.vx'))
  writeFileSync(path.join(root, '.vx/workspace.ts'), 'export default { run: { timeout: "2m" } }\n')
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', ...args], {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'a',
        GIT_AUTHOR_EMAIL: 'a@b',
        GIT_COMMITTER_NAME: 'a',
        GIT_COMMITTER_EMAIL: 'a@b',
      },
    })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'init')
})
afterAll(() => {
  homeless = false
  if (home !== undefined) process.env['HOME'] = home
  rmSync(root, { recursive: true, force: true })
})

it('a workspace loads with no home: the config bundle is built, no store is shared', async () => {
  expect(homeDir()).toBeUndefined()
  expect((await loadWorkspaceConfig(root))?.run?.timeout).toBe('2m')
  // The second load requires the bundle the first built.
  expect((await loadWorkspaceConfig(root))?.run?.timeout).toBe('2m')
  expect(await resolveStoreRoot(root, null)).toBeNull()
  expect(resolveCacheDir(root, null)).toBe(path.join(root, '.vx', 'cache'))
  expect(() => refuseForeignCacheDir(path.join(root, '.vx', 'cache'), root)).not.toThrow()
})

it('a ~ path with no home is refused by name, not crashed on', () => {
  expect(expandHome('/abs/x')).toBe('/abs/x')
  expect(() => expandHome('~/.cache/vx')).toThrow(
    '~/.cache/vx starts at the home directory, and this user has none: set HOME',
  )
})

it('the registry reads no user .npmrc with no home', () => {
  expect(resolveRegistry('@vzn', root, {}).url).toBe('https://registry.npmjs.org/')
})

it('the sandbox is unavailable by name with no home, before the runtime reads one', async () => {
  const { probeSandbox } = (await import(path.join(SANDBOX_SRC, 'session.ts'))) as Pick<
    SandboxRuntime,
    'probeSandbox'
  >
  expect(await probeSandbox()).toEqual({
    available: false,
    reason:
      'the sandbox needs a home directory, and this user has none (no HOME, no passwd entry): set HOME',
  })
})
