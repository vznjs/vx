// A literal input after an exclusion that covers it: a vx `!` subtracts
// wherever it sits, so the file is no input and core refuses the shape.
// The adapters leave one the config names for vx lock to refuse
// (turbo-named-beside-negation.test.ts); withoutTakenBack drops only what an
// adapter added itself.
import { describe, expect, it } from 'bun:test'
import { withoutTakenBack } from '../src/glob-grammar.js'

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
