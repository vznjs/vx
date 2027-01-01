// A worktree checked out inside this one (`.claude/worktrees/feat`) is another
// checkout: a root output written with `**` emptied its folders, committed
// files too, on every run and in silence.

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { workerRuntime } from '../src/orchestrator/worker-runtime.js'
import {
  restorableOutput,
  setNestedWorktrees,
  setProjectRels,
  takenElsewhere,
} from '../src/util/index.js'
import { git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
let root = ''
afterEach(async () => {
  setNestedWorktrees(root, [])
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

it.each(['examples/demo/api/t', 'examples/*/api/t', '**/api/t'])(
  'the root output %s reaches into an example with a workspace of its own',
  async (glob) => {
    await generator(`files: [], workspaceFiles: ['${glob}']`)
    const config = path.join(root, 'vx.config.mjs')
    const to = 'examples/demo/api'
    const s = await readFile(config, 'utf8')
    await writeFile(config, s.replace(/mkdir -p .* out\/t/, `mkdir -p ${to} && cp in ${to}/t`))
    await put('examples/demo/.vx/workspace.mjs', 'export default {}\n')
    vx('lock')
    gitInitCommit(root)
    vx('run', 'gen')
    await put('in', 'two')
    vx('run', 'gen')
    await put('in', 'one')
    expect(vx('run', 'gen')).toContain('local 1↓')
    expect(await text(`${to}/t`)).toBe('one')
  },
  TIMEOUT,
)

it.each([
  ['files', `files: ['**/gen/**']`],
  ['workspaceFiles', `files: [], workspaceFiles: ['**/gen/**']`],
])(
  'a clone inside the checkout keeps its files: %s',
  async (_, outputs) => {
    await generator(outputs)
    await put('.gitignore', '.vx/cache\nout\nign\npages\nmodules\nwt\n')
    vx('lock')
    gitInitCommit(root)
    // Ignored, seen by git, and a worktree of a branch with no workspace.
    for (const dir of ['ign', 'seen']) {
      await put(`${dir}/x/gen/own.ts`, 'committed')
      gitInitCommit(path.join(root, dir))
    }
    git(root, 'worktree', 'add', '-q', '--orphan', '-b', 'pages', 'pages')
    // A worktree of a clone below a `modules` folder is no submodule.
    await put('modules/app/x/gen/own.ts', 'committed')
    gitInitCommit(path.join(root, 'modules/app'))
    git(path.join(root, 'modules/app'), 'worktree', 'add', '-q', '-b', 'wt', path.join(root, 'wt'))
    const dirs = ['ign', 'seen', 'pages', 'wt']
    for (const dir of dirs) await put(`${dir}/x/gen/new.ts`, 'by hand')
    // A `gen` with a repository of its own is what the glob names.
    await put('b/gen/old.ts', 'built before')
    git(path.join(root, 'b/gen'), 'init', '-q')
    vx('run', 'gen')
    await put('in', 'two')
    vx('run', 'gen')
    for (const dir of dirs) await put(`${dir}/x/gen/new.ts`, 'newer')
    await put('in', 'one')
    expect(vx('run', 'gen')).toContain('local 1↓')
    expect(await text('a/gen/t')).toBe('one')
    for (const dir of dirs) expect(await text(`${dir}/x/gen/new.ts`)).toBe('newer')
    expect(await text('ign/x/gen/own.ts')).toBe('committed')
    expect(await text('seen/x/gen/own.ts')).toBe('committed')
    expect(existsSync(path.join(root, 'b/gen/old.ts'))).toBe(false)
  },
  TIMEOUT,
)

it.each([
  ['a clone', 'files', false],
  ['a clone', 'workspaceFiles', false],
  ['a submodule added over a clone', 'workspaceFiles', true],
])(
  'what a task writes in %s comes back on a hit: %s',
  async (_, kind, submodule) => {
    const globs = kind === 'files' ? `files: ['**/gen/**']` : `files: [], ${kind}: ['**/gen/**']`
    await generator(globs)
    const config = await text('vx.config.mjs')
    await put(
      'vx.config.mjs',
      config.replace('cp in a/gen/t', 'cp in a/gen/t && mkdir -p sdk/x/gen && cp in sdk/x/gen/t'),
    )
    await put('.gitignore', `.vx/cache\nout\ngen\n${submodule ? '' : 'sdk\n'}`)
    vx('lock')
    await put('sdk/x/gen/own.ts', 'committed')
    gitInitCommit(path.join(root, 'sdk'))
    if (submodule) {
      const sdk = path.join(root, 'sdk')
      await put('.gitmodules', `[submodule "sdk"]\n\tpath = sdk\n\turl = ${sdk}\n`)
    }
    gitInitCommit(root)
    vx('run', 'gen')
    await put('in', 'two')
    vx('run', 'gen')
    expect(await text('sdk/x/gen/t')).toBe('two')
    await put('in', 'one')
    expect(vx('run', 'gen')).toContain('local 1↓')
    // Left out of the entry, the code of `two` stayed there.
    expect([await text('a/gen/t'), await text('sdk/x/gen/t')]).toEqual(['one', 'one'])
    expect(vx('run', 'gen')).toContain('local 1✓')
    expect(await text('sdk/x/gen/own.ts')).toBe('committed')
  },
  TIMEOUT,
)

// vx took a save, or a pull, that fell in the command's time for the task's own
// file, and a later hit wrote that text over a newer one.
it.each(['files', 'workspaceFiles'])(
  'a committed file saved in a clone while the task runs is not its output: %s',
  async (kind) => {
    const globs = `['**/gen/**']`
    await generator(kind === 'files' ? `files: ${globs}` : `files: [], ${kind}: ${globs}`)
    const config = await text('vx.config.mjs')
    // The command stands for the person too: it saves the file while it runs.
    await put(
      'vx.config.mjs',
      config.replace(
        'cp in a/gen/t',
        'cp in a/gen/t && cp in sdk/x/gen/t && cp in sdk/x/gen/own.ts',
      ),
    )
    await put('.gitignore', '.vx/cache\nout\ngen\nsdk\n')
    vx('lock')
    await put('sdk/x/gen/own.ts', 'committed')
    gitInitCommit(path.join(root, 'sdk'))
    gitInitCommit(root)
    vx('run', 'gen')
    await put('in', 'two')
    vx('run', 'gen')
    await put('sdk/x/gen/own.ts', 'newer')
    await put('in', 'one')
    expect(vx('run', 'gen')).toContain('local 1↓')
    expect([await text('sdk/x/gen/t'), await text('sdk/x/gen/own.ts')]).toEqual(['one', 'newer'])
    // Committed there, what the task made is that repository's as well.
    git(path.join(root, 'sdk'), 'add', '-A')
    await put('sdk/x/gen/t', 'edited')
    vx('run', 'gen')
    expect(vx('run', 'gen')).toContain('local 1✓')
    expect(await text('sdk/x/gen/t')).toBe('edited')
    // Nor does the hit of another entry write there: it was written over.
    await put('in', 'two')
    expect(vx('run', 'gen')).toContain('local 1↓')
    expect([await text('a/gen/t'), await text('sdk/x/gen/t')]).toEqual(['two', 'edited'])
  },
  TIMEOUT,
)

it.each([
  // `git commit -a` hands its hooks the index of the repository outside.
  ['in a git hook', { GIT_INDEX_FILE: '' }, false],
  // What nobody can tell for the task's own is left alone.
  ['with no git to ask', { PATH: '/nowhere' }, true],
])('a clone is asked what it has in git %s', async (_, env, unknown) => {
  root = await makeWorkspace({ prefix: 'vx-nested-git-' })
  await put('sdk/gen/own.ts', 'committed')
  gitInitCommit(path.join(root, 'sdk'))
  await put('sdk/gen/new.ts', 'made')
  await put('.gitignore', 'sdk\n')
  gitInitCommit(root)
  const vars: Record<string, string> =
    'PATH' in env ? env : { GIT_INDEX_FILE: path.join(root, '.git/index') }
  const was = Object.keys(vars).map((k) => [k, process.env[k]] as const)
  Object.assign(process.env, vars)
  try {
    const taken = takenElsewhere(['**/gen/**'], root)!
    expect([taken('sdk/gen/own.ts'), taken('sdk/gen/new.ts')]).toEqual([true, unknown])
  } finally {
    for (const [k, v] of was)
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
  }
})

it(
  'a worker, which plans nothing, finds the worktrees too',
  async () => {
    await generator(`files: [], workspaceFiles: ['**/gen/**']`)
    vx('lock')
    gitInitCommit(root)
    git(root, 'worktree', 'add', '-q', '-b', 'feat', '.claude/worktrees/feat')
    // A checkout of a branch with no workspace is an output like any folder.
    git(root, 'worktree', 'add', '-q', '--orphan', '-b', 'pages', 'pages')
    const take = (rel: string, glob = '**/gen/**'): boolean =>
      restorableOutput([glob], 'workspace')(rel)
    expect(take('.claude/worktrees/feat/gen/t')).toBe(true)
    await workerRuntime({ root }).close()
    const dirs = ['.claude/worktrees/feat', 'pages', 'a']
    expect(dirs.map((dir) => take(`${dir}/gen/t`))).toEqual([false, true, true])
    // Named by a glob that starts in it, on purpose.
    expect(take('.claude/worktrees/feat/gen/t', '.claude/worktrees/feat/gen/**')).toBe(true)
  },
  TIMEOUT,
)

it('a root output is asked anew once other projects are loaded', async () => {
  const take = (): boolean => restorableOutput(['tools/**'], 'workspace')('tools/node_modules/a')
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-reach-'))
  expect(take()).toBe(true)
  // A project there: its installed packages are no output.
  setProjectRels(root, ['tools/x'])
  expect(take()).toBe(false)
  setProjectRels(root, [])
  expect(take()).toBe(true)
})
