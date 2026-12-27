// A step that writes into the pages a later one made (a banner on every file it finds).
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, gz, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, removeEach, TIMEOUT } from './helpers/kept-shared-dist.js'

removeEach()

const kept = (task: string): string =>
  task.replace("outputs: { files: ['dist/**'] }", "outputs: { files: ['dist/**'], clean: false }")
const list = (name: string, names: string): Promise<void> =>
  writeFile(path.join(app, 'src', name), names)

/** `js` writes a banner into every page it finds, as `src/js.sh` tells; `gz` minifies as `src/gz.sh` does. */
const banner = 'for f in dist/*; do grep -q made $f || echo made >> $f; done'
const scripted = (cached: boolean): string => {
  const of = (task: string, files: string): string => task.replace("'src/**'", files)
  return `${of(js('sh src/js.sh', cached), "'src/js.sh'")}, ${of(gz('sh src/gz.sh'), "'src/gz.sh', 'src/list'")}`
}
const script = (name: string, text: string): Promise<void> =>
  writeFile(path.join(app, 'src', name), `${text}\n`)

it.each([true, false])(
  'a page the step before put a banner on may move to it (that step cached: %p)',
  async (cached) => {
    await start(scripted(cached))
    await list('list', '')
    const first = `mkdir -p dist; cp lib/x dist/a; ${banner}`
    await script('js.sh', first)
    await script('gz.sh', 'cp lib/x dist/a.min; echo t > dist/t')
    await build('gz')
    for (const edit of ['# 1', '# 2', '# 3']) {
      await script('js.sh', `${first} ${edit}`)
      await build('gz')
      expect(await dist()).toEqual(['a', 'a.min', 't'])
    }
    await script('js.sh', `mkdir -p dist; cp lib/x dist/a.min; ${first}`)
    await script('gz.sh', 'echo t > dist/t')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect(await dist()).toEqual(['a', 'a.min', 't'])
      await rm(path.join(app, 'dist'), { recursive: true })
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'an old page goes though both steps changed at once (first step cached: %p)',
  async (cached) => {
    await start(scripted(cached))
    const first = `mkdir -p dist; cp lib/x dist/a; ${banner}`
    await script('js.sh', first)
    await script('gz.sh', 'for f in $(cat src/list); do echo $f > dist/$f.min; done')
    await list('list', 'x y')
    await build('gz')
    await script('js.sh', `${first} # 1`)
    await list('list', 'x')
    // Whose y.min is by now shows in the second run.
    await build('gz')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect(await dist()).toEqual(['a', 'x.min'])
      await rm(path.join(app, 'dist'), { recursive: true })
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'what is built on a page nobody can tell the maker of is not saved (first step cached: %p)',
  async (cached) => {
    const pack = `pack: { dependsOn: ['js', 'gz'], exec: { command: 'mkdir -p out; ls dist > out/list' },
      inputs: { files: ['src/none'] }, outputs: { files: ['out/**'] }, cache: true }`
    await start(`${scripted(cached)}, ${pack}`)
    const first = `mkdir -p dist; cp lib/x dist/a; ${banner}`
    await script('js.sh', first)
    await script('gz.sh', 'for f in $(cat src/list); do echo $f > dist/$f.min; done')
    await list('list', 'x y')
    await build('pack')
    await script('js.sh', `${first} # 1`)
    await list('list', 'x')
    await build('pack')
    await build('pack')
    expect(await readFile(path.join(app, 'out/list'), 'utf8')).toBe('a\nx.min\n')
  },
  TIMEOUT,
)

it(
  'a later step that keeps its outputs is saved once it removed a page with a banner',
  async () => {
    await start(kept(scripted(true)))
    const first = `mkdir -p dist; cp lib/x dist/a; ${banner}`
    await script('js.sh', first)
    await script(
      'gz.sh',
      'for f in dist/*.min; do grep -q $(basename $f .min) src/list || rm -f $f; done; for f in $(cat src/list); do echo $f > dist/$f.min; done',
    )
    await list('list', 'x y')
    await build('gz')
    await script('js.sh', `${first} # 1`)
    await build('gz')
    await list('list', 'x')
    await build('gz')
    await build('gz')
    expect(await build('gz')).toContain('up-to-date')
    expect(await dist()).toEqual(['a', 'x.min'])
  },
  TIMEOUT,
)

it.each([true, false])(
  "a banner step run alone leaves the later step's pages (cached: %p)",
  async (cached) => {
    await start(scripted(cached))
    const first = `mkdir -p dist; cp lib/x dist/a; ${banner}`
    await script('js.sh', first)
    await script('gz.sh', 'echo m > dist/a.min')
    await list('list', '')
    await build('gz')
    for (const edit of ['# 1', '# 2', '# 3']) {
      await script('js.sh', `${first} ${edit}`)
      await build('js')
      expect(await dist()).toEqual(['a', 'a.min'])
    }
  },
  TIMEOUT,
)

/** `types` goes by its record in dist, as an incremental `tsc` does, behind a banner (`cached`: both, kept). */
const typed = (cached = false): string => {
  const compile =
    'mkdir -p dist rec; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cp $f dist/; cp $f rec/; }; done'
  const types =
    'touch dist/.rec; for f in $(cat dist/.rec); do grep -q $f src/list || rm -f dist/$f.d; done; for f in $(cat src/list); do grep -q $f dist/.rec || echo $f > dist/$f.d; done; cp src/list dist/.rec'
  const mid = gz('for f in dist/*; do grep -v made $f > .t; echo made >> .t; cp .t $f; done; rm .t')
    .replace('gz:', 'mid:')
    .replace('src/**', 'src/one')
  return [
    js(compile).replace("['dist/**']", "['dist/**', 'rec/**']").replace(", 'src/**'", ''),
    cached ? kept(mid) : mid,
    kept(gz(types))
      .replace('gz:', 'types:')
      .replace("['js']", "['mid']")
      .replace('src/**', 'src/list')
      .replace('cache: true', `cache: ${cached}`),
  ].join(', ')
}

it(
  'pages an incremental last step made are there after two edits before it',
  async () => {
    await start(typed())
    await list('list', 'x')
    for (const edit of ['1', '2', '3', '4']) {
      await lib('x', edit)
      await build('types')
      expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'y'])
    }
  },
  TIMEOUT,
)

it(
  'an old page of an incremental last step goes though only an unsaved run made it',
  async () => {
    await start(typed(true))
    for (const [edit, names] of [
      ['1', 'x'],
      ['2', 'x y'],
      ['3', 'x y'],
      ['4', 'x'],
    ]) {
      await list('one', edit!)
      await list('list', names!.split(' ').join('\n'))
      await build('types')
    }
    for (let i = 0; i < 2; i++) {
      await build('types')
      expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'y'])
      await rm(path.join(app, 'dist'), { recursive: true })
      await rm(path.join(app, 'rec'), { recursive: true })
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'an incremental last step is saved with its own pages alone behind cached steps (banner cached: %p)',
  async (cached) => {
    const [first, mid, types] = typed(true).split(/, (?=mid:|types:)/)
    const cleans = mid!.replace(', clean: false', '')
    await start(
      [
        first!.replace('cache: false', 'cache: true'),
        cached ? cleans : cleans.replace('cache: true', 'cache: false'),
        types!,
      ].join(', '),
    )
    const states: [edit: string, names: string][] = [
      ['1', 'x'],
      ['2', 'x'],
      ['3', 'x\ny'],
      ['4', 'x'],
    ]
    const holds = async ([edit, names]: [string, string]): Promise<void> => {
      await lib('x', edit)
      await list('list', names)
      await build('types')
      const pages = names.split('\n').map((f) => `${f}.d`)
      expect(await dist()).toEqual(['.rec', 'x', 'y', ...pages].toSorted())
    }
    for (const s of states) await holds(s)
    for (const s of states) {
      for (const d of ['dist', 'rec', '../../.vx/cache/kept'])
        await rm(path.join(app, d), { recursive: true })
      await holds(s)
    }
  },
  TIMEOUT,
)

it(
  'type files of a second incremental step stay behind a banner step that clears its outputs',
  async () => {
    const text = `for f in x y; do [ "$(tr -d "#" < dist/$f)" = "$(cat lib/$f)" ] || cp lib/$f dist/$f; done`
    const first = js(`mkdir -p dist; ${text}`).replace(", 'src/**'", '')
    const types = js(
      'grep -qs x dist/.rec || echo t > dist/x.d; for f in $(cat src/list); do echo $f; done > dist/.rec',
    ).replace('js: {', "types: { dependsOn: ['js'],")
    const step = (name: string, on: string, command: string): string =>
      gz(command).replace('gz:', `${name}:`).replace("['js']", `['${on}']`).replace("'src/**'", '')
    const mark = step(
      'mark',
      'types',
      'for f in dist/*; do t=$(tr -d "#" < $f); echo "#$t" > $f; done',
    )
    const last = step('last', 'mark', 'for f in dist/?; do cp $f $f.z; done')
    await start(`${first}, ${types}, ${mark}, ${last}`)
    await list('list', 'x')
    for (const edit of ['0', '1', '2', '2']) {
      await lib('x', edit)
      await build('last')
      expect(await dist()).toEqual(['.rec', 'x', 'x.d', 'x.z', 'y', 'y.z'])
    }
  },
  TIMEOUT,
)
