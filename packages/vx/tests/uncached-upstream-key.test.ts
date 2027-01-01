// A task with no `cache` block derives a key from its `inputs` for its
// dependents to fold, and an input of `**` folds every file in its
// project — its own outputs included, since it declared none. So when it writes a file git
// does not ignore, its key moves after its first run and a cached
// dependent misses once more; ignored outputs keep the key still. Found
// on a first-run walk (2026-09-15): the migrated build had no block yet,
// and its cached dependent missed twice before it hit. Its command rewrites
// that file with the same bytes on every run: only `strategy: 'mutable'`
// lets a dependant judge that write by its bytes (an edit put back while
// it ran reads the same, and was saved stale under the default).

import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const TIMEOUT = 30_000

const lib = (stability: string) => `
  export default {
    tasks: {
      build: { exec: { command: 'echo lib > dist.txt' }, inputs: { files: ['**']${stability} } },
    },
  }
`
const MUTABLE = `, stability: { strategy: 'mutable' }`
const WEB = `
  export default {
    tasks: {
      build: {
        exec: { command: 'cat ../lib/dist.txt > out.txt' },
        dependsOn: ['^build'],
        inputs: { files: ['package.json'] }, outputs: { files: ['out.txt'] }, cache: true,
      },
    },
  }
`

async function fixture(ignoreOutput: boolean, stability = MUTABLE): Promise<string> {
  const root = await makeWorkspace({ prefix: 'vx-uncached-upstream-', edges: { web: ['lib'] } })
  await addProject(root, 'lib', lib(stability))
  await addProject(root, 'web', WEB)
  if (ignoreOutput) await writeFile(path.join(root, '.gitignore'), 'packages/lib/dist.txt\n')
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  return root
}

/** `vx why`'s this-run line for the task's latest run. */
async function thisRun(root: string, task: string): Promise<string> {
  const r = await vx(root, ['why', task])
  expect(r.code).toBe(0)
  return r.out.split('\n').find((l) => l.startsWith('  this run')) ?? ''
}

async function upstreamKeyMoved(root: string): Promise<boolean> {
  const r = await vx(root, ['why', 'lib#build', '--format', 'json'])
  expect(r.code).toBe(0)
  return (JSON.parse(r.out) as { why: { hashChanged: boolean } }).why.hashChanged
}

describe('an uncached upstream that writes an un-ignored file', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'moves its own key after its first run, so a cached dependent misses once more, then hits',
    async () => {
      root = await fixture(false)
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await thisRun(root, 'web#build')).toContain('· success · executed')

      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await upstreamKeyMoved(root)).toBe(true)
      expect(await thisRun(root, 'web#build')).toContain('· success · executed')
      // The first run saved nothing: it read a file the upstream's key never
      // folded, and its why says so.
      const why = await vx(root, ['why', 'web#build'])
      // The previous row reads as this run's does: it ran too.
      expect(why.out.split('\n').find((l) => l.startsWith('  previous'))).toContain(
        '· success · executed',
      )
      expect(why.out).toMatch(/packages\/lib\/dist\.txt`, an input of lib#build, changed/)

      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await upstreamKeyMoved(root)).toBe(false)
      expect(await thisRun(root, 'web#build')).toContain('· cache-hit ·')
    },
    TIMEOUT,
  )

  it(
    "under the default 'immutable' its own rewrite counts: the dependent never saves, and is told why",
    async () => {
      root = await fixture(false, '')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      const r = await vx(root, ['run', 'build', '--all'])
      expect(r.code).toBe(0)
      expect(r.out + r.err).toContain(
        "if lib#build writes it itself, declare it in its outputs, or set its inputs.stability: { strategy: 'mutable' } when it rewrites the same bytes",
      )
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await thisRun(root, 'web#build')).toContain('· success · executed')
    },
    TIMEOUT,
  )

  it(
    'control: the same output git-ignored keeps the upstream key still and the dependent hits on the second run',
    async () => {
      root = await fixture(true)
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await upstreamKeyMoved(root)).toBe(false)
      expect(await thisRun(root, 'web#build')).toContain('· cache-hit ·')
    },
    TIMEOUT,
  )
})
