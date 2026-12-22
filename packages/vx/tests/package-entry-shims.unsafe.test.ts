// Bun 1.4.0's compiled binaries resolve an on-disk package by directory
// convention — `<pkg>/index.ts`, `<pkg>/<subpath>/index.ts` — and ignore
// package.json `exports` / `main`. So every plugin package a
// workspace config can import carries a root shim that re-exports the real
// entry. These pins keep the shims present, shipped, and identical to what
// the exports map names — a shim that drifted would give the binary a
// different package from everyone else's. Core needs none: the binary
// answers `@vzn/vx` and `@vzn/vx/config` from its own copy
// (registerCoreAlias; scripts/check-binary.ts runs it with no shim).
import path from 'node:path'
import { describe, expect, it } from 'bun:test'

const PACKAGES = path.resolve(import.meta.dir, '../..')

const SHIMS: ReadonlyArray<[pkg: string, shim: string, real: string]> = [
  ['vx-otel', 'index.ts', 'src/index.ts'],
  ['vx-ci', 'index.ts', 'src/index.ts'],
  ['vx-reapi', 'index.ts', 'src/index.ts'],
  ['vx-history', 'index.ts', 'src/index.ts'],
  ['vx-migrate', 'index.ts', 'src/index.ts'],
]

describe('root entry shims for compiled binaries', () => {
  it.each(SHIMS)('%s/%s re-exports exactly %s', async (pkg, shim, real) => {
    const shimMod = (await import(path.join(PACKAGES, pkg, shim))) as Record<string, unknown>
    const realMod = (await import(path.join(PACKAGES, pkg, real))) as Record<string, unknown>
    expect(Object.keys(shimMod).sort()).toEqual(Object.keys(realMod).sort())
    for (const k of Object.keys(realMod)) expect(shimMod[k]).toBe(realMod[k])
  })

  it.each(['vx-otel', 'vx-ci', 'vx-reapi', 'vx-history', 'vx-migrate'])(
    '%s ships its shim (package.json files)',
    async (pkg) => {
      const manifest = (await Bun.file(path.join(PACKAGES, pkg, 'package.json')).json()) as {
        files: string[]
        exports: Record<string, unknown>
      }
      expect(manifest.files).toContain('index.ts')
      // Every subpath the exports map offers has a directory-convention twin,
      // and the directory that twin lives in is shipped. Derived from the
      // subpath, never a name: the one subpath dir core ever had (`plugins`)
      // was still being published by name two days after it was deleted.
      for (const sub of Object.keys(manifest.exports)) {
        // Data is served by the exports map alone; a shim stands for a module.
        if (sub === '.' || sub === './package.json' || sub === './schemas/*') continue
        const twin = path.join(PACKAGES, pkg, sub, 'index.ts')
        expect({ sub, present: await Bun.file(twin).exists() }).toEqual({ sub, present: true })
        expect({ sub, files: manifest.files }).toEqual({
          sub,
          files: expect.arrayContaining([sub.replace(/^\.\//, '').split('/')[0]!]),
        })
      }
    },
  )
})
