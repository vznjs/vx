// A list that goes back in a dist several steps fill: what a hit finds of the state between.
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, gz, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

/** Goes by its record alone, as `tsc --build` does. */
const compiler = js(
  'mkdir -p dist rec; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cp $f dist/; cp $f rec/; }; done',
)
  .replace("['dist/**']", "['dist/**', 'rec/**']")
  .replace(", 'src/**'", '')
/** `name` behind `on`; its key folds `src/<list>`. */
const step = (name: string, on: string, command: string, list: string): string =>
  gz(command)
    .replace('gz:', `${name}:`)
    .replace("['js']", `['${on}']`)
    .replace("'src/**'", `'src/${list}'`)
const kept = (task: string): string => task.replace("['dist/**'] }", "['dist/**'], clean: false }")
/** Stamps the pages `src/<list>` names, and takes the stamp off the others. */
const stamp = (text: string, list: string): string =>
  `for f in dist/?; do if grep -q $(basename $f) src/${list}; then grep -q ${text} $f || echo ${text} >> $f; elif grep -q ${text} $f; then grep -v ${text} $f > .t; cp .t $f; rm .t; fi; done`
const lists = async (names: string): Promise<void> => {
  for (const l of ['one', 'two']) await writeFile(path.join(app, 'src', l), names)
}
const page = (name: string): Promise<string> => readFile(path.join(app, 'dist', name), 'utf8')

it.each([true, false])(
  'a stamp goes at a hit though a step not cached wrote the page again (that one ran alone: %p)',
  async (alone) => {
    const again = 'for f in dist/?; do cp $f .t; cp .t $f; rm .t; done'
    const mid = step('mid', 'js', again, 'none').replace('cache: true', 'cache: false')
    await start(`${compiler}, ${kept(mid)}, ${step('last', 'mid', stamp('made', 'two'), 'two')}`)
    for (const names of ['', 'x']) {
      await lists(names)
      await build('last')
    }
    expect(await page('x')).toBe('x0\nmade\n')
    await lists('')
    if (alone) await build('mid')
    await build('last')
    expect(await page('x')).toBe('x0\n')
    expect(await page('y')).toBe('y0\n')
  },
  TIMEOUT,
)

it(
  'a page two cached steps stamped is there after both are hits',
  async () => {
    const mid = kept(step('mid', 'js', stamp('one', 'one'), 'one'))
    await start(`${compiler}, ${mid}, ${step('last', 'mid', stamp('two', 'two'), 'two')}`)
    for (const names of ['', 'x', '']) {
      await lists(names)
      await build('last')
      expect(await page('x')).toBe(names === '' ? 'x0\n' : 'x0\none\ntwo\n')
    }
  },
  TIMEOUT,
)

const MOVE =
  'mkdir -p dist/sub; for f in x y; do if grep -q $f src/one; then [ ! -e dist/$f ] || mv dist/$f dist/sub/; else [ ! -e dist/sub/$f ] || mv dist/sub/$f dist/; fi; done'

it(
  'a page a step moved is back once it moves it no more',
  async () => {
    await start(`${compiler}, ${kept(step('last', 'js', MOVE, 'one'))}`)
    for (const names of ['', 'x', '', '']) {
      await lists(names)
      await build('last')
      expect(await dist()).toEqual(names === '' ? ['sub', 'x', 'y'] : ['sub', 'y'])
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'an app is not saved with a page the last step makes no more (step between cached: %p)',
  async (cached) => {
    const every = 'for f in dist/*; do grep -v made $f > .t; echo made >> .t; cp .t $f; done; rm .t'
    const mid = step('mid', 'js', every, 'none')
    const last = step('last', 'mid', 'for f in $(cat src/two); do echo $f > dist/$f.d; done', 'two')
    const app_ = `pack: { dependsOn: ['last'], exec: { command: 'mkdir -p out; ls dist > out/list' },
      inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true }`
    await start(
      `${compiler}, ${cached ? mid : mid.replace('cache: true', 'cache: false')}, ${last}, ${app_}`,
    )
    await lists('x y')
    await build('pack')
    await lists('x')
    await writeFile(path.join(app, 'src/none'), 'edited')
    await build('pack')
    expect(await readFile(path.join(app, 'out/list'), 'utf8')).toBe('x\nx.d\ny\n')
  },
  TIMEOUT,
)

it(
  'a run that failed before it moved a page back is no word that it did',
  async () => {
    await start(
      `${compiler}, ${kept(step('last', 'js', `[ ! -e die ] || exit 1; ${MOVE}`, 'one'))}`,
    )
    for (const names of ['', 'x']) {
      await lists(names)
      await build('last')
    }
    await lists('')
    await writeFile(path.join(app, 'die'), '')
    expect((await vx(root, ['run', 'packages/app#last', '--no-cache'])).code).toBe(1)
    await rm(path.join(app, 'die'))
    await build('last')
    expect(await dist()).toEqual(['sub', 'x', 'y'])
  },
  TIMEOUT,
)

it(
  'a page a step deleted is back once it deletes it no more',
  async () => {
    const del = 'for f in $(cat src/one); do rm -f dist/$f; done'
    await start(`${compiler}, ${kept(step('last', 'js', del, 'one'))}`)
    for (const names of ['', 'x', '']) {
      await lists(names)
      await build('last')
    }
    // Its command cannot write that page: the compiler does, told to start clean.
    await build('last')
    expect(await dist()).toEqual(['x', 'y'])
    await build('last')
    expect(await dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it(
  'a stamp goes at a hit though a step that clears its outputs wrote the page again on its own',
  async () => {
    const version =
      'for f in dist/?; do grep -v ver $f > .t; cat src/none >> .t; cp .t $f; rm .t; done'
    const mid = step('mid', 'js', version, 'none').replace('cache: true', 'cache: false')
    await start(`${compiler}, ${mid}, ${step('last', 'mid', stamp('made', 'two'), 'two')}`)
    const none = (text: string): Promise<void> => writeFile(path.join(app, 'src/none'), `${text}\n`)
    for (const [ver, names] of [
      ['ver22222', ''],
      ['ver1', 'x'],
    ] as const) {
      await none(ver)
      await lists(names)
      await build('last')
    }
    await none('ver22222')
    await lists('')
    await build('mid')
    await build('last')
    expect(await page('x')).toBe('x0\nver22222\n')
  },
  TIMEOUT,
)

it(
  'a step above that writes every page whole each time costs no hit',
  async () => {
    const copies = js('mkdir -p dist; cp lib/* dist/').replace(", 'src/**'", '')
    await start(`${copies}, ${step('last', 'js', stamp('made', 'two'), 'two')}`)
    for (const names of ['', 'x']) {
      await lists(names)
      await build('last')
    }
    await lists('')
    const text = await build('last')
    expect(text).not.toContain('not saved')
    expect(text).toMatch(/last.*(restored|up.to.date)/)
    expect(await page('x')).toBe('x0\n')
  },
  TIMEOUT,
)

it(
  'behind a step that writes every page again the last step is a hit once the list stays',
  async () => {
    const again = 'for f in x y; do (cat lib/$f; echo ver) > .t; cp .t dist/$f; rm .t; done'
    const mid = step('mid', 'js', again, 'none').replace('cache: true', 'cache: false')
    await start(`${compiler}, ${mid}, ${step('last', 'mid', stamp('made', 'two'), 'two')}`)
    for (const names of ['', 'x', '']) {
      await lists(names)
      await build('last')
    }
    for (const _ of [1, 2]) {
      expect(await build('last')).not.toContain('not saved')
      expect(await page('x')).toBe('x0\nver\n')
    }
  },
  TIMEOUT,
)

/** Goes by the list its record holds: adds `<name>.d` for each new one, removes those it names no more. */
const types = kept(
  step(
    'types',
    'js',
    'for f in $(cat dist/.rec 2>/dev/null); do grep -q $f src/one || rm dist/$f.d; done; for f in $(cat src/one); do grep -qs $f dist/.rec || echo t > dist/$f.d; done; cp src/one dist/.rec',
    'one',
  ),
)
const banner = 'for f in dist/*; do grep -q made $f || echo made >> $f; done'
/** Not cached, last. */
const banners = step('last', 'types', banner, 'none').replace('cache: true', 'cache: false')
// Fits its source whatever the banner: writes a page whose first line is another.
const first = js(
  'mkdir -p dist; for f in x y; do [ "$(head -n 1 dist/$f)" = "$(cat lib/$f)" ] || cp lib/$f dist/; done',
).replace(", 'src/**'", '')

it(
  'a page of a run that saved nothing is in the next entry though a banner step wrote it again',
  async () => {
    await start(`${first}, ${types}, ${kept(banners)}`)
    await lists('x')
    await build('last')
    await lists('x\ny')
    await build('last', '--no-cache')
    await lib('x', 'x1')
    await lib('y', 'y1')
    // No entry tells what the page was before the banner.
    expect(await build('last')).toContain('1 not saved')
    expect(await build('last')).not.toContain('not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await build('last')).toContain('1↓')
    expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)

it(
  'a page of a run that saved nothing goes at a hit though a banner step wrote it again',
  async () => {
    await start(`${first}, ${types}, ${banners}`)
    for (const names of ['x', 'x\ny', 'x']) {
      await lists(names)
      await build('last', ...(names === 'x' ? [] : ['--no-cache']))
      expect(await dist()).toEqual(
        names === 'x' ? ['.rec', 'x', 'x.d', 'y'] : ['.rec', 'x', 'x.d', 'y', 'y.d'],
      )
    }
  },
  TIMEOUT,
)

it(
  'a step is saved though a banner step wrote the pages of an uncached one above it again',
  async () => {
    await start(`${first}, ${types}, ${kept(banners)}`)
    for (const names of ['x', 'x\ny', 'x\ny']) {
      await lists(names)
      expect(await build('last')).not.toContain('not saved')
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('last')
    expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)

it(
  'a step before a banner step is saved though the last, uncached one leaves its page alone',
  async () => {
    const docs = 'grep -qs d dist/.red || echo t > dist/d; echo d > dist/.red'
    const last = step('last', 'mark', docs, 'none').replace('cache: true', 'cache: false')
    const mark = banners.replace('last:', 'mark:')
    await start(`${first}, ${types}, ${mark}, ${kept(last)}`)
    await lists('x')
    for (let i = 0; i < 3; i++) await build('last')
    for (const f of ['x', 'y']) await lib(f, 'z1')
    await build('last')
    expect(await build('last')).not.toContain('not saved')
    expect(await dist()).toEqual(['.rec', '.red', 'd', 'x', 'x.d', 'y'])
  },
  TIMEOUT,
)

it(
  'the steps above are saved again after the last one failed once',
  async () => {
    const gzip = 'for f in dist/?; do echo z > $f.z; done; [ ! -e die ]'
    const last = kept(step('last', 'types', gzip, 'none')).replace("'src/none'", "'lib/**'")
    await start(`${first}, ${types}, ${last}`)
    await lists('x')
    await build('last')
    const edit = async (text: string): Promise<void> => {
      for (const f of ['x', 'y']) await lib(f, text)
    }
    await edit('1')
    await writeFile(path.join(app, 'die'), '')
    expect((await vx(root, ['run', 'packages/app#last'])).code).toBe(1)
    await rm(path.join(app, 'die'))
    await edit('2')
    expect(await build('last')).not.toContain('not saved')
    expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'x.z', 'y', 'y.z'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'a last incremental step is saved with its page where two steps run before a banner (second cached: %p)',
  async (cached) => {
    const docs = 'grep -qs d dist/.red || echo t > dist/d; echo d > dist/.red'
    const mark = kept(banners.replace('last:', 'mark:'))
    const second = cached ? types : types.replace('cache: true', 'cache: false')
    const last = kept(step('last', 'mark', docs, 'none')).replace("'src/none'", "'lib/**'")
    await start(`${first}, ${second}, ${mark}, ${last}`)
    await lists('x')
    await build('last')
    for (const f of ['x', 'y']) await lib(f, '1')
    await build('last')
    expect(await dist()).toEqual(['.rec', '.red', 'd', 'x', 'x.d', 'y'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('last')
    expect(await dist()).toEqual(['.rec', '.red', 'd', 'x', 'x.d', 'y'])
  },
  TIMEOUT,
)

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  'a page that moved to a later step is gone once that one makes it no more (banner between: %p, first run saved nothing: %p)',
  async (banner, unsaved) => {
    const by = (name: string, on: string): string =>
      kept(step(name, on, `sh src/${name}.sh`, `${name}.sh`))
    const script = (name: string, text: string): Promise<void> =>
      writeFile(path.join(app, 'src', `${name}.sh`), text)
    const mark = banner ? `${kept(banners.replace('last:', 'mark:'))}, ` : ''
    const cachedMark = mark.replace('cache: false', 'cache: true')
    await start(
      `${first}, ${by('types', 'js')}, ${cachedMark}${by('last', banner ? 'mark' : 'types')}`,
    )
    await script('types', 'echo t > dist/x.d; echo d > dist/d')
    await script('last', 'echo l > dist/l')
    await build('last', ...(unsaved ? ['--no-cache'] : []))
    await script('types', 'echo t > dist/x.d')
    await script('last', 'echo l > dist/l; echo D > dist/d')
    await build('last')
    for (const edit of ['1', '2']) {
      for (const f of ['x', 'y']) await lib(f, edit)
      await build('last')
      expect(await dist()).toEqual(['d', 'l', 'x', 'x.d', 'y'])
    }
    await script('last', 'echo l > dist/l')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('last')
    expect(await dist()).toEqual(['l', 'x', 'x.d', 'y'])
  },
  TIMEOUT,
)

it(
  'a banner step with nothing left to do is saved with its banners though a later step wrote them again',
  async () => {
    const mark = step('mark', 'js', 'sh src/mark.sh', 'mark.sh')
    const again = 'for f in dist/?; do cp $f .t; mv .t $f; done'
    await start(`${first}, ${mark}, ${kept(step('last', 'mark', again, 'two'))}`)
    const script = 'for f in dist/?; do grep -q made $f || echo made >> $f; done'
    await writeFile(path.join(app, 'src/mark.sh'), script)
    await lists('x')
    await build('last')
    await writeFile(path.join(app, 'src/mark.sh'), `${script} # 1`)
    await lists('y')
    await build('last')
    // An empty checkout, and another edit of the last step: the banner step is a hit.
    for (const at of [path.join(app, 'dist'), path.join(root, '.vx/cache/kept')])
      await rm(at, { recursive: true })
    await lists('x\ny')
    expect(await build('last')).toContain('1↓')
    expect(await page('x')).toBe('x0\nmade\n')
  },
  TIMEOUT,
)

/** A banner on every file, written anew each time. */
const EVERY = 'for f in dist/*; do (grep -v made $f; echo made) > .t; cat .t > $f; done; rm .t'

it(
  "a step cached only since a colleague's build is not saved without a page",
  async () => {
    const mark = step('last', 'js', EVERY, 'none').replace('last:', 'mark:')
    const uncached = (task: string): string => task.replace('cache: true', 'cache: false')
    const last = types.replace('types:', 'last:').replace("['js']", "['mark']")
    const cleared = last.replace(', clean: false', '')
    await start(`${first}, ${mark}, ${uncached(cleared)}`)
    await lists('x')
    for (let i = 0; i < 3; i++) await build('last')
    await change(`${first}, ${mark}, ${uncached(last)}`)
    for (const f of ['x', 'y']) await lib(f, '1')
    await lists('x\ny')
    await build('last')
    // A colleague builds the same from an empty checkout into the cache both read.
    const here = [path.join(app, 'dist'), path.join(root, '.vx/cache/kept')]
    for (const at of here) await rename(at, `${at.replace('/dist', '/lib')}-away`)
    await build('last')
    for (const at of here) {
      await rm(at, { recursive: true })
      await rename(`${at.replace('/dist', '/lib')}-away`, at)
    }
    await change(`${first}, ${mark}, ${last}`)
    await build('last')
    for (const at of here) await rm(at, { recursive: true })
    await build('last')
    expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'y', 'y.d'])
  },
  TIMEOUT,
)
