// What the run's look at the inputs says of a file written between git's
// listing and a hit's key.

import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import type { Logger } from '../src/report/index.js'
import type { ExecuteArgs, RunContext } from '../src/orchestrator/execute-task.js'
import { fsClockNow } from '../src/memo/index.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'

let root: string | undefined
afterEach(async () => {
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

/** What the run's end takes back once `args`' task is saved. */
async function dropped(keyed: KeyedTasks, args: ExecuteArgs): Promise<string[]> {
  const log = { warn: () => {}, info: () => {}, status: () => {} } as unknown as Logger
  keyed.saved(args, 'h', 0)
  return [...(await keyed.sweep(args.run as unknown as RunContext, log))]
}

function hitOver(root: string, memo: string, writtenAtMs: () => number | undefined) {
  return {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => memo }, discard: async () => {} },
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
  expect(await dropped(keyed, args('app#test'))).toEqual([])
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
  expect(await dropped(keyed, args('app#test'))).toEqual(['app#test'])
})
