// `--dry` called a task cached whose input another task was about to rebuild:
// it reads that task's output and leaves its key out (`inputs.tasks`), so the
// plan keyed it on the old bytes and the run then ran it.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { planRun, run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

let root: string
const log = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-plan-rebuilt-' })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const task = (deps: string, inputs: string, command: string): string =>
  `export default { tasks: { t: { dependsOn: [${deps}], exec: { command: '${command}' },
    cache: true, inputs: { ${inputs} }, outputs: { files: ['dist/x'] } } } }`

async function statuses(): Promise<Record<string, string>> {
  const plan = await planRun({ cwd: root, tasks: ['t'], log, handleSignals: false })
  return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.cacheStatus]))
}

it('a reader of a rebuilt output that leaves its key out is planned to run', async () => {
  const p0 = await addProject(root, 'p0', {
    config: task('', "files: ['src/**']", 'mkdir -p dist && cp src/a dist/x'),
    files: { 'src/a': '1' },
  })
  await addProject(root, 'p1', {
    config: task(
      "'p0#t'",
      "files: ['src/**'], workspaceFiles: ['packages/p0/dist/x'], tasks: []",
      'mkdir -p dist && cp ../p0/dist/x dist/x',
    ),
    files: { 'src/a': '1' },
  })
  // Folds p1's key, so it moves with it.
  await addProject(root, 'p2', {
    config: task("'p1#t'", "files: ['src/**']", 'mkdir -p dist && echo 2 > dist/x'),
    files: { 'src/a': '1' },
  })
  // Behind p0 too, and reads none of its output.
  await addProject(root, 'p3', {
    config: task("'p0#t'", "files: ['src/**'], tasks: []", 'mkdir -p dist && echo 3 > dist/x'),
    files: { 'src/a': '1' },
  })
  const go = () => run({ cwd: root, tasks: ['t'], log, handleSignals: false })
  await go()
  const hit = 'hit-local'
  expect(await statuses()).toEqual({ 'p0#t': hit, 'p1#t': hit, 'p2#t': hit, 'p3#t': hit })
  await Bun.write(path.join(p0, 'src/a'), '2')
  expect(await statuses()).toEqual({ 'p0#t': 'miss', 'p1#t': 'miss', 'p2#t': 'miss', 'p3#t': hit })
  const ran = await go()
  expect(ran.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()).toEqual([
    'p0#t success',
    'p1#t success',
    'p2#t success',
    'p3#t cache-hit',
  ])
})

// Each walked every task it is built on, though none would run: 9,600
// packages planned in 5.4 s of CPU instead of 1.3 s.
it('a plan with everything cached walks nothing below its tasks', async () => {
  const N = 100
  const tasks = Array.from(
    { length: N },
    (
      _,
      i,
    ) => `t${i}: { dependsOn: [${i > 0 ? `'t${i - 1}'` : ''}], exec: { command: 'true' }, cache: true,
      inputs: { files: ['src/**'], tasks: [] }, outputs: { files: [] } }`,
  )
  await addProject(root, 'p0', {
    config: `export default { tasks: { ${tasks.join(',')} } }`,
    files: { 'src/a': '1' },
  })
  const args = { cwd: root, tasks: [`t${N - 1}`], log, handleSignals: false }
  await run(args)
  const add = spyOn(Set.prototype, 'add')
  try {
    const plan = await planRun(args)
    expect(plan.tasks.every((t) => t.cacheStatus === 'hit-local')).toBe(true)
    const nodes = add.mock.calls.filter(([v]) => (v as { taskName?: string })?.taskName).length
    expect(nodes).toBeLessThan(10 * N)
  } finally {
    add.mockRestore()
  }
})
