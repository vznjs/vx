// The default: a run passes only if every file its keys name stayed as it was
// while a command that reads it ran. Anything else fails the task.

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const CLI = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
let marks: string
let status: string[]
const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-strict-', edges: { app: ['lib'], top: ['app'] } })
  marks = await makeWorkspace({ prefix: 'vx-strict-marks-', git: false })
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(marks, { recursive: true, force: true })
})

const at = (...p: string[]): string => path.join(root, 'packages', ...p)
/** Says it started, then waits to be let go. */
const held = (name: string): string =>
  `touch ${marks}/${name}; while [ ! -f ${marks}/go-${name} ]; do sleep 0.01; done;`
const started = async (name: string): Promise<void> => {
  while (!existsSync(path.join(marks, name))) await Bun.sleep(5)
}
const release = (name: string): Promise<void> => writeFile(path.join(marks, `go-${name}`), '')

async function project(name: string, command: string, more = 'cache: true'): Promise<void> {
  await addProject(root, name, {
    config: `export default { tasks: { build: { dependsOn: ['^build'], exec: { command: ${JSON.stringify(command)} },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, ${more} } } }`,
    files: { 'src/a': `${name}\n` },
  })
}
async function commit(): Promise<void> {
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}
const NO_CACHE = { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false }
const go = (watch?: boolean, noCache?: boolean, tasks = ['build']) =>
  run({
    cwd: root,
    tasks,
    log: logger,
    ...(watch === true ? { handoff: { watch: true } } : {}),
    ...(noCache === true ? { cache: NO_CACHE } : {}),
  })
const stateOf = (r: Awaited<ReturnType<typeof run>>) =>
  Object.fromEntries(r.outcomes.map((o) => [path.basename(o.node.projectDir), o.status]))

/** Past the clock ticks in which a write still reads as the command's that just ended. */
const SETTLED_MS = 100
const LIB = 'mkdir -p dist && cat src/a > dist/o'
const READS = (dep: string): string => `mkdir -p dist && cat ../${dep}/dist/o > dist/o`

for (const more of ['cache: true', 'cache: false', '--no-cache'])
  it(`an input edited while its task runs fails it, and nothing behind it starts (${more})`, async () => {
    const noCache = more === '--no-cache'
    await project('lib', `${held('lib')} ${LIB}`, noCache ? undefined : more)
    await project('app', READS('lib'))
    await commit()
    const running = go(false, noCache)
    await started('lib')
    await writeFile(at('lib/src/a'), 'edit\n')
    await release('lib')
    const r = await running
    expect([r.ok, stateOf(r)]).toEqual([false, { lib: 'failed', app: 'skipped' }])
    expect(existsSync(at('app/dist/o'))).toBe(false)
    const again = await go(false, noCache)
    expect([again.ok, stateOf(again)]).toEqual([true, { lib: 'success', app: 'success' }])
    expect(await readFile(at('app/dist/o'), 'utf8')).toBe('edit\n')
  }, 30_000)

it('one put back before its task ended fails it too', async () => {
  await project('lib', `${held('lib')} ${LIB}`)
  await commit()
  const running = go()
  await started('lib')
  await writeFile(at('lib/src/a'), 'edit\n')
  await writeFile(at('lib/src/a'), 'lib\n')
  await release('lib')
  const r = await running
  expect([r.ok, stateOf(r)]).toEqual([false, { lib: 'failed' }])
}, 30_000)

// Under a task of its own project it may be a temporary file of the command.
it('a file that came and went below a task while it ran fails it', async () => {
  await project('lib', LIB)
  await project('app', `${held('app')} ${READS('lib')}`)
  await commit()
  const running = go()
  await started('app')
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib/src/b'), 'b\n')
  await rm(at('lib/src/b'))
  await release('app')
  const r = await running
  expect([r.ok, stateOf(r)]).toEqual([false, { lib: 'success', app: 'failed' }])
}, 30_000)

// A network share dates files by its own clock.
for (const [ahead, disk] of [
  [-3000, 'ahead of'],
  [3000, 'behind'],
] as const)
  it(`on a disk whose clock is ${disk} this machine's, a run nobody disturbed passes, and that file fails one`, async () => {
    await project('lib', LIB)
    await project('app', `${held('app')} ${READS('lib')}`)
    await commit()
    const preload = path.join(marks, 'clock.js')
    await writeFile(preload, `const now = Date.now; Date.now = () => now() + ${ahead}\n`)
    const code = async (between: () => Promise<void>): Promise<number> => {
      await writeFile(at('app/src/a'), `${Math.random()}\n`)
      await rm(path.join(marks, 'app'), { force: true })
      await rm(path.join(marks, 'go-app'), { force: true })
      const p = Bun.spawn([process.execPath, '--preload', preload, CLI, 'run', 'build', '--all'], {
        cwd: root,
        env: { ...process.env, VX_CACHE_DIR: path.join(root, '.vx/cache') },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      await started('app')
      await between()
      await release('app')
      return p.exited
    }
    expect(await code(async () => {})).toBe(0)
    expect(
      await code(async () => {
        await Bun.sleep(SETTLED_MS)
        await writeFile(at('lib/src/b'), 'b\n')
        await rm(at('lib/src/b'))
      }),
    ).toBe(1)
  }, 30_000)

it('an input two tasks down, edited while a task built on it runs, fails that task', async () => {
  await project('lib', LIB)
  await project('app', READS('lib'))
  await project('top', `${held('top')} ${READS('app')}`)
  await commit()
  const running = go()
  await started('top')
  await writeFile(at('lib/src/a'), 'edit\n')
  await release('top')
  const r = await running
  expect([r.ok, stateOf(r)]).toEqual([false, { lib: 'success', app: 'success', top: 'failed' }])
  expect(r.outcomes.find((o) => o.status === 'failed')!.inputMoved).toBe('packages/lib/src/a')
  const again = await go()
  expect(again.ok).toBe(true)
  expect(await readFile(at('top/dist/o'), 'utf8')).toBe('edit\n')
}, 30_000)

it('a task that saves nothing does not start over a build whose input changed', async () => {
  // `lib`'s edit comes while `app` runs over it; `top` is a deploy.
  await project('lib', LIB)
  await project('app', `${held('app')} ${READS('lib')}`)
  await project('top', `touch ${marks}/deployed`, 'cache: false')
  await commit()
  const running = go()
  await started('app')
  await writeFile(at('lib/src/a'), 'edit\n')
  await release('app')
  const r = await running
  expect(r.ok).toBe(false)
  expect(existsSync(path.join(marks, 'deployed'))).toBe(false)
}, 30_000)

it('an edit after every task ended drops what was built from it and fails nothing', async () => {
  await project('lib', LIB)
  await addProject(root, 'late', {
    config: `export default { tasks: { build: { exec: { command: ${JSON.stringify(held('late'))} } } } }`,
  })
  await commit()
  const running = go()
  await started('late')
  while (!existsSync(at('lib/dist/o'))) await Bun.sleep(5)
  await Bun.sleep(300)
  await writeFile(at('lib/src/a'), 'edit\n')
  await release('late')
  expect((await running).ok).toBe(true)
  expect(stateOf(await go()).lib).toBe('success')
  expect(await readFile(at('lib/dist/o'), 'utf8')).toBe('edit\n')
}, 30_000)

it('an ignored file left in a folder a build reads is no change', async () => {
  await project('lib', LIB)
  await project('app', `${held('app')} ${READS('lib')}`)
  await commit()
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n.DS_Store\n')
  const running = go()
  await started('app')
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib', 'src/.DS_Store'), '')
  await release('app')
  expect(stateOf(await running)).toEqual({ lib: 'success', app: 'success' })
  expect(status.filter((l) => l.startsWith('[vx]'))).toEqual([])
})

it('of two edits below a build the one it ran over fails it, though the other came after', async () => {
  await project('lib', LIB)
  await writeFile(at('lib', 'src/b'), 'b\n')
  await project('app', `${held('app')} ${READS('lib')}`)
  await addProject(root, 'slow', {
    config: `export default { tasks: { build: { exec: { command: ${JSON.stringify(held('slow'))} } } } }`,
  })
  await commit()
  const running = go()
  await started('app')
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib', 'src/b'), 'edited\n')
  await release('app')
  while (!existsSync(at('app', 'dist/o'))) await Bun.sleep(5)
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib', 'src/a'), 'edited\n')
  await release('slow')
  expect(stateOf(await running)).toMatchObject({ lib: 'success', app: 'failed' })
})

it('a task that saves nothing does not start over a build whose input was written again since', async () => {
  await project('lib', LIB)
  await project('app', `${held('app')} ${READS('lib')}`)
  await addProject(root, 'top', {
    config: `export default { tasks: {
      wait: { exec: { command: ${JSON.stringify(held('wait'))} } },
      build: { dependsOn: ['app#build', 'wait'], exec: { command: 'touch ${marks}/shipped' } } } }`,
  })
  await commit()
  const running = go()
  await started('app')
  await writeFile(at('lib', 'src/a'), 'one\n')
  await release('app')
  while (!existsSync(at('app', 'dist/o'))) await Bun.sleep(5)
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib', 'src/a'), 'two\n')
  await release('wait')
  const r = await running
  expect([r.ok, existsSync(path.join(marks, 'shipped'))]).toEqual([false, false])
})

it('a task failed at the end of the run is told again, as failed', async () => {
  await project('lib', LIB)
  await project('app', `${held('app')} ${READS('lib')}`)
  await commit()
  const told: string[] = []
  logger.taskComplete = (node, o) => {
    told.push(`${node.id} ${o.status}`)
  }
  const running = go()
  await started('app')
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib', 'src/a'), 'edited\n')
  await release('app')
  const r = await running
  logger.taskComplete = () => {}
  expect(told.at(-1)).toBe('app#build failed')
  expect(r.outcomes).toHaveLength(2)
  expect(status.join('\n')).toMatch(/1 failed · 1 success · 2 total/)
})

it("a task told `severity: 'warn'` may rewrite its own input: what is built after it passes, an edit while that runs fails it", async () => {
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: { exec: { command: 'echo formatted >> src/a; mkdir -p dist && cat src/a > dist/o' },
      inputs: { files: ['src/**'], stability: { severity: 'warn' } }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    files: { 'src/a': 'lib\n' },
  })
  await project('app', `${held('app')} ${READS('lib')}`)
  await project('top', READS('app'), 'cache: false')
  await commit()
  await release('app')
  expect(stateOf(await go())).toEqual({ lib: 'success', app: 'success', top: 'success' })
  await rm(path.join(marks, 'app'))
  await rm(path.join(marks, 'go-app'))
  const running = go()
  await started('app')
  await Bun.sleep(SETTLED_MS)
  await writeFile(at('lib', 'src/a'), 'edited\n')
  await release('app')
  expect(stateOf(await running)).toMatchObject({ lib: 'success', app: 'failed' })
})

it('a watch cycle passes: the next one builds the edit', async () => {
  await project('lib', `${held('lib')} ${LIB}`)
  await commit()
  const running = go(true)
  await started('lib')
  await writeFile(at('lib/src/a'), 'edit\n')
  await release('lib')
  const r = await running
  expect([r.ok, r.outcomes[0]!.cache?.saved ?? false]).toEqual([true, false])
}, 30_000)

const build = (command: string): string => `build: { exec: { command: ${JSON.stringify(command)} },
  inputs: { files: ['**/*'] }, outputs: { files: ['dist/**'] }, cache: true }`

it.each([
  ['stash', ['-q']],
  ['reset', ['--hard', '-q']],
])(
  '`git %s` leaves a package it did not touch alone, though that made its first dist meanwhile',
  async (git, args) => {
    await project('other', 'true')
    await addProject(root, 'lib', {
      config: `export default { tasks: { ${build(`${held('lib')} ${LIB}`)} } }`,
      files: { 'src/a': 'lib\n' },
    })
    await commit()
    await writeFile(at('other/src/a'), 'edit\n')
    // Or `src`, made as the run began, may hold a name of git's.
    await Bun.sleep(SETTLED_MS)
    const running = run({ cwd: root, tasks: ['lib#build'], log: logger })
    await started('lib')
    gitIn(root)(git, ...args)
    await release('lib')
    expect(stateOf(await running)).toEqual({ lib: 'success' })
  },
  30_000,
)

it('a temporary file of a task beside it: the line says what happened and while what ran, and gives no advice', async () => {
  const temp = `while [ ! -f ${marks}/lib ]; do sleep 0.01; done; echo 1 > src/tmp-x1; touch ${marks}/go-lib; sleep 2; rm src/tmp-x1`
  await addProject(root, 'lib', {
    config: `export default { tasks: { ${build(`${held('lib')} ${LIB}`)},
      test: { exec: { command: ${JSON.stringify(temp)} } } } }`,
    files: { 'src/a': 'lib\n' },
  })
  await commit()
  const r = await run({ cwd: root, tasks: ['build', 'test'], log: logger, concurrency: 2 })
  expect(r.ok).toBe(false)
  expect(status.find((l) => l.includes('#build: '))).toBe(
    "[vx] lib#build: `packages/lib/src/tmp-x1` changed after its key was taken while lib#test ran — the result is not saved, and inputs.stability.severity is 'error', so the task fails; it appeared during the run",
  )
}, 30_000)

it("'mutable' holds for the inputs of the tasks below: the same bytes fail nothing, others do", async () => {
  const fixture = async (text: string): Promise<void> => {
    const task = (command: string, deps: string, files = 'src/**'): string =>
      `{ dependsOn: [${deps}], exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['${files}'],
         stability: { strategy: 'mutable' } }, outputs: { files: [] }, cache: true }`
    await addProject(root, 'lib', {
      config: `export default { tasks: {
        vet: ${task('sleep 0.05', '')},
        test: ${task(`sleep 0.1; echo ${text} > src/a; echo $RANDOM > /dev/null`, `'vet'`, 'other/**')},
        build: ${task('sleep 0.05', `'vet', 'test'`, 'other/**')} } }`,
      files: { 'src/a': 'lib\n', 'other/b': 'b\n' },
    })
  }
  const ends = async () =>
    Object.fromEntries((await go()).outcomes.map((o) => [o.node.taskName, o.status]))
  await fixture('lib')
  await commit()
  expect(await ends()).toEqual({ vet: 'success', test: 'success', build: 'success' })
  // `vet` is a hit now, judged from its listing.
  expect(await ends()).toEqual({ vet: 'cache-hit', test: 'success', build: 'success' })
  await fixture('changed')
  expect(await ends()).toEqual({ vet: 'cache-hit', test: 'failed', build: 'failed' })
}, 30_000)

it("'mutable' over two tasks: one that holds the same bytes does not clear the other", async () => {
  const task = (command: string, deps: string, files: string): string =>
    `{ dependsOn: [${deps}], exec: { command: '${command}' }, inputs: { files: ['${files}'],
       stability: { strategy: 'mutable' } }, outputs: { files: [] }, cache: true }`
  await addProject(root, 'lib', {
    config: `export default { tasks: {
      one: ${task('sleep 0.05', '', 'one/**')},
      two: ${task('sleep 0.05', '', 'two/**')},
      link: ${task('sleep 0.05', '', 'link/**')},
      build: ${task('sleep 0.1; echo a > one/a; echo b > two/a', `'one', 'two'`, 'src/**')},
      over: ${task('sleep 0.1; echo b > kept/a', `'link'`, 'src/**')} } }`,
    files: { 'one/a': 'a\n', 'two/a': 'a\n', 'kept/a': 'a\n', 'src/a': 'a\n' },
  })
  const dir = path.join(root, 'packages/lib')
  await mkdir(path.join(dir, 'link'))
  await symlink('../kept/a', path.join(dir, 'link/a'))
  await commit()
  const ends = Object.fromEntries(
    (await go(false, false, ['build', 'over'])).outcomes.map((o) => [o.node.taskName, o.status]),
  )
  expect(ends).toMatchObject({ build: 'failed', over: 'failed' })
}, 30_000)

it.each([
  ['lib', 'puts back what a task beside it read: that one fails', 'failed', 'success'],
  ['new', 'leaves other bytes once a task beside it ended: only itself fails', 'success', 'failed'],
])(
  "'mutable' writes `%s` last, %s",
  async (last, _, app, test) => {
    const mutable = `inputs: { files: ['src/**'], stability: { strategy: 'mutable' } }, outputs: { files: [] }, cache: true`
    const swap = `${last === 'lib' ? 'echo wrong > src/a; ' : ''}touch ${marks}/swapped; while [ ! -f ${marks}/read ]; do sleep 0.01; done; sleep 0.2; echo ${last} > src/a`
    await addProject(root, 'lib', {
      config: `export default { tasks: {
      build: { exec: { command: 'true' }, ${mutable} },
      test: { dependsOn: ['build'], exec: { command: ${JSON.stringify(swap)} }, ${mutable} } } }`,
      files: { 'src/a': 'lib\n' },
    })
    const read = `while [ ! -f ${marks}/swapped ]; do sleep 0.01; done; ${READS('lib')}; touch ${marks}/read`
    await project('app', read)
    await commit()
    const r = await run({ cwd: root, tasks: ['build', 'test'], log: logger, concurrency: 2 })
    expect(r.ok).toBe(false)
    expect(
      Object.fromEntries(
        r.outcomes.map((o) => [`${o.node.projectName}#${o.node.taskName}`, o.status]),
      ),
    ).toMatchObject({ 'app#build': app, 'lib#test': test })
  },
  30_000,
)

it.each([
  ['its project', `files: ['src/a']`, `files: ['src/gen.*']`],
  ['its inputs', `files: ['src/**']`, `files: ['src/gen.*']`],
  [
    'the root',
    `files: [], workspaceFiles: ['packages/lib/src/**']`,
    `files: [], workspaceFiles: ['packages/lib/src/gen.*']`,
  ],
])(
  'an output kept in git, deleted to be made again, is no change (%s)',
  async (_, inputs, outputs) => {
    await addProject(root, 'lib', {
      config: `export default { tasks: { build: { exec: { command: 'cat src/a > src/gen.a' },
      inputs: { ${inputs} }, outputs: { ${outputs} }, cache: true } } }`,
      files: { 'src/a': 'lib\n', 'src/gen.a': 'lib\n' },
    })
    await project('app', 'mkdir -p dist; cat ../lib/src/gen.a > dist/o')
    await commit()
    await rm(at('lib/src/gen.a'))
    const first = await go()
    expect(stateOf(first)).toEqual({ lib: 'success', app: 'success' })
    expect(status.filter((l) => l.startsWith('[vx]'))).toEqual([])
    // Once more: it starts from the file this time.
    await go()
    expect(stateOf(await go())).toEqual({ lib: 'cache-hit', app: 'cache-hit' })
  },
  30_000,
)
