// `cache.dir: '~/.cache/vx'` made a directory named `~` in the workspace:
// no shell expands `~` inside a config string or a quoted variable.
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { resolveCacheDir } from '../src/workspace/index.js'
import { parseRunArgs } from '../src/cli/run.js'
import { parseCacheDirFlag } from '../src/cli/workspace-config.js'
import { restoreEnv } from './helpers/env.js'

function refusal(f: () => unknown): string {
  try {
    f()
  } catch (err) {
    return (err as Error).message
  }
  return 'NO THROW'
}

const saved = { ...process.env }
afterEach(() => restoreEnv(saved))

describe('a cache.dir under ~', () => {
  it('names the home directory, from the config and from VX_CACHE_DIR', () => {
    process.env['HOME'] = '/home/someone'
    delete process.env['VX_CACHE_DIR']
    expect(resolveCacheDir('/ws', { cache: { dir: '~/.cache/vx' } })).toBe(
      '/home/someone/.cache/vx',
    )
    process.env['VX_CACHE_DIR'] = '~/vx'
    expect(resolveCacheDir('/ws', null)).toBe('/home/someone/vx')
    // Control: a name that only starts with `~` stays in the workspace.
    delete process.env['VX_CACHE_DIR']
    expect(resolveCacheDir('/ws', { cache: { dir: '~cache' } })).toBe(path.resolve('/ws', '~cache'))
  })

  it('refuses the home directory itself, which a bare ~ named as a directory called ~ (D-153)', () => {
    process.env['HOME'] = '/home/someone'
    delete process.env['VX_CACHE_DIR']
    for (const cacheDir of ['~', '~/', '/home/someone']) {
      expect(refusal(() => resolveCacheDir('/ws', { cache: { dir: cacheDir } }))).toBe(
        `cache.dir ${JSON.stringify(cacheDir)} is the home directory itself, where the cache's \`*\` .gitignore and index would land — name a directory under it, like '~/.cache/vx'`,
      )
    }
    process.env['VX_CACHE_DIR'] = '~'
    expect(refusal(() => resolveCacheDir('/ws', null))).toBe(
      `VX_CACHE_DIR "~" is the home directory itself, where the cache's \`*\` .gitignore and index would land — name a directory under it, like '~/.cache/vx'`,
    )
    // Control: a directory under home is taken.
    delete process.env['VX_CACHE_DIR']
    expect(resolveCacheDir('/ws', { cache: { dir: '~/.vx' } })).toBe('/home/someone/.vx')
  })
})

// `cache.dir: '$HOME/.cache/vx'` made a folder named `$HOME` at the root.
describe('a cache.dir under an env var', () => {
  it('is refused from the config and from VX_CACHE_DIR: vx expands none', () => {
    delete process.env['VX_CACHE_DIR']
    for (const [dir, v] of [
      ['$HOME/.cache/vx', '$HOME'],
      ['${XDG_CACHE_HOME}/vx', '${XDG_CACHE_HOME}'],
      ['$HOME', '$HOME'],
    ] as const)
      expect(refusal(() => resolveCacheDir('/ws', { cache: { dir } }))).toBe(
        `cache.dir ${JSON.stringify(dir)} starts at "${v}", which vx does not expand — write '~/…' for the home directory, or a path relative to the workspace root`,
      )
    process.env['VX_CACHE_DIR'] = '$HOME/vx'
    expect(refusal(() => resolveCacheDir('/ws', null))).toBe(
      `VX_CACHE_DIR "$HOME/vx" starts at "$HOME", which vx does not expand — write '~/…' for the home directory, or a path relative to the workspace root`,
    )
    // Control: a `$` past the start, or not before a name, is a plain path.
    delete process.env['VX_CACHE_DIR']
    expect(resolveCacheDir('/ws', { cache: { dir: 'c/$HOME' } })).toBe(
      path.resolve('/ws', 'c/$HOME'),
    )
    expect(resolveCacheDir('/ws', { cache: { dir: '$1/c' } })).toBe(path.resolve('/ws', '$1/c'))
  })
})

// `--cache-dir=~/vx` reaches vx unexpanded (a shell expands no `~` after
// `=`), and so does `cacheDir: '~/vx'` in a pipeline: both made a directory
// named `~` where `cache.dir` and VX_CACHE_DIR name home.
describe('--cache-dir under ~', () => {
  it('names the home directory, in vx run and in the reading verbs, and in --profile=', () => {
    process.env['HOME'] = '/home/someone'
    expect(parseRunArgs(['b', '--cache-dir=~/vx']).cacheDir).toBe('/home/someone/vx')
    expect(parseRunArgs(['b', '--cache-dir', '~/vx']).cacheDir).toBe('/home/someone/vx')
    expect(parseCacheDirFlag(['--cache-dir=~/vx'], 0)).toEqual({
      cacheDir: '/home/someone/vx',
      next: 0,
    })
    // Control: a name that only starts with `~` is the path as typed.
    expect(parseRunArgs(['b', '--cache-dir=~vx']).cacheDir).toBe('~vx')
    expect(parseRunArgs(['b', '--profile=~/p.json']).profile).toBe('/home/someone/p.json')
    expect(parseCacheDirFlag(['--cache-dir', 'x/~'], 0)).toEqual({ cacheDir: 'x/~', next: 1 })
  })
})

describe('VX_CACHE_DIR of whitespace (D-160)', () => {
  it('is refused, as a whitespace cache.dir is', () => {
    // The config's `'   '` is refused (X-22); the variable made a directory
    // named three spaces at the root, hidden by the cache's own .gitignore.
    process.env['VX_CACHE_DIR'] = '   '
    expect(refusal(() => resolveCacheDir('/ws', null))).toBe(
      'VX_CACHE_DIR is only whitespace — name a directory, or unset it',
    )
    // Control: empty is unset, as documented.
    process.env['VX_CACHE_DIR'] = ''
    expect(resolveCacheDir('/ws', null)).toBe(path.resolve('/ws', '.vx', 'cache'))
  })
})

describe('a relative VX_CACHE_DIR', () => {
  // Resolved against the cwd, a run from a member made a second cache
  // there and missed every entry the root's held.
  it("is the workspace root's, whatever directory vx runs from", () => {
    process.env['VX_CACHE_DIR'] = 'mycache'
    expect(process.cwd()).not.toBe('/ws')
    expect(resolveCacheDir('/ws', null)).toBe('/ws/mycache')
  })
})
