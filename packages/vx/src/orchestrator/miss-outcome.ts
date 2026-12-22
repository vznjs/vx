// A miss's outcome: what its attempts, its re-check and its save add up to,
// and the lines that say why a pass was not saved.

import { KEYLESS_ADVICE } from '../history/index.js'
import path from 'node:path'
import type {
  OutcomeAttempts,
  OutcomeCache,
  OutcomePlacement,
  OutcomeSandbox,
  OutcomeUsage,
  TaskOutcome,
} from '../graph/index.js'
import { warnOf } from '../report/index.js'
import { type Attempts, queuedTiming } from './attempt.js'
import type { KeyCheck } from './input-recheck.js'
import type { MissRun } from './miss-run.js'
import { failedOutputLog } from './output-log.js'
import {
  nestedWritesHint,
  othersOutputsHint,
  rootFileWriteHint,
  sandboxFix,
} from '../sandbox/index.js'
import { newFilesIgnoredSync } from '../util/index.js'

export function missOutcome(
  m: MissRun,
  ran: Attempts,
  check: KeyCheck,
  save: { saved: boolean; unsavedBytes?: number },
  wallclock: { startNs: bigint; endNs: bigint },
): TaskOutcome {
  const { args, policy, hash, stream, secrets } = m
  const { node, log } = args
  const { result } = ran
  const violations = m.sandbox.violations
  const exitCode = check.movedFails !== undefined ? 1 : ran.exitCode
  const unkeyed = policy.unkeyedUpstream !== undefined || check.unkeyed
  const { keylessBy } = policy

  if (policy.unkeyedUpstream !== undefined && policy.write && exitCode === 0) {
    warnOf(log)(
      `[vx] ${node.id}: ran over ${policy.unkeyedUpstream.node.id}'s outputs, which its key no longer ` +
        `describes — the result stands, but is not saved`,
    )
  }
  // The footer counted it `not saved` and nothing else said why. Once a
  // run per keyless task: a fact about it, not each dependant (four lines
  // for one fix).
  if (keylessBy !== undefined && policy.write && exitCode === 0 && firstSaid(args.run, keylessBy)) {
    warnOf(log)(
      `[vx] ${node.id}: not saved — its key folds ${keylessBy}, which declares no \`inputs\`, ` +
        `so no later run derives it, nor any other task's that folds it; declare inputs on ${keylessBy} ${KEYLESS_ADVICE}`,
    )
  }

  const owners = m.sandbox.owners ?? []
  const notes =
    violations.length === 0
      ? []
      : [
          rootFileWriteHint(violations, node.projectDir, args.run.workspaceRoot),
          nestedWritesHint(
            violations,
            node.projectDir,
            args.run.workspaceRoot,
            args.nestedProjectDirs,
            m.sandbox.upstreamOutputs,
            owners,
          ),
          othersOutputsHint(
            violations,
            node.projectDir,
            args.run.workspaceRoot,
            owners,
            m.sandbox.upstreamOutputs,
          ),
          othersOutputsHint(
            violations,
            node.projectDir,
            args.run.workspaceRoot,
            owners,
            m.sandbox.upstreamOutputs,
            'read',
          ),
        ].filter((n) => n !== undefined)
  const finalViolations = notes.length === 0 ? violations : [...violations, ...notes]
  // A pass the sandbox doubts (a hidden workspace file it looked for, a cwd
  // it saw empty) is a misdeclared task: a warning, or `vx run build --all`
  // printed no passing task's notes and the footer read clean.
  if (exitCode === 0 && finalViolations.length > 0 && finalViolations.every((v) => v.hint === true))
    for (const line of new Set(finalViolations.map((v) => secrets.text(v.line))))
      warnOf(log)(`[vx] ${node.id}: ${line.replace(/^vx: /, '')}`)
  const keepsWhole = policy.save || args.run.keepRun !== undefined
  const { replayed } = result
  const base = { node, exitCode, durationMs: ran.spentMs, hash }
  const outcome: TaskOutcome =
    exitCode === 0
      ? { ...base, status: replayed === undefined ? 'success' : 'cache-hit-remote' }
      : {
          ...base,
          status: 'failed',
          ...(stream.output !== undefined
            ? {
                failedOutput: failedOutputLog(stream.output, keepsWhole, secrets.mask ?? undefined),
              }
            : {}),
          ...(result.timedOut === true ? { timedOut: true as const } : {}),
          ...(m.unstarted === true ? { unstarted: true as const } : {}),
          ...(check.movedFails !== undefined ? { inputMoved: check.movedFails } : {}),
          ...(check.movedFails === undefined && m.outputsMissing !== undefined
            ? { outputsMissing: m.outputsMissing }
            : {}),
          // A task refused unrun never exited 0: its label is vx's exit 1.
          ...(check.movedFails === undefined && m.sandboxFailed === true && m.refusedUnrun !== true
            ? { sandboxFailed: true as const }
            : {}),
        }
  outcome.timing = queuedTiming(wallclock, ran.firstQueuedMs, ran.queuedMs)
  if (ran.attempts > 1 || ran.failedAttempts.length > 0) {
    const attempts: OutcomeAttempts = {}
    if (ran.attempts > 1) attempts.count = ran.attempts
    if (ran.failedAttempts.length > 0) {
      attempts.failed = ran.failedAttempts
      attempts.outputs = ran.attemptOutputs
    }
    outcome.attempts = attempts
  }
  const cache: OutcomeCache = {}
  if (m.inputs.described !== undefined)
    cache.inputFiles = m.inputs.captured.reduce((n, c) => (c.kind === 'file' ? n + 1 : n), 0)
  if (m.inputs.inputChanges !== undefined) cache.inputChanges = m.inputs.inputChanges
  if (unkeyed) cache.unkeyed = true
  if (check.drifted !== undefined) cache.driftedInput = check.drifted
  if (keylessBy !== undefined) cache.keylessBy = keylessBy
  if (replayed !== undefined && exitCode === 0) {
    cache.restored = true
    if (replayed.ranMs !== undefined) cache.stored = { durationMs: replayed.ranMs }
  } else if (save.saved) cache.saved = true
  if (save.unsavedBytes !== undefined) cache.outputBytes = save.unsavedBytes
  if (result.outputs?.kind === 'deferred') cache.deferred = true
  if (Object.keys(cache).length > 0) outcome.cache = cache
  if (
    args.run.keepRun !== undefined &&
    replayed === undefined &&
    (exitCode !== 0 ? args.run.keepRun.failures : !policy.save) &&
    stream.output !== undefined
  )
    outcome.runLog = stream.stored(secrets.mask)
  if (
    result.cpuMs !== undefined ||
    result.peakRssBytes !== undefined ||
    m.load.seen !== undefined
  ) {
    const usage: OutcomeUsage = {}
    if (result.cpuMs !== undefined) usage.cpuMs = result.cpuMs
    if (result.peakRssBytes !== undefined) usage.peakRssBytes = result.peakRssBytes
    if (m.load.seen !== undefined) {
      usage.peakCores = m.load.seen.peakCores
      usage.avgRssBytes = m.load.seen.avgRssBytes
    }
    outcome.usage = usage
  }
  if (result.where !== undefined) {
    const placement: OutcomePlacement = { where: result.where }
    if (result.machine !== undefined) {
      placement.cores = result.machine.cores
      placement.memoryBytes = result.machine.memoryBytes
      if (result.machine.cpuShare !== undefined) placement.cpuShare = result.machine.cpuShare
    }
    outcome.placement = placement
  }
  if (finalViolations.length > 0) {
    const sandbox: OutcomeSandbox = {
      // vx's own notes ride with the lines and are no denial.
      violations: finalViolations.filter((v) => v.hint !== true).length,
      // A denied path is the task's own spelling, a secret in it too.
      lines: finalViolations.map((v) => secrets.text(v.line)),
    }
    const fix = sandboxFix(
      finalViolations,
      node.projectDir,
      args.run.workspaceRoot,
      (t) => secrets.text(t),
      node.config.inputs,
      m.sandbox.upstreamOutputs,
      node.config.outputs,
      args.nestedProjectDirs,
      node.config.exec?.sandbox?.allow?.read,
      ignoredIn(args.run, node.projectDir),
      owners,
    )
    // An output no write grant covers refused the task unrun: no write was
    // traced, so its grant is the refusal's own, or the fix line left it out.
    const writes = m.refusedWrites ?? []
    const merged =
      writes.length === 0
        ? fix
        : { ...fix, write: [...new Set([...(fix?.write ?? []), ...writes])].sort() }
    if (merged !== undefined) sandbox.fix = merged
    outcome.sandbox = sandbox
  }
  return outcome
}

/**
 * Whether git ignores a directory of the project, asked once a run each and
 * only for a failed sandboxed task's fix line. Undecided (no git) is not ignored.
 */
const ignoredAsked = new WeakMap<object, Map<string, boolean>>()

function ignoredIn(run: object, projectDir: string): (dir: string) => boolean {
  let asked = ignoredAsked.get(run)
  if (asked === undefined) ignoredAsked.set(run, (asked = new Map()))
  const memo = asked
  return (dir) => {
    const at = path.join(projectDir, dir)
    let ignored = memo.get(at)
    if (ignored === undefined) {
      ignored = newFilesIgnoredSync(projectDir, dir)
      memo.set(at, ignored)
    }
    return ignored
  }
}

/** The keyless tasks a run has named, so each is said once. */
const keylessSaid = new WeakMap<object, Set<string>>()

function firstSaid(run: object, keylessBy: string): boolean {
  let said = keylessSaid.get(run)
  if (said === undefined) keylessSaid.set(run, (said = new Set()))
  if (said.has(keylessBy)) return false
  said.add(keylessBy)
  return true
}
