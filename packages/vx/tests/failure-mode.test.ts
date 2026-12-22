// The flakiness RULE, pinned at the unit it was extracted into.
//
// `failure-mode.ts` exists because `metrics.getHistory` and
// `LocalHistoryProvider` encoded this rule independently and drifted into
// OPPOSITE verdicts on identical rows (five failures on five distinct keys
// read `stable` on one surface and `flaky-fatal` on the other). So these
// tests assert the rule itself — flakiness needs a NONDETERMINISM signal, a
// within-run retry or one cache key that failed, passed and failed again — and
// then assert both consumers still answer it identically.
//
// The consumer-level suites (history.test.ts, metrics.test.ts) exercise the
// surfaces; this one exercises the primitives they share.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { indexDb, Cache } from '../src/cache/index.js'
import { KEYED_RUNS_SQL } from '../src/index-db/index.js'
import { type RunRecord, runHistory } from '../src/history/index.js'
import {
  classifyFailureMode,
  detectFlaky,
  flakyTasks,
  knownFlaky,
  mixedOutcomeKeyCount,
} from '../src/history/failure-mode.js'

/** Monotonic `started_at` so row ordering is deterministic across a file run. */
let seq = 0

function mkRun(args: {
  hash?: string
  project: string
  task: string
  status?: RunRecord['status']
  cacheHit?: boolean
  attempts?: number
  durationMs?: number
  startedAt?: number
}): RunRecord {
  const startedAt = args.startedAt ?? 1_700_000_000_000 + seq++
  const durationMs = args.durationMs ?? 10
  return {
    // `hash` is OMITTED (not `undefined`) when absent so `bindRun`'s `?? ''`
    // sentinel is what lands in the column — the keyless shape production
    // writes for a skipped or persistent outcome.
    ...(args.hash !== undefined ? { hash: args.hash } : {}),
    project: args.project,
    task: args.task,
    status: args.status ?? 'success',
    exitCode: args.status === 'failed' ? 1 : 0,
    durationMs,
    forwardArgs: [],
    startedAt,
    endedAt: startedAt + durationMs,
    runId: `r-${startedAt}`,
    cpuMs: durationMs,
    peakRssBytes: 0,
    wallclockStartNs: 0n,
    wallclockEndNs: 0n,
    cacheHit: args.cacheHit ?? false,
    ...(args.attempts !== undefined ? { attempts: args.attempts } : {}),
  }
}

/** Open a throwaway cache, seed `rows`, hand the raw handle to `fn`. */
async function withRuns(
  rows: readonly RunRecord[],
  fn: (db: Database, cache: Cache) => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'vx-failure-mode-'))
  const cache = new Cache(dir)
  try {
    if (rows.length > 0) runHistory(cache).recordRuns(rows)
    await fn(indexDb(cache), cache)
  } finally {
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * A `Database` stand-in that records every SQL string executed through it.
 * `classifyFailureMode` only ever calls `db.query(sql).get(...)`, so this is
 * a faithful pass-through — it exists to prove the DB is NOT touched on the
 * paths the short-circuits are supposed to keep it off.
 */
function countingDb(real: Database): { db: Database; queries: string[] } {
  const queries: string[] = []
  const db = {
    query(sql: string) {
      // Not the one probe for hits kept packed (`expandHits`), asked of any
      // connection once, nor the entries that stand for them (`recordEntryPasses`).
      if (!sql.includes('run_hits') && !sql.includes('FROM entries')) queries.push(sql)
      return real.query(sql)
    },
  } as unknown as Database
  return { db, queries }
}

// ---------------------------------------------------------------------------
// mixedOutcomeKeyCount — the cross-run nondeterminism signal
// ---------------------------------------------------------------------------

describe('mixedOutcomeKeyCount', () => {
  it('returns 0 for a pair that has never run', async () => {
    await withRuns([], (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
    })
  })

  it('returns 0 when every run succeeded', async () => {
    // No failure anywhere, so no key can be mixed however many runs there are.
    const rows = [1, 2, 3].map((i) => mkRun({ hash: `k${i}`, project: 'pkg', task: 'test' }))
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
    })
  })

  it('returns 0 for five failures on five DISTINCT keys', async () => {
    // THE case the pre-extraction fork got wrong: five reds look alarming, but
    // every one sits on its own inputs. That is five legitimate breaks (a
    // regression), not one task behaving differently on identical inputs.
    const rows = [0, 1, 2, 3, 4].map((i) =>
      mkRun({ hash: `break-${i}`, project: 'pkg', task: 'lint', status: 'failed' }),
    )
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'lint')).toBe(0)
    })
  })

  it('returns 0 when ONE key failed repeatedly and never succeeded', async () => {
    // A deterministic break: the same inputs fail every time. Reproducible is
    // the opposite of flaky, so this must not earn a nondeterminism verdict.
    const rows = [0, 1, 2].map(() =>
      mkRun({ hash: 'stuck', project: 'pkg', task: 'lint', status: 'failed' }),
    )
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'lint')).toBe(0)
    })
  })

  it('does not count a key that failed and later succeeded', async () => {
    // A recovery: the environment was broken (a missing tool, a service
    // down) and the first pass came once it was fixed. Nothing has shown
    // these inputs going red after green.
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'success' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
    })
  })

  it('does not count a key that succeeded and later failed', async () => {
    // It may be the first failure of a break outside its inputs: only a pass
    // after it, and another failure, say the result flips (M 2026-12-22).
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
    })
  })

  it('counts a key that failed, succeeded and failed again', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'success' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(1)
    })
  })

  // A HIT replays a pass that may be older than the failure, so a failure, a
  // hit and a failure may be one break under `--force`: only a command that
  // passed shows the result flipped, as the history server is told.
  for (const [status, cacheHit] of [
    ['cache-hit', false],
    ['cache-hit-remote', false],
    ['success', true],
  ] as const) {
    it(`a '${status}' row with cache_hit ${cacheHit} between two failures is not the pass`, async () => {
      const rows = [
        mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
        mkRun({ hash: 'K', project: 'pkg', task: 'test', status, cacheHit }),
        mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      ]
      await withRuns(rows, (db) => {
        expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
      })
    })
  }

  it('counts each mixed key once and ignores clean keys beside them', async () => {
    // The return value is a COUNT OF KEYS, not of rows: three failures on one
    // mixed key must not read as three separate flakes.
    const rows = [
      mkRun({ hash: 'M1', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'M1', project: 'pkg', task: 'test', status: 'success' }),
      mkRun({ hash: 'M1', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'M1', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'M2', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'M2', project: 'pkg', task: 'test', status: 'success' }),
      mkRun({ hash: 'M2', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'clean-a', project: 'pkg', task: 'test', status: 'success' }),
      mkRun({ hash: 'clean-b', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(2)
    })
  })

  it('never groups keyless rows: a keyless failure beside a keyless success is not a flake', async () => {
    // `hash` is `''` for an outcome that derived no key (skipped, persistent).
    // Without the `hash <> ''` guard every such row collapses into ONE `''`
    // group, so a skipped-then-succeeded task would fabricate a flake verdict
    // out of two rows that never described the same inputs — because they
    // describe NO inputs.
    const rows = [
      mkRun({ project: 'pkg', task: 'dev', status: 'failed' }),
      mkRun({ project: 'pkg', task: 'dev', status: 'success' }),
      mkRun({ project: 'pkg', task: 'dev', status: 'skipped' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'dev')).toBe(0)
    })
  })

  it('ignores keyless rows when judging a real key', async () => {
    // The only success is keyless, so key `K` has failures and no pass: still
    // a deterministic break. A keyless row can neither corroborate nor refute.
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ project: 'pkg', task: 'test', status: 'success' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
    })
  })

  it('scopes strictly to the (project, task) pair', async () => {
    // A flake in one package must not paint its neighbours — nor a sibling
    // task in the same package — as flaky.
    const rows = [
      mkRun({ hash: 'K', project: 'pkg-a', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg-a', task: 'test', status: 'success' }),
      mkRun({ hash: 'K', project: 'pkg-a', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K2', project: 'pkg-b', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K3', project: 'pkg-a', task: 'build', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg-a', 'test')).toBe(1)
      expect(mixedOutcomeKeyCount(db, 'pkg-b', 'test')).toBe(0)
      expect(mixedOutcomeKeyCount(db, 'pkg-a', 'build')).toBe(0)
    })
  })

  it('does not mix two pairs that happen to share a cache key string', async () => {
    // `hash` is unique per task in practice, but the GROUP BY is over the
    // pair-filtered set — grouping globally by hash would let one pair's red
    // and another's green combine into a flake neither of them had.
    const rows = [
      mkRun({ hash: 'SHARED', project: 'pkg-a', task: 'test', status: 'failed' }),
      mkRun({ hash: 'SHARED', project: 'pkg-b', task: 'test', status: 'success' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg-a', 'test')).toBe(0)
      expect(mixedOutcomeKeyCount(db, 'pkg-b', 'test')).toBe(0)
    })
  })

  it('treats project and task as bound data, never as SQL', async () => {
    const nasty = "'; DROP TABLE runs; --"
    const rows = [
      mkRun({ hash: 'K', project: nasty, task: nasty, status: 'failed' }),
      mkRun({ hash: 'K', project: nasty, task: nasty, status: 'success' }),
      mkRun({ hash: 'K', project: nasty, task: nasty, status: 'failed' }),
      mkRun({ hash: 'S', project: 'pkg', task: 'test', status: 'success' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, nasty, nasty)).toBe(1)
      // The table survived — the payload was a value, not a statement.
      expect(mixedOutcomeKeyCount(db, 'pkg', 'test')).toBe(0)
    })
  })

  it('handles unicode names and a task name containing #', async () => {
    // `history.ts` splits `project#task` on the FIRST `#` and its comment
    // records that filtering on a concatenated `project || '#' || task`
    // expression was reverted (it defeated the index). This pins that the
    // helper takes the two fields SEPARATELY, so re-concatenating would break.
    const rows = [
      mkRun({ hash: 'K', project: '@scope/pkg-ü', task: 'test#unit', status: 'failed' }),
      mkRun({ hash: 'K', project: '@scope/pkg-ü', task: 'test#unit', status: 'success' }),
      mkRun({ hash: 'K', project: '@scope/pkg-ü', task: 'test#unit', status: 'failed' }),
      mkRun({ hash: 'K', project: '@scope/pkg-ü#test', task: 'unit', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, '@scope/pkg-ü', 'test#unit')).toBe(1)
      expect(mixedOutcomeKeyCount(db, '@scope/pkg-ü#test', 'unit')).toBe(0)
    })
  })
})

// ---------------------------------------------------------------------------
// classifyFailureMode — the verdict
// ---------------------------------------------------------------------------

describe('classifyFailureMode', () => {
  it('is stable for zero runs', async () => {
    await withRuns([], (db) => {
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 0, failures: 0, retried: 0 })).toBe(
        'stable',
      )
    })
  })

  it('is stable for a single successful run', async () => {
    const rows = [mkRun({ hash: 'k1', project: 'pkg', task: 'test' })]
    await withRuns(rows, (db) => {
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 1, failures: 0, retried: 0 })).toBe(
        'stable',
      )
    })
  })

  it('is stable when every run succeeded', async () => {
    const rows = [1, 2, 3, 4, 5].map((i) => mkRun({ hash: `k${i}`, project: 'pkg', task: 'test' }))
    await withRuns(rows, (db) => {
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 5, failures: 0, retried: 0 })).toBe(
        'stable',
      )
    })
  })

  it('is stable for five failures on five DISTINCT keys', async () => {
    // The sharpest case in this file. A naive `failures / total` heuristic
    // calls this flaky-fatal; the rule calls it a break, because nothing here
    // shows the task behaving two ways on one set of inputs.
    const rows = [0, 1, 2, 3, 4].map((i) =>
      mkRun({ hash: `break-${i}`, project: 'pkg', task: 'lint', status: 'failed' }),
    )
    await withRuns(rows, (db) => {
      expect(classifyFailureMode(db, 'pkg', 'lint', { total: 5, failures: 5, retried: 0 })).toBe(
        'stable',
      )
    })
  })

  it('is stable for a deterministic break: every failure on ONE key, never green', async () => {
    const rows = [0, 1, 2].map(() =>
      mkRun({ hash: 'stuck', project: 'pkg', task: 'lint', status: 'failed' }),
    )
    await withRuns(rows, (db) => {
      // Three failures on ONE key that has never succeeded is a deterministic
      // break, not flake: there is no nondeterminism signal — no within-run
      // retry, and no key that failed again after a pass. Calling this flaky is
      // what the pre-rule `failures < total/5` heuristic did, and it is what
      // sends a developer to bolt `exec.retries` onto a real breakage.
      expect(classifyFailureMode(db, 'pkg', 'lint', { total: 3, failures: 3, retried: 0 })).toBe(
        'stable',
      )
    })
  })

  it('is flaky when one key failed, passed and failed again', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'success' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 3, failures: 2, retried: 0 })).toBe(
        'flaky-fatal',
      )
    })
  })

  it('is flaky on a within-run retry even with ZERO failed rows', async () => {
    // The run went green, on attempt 2. Nothing in the row counts is red, so
    // only the retry signal can see this — and it is the STRONGEST evidence
    // there is: identical inputs, same machine, same minute, two outcomes.
    //
    // The severity lands on RECOVERABLE, and that is the right reading rather
    // than a rounding accident: severity is `failures < total/5`, and with zero
    // failed ROWS the task did recover every time it was observed. The signal
    // is what matters — a retried-green task is flaky, and reporting it as
    // `stable` is what would send someone hunting a phantom.
    const rows = [mkRun({ hash: 'k1', project: 'pkg', task: 'test', attempts: 2 })]
    await withRuns(rows, (db) => {
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 1, failures: 0, retried: 1 })).toBe(
        'flaky-recoverable',
      )
    })
  })

  it('lets a within-run retry outrank the absence of any mixed key', async () => {
    // Five failures on distinct keys is `stable` on its own (asserted above).
    // Add ONE retried row and the verdict must flip: the retry is direct
    // evidence, and it must not be gated behind the inferred key signal.
    const rows = [
      ...[0, 1, 2, 3, 4].map((i) =>
        mkRun({ hash: `break-${i}`, project: 'pkg', task: 'lint', status: 'failed' }),
      ),
      mkRun({ hash: 'green', project: 'pkg', task: 'lint', attempts: 3 }),
    ]
    await withRuns(rows, (db) => {
      expect(mixedOutcomeKeyCount(db, 'pkg', 'lint')).toBe(0)
      expect(classifyFailureMode(db, 'pkg', 'lint', { total: 6, failures: 5, retried: 1 })).toBe(
        'flaky-fatal',
      )
    })
  })

  // Severity split, once a flaky signal exists: `failures < total / 5`.
  // The boundary is exact, so an off-by-one in the comparison silently
  // downgrades a task that fails a fifth of the time to "recoverable".
  const severity: readonly [number, number, 'flaky-recoverable' | 'flaky-fatal'][] = [
    [10, 1, 'flaky-recoverable'], // 1 < 2
    [10, 2, 'flaky-fatal'], // 2 < 2 is false — exactly at the boundary
    [10, 3, 'flaky-fatal'],
    [100, 19, 'flaky-recoverable'], // 19 < 20
    [100, 20, 'flaky-fatal'],
    [5, 0, 'flaky-recoverable'], // retry-only: 0 < 1
    [5, 1, 'flaky-fatal'], // 1 < 1 is false
    [1, 0, 'flaky-recoverable'], // 0 < 0.2
  ]
  for (const [total, failures, expected] of severity) {
    it(`grades ${failures}/${total} failures as ${expected}`, async () => {
      // A real mixed key supplies the flaky signal for the failing cases; the
      // zero-failure rows lean on `retried` instead (the only other signal).
      const rows = [
        mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
        mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'success' }),
        mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      ]
      await withRuns(rows, (db) => {
        expect(
          classifyFailureMode(db, 'pkg', 'test', {
            total,
            failures,
            retried: failures === 0 ? 1 : 0,
          }),
        ).toBe(expected)
      })
    })
  }

  it('does not touch the database when nothing failed and nothing retried', async () => {
    // The `failures > 0 &&` short-circuit is a load-bearing perf property: it
    // keeps a GROUP BY scan off the path taken by every healthy task, which is
    // almost all of them on a warm monorepo.
    const rows = [mkRun({ hash: 'k1', project: 'pkg', task: 'test' })]
    await withRuns(rows, (real) => {
      const { db, queries } = countingDb(real)
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 1, failures: 0, retried: 0 })).toBe(
        'stable',
      )
      expect(queries).toEqual([])
    })
  })

  it('does not touch the database when a retry already proves flakiness', async () => {
    // `retried > 0 ||` short-circuits before the key scan: the verdict cannot
    // change, so the query would be pure cost.
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'success', attempts: 2 }),
    ]
    await withRuns(rows, (real) => {
      const { db, queries } = countingDb(real)
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 2, failures: 1, retried: 1 })).toBe(
        'flaky-fatal',
      )
      expect(queries).toEqual([])
    })
  })

  it('queries exactly once when failures exist and no retry was recorded', async () => {
    // The control for the two short-circuit tests above: without it, a helper
    // that never queried at all would pass both of them.
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'success' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (real) => {
      const { db, queries } = countingDb(real)
      expect(classifyFailureMode(db, 'pkg', 'test', { total: 3, failures: 2, retried: 0 })).toBe(
        'flaky-fatal',
      )
      expect(queries).toHaveLength(1)
      // And it is the keyed scan, not some broader read.
      expect(queries[0]).toContain(KEYED_RUNS_SQL)
    })
  })
})

// ---------------------------------------------------------------------------
// The two core consumers must not fork again
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// detectFlaky — the per-run surface, judged before the run's rows land
// ---------------------------------------------------------------------------

describe('detectFlaky', () => {
  const cand = (
    hash: string,
    status: 'success' | 'failed' = 'success',
    attempts = 1,
    project = 'pkg',
    task = 'test',
  ) => ({ project, task, hash, status, attempts })

  it('asks nothing with no candidate (a run of hits and skips)', async () => {
    await withRuns(
      [mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' })],
      (real) => {
        const { db, queries } = countingDb(real)
        expect(detectFlaky(db, [])).toEqual([])
        expect(queries).toEqual([])
      },
    )
  })

  it('a green miss on keys that never failed is ONE probe of the failed rows, no scan', async () => {
    const rows = [
      mkRun({ hash: 'A', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'B', project: 'pkg', task: 'test' }),
    ]
    await withRuns(rows, (real) => {
      const { db, queries } = countingDb(real)
      expect(detectFlaky(db, [cand('B'), cand('C')])).toEqual([])
      expect(queries).toHaveLength(1)
      expect(queries[0]).toContain("status = 'failed'")
      expect(queries[0]).not.toContain('passes')
      // The probe is served by the partial index, not a table scan.
      const plan = real.query(`EXPLAIN QUERY PLAN ${queries[0]}`).all('B', 'C') as {
        detail: string
      }[]
      expect(plan.map((p) => p.detail).join(' | ')).toContain('USING INDEX task_outcomes_hash')
    })
  })

  // One failure after a pass may be the first of a break (M 2026-12-22).
  it('a key that passed, then failed, is no flake, and neither is its next pass', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows.slice(0, 1), (db) => {
      expect(detectFlaky(db, [cand('K', 'failed')])).toEqual([])
      expect(knownFlaky(db, 'pkg', 'test', 'K')).toBe(false)
    })
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K')])).toEqual([])
      expect(flakyTasks(db)).toEqual([])
    })
  })

  it('names a failure on a key that failed and passed before, counting this run', async () => {
    // The hit replays the pass already on record: it adds none (v38).
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', cacheHit: true }),
    ]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K', 'failed')])).toEqual([
        { ...cand('K', 'failed'), taskId: 'pkg#test', passes: 1, failures: 2 },
      ])
    })
  })

  it('a failure on a key that never passed is a break, not a flake (control)', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'J', project: 'pkg', task: 'test' }),
    ]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K', 'failed')])).toEqual([])
      expect(detectFlaky(db, [cand('N', 'failed')])).toEqual([])
    })
  })

  it('a first pass after only failures is a recovery, not a flake', async () => {
    // The parity-lane case: a task failed for an environment reason, then
    // passed on the same key once fixed, and its row read "flaky - failed 1×
    // before".
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K')])).toEqual([])
    })
  })

  it('names a pass on a key that failed, passed and failed again', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K')])).toEqual([
        { ...cand('K'), taskId: 'pkg#test', passes: 2, failures: 2 },
      ])
    })
  })

  it('a failure-only history then a pass is not flagged; a failure after that pass is', async () => {
    const rows = [mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' })]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K')])).toEqual([])
    })
    const recovered = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
    ]
    await withRuns(recovered, (db) => {
      expect(detectFlaky(db, [cand('K', 'failed')])).toEqual([
        { ...cand('K', 'failed'), taskId: 'pkg#test', passes: 1, failures: 2 },
      ])
    })
  })

  it('a within-run retry that passed is flaky with no history at all', async () => {
    await withRuns([], (db) => {
      expect(detectFlaky(db, [cand('K', 'success', 2)])).toEqual([
        { ...cand('K', 'success', 2), taskId: 'pkg#test', passes: 1, failures: 0 },
      ])
    })
  })

  it('a retry that never passed is a break; one on a key that recovered is a flake', async () => {
    await withRuns([], (db) => {
      expect(detectFlaky(db, [cand('K', 'failed', 3)])).toEqual([])
    })
    const recovered = [
      mkRun({ hash: 'K', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'test' }),
    ]
    await withRuns(recovered, (db) => {
      expect(detectFlaky(db, [cand('K', 'failed', 3)])).toEqual([
        { ...cand('K', 'failed', 3), taskId: 'pkg#test', passes: 1, failures: 2 },
      ])
    })
  })

  it('scopes to the (project, task) pair even when another pair shares the key string', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'other', task: 'test', status: 'failed' }),
      mkRun({ hash: 'K', project: 'other', task: 'test' }),
      mkRun({ hash: 'K', project: 'other', task: 'test', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K')])).toEqual([])
      expect(detectFlaky(db, [cand('K', 'success', 1, 'other')])).toHaveLength(1)
    })
  })

  it('judges every candidate past the first chunk of 500, and the last of each chunk', async () => {
    const rows = ['K499', 'K1100'].flatMap((hash) => [
      mkRun({ hash, project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash, project: 'pkg', task: 'test' }),
      mkRun({ hash, project: 'pkg', task: 'test', status: 'failed' }),
    ])
    await withRuns(rows, (db) => {
      const many = Array.from({ length: 1200 }, (_, i) => cand(`K${i}`))
      expect(detectFlaky(db, many).map((f) => f.hash)).toEqual(['K499', 'K1100'])
    })
  })

  it('does not mix two tasks of one project that share a key string', async () => {
    const rows = [
      mkRun({ hash: 'K', project: 'pkg', task: 'lint', status: 'failed' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'lint' }),
      mkRun({ hash: 'K', project: 'pkg', task: 'lint', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(detectFlaky(db, [cand('K')])).toEqual([])
      expect(detectFlaky(db, [cand('K', 'success', 1, 'pkg', 'lint')])).toHaveLength(1)
    })
  })

  it('probes only first-attempt passes: a failure or a retry goes straight to the scan', async () => {
    await withRuns([], (real) => {
      const { db, queries } = countingDb(real)
      expect(detectFlaky(db, [cand('K', 'failed'), cand('R', 'success', 2)])).toEqual([
        { ...cand('R', 'success', 2), taskId: 'pkg#test', passes: 1, failures: 0 },
      ])
      expect(queries).toHaveLength(1)
      expect(queries[0]).toContain('passes')
    })
  })
})

describe('flakyTasks', () => {
  it('is empty with no history and with a history that never mixed', async () => {
    await withRuns([], (db) => expect(flakyTasks(db)).toEqual([]))
    const rows = [
      mkRun({ hash: 'A', project: 'pkg', task: 'test', status: 'failed' }),
      mkRun({ hash: 'B', project: 'pkg', task: 'test' }),
      mkRun({ hash: 'C', project: 'pkg', task: 'lint', status: 'failed' }),
      mkRun({ hash: 'C', project: 'pkg', task: 'lint', status: 'failed' }),
      mkRun({ hash: 'D', project: 'pkg', task: 'e2e', status: 'failed' }),
      mkRun({ hash: 'D', project: 'pkg', task: 'e2e' }),
    ]
    await withRuns(rows, (db) => expect(flakyTasks(db)).toEqual([]))
  })

  it('lists each task with a mixed key, most failures first, with its keys and counts', async () => {
    const rows = [
      // web#test: two mixed keys, 5 failures / 3 passes.
      mkRun({ hash: 'A', project: 'web', task: 'test', status: 'failed' }),
      mkRun({ hash: 'A', project: 'web', task: 'test' }),
      mkRun({ hash: 'A', project: 'web', task: 'test', status: 'failed' }),
      mkRun({ hash: 'B', project: 'web', task: 'test', status: 'failed' }),
      mkRun({ hash: 'B', project: 'web', task: 'test' }),
      mkRun({ hash: 'B', project: 'web', task: 'test', status: 'failed' }),
      mkRun({ hash: 'B', project: 'web', task: 'test', status: 'failed' }),
      mkRun({ hash: 'B', project: 'web', task: 'test' }),
      // A clean key beside them is not counted.
      mkRun({ hash: 'C', project: 'web', task: 'test' }),
      // api#e2e: one mixed key.
      mkRun({ hash: 'D', project: 'api', task: 'e2e', status: 'failed' }),
      mkRun({ hash: 'D', project: 'api', task: 'e2e' }),
      mkRun({ hash: 'D', project: 'api', task: 'e2e', status: 'failed' }),
      // A deterministic break stays out.
      mkRun({ hash: 'E', project: 'api', task: 'build', status: 'failed' }),
    ]
    await withRuns(rows, (db) => {
      expect(flakyTasks(db)).toEqual([
        { taskId: 'web#test', project: 'web', task: 'test', keys: 2, passes: 3, failures: 5 },
        { taskId: 'api#e2e', project: 'api', task: 'e2e', keys: 1, passes: 1, failures: 2 },
      ])
    })
  })

  it('lists a key that passed only on a retry, its failed attempts as failures', async () => {
    const rows = [
      mkRun({ hash: 'R', project: 'web', task: 'test', attempts: 3 }),
      // A retried run that failed in the end proves no pass: a break.
      mkRun({ hash: 'S', project: 'web', task: 'lint', status: 'failed', attempts: 2 }),
    ]
    await withRuns(rows, (db) => {
      expect(flakyTasks(db)).toEqual([
        { taskId: 'web#test', project: 'web', task: 'test', keys: 1, passes: 1, failures: 2 },
      ])
    })
  })

  it('breaks a failure tie by passes, then project, then task', async () => {
    const mixed = (project: string, task: string, passes: number) => [
      mkRun({ hash: `${project}-${task}`, project, task, status: 'failed' }),
      ...Array.from({ length: passes }, () => mkRun({ hash: `${project}-${task}`, project, task })),
      mkRun({ hash: `${project}-${task}`, project, task, status: 'failed' }),
    ]
    const rows = [
      ...mixed('b', 'a', 1),
      ...mixed('a', 'z', 1),
      ...mixed('a', 'y', 1),
      ...mixed('c', 'c', 2),
    ]
    await withRuns(rows, (db) => {
      expect(flakyTasks(db).map((t) => t.taskId)).toEqual(['c#c', 'a#y', 'a#z', 'b#a'])
    })
  })
})
