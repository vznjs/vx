// A step behind others in one `dist`, stopped: what the step above it wrote just now stays there.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { killedIn, lib, step, touch } from './helpers/recorded-steps.js'

removeEach()

// Writes each page anew, as `tsc` without its record.
const TYPES =
  'for f in lib/*; do cp $f dist/$(basename $f).d; done; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }'

it.each([false, true])(
  'a stop of the types step takes no page of a bundler of the default clean (cached: %p)',
  async (cached) => {
    await start(
      [
        step('js', 'mkdir -p dist; cp lib/* dist/', "'lib/**'", `cache: ${cached}`).replace(
          ', clean: false',
          '',
        ),
        step('types', TYPES, "'lib/**', 'src/**'", "dependsOn: ['js'], cache: false"),
        step('app', 'cat dist/* > out', '', "dependsOn: ['types'], cache: true").replace(
          "'dist/**'], clean: false",
          "'out']",
        ),
      ].join(', '),
    )
    await touch('gen')
    await build('app')
    // An edit after the stop, then none for the bundler: up to date behind the second one.
    for (const n of [1, 2]) {
      await lib('x', `x${n}`)
      await killedIn('types', 'SIGINT')
      if (n === 1) await lib('y', 'b')
      else await src('one', 'b1')
      await build('app')
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
      expect(dist().map(holds)).toEqual([`x${n}`, `x${n}`, 'b', 'b'])
      expect(readFileSync(path.join(app, 'out'), 'utf8')).toBe(`x${n}\nx${n}\nb\nb\n`)
    }
  },
  TIMEOUT,
)
