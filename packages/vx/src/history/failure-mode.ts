// The flakiness verdict, in one place: the all-time per-task query here and
// `LocalHistoryProvider`'s bounded window both build on `mixedOutcomeKeysSql`
// + `failureModeOf`. The per-run detector (`detectFlaky`) and the doctor's
// list (`flakyTasks`) read the same per-key projection (`keyOutcomesSql`)
// over the shared store's flaky record (`task_outcomes`), so every worktree
// of a repo judges a key on what all of them saw.

import type { Database } from 'bun:sqlite'
import { KEYED_RUNS_SQL, recordEntryPasses } from '../index-db/index.js'
import { expandHits } from './run-history.js'
import { isCacheHit, TASK_STATUSES } from '../graph/index.js'

// SQL hit set derived from the predicate — never a hand-typed list and never
// a prefix LIKE (a prefix counts any status merely NAMED cache-hit-*). The
// status-vocabulary tripwire greps both wrong forms.
const HIT_STATUSES = `(${TASK_STATUSES.filter(isCacheHit)
  .map((s) => `'${s}'`)
  .join(', ')})`

/** The shared store's flaky record: what `detectFlaky` and `flakyTasks` read. */
const OUTCOMES = 'task_outcomes'

export type FailureMode = 'stable' | 'flaky-recoverable' | 'flaky-fatal'

/**
 * Per-key outcome projection: every keyed (project, task, hash) under
 * `source` (`runs`, or a relation with its `id`, `project`, `task`, `hash`,
 * `status`, `cache_hit`, `cached` columns) with how often it failed, how often it
 * passed — an executed success or a cache hit, which replays a success —
 * whether it passed AFTER a failure (`recovered`), and how often it failed
 * after that (`relapses`). A hit is no such pass: it replays one that may be
 * older than the failure. A task with
 * no `cache: true` keys on its config alone and runs every time, so its key
 * says nothing about its inputs: no reader counts it, as no run's row
 * calls it flaky. Nor is a row that names a `blocked_by`: it ran behind a
 * failure or on a dependency that did not run, on bytes its key never named, so its
 * pass or failure is not the key's. Every flakiness reader is a filter over this one
 * projection.
 */
function keyOutcomesSql(source: string, where = ''): string {
  // The flaky record keeps only rows that observed their key (run-history.ts
  // `observesKey`), so it carries none of the filter's columns.
  // A failed `runs` row counts where that record holds one of its key: a
  // command that never started left a row and no mark there.
  const keyed =
    source === OUTCOMES
      ? '1'
      : `${KEYED_RUNS_SQL} AND cached IS NOT 0 AND blocked_by IS NULL
           AND (status <> 'failed' OR EXISTS (SELECT 1 FROM ${OUTCOMES} AS o
             WHERE o.hash = ${source}.hash AND o.status = 'failed'))`
  // A `runs` id is run order. The flaky record's is write order, which
  // worktrees sharing it break: a pass one kept packed is written after
  // another's later failure, so it is read in the order the tasks started.
  const seq =
    source === OUTCOMES
      ? 'ROW_NUMBER() OVER (PARTITION BY project, task, hash ORDER BY recorded_at, id)'
      : 'id'
  return `SELECT project, task, hash, SUM(failed) AS failures, SUM(passed) AS passes,
       SUM(retried) AS retried_failures,
       recovery IS NOT NULL AS recovered,
       SUM(CASE WHEN failed = 1 AND seq > recovery THEN 1 ELSE 0 END) AS relapses
       FROM (SELECT *, MIN(CASE WHEN (retried > 0 OR seq > first_failure) AND ran = 1 THEN seq END)
           OVER (PARTITION BY project, task, hash) AS recovery
         FROM (SELECT *, MIN(CASE WHEN failed = 1 THEN seq END)
             OVER (PARTITION BY project, task, hash) AS first_failure
         FROM (SELECT project, task, hash, ${seq} AS seq,
             CASE WHEN status = 'failed' THEN 1 ELSE 0 END AS failed,
             CASE WHEN status = 'success'${source === OUTCOMES ? '' : ' AND cache_hit IS NOT 1'}
               THEN 1 ELSE 0 END AS ran,
             CASE WHEN status = 'success' AND attempts > 1 THEN attempts - 1 ELSE 0 END AS retried,
             CASE WHEN status = 'success' OR status IN ${HIT_STATUSES}${source === OUTCOMES ? '' : ' OR cache_hit = 1'}
               THEN 1 ELSE 0 END AS passed
           FROM ${source}
           WHERE ${keyed}${where})))
       GROUP BY project, task, hash`
}

/**
 * Per-key outcome subquery: the distinct cache keys under `source` that
 * FAILED, PASSED AND FAILED AGAIN (2026-12-22), the rule the history server
 * keeps too. A failure whose key never succeeded is a legitimate break (a
 * changed input that fails), failures that end in a pass are a recovery (a
 * missing tool installed, a service brought up), and one failure after a pass
 * may be the first of a break (that service down): none is flakiness. One
 * projection of the rule serves the all-time query below and the windowed one
 * in `history.ts`.
 */
export function mixedOutcomeKeysSql(source: string, where = ''): string {
  return `SELECT project, task FROM (${keyOutcomesSql(source, where)})
       WHERE relapses > 0`
}

/** Mixed-outcome keys of one (project, task) over its WHOLE recorded history. */
export function mixedOutcomeKeyCount(db: Database, project: string, task: string): number {
  expandHits(db)
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM (${mixedOutcomeKeysSql('main.runs', ' AND project = ? AND task = ?')})`,
    )
    .get(project, task) as { n: number }
  return row.n
}

/**
 * The verdict. Flaky requires a NONDETERMINISM signal: a within-run retry,
 * or a cache key that failed, passed and failed again (`mixedKeys`). Failures
 * alone — each on its own key — are legitimate breaks, however many there
 * are. `mixedKeys` is a thunk so a task that never failed is stable without
 * the key count being computed at all.
 */
export function failureModeOf(
  counts: { total: number; failures: number; retried: number },
  mixedKeys: () => number,
): FailureMode {
  const flakySignal = counts.retried > 0 || (counts.failures > 0 && mixedKeys() > 0)
  if (!flakySignal) return 'stable'
  return counts.failures < counts.total / 5 ? 'flaky-recoverable' : 'flaky-fatal'
}

/** `failureModeOf` over a task's whole recorded history (the DB is not touched unless it failed). */
export function classifyFailureMode(
  db: Database,
  project: string,
  task: string,
  counts: { total: number; failures: number; retried: number },
): FailureMode {
  return failureModeOf(counts, () => mixedOutcomeKeyCount(db, project, task))
}

/** An executed, keyed outcome of the run in progress — what `detectFlaky` judges. */
export interface FlakyCandidate {
  project: string
  task: string
  hash: string
  status: 'success' | 'failed'
  /** Attempts this run took; > 1 is a within-run retry. */
  attempts: number
}

/** One task the run just proved nondeterministic. */
export interface FlakyFinding extends FlakyCandidate {
  /** `project#task`. */
  taskId: string
  /** Outcomes on record for this exact key, this run's included. */
  passes: number
  failures: number
}

// Bound parameters per statement: SQLite's compile-time cap is 32 766 in
// every build Bun ships, but a run can execute more tasks than that only in
// theory — chunking keeps the query shape identical at any size.
const IN_CHUNK = 500

function chunked<T>(items: readonly T[], each: (chunk: readonly T[]) => void): void {
  for (let i = 0; i < items.length; i += IN_CHUNK) each(items.slice(i, i + IN_CHUNK))
}

const keyOf = (c: { project: string; task: string; hash: string }): string =>
  `${c.project}\0${c.task}\0${c.hash}`

/**
 * Which of this run's executed tasks are flaky, judged BEFORE the run's own
 * rows are recorded: a failure on a key that failed and then passed before, a
 * pass on a key that already did so, or a pass that took a within-run retry.
 * A pass after only failures is a recovery, not a flake. The counts fold this run in.
 *
 * The cost follows the run's colour. No candidate (every task a hit or a
 * skip): no query. A green miss: one probe of the `task_outcomes_hash`
 * index for the keys that ever failed — a key holds a handful of rows, so
 * the probe is microseconds however long the history. Only a key that DID fail
 * before, or a task failing now, pays the projection scan over its own
 * keys, and a run that is failing has more to look at than a scan.
 */
export function detectFlaky(db: Database, candidates: readonly FlakyCandidate[]): FlakyFinding[] {
  if (candidates.length === 0) return []
  const everFailed = new Set<string>()
  const passedNow = candidates.filter((c) => c.status === 'success' && c.attempts <= 1)
  chunked(passedNow, (chunk) => {
    const rows = db
      .query(
        `SELECT DISTINCT project, task, hash FROM ${OUTCOMES}
         WHERE status = 'failed' AND hash IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk.map((c) => c.hash)) as { project: string; task: string; hash: string }[]
    for (const r of rows) everFailed.add(keyOf(r))
  })
  const suspects = candidates.filter(
    (c) => c.status === 'failed' || c.attempts > 1 || everFailed.has(keyOf(c)),
  )
  if (suspects.length === 0) return []
  // A kept hit is a pass of its key, which its entry stands for. Not a
  // pass's: its entry is this run's own save, its row not yet written.
  recordEntryPasses(
    db,
    suspects.filter((c) => c.status === 'failed').map((c) => c.hash),
  )
  const counts = new Map<
    string,
    { passes: number; failures: number; recovered: number; relapses: number }
  >()
  chunked(suspects, (chunk) => {
    const rows = db
      .query(keyOutcomesSql(OUTCOMES, ` AND hash IN (${chunk.map(() => '?').join(', ')})`))
      .all(...chunk.map((c) => c.hash)) as {
      project: string
      task: string
      hash: string
      passes: number
      failures: number
      recovered: number
      relapses: number
    }[]
    for (const r of rows) counts.set(keyOf(r), r)
  })
  const out: FlakyFinding[] = []
  for (const c of suspects) {
    const before = counts.get(keyOf(c)) ?? { passes: 0, failures: 0, recovered: 0, relapses: 0 }
    const relapsed = (c.status === 'failed' ? before.recovered : before.relapses) > 0
    // A retry proves nothing until one attempt passes: every attempt
    // failing on a key that never passed is a break, as `flakyTasks` reads it.
    const retriedPass = c.status === 'success' && c.attempts > 1
    if (!relapsed && !retriedPass) continue
    const passes = before.passes + (c.status === 'success' ? 1 : 0)
    const failures = before.failures + (c.status === 'failed' ? 1 : 0)
    out.push({ ...c, taskId: `${c.project}#${c.task}`, passes, failures })
  }
  return out
}

/**
 * Whether a task that just failed on `hash` is known to be flaky: this key
 * failed and passed before (the failure itself is the flake), or the retained
 * history holds a key of the task that failed again after that, or a pass that
 * took a retry. Asked only after a failure, so a green run never reads it.
 */
export function knownFlaky(db: Database, project: string, task: string, hash: string): boolean {
  // A kept hit is a pass of its key, which its entry stands for; another
  // key's went into the record before its failure did.
  recordEntryPasses(db, [hash])
  const flaked = db
    .query(
      `SELECT 1 FROM (${keyOutcomesSql(OUTCOMES, ' AND project = ? AND task = ?')})
       WHERE relapses > 0 OR retried_failures > 0 OR (recovered AND hash = ?) LIMIT 1`,
    )
    .get(project, task, hash)
  return flaked !== null
}

/** One task the recorded history shows failing again on a key that failed and passed. */
export interface FlakyTask {
  /** `project#task`. */
  taskId: string
  project: string
  task: string
  /** Distinct cache keys that failed, passed and failed again. */
  keys: number
  /** Outcomes over those keys. */
  passes: number
  failures: number
}

/**
 * Every task with a key that failed, passed and failed again in the retained history
 * (until a bounded clean's `pruneHistoryRows`), most failures first: the
 * doctor's list. A pass that took a retry mixes its key on its own: it is
 * one `success` row whose failed attempts count as failures (`vx info`
 * said `none` over one). Only keys with a failure or a retry can be on it,
 * so one plain pass over `task_outcomes` finds those and the projection
 * reads their rows alone, by `task_outcomes_hash`: projecting every key
 * sorted the whole table, 4.2 s at 2M rows against 0.15. An index on the
 * candidates would make the pass a probe; it is a schema change, which
 * resets every cache.
 */
export function flakyTasks(db: Database): FlakyTask[] {
  const rows = db
    .query(
      `SELECT project, task, COUNT(*) AS keys, SUM(passes) AS passes, SUM(failures) AS failures
       FROM (SELECT project, task, passes, failures + retried_failures AS failures
             FROM (${keyOutcomesSql(
               OUTCOMES,
               // NOT INDEXED: by `task_outcomes_hash` the pass looked each
               // row up from the index, 1.1 s against 0.15.
               ` AND hash IN (SELECT hash FROM ${OUTCOMES} NOT INDEXED
                              WHERE attempts > 1 OR status = 'failed')`,
             )})
             WHERE relapses > 0 OR retried_failures > 0)
       GROUP BY project, task
       ORDER BY failures DESC, passes DESC, project, task`,
    )
    .all() as { project: string; task: string; keys: number; passes: number; failures: number }[]
  return rows.map((r) => ({ ...r, taskId: `${r.project}#${r.task}` }))
}
