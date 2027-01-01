// A workspace whose package compiles `lib` into one `dist`, and the runs of it.
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'bun:test'
import { app, root, setUp, src } from './kept-shared-dist.js'
import { vx } from './vx.js'

export const lib = (name: string, text = `${name}0`): Promise<void> =>
  writeFile(path.join(app, 'lib', name), `${text}\n`)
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
