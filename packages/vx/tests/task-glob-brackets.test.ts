// A task glob is a standard glob (2026-10-18): `[ab]` is a character
// class, and a route directory named `[id]` (Next.js, SvelteKit, Astro) is
// spelled `app/\[id\]`. The escaped route must key and restore exactly the
// route: read as the class, it matched `app/i/…` and never the route, so an
// edit replayed the old output as a green hit and an output declared under
// it cleaned an unrelated `app/i/page.js`.

import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { declaresInput } from '../src/cache/index.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const workspaceGlobsMatch = (globs: string[], rel: string): boolean =>
  declaresInput({ inputs: { files: [], workspaceFiles: globs } }, null, rel)
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function project(
  task: { command: string; inputs: string[]; outputs: string[]; workspaceInputs?: string[] },
  files: Record<string, string>,
): Promise<{ dir: string; statuses: () => Promise<string[]> }> {
  root = await makeWorkspace({ prefix: 'vx-brackets-' })
  const inputs = {
    files: task.inputs,
    ...(task.workspaceInputs ? { workspaceFiles: task.workspaceInputs } : {}),
  }
  const dir = await addProject(root, 'p', {
    config: `
      export default {
        tasks: {
          build: {
            exec: { command: ${JSON.stringify(task.command)} },
            inputs: ${JSON.stringify(inputs)},
            outputs: { files: ${JSON.stringify(task.outputs)} },
            cache: true,
          },
        },
      }
    `,
    files,
  })
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  const ws = root
  const statuses = async (): Promise<string[]> =>
    (await run({ cwd: ws, tasks: ['build'], log: quiet })).outcomes.map((o) => o.status)
  return { dir, statuses }
}

const glob = (p: string): string => p.replace(/[[\]]/g, '\\$&')

describe('a bracket is a character class in a task glob', () => {
  // With a directory named `[ab]` beside them, `vx lock` refuses the glob
  // (lock-bracket-literal.test.ts).
  it('app/[ab]/*.js keys app/a and app/b', async () => {
    const { dir, statuses } = await project(
      { command: 'echo ok > out.txt', inputs: ['app/[ab]/*.js'], outputs: ['out.txt'] },
      { 'app/a/x.js': 'a', 'app/b/x.js': 'b', 'app/c/x.js': 'c' },
    )
    expect(await statuses()).toEqual(['success'])
    await writeFile(path.join(dir, 'app/c/x.js'), 'c2')
    expect(await statuses()).toEqual(['cache-hit'])
    await writeFile(path.join(dir, 'app/b/x.js'), 'b2')
    expect(await statuses()).toEqual(['success'])
  }, 30_000)
})

{
  describe(`a route directory in a task glob, escaped (${glob('app/[id]')})`, () => {
    it('an input under it keys the task: an edit reruns, never replays', async () => {
      const { dir, statuses } = await project(
        {
          command: 'cat "app/[id]/page.js" > out.txt',
          inputs: [glob('app/[id]/**')],
          outputs: ['out.txt'],
        },
        { 'app/[id]/page.js': 'v1' },
      )
      expect(await statuses()).toEqual(['success'])
      await writeFile(path.join(dir, 'app/[id]/page.js'), 'v2')
      expect(await statuses()).toEqual(['success'])
      expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe('v2')
    }, 30_000)

    it('an output under it is saved and restored, and a sibling the class matched survives', async () => {
      const { dir, statuses } = await project(
        {
          command: 'mkdir -p "app/[id]" && cat src/in.txt > "app/[id]/page.js"',
          inputs: ['src/**'],
          outputs: [glob('app/[id]/page.js')],
        },
        { 'src/in.txt': 'v1', 'app/i/page.js': 'SIBLING' },
      )
      expect(await statuses()).toEqual(['success'])
      expect(await readFile(path.join(dir, 'app/i/page.js'), 'utf8')).toBe('SIBLING')
      await rm(path.join(dir, 'app/[id]/page.js'))
      expect(await statuses()).toEqual(['cache-hit'])
      expect(await readFile(path.join(dir, 'app/[id]/page.js'), 'utf8')).toBe('v1')
      expect(await readFile(path.join(dir, 'app/i/page.js'), 'utf8')).toBe('SIBLING')
    }, 30_000)

    it('with a real wildcard beside it, folds the route and not the class sibling', async () => {
      const { dir, statuses } = await project(
        {
          command: 'cat app/*/x.js > out.txt',
          inputs: [glob('app/[id]/*.js')],
          outputs: ['out.txt'],
        },
        { 'app/[id]/x.js': 'route', 'app/i/x.js': 'sibling' },
      )
      expect(await statuses()).toEqual(['success'])
      await writeFile(path.join(dir, 'app/i/x.js'), 'sibling2')
      expect(await statuses()).toEqual(['cache-hit'])
      await writeFile(path.join(dir, 'app/[id]/x.js'), 'route2')
      expect(await statuses()).toEqual(['success'])
    }, 30_000)

    it('a workspaceFiles input under it keys the task', async () => {
      const { dir, statuses } = await project(
        {
          command: 'echo ok > out.txt',
          inputs: ['src/**'],
          outputs: ['out.txt'],
          workspaceInputs: [glob('packages/p/app/[id]/**')],
        },
        { 'src/in.txt': 'v1', 'app/[id]/page.js': 'v1' },
      )
      expect(await statuses()).toEqual(['success'])
      await writeFile(path.join(dir, 'app/[id]/page.js'), 'v2')
      expect(await statuses()).toEqual(['success'])
    }, 30_000)

    it('--affected reads a workspaceFiles route the way the key does', () => {
      expect([
        workspaceGlobsMatch([glob('app/[id]/**')], 'app/[id]/page.js'),
        workspaceGlobsMatch([glob('app/[id]/**')], 'app/i/page.js'),
        workspaceGlobsMatch([glob('app/[id]')], 'app/[id]/page.js'),
        workspaceGlobsMatch(['app/**', glob('!app/[id]/**')], 'app/[id]/page.js'),
        workspaceGlobsMatch(['app/**', glob('!app/[id]/**')], 'app/i/page.js'),
      ]).toEqual([true, false, true, false, true])
    })
  })
}
