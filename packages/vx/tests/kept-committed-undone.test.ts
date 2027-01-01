// The second half of kept-committed-steps.test.ts, in a file of its own for its time.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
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
import { gitIn } from './helpers/workspace.js'

removeEach()

const text = (file: string, to: string) => writeFile(path.join(app, file), `${to}\n`)

/** Each command runs through a plugin, as one that sends it to a worker. */
async function elsewhere(): Promise<void> {
  await writeFile(
    path.join(root, '.vx/elsewhere.mjs'),
    `import { definePlugin } from '${path.resolve(import.meta.dir, '../src/index.ts')}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, {
executor: () => ({
  name: 'elsewhere',
  async execute(req) {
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
