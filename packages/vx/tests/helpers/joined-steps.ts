// Two steps that fill one `dist`, as two and as one, and the runs of them.
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'bun:test'
import { app, root, setUp, src } from './kept-shared-dist.js'
import { vx } from './vx.js'

export const COMPILE =
  'mkdir -p dist; for f in lib/*; do cmp -s $f dist/$(basename $f) || cp $f dist/; done; for f in dist/?; do [ -e lib/$(basename $f) ] || rm -f $f; done'
export const GZIP =
  'for f in dist/?; do (echo gz; cat $f) > .t; cmp -s .t $f.gz || cp .t $f.gz; done; rm -f .t'
export const js = (
  command: string,
  cached = false,
): string => `js: { exec: { command: '${command}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: ${cached} }`
export const gz = (
  command = GZIP,
): string => `gz: { dependsOn: ['js'], exec: { command: '${command}' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`
/** Both as one step, named as the later one. */
export const one = `gz: { exec: { command: '${COMPILE}; ${GZIP}' },
  inputs: { files: ['lib/**', 'src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
export const both = ['x', 'x.gz', 'y', 'y.gz']

export const lib = (name: string, text = `${name}0`): Promise<void> =>
  writeFile(path.join(app, 'lib', name), `${text}\n`)
/** `src/<name>` taken out of the first step's hands: no key tells of a new one before that step runs. */
export const madeByFirst = (tasks: string, name: string): string =>
  tasks
    .replaceAll(`src/${name}`, `out/${name}`)
    .replace(`'out/${name}'`, '')
    .replace("js: { exec: { command: '", `$&mkdir -p out; cp src/${name} out/; `)
    .replace("files: ['lib/**'", `files: ['src/${name}', 'lib/**'`)
    .replace("files: ['dist/**'", "files: ['out/**', 'dist/**'")
export async function start(tasks: string): Promise<void> {
  await setUp(`{ ${tasks} }`)
  await mkdir(path.join(app, 'lib'))
  for (const f of ['x', 'y']) await lib(f)
  await src('one', 'b0')
}
export async function change(tasks: string): Promise<void> {
  await writeFile(path.join(app, 'vx.config.mjs'), `export default { tasks: { ${tasks} } }\n`)
  expect((await vx(root, ['lock'])).code).toBe(0)
}
export async function build(task: string, ...flags: string[]): Promise<string> {
  const r = await vx(root, ['run', `packages/app#${task}`, ...flags])
  expect(r.code, r.text).toBe(0)
  return r.text
}
