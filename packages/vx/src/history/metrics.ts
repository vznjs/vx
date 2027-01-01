// Run-history queries: pure functions over a `bun:sqlite` Database, read by `vx
// why`, `vx last` and any out-of-process surface. The one home for aggregates
// over the runs and entries tables (schema: src/cache/cache.ts).
//
// Pure SQL and JSON-safe shapes (`inputWriters` also stats files). The caller
// opens and closes. Bigints serialize as decimal strings (the WireEvent `timeUnixNano` rule).

import type { Database } from 'bun:sqlite'
import { statSync } from 'node:fs'
import path from 'node:path'
// The keyed-run predicate lives beside the schema in cache/cache.ts, so a
// rule written once cannot drift.
import { joinKeyRows, KEYED_RUNS_SQL } from '../index-db/index.js'
import { expandHits, newestRow } from './run-history.js'
import { keptWarnings } from './run-notes.js'
import { type TaskInputComponent } from '../cache/index.js'
import { type InputChanges, isCacheHit, isPassStatus, TASK_STATUSES } from '../graph/index.js'
import { clampInt, MASKED, secretNamed, splitTaskId } from '../util/index.js'

// A recorded `cache_policy` is the `--cache-policy` spec (`local:rw,remote:r`).
const readsCache = (spec: string): boolean => /(?:^|,)(?:local|remote):w?r/.test(spec)
const writesCache = (spec: string): boolean => /(?:^|,)(?:local|remote):r?w/.test(spec)
// Fingerprints live with the local entry: a remote-only write keeps none.
const writesLocal = (spec: string): boolean => /(?:^|,)local:r?w/.test(spec)
const readsLocal = (spec: string): boolean => /(?:^|,)local:w?r/.test(spec)

// ---------------------------------------------------------------------------
// Run listing + detail
// ---------------------------------------------------------------------------

export interface RunSummaryRow {
  runId: string | null
  project: string
  task: string
  status: string
  exitCode: number
  durationMs: number
  startedAt: number
  endedAt: number
  /** Null: no cache outcome, a cached task whose hit failed to restore. */
  cacheHit: boolean | null
  /** On a hit: true when outputs were restored, false when up-to-date (v31); null otherwise. */
  restored: boolean | null
  /** Whether the task declared `cache: true`; null on rows older than the column. */
  cached: boolean | null
  hash: string
  cpuMs: number | null
  peakRssBytes: number | null
  /** The most cores one sampling interval burned (v43); null when nothing sampled. */
  peakCores: number | null
  /** The mean resident memory over the samples, in bytes (v43); null when nothing sampled. */
  avgRssBytes: number | null
  /** Where an executor ran it (`small#1`, v44); null = here. */
  placement: string | null
  /** The bytes of its outputs: what its save stored, or its hit restored (v51). */
  outputBytes: number | null
  /** How many tasks were downstream of it (v51). */
  blocks: number | null
  // High-precision spans relative to run start. Decimal strings on the wire
  // (bigints aren't JSON-safe); use BigInt or Number on the client.
  wallclockStartNs: string | null
  wallclockEndNs: string | null
  /** Why the task failed or was skipped (v27); null where the reason does not apply. */
  blockedBy: string | null
  timedOut: boolean | null
  sandboxViolations: number | null
  notReady: 'timeout' | 'exited' | 'spawn' | null
  /** A failure its `exec.allowFailures` allowed (v61): it failed no run. */
  allowed: boolean
  /** The task ran with the run's forwarded args (`-- …`): a requested one under a run that had some. */
  forwarded: boolean
  /** Each remote read or write of its key that failed, `upload: <message>`, `; `-joined (v40). */
  remoteError: string | null
  /** The attempts a retried task took (>1, v23); null when it ran once. */
  attempts: number | null
  /** Milliseconds it waited, ready, for a slot (v51); null when it never queued. */
  queuedMs: number | null
}

export interface ListRunsArgs {
  limit?: number
  project?: string
  task?: string
  runId?: string
}

export function listRuns(db: Database, args: ListRunsArgs = {}): RunSummaryRow[] {
  expandHits(db, args.runId ? { runId: args.runId } : undefined)
  // Ceiling is high enough that a single run's full task set (getRun passes the
  // run_id) is never truncated; list views pass their own small limit.
  const limit = clampInt(args.limit ?? 100, 1, 100_000)
  const where: string[] = []
  const params: (string | number)[] = []
  if (args.project) {
    where.push('project = ?')
    params.push(args.project)
  }
  if (args.task) {
    where.push('task = ?')
    params.push(args.task)
  }
  if (args.runId) {
    where.push('run_id = ?')
    params.push(args.runId)
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  type RawRow = Omit<
    RunSummaryRow,
    | 'cacheHit'
    | 'restored'
    | 'cached'
    | 'wallclockStartNs'
    | 'wallclockEndNs'
    | 'timedOut'
    | 'allowed'
    | 'forwarded'
  > & {
    forwarded: number
    cacheHit: number | null
    restored: number | null
    cached: number | null
    // Not bigint: `bun:sqlite` returns numbers here (no `safeIntegers`).
    // Harmless: ns relative to run start, and 2^53 ns is 104 days.
    wallclockStartNs: number | null
    wallclockEndNs: number | null
    timedOut: number | null
    allowed: number | null
  }
  const rows = db
    .query(
      `SELECT run_id AS runId, project, task, status, exit_code AS exitCode,
              duration_ms AS durationMs, started_at AS startedAt, ended_at AS endedAt,
              cache_hit AS cacheHit, restored, cached, hash,
              cpu_ms AS cpuMs, peak_rss_bytes AS peakRssBytes,
              peak_cores AS peakCores, avg_rss_bytes AS avgRssBytes, placement,
              output_bytes AS outputBytes, blocks,
              wallclock_start_ns AS wallclockStartNs, wallclock_end_ns AS wallclockEndNs,
              blocked_by AS blockedBy, timed_out AS timedOut, allowed,
              sandbox_violations AS sandboxViolations, not_ready AS notReady,
              forward_args IS NOT NULL AS forwarded, remote_error AS remoteError, attempts,
              queued_ms AS queuedMs
       FROM runs ${clause} ORDER BY id DESC LIMIT ?`,
    )
    .all(...params, limit) as RawRow[]
  return rows.map((r) => ({
    ...r,
    cacheHit: r.cacheHit === null ? null : Boolean(r.cacheHit),
    restored: r.restored === null ? null : Boolean(r.restored),
    cached: r.cached === null ? null : Boolean(r.cached),
    timedOut: r.timedOut === null ? null : Boolean(r.timedOut),
    allowed: r.allowed === 1,
    forwarded: Boolean(r.forwarded),
    wallclockStartNs: r.wallclockStartNs === null ? null : r.wallclockStartNs.toString(),
    wallclockEndNs: r.wallclockEndNs === null ? null : r.wallclockEndNs.toString(),
  }))
}

/**
 * One invocation header: every `invocations` column camelCased, `dirty`/`ci`/`exitOk` as booleans.
 */
export interface InvocationDetail {
  runId: string
  command: string
  /** The requested task names, parsed from the persisted JSON string[]. */
  requestedTasks: string[]
  cachePolicy: string
  concurrency: number
  flow: 'focused' | 'broad' | null
  startedAt: number
  endedAt: number
  totalDurationMs: number
  taskCount: number
  failedCount: number
  hitCount: number
  hitLocalCount: number
  hitRemoteCount: number
  /** The hits by what they did to the disk (v31); they sum to `hitCount`. */
  upToDateCount: number
  restoredLocalCount: number
  restoredRemoteCount: number
  /** Tasks a stop or `--fail-fast` killed (v59): no row in `tasks`. */
  abortedCount: number
  exitOk: boolean
  commitSha: string | null
  branch: string | null
  dirty: boolean | null
  ci: boolean
  ciProvider: string | null
  host: string | null
  os: string | null
  arch: string | null
  vxVersion: string
}

interface InvocationRawRow {
  runId: string
  command: string
  requestedTasks: string
  cachePolicy: string
  concurrency: number
  flow: string | null
  startedAt: number
  endedAt: number
  totalDurationMs: number
  taskCount: number
  failedCount: number
  hitCount: number
  hitLocalCount: number
  hitRemoteCount: number
  upToDateCount: number
  restoredLocalCount: number
  restoredRemoteCount: number
  abortedCount: number
  exitOk: number
  commitSha: string | null
  branch: string | null
  dirty: number | null
  ci: number
  ciProvider: string | null
  host: string | null
  os: string | null
  arch: string | null
  vxVersion: string
}

const INVOCATION_COLUMNS = `
  run_id AS runId, command, requested_tasks AS requestedTasks,
  cache_policy AS cachePolicy, concurrency, flow,
  started_at AS startedAt, ended_at AS endedAt, total_duration_ms AS totalDurationMs,
  task_count AS taskCount, failed_count AS failedCount, hit_count AS hitCount,
  hit_local_count AS hitLocalCount, hit_remote_count AS hitRemoteCount,
  up_to_date_count AS upToDateCount, restored_local_count AS restoredLocalCount,
  restored_remote_count AS restoredRemoteCount, aborted_count AS abortedCount,
  exit_ok AS exitOk,
  commit_sha AS commitSha, branch, dirty, ci, ci_provider AS ciProvider,
  host, os, arch, vx_version AS vxVersion`

function mapInvocation(r: InvocationRawRow): InvocationDetail {
  let requestedTasks: string[] = []
  try {
    const parsed = JSON.parse(r.requestedTasks) as unknown
    if (Array.isArray(parsed)) requestedTasks = parsed.map(String)
  } catch {}
  return {
    runId: r.runId,
    command: r.command,
    requestedTasks,
    cachePolicy: r.cachePolicy,
    concurrency: r.concurrency,
    flow: r.flow === 'focused' || r.flow === 'broad' ? r.flow : null,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    totalDurationMs: r.totalDurationMs,
    taskCount: r.taskCount,
    failedCount: r.failedCount,
    hitCount: r.hitCount,
    hitLocalCount: r.hitLocalCount,
    hitRemoteCount: r.hitRemoteCount,
    upToDateCount: r.upToDateCount,
    restoredLocalCount: r.restoredLocalCount,
    restoredRemoteCount: r.restoredRemoteCount,
    abortedCount: r.abortedCount,
    exitOk: Boolean(r.exitOk),
    commitSha: r.commitSha,
    branch: r.branch,
    dirty: r.dirty === null ? null : Boolean(r.dirty),
    ci: Boolean(r.ci),
    ciProvider: r.ciProvider,
    host: r.host,
    os: r.os,
    arch: r.arch,
    vxVersion: r.vxVersion,
  }
}

export function getInvocation(db: Database, runId: string): InvocationDetail | null {
  const row = db
    .query(`SELECT ${INVOCATION_COLUMNS} FROM invocations WHERE run_id = ?`)
    .get(runId) as InvocationRawRow | undefined
  return row ? mapInvocation(row) : null
}

export interface ListInvocationsArgs {
  limit?: number
}

/** Invocations newest-first from the header table, which keeps git, CI and tag context. */
export function listInvocations(db: Database, args: ListInvocationsArgs = {}): InvocationDetail[] {
  const limit = clampInt(args.limit ?? 50, 1, 500)
  const rows = db
    .query(
      `SELECT ${INVOCATION_COLUMNS} FROM invocations
       ORDER BY rowid DESC LIMIT ?`,
    )
    .all(limit) as InvocationRawRow[]
  return rows.map(mapInvocation)
}

export interface RunDetail {
  runId: string
  startedAt: number
  endedAt: number
  tasks: RunSummaryRow[]
}

export function getRun(db: Database, runId: string): RunDetail | null {
  // In the order the run recorded them, as it printed them: `listRuns` is
  // newest first, and the replay listed a dependency below its dependant.
  const tasks = listRuns(db, { runId, limit: 100_000 }).reverse()
  if (tasks.length === 0) return null
  const startedAt = Math.min(...tasks.map((t) => t.startedAt))
  const endedAt = Math.max(...tasks.map((t) => t.endedAt))
  return { runId, startedAt, endedAt, tasks }
}

// ---------------------------------------------------------------------------
// Cache stats
// ---------------------------------------------------------------------------

export interface CacheEntryRow {
  hash: string
  project: string
  task: string
  command: string
  exitCode: number
  durationMs: number
  sizeBytes: number
  createdAt: number
  accessedAt: number
}

// ---------------------------------------------------------------------------
// Task detail — full history for one (project, task)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Cache key explain — latest entries row
// ---------------------------------------------------------------------------

export interface CacheKeyExplanation {
  taskId: string
  project: string
  task: string
  latestEntry: {
    hash: string
    command: string
    exitCode: number
    durationMs: number
    sizeBytes: number
    createdAt: number
  } | null
  note: string
}

export function explainCacheKey(db: Database, taskId: string): CacheKeyExplanation {
  const [project, task] = splitTaskId(taskId)
  const entry = db
    .query(
      `SELECT hash, command, exit_code AS exitCode, duration_ms AS durationMs,
              size_bytes AS sizeBytes, created_at AS createdAt
       FROM entries WHERE project = ? AND task = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(project, task) as CacheKeyExplanation['latestEntry']
  return {
    taskId,
    project,
    task,
    latestEntry: entry ?? null,
    note: 'cache key components (files / env / runtime / upstream) require live config evaluation; this surface returns persisted entry metadata',
  }
}

// ---------------------------------------------------------------------------
// Why did this rerun — compare two runs
// ---------------------------------------------------------------------------

export interface WhyDidThisRerun {
  runId: string
  taskId: string
  found: boolean
  thisRun?: {
    hash: string
    status: string
    cacheHit: boolean | null
    /** On a hit: outputs restored (true) or up-to-date (false); null otherwise. */
    restored: boolean | null
    /** Whether the task declared `cache: true`; null on rows older than the column. */
    cached: boolean | null
    startedAt: number
  }
  previousRun?: {
    hash: string
    status: string
    cacheHit: boolean | null
    restored: boolean | null
    startedAt: number
  } | null
  hashChanged?: boolean | null
  note: string
}

const NO_LOCAL_WRITE = '--no-cache, or a --cache-policy without local write'

/** False only when the run's recorded policy writes no cache; an unrecorded one may have. */
function runWritesCache(db: Database, id: string | null, writes = writesCache): boolean {
  if (id === null) return true
  const row = db.query('SELECT cache_policy AS p FROM invocations WHERE run_id = ?').get(id) as {
    p: string
  } | null
  return row === null || writes(row.p)
}

/**
 * Why `runId` did not save `taskId`, as its own warning said it
 * (`[vx] <task>: … — the result stands, but is not saved …`), up to the
 * dash: a save the run withheld left no entry, and "pruned or evicted"
 * named a prune that never happened. Only the newest runs keep warnings.
 */
function withheldSave(db: Database, runId: string | null, taskId: string): string | undefined {
  if (runId === null) return undefined
  const head = `[vx] ${taskId}: `
  const kept = keptWarnings(db, runId)
  const said = kept.find((w) => w.startsWith(head) && w.includes('not saved'))
  if (said === undefined) return droppedAtEnd(kept, taskId)
  const what = said.slice(head.length)
  const dash = what.indexOf(' — ')
  if (dash === -1) return what
  // `not saved — <why>; <fix>`: the reason follows the dash.
  if (what.startsWith('not saved — ')) return what.slice(dash + 3).split('; ')[0]
  return what.slice(0, dash)
}

/**
 * Why the run's end dropped `taskId`'s saved entry, as its warning said it, up
 * to the dash: an input, a lockfile or a probe that moved during the run
 * (`KeyedTasks.sweep`). Its entry is gone, which read as a prune. The warning
 * names every entry it drops, or the first three and a count.
 */
function droppedAtEnd(kept: readonly string[], taskId: string): string | undefined {
  for (const w of kept) {
    const dash = w.indexOf(' — ')
    if (!w.startsWith('[vx] ') || dash === -1) continue
    const tail = w.slice(dash)
    const all = tail.includes(' entries this run saved are dropped')
    const of = /the entries of (.+?) are dropped/.exec(tail)?.[1]
    if (!all && of === undefined) continue
    if (of !== undefined) {
      const more = / and \d+ more$/
      if (!more.test(of) && !of.split(', ').includes(taskId)) continue
    }
    return w.slice('[vx] '.length, dash)
  }
  return undefined
}

/**
 * The endings an unchanged key can have, told apart by the index's evidence:
 * blaming `--no-cache` / `--force` was wrong when the previous run failed (a
 * failure saves nothing), the entry was pruned, or no flag was recorded.
 */
function unchangedKeyNote(
  db: Database,
  taskId: string,
  runId: string,
  this_: { hash: string; status: string; cacheHit: number | null; startedAt: number },
  prev: { status: string; cacheHit: number | null; runId: string | null; blockedBy: string | null },
): string {
  if (this_.cacheHit === null) {
    return 'cache key unchanged — this run recorded no cache outcome, so whether it re-ran is unknown'
  }
  if (this_.cacheHit) return 'cache key unchanged — this run was served from cache, nothing re-ran'
  if (prev.status === 'failed') {
    return 'cache key unchanged — the previous run on this key failed and saved nothing, so there was nothing to hit'
  }
  if (prev.status === 'aborted') {
    return 'cache key unchanged — the previous run on this key was aborted before it ended and saved nothing, so there was nothing to hit'
  }
  const policy = (
    db.query('SELECT cache_policy AS p FROM invocations WHERE run_id = ?').get(runId) as {
      p: string
    } | null
  )?.p
  // `--no-cache` reads and writes nothing, `--force` writes: each named
  // apart, or a `--no-cache` run was told it had passed `--force`.
  if (policy !== undefined && !readsCache(policy)) {
    return writesCache(policy)
      ? 'cache key unchanged — re-executed because this run did not read the cache (--force, or a --cache-policy without read)'
      : 'cache key unchanged — re-executed because this run did not use the cache (--no-cache, or a --cache-policy without read or write)'
  }
  // `get` answers null, not undefined, for no row.
  const createdAt = (
    db.query('SELECT created_at AS at FROM entries WHERE hash = ?').get(this_.hash) as {
      at: number
    } | null
  )?.at
  // A task that passed behind a dependency its run never recorded (left out by
  // `--exclude-dependencies`, keyed but not run), so nothing built on it was
  // saved (excluded-keys.ts). Checked before the prune.
  if (
    (createdAt === undefined || createdAt >= this_.startedAt) &&
    prev.status === 'success' &&
    prev.cacheHit === 0 &&
    prev.blockedBy !== null &&
    prev.runId !== null &&
    !recordedTasks(db, prev.runId).has(prev.blockedBy)
  ) {
    // Nor does a `vx watch` cycle record a server an earlier one started: it
    // stays up past an edit of its own source (`TaskOutcome.serverOutrun`).
    const command = (
      db.query('SELECT command FROM invocations WHERE run_id = ?').get(prev.runId) as {
        command: string
      } | null
    )?.command
    if (command?.startsWith('vx watch') === true && !command.includes('--exclude-dependencies'))
      return `cache key unchanged — the previous run on this key used ${prev.blockedBy}, a server started before its last edit, so it saved nothing and there was nothing to hit`
    return `cache key unchanged — the previous run on this key built on a dependency it left out (${prev.blockedBy}, --exclude-dependencies), so it saved nothing and there was nothing to hit`
  }
  // The previous run executed and passed but wrote nothing: before the
  // prune, or a key this run saved named an eviction that never happened.
  if (
    (createdAt === undefined || createdAt >= this_.startedAt) &&
    prev.status === 'success' &&
    prev.cacheHit === 0 &&
    !runWritesCache(db, prev.runId)
  ) {
    return 'cache key unchanged — the previous run on this key did not write the cache (--no-cache, or a --cache-policy without write), so there was nothing to hit'
  }
  const withheld =
    prev.status === 'success' &&
    prev.cacheHit === 0 &&
    (createdAt === undefined || createdAt >= this_.startedAt)
      ? withheldSave(db, prev.runId, taskId)
      : undefined
  if (withheld !== undefined) {
    return `cache key unchanged — the previous run on this key did not save its result (${withheld}), so there was nothing to hit`
  }
  // It built on a dependency whose result was not saved (a server that
  // died, an unsaved upstream), so it saved none either.
  if (
    (createdAt === undefined || createdAt >= this_.startedAt) &&
    prev.status === 'success' &&
    prev.cacheHit === 0 &&
    prev.blockedBy !== null
  ) {
    return `cache key unchanged — the previous run on this key built on ${prev.blockedBy}, whose result was not saved, so it saved nothing and there was nothing to hit`
  }
  // Reading only a remote, it missed what this machine held (the previous
  // run's local entry or outputs): "vx cannot name the cause" when it can.
  if (policy !== undefined && !readsLocal(policy)) {
    return 'cache key unchanged — re-executed because this run did not read the local cache (a --cache-policy without local read) and no remote it read held the key'
  }
  if (createdAt !== undefined && createdAt >= this_.startedAt) {
    return 'cache key unchanged — no entry for this key was in the cache when it ran (pruned or evicted), so it executed and saved one'
  }
  // Read-skipping flags were ruled out above when the policy was recorded. A failed save leaves no
  // row, only its trace: the previous run executed, succeeded, and no entry holds the key.
  if (policy === undefined) {
    return 'cache key unchanged — re-executed on the same key (--no-cache / --force, or unrelated)'
  }
  if (createdAt === undefined && prev.status === 'success' && prev.cacheHit === 0) {
    return 'cache key unchanged — the previous run on this key executed but no entry for it is in the cache (its save failed, or it was pruned since), so there was nothing to hit'
  }
  return 'cache key unchanged — re-executed on the same key though this run read the cache; vx cannot name the cause'
}

/**
 * The latest recorded run of a task (run_id may be NULL on very old rows).
 * `vx why`'s default when no run id is given.
 */
export function latestRunId(db: Database, taskId: string): string | null {
  const [project, task] = splitTaskId(taskId)
  const latest = db.query(
    `SELECT id, run_id AS runId FROM runs WHERE project = ? AND task = ?
     ORDER BY id DESC LIMIT 1`,
  )
  const row = newestRow(
    db,
    project,
    task,
    () => latest.get(project, task) as { id: number; runId: string | null } | null,
  )
  return row?.runId ?? null
}

/** A failure with no key that spawned nothing and is no server that never got ready: its key was not derived. */
const keyNotDerived = (r: {
  hash: string
  status: string
  cacheHit: number | null
  spawned: number | null
  notReady: string | null
}): boolean =>
  r.hash === '' &&
  r.status === 'failed' &&
  // A hit whose restore failed leaves cache_hit NULL; a key never derived, 0.
  r.cacheHit !== null &&
  r.spawned === null &&
  r.notReady === null

/** Why a row holds no key (`hash = ''`), from what the row says: one cause, not a list to guess from. */
function noKeyCause(
  db: Database,
  runId: string,
  taskId: string,
  r: {
    hash: string
    status: string
    cacheHit: number | null
    blockedBy: string | null
    exitCode: number | null
    spawned: number | null
    notReady: string | null
  },
): string {
  if (r.status === 'skipped' && r.blockedBy !== null) {
    // A blocker that is itself a skip is a platform skip (as `vx last` names it).
    const [project, task] = splitTaskId(r.blockedBy)
    const blocker = (
      db
        .query('SELECT status FROM runs WHERE run_id = ? AND project = ? AND task = ?')
        .get(runId, project, task) as { status: string } | undefined
    )?.status
    // One sentence a status: the docs' tables quote each (site-samples test).
    if (blocker === 'skipped')
      return `this task was skipped: ${r.blockedBy} needs another platform, so it recorded no cache key`
    if (blocker === 'failed')
      return `this task never ran: ${r.blockedBy} failed, so it recorded no cache key`
    if (blocker === 'aborted')
      return `this task never ran: ${r.blockedBy} was aborted, so it recorded no cache key`
    return `this task never ran: ${r.blockedBy} did not pass, so it recorded no cache key`
  }
  // A skip with no blocker exits 0 for another platform, 1 for --fail-fast.
  if (r.status === 'skipped')
    return r.exitCode === 0
      ? 'this task was skipped: it needs another platform, so it recorded no cache key'
      : r.exitCode === 1
        ? 'this task never ran: --fail-fast stopped the run before it started, so it recorded no cache key'
        : 'this task was skipped, so it recorded no cache key'
  if (keyNotDerived(r))
    return `this task's cache key could not be derived, so its command never ran (\`vx last ${runId} --log ${taskId}\` says why)`
  if (r.status === 'failed' && r.cacheHit === null)
    return 'this task hit the cache and its restore failed, so it recorded no cache key'
  return 'this task is persistent: it records no cache key'
}

/** What `inputs` must hold for a reader's saved output to stay true. */
export const KEYLESS_ADVICE =
  '(all that decides what it writes; for something outside the workspace, `inputs.runtime`)'

/** Why a key that folds a task with no `inputs` never hits, and the fix. */
function keylessNote(taskId: string, keylessBy: string): string {
  return keylessBy === taskId
    ? `never cached: this task declares no \`inputs\`, so each run derives a new key; declare its \`inputs\` ${KEYLESS_ADVICE}`
    : `never cached: its key includes ${keylessBy}, which declares no \`inputs\`, so each run derives a new key; declare inputs on ${keylessBy} ${KEYLESS_ADVICE}`
}

export function whyDidThisRerun(db: Database, runId: string, taskId: string): WhyDidThisRerun {
  expandHits(db, { runId })
  const [project, task] = splitTaskId(taskId)
  const this_ = db
    .query(
      `SELECT id, hash, status, cache_hit AS cacheHit, restored, cached, started_at AS startedAt,
              keyless_by AS keylessBy, blocked_by AS blockedBy, exit_code AS exitCode,
              wallclock_start_ns AS spawned, not_ready AS notReady
       FROM runs WHERE run_id = ? AND project = ? AND task = ?`,
    )
    .get(runId, project, task) as
    | {
        id: number
        hash: string
        status: string
        cacheHit: number | null
        restored: number | null
        cached: number | null
        startedAt: number
        keylessBy: string | null
        blockedBy: string | null
        exitCode: number | null
        spawned: number | null
        notReady: string | null
      }
    | undefined
  if (!this_) {
    return {
      runId,
      taskId,
      found: false,
      note: 'no row matching that runId + taskId',
    }
  }
  // Compare against the previous run that recorded a key: a skipped or persistent row has `hash =
  // ''`, and comparing would claim "unchanged" from no evidence.
  const before = db.query(
    `SELECT id, hash, status, cache_hit AS cacheHit, restored, started_at AS startedAt,
            run_id AS runId, blocked_by AS blockedBy
     FROM runs WHERE project = ? AND task = ? AND id < ? AND ${KEYED_RUNS_SQL}
     ORDER BY id DESC LIMIT 1`,
  )
  const prev = newestRow(
    db,
    project,
    task,
    () =>
      before.get(project, task, this_.id) as {
        id: number
        hash: string
        status: string
        cacheHit: number | null
        restored: number | null
        startedAt: number
        runId: string | null
        blockedBy: string | null
      } | null,
    this_.id,
  )
  // …and this run must have one too, or there is nothing to compare.
  const noKey = this_.hash === ''
  return {
    runId,
    taskId,
    found: true,
    thisRun: {
      hash: this_.hash,
      status: this_.status,
      // A task with no key never asked the cache: neither a hit nor a miss.
      cacheHit: this_.cacheHit === null || keyNotDerived(this_) ? null : Boolean(this_.cacheHit),
      restored: this_.restored === null ? null : Boolean(this_.restored),
      cached: this_.cached === null ? null : Boolean(this_.cached),
      startedAt: this_.startedAt,
    },
    previousRun: prev
      ? {
          hash: prev.hash,
          status: prev.status,
          cacheHit: prev.cacheHit === null ? null : Boolean(prev.cacheHit),
          restored: prev.restored === null ? null : Boolean(prev.restored),
          startedAt: prev.startedAt,
        }
      : null,
    hashChanged: prev && !noKey ? prev.hash !== this_.hash : null,
    note: noKey
      ? `${noKeyCause(db, runId, taskId, this_)} — nothing to compare`
      : this_.cached === 0
        ? // Not a cache decision at all: the task runs every time by design,
          // and its key is derived only so dependents can fold it. A keyless one's is new each run,
          // so every dependent misses: "folded by dependents" read as if they could hit, and
          // named the mechanism, not what it means for the user.
          this_.keylessBy === null
          ? 'this task declares no `cache: true` — it runs on every invocation; a change to its inputs still re-runs the tasks that depend on it'
          : this_.keylessBy === taskId
            ? 'this task declares no `cache: true` — it runs on every invocation; it declares no `inputs` either, so each run derives a new key and every task that depends on it misses; declare its `inputs` (and `outputs` with `cache: true` to cache it too)'
            : `this task declares no \`cache: true\` — it runs on every invocation; its key includes ${this_.keylessBy}, which declares no \`inputs\`, so each run derives a new key and every task that depends on it misses; declare inputs on ${this_.keylessBy} ${KEYLESS_ADVICE}`
        : this_.keylessBy !== null
          ? keylessNote(taskId, this_.keylessBy)
          : prev && prev.hash !== this_.hash
            ? 'cache key changed between the previous run and this one (inputs differ)'
            : prev
              ? // An unchanged key has two very different endings, and calling
                // both a "re-run" answered the question wrong: a cache HIT did not re-run at all,
                // so blaming `--no-cache` named a cause that cannot have applied. Only a run that
                // EXECUTED on an unchanged key is the case this verb exists to explain. A row with
                // no recorded cacheHit (older rows) is neither — say that, do not guess.
                unchangedKeyNote(db, taskId, runId, this_, prev)
              : 'no prior run for this (project, task)',
  }
}

// ---------------------------------------------------------------------------
// Cache-key diff — the input-fingerprint moat
// ---------------------------------------------------------------------------

/** One changed/added/removed cache-key component between two runs of a task. */
export interface InputDiffEntry {
  kind: string
  name: string
  change: 'added' | 'removed' | 'changed'
  /** The component's hash in the previous run (null when `added`). */
  before: string | null
  /** The component's hash in this run (null when `removed`). */
  after: string | null
}

export interface CacheKeyDiff {
  runId: string
  taskId: string
  found: boolean
  previousRunId: string | null
  /** Only changed / added / removed components. Unchanged ones are counted. */
  entries: InputDiffEntry[]
  unchangedCount: number
  note: string
}

/**
 * A key's components: its entry's one `entry_inputs` row (v34), else an
 * uncached run's `key_inputs` row (v60); none when neither holds it.
 */
export function keyRowsOf(db: Database, entryHash: string): TaskInputComponent[] {
  const row = (db
    .query(
      'SELECT components, l.files AS list FROM entry_inputs i LEFT JOIN file_lists l ON l.hash = i.files WHERE entry_hash = ?',
    )
    .get(entryHash) ??
    db
      .query(
        'SELECT components, l.files AS list FROM main.key_inputs i LEFT JOIN main.key_file_lists l ON l.hash = i.files WHERE i.hash = ?',
      )
      .get(entryHash)) as {
    components: string
    list: Uint8Array | null
  } | null
  if (row === null) return []
  return joinKeyRows(row.components, row.list).map(([kind, name, hash]) => ({
    kind,
    name,
    hash,
  }))
}

/**
 * How `vx why` names a moved key: join two keys' components on `(kind, name)`:
 * a different hash is `changed`, only in `after` `added`, only in `before`
 * `removed`, equal counted. Ordered by kind, then name.
 */
export function diffKeyComponents(
  before: readonly TaskInputComponent[],
  after: readonly TaskInputComponent[],
): { entries: InputDiffEntry[]; unchangedCount: number } {
  const id = (c: TaskInputComponent): string => `${c.kind}\0${c.name}`
  const cur = new Map(after.map((c) => [id(c), c]))
  const old = new Map(before.map((c) => [id(c), c]))
  const entries: InputDiffEntry[] = []
  let unchangedCount = 0
  // A secret env input's hash is its unsalted value, recoverable when short: the diff says it
  // changed and never shows the hash. Secret by name, or by `exec.env.secret`'s mark on its row.
  const shown = (c: TaskInputComponent): string =>
    c.kind === 'env' && (secretNamed(c.name) || c.hash.startsWith(MASKED)) ? MASKED : c.hash
  const keys = new Set<string>([...cur.keys(), ...old.keys()])
  for (const key of keys) {
    const a = cur.get(key)
    const b = old.get(key)
    if (a && b) {
      if (a.hash === b.hash) unchangedCount++
      else
        entries.push({
          kind: a.kind,
          name: a.name,
          change: 'changed',
          before: shown(b),
          after: shown(a),
        })
    } else if (a) {
      entries.push({ kind: a.kind, name: a.name, change: 'added', before: null, after: shown(a) })
    } else if (b) {
      entries.push({ kind: b.kind, name: b.name, change: 'removed', before: shown(b), after: null })
    }
  }
  // Code-unit order, not `localeCompare`, which follows the machine's locale.
  // Also SQLite's BINARY order.
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  entries.sort((x, y) => byCodeUnit(x.kind, y.kind) || byCodeUnit(x.name, y.name))
  return { entries, unchangedCount }
}

/**
 * Name the key components that differ between this run of a task and its previous one: each run's
 * `runs.hash` resolves its entry, and the two runs' `entry_inputs` rows are joined on `(kind,
 * name)` (`diffKeyComponents`). No config re-evaluation, no re-hash. Never throws: `found:false`
 * when the pair has no row, `entries:[]` on a task's first run.
 */
export function cacheKeyDiff(db: Database, runId: string, taskId: string): CacheKeyDiff {
  expandHits(db, { runId })
  const [project, task] = splitTaskId(taskId)
  const this_ = db
    .query(
      'SELECT id, hash, cached, cache_hit AS cacheHit, status, started_at AS startedAt, keyless_by AS keylessBy, blocked_by AS blockedBy, exit_code AS exitCode, wallclock_start_ns AS spawned, not_ready AS notReady FROM runs WHERE run_id = ? AND project = ? AND task = ?',
    )
    .get(runId, project, task) as
    | {
        id: number
        hash: string
        cached: number | null
        cacheHit: number | null
        status: string
        startedAt: number
        keylessBy: string | null
        blockedBy: string | null
        exitCode: number | null
        spawned: number | null
        notReady: string | null
      }
    | undefined
  if (!this_) {
    return {
      runId,
      taskId,
      found: false,
      previousRunId: null,
      entries: [],
      unchangedCount: 0,
      note: 'no row matching that runId + taskId',
    }
  }

  // No key on this side (`''`, skipped or persistent): no diff, or the
  // equal-hash branch below would claim same inputs.
  if (this_.hash === '') {
    return {
      runId,
      taskId,
      found: true,
      previousRunId: null,
      entries: [],
      unchangedCount: 0,
      note: `${noKeyCause(db, runId, taskId, this_)} — nothing to diff`,
    }
  }

  if (this_.keylessBy !== null) {
    return {
      runId,
      taskId,
      found: true,
      previousRunId: null,
      entries: [],
      unchangedCount: 0,
      note: `${this_.keylessBy} declares no \`inputs\`, so no fingerprints are kept to diff`,
    }
  }

  const before = db.query(
    `SELECT id, run_id AS runId, hash, status, blocked_by AS blockedBy FROM runs
     WHERE project = ? AND task = ? AND id < ? AND ${KEYED_RUNS_SQL}
     ORDER BY id DESC LIMIT 1`,
  )
  const prev = newestRow(
    db,
    project,
    task,
    () =>
      before.get(project, task, this_.id) as {
        id: number
        runId: string | null
        hash: string
        status: string
        blockedBy: string | null
      } | null,
    this_.id,
  )

  if (!prev) {
    return {
      runId,
      taskId,
      found: true,
      previousRunId: null,
      entries: [],
      unchangedCount: 0,
      note: 'no prior run for this (project, task) — nothing to diff',
    }
  }

  if (prev.hash === this_.hash) {
    return {
      runId,
      taskId,
      found: true,
      previousRunId: prev.runId,
      entries: [],
      unchangedCount: 0,
      note: 'cache key unchanged between the previous run and this one (same inputs)',
    }
  }

  const cur = keyRowsOf(db, this_.hash)
  const old = keyRowsOf(db, prev.hash)

  // A failed previous run kept no fingerprints; the last run that saved an
  // entry still names what moved since.
  // So did one whose run wrote no cache (--no-cache, a read-only policy).
  const prevNoWrite = isPassStatus(prev.status) && !runWritesCache(db, prev.runId, writesLocal)
  if (cur.length > 0 && old.length === 0 && (!isPassStatus(prev.status) || prevNoWrite)) {
    const last = db.query(
      `SELECT id, run_id AS runId, hash FROM runs
       WHERE project = ? AND task = ? AND id < ? AND ${KEYED_RUNS_SQL}
         AND hash IN (SELECT entry_hash FROM entry_inputs)
       ORDER BY id DESC LIMIT 1`,
    )
    const saved = newestRow(
      db,
      project,
      task,
      () =>
        last.get(project, task, this_.id) as {
          id: number
          runId: string | null
          hash: string
        } | null,
      this_.id,
    )
    if (saved) {
      const { entries, unchangedCount } = diffKeyComponents(keyRowsOf(db, saved.hash), cur)
      const why = prevNoWrite
        ? `the previous run did not write the local cache: ${NO_LOCAL_WRITE}`
        : `the previous run ended ${prev.status}`
      const since = `run ${saved.runId}, the last that saved an entry (${why})`
      const diff: CacheKeyDiff = {
        runId,
        taskId,
        found: true,
        previousRunId: saved.runId,
        entries,
        unchangedCount,
        note:
          entries.length > 0
            ? `${entries.length} cache-key component(s) changed since ${since}`
            : `cache key matches ${since}`,
      }
      olderRun.add(diff)
      return diff
    }
  }

  // Fingerprints are pruned with their entry (ON DELETE CASCADE): with either
  // side gone, the hash change is named but not the components.
  if (cur.length === 0 || old.length === 0) {
    // A run that did not pass saved no entry, so it kept no fingerprints: that
    // is the cause to name, not a prune.
    const unsaved =
      cur.length === 0 && !isPassStatus(this_.status)
        ? `this run ended ${this_.status}`
        : cur.length === 0 && !runWritesCache(db, runId, writesLocal)
          ? `this run did not write the local cache (${NO_LOCAL_WRITE})`
          : old.length === 0 && !isPassStatus(prev.status)
            ? `the previous run ended ${prev.status}`
            : old.length === 0 && prevNoWrite
              ? `the previous run did not write the local cache (${NO_LOCAL_WRITE})`
              : null
    // Each side's own warning, this run's first: it is the one asked about.
    const thisWithheld =
      unsaved === null && cur.length === 0 && isPassStatus(this_.status)
        ? withheldSave(db, runId, taskId)
        : undefined
    const withheld =
      unsaved === null &&
      thisWithheld === undefined &&
      old.length === 0 &&
      isPassStatus(prev.status)
        ? withheldSave(db, prev.runId, taskId)
        : undefined
    // A pass built on a dependency whose result was not saved (a dead
    // server, a left-out or unsaved upstream) saves nothing either; its row
    // names that dependency (`blocked_by`) and no line of its own says so.
    const built =
      unsaved !== null || thisWithheld !== undefined || withheld !== undefined
        ? undefined
        : cur.length === 0 && this_.blockedBy !== null
          ? `this run built on ${this_.blockedBy}, whose result was not saved,`
          : old.length === 0 && prev.blockedBy !== null
            ? `the previous run built on ${prev.blockedBy}, whose result was not saved,`
            : undefined
    // An entry a remote put here arrives with no fingerprints (the artifact
    // carries none): that is why, not a prune.
    const remote =
      unsaved !== null || built !== undefined
        ? null
        : cur.length === 0 && restoredFromRemote(db, project, task, this_.hash)
          ? "this run's entry"
          : old.length === 0 && restoredFromRemote(db, project, task, prev.hash)
            ? 'the previous entry'
            : null
    return {
      runId,
      taskId,
      found: true,
      previousRunId: prev.runId,
      entries: [],
      unchangedCount: 0,
      note:
        this_.cached === 0
          ? // The verdict already says the task is uncached; this line says
            // why no input can be named.
            'without `cache: true` vx saves no entry for it, and its key rows were not kept (pruned, run on another machine, or an input moved before they were read), so only the key change is known'
          : unsaved !== null
            ? `cache key changed but input fingerprints are unavailable — ${unsaved} and saved no entry; only the key change is known`
            : built !== undefined
              ? `cache key changed but input fingerprints are unavailable — ${built} and saved no entry; only the key change is known`
              : thisWithheld !== undefined
                ? `cache key changed but input fingerprints are unavailable — this run did not save its result (${thisWithheld}); only the key change is known`
                : withheld !== undefined
                  ? `cache key changed but input fingerprints are unavailable — the previous run did not save its result (${withheld}); only the key change is known`
                  : remote !== null
                    ? `cache key changed but input fingerprints are unavailable — ${remote} was restored from the remote cache, which keeps no input fingerprints, so vx cannot name what changed; only the key change is known`
                    : 'cache key changed but input fingerprints are unavailable — the entry was pruned (or the row predates the `cached` column); only the key change is known',
    }
  }

  const { entries, unchangedCount } = diffKeyComponents(old, cur)

  return {
    runId,
    taskId,
    found: true,
    previousRunId: prev.runId,
    entries,
    unchangedCount,
    note:
      entries.length > 0
        ? `${entries.length} cache-key component(s) changed since the previous run`
        : 'cache key changed but no component-level difference was recorded',
  }
}

/** Whether a run of the task took `hash` from the remote cache: its entry came with no fingerprints. */
function restoredFromRemote(db: Database, project: string, task: string, hash: string): boolean {
  return (
    db
      .query(
        // The flaky record too: it holds a key's first pass, and a hit its run kept packed is no row.
        `SELECT 1 FROM runs WHERE project = ?1 AND task = ?2 AND hash = ?3 AND status = 'cache-hit-remote'
         UNION ALL
         SELECT 1 FROM task_outcomes WHERE hash = ?3 AND status = 'cache-hit-remote' LIMIT 1`,
      )
      .get(project, task, hash) !== null
  )
}

/**
 * The diffs taken against an older run than the previous one (the last
 * that saved an entry): kept beside the value, so its JSON is unchanged.
 */
const olderRun = new WeakSet<CacheKeyDiff>()

/**
 * Whether `diff` compared with a run older than the previous one: a reader labelling the previous
 * run must then name the run its diff is from (`diff.note` does).
 */
export function diffsOlderRun(diff: CacheKeyDiff): boolean {
  return olderRun.has(diff)
}

/**
 * Joins a group and a task under it in an `upstream` row's name: a group
 * records no run, so its dependant's key names its members through it.
 */
export const GROUP_VIA = ' \u2190 '

/** The task an `upstream` row names: the last one, past any group it came through. */
export function upstreamTask(name: string): string {
  const i = name.lastIndexOf(GROUP_VIA)
  return i < 0 ? name : name.slice(i + GROUP_VIA.length)
}

/**
 * The tasks `runId` recorded, as `project#task`, in one read: runs has no
 * (project, task) index, and asking per task scanned the run's rows each time.
 */
export function recordedTasks(db: Database, runId: string): Set<string> {
  expandHits(db, { runId })
  const rows = db.query('SELECT project, task FROM runs WHERE run_id = ?').all(runId) as {
    project: string
    task: string
  }[]
  return new Set(rows.map((r) => `${r.project}#${r.task}`))
}

export interface RootCause {
  /**
   * From the asked task down to the one whose own inputs moved, built per read;
   * a deep graph has as many roots as tasks, so only for a root shown.
   */
  readonly chain: string[]
  /** The task whose own inputs moved: the chain's last id. */
  readonly task: string
  readonly entries: CacheKeyDiff['entries']
}

/** A visited task: the step that reached it (`group ← task` through a group) and the visit it came from. */
interface Reach {
  readonly up: Reach | null
  readonly step: readonly string[]
}

class Cause implements RootCause {
  constructor(
    private readonly reach: Reach,
    readonly task: string,
    readonly entries: CacheKeyDiff['entries'],
  ) {}

  get chain(): string[] {
    const steps: (readonly string[])[] = []
    for (let r: Reach | null = this.reach; r !== null; r = r.up) steps.push(r.step)
    return steps.reverse().flat()
  }

  /** `--format json`'s root: its chain and entries, as before the back links. */
  toJSON(): { chain: string[]; entries: CacheKeyDiff['entries'] } {
    return { chain: this.chain, entries: this.entries }
  }
}

/**
 * The tasks under `taskId`'s moved upstreams whose own key components moved, each with the chain
 * that carried it up. An upstream is diffed between the two keys its dependant folded, not against
 * its own previous run. Each task is visited once (a diamond names its root once). `groups` carries
 * the walk through groups, which record no run. Depth-first on an explicit stack (a 20,000-task
 * chain overflows recursion), each visit linking only to its parent.
 */
export function rootCauses(
  db: Database,
  runId: string,
  taskId: string,
  entries: CacheKeyDiff['entries'],
  groups: ReadonlyMap<string, readonly string[]> = new Map(),
): RootCause[] {
  const recorded = recordedTasks(db, runId)
  const roots: RootCause[] = []
  const seen = new Set([taskId])
  const stack = [{ from: { up: null, step: [taskId] } as Reach, moved: entries, i: 0 }]
  while (stack.length > 0) {
    const frame = stack.at(-1)!
    const { moved } = frame
    if (frame.i === moved.length) {
      stack.pop()
      continue
    }
    const e = moved[frame.i++]!
    if (e.kind !== 'upstream') continue
    const task = upstreamTask(e.name)
    if (seen.has(task)) continue
    seen.add(task)
    const reach: Reach = { up: frame.from, step: e.name.split(GROUP_VIA) }
    // A no-op task records no run, but keeps its keys' rows: diffed as a run's.
    const kept =
      recorded.has(task) || e.before === null || e.after === null
        ? undefined
        : keptDiff(db, e.before, e.after)
    if (!recorded.has(task) && kept === undefined) {
      // A group: its members carry the walk by their own rows named through it
      // when the key has them, else by the graph.
      const via = `${e.name}${GROUP_VIA}`
      if (moved.some((x) => x.kind === 'upstream' && x.name.startsWith(via))) continue
      const members = groups.get(task) ?? []
      stack.push({
        from: reach,
        moved: members.map((name) => ({ ...e, name, before: null, after: null })),
        i: 0,
      })
      continue
    }
    let d: CacheKeyDiff['entries']
    if (kept !== undefined) d = kept
    else if (e.before !== null && e.after !== null) {
      const before = keyRowsOf(db, e.before)
      const after = keyRowsOf(db, e.after)
      // A pruned or unsaved side kept no fingerprints: nothing to name.
      d = before.length > 0 && after.length > 0 ? diffKeyComponents(before, after).entries : []
    } else {
      d = cacheKeyDiff(db, runId, task).entries
    }
    // What an uncached task made is keyed over its own key: both are its news.
    const inner = d.find((x) => x.kind === 'upstream' && x.name === task)
    if (inner !== undefined) {
      const under =
        inner.before === null || inner.after === null
          ? undefined
          : keptDiff(db, inner.before, inner.after)
      d = [...d.filter((x) => x !== inner), ...(under ?? [])]
    }
    const own = d.filter((x) => x.kind !== 'upstream')
    if (own.length > 0) roots.push(new Cause(reach, task, own))
    stack.push({ from: reach, moved: d, i: 0 })
  }
  return roots
}

/** Two keys' diff from their kept rows; undefined when either kept none. */
function keptDiff(
  db: Database,
  before: string,
  after: string,
): CacheKeyDiff['entries'] | undefined {
  const b = keyRowsOf(db, before)
  if (b.length === 0) return undefined
  const a = keyRowsOf(db, after)
  return a.length === 0 ? undefined : diffKeyComponents(b, a).entries
}

export interface InputWriter {
  /** The task whose key read the file. */
  taskId: string
  /** Workspace-relative, as the key names it. */
  file: string
  /** The tasks that were running when the file last changed. */
  writers: string[]
}

/**
 * Slack around a task's recorded window: its edges are rounded to the
 * millisecond and a write lands just before the process exits.
 */
const WRITE_SLACK_MS = 5

/** The hits as SQL, from the predicate: a hit runs no command, so it writes no input. */
const RAN_NO_COMMAND = `(${TASK_STATUSES.filter(isCacheHit)
  .map((s) => `'${s}'`)
  .join(', ')})`

/**
 * The moved files a task of `runId` saved or restored as its output, each with
 * the project-relative path it saved: a dependency's output the key hashes
 * (`inputs.tasks` leaving it out) moves the key only when its bytes do, not as
 * a stray write. Matched by path tail; the caller holds each to its project.
 */
export function savedOutputs(
  db: Database,
  runId: string,
  files: readonly string[],
): Array<{ file: string; project: string; task: string; path: string }> {
  if (files.length === 0) return []
  expandHits(db, { runId })
  const rows = db
    .query(
      `SELECT DISTINCT r.project, r.task, o.path FROM main.runs r
         JOIN main.run_ids k ON k.id = r.run
         JOIN output_files o ON o.entry_hash = r.hash
        WHERE k.run_id = ?1 AND r.hash != ''`,
    )
    .all(runId) as { project: string; task: string; path: string }[]
  return files.flatMap((file) =>
    rows.flatMap((r) => (file === r.path || file.endsWith(`/${r.path}`) ? [{ file, ...r }] : [])),
  )
}

/**
 * For each moved input file of `taskId` and each root cause, the recorded tasks running when the
 * file last changed: a task writing a file another key reads re-keys it every run. The file's mtime
 * against the recorded windows, so an edit outside a run, or after `runId`, names none.
 */
export function inputWriters(
  db: Database,
  runId: string,
  workspaceRoot: string,
  taskId: string,
  entries: CacheKeyDiff['entries'],
  roots: readonly RootCause[],
  savers: ReadonlyMap<string, readonly string[]> = new Map(),
): InputWriter[] {
  expandHits(db, { runId })
  // Bounded on both sides by the longest recorded window, so the query
  // walks `runs_started_at` over that span, not every older row.
  // A hit's restore writes outputs (`savers`), and an edit just after an
  // all-hit run fell in its window.
  const during = db.query(
    `SELECT project, task FROM main.runs
      WHERE started_at BETWEEN ?1 - ?2 - ${WRITE_SLACK_MS} AND ?1 + ${WRITE_SLACK_MS}
        AND ended_at >= ?1 - ${WRITE_SLACK_MS}
        AND status != 'skipped' AND status NOT IN ${RAN_NO_COMMAND}
      GROUP BY project, task ORDER BY MIN(started_at) LIMIT 3`,
  )
  let bounds: { longest: number; runEnd: number } | undefined
  // A deep graph has as many roots as tasks, most reading the same files:
  // each file is stat'd and asked about once.
  const byFile = new Map<string, string[] | null>()
  const writersOf = (file: string): string[] | null => {
    let w = byFile.get(file)
    if (w !== undefined) return w
    w = null
    let mtime: number | undefined
    try {
      mtime = statSync(path.join(workspaceRoot, file)).mtimeMs
    } catch {}
    if (mtime !== undefined && bounds === undefined) {
      const b = db
        .query(
          `SELECT (SELECT MAX(ended_at - started_at) FROM main.runs WHERE status != 'skipped') AS ms,
                  (SELECT MAX(r.ended_at) FROM main.runs r JOIN main.run_ids k ON k.id = r.run
                    WHERE k.run_id = ?1) AS runEnd`,
        )
        .get(runId) as { ms: number | null; runEnd: number | null }
      bounds = { longest: b.ms ?? 0, runEnd: b.runEnd ?? 0 }
    }
    // A change after the asked run ended came after its tasks read the
    // file: it says nothing about who wrote what they saw.
    if (mtime !== undefined && mtime <= bounds!.runEnd + WRITE_SLACK_MS) {
      const rows = during.all(mtime, bounds!.longest) as { project: string; task: string }[]
      if (rows.length > 0) w = rows.map((r) => `${r.project}#${r.task}`)
    }
    byFile.set(file, w)
    return w
  }
  const out: InputWriter[] = []
  const owners = [
    { taskId, entries },
    ...roots.map((r) => ({ taskId: r.task, entries: r.entries })),
  ]
  for (const owner of owners) {
    for (const e of owner.entries) {
      if (e.kind !== 'file' || e.change === 'removed') continue
      // Another task's output: its own rewrite is still the task's to fix.
      if (savers.get(e.name)?.some((t) => t !== owner.taskId) === true) continue
      let writers = writersOf(e.name)
      // Its own output: a neighbour running at that moment wrote none of it.
      if (writers !== null && savers.get(e.name)?.includes(owner.taskId) === true)
        writers = [owner.taskId]
      if (writers !== null) out.push({ taskId: owner.taskId, file: e.name, writers })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Run comparison — diff a run against the immediately-previous invocation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Why a task missed, at run time
// ---------------------------------------------------------------------------

// For telemetry: a miss's key components against the last entry this cache
// saved for the same task. The `vx why` join (`diffKeyComponents`), asked at
// run time instead of after it.
//
// Paid only when a telemetry sink exists, and only on a miss: one scan of
// `entries` for the newest entry per task, the first time a miss asks, then
// one primary-key read of that entry's `entry_inputs` row per miss.

/** How many changed components a miss names; `count` says how many there were. */
const NAMED = 10

export type MissExplainer = (
  taskId: string,
  components: readonly TaskInputComponent[],
) => InputChanges | undefined

export function createMissExplainer(db: Database): MissExplainer {
  let newest: Map<string, string> | undefined
  return (taskId, components) => {
    try {
      // Each task asks before its own command runs, so its own new entry is
      // never the one it is compared with.
      newest ??= new Map(
        (
          db
            // A bare column beside MAX() comes from the row that has it.
            .query(
              'SELECT project, task, hash, MAX(created_at) FROM entries GROUP BY project, task',
            )
            .all() as { project: string; task: string; hash: string }[]
        ).map((r) => [`${r.project}#${r.task}`, r.hash]),
      )
      const prev = newest.get(taskId)
      if (prev === undefined) return undefined
      const before = keyRowsOf(db, prev)
      // Pruned, or saved before fingerprints were kept: nothing to compare.
      if (before.length === 0) return undefined
      const { entries } = diffKeyComponents(before, components)
      return {
        count: entries.length,
        first: entries.slice(0, NAMED).map(({ kind, name, change }) => ({ kind, name, change })),
      }
    } catch {
      // History is observability: an unreadable one explains nothing.
      return undefined
    }
  }
}
