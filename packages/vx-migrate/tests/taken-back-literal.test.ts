// A literal input after an exclusion that covers it: a vx `!` subtracts
// wherever it sits (Nx agrees), so the file is no input.
// vx refuses the shape at load, and the adapters drop the literal so an
// unchanged repo still runs.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { withoutTakenBack } from '../src/glob-grammar.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'

describe('withoutTakenBack', () => {
  it.each([
    [
      ['src/**', '!src/gen/**', 'src/gen/keep.ts'],
      ['src/**', '!src/gen/**'],
    ],
    [
      ['!src/gen', './src/gen/keep.ts', 'src/a.ts'],
      ['!src/gen', 'src/a.ts'],
    ],
    // Every positive taken back: nothing is left, and core refused the
    // negations alone ("selects NOTHING").
    [['package.json', '!*.json'], []],
    [['gen', '!**'], []],
    [['lib/src/out', '!out/x/x', '!lib/src'], []],
    // A folder literal, or a glob, wholly under a `!` folder: core refused
    // it as taken back, which stopped an unchanged Turbo repo's lock.
    [
      ['src/**', 'src/sub', '!src/sub/**'],
      ['src/**', '!src/sub/**'],
    ],
    [
      ['src/sub/*.ts', 'src/**', '!src/sub/**'],
      ['src/**', '!src/sub/**'],
    ],
    [
      ['lib/*.ts', 'src/**', '!lib'],
      ['src/**', '!lib'],
    ],
    // A glob a `!` glob wholly covers: core refused it as taken back.
    [
      ['types/*.d.ts', 'dist/**', '!**/*.d.ts'],
      ['dist/**', '!**/*.d.ts'],
    ],
    [
      ['src/**/*.ts', 'lib/**', '!**/*.ts'],
      ['lib/**', '!**/*.ts'],
    ],
    // A repeat once, with an exclusion and without (TanStack Query's
    // `eslint.config.js`, from `sharedGlobals` and the target's own).
    [
      ['eslint.config.js', 'tsconfig.json', 'eslint.config.js'],
      ['eslint.config.js', 'tsconfig.json'],
    ],
    [
      ['src/**', '!src/gen/**', 'src/**', '!src/gen/**'],
      ['src/**', '!src/gen/**'],
    ],
    // Controls: a glob, a file the exclusion leaves, no exclusion, a glob
    // whose literal head sits above the `!` folder.
    [
      ['src/*/*.ts', '!src/sub/**'],
      ['src/*/*.ts', '!src/sub/**'],
    ],
    [
      ['src/subway/*.ts', '!src/sub'],
      ['src/subway/*.ts', '!src/sub'],
    ],
    [
      ['src/*.ts', '!src/a*.ts'],
      ['src/*.ts', '!src/a*.ts'],
    ],
    [
      ['src/**/*.ts', '!src/*/*.ts'],
      ['src/**/*.ts', '!src/*/*.ts'],
    ],
    [
      ['src/**', '!src/gen/**'],
      ['src/**', '!src/gen/**'],
    ],
    [
      ['src/gen/keep.ts', '!src/gen/other.ts'],
      ['src/gen/keep.ts', '!src/gen/other.ts'],
    ],
    [
      ['a.ts', 'b.ts'],
      ['a.ts', 'b.ts'],
    ],
  ])('%j → %j', (list, kept) => {
    expect(withoutTakenBack(list)).toEqual(kept)
  })
})

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-taken-back-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('turbo(): a task whose literal input an exclusion covers maps without it', async () => {
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({
      tasks: { build: { inputs: ['src/**', '!src/gen/**', 'src/gen/keep.ts'], outputs: [] } },
    }),
  )
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  const metas: PackageMeta[] = [
    {
      name: 'a',
      dir,
      packageJson: { name: 'a', scripts: { build: 'tsc' } } as never,
      configPath: null,
    },
  ]
  const m = await mapTurboWorkspace(root, metas, { splice: (_k, v) => v, persistentTodo: 'P' })
  const t = m.projects[0]!.tasks[0]!.task as { inputs: { files: unknown[] } }
  expect(t.inputs.files).toEqual(['src/**', '!src/gen/**', 'package.json'])
})

// vx is not Turbo-compatible where Turbo is wrong: Turbo keys and restores a
// file named literally despite a `!` covering it; in vx the `!` wins, as the
// user wrote it, for outputs and `$TURBO_ROOT$` files too.
it('turbo(): a literal output, root input or root output a ! covers maps without it', async () => {
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({
      tasks: {
        build: {
          inputs: [
            'src/**',
            '$TURBO_ROOT$/conf/**',
            '$TURBO_ROOT$/conf/gen/a.json',
            '!$TURBO_ROOT$/conf/gen/**',
          ],
          outputs: [
            'dist/**',
            'dist/cache/c.js',
            '!dist/cache/**',
            '$TURBO_ROOT$/out/**',
            '$TURBO_ROOT$/out/tmp/t.txt',
            '!$TURBO_ROOT$/out/tmp/**',
          ],
        },
      },
    }),
  )
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  const metas: PackageMeta[] = [
    {
      name: 'a',
      dir,
      packageJson: { name: 'a', scripts: { build: 'tsc' } } as never,
      configPath: null,
    },
  ]
  const m = await mapTurboWorkspace(root, metas, { splice: (_k, v) => v, persistentTodo: 'P' })
  const t = m.projects[0]!.tasks[0]!.task as Record<string, Record<string, unknown>>
  expect(t['inputs']!['workspaceFiles']).toEqual(['conf/**', '!conf/gen/**'])
  expect(t['outputs']).toEqual({
    files: ['dist/**', '!dist/cache/**'],
    workspaceFiles: ['out/**', '!out/tmp/**'],
  })
})
