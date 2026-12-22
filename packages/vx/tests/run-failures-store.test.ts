// A failed run's kept output lives in cache.db's `failures` (v50), beside
// the run's rows: `vx last` reads it back, `vx last --sql` can query it,
// the newest 50 failed runs are kept, and nothing is written beside the
// index.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { indexDb, Cache } from '../src/cache/index.js'
import { runHistory } from '../src/history/index.js'
import { runFailures, writeRunFailures } from '../src/orchestrator/run-failures.js'
import type { TaskOutcome } from '../src/graph/index.js'

let cacheDir: string
let cache: Cache
beforeEach(() => {
  cacheDir = mkdtempSync(path.join(os.tmpdir(), 'vx-run-failures-'))
  cache = new Cache(cacheDir)
})
afterEach(() => {
  cache.close()
  rmSync(cacheDir, { recursive: true, force: true })
})

const outcome = (extra: Partial<TaskOutcome> = { inputMoved: 'src/a.ts' }): TaskOutcome =>
  ({
    node: {
      id: 'a#b',
      projectName: 'a',
      taskName: 'b',
      projectDir: cacheDir,
      config: { exec: { command: 'false' } },
    },
    status: 'failed',
    exitCode: 1,
    ...extra,
  }) as unknown as TaskOutcome

const failed = (runId: string, o = outcome()): void => {
  const db = indexDb(cache)
  db.run(
    `INSERT INTO invocations (run_id, command, requested_tasks, cache_policy, concurrency,
       started_at, ended_at, total_duration_ms, task_count, failed_count, hit_count,
       hit_local_count, hit_remote_count, exit_ok, ci, vx_version)
     VALUES (?, 'vx run b', '[]', 'full', 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 'test')`,
    [runId],
  )
  runHistory(cache).recordRun({
    hash: '',
    runId,
    project: 'a',
    task: 'b',
    status: 'failed',
    exitCode: 1,
    durationMs: 0,
    startedAt: 0,
    endedAt: 0,
  })
  writeRunFailures(
    cache,
    runId,
    [o],
    (m) => {
      throw new Error(m)
    },
    cacheDir,
  )
}

it('a failed task reads back what its run kept, from cache.db only', () => {
  failed('r1')
  expect(runFailures(indexDb(cache))?.tasks).toEqual([
    { taskId: 'a#b', dir: '.', exitCode: 1, inputMoved: 'src/a.ts', output: '', locations: [] },
  ])
  expect(indexDb(cache).query('SELECT run_id, task_id, input_moved FROM failures').all()).toEqual([
    { run_id: 'r1', task_id: 'a#b', input_moved: 'src/a.ts' },
  ])
  expect(readdirSync(cacheDir)).not.toContain('failures')
})

it('a failed task its run kept nothing of reads empty output', () => {
  failed('r1')
  indexDb(cache).run('DELETE FROM failures')
  expect(runFailures(indexDb(cache), 'r1')?.tasks.map((t) => [t.taskId, t.output])).toEqual([
    ['a#b', ''],
  ])
})

it('keeps the newest 50 failed runs', () => {
  for (let i = 1; i <= 52; i++) failed(`r${String(i).padStart(3, '0')}`)
  const runs = indexDb(cache)
    .query('SELECT DISTINCT run_id FROM failures ORDER BY run_id')
    .all() as { run_id: string }[]
  expect(runs.length).toBe(50)
  expect([runs[0]!.run_id, runs[49]!.run_id]).toEqual(['r003', 'r052'])
})

// 20 packages failing with 60 KB each held 70 MB after 50 runs.
it('keeps at most 8 MB of failed output, and always the newest run whole', () => {
  const run = (id: string, mb: number) =>
    failed(id, outcome({ failedOutput: 'x'.repeat(mb * 1024 * 1024) }))
  const kept = () =>
    (
      indexDb(cache).query('SELECT DISTINCT run_id AS id FROM failures ORDER BY id').all() as {
        id: string
      }[]
    ).map((r) => r.id)
  for (let i = 1; i <= 5; i++) run(`r${i}`, 3)
  expect(kept()).toEqual(['r4', 'r5'])
  run('r6', 9)
  expect(kept()).toEqual(['r6'])
  // One that printed little drops the 9 MB one, not itself.
  run('r7', 1)
  expect(kept()).toEqual(['r7'])
})

// A task failed by its sandbox alone (a write that landed, a config file
// it made) printed nothing: `vx last --log` said so and dropped the reason
// its block showed (2026-12-14).
it('a task its sandbox failed keeps the sandbox lines', () => {
  const line = `openat(${cacheDir}/x\u001b]0;t\u0007) = a write no grant covers`
  failed('r1', outcome({ sandbox: { violations: 3, lines: [line, line, 'vx: a note'] } }))
  expect(runFailures(indexDb(cache))?.tasks.map((t) => [t.output, t.locations])).toEqual([
    [
      `SANDBOX VIOLATIONS (1)\nopenat(${cacheDir}/x\\x1b]0;t\\x07) = a write no grant covers\nvx: a note\n`,
      [],
    ],
  ])
})
