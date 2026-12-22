import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { indexDb, Cache } from '../src/cache/index.js'
import {
  type InvocationRecord,
  type RunRecord,
  keepKeyRows,
  runHistory,
  cacheKeyDiff,
  type CacheKeyDiff,
  inputWriters,
  rootCauses,
  explainCacheKey as explainCacheKeyQuery,
  getInvocation,
  getRun,
  listInvocations,
  latestRunId,
  listRuns,
  whyDidThisRerun as whyDidThisRerunQuery,
} from '../src/history/index.js'
import { diffKeyComponents } from '../src/history/metrics.js'

function mkRun(
  args: Partial<RunRecord> & { hash: string; project: string; task: string },
): RunRecord {
  return {
    hash: args.hash,
    project: args.project,
    task: args.task,
    status: args.status ?? 'success',
    exitCode: args.exitCode ?? 0,
    durationMs: args.durationMs ?? 100,
    forwardArgs: [],
    startedAt: args.startedAt ?? Date.now() - 1000,
    endedAt: args.endedAt ?? Date.now() - 900,
    runId: args.runId ?? 'r-1',
    cpuMs: 50,
    peakRssBytes: 0,
    wallclockStartNs: 0n,
    wallclockEndNs: 0n,
    cacheHit: args.cacheHit ?? false,
    ...(args.attempts !== undefined ? { attempts: args.attempts } : {}),
    ...(args.blockedBy !== undefined ? { blockedBy: args.blockedBy } : {}),
    ...(args.timedOut !== undefined ? { timedOut: args.timedOut } : {}),
    ...(args.sandboxViolations !== undefined ? { sandboxViolations: args.sandboxViolations } : {}),
    ...(args.notReady !== undefined ? { notReady: args.notReady } : {}),
    ...(args.allowed !== undefined ? { allowed: args.allowed } : {}),
    ...(args.cached !== undefined ? { cached: args.cached } : {}),
  }
}

function mkInvocation(args: Partial<InvocationRecord> & { runId: string }): InvocationRecord {
  return {
    runId: args.runId,
    command: args.command ?? 'vx run build',
    requestedTasks: args.requestedTasks ?? JSON.stringify(['build']),
    cachePolicy: args.cachePolicy ?? 'local:rw,remote:rw',
    concurrency: args.concurrency ?? 8,
    flow: args.flow ?? 'broad',
    startedAt: args.startedAt ?? 1000,
    endedAt: args.endedAt ?? 1100,
    totalDurationMs: args.totalDurationMs ?? 100,
    taskCount: args.taskCount ?? 1,
    failedCount: args.failedCount ?? 0,
    hitCount: args.hitCount ?? 0,
    hitLocalCount: args.hitLocalCount ?? 0,
    hitRemoteCount: args.hitRemoteCount ?? 0,
    upToDateCount: 0,
    restoredLocalCount: 0,
    restoredRemoteCount: 0,
    exitOk: args.exitOk ?? true,
    commitSha: args.commitSha ?? 'abc123',
    branch: args.branch ?? 'main',
    dirty: args.dirty ?? false,
    ci: args.ci ?? false,
    ciProvider: args.ciProvider ?? null,
    host: args.host ?? 'box',
    os: args.os ?? 'linux',
    arch: args.arch ?? 'x64',
    vxVersion: args.vxVersion ?? '0.0.0',
  }
}

/** Write entry_inputs rows directly — the diff reads them by entry hash. */
function seedEntryInputs(
  cache: Cache,
  entryHash: string,
  rows: { kind: string; name: string; hash: string }[],
): void {
  const db = indexDb(cache)
  // entry_inputs has an FK to entries(hash); satisfy it with a stub row.
  db.query(
    `INSERT OR IGNORE INTO entries(hash, project, task, command, exit_code, duration_ms, size_bytes, created_at, accessed_at)
     VALUES (?, 'pkg', 'test', 'cmd', 0, 0, 0, 0, 0)`,
  ).run(entryHash)
  db.query('INSERT OR IGNORE INTO entry_inputs(entry_hash, components) VALUES (?, ?)').run(
    entryHash,
    JSON.stringify(rows.map((r) => [r.kind, r.name, r.hash])),
  )
}

function withCache(fn: (cache: Cache) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), 'vx-metrics-q-'))
  const cache = new Cache(dir)
  try {
    fn(cache)
  } finally {
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('listRuns', () => {
  it('orders newest recorded first and applies limit', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns([
        mkRun({ hash: 'h1', project: 'pkg', task: 'build', startedAt: 1000 }),
        mkRun({ hash: 'h2', project: 'pkg', task: 'build', startedAt: 2000 }),
        mkRun({ hash: 'h3', project: 'pkg', task: 'build', startedAt: 3000 }),
      ])
      const rows = listRuns(indexDb(cache), { limit: 2 })
      expect(rows.length).toBe(2)
      expect(rows[0]!.hash).toBe('h3')
      expect(rows[1]!.hash).toBe('h2')
    })
  })

  it('filters by project + task + runId', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns([
        mkRun({ hash: 'h1', project: 'pkg', task: 'build', runId: 'r-1' }),
        mkRun({ hash: 'h2', project: 'pkg', task: 'test', runId: 'r-1' }),
        mkRun({ hash: 'h3', project: 'other', task: 'build', runId: 'r-2' }),
      ])
      expect(listRuns(indexDb(cache), { project: 'pkg' }).length).toBe(2)
      expect(listRuns(indexDb(cache), { task: 'build' }).length).toBe(2)
      expect(listRuns(indexDb(cache), { runId: 'r-1' }).length).toBe(2)
      expect(listRuns(indexDb(cache), { project: 'pkg', task: 'test' }).length).toBe(1)
    })
  })

  it('clamps the limit, so 0 is not "no rows" and -1 is not "every row"', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns(
        Array.from({ length: 12 }, (_, i) =>
          mkRun({ hash: `h${i}`, project: 'pkg', task: 'build', startedAt: 1000 + i }),
        ),
      )
      // SQLite reads LIMIT 0 as none and LIMIT -1 as unbounded, so an
      // unclamped caller-supplied number is two different wrong answers.
      expect(listRuns(indexDb(cache), { limit: 0 }).length).toBe(1)
      expect(listRuns(indexDb(cache), { limit: -1 }).length).toBe(1)
      // And the default is high enough that a list view sees a real page.
      expect(listRuns(indexDb(cache)).length).toBe(12)
    })
  })

  it('reads a pre-column NULL as null, and a bigint back as a decimal string', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns([
        mkRun({ hash: 'h1', project: 'pkg', task: 'build', startedAt: 1000 }),
      ])
      // `cacheHit`/`cached` are documented as null on rows older than the
      // column. Boolean(null) is false — which reads as "this task declares
      // a cache block and missed", a claim the row does not make.
      indexDb(cache)
        .query(
          'UPDATE main.runs SET cache_hit = NULL, cached = NULL, wallclock_start_ns = 1500000000000',
        )
        .run()
      const row = listRuns(indexDb(cache))[0]!
      expect(row.cacheHit).toBeNull()
      expect(row.cached).toBeNull()
      // The ns columns cross the wire as decimal STRINGS, never as numbers:
      // the row's own comment says bigints are not JSON-safe and the client
      // is to call BigInt/Number on them. (Measured while writing this: the
      // read is already a JS number — bun:sqlite is not in safeIntegers
      // mode — so the value would also lose precision above 2^53. It cannot
      // get there: these are ns RELATIVE to run t=0, and 2^53 ns is 104 days
      // of run time. The `bigint` annotation the raw row carried was simply
      // false, and is corrected alongside this.)
      expect(row.wallclockStartNs).toBe('1500000000000')
    })
  })

  describe('the reason columns (v27)', () => {
    it('round-trip each reason, and read null where none applies', () => {
      withCache((cache) => {
        runHistory(cache).recordRuns([
          mkRun({ hash: '', project: 'p', task: 'skip', status: 'skipped', blockedBy: 'p#lib' }),
          mkRun({
            hash: 'h1',
            project: 'p',
            task: 'slow',
            status: 'failed',
            exitCode: 143,
            timedOut: true,
          }),
          mkRun({
            hash: 'h2',
            project: 'p',
            task: 'box',
            status: 'failed',
            exitCode: 1,
            sandboxViolations: 2,
          }),
          mkRun({
            hash: '',
            project: 'p',
            task: 'dev',
            status: 'failed',
            exitCode: 2,
            notReady: 'exited',
          }),
          mkRun({ hash: 'h3', project: 'p', task: 'plain', status: 'failed', exitCode: 3 }),
          mkRun({
            hash: 'h4',
            project: 'p',
            task: 'deploy',
            status: 'failed',
            exitCode: 3,
            allowed: true,
          }),
        ])
        const byTask = new Map(listRuns(indexDb(cache), { project: 'p' }).map((r) => [r.task, r]))
        expect(byTask.get('skip')?.blockedBy).toBe('p#lib')
        expect(byTask.get('slow')?.timedOut).toBe(true)
        expect(byTask.get('box')?.sandboxViolations).toBe(2)
        expect(byTask.get('dev')?.notReady).toBe('exited')
        expect(byTask.get('deploy')?.allowed).toBe(true)
        expect(byTask.get('plain')?.allowed).toBe(false)
        const plain = byTask.get('plain')!
        expect([plain.blockedBy, plain.timedOut, plain.sandboxViolations, plain.notReady]).toEqual([
          null,
          null,
          null,
          null,
        ])
      })
    })
  })
})

describe('listInvocations', () => {
  it('reads the invocations table newest-first with the richer detail shape', () => {
    withCache((cache) => {
      runHistory(cache).recordRunBundle({
        runs: [mkRun({ hash: 'h1', project: 'pkg', task: 'build', runId: 'r-1' })],
        invocation: mkInvocation({
          runId: 'r-1',
          startedAt: 1000,
          endedAt: 1300,
          taskCount: 2,
          failedCount: 1,
          totalDurationMs: 300,
        }),
      })
      runHistory(cache).recordRunBundle({
        runs: [mkRun({ hash: 'h3', project: 'pkg', task: 'build', runId: 'r-2' })],
        invocation: mkInvocation({
          runId: 'r-2',
          startedAt: 2000,
          hitCount: 1,
          hitLocalCount: 1,
        }),
      })
      const rows = listInvocations(indexDb(cache))
      expect(rows.length).toBe(2)
      // newest first
      expect(rows[0]!.runId).toBe('r-2')
      const r1 = rows.find((r) => r.runId === 'r-1')!
      expect(r1.taskCount).toBe(2)
      expect(r1.failedCount).toBe(1)
      expect(r1.totalDurationMs).toBe(300)
      // richer detail superset
      expect(r1.branch).toBe('main')
      expect(r1.requestedTasks).toEqual(['build'])
      const r2 = rows.find((r) => r.runId === 'r-2')!
      expect(r2.hitCount).toBe(1)
      expect(r2.hitLocalCount).toBe(1)
    })
  })

  it('caps the list at its limit', () => {
    withCache((cache) => {
      for (let i = 0; i < 5; i++) {
        runHistory(cache).recordRunBundle({
          runs: [mkRun({ hash: `h${i}`, project: 'pkg', task: 'build', runId: `r-${i}` })],
          invocation: mkInvocation({ runId: `r-${i}`, startedAt: 1000 + i }),
        })
      }
      expect(listInvocations(indexDb(cache), { limit: 2 }).length).toBe(2)
    })
  })
})

describe('getInvocation', () => {
  it('round-trips a recorded invocation, camelCased with parsed booleans/JSON', () => {
    withCache((cache) => {
      runHistory(cache).recordRunBundle({
        runs: [mkRun({ hash: 'h1', project: 'pkg', task: 'build', runId: 'r-1' })],
        invocation: mkInvocation({
          runId: 'r-1',
          command: 'vx run build test --all',
          requestedTasks: JSON.stringify(['build', 'test']),
          dirty: true,
          ci: true,
          ciProvider: 'gitlab',
          exitOk: false,
        }),
      })
      const inv = getInvocation(indexDb(cache), 'r-1')!
      expect(inv.command).toBe('vx run build test --all')
      expect(inv.requestedTasks).toEqual(['build', 'test'])
      expect(inv.dirty).toBe(true)
      expect(inv.ci).toBe(true)
      expect(inv.ciProvider).toBe('gitlab')
      expect(inv.exitOk).toBe(false)
    })
  })

  it('returns null for an unknown runId', () => {
    withCache((cache) => {
      expect(getInvocation(indexDb(cache), 'nope')).toBeNull()
    })
  })
})

describe('cacheKeyDiff', () => {
  it('names the changed / added / removed components vs the previous run', () => {
    withCache((cache) => {
      // Previous run of pkg#test → hash hPrev
      runHistory(cache).recordRun(
        mkRun({ hash: 'hPrev', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      seedEntryInputs(cache, 'hPrev', [
        { kind: 'file', name: 'src/a.ts', hash: 'oidA1' },
        { kind: 'file', name: 'src/stable.ts', hash: 'oidStable' },
        { kind: 'env', name: 'NODE_ENV', hash: 'development' },
        { kind: 'env', name: 'OLD_ONLY', hash: 'gone' },
      ])
      // This run of pkg#test → hash hCur
      runHistory(cache).recordRun(
        mkRun({ hash: 'hCur', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      seedEntryInputs(cache, 'hCur', [
        { kind: 'file', name: 'src/a.ts', hash: 'oidA2' }, // changed
        { kind: 'file', name: 'src/stable.ts', hash: 'oidStable' }, // unchanged
        { kind: 'env', name: 'NODE_ENV', hash: 'production' }, // changed
        { kind: 'file', name: 'src/new.ts', hash: 'oidNew' }, // added
      ])

      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.found).toBe(true)
      expect(diff.previousRunId).toBe('r-1')
      expect(diff.unchangedCount).toBe(1) // src/stable.ts

      const byName = new Map(diff.entries.map((e) => [`${e.kind}:${e.name}`, e]))
      expect(byName.get('file:src/a.ts')).toEqual({
        kind: 'file',
        name: 'src/a.ts',
        change: 'changed',
        before: 'oidA1',
        after: 'oidA2',
      })
      expect(byName.get('env:NODE_ENV')).toEqual({
        kind: 'env',
        name: 'NODE_ENV',
        change: 'changed',
        before: 'development',
        after: 'production',
      })
      expect(byName.get('file:src/new.ts')).toEqual({
        kind: 'file',
        name: 'src/new.ts',
        change: 'added',
        before: null,
        after: 'oidNew',
      })
      expect(byName.get('env:OLD_ONLY')).toEqual({
        kind: 'env',
        name: 'OLD_ONLY',
        change: 'removed',
        before: 'gone',
        after: null,
      })
      // exactly those four diffs, nothing else
      expect(diff.entries.length).toBe(4)
    })
  })

  it('first run of a task → found, no previous, empty diff', () => {
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hOnly', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      seedEntryInputs(cache, 'hOnly', [{ kind: 'file', name: 'src/a.ts', hash: 'oid' }])
      const diff = cacheKeyDiff(indexDb(cache), 'r-1', 'pkg#test')
      expect(diff.found).toBe(true)
      expect(diff.previousRunId).toBeNull()
      expect(diff.entries).toEqual([])
    })
  })

  it('same hash across two runs → found, empty diff (nothing changed)', () => {
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hSame', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hSame', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      seedEntryInputs(cache, 'hSame', [{ kind: 'file', name: 'src/a.ts', hash: 'oid' }])
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.found).toBe(true)
      expect(diff.previousRunId).toBe('r-1')
      expect(diff.entries).toEqual([])
    })
  })

  it('returns found=false for an unknown runId + taskId', () => {
    withCache((cache) => {
      const diff = cacheKeyDiff(indexDb(cache), 'nope', 'pkg#test')
      expect(diff.found).toBe(false)
      expect(diff.entries).toEqual([])
    })
  })

  it('skips a previous run that recorded NO key — the same guard `why` has', () => {
    // `whyDidThisRerun` restricts the previous-run lookup to rows that
    // recorded a key, and every mutation of THAT copy is caught. This
    // function has the identical restriction and its own comment explaining
    // why — a `hash = ''` row would resolve the `prev.hash === this_.hash`
    // branch and answer "same inputs" for two runs that never had a key —
    // and nothing held it. Two copies of one rule, one of them free.
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hA', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      // A skipped row in between: recorded, but with no key.
      runHistory(cache).recordRun(
        mkRun({
          hash: '',
          project: 'pkg',
          task: 'test',
          runId: 'r-2',
          status: 'skipped',
          startedAt: 2000,
        }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hB', project: 'pkg', task: 'test', runId: 'r-3', startedAt: 3000 }),
      )
      seedEntryInputs(cache, 'hA', [{ kind: 'file', name: 'a.ts', hash: 'x1' }])
      seedEntryInputs(cache, 'hB', [{ kind: 'file', name: 'a.ts', hash: 'x2' }])

      const diff = cacheKeyDiff(indexDb(cache), 'r-3', 'pkg#test')
      // The comparison is against r-1, the last run that HAD a key — not
      // against the keyless r-2 sitting between them.
      expect(diff.previousRunId).toBe('r-1')
      expect(diff.entries).toEqual([
        { kind: 'file', name: 'a.ts', change: 'changed', before: 'x1', after: 'x2' },
      ])
    })
  })

  it('identifies a component by kind AND name, not by name alone', () => {
    // The two sides are joined on a composite key. Keyed by name alone, a
    // `file` and an `env` component sharing a name collide and one silently
    // replaces the other; concatenated without a separator, `kind:'fil'
    // name:'ex'` and `kind:'file' name:'x'` are the same key.
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hO', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hN', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      seedEntryInputs(cache, 'hO', [
        { kind: 'file', name: 'x', hash: 'f-old' },
        { kind: 'env', name: 'x', hash: 'e-same' },
        { kind: 'fil', name: 'ex', hash: 's-same' },
      ])
      seedEntryInputs(cache, 'hN', [
        { kind: 'file', name: 'x', hash: 'f-new' },
        { kind: 'env', name: 'x', hash: 'e-same' },
        { kind: 'fil', name: 'ex', hash: 's-same' },
      ])
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      // Only the file component moved; the other two are unchanged and must
      // be counted, not collapsed into it.
      expect(diff.entries).toEqual([
        { kind: 'file', name: 'x', change: 'changed', before: 'f-old', after: 'f-new' },
      ])
      expect(diff.unchangedCount).toBe(2)
    })
  })

  it('orders entries by kind, then name', () => {
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hO2', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hN2', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      // MIXED CASE on purpose: the order a reader of `vx why` sees is
      // code-unit order (item 707), uppercase first. `entry_inputs` is keyed
      // PRIMARY KEY (entry_hash, kind, name), so the scan already returns
      // SQLite's BINARY order, the same one; the sort itself is held by the
      // `diffKeyComponents` rows below, whose input arrives unsorted.
      seedEntryInputs(cache, 'hO2', [
        { kind: 'Zed', name: 'a', hash: 'z-old' },
        { kind: 'apple', name: 'm', hash: 'a-old' },
        { kind: 'Banana', name: 'z', hash: 'b-old' },
      ])
      seedEntryInputs(cache, 'hN2', [
        { kind: 'Zed', name: 'a', hash: 'z-new' },
        { kind: 'apple', name: 'm', hash: 'a-new' },
        { kind: 'Banana', name: 'z', hash: 'b-new' },
      ])
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.entries.map((e) => `${e.kind}/${e.name}`)).toEqual([
        'Banana/z',
        'Zed/a',
        'apple/m',
      ])
    })
  })

  it('orders entries of one kind by name, in the same collation', () => {
    // The row above holds the kind order; this one the name order within a
    // kind, which it never reaches (its kinds are distinct).
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hO3', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hN3', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      seedEntryInputs(cache, 'hO3', [
        { kind: 'file', name: 'b.ts', hash: 'b-old' },
        { kind: 'file', name: 'Z.ts', hash: 'z-old' },
        { kind: 'file', name: 'a.ts', hash: 'a-old' },
      ])
      seedEntryInputs(cache, 'hN3', [
        { kind: 'file', name: 'b.ts', hash: 'b-new' },
        { kind: 'file', name: 'Z.ts', hash: 'z-new' },
        { kind: 'file', name: 'a.ts', hash: 'a-new' },
      ])
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.entries.map((e) => e.name)).toEqual(['Z.ts', 'a.ts', 'b.ts'])
    })
  })

  // The join alone (item 703), on components the
  // key fold captured in fold order, not sorted. Code-unit order (item 707):
  // `Z` before `a`, and `f` before `é`, which `localeCompare` reverses in
  // every locale, so either the old collation or no sort at all goes red.
  it('diffKeyComponents orders by kind, then name, in code units, whatever order it is given', () => {
    const before = [
      { kind: 'file', name: 'é.ts', hash: '1' },
      { kind: 'env', name: 'B', hash: '1' },
      { kind: 'file', name: 'a.ts', hash: '1' },
      { kind: 'file', name: 'Z.ts', hash: '1' },
      { kind: 'file', name: 'f.ts', hash: '1' },
      { kind: 'Upstream', name: 'x#build', hash: '1' },
    ]
    const after = before.map((c) => ({ ...c, hash: '2' })).reverse()
    const { entries, unchangedCount } = diffKeyComponents(before, after)
    expect(entries.map((e) => `${e.kind}/${e.name}`)).toEqual([
      'Upstream/x#build',
      'env/B',
      'file/Z.ts',
      'file/a.ts',
      'file/f.ts',
      'file/é.ts',
    ])
    expect(unchangedCount).toBe(0)
  })

  it('diffKeyComponents names changed, added and removed, and counts the rest', () => {
    const before = [
      { kind: 'file', name: 'gone.ts', hash: 'g' },
      { kind: 'file', name: 'same.ts', hash: 's' },
      { kind: 'file', name: 'edit.ts', hash: 'e1' },
    ]
    const after = [
      { kind: 'file', name: 'new.ts', hash: 'n' },
      { kind: 'file', name: 'edit.ts', hash: 'e2' },
      { kind: 'file', name: 'same.ts', hash: 's' },
    ]
    expect(diffKeyComponents(before, after)).toEqual({
      entries: [
        { kind: 'file', name: 'edit.ts', change: 'changed', before: 'e1', after: 'e2' },
        { kind: 'file', name: 'gone.ts', change: 'removed', before: 'g', after: null },
        { kind: 'file', name: 'new.ts', change: 'added', before: null, after: 'n' },
      ],
      unchangedCount: 1,
    })
  })

  it('says so when the key changed but no component did', () => {
    // Both sides have fingerprints and every component matches, yet the
    // task hash differs — the key folds things `entry_inputs` does not
    // record. The note is the only thing that tells a reader that.
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hSame1', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hSame2', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      seedEntryInputs(cache, 'hSame1', [{ kind: 'file', name: 'a.ts', hash: 'same' }])
      seedEntryInputs(cache, 'hSame2', [{ kind: 'file', name: 'a.ts', hash: 'same' }])
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.entries).toEqual([])
      expect(diff.unchangedCount).toBe(1)
      expect(diff.note).toBe('cache key changed but no component-level difference was recorded')
    })
  })

  it("names the uncached case when ONE side's fingerprints are gone", () => {
    // Two separate claims the existing pruned row cannot make: it prunes
    // BOTH sides (so `||` and `&&` agree), and its task is cached (so the
    // uncached sentence never renders). An uncached task saves no entry, so
    // it keeps no fingerprints, which is a different thing to tell the
    // reader than "the entry was pruned". Its key is its `inputs` (#3671),
    // not every file in its project.
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'hK1', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hK2', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      // Only the PREVIOUS side keeps its rows.
      seedEntryInputs(cache, 'hK1', [{ kind: 'file', name: 'a.ts', hash: 'x1' }])
      indexDb(cache).query('UPDATE main.runs SET cached = 0').run()
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.entries).toEqual([])
      expect(diff.note).toBe(
        'without `cache: true` vx saves no entry for it, and its key rows were not kept (pruned, run on another machine, or an input moved before they were read), so only the key change is known',
      )
    })
  })

  // Inputs are a task's own, cached or not (M 2026-12-05): an uncached run
  // keeps its key rows, and `vx why` names the input that moved its key.
  it('names the changed input of an uncached task from its kept key rows', () => {
    withCache((cache) => {
      const rows = (h: string) => [
        { kind: 'file', name: 'src/a.ts', hash: h },
        { kind: 'file', name: 'src/b.ts', hash: 'b' },
      ]
      runHistory(cache).recordRun(
        mkRun({
          hash: 'hU1',
          project: 'pkg',
          task: 'gen',
          runId: 'r-1',
          startedAt: 1000,
          cached: false,
        }),
      )
      keepKeyRows(indexDb(cache), new Map([['hU1', rows('a1')]]), 1000)
      runHistory(cache).recordRun(
        mkRun({
          hash: 'hU2',
          project: 'pkg',
          task: 'gen',
          runId: 'r-2',
          startedAt: 2000,
          cached: false,
        }),
      )
      keepKeyRows(indexDb(cache), new Map([['hU2', rows('a2')]]), 2000)
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#gen')
      expect(diff.entries.map((e) => [e.change, e.kind, e.name])).toEqual([
        ['changed', 'file', 'src/a.ts'],
      ])
      expect(diff.unchangedCount).toBe(1)
    })
  })

  it('degrades gracefully when fingerprint rows were pruned', () => {
    withCache((cache) => {
      // Two runs with different hashes but no entry_inputs rows recorded.
      runHistory(cache).recordRun(
        mkRun({ hash: 'hP', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
      )
      runHistory(cache).recordRun(
        mkRun({ hash: 'hC', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      )
      const diff = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test')
      expect(diff.found).toBe(true)
      expect(diff.previousRunId).toBe('r-1')
      expect(diff.entries).toEqual([])
      expect(diff.note).toBe(
        'cache key changed but input fingerprints are unavailable — the entry was pruned (or the row predates the `cached` column); only the key change is known',
      )
    })
  })

  it('names the run that failed, not a prune, when its side saved no entry (item 898)', () => {
    // `cli.md` names "the run failed and never saved one" as a cause; the
    // note blamed a prune for it. Each side in turn fails, the other keeps
    // its rows.
    const note = (failed: 'this' | 'previous') => {
      let out = ''
      withCache((cache) => {
        runHistory(cache).recordRun(
          mkRun({
            hash: 'hA',
            project: 'pkg',
            task: 'test',
            runId: 'r-1',
            startedAt: 1000,
            ...(failed === 'previous' ? { status: 'failed', exitCode: 1 } : {}),
          }),
        )
        runHistory(cache).recordRun(
          mkRun({
            hash: 'hB',
            project: 'pkg',
            task: 'test',
            runId: 'r-2',
            startedAt: 2000,
            ...(failed === 'this' ? { status: 'failed', exitCode: 1 } : {}),
          }),
        )
        seedEntryInputs(cache, failed === 'this' ? 'hA' : 'hB', [
          { kind: 'file', name: 'a.ts', hash: 'x' },
        ])
        out = cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test').note
      })
      return out
    }
    expect([note('this'), note('previous')]).toEqual([
      'cache key changed but input fingerprints are unavailable — this run ended failed and saved no entry; only the key change is known',
      'cache key changed but input fingerprints are unavailable — the previous run ended failed and saved no entry; only the key change is known',
    ])
  })

  it('diffs against the last run that saved an entry when the previous one failed', () => {
    // pass (hA) → fail (hB, no entry) → pass (hC): the fix is named against hA.
    withCache((cache) => {
      const run = (hash: string, runId: string, startedAt: number, failed = false) =>
        runHistory(cache).recordRun(
          mkRun({
            hash,
            project: 'pkg',
            task: 'test',
            runId,
            startedAt,
            ...(failed ? { status: 'failed', exitCode: 1 } : {}),
          }),
        )
      run('hA', 'r-1', 1000)
      run('hB', 'r-2', 2000, true)
      run('hC', 'r-3', 3000)
      seedEntryInputs(cache, 'hA', [
        { kind: 'file', name: 'a.test.ts', hash: 'x' },
        { kind: 'file', name: 'b.ts', hash: 'y' },
      ])
      seedEntryInputs(cache, 'hC', [
        { kind: 'file', name: 'a.test.ts', hash: 'z' },
        { kind: 'file', name: 'b.ts', hash: 'y' },
      ])
      const diff = cacheKeyDiff(indexDb(cache), 'r-3', 'pkg#test')
      expect([diff.previousRunId, diff.entries.map((e) => e.name), diff.unchangedCount]).toEqual([
        'r-1',
        ['a.test.ts'],
        1,
      ])
      expect(diff.note).toBe(
        '1 cache-key component(s) changed since run r-1, the last that saved an entry (the previous run ended failed)',
      )
    })
  })
  // `--no-cache` / `--cache-policy=local:r` passes and saves nothing here: the
  // note blamed a prune for it.
  it('names a run that did not write the cache, not a prune', () => {
    const run = (cache: Cache, hash: string, runId: string, startedAt: number, policy: string) =>
      runHistory(cache).recordRunBundle({
        runs: [mkRun({ hash, project: 'pkg', task: 'test', runId, startedAt })],
        invocation: mkInvocation({ runId, startedAt, cachePolicy: policy }),
      })
    const rw = 'local:rw,remote:'
    // A remote-only write keeps no fingerprints either: they live with the local entry.
    for (const policy of ['local:,remote:', 'local:r,remote:', 'local:,remote:rw']) {
      withCache((cache) => {
        run(cache, 'hA', 'r-1', 1000, rw)
        run(cache, 'hB', 'r-2', 2000, policy)
        seedEntryInputs(cache, 'hA', [{ kind: 'file', name: 'a.ts', hash: 'x' }])
        expect(cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test').note).toBe(
          'cache key changed but input fingerprints are unavailable — this run did not write the local cache (--no-cache, or a --cache-policy without local write) and saved no entry; only the key change is known',
        )
      })
    }
    // The previous run did not write: the last saved entry still names what moved.
    withCache((cache) => {
      run(cache, 'hA', 'r-1', 1000, rw)
      run(cache, 'hB', 'r-2', 2000, 'local:,remote:')
      run(cache, 'hC', 'r-3', 3000, rw)
      seedEntryInputs(cache, 'hA', [{ kind: 'file', name: 'a.ts', hash: 'x' }])
      seedEntryInputs(cache, 'hC', [{ kind: 'file', name: 'a.ts', hash: 'z' }])
      const diff = cacheKeyDiff(indexDb(cache), 'r-3', 'pkg#test')
      expect([diff.previousRunId, diff.entries.map((e) => e.name), diff.note]).toEqual([
        'r-1',
        ['a.ts'],
        '1 cache-key component(s) changed since run r-1, the last that saved an entry (the previous run did not write the local cache: --no-cache, or a --cache-policy without local write)',
      ])
    })
    // With no saved run before it, the cause is still named.
    withCache((cache) => {
      run(cache, 'hB', 'r-2', 2000, 'local:,remote:')
      run(cache, 'hC', 'r-3', 3000, rw)
      seedEntryInputs(cache, 'hC', [{ kind: 'file', name: 'a.ts', hash: 'z' }])
      expect(cacheKeyDiff(indexDb(cache), 'r-3', 'pkg#test').note).toBe(
        'cache key changed but input fingerprints are unavailable — the previous run did not write the local cache (--no-cache, or a --cache-policy without local write) and saved no entry; only the key change is known',
      )
    })
  })
})

// A pass built on a dependency whose result was not saved (a server that
// died, an unsaved upstream) saves nothing and says nothing itself: the note
// blamed a prune.
it('names the dependency a run built on, not a prune', () => {
  const run = (cache: Cache, hash: string, runId: string, startedAt: number, blockedBy?: string) =>
    runHistory(cache).recordRun(
      mkRun({
        hash,
        project: 'pkg',
        task: 'test',
        runId,
        startedAt,
        ...(blockedBy ? { blockedBy } : {}),
      }),
    )
  withCache((cache) => {
    run(cache, 'hA', 'r-1', 1000)
    run(cache, 'hB', 'r-2', 2000, 'pkg#build')
    seedEntryInputs(cache, 'hA', [{ kind: 'file', name: 'a.ts', hash: 'x' }])
    expect(cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test').note).toBe(
      'cache key changed but input fingerprints are unavailable — this run built on pkg#build, whose result was not saved, and saved no entry; only the key change is known',
    )
  })
  withCache((cache) => {
    run(cache, 'hA', 'r-1', 1000, 'pkg#build')
    run(cache, 'hB', 'r-2', 2000)
    seedEntryInputs(cache, 'hB', [{ kind: 'file', name: 'a.ts', hash: 'x' }])
    expect(cacheKeyDiff(indexDb(cache), 'r-2', 'pkg#test').note).toBe(
      'cache key changed but input fingerprints are unavailable — the previous run built on pkg#build, whose result was not saved, and saved no entry; only the key change is known',
    )
  })
})

describe('getRun', () => {
  it('returns null for an unknown runId', () => {
    withCache((cache) => {
      expect(getRun(indexDb(cache), 'unknown')).toBeNull()
    })
  })

  it('returns run-level start/end derived from tasks', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns([
        mkRun({
          hash: 'h1',
          project: 'pkg',
          task: 'build',
          runId: 'r-1',
          startedAt: 1000,
          endedAt: 1100,
        }),
        mkRun({
          hash: 'h2',
          project: 'pkg',
          task: 'test',
          runId: 'r-1',
          startedAt: 1200,
          endedAt: 1300,
        }),
      ])
      const detail = getRun(indexDb(cache), 'r-1')!
      expect(detail.startedAt).toBe(1000)
      expect(detail.endedAt).toBe(1300)
      expect(detail.tasks.length).toBe(2)
    })
  })

  it('returns ALL tasks of a large run (not truncated at the list cap)', () => {
    withCache((cache) => {
      // A run bigger than the old 500-row listRuns cap. getRun must return
      // every task — else run-detail (and the cacheKeyDiff "why" panel) drops
      // tasks on real monorepos. Regression guard for the 500-truncation bug.
      const runs = Array.from({ length: 700 }, (_, i) =>
        mkRun({
          hash: `h${i}`,
          project: `pkg-${String(i).padStart(3, '0')}`,
          task: 'build',
          runId: 'big',
          startedAt: 1000 + i,
          endedAt: 1001 + i,
        }),
      )
      runHistory(cache).recordRuns(runs)
      const detail = getRun(indexDb(cache), 'big')!
      expect(detail.tasks.length).toBe(700)
      expect(detail.tasks.some((t) => t.project === 'pkg-000')).toBe(true)
    })
  })
})

describe('explainCacheKeyQuery', () => {
  it('returns the most recent entries row for a (project, task)', () => {
    withCache((cache) => {
      runHistory(cache).recordRun(
        mkRun({ hash: 'h1', project: 'pkg', task: 'build', status: 'success' }),
      )
      const explained = explainCacheKeyQuery(indexDb(cache), 'pkg#build')
      expect(explained.taskId).toBe('pkg#build')
      expect(explained.project).toBe('pkg')
      expect(explained.task).toBe('build')
    })
  })
})

// History order was the wall clock's: after the clock stepped back an
// hour, `vx why` called the OLDER run "this run" and the newest "previous",
// diffing the edit backwards, and `vx last` showed the older run (item
// 1008). The order is the order of recording.
describe('the newest recorded run is the latest, whatever the clock said', () => {
  it('latest, previous, the diff and both lists follow recording order', () => {
    withCache((cache) => {
      runHistory(cache).recordRunBundle({
        runs: [mkRun({ hash: 'h1', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 5000 })],
        invocation: mkInvocation({ runId: 'r-1', startedAt: 5000 }),
      })
      // The clock stepped back before the second run.
      runHistory(cache).recordRunBundle({
        runs: [mkRun({ hash: 'h2', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 1000 })],
        invocation: mkInvocation({ runId: 'r-2', startedAt: 1000 }),
      })
      seedEntryInputs(cache, 'h1', [{ kind: 'file', name: 'x.txt', hash: 'one' }])
      seedEntryInputs(cache, 'h2', [{ kind: 'file', name: 'x.txt', hash: 'two' }])
      const db = indexDb(cache)
      expect(latestRunId(db, 'pkg#test')).toBe('r-2')
      const why = whyDidThisRerunQuery(db, 'r-2', 'pkg#test')
      expect([why.thisRun!.hash, why.previousRun!.hash]).toEqual(['h2', 'h1'])
      const diff = cacheKeyDiff(db, 'r-2', 'pkg#test')
      expect(diff.previousRunId).toBe('r-1')
      expect(diff.entries.map((e) => [e.name, e.before, e.after])).toEqual([
        ['x.txt', 'one', 'two'],
      ])
      expect(listRuns(db, { limit: 1 })[0]!.runId).toBe('r-2')
      expect(listInvocations(db, { limit: 1 })[0]!.runId).toBe('r-2')
    })
  })
})

describe('vx why at scale', () => {
  // A chain t0 ← t1 ← … ← t{N-1} where every task reads the moved file:
  // every task is a root, with a chain as deep as its place.
  const N = 10_000
  const FILE = 'p/src/a.txt'
  const moved = (i: number): CacheKeyDiff['entries'][number] => ({
    kind: 'file',
    name: FILE,
    change: 'changed',
    before: `o${i}`,
    after: `n${i}`,
  })
  function seedChain(cache: Cache, windowAt: number): CacheKeyDiff['entries'] {
    const db = indexDb(cache)
    runHistory(cache).recordRuns(
      Array.from({ length: N }, (_, i) =>
        mkRun({
          hash: `B${i}`,
          project: 'p',
          task: `t${i}`,
          runId: 'r-2',
          startedAt: windowAt + 100 * i,
          endedAt: windowAt + 100 * i + 50,
        }),
      ),
    )
    const entry = db.query(
      `INSERT INTO entries(hash, project, task, command, exit_code, duration_ms, size_bytes, created_at, accessed_at)
       VALUES (?, 'p', 't', 'cmd', 0, 0, 0, 0, 0)`,
    )
    const inputs = db.query('INSERT INTO entry_inputs(entry_hash, components) VALUES (?, ?)')
    db.transaction(() => {
      for (let i = 0; i < N - 1; i++) {
        for (const [side, oid] of [
          ['A', 'o'],
          ['B', 'n'],
        ] as const) {
          entry.run(`${side}${i}`)
          const rows: [string, string, string][] = [['file', FILE, `${oid}${i}`]]
          if (i > 0) rows.push(['upstream', `p#t${i - 1}`, `${side}${i - 1}`])
          inputs.run(`${side}${i}`, JSON.stringify(rows))
        }
      }
    })()
    return [
      moved(N - 1),
      {
        kind: 'upstream',
        name: `p#t${N - 2}`,
        change: 'changed',
        before: `A${N - 2}`,
        after: `B${N - 2}`,
      },
    ]
  }

  /** `db` whose statements count each execution, by the SQL they ran. */
  function counting(db: Database): { db: Database; ran: string[] } {
    const ran: string[] = []
    const wrapped = new Proxy(db, {
      get(target, key) {
        if (key !== 'query') return Reflect.get(target, key, target)
        return (sql: string) =>
          new Proxy(target.query(sql), {
            get(stmt, k) {
              const v = Reflect.get(stmt, k, stmt)
              if (typeof v !== 'function') return v
              return (...args: unknown[]) => {
                // Not the one probe for hits kept packed (`expandHits`).
                if ((k === 'all' || k === 'get' || k === 'values') && !sql.includes('run_hits'))
                  ran.push(sql)
                return v.apply(stmt, args)
              }
            },
          })
      },
    })
    return { db: wrapped, ran }
  }

  let dir: string
  let cache: Cache
  let entries: CacheKeyDiff['entries']
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vx-metrics-scale-'))
    cache = new Cache(path.join(dir, 'cache'))
    entries = seedChain(cache, 1000)
  })
  afterAll(() => {
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('walks a deep chain without copying it per level, reading the run once', () => {
    const { db, ran } = counting(indexDb(cache))
    Bun.gc(true)
    const before = process.memoryUsage().heapUsed
    const roots = rootCauses(db, 'r-2', `p#t${N - 1}`, entries)
    Bun.gc(true)
    // A chain copied at each level held N²/2 ids (400 MB at N = 10,000).
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 1024 * 1024)
    // runs has no (project, task) index: a read per task scanned the run each time.
    expect(ran.filter((sql) => /\bFROM runs\b/.test(sql))).toHaveLength(1)
    expect(roots.length).toBe(N - 1)
    expect(roots[0]!.chain).toEqual([`p#t${N - 1}`, `p#t${N - 2}`])
    expect(roots.at(-1)!.chain).toEqual(Array.from({ length: N }, (_, i) => `p#t${N - 1 - i}`))
    expect(JSON.parse(JSON.stringify(roots[0]))).toEqual({
      chain: roots[0]!.chain,
      entries: [moved(N - 2)],
    })
  }, 60_000)

  it('stats and queries each moved file once, whatever the roots', () => {
    const ws = path.join(dir, 'ws')
    mkdirSync(path.join(ws, 'p', 'src'), { recursive: true })
    writeFileSync(path.join(ws, FILE), 'x')
    // Written while p#t5 ran (1500–1550 ms).
    utimesSync(path.join(ws, FILE), 1.52, 1.52)
    const roots = rootCauses(indexDb(cache), 'r-2', `p#t${N - 1}`, entries)
    const { db, ran } = counting(indexDb(cache))
    const writers = inputWriters(db, 'r-2', ws, `p#t${N - 1}`, entries, roots)
    expect(writers.length).toBe(N)
    expect(writers.every((w) => w.file === FILE && w.writers.join() === 'p#t5')).toBe(true)
    expect(writers.at(-1)!.taskId).toBe('p#t0')
    expect(ran.length).toBeLessThanOrEqual(2)
  }, 60_000)
})

describe('inputWriters', () => {
  // `vx why --run` on a past run named the task of a LATER run whose
  // window held the file's current mtime: that change came after the run
  // read the file, so it says nothing about who wrote what the run saw.
  it('names no writer for a change made after the asked run ended', () => {
    withCache((cache) => {
      const ws = mkdtempSync(path.join(tmpdir(), 'vx-writers-'))
      try {
        mkdirSync(path.join(ws, 'a'))
        writeFileSync(path.join(ws, 'a/x.txt'), 'x')
        runHistory(cache).recordRuns([
          mkRun({
            hash: 'h1',
            project: 'a',
            task: 'build',
            runId: 'r-1',
            startedAt: 1000,
            endedAt: 1100,
          }),
          mkRun({
            hash: 'g2',
            project: 'b',
            task: 'gen',
            runId: 'r-2',
            startedAt: 1900,
            endedAt: 2000,
          }),
          mkRun({
            hash: 'h2',
            project: 'a',
            task: 'build',
            runId: 'r-2',
            startedAt: 2000,
            endedAt: 2100,
          }),
          mkRun({
            hash: '',
            project: 'b',
            task: 'slow',
            runId: 'r-3',
            startedAt: 3000,
            endedAt: 6000,
          }),
        ])
        const entries: CacheKeyDiff['entries'] = [
          { kind: 'file', name: 'a/x.txt', change: 'changed', before: 'o', after: 'n' },
        ]
        const ask = (): string[][] =>
          inputWriters(indexDb(cache), 'r-2', ws, 'a#build', entries, []).map((w) => w.writers)
        // CONTROL: last changed while r-2's b#gen ran.
        utimesSync(path.join(ws, 'a/x.txt'), 1.95, 1.95)
        expect(ask()).toEqual([['b#gen']])
        utimesSync(path.join(ws, 'a/x.txt'), 4, 4)
        expect(ask()).toEqual([])
      } finally {
        rmSync(ws, { recursive: true, force: true })
      }
    })
  })
  // An edit made a few ms after an all-hit run (a script or an agent:
  // run, edit, run) was named "written while" the hits: a hit runs no
  // command, and what its restore writes is an output (`savers`).
  it('names no hit as a writer', () => {
    for (const status of ['success', 'cache-hit', 'cache-hit-remote'] as const) {
      withCache((cache) => {
        const ws = mkdtempSync(path.join(tmpdir(), 'vx-writers-'))
        try {
          mkdirSync(path.join(ws, 'a'))
          writeFileSync(path.join(ws, 'a/x.txt'), 'x')
          runHistory(cache).recordRuns([
            mkRun({
              hash: 'h1',
              project: 'a',
              task: 'build',
              runId: 'r-1',
              status,
              cacheHit: status !== 'success',
              startedAt: 1000,
              endedAt: 1001,
            }),
            mkRun({
              hash: 'h2',
              project: 'a',
              task: 'build',
              runId: 'r-2',
              startedAt: 2000,
              endedAt: 2100,
            }),
          ])
          utimesSync(path.join(ws, 'a/x.txt'), 1.003, 1.003)
          const entries: CacheKeyDiff['entries'] = [
            { kind: 'file', name: 'a/x.txt', change: 'changed', before: 'o', after: 'n' },
          ]
          const writers = inputWriters(indexDb(cache), 'r-2', ws, 'a#build', entries, []).map(
            (w) => w.writers,
          )
          expect(writers).toEqual(status === 'success' ? [['a#build']] : [])
        } finally {
          rmSync(ws, { recursive: true, force: true })
        }
      })
    }
  })
})

describe('whyDidThisRerunQuery', () => {
  it('compares hash between this and previous run', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns([
        mkRun({ hash: 'h1', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
        mkRun({ hash: 'h2', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      ])
      const result = whyDidThisRerunQuery(indexDb(cache), 'r-2', 'pkg#test')
      expect(result.found).toBe(true)
      expect(result.thisRun!.hash).toBe('h2')
      expect(result.previousRun!.hash).toBe('h1')
      expect(result.hashChanged).toBe(true)
    })
  })

  // "its key is folded by dependents only" named vx's mechanism, not what
  // it means: the task runs every time, and its inputs still reach its
  // dependents.
  it('says in plain words what an uncached task with inputs means', () => {
    withCache((cache) => {
      runHistory(cache).recordRuns([
        mkRun({ hash: 'h1', project: 'pkg', task: 'test', runId: 'r-1', startedAt: 1000 }),
        mkRun({ hash: 'h2', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
      ])
      indexDb(cache).query('UPDATE main.runs SET cached = 0').run()
      expect(whyDidThisRerunQuery(indexDb(cache), 'r-2', 'pkg#test').note).toBe(
        'this task declares no `cache: true` — it runs on every invocation; a change to its inputs still re-runs the tasks that depend on it',
      )
    })
  })

  // Every re-execution on an unchanged key blamed --no-cache / --force,
  // including a key whose previous run had failed and one whose entry had
  // been pruned, when the invocation recorded a full policy (item 1009).
  it('names why an unchanged key re-executed, from the evidence the index holds', () => {
    const verdict = (setup: {
      prevStatus?: RunRecord['status']
      prevHit?: boolean
      prevPolicy?: string
      policy?: string
      entryAt?: number
      /** Failed tasks in the previous run and in this one. */
      failed?: [number, number]
      /** The previous run's blocker, and whether that run recorded it. */
      prevBlockedBy?: [string, boolean]
      /** A warning the previous run kept. */
      prevWarning?: string
      prevCommand?: string
    }): string =>
      (() => {
        let note = ''
        withCache((cache) => {
          runHistory(cache).recordRunBundle({
            runs: [
              mkRun({
                hash: 'h',
                project: 'pkg',
                task: 'test',
                runId: 'r-1',
                startedAt: 1000,
                status: setup.prevStatus ?? 'success',
                cacheHit: setup.prevHit ?? false,
                ...(setup.prevBlockedBy === undefined ? {} : { blockedBy: setup.prevBlockedBy[0] }),
              }),
              ...(setup.prevBlockedBy?.[1] === true
                ? [
                    mkRun({
                      hash: 'd',
                      project: 'pkg',
                      task: 'build',
                      runId: 'r-1',
                      startedAt: 900,
                    }),
                  ]
                : []),
            ],
            invocation: mkInvocation({
              runId: 'r-1',
              startedAt: 1000,
              failedCount: setup.failed?.[0] ?? 0,
              ...(setup.prevPolicy === undefined ? {} : { cachePolicy: setup.prevPolicy }),
              ...(setup.prevCommand === undefined ? {} : { command: setup.prevCommand }),
            }),
          })
          runHistory(cache).recordRunBundle({
            runs: [
              mkRun({ hash: 'h', project: 'pkg', task: 'test', runId: 'r-2', startedAt: 2000 }),
            ],
            invocation: mkInvocation({
              runId: 'r-2',
              startedAt: 2000,
              cachePolicy: setup.policy ?? 'local:rw,remote:',
              failedCount: setup.failed?.[1] ?? 0,
            }),
          })
          if (setup.entryAt !== undefined) {
            indexDb(cache)
              .query(
                `INSERT INTO entries(hash, project, task, command, exit_code, duration_ms, size_bytes, created_at, accessed_at)
                 VALUES ('h', 'pkg', 'test', 'cmd', 0, 0, 0, ?, ?)`,
              )
              .run(setup.entryAt, setup.entryAt)
          }
          if (setup.prevWarning !== undefined) {
            indexDb(cache)
              .query(`INSERT INTO warnings(run_id, seq, text) VALUES ('r-1', 0, ?)`)
              .run(setup.prevWarning)
          }
          note = whyDidThisRerunQuery(indexDb(cache), 'r-2', 'pkg#test').note
        })
        return note
      })()
    expect(verdict({ prevStatus: 'failed', entryAt: 2500 })).toBe(
      'cache key unchanged — the previous run on this key failed and saved nothing, so there was nothing to hit',
    )
    expect(verdict({ policy: 'local:w,remote:', entryAt: 500 })).toBe(
      'cache key unchanged — re-executed because this run did not read the cache (--force, or a --cache-policy without read)',
    )
    // `--no-cache` records `local:,remote:`: it was named nowhere, and the
    // flags the verdict named were not the one passed.
    expect(verdict({ policy: 'local:,remote:', entryAt: 500 })).toBe(
      'cache key unchanged — re-executed because this run did not use the cache (--no-cache, or a --cache-policy without read or write)',
    )
    expect(verdict({ entryAt: 2500 })).toBe(
      'cache key unchanged — no entry for this key was in the cache when it ran (pruned or evicted), so it executed and saved one',
    )
    // The previous run withheld its save (an input edited while it ran) and
    // said so: this named a prune that never happened.
    const moved =
      '[vx] pkg#test: `pkg/src/x.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs'
    const withheld =
      'cache key unchanged — the previous run on this key did not save its result (`pkg/src/x.txt` changed after its key was taken), so there was nothing to hit'
    expect(verdict({ entryAt: 2500, prevWarning: moved })).toBe(withheld)
    expect(verdict({ prevWarning: moved })).toBe(withheld)
    // A line that opens `not saved —` gives its reason after the dash: this
    // read "did not save its result (not saved)".
    expect(
      verdict({
        prevWarning:
          '[vx] pkg#test: not saved — its key folds pkg#srv, which declares no `inputs`, so no later run derives it; declare inputs on pkg#srv',
      }),
    ).toBe(
      'cache key unchanged — the previous run on this key did not save its result (its key folds pkg#srv, which declares no `inputs`, so no later run derives it), so there was nothing to hit',
    )
    // The run's end dropped the entry it had saved (an input, a lockfile or a
    // probe moved while it ran) and said so: this named a prune too.
    const probe =
      "[vx] the probe `tool --version` answered otherwise at the run's end than when keys were taken — the results stand, but the entries of pkg#test are dropped: their keys do not name what they were built with"
    const dropped =
      "cache key unchanged — the previous run on this key did not save its result (the probe `tool --version` answered otherwise at the run's end than when keys were taken), so there was nothing to hit"
    expect(verdict({ prevWarning: probe })).toBe(dropped)
    expect(
      verdict({ prevWarning: probe.replace('of pkg#test', 'of a#x, b#x, c#x and 2 more') }),
    ).toBe(dropped)
    expect(
      verdict({
        prevWarning:
          '[vx] `bun.lock` changed during the run, which a plugin puts into every key — the results stand, but the 4 entries this run saved are dropped: their keys do not name the install they were built against',
      }),
    ).toBe(
      'cache key unchanged — the previous run on this key did not save its result (`bun.lock` changed during the run, which a plugin puts into every key), so there was nothing to hit',
    )
    // CONTROL: a drop that names only other tasks.
    expect(verdict({ prevWarning: probe.replace('of pkg#test', 'of pkg#build, pkg#lint') })).toBe(
      'cache key unchanged — the previous run on this key executed but no entry for it is in the cache (its save failed, or it was pruned since), so there was nothing to hit',
    )
    // CONTROL: another task's warning explains nothing here.
    expect(verdict({ entryAt: 2500, prevWarning: moved.replace('pkg#test', 'pkg#build') })).toBe(
      'cache key unchanged — no entry for this key was in the cache when it ran (pruned or evicted), so it executed and saved one',
    )
    // CONTROL: a read policy, an entry older than the run, a sound previous
    // run — nothing in the index explains it, and no flag is named: the
    // policy shows this run read the cache (X-46).
    const unknown =
      'cache key unchanged — re-executed on the same key though this run read the cache; vx cannot name the cause'
    expect(verdict({ entryAt: 500 })).toBe(unknown)
    // Reading only a remote, it missed what this machine held: that said
    // "vx cannot name the cause", and a key it saved locally named a prune.
    for (const policy of ['local:,remote:rw', 'local:w,remote:r'])
      for (const entryAt of [undefined, 500, 2500])
        expect(verdict({ policy, ...(entryAt === undefined ? {} : { entryAt }) })).toBe(
          'cache key unchanged — re-executed because this run did not read the local cache (a --cache-policy without local read) and no remote it read held the key',
        )
    // The previous run executed and succeeded on a full policy, and no entry
    // holds the key: its save failed (or a prune took it). This blamed
    // --no-cache / --force under a policy that shows neither (X-46).
    const unsaved =
      'cache key unchanged — the previous run on this key executed but no entry for it is in the cache (its save failed, or it was pruned since), so there was nothing to hit'
    expect(verdict({})).toBe(unsaved)
    // The previous run passed behind a dependency it never ran: the one
    // --exclude-dependencies left out, so nothing built on it was saved.
    expect(verdict({ prevBlockedBy: ['pkg#build', false] })).toBe(
      'cache key unchanged — the previous run on this key built on a dependency it left out (pkg#build, --exclude-dependencies), so it saved nothing and there was nothing to hit',
    )
    // This run saved the key: the left-out dependency still explains the
    // miss, and a prune named an eviction that never happened.
    expect(verdict({ prevBlockedBy: ['pkg#build', false], entryAt: 2500 })).toBe(
      'cache key unchanged — the previous run on this key built on a dependency it left out (pkg#build, --exclude-dependencies), so it saved nothing and there was nothing to hit',
    )
    // A watch cycle records no row for a server it kept, older than its key.
    expect(
      verdict({ prevBlockedBy: ['pkg#dev', false], prevCommand: 'vx watch pkg#test pkg#dev' }),
    ).toBe(
      'cache key unchanged — the previous run on this key used pkg#dev, a server started before its last edit, so it saved nothing and there was nothing to hit',
    )
    // A blocker that run recorded is no left-out dependency: it built on a
    // result that was not saved (a server that died under it). This blamed
    // a failed save or a prune.
    expect(verdict({ prevBlockedBy: ['pkg#build', true] })).toBe(
      'cache key unchanged — the previous run on this key built on pkg#build, whose result was not saved, so it saved nothing and there was nothing to hit',
    )
    expect(verdict({ prevPolicy: 'local:r,remote:' })).toBe(
      'cache key unchanged — the previous run on this key did not write the cache (--no-cache, or a --cache-policy without write), so there was nothing to hit',
    )
    // This run saved the key the `--no-cache` run before it left unsaved:
    // that named a prune, and no entry was ever pruned.
    expect(verdict({ prevPolicy: 'local:,remote:', entryAt: 2500 })).toBe(
      'cache key unchanged — the previous run on this key did not write the cache (--no-cache, or a --cache-policy without write), so there was nothing to hit',
    )
    // CONTROL: a previous run that was a hit saved nothing of its own.
    expect(verdict({ prevHit: true })).toBe(unknown)
    // A task beside a failure saves (no run goes past a failed dependency),
    // so a failure in either run explains no miss.
    expect([verdict({ failed: [1, 2] }), verdict({ failed: [1, 2], entryAt: 500 })]).toEqual([
      unsaved,
      unknown,
    ])
    // CONTROL: a previous run that failed beside others failed on its own.
    expect(verdict({ prevStatus: 'failed', failed: [2, 0], entryAt: 2500 })).toBe(
      'cache key unchanged — the previous run on this key failed and saved nothing, so there was nothing to hit',
    )
    // A stop or --fail-fast killed the previous run's task: "vx cannot name
    // the cause", though the kill is the cause.
    expect([
      verdict({ prevStatus: 'aborted' }),
      verdict({ prevStatus: 'aborted', entryAt: 2500 }),
    ]).toEqual(
      Array(2).fill(
        'cache key unchanged — the previous run on this key was aborted before it ended and saved nothing, so there was nothing to hit',
      ),
    )
  })

  it('returns found=false for an unknown runId', () => {
    withCache((cache) => {
      const result = whyDidThisRerunQuery(indexDb(cache), 'r-x', 'pkg#test')
      expect(result.found).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// Schema drift guard — every exported metrics query must run against the
// CURRENT cache.db schema. The schema is owned by src/cache/cache.ts and its
// DROP-gate makes bumps routine; metrics.ts hardcodes SQL over those tables
// with no compiler signal, so this is the gate that catches a bump breaking
// a query before it surfaces in the cloud dashboard.
// ---------------------------------------------------------------------------
