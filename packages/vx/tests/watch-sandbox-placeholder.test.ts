// A sandboxed task's literal write grant is bound as an empty file vx makes
// before the command and sweeps after it when the task never wrote it. Under
// the task's inputs (`src/scratch.txt` beside `src/**`), `vx watch` heard
// both as the user's edits: each run started another cycle, and an uncached
// task looped forever. Another task of the project running at once, with
// its inputs over the grant, read the placeholder as an input added under
// it: its entry was not saved, with advice to commit or exclude vx's file.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addedInput, resolveInputs } from '../src/cache/inputs.js'
import { ChangeJudge } from '../src/cli/watch-judge.js'
import { commandWindows } from '../src/orchestrator/index.js'
import { sandboxRequestFor, sweepPlaceholders } from '../src/sandbox/request.js'
import { isPlaceholder } from '../src/util/index.js'
import { gitInit } from './helpers/workspace.js'

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

async function setup() {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-watch-placeholder-')))
  const dir = path.join(root, 'app')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  const judge = new ChangeJudge({
    workspaceRoot: root,
    armedAt: 0,
    held: () => false,
    uncached: () => new Set(),
    existedAtArm: new Set(),
  })
  // A cycle running: a write no command of it made is the user's.
  judge.cycle = { from: 0, to: Infinity, windows: commandWindows() }
  return { dir, judge, scratch: path.join(dir, 'src', 'scratch.txt') }
}

it('a placeholder made and swept by a cycle starts no cycle', async () => {
  const { dir, judge, scratch } = await setup()
  const req = await sandboxRequestFor(
    { projectDir: dir },
    { allow: { write: ['src/scratch.txt'] } },
    root!,
    undefined,
  )
  judge.pending.set(scratch, 'app src/scratch.txt')
  judge.sawEvent(scratch)
  await sweepPlaceholders(req.placeholders)
  judge.sawEvent(scratch)
  expect(judge.judge()).toBeUndefined()
})

it('CONTROL: the task writing it, or the user, is a change', async () => {
  const { dir, judge, scratch } = await setup()
  const req = await sandboxRequestFor(
    { projectDir: dir },
    { allow: { write: ['src/scratch.txt'] } },
    root!,
    undefined,
  )
  await writeFile(scratch, 'written\n')
  await sweepPlaceholders(req.placeholders)
  judge.pending.set(scratch, 'app src/scratch.txt')
  judge.sawEvent(scratch)
  expect(judge.judge()).toBe('app src/scratch.txt')
})

it("another task's key re-check reads no placeholder as an added input", async () => {
  const { dir, scratch } = await setup()
  await writeFile(path.join(dir, 'src', 'a.txt'), 'a\n')
  gitInit(root!)
  const resolved = await resolveInputs({
    projectDir: dir,
    workspaceRoot: root!,
    inputs: { files: ['src/**'] },
    ownOutputs: [],
    nestedProjectDirs: [],
    envSource: {},
  })
  const listedAt = Date.now() - 1000
  await sandboxRequestFor(
    { projectDir: dir },
    { allow: { write: ['src/scratch.txt'] } },
    root!,
    undefined,
  )
  const keyed = new Set(resolved.files)
  // CONTROL: without the predicate, the placeholder reads as added.
  expect(addedInput(resolved.listings, keyed, listedAt)).toBe(scratch)
  expect(addedInput(resolved.listings, keyed, listedAt, isPlaceholder)).toBeUndefined()
})
