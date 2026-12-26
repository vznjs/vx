// Steps that fill one `dist`, where one was split in two or vx forgot: what is built on it.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { app, dist, removeEach, root, setUp, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

const COMPILE =
  'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done; for f in dist/?; do [ -e lib/$(basename $f) ] || rm -f $f; done'
const GZIP = 'for f in dist/?; do [ $f.gz -nt $f ] || cat $f src/one > $f.gz; done'
const js = (command: string): string => `js: { exec: { command: '${command}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false } }`
const gz = `gz: { dependsOn: ['js'], exec: { command: '${GZIP}' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`

async function start(tasks: string): Promise<void> {
  await setUp(tasks)
  await mkdir(path.join(app, 'lib'))
  for (const f of ['x', 'y']) await writeFile(path.join(app, 'lib', f), `${f}0\n`)
  await src('one', 'b0')
}
async function build(task: string): Promise<string> {
  const r = await vx(root, ['run', `packages/app#${task}`])
  expect(r.code, r.text).toBe(0)
  return r.text
}

it(
  'what is built on pages nothing tells the maker of is not saved',
  async () => {
    await start(`{ ${js(COMPILE)}, ${gz}, use: { dependsOn: ['gz'], exec: { command: 'mkdir -p out; ls dist > out/all' },
      inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true } }`)
    await build('use')
    await rm(path.join(root, '.vx/cache'), { recursive: true })
    await rm(path.join(app, 'lib/y'))
    expect(await build('use')).toContain('2 not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    await build('use')
    expect(dist()).toEqual(['x', 'x.gz'])
    expect(await readFile(path.join(app, 'out/all'), 'utf8')).toBe('x\nx.gz\n')
  },
  TIMEOUT,
)

it(
  'an uncached step made two before a third: an old page is not saved as the third’s or the second’s',
  async () => {
    const last = (
      on: string,
    ): string => `last: { dependsOn: ['${on}'], exec: { command: 'cat src/two > dist/index' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
    const one = `{ ${js(`${COMPILE}; ${GZIP}`)}, ${last('js')} }`
    await start(one)
    await build('last')
    await build('last')
    const config = path.join(app, 'vx.config.mjs')
    const was = await readFile(config, 'utf8')
    await writeFile(
      config,
      was.replace(one, () => `{ ${js(COMPILE)}, ${gz}, ${last('gz')} }`),
    )
    expect((await vx(root, ['lock'])).code).toBe(0)
    await rm(path.join(app, 'lib/y'))
    expect(await build('last')).toContain('2 not saved')
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 2; i++) {
      expect(await build('last')).not.toContain('not saved')
      expect(dist()).toEqual(['index', 'x', 'x.gz'])
    }
  },
  TIMEOUT,
)
