// Three steps that fill one `dist`, two of them one step on another branch or the last one new.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { both, build, change, COMPILE, gz, GZIP, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

const last = (on: string): string => `last: { dependsOn: ['${on}'],
  exec: { command: 'cat src/two > dist/index' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
const all = ['index', ...both]

it.each([
  ['later', true],
  ['later', false],
  ['first', true],
  ['first', false],
])(
  'a page added while the first two were one, named as the %s one, is lost nowhere (first step cached: %p)',
  async (name, cached) => {
    const three = `${js(COMPILE, cached)}, ${gz()}, ${last('gz')}`
    await start(three)
    await build('last')
    const command = `${COMPILE}; ${GZIP}`
    await change(
      name === 'first'
        ? `${js(command, cached)}, ${last('js')}`
        : `${js(command, true).replace('js:', 'gz:')}, ${last('gz')}`,
    )
    await lib('z')
    await build('last')
    await change(three)
    expect(await build('last')).toContain('not saved')
    for (let i = 0; i < 2; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await build('last')).not.toContain('not saved')
      expect(dist()).toEqual([...all, 'z', 'z.gz'])
    }
  },
  TIMEOUT,
)

it(
  'a new third step is saved at the latest once dist is deleted',
  async () => {
    const second = (command: string): string =>
      gz(command).replace("['dist/**'] }, cache: true", "['dist/**'], clean: false }")
    await start(`${js(COMPILE)}, ${second(GZIP)}`)
    await build('gz')
    const two = `${js(COMPILE)}, ${second(`${GZIP}; true`)}`
    await change(two)
    await build('gz')
    await change(`${two}, ${last('gz')}`)
    await build('last')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (const text of ['b1', 'b2']) {
      await src('one', text)
      expect(await build('last')).not.toContain('not saved')
      expect(dist()).toEqual(all)
    }
  },
  TIMEOUT,
)

it(
  'a page the first step made beside the later one leaves no doubt once its command changes',
  async () => {
    const later = gz()
    await start(`${js(COMPILE)}, ${later}`)
    await build('gz')
    await lib('p')
    await build('js')
    await build('gz', '--exclude-dependencies')
    await lib('q')
    await build('js')
    await change(`${js(`${COMPILE}; true`)}, ${later}`)
    await src('one', 'b1')
    expect(await build('gz')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a hit leaves a page of the first step the later one once put a banner on',
  async () => {
    const banner = 'for f in $(cat src/list); do grep -q made dist/$f || echo made >> dist/$f; done'
    const later = (dependsOn: string, command: string, clean: boolean): string =>
      `gz: { ${dependsOn} exec: { command: '${command}' }, inputs: { files: ['src/**', 'lib/**'] },
        outputs: { files: ['dist/**'], clean: ${clean} }, cache: true }`
    const two = `${js(COMPILE)}, ${later("dependsOn: ['js'],", banner, false)}`
    await start(two)
    await src('list', 'x y')
    await build('gz')
    await src('list', 'y')
    await build('gz')
    await change(later('', `${COMPILE}; ${banner}`, true))
    await build('gz')
    await change(two)
    await build('gz')
    expect(dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'a page added while two steps were one is lost nowhere where both were only ever laid by hits',
  async () => {
    const two = `${js(COMPILE, true)}, ${gz()}`
    await start(two)
    await build('gz')
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await build('gz')
    await change(js(`${COMPILE}; ${GZIP}`, true).replace('js:', 'gz:'))
    await lib('z')
    await build('gz')
    await change(two)
    await build('gz')
    expect(dist()).toEqual([...both, 'z', 'z.gz'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('gz')
    expect(dist()).toEqual([...both, 'z', 'z.gz'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'pages the last step stamps are in its entry after a build as one step (that one clears: %p)',
  async (clears) => {
    const compile =
      'mkdir -p dist; for f in lib/*; do head -1 dist/$(basename $f) 2>/dev/null | cmp -s $f - || cp $f dist/; done'
    const stamp = 'for f in dist/*; do grep -q made $f || echo made >> $f; done'
    const two = `${js(compile)}, ${gz(stamp)}`
    await start(two)
    await build('gz')
    const joined = js(`${compile}; ${stamp}`, true)
    await change(clears ? joined.replace(', clean: false', '') : joined)
    await lib('y', 'y1')
    await build('js')
    await change(two)
    expect(await build('gz')).toContain('1 not saved')
    for (let i = 0; i < 2; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await build('gz')).not.toContain('not saved')
      expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y1\nmade'])
    }
    // Another command of the first step alone: its stamped pages leave no doubt.
    await change(`${js(`${compile}; true`)}, ${gz(stamp)}`)
    await src('one', 'b1')
    expect(await build('gz')).not.toContain('not saved')
  },
  TIMEOUT,
)
