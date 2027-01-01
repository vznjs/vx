// A task another machine's vx ran and judged (`ExecuteResult.settled`). That
// machine ran core's own path on its own disk (`hostRun`), so its word stands:
// nothing of it is judged again here, where the files it read and wrote are
// not. Its files come as a cache hit's do, from the entry it saved.

import { realpathSync, rmdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { type CacheEntry, type CacheLayer, GitFilesCache } from '../cache/index.js'
import type { ExecuteResult, SettledElsewhere } from '../exec/index.js'
import {
  isKeyFailed,
  isPassStatus,
  markKeyFailed,
  markOutputsFailed,
  type OutcomeAttempts,
  type OutcomeCache,
  type OutcomePlacement,
  outputsFailedOf,
  type TaskNode,
  type TaskOutcome,
} from '../graph/index.js'
import { asLeadPrints, gitEnv, lstatOrAbsent, outputMatcher, relPosix } from '../util/index.js'
import { type Attempts, queuedTiming } from './attempt.js'
import { restoreOrMiss } from './restore-or-miss.js'
import type { ExecuteArgs } from './execute-task.js'
import { onSourceDisk } from '../memo/index.js'
import { keepNote } from './kept-notes.js'
import type { MissRun } from './miss-run.js'
import { encodeOutputLog, failedOutputLog } from './output-log.js'
import { getContext } from './remote-prefetch.js'
import { isKeyless } from './task-hash.js'
import { expandGroupUpstream } from './upstream.js'

/** Marks of an outcome (`markOutputsFailed`, `markKeyFailed`), which JSON drops. */
interface Marks {
  outputsFailed?: 'clean' | 'save'
  keyFailed?: true
}

/** What `o` says of its task, for the machine that leads the run: its paths as that machine spells them. */
export function settledFacts(o: TaskOutcome): SettledElsewhere['facts'] {
  const {
    node: _node,
    // The leader times it, and counts its attempts.
    timing: _timing,
    attempts: _attempts,
    durationMs: _durationMs,
    placement: _placement,
    groupUpstream: _groupUpstream,
    // Its output travels beside it.
    failedOutput: _failedOutput,
    runLog: _runLog,
    // The leader knows what it told.
    taintedBy: _taintedBy,
    serverOutrun: _serverOutrun,
    ...facts
  } = o
  const step = outputsFailedOf(o)
  const marks: Marks = {
    ...(step === undefined ? {} : { outputsFailed: step }),
    ...(isKeyFailed(o) ? { keyFailed: true as const } : {}),
  }
  return asLed({ ...facts, ...marks }) as SettledElsewhere['facts']
}

function asLed(v: unknown): unknown {
  if (typeof v === 'string') return asLeadPrints(v)
  if (Array.isArray(v)) return v.map(asLed)
  if (typeof v !== 'object' || v === null) return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asLed(x)]))
}

/**
 * Lays entry `entry`'s files here as a hit's; null when no cache holds it, as
 * the one copy asked for. `argsOf` is asked once it is here: what it is laid
 * over may still be on its way.
 */
export async function layEntry(
  node: TaskNode,
  cache: CacheLayer,
  entry: string,
  { copy, gone }: { readonly copy?: string; readonly gone?: readonly string[] },
  argsOf: () => Promise<ExecuteArgs>,
  ranSinceMs?: number,
): Promise<TaskOutcome | null> {
  const from = performance.now()
  const ctx = {
    ...getContext(node, node.config.exec?.command ?? ''),
    ...(copy === undefined ? {} : { copy }),
  }
  const hit: CacheEntry | null = await (cache.getSaved?.(entry, ctx) ?? cache.get(entry, ctx))
  if (hit === null) return null
  if (copy !== undefined && (await cache.copyOf?.(entry)) !== copy) return null
  const args = await argsOf()
  const startNs = process.hrtime.bigint() - args.run.runStartHrTimeNs
  // First: a link may come where its command removed a folder.
  if (gone !== undefined) {
    const here = new Set(committedOutputs(args))
    const root = args.run.workspaceRoot
    const removed = gone.map((rel) => path.join(root, rel)).filter((abs) => here.has(abs))
    for (const abs of removed) rmSync(abs, { force: true })
    // A folder that went with its last file, deepest first.
    for (const rel of gone) {
      const abs = path.join(root, rel)
      if (here.has(abs) || !removed.some((f) => f.startsWith(abs + path.sep))) continue
      try {
        rmdirSync(abs)
      } catch {
        // Something else lies in it here.
      }
    }
  }
  // Its output was shown where it ran.
  return restoreOrMiss(
    args,
    entry,
    { ...hit, stdout: '' },
    from,
    startNs,
    undefined,
    true,
    ranSinceMs,
  )
}

/** The files git tracks under the task's outputs: no clear removes them, and only its command may. */
function committedOutputs({ node, run }: ExecuteArgs): string[] {
  const { files = [], workspaceFiles = [] } = node.config.outputs ?? {}
  const git = run.gitFilesCache ?? new GitFilesCache()
  const root = run.workspaceRoot
  const dir = relPosix(root, node.projectDir)
  return [[dir, files] as const, ['', workspaceFiles] as const].flatMap(([at, globs]) => {
    if (globs.length === 0) return []
    const from = at === '' ? '' : `${at}/`
    const takes = outputMatcher(globs)
    return git.trackedUnder(
      root,
      at === '' ? undefined : [at],
      `gone\0${from}\0${JSON.stringify(globs)}`,
      (rel) => rel.startsWith(from) && takes(rel.slice(from.length)),
    )
  })
}

/**
 * Notes the committed outputs that lie here; the call it returns lists those gone since, from the
 * workspace root, and after them the folders that went with them, deepest first.
 */
export function watchCommitted(args: ExecuteArgs): () => string[] {
  const root = args.run.workspaceRoot
  const lay = committedOutputs(args).flatMap((file) => {
    const at = realPlace(file)
    return at === undefined ? [] : [{ file, at }]
  })
  return () => {
    // A link put where its folder was leads to another file of the name.
    const files = lay.filter(({ file, at }) => realPlace(file) !== at).map(({ file }) => file)
    const dirs = new Set<string>()
    for (const f of files)
      for (let d = path.dirname(f); d !== root && !dirs.has(d); d = path.dirname(d)) {
        if (lstatOrAbsent(d)?.isSymbolicLink() === false) break
        dirs.add(d)
      }
    return [...files, ...[...dirs].sort((a, b) => b.length - a.length)].map((f) =>
      relPosix(root, f),
    )
  }
}

/** Where `file` lies, its last part as it is; undefined where nothing does. */
function realPlace(file: string): string | undefined {
  if (lstatOrAbsent(file) === undefined) return undefined
  return path.join(realpathSync(path.dirname(file)), path.basename(file))
}

/**
 * The files written since `sinceMs` that git has otherwise, or not at all under the task's project, and
 * that it declares as no output, from the workspace root.
 */
export async function changedSince(
  { node, run }: ExecuteArgs,
  sinceMs: number,
  missing: Set<string>,
): Promise<string[]> {
  const root = run.workspaceRoot
  const list = async (args: string[], at: string): Promise<string[]> => {
    const git = Bun.spawn(['git', 'ls-files', '-z', ...args], {
      cwd: at,
      env: gitEnv(),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [out, exit] = await Promise.all([git.stdout.text(), git.exited])
    // No git, no committed file to change.
    return exit === 0
      ? out.split('\0').flatMap((f) => (f === '' ? [] : [relPosix(root, path.join(at, f))]))
      : []
  }
  const listed = await Promise.all([
    list(['--modified', '--deleted'], root),
    list(['--others', '--exclude-standard'], node.projectDir),
  ])
  const { files = [], workspaceFiles = [] } = node.config.outputs ?? {}
  const own = outputMatcher(files)
  const ws = outputMatcher(workspaceFiles)
  return [...new Set(listed.flat())].filter((f) => {
    const abs = path.join(root, f)
    if (ws(f) || own(relPosix(node.projectDir, abs))) return false
    const st = lstatOrAbsent(abs)
    if (st !== undefined) return st.ctimeMs >= sinceMs
    if (missing.has(f)) return false
    missing.add(f)
    return true
  })
}

/** The outcome of a task its executor settled, its files brought here as the run wants them. */
export async function takeSettled(
  m: MissRun,
  ran: Attempts,
  wallclock: { startNs: bigint; endNs: bigint },
): Promise<TaskOutcome> {
  const { args, policy, stream, secrets } = m
  const { node } = args
  const { result } = ran
  // Without one it ran nowhere, and its output says why.
  const { facts, entry, changed } = result.settled ?? { facts: { status: 'failed' } as never }
  // Its key is the one that machine took from its files.
  args.run.keyedTasks?.keyedThere(node.id)
  if (changed !== undefined)
    args.run.keyedTasks?.changedElsewhere(node, changed, args.run.gitFilesCache?.readerLinks)
  const { outputsFailed, keyFailed, ...said } = facts as Marks & Record<string, unknown>
  const o = {
    hash: m.hash,
    ...said,
    node,
    exitCode: ran.exitCode,
    durationMs: ran.spentMs,
    timing: queuedTiming(wallclock, ran.firstQueuedMs, ran.queuedMs),
  } as unknown as TaskOutcome
  if (outputsFailed !== undefined) markOutputsFailed(o, outputsFailed)
  if (keyFailed === true) markKeyFailed(o)
  // Its files were read there: what this history can say of the digest is the key under it.
  if (o.made !== undefined && !isKeyless(node.config) && args.run.keyRowsKept?.(o.made) === false)
    args.run.keepKeyRows?.(o.made, [{ kind: 'upstream', name: node.id, hash: m.hash }])
  const attempts = attemptsOf(ran)
  if (attempts !== undefined) o.attempts = attempts
  const placement = placementOf(result)
  if (placement !== undefined) o.placement = placement
  const keepRun = args.run.keepRun
  if (stream.output !== undefined) {
    if (o.status === 'failed')
      o.failedOutput = failedOutputLog(
        stream.output,
        policy.save || keepRun !== undefined,
        secrets.mask ?? undefined,
      )
    if (keepRun !== undefined && (o.status === 'failed' ? keepRun.failures : !policy.save))
      o.runLog = encodeOutputLog(stream.output.chunks(), secrets.mask ?? undefined)
  }
  // What this machine knows of its key.
  const cache: OutcomeCache = { ...o.cache }
  const { inputChanges } = m.inputs
  if (inputChanges !== undefined) cache.inputChanges = inputChanges
  if (entry !== undefined && entry !== o.hash) cache.entry = entry
  if (entry !== undefined && entry === o.hash && cache.saved === true)
    args.run.cache.savedElsewhere?.(entry)
  if (Object.keys(cache).length > 0) o.cache = cache
  const files = policy.outputs.length + policy.wsOutputs.length > 0
  // A failed one's too, as it leaves them where it runs.
  if (entry === undefined || !files || policy.remoteOnly) return o
  const { runStartedAtMs } = args.run
  const since = onSourceDisk(runStartedAtMs + Number(wallclock.startNs) / 1e6)
  await bringHome(m, o, entry, ran.result, since)
  return o
}

async function bringHome(
  m: MissRun,
  o: TaskOutcome,
  entry: string,
  result: ExecuteResult,
  sinceMs: number,
): Promise<void> {
  const { args, policy } = m
  const { node, run } = args
  const lay = async (): Promise<void> => {
    // An upstream's files still on their way land first: laid after, they
    // would lie over what this task wrote on them.
    const above = run.trailing?.settledOf(expandGroupUpstream(args.upstream).map((u) => u.node.id))
    const laid = await layEntry(
      node,
      run.cache,
      entry,
      result.settled!,
      async () => {
        await above
        return args
      },
      sinceMs,
    )
    if (laid === null)
      throw new Error(
        `${node.id}: ${result.where ?? args.executor.name} ran it, and no cache this machine reads gave its entry ${entry}: a download failed (warned above), or that machine and this one share no remote cache it writes`,
      )
    // Laid as whole, and it may not be: a command cut short left them.
    if (!isPassStatus(o.status)) keepNote(args, o.hash ?? entry, o)
  }
  if (policy.deferred) {
    ;(o.cache ??= {}).deferred = true
    run.deferred?.register(node.id, {
      materialize: lay,
      entry: {
        taskId: node.id,
        command: m.storedCommand,
        durationMs: o.durationMs,
        stdout: m.stream.stored(m.secrets.mask),
      },
    })
    return
  }
  // Nothing here reads them before they land: done now, its dependants on
  // other machines start, and the run waits for the files at its end.
  if (args.download === 'trailing' && run.trailing !== undefined) {
    run.trailing.add(node.id, lay())
    return
  }
  await lay()
}

/** The attempts an outcome names, when there was more than one. */
export function attemptsOf(ran: Attempts): OutcomeAttempts | undefined {
  if (ran.attempts <= 1 && ran.failedAttempts.length === 0) return undefined
  const attempts: OutcomeAttempts = {}
  if (ran.attempts > 1) attempts.count = ran.attempts
  if (ran.failedAttempts.length > 0) {
    attempts.failed = ran.failedAttempts
    attempts.outputs = ran.attemptOutputs
  }
  return attempts
}

/** Where the executor ran it, when that is not this machine. */
export function placementOf(result: ExecuteResult): OutcomePlacement | undefined {
  if (result.where === undefined) return undefined
  const { machine, where } = result
  return {
    where,
    ...(machine === undefined
      ? {}
      : {
          cores: machine.cores,
          memoryBytes: machine.memoryBytes,
          ...(machine.cpuShare === undefined ? {} : { cpuShare: machine.cpuShare }),
        }),
  }
}
