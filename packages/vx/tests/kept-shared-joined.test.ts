// Two steps that fill one `dist` and are one step on another branch, under either name.
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { app, dist, removeEach, root, setUp, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

const COMPILE =
  'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done; for f in dist/?; do [ -e lib/$(basename $f) ] || rm -f $f; done'
const GZIP =
  'for f in dist/?; do (echo gz; cat $f) > .t; cmp -s .t $f.gz || cp .t $f.gz; done; rm -f .t'
const js = (command: string, cached = false): string => `js: { exec: { command: '${command}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: ${cached} }`
const gz = (command = GZIP): string => `gz: { dependsOn: ['js'], exec: { command: '${command}' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
/** Both as one step, named as the later one. */
const one = `gz: { exec: { command: '${COMPILE}; ${GZIP}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
const both = ['x', 'x.gz', 'y', 'y.gz']

const lib = (name: string, text = `${name}0`): Promise<void> =>
  writeFile(path.join(app, 'lib', name), `${text}\n`)
async function start(tasks: string): Promise<void> {
  await setUp(`{ ${tasks} }`)
  await mkdir(path.join(app, 'lib'))
  for (const f of ['x', 'y']) await lib(f)
  await src('one', 'b0')
}
async function change(tasks: string): Promise<void> {
  await writeFile(path.join(app, 'vx.config.mjs'), `export default { tasks: { ${tasks} } }\n`)
  expect((await vx(root, ['lock'])).code).toBe(0)
}
async function build(task: string, ...flags: string[]): Promise<string> {
  const r = await vx(root, ['run', `packages/app#${task}`, ...flags])
  expect(r.code, r.text).toBe(0)
  return r.text
}
/** Not saved now, and right from then on once `dist` is deleted. */
async function refusedOnce(count: number, files: string[]): Promise<void> {
  expect(await build('gz')).toContain(`${count} not saved`)
  expect(dist()).toEqual(files)
  for (let i = 0; i < 2; i++) {
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await build('gz')).not.toContain('not saved')
    expect(dist()).toEqual(files)
  }
}

it(
  'a page added while an uncached step did the later one’s work is not left out of that one’s entry',
  async () => {
    const two = `${js(COMPILE)}, ${gz()}`
    await start(two)
    await build('gz')
    await change(js(`${COMPILE}; ${GZIP}`))
    await lib('z')
    await build('js')
    await change(two)
    await refusedOnce(1, [...both, 'z', 'z.gz'])
  },
  TIMEOUT,
)

it(
  'an ordinary change of the first step’s command leaves no doubt, nor a page it makes alone after',
  async () => {
    await start(`${js(COMPILE)}, ${gz()}`)
    await build('gz')
    await change(`${js(`${COMPILE}; true`)}, ${gz()}`)
    await lib('x', 'x1')
    expect(await build('gz')).not.toContain('not saved')
    for (const f of ['p', 'q']) {
      await lib(f)
      await build('js')
      await src('one', `with ${f}`)
      expect(await build('gz')).not.toContain('not saved')
    }
  },
  TIMEOUT,
)

it(
  'a hit of the last step leaves the pages of an uncached one, though it made them itself on another branch',
  async () => {
    const two = `${js(COMPILE)}, ${gz()}`
    await start(two)
    await build('gz')
    await change(one)
    await build('gz')
    await change(two)
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect(dist()).toEqual(both)
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'a page the last step added while it did both is in the entries (first step cached: %p)',
  async (cached) => {
    const two = `${js(COMPILE, cached)}, ${gz()}`
    await start(two)
    await build('gz')
    await change(one)
    await lib('z')
    await build('gz')
    await change(two)
    // Run without the first step, the later one tells nothing of whose the pages are.
    await build('gz', '--exclude-dependencies')
    await refusedOnce(cached ? 2 : 1, [...both, 'z', 'z.gz'])
    // The same with that branch laid by a hit, its entry older than this one's.
    await change(one)
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('gz')
    await change(two)
    await build('gz')
    expect(dist()).toEqual([...both, 'z', 'z.gz'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'another command of the last step alone is saved, laid by a hit or not (first step cached: %p)',
  async (cached) => {
    await start(`${js(COMPILE, cached)}, ${gz()}`)
    await build('gz')
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await build('gz')
    await change(`${js(COMPILE, cached)}, ${gz(`${GZIP}; true`)}`)
    await lib('x', 'x1')
    expect(await build('gz')).not.toContain('not saved')
    expect(dist()).toEqual(both)
  },
  TIMEOUT,
)

it(
  'steps whose commands both change and go back are saved, the later one writing into the first one’s pages',
  async () => {
    const banner =
      'for f in dist/?; do grep -q made $f || (cat $f; echo made) > .t; [ -e .t ] && mv .t $f; done; true'
    const compile =
      'mkdir -p dist; for f in lib/*; do [ dist/$(basename $f) -nt $f ] || cp $f dist/; done'
    const two = (more: string): string => `${js(compile + more, true)}, ${gz(banner + more)}`
    await start(two(''))
    await build('gz')
    for (const more of ['; :', '']) {
      await change(two(more))
      for (const text of [`x${more}1`, `x${more}2`]) {
        await lib('x', text)
        expect(await build('gz')).not.toContain('not saved')
      }
    }
  },
  TIMEOUT,
)

/** The last step ran here without `z`, whose pages a hit laid since. */
async function zByHit(two: string): Promise<void> {
  await start(two)
  await lib('z')
  await build('gz')
  await rm(path.join(app, 'lib/z'))
  await src('one', 'b1')
  await build('gz')
  await lib('z')
  await src('one', 'b0')
  expect(await build('gz')).toContain('2↓')
}

it(
  'pages a hit of the last step laid leave no doubt once its command changes',
  async () => {
    await zByHit(`${js(COMPILE, true)}, ${gz()}`)
    await change(`${js(COMPILE, true)}, ${gz(`${GZIP}; true`)}`)
    await lib('x', 'x1')
    expect(await build('gz')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a page only an entry of the last step names is in doubt where the first one did its work since',
  async () => {
    const two = `${js(COMPILE, true)}, ${gz()}`
    await zByHit(two)
    const clean = 'for f in dist/*.gz; do [ -e ${f%.gz} ] || rm -f $f; done'
    await change(js(`${COMPILE}; ${GZIP}; ${clean}`, true))
    for (const f of ['x', 'y']) await rm(path.join(app, 'lib', f))
    await build('js')
    await change(two)
    await refusedOnce(2, ['z', 'z.gz'])
  },
  TIMEOUT,
)

it(
  'a page the first step made for a while goes with its source at a hit of the last one',
  async () => {
    const later = gz().replace("['src/**']", "['src/**', 'lib/**']")
    const two = `${js(COMPILE)}, ${later}`
    await start(two)
    await rm(path.join(app, 'lib/x'))
    await build('gz')
    await lib('x')
    await build('gz')
    await change(js(`${COMPILE}; ${GZIP}`))
    await lib('x', 'x1')
    await build('js')
    await change(two)
    await build('gz')
    await rm(path.join(app, 'lib/x'))
    expect(await build('gz')).toContain('1↓')
    expect(dist()).toEqual(['y', 'y.gz'])
  },
  TIMEOUT,
)

it.each([true, false])(
  'after hits only, a written page and then a new command leave no doubt (first step cached: %p)',
  async (cached) => {
    await start(`${js(COMPILE, cached)}, ${gz()}`)
    await build('gz')
    await rm(path.join(app, 'dist'), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await build('gz')
    await lib('x', 'x1')
    await src('one', 'b1')
    expect(await build('gz')).not.toContain('not saved')
    await change(`${js(COMPILE, cached)}, ${gz(`${GZIP}; true`)}`)
    await lib('x', 'x2')
    expect(await build('gz')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a page of the last step the first one wrote again as both is not left out of its entry',
  async () => {
    const two = `${js(COMPILE)}, ${gz()}`
    await start(two)
    await build('gz')
    await change(js(`${COMPILE}; ${GZIP}`))
    await lib('x', 'x1')
    await build('js')
    await change(two)
    await src('one', 'b1')
    await refusedOnce(1, both)
  },
  TIMEOUT,
)
