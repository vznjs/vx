import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it, vi } from 'bun:test'
import { indexDb, Cache } from '../src/cache/index.js'
import {
  type InvocationRecord,
  type RunRecord,
  runHistory,
  EmptyHistoryProvider,
  LocalHistoryProvider,
} from '../src/history/index.js'

function mkRun(args: {
  hash: string
  project: string
  task: string
  status: RunRecord['status']
  cacheHit?: boolean
  durationMs: number
  startedAt: number
}): RunRecord {
  return {
    hash: args.hash,
    project: args.project,
    task: args.task,
    status: args.status,
    exitCode: args.status === 'success' ? 0 : 1,
    durationMs: args.durationMs,
    forwardArgs: [],
    startedAt: args.startedAt,
    endedAt: args.startedAt + args.durationMs,
    runId: 'r-' + args.startedAt,
    cpuMs: args.durationMs,
    peakRssBytes: 0,
    wallclockStartNs: BigInt(args.startedAt) * 1_000_000n,
    wallclockEndNs: BigInt(args.startedAt + args.durationMs) * 1_000_000n,
    cacheHit: args.cacheHit ?? false,
  }
}

/** A minimal invocation header; the window is counted in these. */
function mkInvocation(runId: string, startedAt: number): InvocationRecord {
  return {
    runId,
    command: 'vx run test',
    requestedTasks: JSON.stringify(['test']),
    cachePolicy: 'local:rw,remote:',
    concurrency: 1,
    flow: null,
    startedAt,
    endedAt: startedAt + 10,
    totalDurationMs: 10,
    taskCount: 1,
    failedCount: 0,
    hitCount: 0,
    hitLocalCount: 0,
    hitRemoteCount: 0,
    upToDateCount: 0,
    restoredLocalCount: 0,
    restoredRemoteCount: 0,
    exitOk: true,
    commitSha: null,
    branch: null,
    dirty: null,
    ci: false,
    ciProvider: null,
    host: null,
    os: null,
    arch: null,
    vxVersion: '0.0.0',
  }
}

/** One invocation per row, so each row is its own slot in the window. */
function recordAsInvocations(cache: Cache, rows: readonly RunRecord[]): void {
  for (const row of rows) {
    runHistory(cache).recordRunBundle({
      runs: [{ ...row, runId: `inv-${row.startedAt}` }],
      invocation: mkInvocation(`inv-${row.startedAt}`, row.startedAt),
    })
  }
}

describe('EmptyHistoryProvider', () => {
  it('returns an empty map for any input', async () => {
    const p = new EmptyHistoryProvider()
    expect((await p.loadFor(['a#b', 'c#d'])).size).toBe(0)
  })
})

describe('LocalHistoryProvider', () => {
  let cacheDir: string
  function makeCache(): Cache {
    cacheDir = mkdtempSync(path.join(tmpdir(), 'vx-history-'))
    return new Cache(cacheDir)
  }
  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true })
  })

  // A second opener of an existing index (another run, a reading verb) must
  // not drop the first one's write-ahead log: rows it committed and has not
  // checkpointed live only there.
  it('a second open of an existing index keeps the rows the first has not checkpointed', async () => {
    const first = makeCache()
    try {
      runHistory(first).recordRuns([
        mkRun({
          hash: 'w1',
          project: 'pkg',
          task: 'build',
          status: 'success',
          durationMs: 7,
          startedAt: 1,
        }),
      ])
      expect(existsSync(path.join(cacheDir, 'cache.db-wal'))).toBe(true)
      const second = new Cache(cacheDir)
      try {
        const db = indexDb(second)
        const entry = (await new LocalHistoryProvider(db).loadFor(['pkg#build'])).get('pkg#build')
        expect(entry?.runs).toBe(1)
      } finally {
        second.close()
      }
    } finally {
      first.close()
    }
  })

  it('aggregates success/failure/hit counts over recent runs', async () => {
    const cache = makeCache()
    try {
      // 5 successes (3 hits, 2 executed); 1 failed run.
      const rows = [
        mkRun({
          hash: 'h1',
          project: 'pkg',
          task: 'test',
          status: 'success',
          cacheHit: true,
          durationMs: 100,
          startedAt: 1000,
        }),
        mkRun({
          hash: 'h2',
          project: 'pkg',
          task: 'test',
          status: 'success',
          cacheHit: true,
          durationMs: 100,
          startedAt: 2000,
        }),
        mkRun({
          hash: 'h3',
          project: 'pkg',
          task: 'test',
          status: 'success',
          cacheHit: true,
          durationMs: 100,
          startedAt: 3000,
        }),
        mkRun({
          hash: 'h4',
          project: 'pkg',
          task: 'test',
          status: 'success',
          cacheHit: false,
          durationMs: 500,
          startedAt: 4000,
        }),
        mkRun({
          hash: 'h5',
          project: 'pkg',
          task: 'test',
          status: 'success',
          cacheHit: false,
          durationMs: 700,
          startedAt: 5000,
        }),
        mkRun({
          hash: 'h6',
          project: 'pkg',
          task: 'test',
          status: 'failed',
          cacheHit: false,
          durationMs: 200,
          startedAt: 6000,
        }),
      ]
      runHistory(cache).recordRuns(rows)
      const provider = new LocalHistoryProvider(indexDb(cache))
      const table = await provider.loadFor(['pkg#test'])
      const entry = table.get('pkg#test')
      expect(entry).toBeDefined()
      expect(entry!.runs).toBe(6)
      expect(entry!.successRate).toBeCloseTo(5 / 6, 5)
      expect(entry!.hitRate).toBeCloseTo(3 / 6, 5)
      // p50 + p99 use executed-success rows only: durations [500, 700]
      expect(entry!.p50DurationMs).toBeGreaterThan(0)
      expect(entry!.p99DurationMs).toBeGreaterThan(0)
      // Every run sits on its OWN cache key and none was retried, so the lone
      // failure is a legitimate break, not flakiness.
      expect(entry!.failureMode).toBe('stable')
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('reports a within-run retry as flaky even with zero failed rows', async () => {
    const cache = makeCache()
    try {
      const now = Date.now()
      runHistory(cache).recordRuns([
        // The run went green, but only on attempt 2 — nondeterminism proven
        // by the retry, with no failed row anywhere to infer it from.
        {
          ...mkRun({
            hash: 'r1',
            project: 'pkg',
            task: 'test',
            status: 'success',
            durationMs: 10,
            startedAt: now - 1000,
          }),
          attempts: 2,
        },
      ])
      const db = indexDb(cache)
      const entry = (await new LocalHistoryProvider(db).loadFor(['pkg#test'])).get('pkg#test')
      expect(entry!.failureMode).not.toBe('stable')
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('computes per-task percentiles independently across MANY tasks (batched, no cross-contamination)', async () => {
    const cache = makeCache()
    try {
      // Two tasks with distinct executed-success duration sets, interleaved
      // with cache-hits + failures that must NOT enter the percentiles. If the
      // batched windowed query failed to PARTITION BY task, task B's big
      // durations would leak into A's percentiles (and vice versa).
      const rows: RunRecord[] = [
        // pkg#build executed-success: 100, 300, 200 → sorted [100,200,300]
        mkRun({
          hash: 'a1',
          project: 'pkg',
          task: 'build',
          status: 'success',
          durationMs: 100,
          startedAt: 1000,
        }),
        mkRun({
          hash: 'a2',
          project: 'pkg',
          task: 'build',
          status: 'success',
          durationMs: 300,
          startedAt: 2000,
        }),
        mkRun({
          hash: 'a3',
          project: 'pkg',
          task: 'build',
          status: 'success',
          durationMs: 200,
          startedAt: 3000,
        }),
        // excluded from build percentiles: a cache hit + a failure
        mkRun({
          hash: 'a4',
          project: 'pkg',
          task: 'build',
          status: 'success',
          cacheHit: true,
          durationMs: 5,
          startedAt: 3500,
        }),
        mkRun({
          hash: 'a5',
          project: 'pkg',
          task: 'build',
          status: 'failed',
          durationMs: 999,
          startedAt: 3600,
        }),
        // pkg#test executed-success: 1000, 2000 → sorted [1000,2000]
        mkRun({
          hash: 'b1',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 1000,
          startedAt: 1500,
        }),
        mkRun({
          hash: 'b2',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 2000,
          startedAt: 2500,
        }),
      ]
      runHistory(cache).recordRuns(rows)
      const provider = new LocalHistoryProvider(indexDb(cache))
      const table = await provider.loadFor(['pkg#build', 'pkg#test'])
      const build = table.get('pkg#build')!
      const test = table.get('pkg#test')!
      // pickPercentile(sorted, q) = sorted[min(len-1, floor(q*len))]
      expect(build.p50DurationMs).toBe(200) // [100,200,300][1]
      expect(build.p99DurationMs).toBe(300) // [100,200,300][2]
      expect(test.p50DurationMs).toBe(2000) // [1000,2000][1]
      expect(test.p99DurationMs).toBe(2000) // [1000,2000][1]
      // Counts include hits/failures; build: 5 rows (1 hit), 1 fail.
      expect(build.runs).toBe(5)
      expect(build.hitRate).toBeCloseTo(1 / 5, 5)
      expect(test.runs).toBe(2)
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('a cache HIT counts in the rates and not in the durations', async () => {
    const cache = makeCache()
    try {
      // The doc on p50/p99 says hit rows are excluded "so this reflects work
      // actually done". The percentile fixture above holds a hit too, but its
      // numbers agree either way: dropping the exclusion there shifts the
      // index by exactly as much as it adds a value below the answer. This
      // shape does not agree — ONE execution against THREE near-free hits, so
      // including them moves p50 off the executed duration entirely.
      runHistory(cache).recordRuns([
        mkRun({
          hash: 'x1',
          project: 'pkg',
          task: 'build',
          status: 'success',
          durationMs: 100,
          startedAt: 1000,
        }),
        ...[1, 2, 3].map((i) =>
          mkRun({
            hash: `x1`,
            project: 'pkg',
            task: 'build',
            status: 'success',
            cacheHit: true,
            durationMs: 1,
            startedAt: 1000 + i * 100,
          }),
        ),
      ])
      const db = indexDb(cache)
      const entry = (await new LocalHistoryProvider(db).loadFor(['pkg#build'])).get('pkg#build')!
      expect(entry.p50DurationMs).toBe(100)
      expect(entry.p99DurationMs).toBe(100)
      // The same hits DO count in the rates — the exclusion is of durations,
      // not of the rows.
      expect(entry.runs).toBe(4)
      expect(entry.hitRate).toBeCloseTo(3 / 4, 5)
      expect(entry.successRate).toBe(1)
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('orders durations as NUMBERS and reads p99 at the 99th percentile', async () => {
    const cache = makeCache()
    try {
      // 100 executed successes, 1..100 ms, recorded out of order. Every
      // shorter fixture in this file spans one digit count, where a
      // lexicographic sort is the numeric one; across three digit counts it
      // is not (["1","10","100","11",…]), and 100 samples are the fewest that
      // put the 95th and the 99th percentile on different values.
      const ms = Array.from({ length: 100 }, (_, i) => i + 1)
      runHistory(cache).recordRuns(
        // A deterministic shuffle: odds ascending, then evens descending.
        [...ms.filter((n) => n % 2 === 1), ...ms.filter((n) => n % 2 === 0).reverse()].map((n, i) =>
          mkRun({
            hash: `d${n}`,
            project: 'pkg',
            task: 'build',
            status: 'success',
            durationMs: n,
            startedAt: 1000 + i,
          }),
        ),
      )
      const db = indexDb(cache)
      const entry = (await new LocalHistoryProvider(db).loadFor(['pkg#build'])).get('pkg#build')!
      // The forecast is the median of the last five recorded (evens 10..2);
      // p99 is sorted[floor(0.99 * 100)] of 1..100.
      expect(entry.p50DurationMs).toBe(6)
      expect(entry.p99DurationMs).toBe(100)
      // `vx last --stats` prints its p99 from the timings its p50 reads.
      expect(entry.forecastP99DurationMs).toBe(10)
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('counts a retry as a SECOND attempt — one attempt is not a retry', async () => {
    const cache = makeCache()
    try {
      // The recorder writes `attempts` only when it exceeds 1 (execute-task),
      // so every fixture in this file leaves the column NULL and the reader's
      // `attempts > 1` is never told apart from `attempts >= 1`. Normalise the
      // writer to always record the count — the schema's obvious tidy-up — and
      // `>= 1` would call EVERY green task in the history flaky. The reader
      // holds the meaning on its own side: 1 attempt is one run.
      runHistory(cache).recordRuns([
        {
          ...mkRun({
            hash: 'o1',
            project: 'pkg',
            task: 'once',
            status: 'success',
            durationMs: 10,
            startedAt: 1000,
          }),
          attempts: 1,
        },
        {
          ...mkRun({
            hash: 't1',
            project: 'pkg',
            task: 'twice',
            status: 'success',
            durationMs: 10,
            startedAt: 1100,
          }),
          attempts: 2,
        },
      ])
      const db = indexDb(cache)
      const table = await new LocalHistoryProvider(db).loadFor(['pkg#once', 'pkg#twice'])
      expect(table.get('pkg#once')!.failureMode).toBe('stable')
      // The control: the column IS reaching the query, so the row above is a
      // verdict about the comparison and not about an unwritten value.
      expect(table.get('pkg#twice')!.failureMode).not.toBe('stable')
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('windows on the last `recent` INVOCATIONS, not the whole table', async () => {
    const cache = makeCache()
    try {
      // Five invocations, one row each; the oldest two carry the outliers
      // (a failure and a slow success) that a whole-table read would count.
      recordAsInvocations(cache, [
        mkRun({
          hash: 'a',
          project: 'pkg',
          task: 'test',
          status: 'failed',
          durationMs: 9000,
          startedAt: 1000,
        }),
        mkRun({
          hash: 'b',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 9000,
          startedAt: 2000,
        }),
        mkRun({
          hash: 'c',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 100,
          startedAt: 3000,
        }),
        mkRun({
          hash: 'd',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 100,
          startedAt: 4000,
        }),
        mkRun({
          hash: 'e',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 100,
          startedAt: 5000,
        }),
      ])
      const db = indexDb(cache)
      const windowed = (await new LocalHistoryProvider(db, 3).loadFor(['pkg#test'])).get(
        'pkg#test',
      )!
      expect(windowed.runs).toBe(3)
      expect(windowed.successRate).toBe(1)
      expect(windowed.p99DurationMs).toBe(100)
      // Control: a window wide enough to reach the outliers sees them.
      const wide = (await new LocalHistoryProvider(db, 5).loadFor(['pkg#test'])).get('pkg#test')!
      expect(wide.runs).toBe(5)
      expect(wide.successRate).toBeCloseTo(4 / 5, 5)
      expect(wide.p99DurationMs).toBe(9000)
      // The unit is the INVOCATION: two later runs that never touched the
      // task still take two of the three slots, leaving it one row — a
      // per-pair "last 3 rows" read would report three.
      recordAsInvocations(cache, [
        mkRun({
          hash: 'x',
          project: 'other',
          task: 'lint',
          status: 'success',
          durationMs: 1,
          startedAt: 6000,
        }),
        mkRun({
          hash: 'y',
          project: 'other',
          task: 'lint',
          status: 'success',
          durationMs: 1,
          startedAt: 7000,
        }),
      ])
      const crowded = (await new LocalHistoryProvider(db, 3).loadFor(['pkg#test'])).get('pkg#test')!
      expect(crowded.runs).toBe(1)
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('takes the flakiness signal from the same window as the rates', async () => {
    const cache = makeCache()
    try {
      // Key K failed, passed and failed — the definitional flake — but its rows
      // sit outside a 2-invocation window; inside it, one failure on its own
      // key is a legitimate break.
      recordAsInvocations(cache, [
        mkRun({
          hash: 'K',
          project: 'pkg',
          task: 'test',
          status: 'failed',
          durationMs: 10,
          startedAt: 500,
        }),
        mkRun({
          hash: 'K',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 10,
          startedAt: 1000,
        }),
        mkRun({
          hash: 'K',
          project: 'pkg',
          task: 'test',
          status: 'failed',
          durationMs: 10,
          startedAt: 2000,
        }),
        mkRun({
          hash: 'L',
          project: 'pkg',
          task: 'test',
          status: 'failed',
          durationMs: 10,
          startedAt: 3000,
        }),
        mkRun({
          hash: 'M',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 10,
          startedAt: 4000,
        }),
      ])
      const db = indexDb(cache)
      expect(
        (await new LocalHistoryProvider(db, 2).loadFor(['pkg#test'])).get('pkg#test')!.failureMode,
      ).toBe('stable')
      // Control: the whole history sees K fail again after it passed.
      expect(
        (await new LocalHistoryProvider(db, 5).loadFor(['pkg#test'])).get('pkg#test')!.failureMode,
      ).not.toBe('stable')
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('answers for every requested pair in the slice and nothing else', async () => {
    const cache = makeCache()
    try {
      recordAsInvocations(cache, [
        mkRun({
          hash: 'a',
          project: 'pkg',
          task: 'build',
          status: 'success',
          durationMs: 10,
          startedAt: 1000,
        }),
        mkRun({
          hash: 'b',
          project: 'pkg',
          task: 'test',
          status: 'success',
          durationMs: 10,
          startedAt: 2000,
        }),
        mkRun({
          hash: 'c',
          project: 'other',
          task: 'build',
          status: 'success',
          durationMs: 10,
          startedAt: 3000,
        }),
      ])
      const db = indexDb(cache)
      const table = await new LocalHistoryProvider(db, 10).loadFor([
        'pkg#build',
        'other#build',
        'nope#x',
      ])
      expect([...table.keys()].sort()).toEqual(['other#build', 'pkg#build'])
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('reports the largest peak RSS and the mean CPU parallelism the window’s executions used', async () => {
    // What a reservation learned from history packs on: the RSS maximum
    // (the OOM killer reads the maximum) and the CPU mean (one crowded
    // run's 2.84 cores for a build that uses 1.3 to 1.9 booked a whole
    // Mac, main b5b83bb). A hit reports nothing. A failure's CPU is not what
    // the task needs to succeed; its memory is, or the next run dies of it too.
    const cache = makeCache()
    const base = 1_000_000
    const unreported = (r: RunRecord): RunRecord => {
      const { peakRssBytes: _rss, cpuMs: _cpu, ...rest } = r
      return rest
    }
    const row = (i: number, extra: Partial<RunRecord>): RunRecord => ({
      ...mkRun({
        hash: `h${i}`,
        project: 'a',
        task: 'build',
        status: 'success',
        durationMs: 1000,
        startedAt: base + i * 100,
      }),
      ...extra,
    })
    recordAsInvocations(cache, [
      row(1, { peakRssBytes: 300 * 1024 * 1024, cpuMs: 1500 }),
      row(2, { peakRssBytes: 900 * 1024 * 1024, cpuMs: 2600 }),
      row(3, { peakRssBytes: 100 * 1024 * 1024, cpuMs: 800 }),
      row(4, { status: 'failed', exitCode: 1, peakRssBytes: 5000 * 1024 * 1024, cpuMs: 9000 }),
      // A hit executed nothing; its zeros must not pull the maximum down or up.
      row(5, { cacheHit: true, peakRssBytes: 0, cpuMs: 0 }),
      // A task that never reported usage answers undefined, not 0.
      unreported(
        mkRun({
          hash: 'h6',
          project: 'b',
          task: 'build',
          status: 'success',
          durationMs: 50,
          startedAt: base + 600,
        }),
      ),
    ])
    const table = await new LocalHistoryProvider(indexDb(cache), 10).loadFor(['a#build', 'b#build'])
    expect(table.get('a#build')?.maxPeakRssBytes).toBe(5000 * 1024 * 1024)
    expect(table.get('a#build')?.maxCpuParallelism).toBeCloseTo((1.5 + 2.6 + 0.8) / 3, 5)
    expect(table.get('b#build')?.maxPeakRssBytes).toBeUndefined()
    expect(table.get('b#build')?.maxCpuParallelism).toBeUndefined()
    cache.close()
  })

  it("takes a hit row's usage from its ENTRY — what the producing execution used", async () => {
    // A task this machine has only ever restored (a fresh runner behind a
    // remote cache) still has a number: the artifact's sidecar carries the
    // producing execution's usage, save and ingest index it on the entry,
    // and the window reads it for hit rows. The hit's own row says what
    // the restore cost (2 ms), never what the task needs — the
    // parallelism must come from the entry's duration, not the hit's.
    const cache = makeCache()
    const base = 1_000_000
    const dir = mkdtempSync(path.join(tmpdir(), 'vx-history-proj-'))
    try {
      await cache.save({
        hash: 'h-remote',
        projectDir: dir,
        outputFiles: [],
        entry: {
          taskId: 'a#build',
          command: 'tsc',
          durationMs: 4000,
          stdout: '',
          cpuMs: 10_000,
          peakRssBytes: 700 * 1024 * 1024,
        },
      })
      recordAsInvocations(cache, [
        {
          ...mkRun({
            hash: 'h-remote',
            project: 'a',
            task: 'build',
            status: 'cache-hit-remote',
            durationMs: 2,
            startedAt: base + 100,
          }),
          exitCode: 0,
          cacheHit: true,
        },
        // A hit whose entry is gone (pruned, or a foreign cache.db) is no evidence.
        {
          ...mkRun({
            hash: 'h-gone',
            project: 'b',
            task: 'build',
            status: 'cache-hit',
            durationMs: 2,
            startedAt: base + 200,
          }),
          exitCode: 0,
          cacheHit: true,
        },
      ])
      const table = await new LocalHistoryProvider(indexDb(cache), 10).loadFor([
        'a#build',
        'b#build',
      ])
      expect(table.get('a#build')?.maxPeakRssBytes).toBe(700 * 1024 * 1024)
      expect(table.get('a#build')?.maxCpuParallelism).toBeCloseTo(2.5, 5)
      expect(table.get('b#build')?.maxPeakRssBytes).toBeUndefined()
      expect(table.get('b#build')?.maxCpuParallelism).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      cache.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a hit replays a success: the rates read the recorded statuses (C-49)', async () => {
    // The recorder writes a hit as status `cache-hit` / `cache-hit-remote`,
    // never `success`; a rate that counted only `success` read an always-warm
    // task as 0 % successful.
    const cache = makeCache()
    try {
      const at = (i: number, task: string, status: RunRecord['status'], extra = {}): RunRecord => ({
        ...mkRun({
          hash: `${task}${i}`,
          project: 'pkg',
          task,
          status,
          durationMs: 10,
          startedAt: 1000 + i,
        }),
        cacheHit: status === 'cache-hit' || status === 'cache-hit-remote',
        ...extra,
      })
      const shape = (task: string, last: RunRecord['status']) => [
        at(1, task, 'success', { attempts: 2 }),
        at(2, task, 'cache-hit'),
        at(3, task, 'cache-hit-remote'),
        at(4, task, 'success'),
        at(5, task, last),
      ]
      runHistory(cache).recordRuns([...shape('test', 'failed'), ...shape('lint', 'success')])
      const table = await new LocalHistoryProvider(indexDb(cache)).loadFor(['pkg#test', 'pkg#lint'])
      const pick = (id: string) => {
        const h = table.get(id)!
        return {
          runs: h.runs,
          successRate: h.successRate,
          hitRate: h.hitRate,
          failureMode: h.failureMode,
        }
      }
      // A retry is the flaky signal; one failure in five is not under a fifth, so fatal.
      expect(pick('pkg#test')).toEqual({
        runs: 5,
        successRate: 4 / 5,
        hitRate: 2 / 5,
        failureMode: 'flaky-fatal',
      })
      // No `failed` row: a hit is not a failure.
      expect(pick('pkg#lint')).toEqual({
        runs: 5,
        successRate: 1,
        hitRate: 2 / 5,
        failureMode: 'flaky-recoverable',
      })
    } finally {
      cache.close()
    }
  })

  // `vx last --stats` called a task that timed out on every retry, and
  // never passed, flaky-fatal: the retried count took failed rows too,
  // where `vx info` and the run's row count only a retry that passed
  // (2026-10-23).
  it('a retry that never passed is no flaky signal', async () => {
    const cache = makeCache()
    try {
      runHistory(cache).recordRuns(
        [1, 2].map((i) => ({
          ...mkRun({
            hash: 'stuck',
            project: 'pkg',
            task: 'slow',
            status: 'failed',
            durationMs: 10,
            startedAt: 1000 + i,
          }),
          attempts: 3,
        })),
      )
      const table = await new LocalHistoryProvider(indexDb(cache)).loadFor(['pkg#slow'])
      expect(table.get('pkg#slow')?.failureMode).toBe('stable')
    } finally {
      cache.close()
    }
  })

  it('a row that never said whether it hit is an execution', async () => {
    // `RunRecord.cacheHit` is optional and the column stores NULL for it.
    const cache = makeCache()
    try {
      const { cacheHit: _hit, ...row } = mkRun({
        hash: 'n1',
        project: 'pkg',
        task: 'build',
        status: 'success',
        durationMs: 250,
        startedAt: 1000,
      })
      runHistory(cache).recordRuns([{ ...row, peakRssBytes: 4096, cpuMs: 500 }])
      const h = (await new LocalHistoryProvider(indexDb(cache)).loadFor(['pkg#build'])).get(
        'pkg#build',
      )!
      expect([
        h.p50DurationMs,
        h.p99DurationMs,
        h.maxPeakRssBytes,
        h.maxCpuParallelism,
        h.hitRate,
      ]).toEqual([250, 250, 4096, 2, 0])
    } finally {
      cache.close()
    }
  })

  it('p50 is the upper middle for an even count and the middle for an odd one', async () => {
    const cache = makeCache()
    try {
      const rows = (task: string, ms: number[]) =>
        ms.map((d, i) =>
          mkRun({
            hash: `${task}${i}`,
            project: 'pkg',
            task,
            status: 'success',
            durationMs: d,
            startedAt: 1000 + i,
          }),
        )
      runHistory(cache).recordRuns([
        ...rows('odd', [30, 10, 20, 50, 40]),
        ...rows('even', [40, 10, 30, 20]),
      ])
      const table = await new LocalHistoryProvider(indexDb(cache)).loadFor(['pkg#odd', 'pkg#even'])
      expect([table.get('pkg#odd')!.p50DurationMs, table.get('pkg#even')!.p50DurationMs]).toEqual([
        30, 30,
      ])
    } finally {
      cache.close()
    }
  })

  it('the window starts at the FIRST row of its oldest invocation', async () => {
    // Every other window row records one row per invocation, where the
    // invocation's first and last row are the same row.
    const cache = makeCache()
    try {
      const r = (hash: string, task: string, durationMs: number, startedAt: number) =>
        mkRun({ hash, project: 'pkg', task, status: 'success', durationMs, startedAt })
      const bundle = (runId: string, at: number, runs: RunRecord[]) =>
        runHistory(cache).recordRunBundle({
          runs: runs.map((x) => ({ ...x, runId })),
          invocation: mkInvocation(runId, at),
        })
      bundle('i1', 1000, [r('a', 'test', 9000, 1000)])
      bundle('i2', 2000, [r('b', 'test', 200, 2000), r('c', 'lint', 1, 2001)])
      bundle('i3', 3000, [r('d', 'test', 100, 3000)])
      const h = (await new LocalHistoryProvider(indexDb(cache), 2).loadFor(['pkg#test'])).get(
        'pkg#test',
      )!
      expect([h.runs, h.p99DurationMs]).toEqual([2, 200])
    } finally {
      cache.close()
    }
  })

  it('an invocation that recorded no task row does not widen the window to the whole table', async () => {
    // A run whose every outcome is a group or aborted writes its header and
    // no `runs` row. As the oldest invocation of the window it had no MIN(id),
    // and the window fell back to every row ever recorded.
    const cache = makeCache()
    try {
      const r = (hash: string, status: RunRecord['status'], durationMs: number, at: number) =>
        mkRun({ hash, project: 'pkg', task: 'test', status, durationMs, startedAt: at })
      const bundle = (runId: string, at: number, runs: RunRecord[]) =>
        runHistory(cache).recordRunBundle({
          runs: runs.map((x) => ({ ...x, runId })),
          invocation: mkInvocation(runId, at),
        })
      bundle('i1', 1000, [r('a', 'failed', 9000, 1000)])
      bundle('i2', 2000, [])
      bundle('i3', 3000, [r('c', 'success', 100, 3000)])
      bundle('i4', 4000, [r('d', 'success', 100, 4000)])
      const h = (await new LocalHistoryProvider(indexDb(cache), 3).loadFor(['pkg#test'])).get(
        'pkg#test',
      )!
      expect([h.runs, h.successRate, h.p99DurationMs]).toEqual([2, 1, 100])
    } finally {
      cache.close()
    }
  })

  it('an invocation that recorded no row still bounds the window', async () => {
    // A run of only a group records its header and no task row (X-50).
    // At the window's oldest slot it left no first row to start from, and
    // the window read the whole table.
    const cache = makeCache()
    try {
      const r = (hash: string, status: RunRecord['status'], startedAt: number) =>
        mkRun({ hash, project: 'pkg', task: 'test', status, durationMs: 100, startedAt })
      const bundle = (runId: string, at: number, runs: RunRecord[]) =>
        runHistory(cache).recordRunBundle({
          runs: runs.map((x) => ({ ...x, runId })),
          invocation: mkInvocation(runId, at),
        })
      bundle('i1', 1000, [r('a', 'failed', 1000)])
      bundle('i2', 2000, [])
      bundle('i3', 3000, [r('b', 'success', 3000)])
      const db = indexDb(cache)
      const h = (await new LocalHistoryProvider(db, 2).loadFor(['pkg#test'])).get('pkg#test')!
      expect([h.runs, h.successRate]).toEqual([1, 1])
      // Control: the window that reaches i1 counts its failure.
      const wide = (await new LocalHistoryProvider(db, 3).loadFor(['pkg#test'])).get('pkg#test')!
      expect([wide.runs, wide.successRate]).toEqual([2, 0.5])
      // A window of only an empty invocation holds no row.
      bundle('i4', 4000, [])
      expect((await new LocalHistoryProvider(db, 1).loadFor(['pkg#test'])).size).toBe(0)
    } finally {
      cache.close()
    }
  })

  it('the default window is the last 50 invocations', async () => {
    const cache = makeCache()
    try {
      recordAsInvocations(
        cache,
        Array.from({ length: 51 }, (_, i) =>
          mkRun({
            hash: `w${i}`,
            project: 'pkg',
            task: 'test',
            status: i === 0 ? 'failed' : 'success',
            durationMs: 10,
            startedAt: 1000 + i,
          }),
        ),
      )
      const h = (await new LocalHistoryProvider(indexDb(cache)).loadFor(['pkg#test'])).get(
        'pkg#test',
      )!
      expect([h.runs, h.successRate]).toEqual([50, 1])
    } finally {
      cache.close()
    }
  })

  it('issues no query for no ids, and the key pass only for a failed, unretried pair', async () => {
    // Both are cost gates: the verdicts agree without them, so the row
    // counts what reaches the database.
    const cache = makeCache()
    try {
      const run = (task: string, status: RunRecord['status'], attempts: number) => ({
        ...mkRun({ hash: task, project: 'pkg', task, status, durationMs: 10, startedAt: 1000 }),
        attempts,
      })
      runHistory(cache).recordRuns([
        run('green', 'success', 1),
        // Failed once, then passed on a retry: the retry already proves it.
        run('retried', 'failed', 1),
        run('retried', 'success', 2),
        run('broke', 'failed', 1),
      ])
      const db = indexDb(cache)
      const bound: unknown[][] = []
      const query = db.query.bind(db)
      vi.spyOn(db, 'query').mockImplementation(((sql: string) => {
        const stmt = query(sql)
        // Not the one probe for hits kept packed (`expandHits`).
        if (sql.includes('FROM main.run_hits LIMIT 1')) return stmt
        return {
          get: (...args: unknown[]) => (bound.push(['get', ...args]), stmt.get(...(args as []))),
          all: (...args: unknown[]) => (
            bound.push([sql.includes('VALUES') ? 'keys' : 'all', ...args]),
            stmt.all(...(args as []))
          ),
        }
      }) as never)
      const provider = new LocalHistoryProvider(db)
      expect((await provider.loadFor([])).size).toBe(0)
      expect(bound).toEqual([])
      await provider.loadFor(['pkg#green', 'pkg#retried', 'pkg#broke'])
      expect(bound).toEqual([
        ['get', 50],
        ['all', 0],
        ['get'],
        // Whether the store timed anything: an empty one asks no tier.
        ['get'],
        // The forecast: one statement for every task, not one per task.
        [
          'all',
          JSON.stringify([
            ['pkg', 'broke'],
            ['pkg', 'green'],
            ['pkg', 'retried'],
          ]),
        ],
        ['keys', 0, 'pkg', 'broke'],
      ])
    } finally {
      vi.restoreAllMocks()
      cache.close()
    }
  })

  it('returns nothing for tasks with no prior runs', async () => {
    const cache = makeCache()
    try {
      const provider = new LocalHistoryProvider(indexDb(cache))
      const table = await provider.loadFor(['nope#nada'])
      expect(table.size).toBe(0)
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('classifies as stable when 0 failures', async () => {
    const cache = makeCache()
    try {
      const rows = Array.from({ length: 5 }, (_, i) =>
        mkRun({
          hash: 'h' + i,
          project: 'pkg',
          task: 'lint',
          status: 'success',
          cacheHit: false,
          durationMs: 200,
          startedAt: 1000 * i + 1000,
        }),
      )
      runHistory(cache).recordRuns(rows)
      const provider = new LocalHistoryProvider(indexDb(cache))
      const table = await provider.loadFor(['pkg#lint'])
      expect(table.get('pkg#lint')!.failureMode).toBe('stable')
    } finally {
      cache.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })
})

// Retention ran in every handle's close, a reading verb's included: `vx
// last --list` over month-old runs emptied the history it listed, and
// `vx cache clean --dry` pruned it (item 1004).
describe('a reading handle prunes no history', () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('month-old runs survive an inspect and a writing close; a prune drops them (CONTROL)', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vx-inspect-prune-'))
    const old = Date.now() - 40 * 24 * 60 * 60 * 1000
    const counts = (db: Database) => [
      (db.query('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n,
      (db.query('SELECT COUNT(*) AS n FROM invocations').get() as { n: number }).n,
    ]
    const writer = new Cache(dir)
    runHistory(writer).recordRunBundle({
      runs: [
        mkRun({
          hash: 'h',
          project: 'p',
          task: 't',
          status: 'success',
          durationMs: 5,
          startedAt: old,
        }),
      ],
      invocation: mkInvocation('r-' + old, old),
    })
    expect(counts(indexDb(writer))).toEqual([1, 1])
    // Released without its own close, which would prune: the rows under
    // test are the reader's to keep. `true` finalizes the writer's prepared
    // statements, which a plain close waits on with the file held open.
    indexDb(writer).close(true)

    const reader = Cache.inspect(dir)
    expect(counts(indexDb(reader))).toEqual([1, 1])
    reader.close()

    const again = new Cache(dir)
    expect(counts(indexDb(again))).toEqual([1, 1])
    again.close()
    const pruner = new Cache(dir)
    expect(counts(indexDb(pruner))).toEqual([1, 1])
    await pruner.prune({ olderThanMs: 0 })
    pruner.close()
    const after = Cache.inspect(dir)
    expect(counts(indexDb(after))).toEqual([0, 0])
    after.close()
  })
})
