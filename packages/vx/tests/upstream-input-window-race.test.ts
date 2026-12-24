// A dependant's save re-checks a task under it only while a window (a command,
// restore or fetch that may write its project) opened since its inputs were
// last found unmoved. The check awaits (a hash, a hit's input listing): a
// window that opened during that await was dropped with the task, so a write
// it then made was judged only by the sweep once the graph was done.

import { lstatSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { commandWindows } from '../src/orchestrator/command-windows.js'
import type { ExecuteArgs } from '../src/orchestrator/execute-task.js'
import { fsClockNow } from '../src/memo/index.js'
import { setFsClockLag } from '../src/memo/fs-clock.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'

let root: string | undefined
afterEach(async () => {
  // The faked clock reads as one set back: a lag for every later test here.
  setFsClockLag(0)
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

function node(id: string, projectDir: string, deps: string[] = []): TaskNode {
  return {
    id,
    projectName: id.split('#')[0]!,
    projectDir,
    taskName: 'build',
    config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
    deps,
    requested: false,
  } as unknown as TaskNode
}

it('a window opened while a re-check awaits keeps its project checked', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-window-race-'))
  const lib = path.join(root, 'lib')
  await mkdir(path.join(lib, 'src'), { recursive: true })
  const file = path.join(lib, 'src/a')
  writeFileSync(file, 'A\n')
  const nodes = new Map<string, TaskNode>([
    ['lib#build', node('lib#build', lib)],
    ['app#build', node('app#build', path.join(root, 'app'), ['lib#build'])],
    ['web#build', node('web#build', path.join(root, 'web'), ['lib#build'])],
  ])
  const windows = commandWindows()
  const keyed = new KeyedTasks(nodes, 0, 0, windows)
  // The fact's digest is its file's as read: a hash finds it unmoved.
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => 'A' } },
  }
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  keyed.dispatched(args('lib#build'))
  const ctime = lstatSync(file).ctimeMs
  // Read in its own tick: judged by its bytes, so the check awaits a hash.
  keyed.ran(args('lib#build'), { facts: [{ path: file, digest: 'A', since: ctime }] }, ctime + 1)

  let now = 1_000
  setFsClockLag(0)
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const checking = keyed.moved(args('app#build'))
    // While it awaits, lib#gen starts: its command may write lib.
    now = 1_005
    const close = windows.open('lib#gen', lib, 'project')
    expect(await checking).toBeUndefined()
    now = 1_010
    clock.mockRestore()
    await Bun.sleep(20)
    writeFileSync(file, 'B\n')
    close()
    // Before the fix: lib#build left the checked set, and web's save took B.
    expect((await keyed.moved(args('web#build')))?.file).toBe(file)
  } finally {
    clock.mockRestore()
  }
})

it("a hit's input written after git listed it, before its key, has moved", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-window-race-'))
  const app = path.join(root, 'app')
  await mkdir(path.join(app, 'src'), { recursive: true })
  const file = path.join(app, 'src/a')
  const nodes = new Map<string, TaskNode>([['app#build', node('app#build', app)]])
  // Git vouched for the file's OID here; a `setup` hook or an editor wrote it after.
  const enumeratedAtMs = Date.now()
  await Bun.sleep(20)
  writeFileSync(file, 'EDITED\n')
  await Bun.sleep(50)
  const keyed = new KeyedTasks(nodes, fsClockNow(root), Date.now())
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cleanOutputs: false,
    cache: { memo: { hashFile: async () => 'EDITED' } },
    gitFilesCache: {
      enumeratedAtMs,
      oidsFor: () => undefined,
      identityOf: () => undefined,
      writtenAtMs: () => undefined,
      droppedAtMs: () => 0,
    },
  }
  const args = { node: nodes.get('app#build')!, run, executor: {} } as unknown as ExecuteArgs
  keyed.dispatched(args)
  keyed['keyed'].get('app#build')!.files = Promise.resolve({
    files: [file],
    added: () => undefined,
    listings: [],
  })
  // Before the fix: judged from the key's time, it had not moved, and the
  // hit's restore stayed newer than the edit.
  keyed.restoredLate(args)
  keyed.killed(args)
  expect(await keyed.movedKeepers()).toEqual([args])
})

function hitOver(root: string, memo: string, writtenAtMs: () => number | undefined) {
  return {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => memo } },
    gitFilesCache: {
      enumeratedAtMs: Date.now(),
      oidsFor: () => undefined,
      identityOf: () => undefined,
      writtenAtMs,
      droppedAtMs: () => 0,
    },
  }
}

it("a dependency's output its restore wrote after git's listing, before a hit's key, has not moved", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-window-race-'))
  const app = path.join(root, 'app')
  await mkdir(path.join(app, 'gen'), { recursive: true })
  const file = path.join(app, 'gen/g')
  const nodes = new Map<string, TaskNode>([
    ['app#build', node('app#build', app)],
    ['app#test', node('app#test', app, ['app#build'])],
  ])
  let marked: number | undefined
  const run = hitOver(root, 'GEN', () => marked)
  const keysFrom = fsClockNow(root)
  const keysFromMs = Date.now()
  await Bun.sleep(20)
  // app#gen's hit restores gen/g and marks it; app#build's key then hashes those bytes.
  writeFileSync(file, 'GEN\n')
  marked = Date.now()
  await Bun.sleep(20)
  const keyed = new KeyedTasks(nodes, keysFrom, keysFromMs)
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  keyed.dispatched(args('app#build'))
  keyed.keyedNow(args('app#build'))
  keyed['keyed'].get('app#build')!.files = Promise.resolve({
    files: [file],
    added: () => undefined,
    listings: [],
  })
  // Before the fix: judged from git's listing, app#test's save was withheld.
  expect(await keyed.moved(args('app#test'))).toBeUndefined()
})

it("an untracked input no run wrote, edited after git's listing, before a hit's key, has moved", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-window-race-'))
  const app = path.join(root, 'app')
  await mkdir(path.join(app, 'gen'), { recursive: true })
  const file = path.join(app, 'gen/g')
  const nodes = new Map<string, TaskNode>([
    ['app#build', node('app#build', app)],
    ['app#test', node('app#test', app, ['app#build'])],
  ])
  const run = hitOver(root, 'EDITED', () => undefined)
  const keysFrom = fsClockNow(root)
  const keysFromMs = Date.now()
  await Bun.sleep(20)
  // An editor; another task's key may have hashed it before, and this key reused that.
  writeFileSync(file, 'EDITED\n')
  await Bun.sleep(20)
  const keyed = new KeyedTasks(nodes, keysFrom, keysFromMs)
  const args = (id: string) =>
    ({ node: nodes.get(id)!, run, executor: {} }) as unknown as ExecuteArgs
  keyed.dispatched(args('app#build'))
  keyed.keyedNow(args('app#build'))
  keyed['keyed'].get('app#build')!.files = Promise.resolve({
    files: [file],
    added: () => undefined,
    listings: [],
  })
  expect((await keyed.moved(args('app#test')))?.file).toBe(file)
})
