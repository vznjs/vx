// Every package ships its TypeScript source, so a user's `tsc` type-checks
// ours under THEIR compiler options. This repo's tsconfig turns on
// `exactOptionalPropertyTypes`, under which code passed here and failed for
// a plugin author on `bun init`'s tsconfig (six errors inside @vzn/vx, one
// in @vzn/vx-dte-server), and a file-import declaration only this repo's
// `include` brought in was missing for them. The check runs tsc
// (`typescript`, a root devDependency for this test alone) over every
// public entry with `bun init`'s options, from outside the repo's tsconfigs.
// A strict user's flags too: with `noUnusedLocals` and `noUnusedParameters`
// (Vite's templates turn both on) tsc failed inside @vzn/vx, vx-lockfile,
// vx-dte, vx-dte-server and vx-reapi on dead names, and with
// `noPropertyAccessFromIndexSignature` (@tsconfig/strictest) on 152
// `process.env.X` reads (hardening, 2026-11-24).
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'

const ROOT = path.resolve(import.meta.dir, '../../..')

/** Each public package's exported entry files. */
function entries(): string[] {
  const out: string[] = []
  for (const dir of readdirSync(path.join(ROOT, 'packages'))) {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'packages', dir, 'package.json'), 'utf8'))
    if (pkg.private === true) continue
    // `./testing` serves the workspace's own tests and never ships.
    // A data file (`./schemas/*`, `./package.json`) is exported as its own path.
    for (const [sub, target] of Object.entries(
      pkg.exports as Record<string, string | { types: string }>,
    ))
      if (sub !== './testing' && typeof target !== 'string')
        out.push(path.join(ROOT, 'packages', dir, target.types))
  }
  return out
}

/** What tsc says over every public entry under bun init's options plus `extra`. */
function check(
  extra: Record<string, boolean>,
  given?: (dir: string) => string[],
): { said: string; code: number | null } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-consumer-types-'))
  try {
    const files = given?.(dir) ?? entries()
    expect(files.length).toBeGreaterThan(given === undefined ? 10 : 1)
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          lib: ['ESNext'],
          target: 'ESNext',
          module: 'Preserve',
          moduleDetection: 'force',
          jsx: 'react-jsx',
          allowJs: true,
          moduleResolution: 'bundler',
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          noEmit: true,
          strict: true,
          skipLibCheck: true,
          noFallthroughCasesInSwitch: true,
          noUncheckedIndexedAccess: true,
          noImplicitOverride: true,
          typeRoots: [path.join(ROOT, 'node_modules/@types')],
          types: ['bun'],
          ...extra,
        },
        files,
      }),
    )
    const tsc = Bun.spawnSync({
      cmd: ['node', path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', dir],
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { said: `${tsc.stdout.toString()}${tsc.stderr.toString()}`, code: tsc.exitCode }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it("every public entry type-checks under bun init's tsconfig", () => {
  expect(check({})).toEqual({ said: '', code: 0 })
}, 60_000)

it('every public entry type-checks under a strict user’s flags (@tsconfig/strictest)', () => {
  expect(
    check({
      noUnusedLocals: true,
      noUnusedParameters: true,
      exactOptionalPropertyTypes: true,
      noPropertyAccessFromIndexSignature: true,
    }),
  ).toEqual({ said: '', code: 0 })
}, 60_000)

// The sandbox runtime is an optional peer (M, 2026-12-19): a user who never
// installed it still type-checks @vzn/vx. Checked from a copy of the source
// outside the repo, where no node_modules holds the runtime.
it('@vzn/vx type-checks with no sandbox runtime installed', () => {
  expect(
    check({}, (dir) => {
      const copy = path.join(dir, 'vx')
      cpSync(path.join(ROOT, 'packages/vx/src'), path.join(copy, 'src'), { recursive: true })
      cpSync(path.join(ROOT, 'packages/vx/package.json'), path.join(copy, 'package.json'))
      return [path.join(copy, 'src/index.ts'), path.join(copy, 'src/config.ts')]
    }),
  ).toEqual({ said: '', code: 0 })
}, 60_000)
