// The judge hashed every non-directory it was told of: a named pipe made in
// a watched folder (no writer) blocked its open, and `vx watch` hung for good.

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { fsClockNow } from '../src/memo/index.js'
import { ChangeJudge } from '../src/cli/watch-judge.js'

it('a named pipe is judged without opening it, and an edit beside it is a change', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-fifo-')))
  let writer: ReturnType<typeof Bun.spawn> | undefined
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
    const file = path.join(root, 'a.txt')
    const pipe = path.join(root, 'pipe')
    await writeFile(file, 'one\n')
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => false,
      uncached: () => new Set(),
    })
    judge.seed(file)
    judge.seed(pipe)
    expect(Bun.spawnSync(['mkfifo', pipe]).exitCode).toBe(0)
    await writeFile(file, 'two\n')
    judge.pending.set(pipe, 'pipe')
    judge.pending.set(file, 'a.txt')
    // A writer a second on, so a judge that opens the pipe fails here
    // rather than hanging the suite: its open meets the writer's, which
    // then exits. Unread, the writer's own open still waits.
    writer = Bun.spawn(['sh', '-c', `sleep 1; echo x > '${pipe}'`])
    expect(judge.judge()).toBe('a.txt')
    expect(judge.changed).toEqual([file])
    const ended = await Promise.race([
      writer.exited.then(() => true),
      Bun.sleep(1500).then(() => false),
    ])
    expect(ended).toBe(false)
  } finally {
    writer?.kill()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('a link to a named pipe behind a linked folder is judged without opening it', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-judge-fifo-')))
  let writer: ReturnType<typeof Bun.spawn> | undefined
  try {
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0)
    const ext = path.join(root, 'ext')
    const pipe = path.join(root, 'pipe')
    const link = path.join(root, 'vendor')
    await mkdir(ext)
    await writeFile(path.join(ext, 'a.txt'), 'one\n')
    await symlink(ext, link)
    const judge = new ChangeJudge({
      workspaceRoot: root,
      armedAt: fsClockNow(root),
      held: () => false,
      uncached: () => new Set(),
    })
    judge.seed(link)
    expect(Bun.spawnSync(['mkfifo', pipe]).exitCode).toBe(0)
    await symlink(pipe, path.join(ext, 'p'))
    judge.pending.set(link, 'vendor')
    writer = Bun.spawn(['sh', '-c', `sleep 1; echo x > '${pipe}'`])
    expect(judge.judge()).toBe('vendor')
    const ended = await Promise.race([
      writer.exited.then(() => true),
      Bun.sleep(1500).then(() => false),
    ])
    expect(ended).toBe(false)
  } finally {
    writer?.kill()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
