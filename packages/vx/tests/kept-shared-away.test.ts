// A step out of the config, as on another branch, beside others that fill its `dist`: what it left
// there, and what the others left, is there when it comes back.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { COMPILE, lib, step } from './helpers/recorded-steps.js'
import { vx } from './helpers/vx.js'

removeEach()

const TYPES =
  'mkdir -p .rec; for f in lib/*; do b=$(basename $f); cmp -s $f .rec/$b || { cp $f dist/$b.d; cp $f .rec/; }; done'
const COMMANDS: Record<string, [command: string, files: string]> = {
  js: ['mkdir -p dist; cp lib/* dist/', "'lib/**'"],
  types: [TYPES, "'lib/**'"],
  css: ['cp src/style dist/css', "'src/style'"],
  ban: [
    'for f in dist/x dist/y; do grep -q banner $f || echo banner >> $f; done',
    "'package.json'",
  ],
}
/** Steps in this order, each after the one before; `+`: cached. */
const chain = (steps: string): string => {
  let on = ''
  const made = steps.split(' ').map((s) => {
    const name = s.replace('+', '')
    const [command, files] = COMMANDS[name]!
    const task = step(name, command, files, `dependsOn: [${on}], cache: ${name !== s}`)
    on = `'${name}'`
    return task
  })
  return `${made.join(', ')}, all: { dependsOn: [${on}] }`
}

it.each([
  // The step that leaves is another one than the one with the record.
  ['js+ types css', 'js+ types', 'x'],
  ['js+ types css+', 'js+ types', 'x'],
  // The one with the record leaves.
  ['js+ types', 'js+', 'x'],
  ['js+ types', 'js+', ''],
  ['js+ types css+', 'js+ css+', 'style'],
  ['js+ types css+', 'js+ css+', 'style x'],
  ['js+ types ban+', 'js+ ban+', 'x'],
])(
  'pages of all steps are there after a branch without one (%p, then %p, edited there: %p)',
  async (all, fewer, edits) => {
    await start(chain(all))
    await src('style', 's0')
    await lib('z', 'z0')
    await build('all')
    await change(chain(fewer))
    let x = 'x0'
    for (const f of edits.split(' ')) {
      if (f === 'x') await lib('x', (x = 'x1'))
      if (f === 'style') await src('style', 's1')
      await build('all')
    }
    await change(chain(all))
    await build('all')
    await lib('y', 'y1')
    await build('all')
    expect(dist().filter((f) => f !== 'css')).toEqual(['x', 'x.d', 'y', 'y.d', 'z', 'z.d'])
    expect([holds('x.d'), holds('y.d')]).toEqual([x, 'y1'])
  },
  TIMEOUT,
)

it(
  'an entry saved while a step is away holds none of its pages',
  async () => {
    await start(chain('js+ types'))
    await build('all')
    await change(chain('js+'))
    await lib('x', 'x1')
    await build('all')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('all')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'the store in another home after a fresh checkout takes no pages of an uncached step',
  async () => {
    const js = step('js', COMPILE, "'lib/**'", 'cache: true')
    const recorded = js.replace("files: ['dist/**']", "files: ['dist/**', '.rec-js/**']")
    await start(chain('js+ types ban+').replace(/^js: .*? \}, (?=types)/s, `${recorded}, `))
    const buildAt = async (home: string): Promise<void> => {
      const env = { VX_CACHE_DIR: undefined, XDG_CACHE_HOME: `${root}/.vx/tmp/${home}` }
      const r = await vx(root, ['run', 'packages/app#all'], { env })
      expect(r.code, r.text).toBe(0)
      expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
    }
    await buildAt('a')
    for (const d of ['dist', '.rec', '.rec-js']) await rm(path.join(app, d), { recursive: true })
    await buildAt('a')
    await buildAt('b')
    await lib('y', 'y1')
    await buildAt('b')
    expect(holds('y.d')).toBe('y1')
  },
  TIMEOUT,
)

it.each([['x'], ['']])(
  'pages of a step that clears its own go with it (%p edited)',
  async (edit) => {
    const js = step('js', COMMANDS['js']![0], "'lib/**'", 'cache: true')
    const copies = step(
      'copies',
      'for f in lib/*; do cp $f dist/$(basename $f).d; done',
      "'lib/**'",
      "dependsOn: ['js'], cache: false",
    ).replace(', clean: false', '')
    await start(`${js}, ${copies}`)
    await build('copies')
    await change(js)
    if (edit !== '') await lib(edit, 'x1')
    await build('js')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'back at the one command for both, a hit leaves no page of a source that is gone',
  async () => {
    const [js, files] = COMMANDS['js']!
    const both = step('js', `${js}; ${TYPES.replaceAll('.rec', '.both')}`, files, 'cache: true')
    await start(both)
    await build('js')
    await change(chain('js+ types'))
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('all')
    await lib('z', 'z0')
    await build('all')
    await rm(path.join(app, 'lib/z'))
    await change(both)
    await build('js')
    expect(dist()).toEqual(['x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)
