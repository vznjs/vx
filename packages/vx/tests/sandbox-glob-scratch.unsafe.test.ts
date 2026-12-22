// A write grant by pattern whose folder does not exist yet has no folder to
// mount: the write lands in the sandbox's own scratch and goes with it.
// Outside the project that was dropped at the wall, so on a clean checkout
// the file was lost under a green run.

import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { initSandbox, resetSandbox } from '@vzn/vx-sandbox/testing'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  expectOk,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available =
  process.platform === 'linux' && (await sandboxAvailable('sandbox-glob-scratch.unsafe.test.ts'))

describe.skipIf(!available)('a write through a pattern in a folder not made yet', () => {
  let fixture: Fixture
  beforeEach(async () => {
    fixture = await makeWorkspace()
    await initSandbox()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })
  afterAll(resetSandbox)

  const reports = (grant: string, command: string) =>
    addProject(fixture.root, 'a', {
      files: { 'src/x.txt': 'hi' },
      config: `export default { tasks: { report: { exec: {
        command: ${JSON.stringify(command)},
        sandbox: { allow: { read: ['.'], write: ['${grant}'] } },
      } } } }`,
    })
  const go = () => run({ cwd: fixture.root, tasks: ['report'], log: collectingLogger(fixture) })
  const write = 'mkdir -p ../../out && echo {} > ../../out/a.json'

  it(
    'fails the task, naming the file it lost',
    async () => {
      await reports('../../out/*.json', write)
      const r = await go()
      expect(r.ok).toBe(false)
      const lines = r.outcomes[0]!.sandbox!.lines ?? []
      expect(lines.filter((l) => l.includes("a write into the sandbox's scratch"))).toHaveLength(1)
    },
    TIMEOUT,
  )

  it(
    'passes with the folder granted, or when the file is gone again',
    async () => {
      await reports('../../out/', write)
      expectOk(await go(), fixture)
      const file = path.join(fixture.root, 'out', 'a.json')
      expect(existsSync(file)).toBe(true)
      await rm(path.join(fixture.root, 'out'), { recursive: true })
      await reports('../../out/*.json', `${write} && rm ../../out/a.json`)
      expectOk(await go(), fixture)
    },
    TIMEOUT,
  )
})
