// Every save looked at the files of each task under it: on a one-project
// chain N² stats, a 10,000-task chain 89 s cold. One look at a file answers
// for every entry of the run whose command had ended by then.

import * as fs from 'node:fs'
import { lstatSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { commandWindows } from '../src/orchestrator/command-windows.js'
import type { Logger } from '../src/report/index.js'
import type { ExecuteArgs, RunContext } from '../src/orchestrator/execute-task.js'
import { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

const N = 300

it('a file the tasks share is looked at once for all their entries, however many read it', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-chain-'))
  const dir = path.join(root, 'a')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  const file = path.join(dir, 'src/a')
  writeFileSync(file, 'A\n')
  const nodes = new Map<string, TaskNode>()
  for (let i = 0; i < N; i++) {
    const id = `a#t${i}`
    nodes.set(id, {
      id,
      projectName: 'a',
      projectDir: dir,
      taskName: `t${i}`,
      config: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] } },
      deps: i === 0 ? [] : [`a#t${i - 1}`],
      requested: false,
    } as unknown as TaskNode)
  }
  const windows = commandWindows()
  const keyed = new KeyedTasks(nodes, 0, 0, windows)
  const run = {
    workspaceRoot: root,
    cacheDir: root,
    cache: { memo: { hashFile: async () => 'A' } },
  }
  const args = (i: number) =>
    ({ node: nodes.get(`a#t${i}`)!, run, executor: {} }) as unknown as ExecuteArgs
  // Read well before any task took its key: judged by its ctime alone.
  const since = lstatSync(file).ctimeMs + 10_000
  const stats = spyOn(fs, 'lstatSync')
  try {
    for (let i = 0; i < N; i++) {
      // The task's command: a window over the project, as each task's is.
      const close = windows.open(`a#t${i}`, dir, 'project')
      keyed.dispatched(args(i))
      keyed.ran(args(i), { facts: [{ path: file, digest: 'A', since }] }, since)
      close()
      keyed.saved(args(i), `h${i}`, 0)
    }
    const log = { warn: () => {}, info: () => {}, status: () => {} } as unknown as Logger
    expect([...(await keyed.sweep(run as unknown as RunContext, log))]).toEqual([])
    expect(stats.mock.calls.filter(([p]) => p === file).length).toBe(1)
  } finally {
    stats.mockRestore()
  }
})
