// `[a, , b]`, left by a deleted line: the array checks step over a hole and
// the code past them read it, so vx died of a TypeError with its own stack.
import { afterEach, expect, it } from 'bun:test'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { BIN, vxSync } from './helpers/vx.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { noticed } from './helpers/notice.js'

let root: string
afterEach(() => rm(root, { recursive: true, force: true }))

it('a hole in a workspace list is refused where it stands; in plugins it is skipped', async () => {
  root = await makeWorkspace({ prefix: 'vx-holes-' })
  await addProject(root, 'a', {
    config: `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
  })
  const lock = async (fields: string) => {
    await Bun.write(path.join(root, '.vx/workspace.mjs'), `export default {\n  ${fields},\n}\n`)
    const r = vxSync(root, ['lock'], { bin: BIN })
    return { code: r.code, err: r.err === '' ? '' : noticed(r.err) }
  }
  for (const [fields, at] of [
    [
      `pipelines: { q: { tasks: ['build', , 'b'] } }`,
      '`pipelines.q.tasks[1]` is empty: remove the comma that leaves it out',
    ],
    [
      `pipelines: { q: { tasks: ['build'], filter: ['a', , 'b'] } }`,
      '`pipelines.q.filter[1]` is empty',
    ],
    [
      `run: { rules: { dependencies: [{ from: 'a', deny: ['b', , 'c'] }] } }`,
      '`run.rules.dependencies[0].deny[1]` is empty',
    ],
  ] as const) {
    const r = await lock(fields)
    expect(r.code).toBe(1)
    expect(r.err).toContain(at)
    expect(r.err).toContain('.vx/workspace.mjs:2:')
  }
  expect(await lock('plugins: [null, , false]')).toEqual({ code: 0, err: '' })
})
