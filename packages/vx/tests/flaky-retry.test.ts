// A task known to be flaky gets one more attempt with no `retries` set:
// the run history proved its key nondeterministic (it failed and passed on
// the same inputs). A task with no such record, an explicit `retries: 0`
// and a timeout never get one (declared `retries` retry a timeout too, schema.md).

import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const TIMEOUT = 60_000

// Fails once per `once` file outside its inputs: the key never moves.
const flip = (name: string, exec: string, fail = 'exit 1'): string => `
  export default {
    tasks: {
      test: {
        exec: { command: 'if test -f ../../once-${name}; then rm ../../once-${name}; ${fail}; fi'${exec} },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      },
    },
  }
`

describe('a known-flaky task is retried once', () => {
  let root: string
  const once = (p: string) => writeFile(path.join(root, `once-${p}`), '')
  beforeAll(async () => {
    root = await makeWorkspace({ prefix: 'vx-flaky-retry-' })
    await addProject(root, 'twice', {
      config: `export default { tasks: { test: {
        exec: { command: 'echo said-before-exit; exit 2', retries: 1 },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      } } }`,
      files: { 'src/input.txt': 'v1\n' },
    })
    for (const p of ['app', 'fresh', 'off', 'slow'])
      await addProject(root, p, {
        config:
          p === 'slow'
            ? flip(p, ", timeout: '1s'", 'sleep 5')
            : flip(p, p === 'off' ? ', retries: 0' : ''),
        files: { 'src/input.txt': 'v1\n' },
      })
  }, TIMEOUT)
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'with no record, a failure is final; once the key recovered, a failure gets a second attempt',
    async () => {
      // Control: no history, so no retry.
      await once('fresh')
      const fresh = await vx(root, ['run', 'test', '--filter', 'fresh'])
      expect(fresh.code).toBe(1)
      expect(fresh.text).not.toContain('retrying')
      expect(fresh.text).not.toContain('attempts')

      // One failure after a pass is final too: it may be a break.
      const forced = ['run', 'test', '--filter', 'app', '--force']
      expect((await vx(root, forced)).code).toBe(0)
      await once('app')
      const broke = await vx(root, forced)
      expect(broke.code).toBe(1)
      expect(broke.text).not.toContain('retrying')
      expect((await vx(root, forced)).code).toBe(0)
      // The same key failing again after that pass is the flake itself: retried.
      await once('app')
      const flake = await vx(root, ['run', 'test', '--filter', 'app', '--force'])
      expect(flake.code).toBe(0)
      expect(flake.text).toContain('app#test flaky - failed 1× before · 2 attempts')
      // Its log keeps the failed attempt, then the pass.
      const log = await vx(root, ['last', '--log', 'app#test'])
      expect(log.text).toContain('── attempt 1 of 2 · exit 1 ──')
      expect(log.text).toContain('── attempt 2 of 2 · passed ──')

      // Known flaky now: a failure on a NEW key is retried too.
      await writeFile(path.join(root, 'packages', 'app', 'src', 'input.txt'), 'v2\n')
      await once('app')
      const next = await vx(root, ['run', 'test', '--filter', 'app'])
      expect(next.code).toBe(0)
      expect(next.text).toContain('app#test flaky - 2 attempts')
    },
    TIMEOUT,
  )

  it(
    'an explicit retries: 0 wins over the record',
    async () => {
      expect((await vx(root, ['run', 'test', '--filter', 'off'])).code).toBe(0)
      await once('off')
      const r = await vx(root, ['run', 'test', '--filter', 'off', '--force'])
      expect(r.code).toBe(1)
      expect(r.text).not.toContain('retrying')
      expect(r.text).not.toContain('attempts')
    },
    TIMEOUT,
  )

  it(
    'a timeout earns no flaky retry (a declared retries still retries one)',
    async () => {
      expect((await vx(root, ['run', 'test', '--filter', 'slow'])).code).toBe(0)
      await once('slow')
      const r = await vx(root, ['run', 'test', '--filter', 'slow', '--force'])
      expect(r.code).toBe(1)
      expect(r.text).not.toContain('retrying')
      expect(r.text).not.toContain('attempts')
    },
    TIMEOUT,
  )

  it(
    "a task that failed every attempt keeps each attempt's output",
    async () => {
      const r = await vx(root, ['run', 'test', '--filter', 'twice'])
      expect(r.code).toBe(1)
      const log = await vx(root, ['last', '--log', 'twice#test'])
      expect(log.text).toContain(
        '── attempt 1 of 2 · exit 2 ──\nsaid-before-exit\n── attempt 2 of 2 · exit 2 ──\nsaid-before-exit',
      )
    },
    TIMEOUT,
  )
})

describe('a retried task that is no flake', () => {
  let root: string
  beforeAll(async () => {
    root = await makeWorkspace({ prefix: 'vx-retried-uncached-' })
    // No `cache: true`, so no key can prove a flake; its retry still ran.
    await addProject(root, 'app', {
      config: `export default { tasks: { test: {
        exec: { command: 'if test -f ../../once; then rm ../../once; exit 1; fi; echo passing-output', retries: 1 },
      } } }`,
    })
  }, TIMEOUT)
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'says its attempts on its row, as `vx last` does',
    async () => {
      await writeFile(path.join(root, 'once'), '')
      const r = await vx(root, ['run', 'test', '--filter', 'app'])
      expect(r.code).toBe(0)
      expect(r.text).toContain('app#test 2 attempts')
      expect(r.text).not.toContain('flaky')
      // Its log ends on the pass, and says no entry kept what the pass
      // printed: a bare `passed` heading read as a pass that printed nothing.
      expect((await vx(root, ['last', '--log', 'app#test'])).text).toEndWith(
        '── attempt 1 of 2 · exit 1 ──\n── attempt 2 of 2 · passed, output not kept ──\n',
      )
      expect((await vx(root, ['run', 'test', '--filter', 'app'])).text).not.toContain('attempts')
    },
    TIMEOUT,
  )
})
