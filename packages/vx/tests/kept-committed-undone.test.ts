// The second half of kept-committed-steps.test.ts, in a file of its own for its time.

import { lstatSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { keptIsGits, ownStart } from '../src/orchestrator/committed-notes.js'
import {
  app,
  dist,
  holds,
  removeEach,
  root,
  run,
  setUp,
  src,
  task,
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

removeEach()

const text = (file: string, to: string) => writeFile(path.join(app, file), `${to}\n`)

/** Each command runs as on a worker: git's version of each committed output it is told of, then the command. */
async function elsewhere(): Promise<void> {
  await writeFile(
    path.join(root, '.vx/elsewhere.mjs'),
    `import { writeFileSync } from 'node:fs'
import { definePlugin } from '${path.resolve(import.meta.dir, '../src/index.ts')}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, {
executor: () => ({
  name: 'elsewhere',
  async execute(req) {
    for (const [file, blob] of req.committedOutputs ?? [])
    {
      const got = Bun.spawnSync(['git', 'cat-file', 'blob', blob], { cwd: req.workspaceRoot })
      if (got.exitCode !== 0) throw new Error('git holds no ' + blob)
      writeFileSync(file, got.stdout)
    }
    const p = Bun.spawn(['sh', '-c', req.command], { cwd: req.cwd, env: req.env, stdout: 'ignore', stderr: 'ignore' })
    return { exitCode: await p.exited, durationMs: 1, stdout: '', stderr: '', violations: [] }
  },
}),
})
`,
  )
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import elsewhere from './elsewhere.mjs'
export default { plugins: [elsewhere], run: { rules: { exclusiveOutputs: false } } }`,
  )
}

it(
  "a page of an earlier step is not git's version again for a step that runs elsewhere",
  async () => {
    await setUp('{}')
    await elsewhere()
    const kept = (ext: string, from: string, more: string): string =>
      `{ ${more} inputs: { files: ['${from}/**'] }, exec: { command: 'bun inc.mjs ${ext} dist/.rec-${ext} ${from}' }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: { js: ${kept('js', 'lib', '')}, build: ${kept('d', 'src', "dependsOn: ['js'],")} } }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'lib'))
    for (const f of ['x', 'y']) await text(`lib/${f}`, 'v1')
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await text('lib/y', 'v2')
    await run()
    git('stash', '-q', '-u')
    await run()
    git('stash', 'pop', '-q')
    await text('lib/y', 'v3')
    await run()
    expect(holds('y.js')).toBe('v3')
  },
  TIMEOUT,
)

it(
  'a step that runs elsewhere is told of no version git does not hold',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await elsewhere()
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const git = gitIn(root)
    const popped = async (): Promise<void> => {
      git('stash', '-q', '-u')
      await run()
      git('stash', 'pop', '-q')
    }
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await popped()
    await unlink(path.join(app, 'src/two'))
    await run()
    await popped()
    await run()
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js'])
  },
  TIMEOUT,
)

it(
  'a step that runs elsewhere starts from pages and a record of one build',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await elsewhere()
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await run()
    git('stash', '-q')
    await run()
    git('stash', 'pop', '-q')
    await src('two', 'v2')
    await run()
    await src('one', 'v3')
    await run()
    expect(await readFile(path.join(app, 'dist/one.js'), 'utf8')).toContain('v3')
    expect(await readFile(path.join(app, 'dist/two.js'), 'utf8')).toContain('v2')
  },
  TIMEOUT,
)

it("the kept start of a file is no edit where it holds git's own bytes", async () => {
  await setUp('{}')
  const file = path.join(root, 'page')
  const oid = (): string => gitIn(root)('hash-object', file).trim()
  const memo = { hashFile: async (f: string) => gitIn(root)('hash-object', f).trim() }
  // As git's listing leaves a file it wrote a moment ago: not named, not vouched for.
  const git = { stagedOids: new Map(), cleanAtListing: () => undefined }
  const args = { run: { workspaceRoot: root, cache: { memo }, gitFilesCache: git } }
  await writeFile(file, 'page')
  await ownStart(args as never, file, lstatSync(file), undefined, new Map())
  const dir = path.join(root, '.vx/cache/committed')
  const kept = path.join(
    dir,
    readdirSync(dir).find((f) => f.endsWith('.start'))!,
  )
  expect(await keptIsGits(args as never, file, oid())).toBe(true)
  await writeFile(kept, 'typed')
  expect(await keptIsGits(args as never, file, oid())).toBe(false)
})

const G = (...args: string[]) => gitIn(root)(...args)
const commit = (what: string): void => {
  G('add', '-A')
  G('commit', '-q', '-m', what)
}

/** A tool that goes by its record, over a committed `dist` cleared before each build. */
async function cleared(): Promise<void> {
  await setUp(
    `{ build: ${task('js', "inputs: { files: ['src/**'] },").replace(', clean: false', '')} }`,
  )
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
  await run()
  commit('dist')
}

// Git's older record names no page of the new source: kept as a user's, it said
// the page was built, and the clear had taken it.
it.each([
  ['its commit is undone', () => commit('three'), () => G('reset', '-q', 'HEAD~1')],
  [
    'it is unstaged and another source edited',
    () => G('add', '-A'),
    () => {
      G('reset', '-q')
      return src('one', 'v2')
    },
  ],
])(
  'the page of a new source is there after %s',
  async (_, take, undo) => {
    await cleared()
    await src('three', 'v1')
    await run()
    take()
    await run()
    await undo()
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'three.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'a page deleted with its source comes back with the source',
  async () => {
    await cleared()
    await rm(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist/two.js'))
    await run()
    G('checkout', '-q', '--', 'packages/app/src/two')
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'a page of a source deleted as another comes back is in no entry',
  async () => {
    await cleared()
    await src('three', 'v1')
    await run()
    await rm(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist/two.js'))
    await run()
    await rm(path.join(app, 'src/three'))
    G('checkout', '-q', '--', 'packages/app/src/two')
    // A tool that never removes a page, as `tsc`.
    await writeFile(
      path.join(app, 'inc.mjs'),
      (await readFile(path.join(app, 'inc.mjs'), 'utf8')).replace(
        /^for \(const f of Object.*$/m,
        '',
      ),
    )
    expect(await run()).toContain('not saved')
    await run()
    expect(dist()).toEqual(['one.js', 'two.js'])
  },
  TIMEOUT,
)

it.each([1, 2])(
  'a line typed in a committed page the task goes on from stays once %d commits are undone',
  async (undone) => {
    await setUp(
      `{ build: { exec: { command: 'mkdir -p dist; touch dist/page; grep -v ^made dist/page > t; echo made $(cat src/one) >> t; cat t > dist/page; rm t' },
         inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    commit('dist')
    await run()
    await text('dist/page', 'typed\nmade v1')
    await run()
    commit('1')
    await src('one', 'v2')
    await run()
    commit('2')
    await run()
    G('reset', '-q', `HEAD~${undone}`)
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      await run()
      expect(holds('page')).toBe(`typed\nmade ${v}`)
    }
  },
  TIMEOUT,
)

it(
  'the page of a new source stays beside one whose deletion is not committed',
  async () => {
    await cleared()
    await src('three', 'v1')
    await run()
    await rm(path.join(app, 'src/two'))
    await run()
    await src('one', 'v2')
    G('add', '-A')
    await run()
    await run()
    G('reset', '-q')
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'three.js'])
    }
  },
  TIMEOUT,
)

it(
  'text typed in a committed page stays after its commit is undone',
  async () => {
    await setUp(
      `{ build: { exec: { command: 'mkdir -p dist; [ -e dist/page ] || echo made > dist/page; cat src/one > dist/one' },
         inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    commit('dist')
    await run()
    await text('dist/page', 'typed')
    commit('typed')
    await run()
    G('reset', '-q', 'HEAD~1')
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      await run()
      expect(holds('page')).toBe('typed')
    }
  },
  TIMEOUT,
)

it(
  'a kept dist deleted after a full rebuild comes back with its pages',
  async () => {
    await setUp(`{ build: ${task('js', "inputs: { files: ['src/**'] },")} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    commit('dist')
    await rm(path.join(app, 'dist'), { recursive: true })
    await unlink(path.join(app, '.rec-js'))
    expect((await vx(root, ['run', 'build', '--all', '--force'])).code).toBe(0)
    await src('one', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'a build that fails at once leaves no page of a source deleted before',
  async () => {
    await cleared()
    await rm(path.join(app, 'src/two'))
    await run()
    expect(dist()).toEqual(['one.js'])
    await writeFile(path.join(app, 'inc.mjs'), 'process.exit(1)\n')
    await src('one', 'v2')
    await run(1)
    expect(dist()).toEqual(['one.js'])
  },
  TIMEOUT,
)

it(
  'a page saved by hand in a kept dist, with builds not committed, costs one build',
  async () => {
    await setUp(`{ build: ${task('js', "inputs: { files: ['src/**'] },")} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    await text('dist/hand', 'v1')
    commit('dist')
    await src('one', 'v2')
    await run()
    await run()
    for (const v of ['v2', 'v3']) {
      await text('dist/hand', v)
      await run()
      expect(await run()).toContain('local 1✓')
      expect(holds('hand')).toBe(v)
    }
  },
  TIMEOUT,
)
