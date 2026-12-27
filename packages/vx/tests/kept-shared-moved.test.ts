// Steps that take pages of the ones before them away, or write into pages of the ones after.
import { cp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, gz, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

/** Goes by its record beside `dist` alone, as `tsc --build` does. */
const RECORD =
  'mkdir -p dist rec; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cp $f dist/; cp $f rec/; }; done'
const compiler = (cached = false): string =>
  js(RECORD, cached).replace("['dist/**']", "['dist/**', 'rec/**']").replace(", 'src/**'", '')
const kept = (task: string): string =>
  task.replace("outputs: { files: ['dist/**'] }", "outputs: { files: ['dist/**'], clean: false }")
const step = (name: string, on: string, command: string): string =>
  gz(command).replace('gz:', `${name}:`).replace("['js']", `['${on}']`)
const uncached = (task: string): string => task.replace('cache: true', 'cache: false')
const list = (name: string, names: string): Promise<void> =>
  writeFile(path.join(app, 'src', name), names)
const anew = async (...more: string[]): Promise<void> => {
  for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
  for (const d of more) await rm(path.join(root, d), { recursive: true })
}
/** Stamps the pages `src/<names>` lists, and takes the stamp off the others. */
const stamp = (text: string, names: string): string =>
  `for f in dist/*; do n=$(basename $f .b); if grep -q $n src/${names}; then grep -q ${text} $f || echo ${text} >> $f; elif grep -q ${text} $f; then grep -v ${text} $f > .t; cp .t $f; rm .t; fi; done`

it.each([
  [true, ''],
  [false, ''],
  [true, 'tmp/'],
])(
  'pages a step renames are there after each run (step cached: %p, out of a folder that goes: %p)',
  async (cached, folder) => {
    const moves = gz(
      `for f in dist/${folder}?; do [ ! -e $f ] || mv $f dist/$(basename $f).mjs; done${folder && '; rm -rf dist/tmp'}`,
    )
    const makes = compiler()
      .replace('mkdir -p dist rec', `mkdir -p dist/${folder} rec`)
      .replace('cp $f dist/;', `cp $f dist/${folder};`)
    await start(`${makes}, ${cached ? moves : uncached(moves)}`)
    for (let i = 0; i < 3; i++) {
      await build('gz')
      expect(await dist()).toEqual(['x.mjs', 'y.mjs'])
    }
    await lib('x', 'x1')
    await build('gz')
    expect([holds('x.mjs'), holds('y.mjs')]).toEqual(['x1', 'y0'])
  },
  TIMEOUT,
)

it(
  'a step that removed pages is not saved by a run that finds none',
  async () => {
    await start(`${compiler()}, ${kept(gz('rm -f dist/y; echo own > dist/own'))}`)
    for (let i = 0; i < 3; i++) expect(await build('gz')).toContain('not saved')
    // A copied checkout has other inodes.
    await cp(path.join(app, 'dist'), path.join(app, 'copy'), {
      recursive: true,
      preserveTimestamps: true,
    })
    await rm(path.join(app, 'dist'), { recursive: true })
    await rename(path.join(app, 'copy'), path.join(app, 'dist'))
    expect(await build('gz')).toContain('not saved')
    await anew()
    await build('gz')
    expect(await dist()).toEqual(['own', 'x'])
    // Built from nothing without the page, the step has nothing to remove.
    await rm(path.join(app, 'lib/y'))
    await anew()
    expect(await build('gz')).not.toContain('not saved')
    expect(await build('gz')).toContain('1✓')
  },
  TIMEOUT,
)

it(
  'an old page of an uncached middle step goes though the last step stamped it',
  async () => {
    const mid = uncached(gz('for f in $(cat src/own); do echo ${f}b > dist/$f.b; done'))
    const last = kept(step('last', 'gz', stamp('made', 'list')))
    await start(`${compiler()}, ${mid}, ${last}`)
    const put = async (own: string, names: string): Promise<void> => {
      await list('own', own)
      await list('list', names)
    }
    await put('x y', 'x')
    for (let i = 0; i < 2; i++) await build('last')
    await put('', 'y')
    await build('last')
    expect(await dist()).toEqual(['x', 'y'])
  },
  TIMEOUT,
)

it.each([true, false])(
  "a banner on every file takes no page of a later step's over (its step cached: %p)",
  async (cached) => {
    const inputs = (task: string, file: string): string =>
      task.replace("inputs: { files: ['src/**'] }", `inputs: { files: ['src/${file}'] }`)
    const banner =
      'mkdir -p dist; for f in x y; do [ -e dist/$f ] || echo $f > dist/$f; done; for f in dist/*; do grep -q made $f || echo made >> $f; done'
    const first = (cached ? kept(gz(banner)) : uncached(gz(banner))).replace(
      "dependsOn: ['js'], ",
      '',
    )
    const min = step(
      'last',
      'gz',
      'for f in $(cat src/list); do grep -v made dist/$f > dist/$f.min; done',
    )
    await start(`${inputs(first, 'one')}, ${inputs(min, 'list')}`)
    await list('list', 'x y')
    await build('last')
    await list('one', 'b1')
    await build('last')
    await list('one', 'b2')
    await list('list', 'x')
    await build('last')
    expect(await dist()).toEqual(['x', 'x.min', 'y'])
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('last')
    expect(await dist()).toEqual(['x', 'x.min', 'y'])
  },
  TIMEOUT,
)

it(
  'a stamp of a run that saved nothing goes at a hit',
  async () => {
    await start(`${compiler()}, ${gz(stamp('made', 'list'))}`)
    await list('list', 'y')
    await build('gz')
    await anew('.vx/cache/kept')
    await list('list', '-')
    await build('gz')
    await list('list', 'x')
    await build('gz', '--no-cache')
    await list('list', 'y')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect([holds('x'), holds('y')]).toEqual(['x0', 'y0\nmade'])
    }
  },
  TIMEOUT,
)

it(
  'an old page the last step stamped goes at a hit',
  async () => {
    const inputs = (task: string, file: string): string =>
      task.replace("inputs: { files: ['src/**'] }", `inputs: { files: ['src/${file}'] }`)
    const own =
      '[ ! -e fail ] || exit 3; for f in x y; do if grep -q $f src/own; then echo ${f}b > dist/$f.b; else rm -f dist/$f.b; fi; done'
    await start(
      `${compiler()}, ${inputs(kept(gz(own)), 'own')}, ${inputs(kept(step('last', 'gz', stamp('made', 'list'))), 'list')}`,
    )
    const put = async (names: string, stamped: string): Promise<void> => {
      await list('own', names)
      await list('list', stamped)
      await build('last')
    }
    await put('x', '-')
    await anew('.vx/cache/kept')
    await put('x y', 'y')
    await anew('.vx/cache/kept')
    await put('x', '-')
    for (let i = 0; i < 2; i++) await put('x y', 'y')
    // A run that failed between leaves no entry.
    await writeFile(path.join(app, 'fail'), '')
    await list('own', 'y x')
    expect((await vx(root, ['run', 'packages/app#gz'])).code).not.toBe(0)
    await rm(path.join(app, 'fail'))
    await put('x', '-')
    expect(await dist()).toEqual(['x', 'x.b', 'y'])
  },
  TIMEOUT,
)

it(
  'a page that moves to the step before is in its entry',
  async () => {
    const steps = (first: string, last: string): string =>
      `${js(`mkdir -p dist; ${first}`, true)}, ${gz(last)}`
    await start(steps('cp lib/x dist/a', 'cp lib/x dist/a.min; echo t > dist/t'))
    await build('gz')
    await change(steps('cp lib/x dist/a; cp lib/x dist/a.min', 'echo t > dist/t'))
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect(await dist()).toEqual(['a', 'a.min', 't'])
      await rm(path.join(app, 'dist'), { recursive: true })
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'a page that moves to the step before in their scripts is in dist (that step cached: %p)',
  async (cached) => {
    const script = (name: string, text: string): Promise<void> =>
      writeFile(path.join(app, 'src', name), `${text}\n`)
    const put = async (first: string, last: string): Promise<void> => {
      await script('js.sh', `mkdir -p dist; ${first}`)
      await script('gz.sh', last)
    }
    const of = (task: string, file: string): string => task.replace("'src/**'", `'src/${file}'`)
    await start(`${of(js('sh src/js.sh', cached), 'js.sh')}, ${of(gz('sh src/gz.sh'), 'gz.sh')}`)
    await put('cp lib/x dist/a', 'cp lib/x dist/a.min; echo t > dist/t')
    await build('gz')
    await put('cp lib/x dist/a; cp lib/x dist/a.min', 'echo t > dist/t')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect(await dist()).toEqual(['a', 'a.min', 't'])
      await rm(path.join(app, 'dist'), { recursive: true })
    }
  },
  TIMEOUT,
)

it(
  'a step that removed a page is saved once it is one step with that before it',
  async () => {
    const last = gz('rm -f dist/y; echo own > dist/own')
    await start(`${compiler()}, ${last}`)
    await build('gz')
    await change(
      gz('mkdir -p dist; cp lib/x dist/x; echo own > dist/own').replace("dependsOn: ['js'], ", ''),
    )
    await build('gz')
    expect(await build('gz')).toContain('up-to-date')
  },
  TIMEOUT,
)

it(
  'the first stamp on a page is saved though the next step writes into every page',
  async () => {
    const mid = gz(
      'for f in $(cat src/list); do grep -q b1 dist/$f || echo b1 >> dist/$f; done',
    ).replace("'src/**'", "'src/list'")
    const last = (text: string): string =>
      step('last', 'gz', `for f in dist/?; do echo ${text} >> $f; done`).replace(
        "'src/**'",
        "'src/none'",
      )
    const all = (text: string): string => `${compiler()}, ${mid}, ${last(text)}`
    await start(all('c1'))
    await list('list', 'x')
    await build('last')
    await list('list', 'x y')
    await build('last')
    // The middle step is a hit in an empty dist: its entry alone tells.
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(app, 'rec'), { recursive: true })
    await change(all('c2'))
    await build('last')
    expect(await readFile(path.join(app, 'dist/y'), 'utf8')).toContain('b1')
  },
  TIMEOUT,
)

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
