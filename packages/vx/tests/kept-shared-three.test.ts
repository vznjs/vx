// Three steps that fill one `dist`, two of them one step on another branch or the last one new.
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { both, build, change, COMPILE, gz, GZIP, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'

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
    // What the later one made as one goes first, so the first one's tool tells its own.
    expect((await build('last')).includes('not saved')).toBe(name === 'first')
    expect(dist()).toEqual([...all, 'z', 'z.gz'])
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

it(
  'what only the later step makes is not left out of its entry after a build as one step',
  async () => {
    const two = `${js(COMPILE)}, ${gz()}`
    await start(two)
    await build('gz')
    await change(js(`${COMPILE}; ${GZIP}`, true).replace(', clean: false', ''))
    await src('one', 'b1')
    await build('js')
    await change(two)
    expect(await build('gz')).toContain('not saved')
    for (let i = 0; i < 2; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await build('gz')).not.toContain('not saved')
      expect(await dist()).toEqual(both)
    }
  },
  TIMEOUT,
)

it(
  'a page that moved up from a step not cached, and lay there already, is not saved without',
  async () => {
    const by = (name: string, on: string, cached: boolean): string =>
      gz(`sh src/${name}.sh`)
        .replace('gz:', `${name}:`)
        .replace("['js']", `['${on}']`)
        .replace("'src/**'", `'src/${name}.sh'`)
        .replace("['dist/**'] }, cache: true", `['dist/**'], clean: false }, cache: ${cached}`)
    const compile = 'mkdir -p dist; for f in x y; do cmp -s lib/$f dist/$f || cp lib/$f dist/; done'
    await start(
      [
        js(compile).replace(", 'src/**'", ''),
        by('types', 'js', true),
        by('docs', 'types', false),
        by('all', 'docs', false),
      ].join(', '),
    )
    const once = '[ -e dist/d ] || echo d > dist/d'
    await src('all.sh', 'for f in dist/*; do cp $f .t; cat .t > $f; done; rm .t')
    await src('types.sh', 'echo t > dist/x.d')
    await src('docs.sh', once)
    for (let i = 0; i < 2; i++) await build('all')
    await src('docs.sh', 'true')
    await src('types.sh', `echo t > dist/x.d; ${once}`)
    await build('all')
    for (const edit of ['1', '2']) {
      for (const f of ['x', 'y']) await lib(f, edit)
      await build('all')
    }
    for (const at of [path.join(app, 'dist'), path.join(root, '.vx/cache/kept')])
      await rm(at, { recursive: true })
    await build('all')
    expect(dist()).toEqual(['d', 'x', 'x.d', 'y'])
  },
  TIMEOUT,
)

/** Goes by a copy of each source in `dist` alone, as `tsc --incremental` does. */
const types = js(
  'mkdir -p dist; for f in lib/*; do n=$(basename $f); cmp -s $f dist/.$n || { cp $f dist/$n.d; cp $f dist/.$n; }; done',
  true,
)

it(
  'two cached steps are saved after each edit in a fresh checkout',
  async () => {
    const banner = gz('for f in dist/*.d; do grep -q made $f || echo made >> $f; done')
      .replace("['dist/**'] }", "['dist/**'], clean: false }")
      .replace("'src/**'", '')
    await start(`${types}, ${banner}`)
    await build('gz')
    for (const at of [path.join(app, 'dist'), path.join(root, '.vx/cache/kept')])
      await rm(at, { recursive: true })
    await build('gz')
    for (const [i, names] of ['y', 'xy', 'z', 'x'].entries()) {
      for (const f of names) await lib(f, `${f}${i + 1}`)
      expect(await build('gz')).not.toContain('not saved')
    }
  },
  TIMEOUT,
)

it(
  'a page of a cached step that a banner step not cached stamped is not left out of its entry',
  async () => {
    const banner = gz('grep -q made dist/x.d || echo made >> dist/x.d')
      .replace("['dist/**'] }, cache: true", "['dist/**'], clean: false }, cache: false")
      .replace("'src/**'", '')
    const compile =
      'mkdir -p dist; for f in x y; do [ "$(cat dist/$f)" = "$(cat lib/$f)" ] || cp lib/$f dist/; done'
    await start(
      [
        js(compile).replace(", 'src/**'", ''),
        types.replace('js: {', "types: { dependsOn: ['js'],"),
        banner.replace("['js']", "['types']"),
      ].join(', '),
    )
    await build('types')
    await lib('y', 'y1')
    await build('gz', '--no-cache')
    for (const edit of ['2', '3', '4']) {
      if (edit === '3') await lib('y', 'y2')
      else await src('one', edit)
      await build('gz')
    }
    for (const at of [path.join(app, 'dist'), path.join(root, '.vx/cache/kept')])
      await rm(at, { recursive: true })
    await build('gz')
    expect(await readFile(path.join(app, 'dist/x.d'), 'utf8')).toBe('x0\nmade\n')
  },
  TIMEOUT,
)

it(
  'a page that moved up from a cached step, and lay there already, is there again',
  async () => {
    const by = (name: string, on: string): string =>
      gz(`sh src/${name}.sh`)
        .replace('gz:', `${name}:`)
        .replace("['js']", `['${on}']`)
        .replace("'src/**'", `'src/${name}.sh'`)
        .replace("['dist/**'] }", "['dist/**'], clean: false }")
    const compile =
      'mkdir -p dist; for f in x y; do [ "$(head -n 1 dist/$f)" = "$(cat lib/$f)" ] || cp lib/$f dist/; done'
    await start(
      `${js(compile).replace(", 'src/**'", '')}, ${by('types', 'js')}, ${by('mark', 'types')}, ${by('last', 'mark')}`,
    )
    const once = '[ -e dist/d ] || echo d > dist/d'
    await src('types.sh', 'echo t > dist/x.d')
    await src('mark.sh', 'for f in dist/*; do grep -q made $f || echo made >> $f; done')
    await src('last.sh', `echo l > dist/l; ${once}`)
    await build('last')
    for (const f of ['x', 'y']) await lib(f, `${f}1`)
    await build('last')
    await src('last.sh', 'echo l > dist/l')
    await src('types.sh', `echo t > dist/x.d; ${once}`)
    await build('types')
    for (let i = 0; i < 2; i++) await build('last')
    expect(dist()).toContain('d')
  },
  TIMEOUT,
)
