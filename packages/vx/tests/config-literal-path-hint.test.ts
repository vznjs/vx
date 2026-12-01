// A config under a path holding `?` or `\` that imports `../x.ts` failed with
// "ENOENT reading" the path cut at the `?`, or "cannot find '../x.ts'" for a
// file that is there: Bun resolves imports from such a directory wrongly.
// The refusal names the path as the cause.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { loadProjectConfig } from '../src/workspace/project-loader.js'

let dir: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-literal-hint-')))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function refusal(holder: string): Promise<string> {
  const root = path.join(dir, holder)
  await mkdir(path.join(root, 'app'), { recursive: true })
  await writeFile(path.join(root, 'shared.ts'), `export const command = 'tsc'\n`)
  const file = path.join(root, 'app', 'vx.config.ts')
  await writeFile(
    file,
    `import { command } from '../shared.ts'\nexport default { tasks: { build: { exec: { command } } } }\n`,
  )
  return loadProjectConfig(file).then(
    (c) => `loaded ${c.tasks?.build?.exec?.command}`,
    (err: Error) => err.message,
  )
}

it('a config under a path with a question mark names it on a failed import', async () => {
  expect(await refusal('w?x')).toContain(
    'its path holds a question mark, under which Bun cannot resolve every import; move the workspace to a path without one',
  )
})

it('a config under a path with a backslash names it on a failed import', async () => {
  expect(await refusal('w\\x')).toContain('its path holds a backslash')
})

it('CONTROL: the same config under a plain path loads', async () => {
  expect(await refusal('wx')).toBe('loaded tsc')
})
