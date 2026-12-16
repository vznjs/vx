// A save or a command start asks only the tasks its own key folds. Both
// scanned the run's whole dirty set, and each task kept a bit-set as wide
// as the graph: 101,000 per-file test tasks (1,000 projects of a build and
// 100 tests on it) ran past 11 min cold at 3.5 GB; 96 s once each walks
// only its own closure.

import * as fs from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { commandWindows } from '../src/orchestrator/command-windows.js'
import type { ExecuteArgs } from '../src/orchestrator/execute-task.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

const PROJECTS = 40
const TESTS = 25

it('a save and a start ask only their own closure, not every dirty task', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const nodes = new Map<string, TaskNode>()
  const node = (id: string, dir: string, deps: string[]) =>
    nodes.set(id, {
      id,
      projectName: path.basename(dir),
      projectDir: dir,
      taskName: id.split('#')[1],
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps,
      requested: false,
    } as unknown as TaskNode)
  for (let p = 0; p < PROJECTS; p++) {
    const dir = path.join(root, `p${p}`)
    await mkdir(path.join(dir, 'src'), { recursive: true })
    writeFileSync(path.join(dir, 'src/a'), 'A\n')
    node(`p${p}#build`, dir, [])
    for (let t = 0; t < TESTS; t++) node(`p${p}#t${t}`, dir, [`p${p}#build`])
  }
  const keyed = new KeyedTasks(nodes, 0, 0)
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => 'A' } },
  }
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  for (const id of nodes.keys()) {
    keyed.dispatched(args(id))
    const file = path.join(nodes.get(id)!.projectDir, 'src/a')
    const since = fs.lstatSync(file).ctimeMs + 10_000
    keyed.ran(args(id), { facts: [{ path: file, digest: 'A', since }] }, since)
  }
  // Every lookup the asks make, whatever map: the dirty scan paid one per dirty task.
  const gets = spyOn(Map.prototype, 'get')
  try {
    const last = args(`p${PROJECTS - 1}#t0`)
    await keyed.starting(last)
    expect(await keyed.moved(last)).toBeUndefined()
    expect(gets.mock.calls.length).toBeLessThan(TESTS)
  } finally {
    gets.mockRestore()
  }
})

it('a task marked dirty while a save awaits is still asked by that save', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-scale-'))
  const nodes = new Map<string, TaskNode>()
  const file = (p: string) => path.join(root!, p, 'src/a')
  const node = (id: string, deps: string[]) => {
    const dir = path.join(root!, id.split('#')[0]!)
    nodes.set(id, {
      id,
      projectName: path.basename(dir),
      projectDir: dir,
      taskName: id.split('#')[1],
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps,
      requested: false,
    } as unknown as TaskNode)
  }
  for (const p of ['lib', 'other']) {
    await mkdir(path.dirname(file(p)), { recursive: true })
    writeFileSync(file(p), 'A\n')
  }
  node('lib#build', [])
  node('other#build', [])
  node('probe#build', ['other#build'])
  node('app#build', ['lib#build', 'other#build'])
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: {
      memo: {
        // lib's hash waits on the gate: the save awaits it.
        hashFile: async (f: string) =>
          f === file('lib') ? gate.then(() => 'A') : readFileSync(f, 'utf8').trim(),
      },
    },
  }
  const windows = commandWindows()
  const keyed = new KeyedTasks(nodes, 0, 0, windows)
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  for (const p of ['lib', 'other']) {
    const ctime = fs.lstatSync(file(p)).ctimeMs
    keyed.dispatched(args(`${p}#build`))
    // Read in its own tick: judged by its bytes.
    keyed.ran(
      args(`${p}#build`),
      { facts: [{ path: file(p), digest: 'A', since: ctime }] },
      ctime + 1,
    )
  }
  // other's inputs found unmoved: it leaves the dirty set.
  expect(await keyed.moved(args('probe#build'))).toBeUndefined()
  const checking = keyed.moved(args('app#build'))
  // While app's save awaits lib's hash, other#gen writes other.
  const close = windows.open('other#gen', path.join(root, 'other'), 'project')
  await Bun.sleep(20)
  writeFileSync(file('other'), 'B\n')
  close()
  release()
  // Before the fix: the walk was taken before the window; app saved over B.
  expect((await checking)?.file).toBe(file('other'))
})
