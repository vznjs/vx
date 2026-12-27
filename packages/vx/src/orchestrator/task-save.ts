// Whether a miss is saved, decided in one place (`saveVerdict`), and what
// each verdict does to the cache and the run's facts (`applySave`).

import { printable, span } from '../util/index.js'
import { warnOf } from '../report/index.js'
import type { Attempts } from './attempt.js'
import { type AsLeft, missingOutputs, outputsStep, type OwnOutputs } from './attempt-outputs.js'
import {
  backdateUnsaved,
  keyStillTrue,
  type KeyCheck,
  movedSinceKey,
  upstreamInputsHeld,
  upstreamOutputsHeld,
} from './input-recheck.js'
import { markUnsaved, markWrittenOutputs, saveMiss, unsavedOutputBytes } from './miss-save.js'
import type { MissRun } from './miss-run.js'
import { noteAddedBefore } from './pre-run.js'
import { forgetUndeclaredWrites } from './task-process.js'
import { noteLeft } from './watch-kept.js'

export type SaveVerdict =
  /**
   * The outputs never landed here: no artifact, no rows. A partial local
   * record (a row with no artifact) is the corrupt-entry shape
   * `restoreOutputs` refuses. The executor's closure is what a later local
   * consumer, or a later eager run, pulls the bytes with; its fetch saves
   * them under the key only when `keyed`: an input edited before the
   * describe filed the edit's bytes under the old key.
   */
  | { kind: 'defer'; materialize?: () => Promise<void>; keyed: boolean }
  /** Passed, planned, and every check after the command held. */
  | { kind: 'save'; own: OwnOutputs; asLeft?: AsLeft }
  /** Ran here and saves nothing, and nothing reads after it: only its outputs' size. */
  | { kind: 'count' }
  /**
   * Ran here and saves nothing (failed, a read-only policy, a tainted
   * upstream, a server that died under it, a key that no longer held), yet
   * it wrote what a save would have marked.
   */
  | { kind: 'mark' }
  /** Not cached on this machine: not cacheable, remote-only or deferred. */
  | { kind: 'none' }

/**
 * The one answer to "may this task save". A pass is saved only when the
 * policy planned it (`TaskPolicy.save`) and, in order, nothing it left
 * running may still write, its key still
 * describes its inputs, no server it used died under it, and its outputs
 * are its own. Each check that fails says why; later ones do not run.
 */
export async function saveVerdict(
  m: MissRun,
  ran: Attempts,
  check: KeyCheck,
): Promise<SaveVerdict> {
  try {
    return await verdictOf(m, ran, check)
  } finally {
    m.guard.unwatch()
  }
}

async function verdictOf(m: MissRun, ran: Attempts, check: KeyCheck): Promise<SaveVerdict> {
  const { args, policy, hash } = m
  const passed = ran.exitCode === 0
  if (passed) m.guard.settleHit(hash)
  if (passed && policy.save && (policy.deferred || ran.result.outputs?.kind === 'deferred')) {
    const ended = nothingLeftRunning(m, ran) && nothingLacked(m, ran)
    const materialize =
      ran.result.outputs?.kind === 'deferred' ? ran.result.outputs.materialize : undefined
    if (materialize === undefined) return { kind: 'defer', keyed: false }
    const keyed =
      ended &&
      (await keyStillTrue(m, ran.result, check)) &&
      (await upstreamOutputsHeld(m, ran.result, check)) &&
      (await upstreamInputsHeld(m, check)) &&
      (await noServerDied(m))
    return { kind: 'defer', materialize, keyed }
  }
  // Saved or not, a dependant that runs here needs the files.
  if (passed && ran.result.outputs?.kind === 'deferred')
    return { kind: 'defer', materialize: ran.result.outputs.materialize, keyed: false }
  if (
    passed &&
    policy.save &&
    nothingLeftRunning(m, ran) &&
    nothingLacked(m, ran) &&
    (await keyStillTrue(m, ran.result, check)) &&
    (await upstreamOutputsHeld(m, ran.result, check)) &&
    (await upstreamInputsHeld(m, check)) &&
    (await noServerDied(m))
  ) {
    const own = await m.guard.own(hash)
    const asLeft = own === undefined ? undefined : await m.guard.asLeft(own)
    if (own !== undefined && asLeft !== false)
      return { kind: 'save', own, ...(asLeft !== undefined ? { asLeft } : {}) }
    // What a dependant reads on disk is not what this pass built from.
    if (m.guard.editedMeanwhile) check.unkeyed = true
  }
  const dated = check.unkeyed
  // An uncached task saves nothing, but a dependant folding its key would
  // save what it built from a dependency's moved output (one with none
  // reads nothing after it). `severity: 'error'` fails either kind.
  if (
    passed &&
    !policy.cacheable &&
    check.movedFails === undefined &&
    (args.noDependants !== true || policy.stability.severity === 'error')
  )
    await upstreamOutputsHeld(m, ran.result, check)
  if (
    passed &&
    !policy.cacheable &&
    !check.unkeyed &&
    args.noDependants !== true &&
    !(await m.guard.outputsAreItsOwn(hash))
  )
    check.unkeyed = true
  // An input edited while it ran (its own, or a dependency's input it was
  // built over) is older than what it kept, so a tool judging by mtime
  // (`tsc -b` compares a reference's newest source with its own outputs,
  // make a target with its sources) passes next run as up to date over the
  // old bytes, and that run saves them. A re-check that found one dated
  // them already. After the look at what git laid: a new date hides that.
  if (!dated) await m.guard.whileDating(() => backdateUnsaved(m))
  if (!policy.cacheable || policy.remoteOnly || policy.deferred) return { kind: 'none' }
  return args.noDependants === true ? { kind: 'count' } : { kind: 'mark' }
}

/** Carry out `verdict`: whether an entry is in, and an unsaved miss's output bytes. */
export async function applySave(
  m: MissRun,
  ran: Attempts,
  verdict: SaveVerdict,
  check: KeyCheck,
): Promise<{ saved: boolean; unsavedBytes?: number }> {
  const { args, policy, hash, stream, secrets } = m
  const { node } = args
  const nestedProjectDirs = args.outputNestedDirs ?? args.nestedProjectDirs
  const { outputs, wsOutputs } = policy
  const result = ran.result
  switch (verdict.kind) {
    case 'defer':
      if (verdict.materialize !== undefined)
        args.run.deferred?.register(node.id, {
          materialize: verdict.materialize,
          ...(verdict.keyed ? { hash } : {}),
          entry: {
            taskId: node.id,
            command: m.storedCommand,
            durationMs: result.durationMs,
            stdout: stream.stored(secrets.mask),
            ...(result.cpuMs !== undefined ? { cpuMs: result.cpuMs } : {}),
            ...(result.peakRssBytes !== undefined ? { peakRssBytes: result.peakRssBytes } : {}),
          },
        })
      return { saved: false }
    case 'save': {
      const theirs = result.foreignOutputs ?? []
      const { asLeft } = verdict
      const saving = outputsStep('save', ran.exitCode, ran.spentMs, () =>
        saveMiss({
          ...verdict.own,
          ...(asLeft !== undefined ? { laidAt: asLeft.at } : {}),
          node,
          hash,
          cache: args.run.cache,
          log: args.log,
          workspaceRoot: args.run.workspaceRoot,
          nestedProjectDirs,
          gitFilesCache: args.run.gitFilesCache,
          outputs,
          wsOutputs,
          writtenOver: () => m.guard.writtenOver(),
          onLost: (file) => args.run.keyedTasks?.lost(node.id, file),
          ...(result.foreignOutputs === undefined ? {} : { foreignOutputs: result.foreignOutputs }),
          captured: m.inputs.captured,
          command: m.storedCommand,
          durationMs: result.durationMs,
          stdout: stream.stored(secrets.mask),
          ...(result.cpuMs !== undefined ? { cpuMs: result.cpuMs } : {}),
          ...(result.peakRssBytes !== undefined ? { peakRssBytes: result.peakRssBytes } : {}),
          outputDirSnapshots: args.run.outputDirSnapshots,
          deferSave: args.run.deferSave,
          ...(args.executor.capabilities?.remote === true ? { ranElsewhere: true } : {}),
          keepsOutputs: policy.keepOutputs,
          // A sink listens: say what the save cost.
          measure: args.run.explainMiss !== undefined,
          // Only where the attempt checked this disk: an executor that ran it
          // elsewhere answered for its own (`ExecuteResult.outputsMissing`).
          ...(args.executor.capabilities?.remote === true ||
          policy.deferred ||
          result.outputs?.kind === 'deferred'
            ? {}
            : {
                outputsMissing: () =>
                  missingOutputs([
                    {
                      base: node.projectDir,
                      globs: outputs,
                      nestedDirs: [...nestedProjectDirs, ...theirs],
                    },
                    {
                      base: args.run.workspaceRoot,
                      globs: wsOutputs,
                      nestedDirs: theirs,
                      scope: 'workspace',
                    },
                  ]).length > 0,
              }),
        }),
      )
      if (asLeft !== undefined)
        void saving.then(({ landed }) => landed).then(asLeft.drop, asLeft.drop)
      const { landed, gone } = await saving
      // Its outputs went before the save packed them: the key names bytes no
      // longer on disk, so a dependant folding it saves nothing built on them.
      if (gone === true) check.unkeyed = true
      args.run.keyedTasks?.saved(args, hash)
      // A run that settles the outcome on `landed` learns there whether the
      // entry is in; without one, the save is done (a `--force` save may
      // have kept the entry it found).
      if (args.run.deferredSaves !== undefined) {
        args.run.deferredSaves.set(node.id, landed)
        return { saved: false }
      }
      return { saved: (await landed).saved === true }
    }
    case 'count':
      // Nothing reads after it, so nothing to mark: only its row's `outputs`,
      // failed or not, as a failed task with a dependant marks them.
      try {
        return {
          saved: false,
          unsavedBytes: await unsavedOutputBytes({
            node,
            workspaceRoot: args.run.workspaceRoot,
            nestedProjectDirs,
            outputs,
            wsOutputs,
          }),
        }
      } catch (err) {
        if (!isErrno(err)) throw err
        // Only a measure: a tree past PATH_MAX left by a failed command threw
        // here, and its row said `failed (exit 1)` in 0ms, not its own exit.
        return { saved: false }
      }
    case 'mark': {
      // It may have rewritten an input the re-check before a save catches. A
      // same-run reader keyed from the snapshot's OIDs for either replayed
      // the bytes from before the command. A withheld save already dropped
      // the project; this finds the same move again and drops it again.
      const endCheck = span('miss: recheck inputs')
      const moved = await movedSinceKey(m, result, check)
      endCheck()
      if (moved !== undefined) {
        forgetUndeclaredWrites(
          args.node,
          args.run.gitFilesCache,
          wsOutputs.length > 0 ? 'outputs' : 'project',
        )
        return { saved: false }
      }
      try {
        const marked = await markUnsaved({
          node,
          workspaceRoot: args.run.workspaceRoot,
          nestedProjectDirs,
          gitFilesCache: args.run.gitFilesCache,
          outputs,
          wsOutputs,
        })
        if (args.run.kept !== undefined) noteLeft(node, marked.files)
        // Withheld for another reason (a process it left, a server gone):
        // its key still claims outputs that went as it ended.
        if (marked.thin && outputsGone(m, ran)) check.unkeyed = true
        return { saved: false, unsavedBytes: marked.bytes }
      } catch (err) {
        if (!isErrno(err)) throw err
        // Outputs it cannot list are none it can mark: a reader after it
        // learns the project again, and the row keeps the command's exit.
        forgetUndeclaredWrites(
          args.node,
          args.run.gitFilesCache,
          wsOutputs.length > 0 ? 'outputs' : 'project',
        )
        return { saved: false }
      }
    }
    case 'none':
      // An uncached task's command wrote its outputs after the clean's mark:
      // unmarked, a dependency keyed since, which read them, looked moved
      // to every dependant's save (a codegen into a dependency's inputs).
      // Not judged by executor: a remote one that gave it back ran it here.
      if (
        !policy.cacheable &&
        !policy.remoteOnly &&
        !policy.deferred &&
        args.noDependants !== true &&
        (outputs.length > 0 || wsOutputs.length > 0)
      ) {
        try {
          m.guard.markWent()
          const marked = await markWrittenOutputs({
            node,
            hash,
            cache: args.run.cache,
            workspaceRoot: args.run.workspaceRoot,
            nestedProjectDirs,
            gitFilesCache: args.run.gitFilesCache,
            outputs,
            wsOutputs,
          })
          if (policy.keepOutputs) noteAddedBefore(args, marked.files)
          if (args.run.kept !== undefined) noteLeft(node, marked.files)
          if (marked.thin && outputsGone(m, ran)) check.unkeyed = true
          // What is built on it is held to the marks: git's file took one.
          if (m.guard.writtenOver() !== undefined) check.unkeyed = true
        } catch (err) {
          if (!isErrno(err)) throw err
          forgetUndeclaredWrites(
            args.node,
            args.run.gitFilesCache,
            wsOutputs.length > 0 ? 'outputs' : 'project',
          )
        }
      }
      return { saved: false }
  }
}

/**
 * Outputs the attempt found on this disk that went as it ended (a `git
 * clean`, another process): its key names files no longer here, and a
 * dependant folding it built without them, up to date the next run once
 * they are made again. Judged by the attempt's own rule, where it ran here.
 */
function outputsGone(m: MissRun, ran: Attempts): boolean {
  const { args, policy } = m
  if (
    ran.exitCode !== 0 ||
    args.executor.capabilities?.remote === true ||
    policy.deferred ||
    ran.result.outputs?.kind === 'deferred'
  )
    return false
  return (
    missingOutputs([
      {
        base: args.node.projectDir,
        globs: policy.outputs,
        nestedDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
      },
      { base: args.run.workspaceRoot, globs: policy.wsOutputs, nestedDirs: [], scope: 'workspace' },
    ]).length > 0
  )
}

/** A refusal the file system answered (`ENAMETOOLONG`, `ELOOP`, `EACCES`), not a bug of vx's. */
const isErrno = (err: unknown): boolean =>
  err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string'

/**
 * No server it depends on died while it ran. One did: the footer counted it
 * `not saved`, `vx why` blamed a prune, and nothing named the server.
 */
async function noServerDied(m: MissRun): Promise<boolean> {
  const dead = await m.args.run.serverDiedUnder?.(m.args.node)
  if (dead === undefined) return true
  warnOf(m.args.log)(
    `[vx] ${m.args.node.id}: ${dead}, a server it depends on, exited while it ran — ` +
      `the result stands, but is not saved`,
  )
  return false
}

/**
 * A process the shell left behind still held its output when the drain
 * bound cut it, so it may still write outputs: a save now would file a tree
 * the run does not leave, and a hit elsewhere would replay it.
 */
function nothingLeftRunning(m: MissRun, ran: Attempts): boolean {
  if (!ran.leftRunning) return true
  warnOf(m.args.log)(
    `[vx] ${m.args.node.id}: a process it left running may still write its outputs — ` +
      `the result stands, but is not saved; wait for it in the command (\`wait\`)`,
  )
  return false
}

/** A result built without a file its key names is not that key's (`ExecuteResult.lacked`). */
function nothingLacked(m: MissRun, ran: Attempts): boolean {
  const { lacked } = ran.result
  if (lacked === undefined) return true
  warnOf(m.args.log)(
    `[vx] ${m.args.node.id}: ${printable(lacked)} was left here by an earlier run, and where it ran it was not — ` +
      `the result stands, but is not saved; delete the file, or let its task clear its outputs`,
  )
  return false
}
