// Local flaky-task detection, end to end through the real CLI: a task that
// passes and then fails on the SAME cache key is named on its row and
// listed by `vx info` — from the run history alone,
// no service. The controls are the things that look like a flake and are
// not: a first pass after failures (a recovery), a hit (nothing executed)
// and a failure on a changed key (a break).

import { chmod, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { lastRun } from './helpers/last-run.js'
import { vx } from './helpers/vx.js'

const TIMEOUT = 60_000

// Green only when a file OUTSIDE the task's inputs exists: the key never
// moves, the outcome does.
const APP_CONFIG = `
  export default {
    tasks: {
      test: {
        exec: { command: 'test -f ../../green' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      },
    },
  }
`

// The retries fixture from retries.test.ts: the first attempt plants a
// flag and fails, the retry sees it and passes.
const BREAK_CONFIG = `
  export default {
    tasks: {
      build: {
        exec: { command: 'exit 3', retries: 2 },
        inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
      },
    },
  }
`

const RETRY_CONFIG = `
  export default {
    tasks: {
      build: {
        exec: {
          command: 'if test -f flag.txt; then echo winning; else touch flag.txt; exit 1; fi',
          retries: 1,
        },
        inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
      },
    },
  }
`

const lastLine = (text: string): string => text.trimEnd().split('\n').at(-1)!

describe('flaky-task detection (e2e)', () => {
  let root: string
  beforeAll(async () => {
    root = await makeWorkspace({ prefix: 'vx-flaky-' })
    await addProject(root, 'app', { config: APP_CONFIG, files: { 'src/input.txt': 'v1\n' } })
  }, TIMEOUT)
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'a failure, a pass and a failure on the same key: its row and vx info say so',
    async () => {
      const red = await vx(root, ['run', 'test', '--all'])
      expect(red.code).toBe(1)
      // The first failure on a key is a break until the key passes.
      expect(red.text).not.toContain('flaky -')
      const redRows = lastRun(root)

      // Control: a first pass after only failures is a recovery, not a flake.
      await writeFile(path.join(root, 'green'), '')
      const green = await vx(root, ['run', 'test', '--all'])
      expect(green.code).toBe(0)
      expect(green.text).not.toContain('flaky -')
      const greenRows = lastRun(root)

      // `--force`: the pass was cached, and a hit executes nothing.
      await unlink(path.join(root, 'green'))
      const relapse = await vx(root, ['run', 'test', '--all', '--force'])
      expect(relapse.code).toBe(1)
      expect(relapse.text).toContain('app#test flaky - passed 1× before')
      // Nothing prints below the footer: its time row is the last word.
      expect(lastLine(relapse.text)).toMatch(/^ {2}time {6}/)
      const relapseRows = lastRun(root)
      expect(relapseRows[0]!.id).toBe('app#test')
      // Same key every time: the claim is "same inputs", so prove it.
      expect(relapseRows[0]!.hash).toBe(redRows[0]!.hash)
      expect(greenRows[0]!.hash).toBe(redRows[0]!.hash)

      // Once relapsed, a pass on the key is named too.
      await writeFile(path.join(root, 'green'), '')
      const again = await vx(root, ['run', 'test', '--all', '--force'])
      expect(again.code).toBe(0)
      expect(again.text).toContain('app#test flaky - failed 2× before')

      // Control: a hit executed nothing, so it proves nothing.
      const hit = await vx(root, ['run', 'test', '--all'])
      expect(hit.code).toBe(0)
      expect(hit.text).not.toContain('flaky -')

      // Control: a failure on a CHANGED key is a break, not a flake.
      await unlink(path.join(root, 'green'))
      await writeFile(path.join(root, 'packages', 'app', 'src', 'input.txt'), 'v2\n')
      const broken = await vx(root, ['run', 'test', '--all'])
      expect(broken.code).toBe(1)
      expect(broken.text).not.toContain('flaky -')
      const brokenRows = lastRun(root)
      expect(brokenRows[0]!.hash).not.toBe(redRows[0]!.hash)

      // The doctor's standing list: one task, one flaky key, the counts.
      // The hit above replayed a pass already on record, so it adds none.
      const info = await vx(root, ['info'])
      expect(info.code).toBe(0)
      expect(info.text).toMatch(
        /^  flaky tasks +1 — app#test \(2 of 4 runs failed on unchanged inputs\)$/m,
      )
      const json = JSON.parse((await vx(root, ['info', '--format', 'json'])).text)
      expect(json.flakyTasks).toEqual([
        { taskId: 'app#test', project: 'app', task: 'test', keys: 1, passes: 2, failures: 2 },
      ])
    },
    TIMEOUT,
  )

  it(
    'a within-run retry is named as such, with no history needed',
    async () => {
      await addProject(root, 'retry', RETRY_CONFIG)
      const r = await vx(root, ['run', 'build', '--filter', 'retry'])
      expect(r.code).toBe(0)
      expect(r.text).toContain('retry#build flaky - 2 attempts')
      expect(lastLine(r.text)).toMatch(/^ {2}time {6}/)
      // The doctor's list said `none` over it: a retry's pass is one
      // success row with attempts 2, and no key held a failed row.
      const info = await vx(root, ['info'])
      expect(info.text).toMatch(
        /^  flaky tasks .*\bretry#build \(1 of 2 runs failed( on unchanged inputs)?\)/m,
      )
    },
    TIMEOUT,
  )

  // Every attempt failing on a key that never passed is a break: its row
  // said "flaky - 3 attempts", and a CI summary with it, where `vx info`
  // listed nothing (2026-10-23).
  it(
    'a retry that never passes is a break, not a flake',
    async () => {
      await addProject(root, 'broken', BREAK_CONFIG)
      const r = await vx(root, ['run', 'build', '--filter', 'broken'])
      expect(r.code).toBe(1)
      expect(r.text).toContain('broken#build')
      expect(r.text).not.toContain('flaky')
      expect((await vx(root, ['info'])).text).not.toContain('broken#build')
    },
    TIMEOUT,
  )
})

// A task with no cache block keys on its inputs alone: a run's row never
// calls it flaky, and the doctor's list did for thirty days.
describe('a task with no cache block', () => {
  it(
    'is not on the flaky list after a pass and a failure',
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-flaky-uncached-' })
      try {
        await addProject(root, 'app', {
          config: `export default { tasks: { check: { exec: { command: 'test -f ../../green' }, inputs: { files: [] } } } }`,
        })
        await writeFile(path.join(root, 'green'), '')
        expect((await vx(root, ['run', 'check', '--all'])).code).toBe(0)
        const greenHash = lastRun(root)[0]!.hash
        await unlink(path.join(root, 'green'))
        expect((await vx(root, ['run', 'check', '--all'])).code).toBe(1)
        // The positive first: one key, a pass then a failure.
        expect(lastRun(root)[0]!.hash).toBe(greenHash)
        const json = JSON.parse((await vx(root, ['info', '--format', 'json'])).text)
        expect(json.flakyTasks).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// The key says what the command ran on, so a run whose command never ran, or
// ran on other bytes, says nothing of it: a machine with a tool missing put
// each task on the flaky list, and later gave its real failures a retry.
describe('a failure that is not the task of its key', () => {
  const forced = async (root: string): Promise<{ code: number | null; text: string }> =>
    vx(root, ['run', 'check', '--all', '--force'])
  const flaky = async (root: string): Promise<string[]> =>
    (
      JSON.parse((await vx(root, ['info', '--format', 'json'])).text) as {
        flakyTasks: { taskId: string }[]
      }
    ).flakyTasks.map((f) => f.taskId)

  it(
    'a program that went missing is no flake, and one that exits 127 itself is',
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-missing-tool-' })
      try {
        const dir = await addProject(root, 'app', {
          config: `export default { tasks: { check: { exec: { command: 'mytool' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
          files: {
            'src/a.txt': '1\n',
            'node_modules/.bin/mytool': '#!/bin/sh\ntest ! -e ../../red || exit 127\n',
          },
        })
        const tool = path.join(dir, 'node_modules', '.bin', 'mytool')
        await chmod(tool, 0o755)
        expect((await forced(root)).code).toBe(0)
        await rename(tool, `${tool}.off`)
        const missing = await forced(root)
        expect(missing.code).toBe(1)
        expect(missing.text).not.toContain('flaky')
        await rename(`${tool}.off`, tool)
        const back = await forced(root)
        expect([back.code, back.text.includes('flaky')]).toEqual([0, false])
        expect(await flaky(root)).toEqual([])
        // CONTROL: the program is there and exits 127 itself, twice.
        await writeFile(path.join(root, 'red'), '')
        expect((await forced(root)).text).not.toContain('flaky')
        await unlink(path.join(root, 'red'))
        expect((await forced(root)).code).toBe(0)
        await writeFile(path.join(root, 'red'), '')
        expect((await forced(root)).text).toContain('flaky - passed')
        expect(await flaky(root)).toEqual(['app#check'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a run an input moved under is no flake',
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-moved-' })
      try {
        await addProject(root, 'app', {
          config: `export default { tasks: { check: { exec: { command: 'test ! -e ../../move || echo 2 >> src/a.txt' }, inputs: { files: ['src/**'], stability: { severity: 'error' } }, outputs: { files: [] }, cache: true } } }`,
          files: { 'src/a.txt': '1\n' },
        })
        expect((await forced(root)).code).toBe(0)
        await writeFile(path.join(root, 'move'), '')
        const moved = await forced(root)
        expect(moved.code).toBe(1)
        expect(moved.text).toContain('changed during the run')
        expect(moved.text).not.toContain('flaky')
        expect(await flaky(root)).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})
