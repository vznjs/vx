// A worktree checked out inside this one (`.claude/worktrees/feat`) is another
// checkout: a root output written with `**` emptied its folders, committed
// files too, on every run and in silence.

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { workerRuntime } from '../src/orchestrator/worker-runtime.js'
import { restorableOutput, setNestedWorkspaces } from '../src/util/index.js'
import { git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
let root = ''
afterEach(async () => {
  setNestedWorkspaces(root, [])
  await rm(root, { recursive: true, force: true })
})

const put = async (rel: string, body: string): Promise<void> => {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await writeFile(path.join(root, rel), body)
}
const text = (rel: string): Promise<string> => readFile(path.join(root, rel), 'utf8')
const vx = (...args: string[]): string => {
  const r = vxSync(root, args)
  if (r.code !== 0) throw new Error(r.text)
  return r.text
}

const generator = async (outputs: string): Promise<void> => {
  root = await makeWorkspace({ prefix: 'vx-nested-wt-' })
  await put('.gitignore', '.vx/cache\n.vx/tmp\nnode_modules\n.claude\nout\n')
  await put('in', 'one')
  await put(
    'vx.config.mjs',
    `export default { name: 'r', tasks: { gen: {
      exec: { command: 'mkdir -p a/gen out && cp in a/gen/t && cp in out/t' },
      inputs: { files: ['in'] }, outputs: { ${outputs} }, cache: true,
    } } }\n`,
  )
}

it.each([
  ['project', `files: ['**/gen/**', 'out']`],
  ['workspace', `files: [], workspaceFiles: ['**/gen/**', 'out']`],
])(
  'a worktree inside the checkout keeps its files: %s outputs',
  async (_, outputs) => {
    await generator(outputs)
    vx('lock')
    gitInitCommit(root)
    // Under an output named whole, too.
    const trees = ['.claude/worktrees/feat', 'out/feat']
    for (const [i, tree] of trees.entries()) {
      git(root, 'worktree', 'add', '-q', '-b', `feat-${i}`, tree)
      await put(`${tree}/a/gen/own.ts`, 'by hand')
    }
    vx('run', 'gen')
    await put('in', 'two')
    vx('run', 'gen')
    // Saved with none of theirs, so a hit brings none back over newer work.
    for (const tree of trees) await put(`${tree}/a/gen/own.ts`, 'newer')
    await put('in', 'one')
    await rm(path.join(root, 'a'), { recursive: true })
    expect(vx('run', 'gen')).toContain('local 1↓')
    expect(await text('a/gen/t')).toBe('one')
    for (const tree of trees) expect(await text(`${tree}/a/gen/own.ts`)).toBe('newer')
  },
  TIMEOUT,
)

it(
  'a root output that starts inside a nested workspace is written there',
  async () => {
    await generator(`files: [], workspaceFiles: ['**/gen/**', 'examples/{demo,x}/api/**']`)
    const config = path.join(root, 'vx.config.mjs')
    const s = await readFile(config, 'utf8')
    await writeFile(
      config,
      s.replace('mkdir -p', 'mkdir -p examples/demo/api && cp in examples/demo/api/t && mkdir -p'),
    )
    await put('examples/demo/.vx/workspace.mjs', 'export default {}\n')
    await put('examples/demo/gen/own.ts', 'by hand')
    vx('lock')
    gitInitCommit(root)
    vx('run', 'gen')
    await put('in', 'two')
    vx('run', 'gen')
    await put('in', 'one')
    expect(vx('run', 'gen')).toContain('local 1↓')
    expect(await text('examples/demo/api/t')).toBe('one')
    expect(await text('examples/demo/gen/own.ts')).toBe('by hand')
  },
  TIMEOUT,
)

it(
  'a workspace nested in this one keeps its files under a root output',
  async () => {
    await generator(`files: [], workspaceFiles: ['**/gen/**']`)
    await put('examples/demo/.vx/workspace.mjs', 'export default {}\n')
    await put('examples/demo/gen/own.ts', 'by hand')
    vx('lock')
    gitInitCommit(root)
    vx('run', 'gen')
    expect(await text('examples/demo/gen/own.ts')).toBe('by hand')
    expect(existsSync(path.join(root, 'a/gen/t'))).toBe(true)
    git(root, 'worktree', 'add', '-q', '-b', 'feat', '.claude/worktrees/feat')
    // A checkout of a branch with no workspace is an output like any folder.
    git(root, 'worktree', 'add', '-q', '--orphan', '-b', 'pages', 'pages')
    // A worker, which plans nothing, reads the same from the lock and from git.
    const lock = path.join(root, '.vx/projects.lock')
    await writeFile(lock, `\uFEFF${await readFile(lock, 'utf8')}`)
    setNestedWorkspaces(root, [])
    const take = (rel: string): boolean => restorableOutput(['**/gen/**'], 'workspace')(rel)
    expect(take('examples/demo/gen/own.ts')).toBe(true)
    await workerRuntime({ root }).close()
    const files = ['examples/demo', '.claude/worktrees/feat', 'pages', 'a']
    expect(files.map((dir) => take(`${dir}/gen/t`))).toEqual([false, false, true, true])
  },
  TIMEOUT,
)
