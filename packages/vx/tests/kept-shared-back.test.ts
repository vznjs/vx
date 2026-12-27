// A list that goes back in a dist several steps fill: what a hit finds of the state between.
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, gz, js, start } from './helpers/joined-steps.js'
import { app, dist, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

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

it(
  'a page a step moved is back once it moves it no more',
  async () => {
    const move =
      'mkdir -p dist/sub; for f in x y; do if grep -q $f src/one; then [ ! -e dist/$f ] || mv dist/$f dist/sub/; else [ ! -e dist/sub/$f ] || mv dist/sub/$f dist/; fi; done'
    await start(`${compiler}, ${kept(step('last', 'js', move, 'one'))}`)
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
