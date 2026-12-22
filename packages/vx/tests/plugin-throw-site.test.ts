// A plugin's bug (a TypeError) names the file and line it came from, whatever
// stage threw: `undefined is not an object` alone sent its author searching.
// An error thrown on purpose says what it means and gets no place.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

let root: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-plugin-throw-site-' })
  await addProject(root, 'a', {
    config: `export default { tasks: { t: { exec: { command: 'true' } } } }`,
  })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** What a run says of `org/p` when `stage` runs `body`. */
async function said(stage: string, body: string): Promise<string> {
  await Bun.write(path.join(root, 'boom.mjs'), `export const boom = (o) => {\n  ${body}\n}\n`)
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [pluginSource('org/p', `{ ${stage}() { boom() } }`)],
      `import { boom } from ${JSON.stringify(path.join(root, 'boom.mjs'))}\n`,
    ),
  )
  const lines: string[] = []
  const log = {
    status: (l: string) => void lines.push(l),
    warn: (l: string) => void lines.push(l),
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
  }
  try {
    await run({ cwd: root, tasks: ['t'], log, handleSignals: false })
  } catch (err) {
    lines.push((err as Error).message)
  }
  return lines.filter((l) => l.includes("'org/p'")).join('\n')
}

for (const stage of ['project', 'setup', 'admit', 'teardown', 'telemetry'])
  it(`${stage}: a bug names its file and line`, async () => {
    expect(await said(stage, 'o.x.y')).toMatch(/\(at \S*boom\.mjs:2(:\d+)?\)/)
  })

it('an error thrown on purpose is said as written', async () => {
  expect(await said('setup', "throw new Error('set TOKEN')")).toBe(
    "plugin 'org/p' failed in setup: set TOKEN",
  )
})
