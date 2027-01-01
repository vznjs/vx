// After a miss's command: does the key still describe the inputs it ran
// over? If not, the save is withheld; the result stands.

import { existsSync, lstatSync, readdirSync, type Stats } from 'node:fs'
import { lstat, lutimes } from 'node:fs/promises'
import path from 'node:path'
import {
  ABSENT_INPUT,
  type CacheLayer,
  declaresInput,
  resolveOutputs,
  resolveWorkspaceOutputs,
} from '../cache/index.js'
import {
  digestOrAbsent,
  fileDigest,
  onSourceDisk,
  FS_CLOCK_TICK_MS,
  type FileLooks,
  LINK_MODE,
  linkRelaidMs,
  linkTargetBytes,
  folderMovedMs,
  nameMoved,
  type OutputFileRow,
  racyWindowMs,
  stampGrainMs,
  WORKSPACE_OUTPUT_PREFIX,
  writtenMs,
} from '../memo/index.js'
import { type ExecuteResult } from '../exec/index.js'
import { isPassStatus, type TaskNode, type TaskOutcome } from '../graph/index.js'
import { atOrUnder, wildcardAt, toRealPath } from '../sandbox/index.js'
import {
  checkIgnore,
  firstThree,
  lstatOrAbsent,
  outputExcluded,
  outputMatcher,
  ownOutputFile,
  printable,
  relPosix,
  restorableOutput,
  span,
  splitNegations,
  staticPrefix,
  taskGlobOf,
} from '../util/index.js'
import { warnOf } from '../report/index.js'
import type { ExecuteArgs } from './execute-task.js'
import type { KeyedTasks, MovedInput } from './upstream-inputs.js'
import type { Described } from './miss-inputs.js'
import type { MissRun } from './miss-run.js'
import { commandWriteReach } from '../sandbox/index.js'
import { type InputFact, keepsOutputs, movedInput, movedWith } from './task-hash.js'
import { forgetUndeclaredWrites } from './task-process.js'
import { expandGroupUpstream } from './upstream.js'

/** What the re-check found; read by the outcome. */
export interface KeyCheck {
  /** The key no longer describes the bytes on disk (`TaskOutcome.cache.unkeyed`). */
  unkeyed: boolean
  /** The input found moved under the command (`TaskOutcome.cache.driftedInput`). */
  drifted?: string | null
  /** `inputs.stability.severity: 'error'`: the moved input that fails the task. */
  movedFails?: string
  /** The other command that may have put a moved input back. */
  rewroteBy?: string | undefined
  /** The moved input is a file only where an executor ran the task, absent here. */
  onlyThere?: boolean
  /** The moved input was so before the command started (`ExecuteResult.changedBefore`): it fails nothing. */
  before?: boolean
  /** What its inputs were judged by, made since the command ended. */
  looks?: FileLooks | undefined
}

/**
 * A claimed file every key here folded through its claimant has moved (a
 * task rewrote the lockfile), said once per run.
 */
export function fingerprintMoved(args: ExecuteArgs): boolean {
  if (args.run.fingerprintWatch?.moved() === undefined) return false
  args.run.fingerprintWatch.say(args.log)
  return true
}

/** The files an executor says changed where it ran the command, those the command may have read changing first. */
function changedThere(result: ExecuteResult): {
  during: readonly string[]
  before: readonly string[]
} {
  const before = result.changedBefore ?? []
  if (before.length === 0) return { during: result.changed ?? [], before }
  const was = new Set(before)
  return { during: (result.changed ?? []).filter((f) => !was.has(f)), before }
}

/**
 * The input that no longer holds what the key folded, or one the key did
 * not fold that is there now: `null` when the key re-derived just before
 * the command already differed (the file unnamed), undefined when none
 * moved.
 */
export async function movedSinceKey(
  m: MissRun,
  result: ExecuteResult,
  check: KeyCheck,
): Promise<string | null | undefined> {
  const { args, hash } = m
  const { node } = args
  const { described, keyed, commandFrom } = m.inputs
  if (described!.hash !== hash) return null
  if (m.addedBefore !== undefined) return m.addedBefore
  // Changed where an executor ran it: this disk never shows it.
  const there = changedThere(result)
  for (const files of [there.during, there.before]) {
    if (files.length === 0) continue
    check.before = files === there.before
    const changed = new Set(files.map((f) => path.join(args.run.workspaceRoot, f)))
    const fact = keyed(described!.facts).find(
      (f) =>
        changed.has(f.path) ||
        // Behind a link: the key folds the file, and names the link.
        (f.behindCtimes !== undefined && [...f.behindCtimes.keys()].some((b) => changed.has(b))),
    )
    if (fact !== undefined) return fact.path
    // One the key never folded, as this disk lacks it,
    // that the declaration matches: the command read it, and its entry
    // here was every later run's hit.
    const dir = relPosix(args.run.workspaceRoot, node.projectDir)
    for (const f of files) {
      const own = relPosix(node.projectDir, path.join(args.run.workspaceRoot, f))
      const projectRel = own.startsWith('../') ? null : own
      if (declaresInput(node.config, projectRel, f, false, true, dir)) {
        const abs = path.join(args.run.workspaceRoot, f)
        check.onlyThere = !existsSync(abs)
        return abs
      }
    }
  }
  check.before = false
  // Under `'mutable'`, a write during the command that left the key's bytes
  // is the task's own identical rewrite only if no other command that may
  // write the file ran between the describe and that write: one that did
  // may have changed it and put it back while this command read it.
  const ownRewrite = (file: string, ctimeMs: number): boolean => {
    check.rewroteBy = args.run.commandWindows?.writerDuring(
      node.id,
      file,
      described!.describedAt,
      ctimeMs + racyWindowMs(ctimeMs, 0),
    )
    return check.rewroteBy === undefined
  }
  return (
    (await movedInput(
      keyed(described!.facts),
      args.run.cache,
      commandFrom,
      m.policy.stability.strategy === 'mutable' ? ownRewrite : undefined,
      ownRewrite,
      args.run.workspaceRoot,
      (check.looks = args.run.keyedTasks?.saveLooks(node.id)),
    )) ?? addedInputOf(m, described!)
  )
}

/** An input file of `m`'s task, on this disk now, that `described` did not key. */
export function addedInputOf(m: MissRun, described: Described, quick = false): string | undefined {
  const { keyedTasks } = m.args.run
  // No look at the run's end asks for one that saves nothing and fails on nothing.
  const looked = m.policy.save || m.policy.stability.severity === 'error'
  if (keyedTasks === undefined || !looked) return described.added(quick)
  return keyedTasks.addedTo(m.args, described.added, quick)
}

/** The file this process's stdout or stderr writes to, asked once. */
let ownOutput: ((abs: string) => boolean) | undefined
const isOwnOutput = (): ((abs: string) => boolean) => (ownOutput ??= ownOutputFile())

/**
 * The way out when `file` is where vx's own output goes (`vx run build >
 * build.log`): vx wrote it, not a task, so it moves every run.
 */
function ownOutputHint(file: string, task = "the task's"): string | undefined {
  return isOwnOutput()(file)
    ? `; it is where vx's own output goes: git-ignore it, or write the log outside ${task} inputs`
    : undefined
}

/**
 * Does the key still describe the inputs the command ran over? It was taken
 * before the command, up front or before `describeTaskInputs`, and a save
 * files the outputs under it. A user's edit mid-run, or a task rewriting
 * its own input (a formatter), saved bytes built from one state under the
 * key of another: restore the old state and the next run replayed them as
 * up-to-date (turborepo#10111, #1146). The result stands; only the entry
 * is withheld, and the facts about the project go, since something wrote
 * there. A lockfile a task rewrote withholds it too: the key folded the
 * old one.
 */
export async function keyStillTrue(
  m: MissRun,
  result: ExecuteResult,
  check: KeyCheck,
): Promise<boolean> {
  const { args, hash, policy } = m
  const { node, log } = args
  const { described, keyed, commandFrom } = m.inputs
  const { stability, wsOutputs } = policy
  if (fingerprintMoved(args)) {
    check.unkeyed = true
    return false
  }
  // `'unchecked'` skips the check of the command's own window; a key the
  // re-derive before the command already disagreed with still withholds,
  // since it never described the bytes the command read. Unchecked, the
  // command may still have rewritten an input in place: a later reader
  // keyed after it (stable-keys.ts) must not read the project's run-start
  // facts.
  if (
    stability.strategy === 'unchecked' &&
    described!.hash === hash &&
    m.addedBefore === undefined
  ) {
    if (args.executor.capabilities?.remote !== true)
      forgetUndeclaredWrites(
        args.node,
        args.run.gitFilesCache,
        wsOutputs.length > 0
          ? 'outputs'
          : commandWriteReach(node, args.run.workspaceRoot, args.nestedProjectDirs),
      )
    return true
  }
  const endCheck = span('miss: recheck inputs')
  const moved = await movedSinceKey(m, result, check)
  endCheck()
  if (moved === undefined) return true
  const { rewroteBy } = check
  // Another command that may write the file ran beside this one: its write
  // reads as this task's own, and the way out is ordering, not outputs
  // (trpc: `typecheck` was told to declare package.json, which its sibling
  // `build` rewrote).
  // Those that ran as it was written, by its ctime: one that had ended wrote none of it.
  const beside =
    rewroteBy !== undefined
      ? [rewroteBy]
      : moved === null
        ? []
        : (
            args.run.commandWindows?.writersDuring(
              moved,
              Math.max(described!.describedAt, (lstatOrAbsent(moved)?.ctimeMs ?? -Infinity) - 1),
              writtenBy(moved),
            ) ?? []
          ).filter((id) => id !== node.id)
  const alongside = beside.length === 0 ? undefined : firstThree(beside)
  // Only its ctime moved: a chmod or chown.
  // It is still withheld: an edit undone with its mtime put back reads the
  // same. Not said of a change an executor reported from where it ran.
  const fact =
    moved === null || rewroteBy !== undefined || (result.changed?.length ?? 0) > 0
      ? undefined
      : keyed(described!.facts).find((f) => f.path === moved)
  const ctimeOnly = fact !== undefined && (await onlyCtimeMoved(fact, commandFrom, args.run.cache))
  // Nothing is saved, so the rest may cost a look: named one a run, a build
  // that rewrites forty of its inputs took forty builds to tell them all.
  const others =
    fact === undefined || ctimeOnly
      ? []
      : await movedWith(
          fact,
          keyed(described!.facts),
          args.run.cache,
          commandFrom,
          stability.strategy === 'mutable',
        )
  // The key already differed before the command, and keeps no facts to tell
  // which file: those written since the run began name it.
  const early =
    moved === null
      ? keyed(described!.facts)
          .map((f) => f.path)
          .filter((f) => {
            const at = lstatOrAbsent(f)?.ctimeMs
            return at !== undefined && at >= onSourceDisk(args.run.runStartedAtMs)
          })
      : []
  const name =
    moved === null && early.length === 0
      ? 'its inputs'
      : firstThree(
          (moved === null ? early : [moved, ...others]).map(
            (f) => `\`${printable(relPosix(args.run.workspaceRoot, f))}\``,
          ),
        )
  // Nothing in it is new: a file came there and went (`KeyedTasks.cameAndWent`).
  const folder =
    moved !== null && keyed(described!.facts).some((f) => f.path.startsWith(`${moved}/`))
  // A worker's untracked file was never in the key: "changed after its key
  // was taken" sent the user looking for a file this checkout never had.
  const what = check.onlyThere
    ? `${name} is in the checkout where it ran, but not in this one`
    : ctimeOnly
      ? `${name}'s ctime moved while the task ran, but not its bytes or mtime (a chmod or chown)`
      : (folder
          ? `a file came and went in ${name} after its key was taken`
          : `${name} changed after its key was taken`) +
        (alongside === undefined ? '' : ` while ${alongside} ran`)
  // A task that regenerates its own input (TanStack Router's committed
  // `routeTree.gen.ts`, rewritten to the same bytes by every build) is never
  // saved. A file the key read may instead be one the task rewrites in place
  // (a formatter's temp + rename), whose sources cannot be its outputs: vx
  // deletes outputs before the command. Its way out is judging the write by
  // its bytes. Neither is said of a file this disk lacks: one the task
  // deleted, or one only where an executor ran it.
  const read =
    moved !== null &&
    keyed(described!.facts).some((f) => f.path === moved && f.digest !== ABSENT_INPUT)
  // One that appeared is not an output to declare: vx deletes an
  // uncommitted output before each run, so a snapshot vitest writes on its
  // first run was written anew every run and a changed value passed. A file
  // the task checks against is committed; a generated one leaves the inputs
  // before it joins the outputs.
  const appeared = (rel: string): string => {
    const own = relPosix(node.projectDir, rel)
    const [field, at] = own.startsWith('../')
      ? ['inputs.workspaceFiles', relPosix(args.run.workspaceRoot, rel)]
      : ['inputs.files', own]
    return (
      '; it appeared during the run: if the task checks against it (a test snapshot), ' +
      `commit it; if the task generates it, exclude it from ${field} ` +
      `('!${printable(taskGlobOf(at)).replace(/[\\']/g, '\\$&')}') and declare it in outputs`
    )
  }
  // A formatter: what it rewrites is its own once it declares it.
  const rewrites = (files: readonly string[]): string => {
    const own = files.map((f) => relPosix(node.projectDir, f))
    const inside = own.every((f) => !f.startsWith('../'))
    const at = inside ? own : files.map((f) => relPosix(args.run.workspaceRoot, f))
    const globs: string[] = []
    for (const f of at.toSorted()) {
      const glob = f.includes('/') ? `${taskGlobOf(path.posix.dirname(f))}/**` : taskGlobOf(f)
      if (!globs.some((g) => g === glob || (g.endsWith('/**') && glob.startsWith(g.slice(0, -2)))))
        globs.push(glob)
    }
    return (
      `; if the task rewrites ${files.length > 1 ? 'them' : 'it'} (a formatter), declare that: ` +
      `outputs: { ${inside ? 'files' : 'files: [], workspaceFiles'}: [` +
      `${globs
        .slice(0, 3)
        .map((g) => `'${printable(g).replace(/[\\']/g, '\\$&')}'`)
        .join(', ')}], clean: false }`
    )
  }
  // A sandboxed task none of whose write grants reach the file could not
  // have written it: the outputs and 'mutable' advice read as if it had.
  const sandboxWrites = m.sandbox.writes
  const notTheTask =
    moved !== null &&
    sandboxWrites !== undefined &&
    !sandboxWrites.some((w) => mayWrite(toRealPath(moved), w))
  const fails = stability.severity === 'error' && check.before !== true
  // Under watch the edit starts the next cycle, which runs on it: said
  // first, or the way out read as the fix for the user's own edit.
  const hint =
    (args.run.watch === true && rewroteBy === undefined ? '; the next cycle runs on it' : '') +
    (ctimeOnly
      ? "; if the task does it, set inputs.stability: { strategy: 'mutable' }"
      : early.length > 0
        ? "; if a task it depends on writes it, declare it in that task's outputs"
        : moved === null || folder || !existsSync(moved)
          ? ''
          : ownOutputHint(moved) !== undefined
            ? ownOutputHint(moved)!
            : alongside !== undefined
              ? (read ? '' : appeared(moved)) +
                `; vx cannot tell ${alongside}'s writes from this task's: ` +
                (beside.every((id) => args.run.persistentRegistry?.has(id) === true)
                  ? `keep ${beside.length === 1 ? 'that server' : 'those servers'} from writing it`
                  : `make one depend on the other${beside.length === 1 ? '' : 's'} so they never run together`)
              : notTheTask
                ? '; the sandbox let the task write none of it, so another process changed it during the run (an editor, a checkout)' +
                  (args.run.watch === true ? '' : '; the next run runs on it')
                : !read
                  ? appeared(moved)
                  : isLink(moved)
                    ? // What a link reaches moved, not the link: "declare it in
                      // outputs" named the link, which the task never wrote.
                      '; it is a link, and what lies behind it changed: declare that in the outputs of the task that writes there, and depend on that task'
                    : policy.cacheable
                      ? `; if the task generates ${others.length > 0 ? 'them, declare them' : 'it, declare it'} in outputs` +
                        (stability.strategy !== 'mutable'
                          ? `; if it rewrites ${others.length > 0 ? 'them' : 'it'} in place, set inputs.stability: { strategy: 'mutable' }`
                          : '') +
                        // A formatter's first pass: new bytes are no `'mutable'` rewrite.
                        (fails
                          ? stability.strategy === 'mutable'
                            ? "; if it rewrites it in place, set inputs.stability: { severity: 'warn' }"
                            : ", or { severity: 'warn' } where the bytes change"
                          : '')
                      : rewrites([moved, ...others]))
  if (fails) {
    warnOf(log)(
      `[vx] ${node.id}: ${what} — ` +
        (policy.cacheable ? 'the result is not saved, and ' : '') +
        `inputs.stability.severity is 'error', so the task fails${hint}`,
    )
    const named = moved ?? early[0]
    check.movedFails = named === undefined ? '' : printable(relPosix(args.run.workspaceRoot, named))
  } else {
    warnOf(log)(
      `[vx] ${node.id}: ${what} — ` +
        (ctimeOnly
          ? 'vx cannot tell that from an edit undone, so the result stands but is not saved'
          : 'the result stands, but is not saved under a key that no longer describes it') +
        hint,
    )
  }
  forgetUndeclaredWrites(
    args.node,
    args.run.gitFilesCache,
    wsOutputs.length > 0 ? 'outputs' : 'project',
  )
  check.unkeyed = true
  check.drifted = moved
  await backdateKeptOutputs(m)
  return false
}

/**
 * An uncached task under `inputs.stability.severity: 'error'`: an input
 * written while its command ran fails it, as it fails a cached task (its
 * strategy judging the write the same way). It saves nothing, so a
 * `'warn'` says nothing here; the cached tasks after it judge it
 * (`upstreamInputsHeld`). `facts` were described before the command, at
 * `commandFrom` on the file system's clock.
 */
export async function uncachedInputHeld(
  m: MissRun,
  result: ExecuteResult,
  facts: Described | undefined,
  commandFrom: number,
  check: KeyCheck,
): Promise<void> {
  const { args } = m
  const { node } = args
  // Run on another machine: this disk never shows its writes, only what its
  // executor reported it changed there (`movedSinceKey` reads the same).
  if (args.executor.capabilities?.remote === true) {
    const dir = relPosix(args.run.workspaceRoot, node.projectDir)
    const changed = changedThere(result).during.find((f) => {
      const own = relPosix(node.projectDir, path.join(args.run.workspaceRoot, f))
      return declaresInput(node.config, own.startsWith('../') ? null : own, f, false, true, dir)
    })
    if (changed === undefined) return
    const there = existsSync(path.join(args.run.workspaceRoot, changed))
      ? 'changed while the task ran'
      : 'is in the checkout where it ran, but not in this one'
    warnOf(args.log)(
      `[vx] ${node.id}: \`${printable(changed)}\` ${there}, ` +
        "and inputs.stability.severity is 'error', so the task fails",
    )
    check.movedFails = printable(changed)
    check.unkeyed = true
    return
  }
  // The describe before the command already disagreed with the key, or
  // failed: the command never ran over the bytes the key names.
  if (facts === undefined) {
    warnOf(args.log)(
      `[vx] ${node.id}: its inputs changed after its key was taken, ` +
        "and inputs.stability.severity is 'error', so the task fails",
    )
    check.movedFails = ''
    check.unkeyed = true
    await backdateKeptOutputs(m)
    return
  }
  // Judged as a cached miss's re-check judges it, the hints included: the
  // description before the command stands in for the miss's.
  await keyStillTrue(
    { ...m, inputs: { ...m.inputs, described: facts, commandFrom } },
    result,
    check,
  )
}

/**
 * Under `outputs.clean: false` the next run starts from what this one left,
 * built from bytes an edit has since replaced yet newer than the edit: a
 * tool judging by mtime (`tsc -b`, make) found itself up to date, passed,
 * and the old bytes were saved under the edit's key. Dated back to just
 * before the run began, they are older than any edit made while it ran.
 * An uncached task's outputs are cleaned as a cached task's are; one that
 * keeps them (`outputs.clean: false`) is dated, or its next run passed
 * over the old bytes and a cached dependant saved them under the edit's key.
 */
async function backdateKeptOutputs(m: MissRun): Promise<void> {
  const { policy } = m
  if (!policy.keepOutputs && (policy.cacheable || policy.cleans)) return
  await backdateOutputs(m.args, m.policy.outputs, m.policy.wsOutputs)
}

/**
 * A run that saves nothing (no save planned, a failure, a kill, an earlier
 * check, an uncached task) may never have re-checked its key, so its kept
 * outputs are dated back whether or not an input moved: laid here from another
 * machine, they are dated as they landed.
 */
export async function backdateUnsaved(m: MissRun): Promise<void> {
  const { policy } = m
  if (policy.unkeyedUpstream !== undefined || !policy.remoteOnly) await backdateKeptOutputs(m)
}

/**
 * Of `files`, outputs of `args`'s task, the sources it rewrites in place (a
 * formatter): its own inputs name them and git ignores none. A person's work,
 * committed yet or not: vx clears, sets aside and dates back none of them.
 */
export async function ownSources(
  args: ExecuteArgs,
  files: readonly string[],
): Promise<ReadonlySet<string>> {
  const { node, run } = args
  const { inputs } = node.config
  if (node.config.cache === true || inputs === undefined || !keepsOutputs(node, run.cleanOutputs))
    return new Set()
  const own = outputMatcher(inputs.files)
  const root = outputMatcher(inputs.workspaceFiles ?? [])
  const rels = new Map<string, string>()
  for (const f of files) {
    const rel = relPosix(run.workspaceRoot, f)
    if (own(relPosix(node.projectDir, f)) || root(rel)) rels.set(f, rel)
  }
  const ignored = await checkIgnore(run.workspaceRoot, [...rels.values()])
  return new Set([...rels].flatMap(([f, rel]) => (ignored?.has(rel) === true ? [] : [f])))
}

/** The files under `args`'s outputs but `ownSources`; undefined where none can say. */
export async function outputsListed(
  args: ExecuteArgs,
  outputs: readonly string[],
  wsOutputs: readonly string[],
): Promise<string[] | undefined> {
  const { node } = args
  const inputs = {
    projectDir: node.projectDir,
    workspaceRoot: args.run.workspaceRoot,
    declared: node.config.inputs,
  }
  try {
    const files = [
      ...(outputs.length === 0
        ? []
        : await resolveOutputs({
            projectDir: node.projectDir,
            outputs,
            nestedProjectDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
            inputs,
          })),
      ...(wsOutputs.length === 0
        ? []
        : await resolveWorkspaceOutputs({
            workspaceRoot: args.run.workspaceRoot,
            outputs: wsOutputs,
            inputs,
          })),
    ]
    const sources = await ownSources(args, files)
    return sources.size === 0 ? files : files.filter((f) => !sources.has(f))
  } catch {
    return undefined
  }
}

/** The outputs of `args`'s task written since `sinceMs`; undefined where none can say, or one was removed or is `held`. */
export async function outputsWrittenSince(
  args: ExecuteArgs,
  outputs: readonly string[],
  wsOutputs: readonly string[],
  sinceMs: number,
  held: (abs: string) => boolean,
  asLeft: (folder: string, ctimeMs: number) => boolean,
): Promise<string[] | undefined> {
  const files = await outputsListed(args, outputs, wsOutputs)
  if (files === undefined || files.some(held)) return undefined
  // A disk that keeps whole seconds dates it before.
  const since = (at: number): boolean =>
    at >= (at % 1000 === 0 ? Math.floor(sinceMs / 1000) * 1000 : sinceMs)
  const written = files.filter((f) => since(lstatOrAbsent(f)?.ctimeMs ?? 0))
  // A folder that moved with nothing new in it lost a file.
  const folders = foldersOf(args, files)
  const grew = new Set(
    [...written, ...folders]
      .filter((f) => since(lstatOrAbsent(f)?.birthtimeMs ?? 0))
      .map((f) => path.dirname(f)),
  )
  const shared = sharedWith(args, files, folders)
  const lost = [...folders].some((d) => {
    const at = lstatOrAbsent(d)?.ctimeMs ?? 0
    return since(at) && !grew.has(d) && !asLeft(d, at) && !shared(d)
  })
  return lost ? undefined : written
}

/** Whether another task writes into a folder of `files`, or left files there: that it moved tells nothing of them. */
function sharedWith(
  { node, run }: ExecuteArgs,
  files: readonly string[],
  folders: ReadonlySet<string>,
): (folder: string) => boolean {
  const own = new Set([...files, ...folders])
  return (d) => {
    if (run.othersWriteInto?.(d, node.id) === true) return true
    try {
      return readdirSync(d).some((n) => !own.has(path.join(d, n)))
    } catch {
      return false
    }
  }
}

/** The folders `files` lie in, below the project's and the workspace's. */
function foldersOf({ node, run }: ExecuteArgs, files: readonly string[]): ReadonlySet<string> {
  const tops = [node.projectDir, run.workspaceRoot]
  const folders = new Set<string>()
  for (const f of files)
    for (let d = path.dirname(f); !tops.includes(d) && !folders.has(d); d = path.dirname(d))
      folders.add(d)
  return folders
}

/** Whether an output of `args`'s task was written or removed after `sinceMs`, or none can say. */
export async function outputsMovedSince(
  args: ExecuteArgs,
  outputs: readonly string[],
  wsOutputs: readonly string[],
  sinceMs: number,
): Promise<boolean> {
  const files = await outputsListed(args, outputs, wsOutputs)
  if (files === undefined || files.length === 0) return true
  // One removed moves the change time of its folder.
  const folders = foldersOf(args, files)
  const shared = sharedWith(args, files, folders)
  const at = [...files, ...[...folders].filter((d) => !shared(d))]
  // On a disk that keeps whole seconds, one of that very second may be later.
  const before = (ctimeMs: number): boolean =>
    ctimeMs < sinceMs || (ctimeMs === sinceMs && ctimeMs % 1000 !== 0)
  return !at.every((f) => before(lstatOrAbsent(f)?.ctimeMs ?? Infinity))
}

/**
 * Dates `args`'s task's outputs newer than the run's start back to just
 * before it (see `backdateKeptOutputs`): a hit restored after an input moved
 * is dated now, newer than the edit, the same trap. An older file keeps its
 * date. Dating never changes an outcome: an output it cannot list is left.
 */
export async function backdateOutputs(
  args: ExecuteArgs,
  outputs: readonly string[],
  wsOutputs: readonly string[],
  /** A killed run's note (kept-notes.ts): when it began, in place of this run's start. */
  sinceMs?: number,
): Promise<void> {
  const { node } = args
  const files = await outputsListed(args, outputs, wsOutputs)
  // A refused output (a link out of the project) is the save's to say;
  // a failed or killed run reports its own outcome.
  if (files === undefined) return
  // Just before the run, never further: a make-style dependant keeping its
  // own outputs would take a date before its last build as older and skip
  // (a watch cycle starts soon after the last).
  // On the wall clock: the monotonic one stands still while a laptop sleeps,
  // and the date it gave was after an edit made mid-run.
  const startedMs = (sinceMs ?? onSourceDisk(args.run.runStartedAtMs)) - 1
  const at = new Date(startedMs)
  // Back, never forward: a file the command left alone (it failed first) is
  // older than an edit made before the run, and dated later it read as
  // built from it.
  // vx's own write, after the command's window closed: with no window of its
  // own, `vx watch` took a committed output's new date for a person's edit.
  const closeWindow =
    args.run.commandWindows?.open(
      node.id,
      node.projectDir,
      wsOutputs.length > 0 ? 'workspace' : 'project',
    ) ?? (() => {})
  try {
    await Promise.all(
      files.map(async (f) => {
        const st = await lstat(f).catch(() => undefined)
        if (st === undefined || st.mtimeMs <= startedMs) return
        await lutimes(f, at, at).catch(() => {})
      }),
    )
  } finally {
    closeWindow()
  }
}

/** Whether write grant `grant` (absolute) may reach `abs`: a glob by its whole directory, to err toward "it could". */
function mayWrite(abs: string, grant: string): boolean {
  const at = wildcardAt(grant)
  return atOrUnder(abs, at === -1 ? grant : path.dirname(grant.slice(0, at + 1)))
}

/**
 * Whether a moved input kept the bytes and the mtime its key folded, so only
 * its ctime moved. Asked once, of the file a re-check named: the common
 * path pays nothing.
 */
async function onlyCtimeMoved(fact: InputFact, from: number, cache: CacheLayer): Promise<boolean> {
  if (fact.digest === ABSENT_INPUT || fact.behind !== undefined) return false
  let st
  try {
    st = lstatSync(fact.path)
  } catch {
    return false
  }
  if (st.ctimeMs < from - stampGrainMs(st.ctimeMs)) return false
  if (st.mtimeMs >= from - stampGrainMs(st.mtimeMs)) return false
  return (await cache.memo.hashFile(fact.path).catch(() => undefined)) === fact.digest
}

/**
 * A hit's output rows, read from the index once a run: every save built on
 * the same hits asked for them again. A task that saves in this process has
 * stamped rows and never gets here.
 */
const rowsRead = new WeakMap<object, Map<string, readonly OutputFileRow[]>>()

function readRows(
  run: object,
  memo: MissRun['args']['run']['cache']['memo'],
  deps: readonly TaskOutcome[],
): ReadonlyMap<string, readonly OutputFileRow[]> {
  let kept = rowsRead.get(run)
  if (kept === undefined) rowsRead.set(run, (kept = new Map()))
  const asked = deps.flatMap((d) => (kept.has(d.hash!) ? [] : [d.hash!]))
  if (asked.length > 0) {
    const read = memo.loadOutputFilesBatch(asked)
    for (const hash of asked) kept.set(hash, read.get(hash) ?? [])
  }
  return kept
}

/**
 * Did each dependency's outputs stay as its task left them while this one
 * ran? The key folds a dependency's input key, never its bytes: a checkout
 * or stash that put a dependency's committed output back mid-run, or a
 * sibling task or another process that rewrote an ignored one, let this
 * task build from bytes no key names, and the save filed them under one
 * that does, so every later hit replayed them under a green run. Held to
 * the stamps the dependency's own save or restore left; one with none
 * stamped here (it ran elsewhere) is not checked. On every miss's save of a
 * small run (`leftToOneLook`), so
 * kept to an lstat per stamped file: rows stamped in this process come from
 * memory, and no directory, link or span is asked.
 */
export async function upstreamOutputsHeld(
  m: MissRun,
  result: ExecuteResult,
  check: KeyCheck,
): Promise<boolean> {
  const { args } = m
  const { stability } = m.policy
  const fails = stability.severity === 'error' && stability.strategy !== 'unchecked'
  const said = (failed: boolean): string =>
    failed
      ? (m.policy.cacheable ? 'the result is not saved, and ' : '') +
        "inputs.stability.severity is 'error', so the task fails"
      : m.policy.cacheable
        ? 'the result stands, but is not saved under a key that names the bytes it was built from'
        : 'the result stands, but nothing built on it is saved'
  // Run on another machine: only its executor sees what changed there
  // (`ExecuteResult.changed`).
  if (args.executor.capabilities?.remote === true) {
    const root = args.run.workspaceRoot
    const there = changedThere(result)
    const during = args.run.keyedTasks?.declaredUnder(args.node, there.during, root)
    const under = during ?? args.run.keyedTasks?.declaredUnder(args.node, there.before, root)
    if (under !== undefined) {
      const file = printable(under.file)
      const failed = fails && under.output && during !== undefined
      if (failed) check.movedFails = file
      warnOf(args.log)(
        `[vx] ${args.node.id}: \`${file}\`, ${under.output ? 'an output' : 'an input'} of ${under.task}, changed where it ran — ${said(failed)}`,
      )
      check.unkeyed = true
      return false
    }
  }
  if (leftToOneLook(m)) {
    args.run.keyedTasks!.outputsLeft.add(args.node.id)
    return true
  }
  // An uncached step (0) may be there to add the file, as it does on every run.
  const deps = passedDeps(args)
  for (const by of deps) {
    const settled = args.run.cache.memo.settleYoung?.(
      by.hash!,
      by.node.projectDir,
      args.run.workspaceRoot,
    )
    if (settled !== undefined) await settled
  }
  const found = movedUpstreamOutput(args, m.inputs.commandFrom || undefined, deps)
  if (found === undefined) return true
  const { node } = args
  const { by, moved } = found
  const rel = printable(relPosix(args.run.workspaceRoot, moved.file))
  if (fails) check.movedFails = rel
  warnOf(args.log)(
    `[vx] ${node.id}: ` +
      (moved.ctimeOnly
        ? `the ctime of \`${rel}\`, an output of ${by.node.id}, moved while it ran, but not its size or mtime (a chmod or chown) — `
        : `an output of ${by.node.id} changed while it ran (the task itself, a checkout, a stash, another process): \`${rel}\` — `) +
      said(fails),
  )
  forgetUndeclaredWrites(args.node, args.run.gitFilesCache, 'workspace')
  // Its bytes are not the ones its key names: a dependant folding that key
  // saved them under it, and hit them after this one ran again.
  check.unkeyed = true
  await backdateKeptOutputs(m)
  return false
}

/** How many files a run looks at before its saves, before it leaves the rest to one look for all. */
const OUTPUT_LOOKS = 20_000
const outputLooks = new WeakMap<KeyedTasks, number>()

/**
 * Whether the outputs under this save are looked at once for every save, soon
 * after it and at the run's end (`KeyedTasks.unmoved`, `sweepOutputs`): an
 * entry over one that moved is dropped there, and until then only this run
 * takes it. 1,000 builds behind 1,000 packages looked at 20 million files.
 * A small run looks before each save, and says so at the task. `clean: false`
 * always does: what it kept is dated back at once.
 */
function leftToOneLook(m: MissRun): boolean {
  const { args, policy } = m
  const { keyedTasks, cache } = args.run
  if (!policy.save || policy.deferred || policy.keepOutputs) return false
  if (keyedTasks === undefined || cache.discard === undefined) return false
  return (outputLooks.get(keyedTasks) ?? 0) > OUTPUT_LOOKS
}

/**
 * The files (real paths) the entries of the tasks below this one hold: in a
 * folder two tasks fill, which one made a file only its entry says. One that
 * saved none is left out.
 */
export function upstreamMade(args: ExecuteArgs): ReadonlySet<string> {
  const { memo } = args.run.cache
  const out = new Set<string>()
  const root = toRealPath(args.run.workspaceRoot)
  const add = (by: TaskOutcome, rows: readonly OutputFileRow[]): void => {
    const dir = toRealPath(by.node.projectDir)
    for (const r of rows) out.add(outputPath(r, dir, root))
  }
  const unread: TaskOutcome[] = []
  for (const by of args.run.closure?.of(args.upstream) ?? expandGroupUpstream(args.upstream)) {
    if (!isPassStatus(by.status) || by.hash === undefined) continue
    // Its entry holds what others left there too.
    if (keepsOutputs(by.node, args.run.cleanOutputs)) continue
    const rows = memo.stampedRowsOf?.(by.hash)
    if (rows !== undefined) add(by, rows)
    else if (by.status !== 'success' || by.cache?.saved === true) unread.push(by)
  }
  if (unread.length > 0) {
    const read = readRows(args.run, memo, unread)
    for (const by of unread) add(by, read.get(by.hash!) ?? [])
  }
  return out
}

/**
 * The first dependency's output here that is not as its task left it, or, once
 * the command ran, a file added to one since `from`, when it started.
 */
export function movedUpstreamOutput(
  args: ExecuteArgs,
  from?: number,
  deps = passedDeps(args),
): { by: TaskOutcome; moved: MovedOutput } | undefined {
  // Its workers read each other's outputs, never this disk's.
  if (args.executor.capabilities?.dependencyOutputs === true) return undefined
  if (deps.length === 0) return undefined
  const { memo } = args.run.cache
  const { node } = args
  const root = args.run.workspaceRoot
  const { keyedTasks } = args.run
  const folders = new FolderOnce(root)
  const movedOf = (
    by: TaskOutcome,
    rows: readonly OutputFileRow[],
  ): { by: TaskOutcome; moved: MovedOutput } | undefined => {
    if (keyedTasks !== undefined)
      outputLooks.set(keyedTasks, (outputLooks.get(keyedTasks) ?? 0) + rows.length)
    let moved = outputMoved(rows, by.node.projectDir, root, node)
    if (moved === undefined && from !== undefined) {
      for (const { file } of swappedSince(
        rows,
        by.node,
        root,
        from,
        folders,
        claimsOf(node, root),
      )) {
        moved = { file, ctimeOnly: false }
        break
      }
    }
    // Its own command may be there to add the file, and no sandbox tells.
    if (moved === undefined && from !== undefined && !writesAnywhere(node)) {
      const claims = claimsOf(node, root)
      const nested = () => args.run.outputDirsWalledIn?.(by.node.projectDir) ?? []
      if (keyedTasks !== undefined)
        outputLooks.set(
          keyedTasks,
          outputLooks.get(keyedTasks)! + outputFolders(rows, by.node, root).size,
        )
      const since = {
        root,
        clean: args.run.cleanOutputs,
        from,
        nested,
        folders,
      }
      let added: ((file: string, at: number) => boolean) | undefined
      for (const { file, at } of outputsAdded(rows, by.node, since)) {
        if (claims?.(file) === true) continue
        added ??= keyedTasks?.mayHaveAdded(args.run, by.node)
        if (added?.(file, at) !== true) {
          moved = { file, ctimeOnly: false }
          break
        }
      }
    }
    return moved === undefined ? undefined : { by, moved }
  }
  const unread: TaskOutcome[] = []
  for (const by of deps) {
    const rows = memo.stampedRowsOf?.(by.hash!)
    // One that ran here and saved nothing (`--no-cache`) left no stamp: the
    // index's are an earlier run's, and its new files read as changed.
    if (rows === undefined) {
      if (by.status !== 'success' || by.cache?.saved === true) unread.push(by)
      continue
    }
    const found = movedOf(by, rows)
    if (found !== undefined) return found
  }
  if (unread.length === 0) return undefined
  const read = readRows(args.run, memo, unread)
  for (const by of unread) {
    const found = movedOf(by, read.get(by.hash!) ?? [])
    if (found !== undefined) return found
  }
  return undefined
}

// Not one whose outputs another task writes after it: no change there says anything.
export const passedDeps = (args: ExecuteArgs): readonly TaskOutcome[] =>
  expandGroupUpstream(args.upstream).filter(
    (o) => isPassStatus(o.status) && o.hash !== undefined && o.node.sharesOutputs === undefined,
  )

/** A dependency's output that is not as its task left it. */
interface MovedOutput {
  readonly file: string
  /** Size, mtime and inode are as stamped: a link to it was made, or its mode or owner changed. */
  readonly ctimeOnly: boolean
}

/**
 * The first file of `rows` (a dependency's, under `projectDir`) that is not
 * the one its stamp names: another size, mtime, inode or ctime, gone, or never
 * stamped. A file `node` declares as its own output is its own to rewrite
 * (an emitter over its build's `dist`), saved with its entry.
 */
function outputMoved(
  rows: readonly OutputFileRow[],
  projectDir: string,
  root: string,
  node: TaskNode,
): MovedOutput | undefined {
  if (rows.length === 0) return undefined
  const claims = claimsOf(node, root)
  const near = claims !== undefined && atOrUnder(projectDir, node.projectDir)
  for (const r of rows) {
    if (r.path.endsWith('/')) continue
    const abs = outputPath(r, projectDir, root)
    if ((near || r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)) && claims?.(abs) === true) continue
    if (r.mode !== LINK_MODE && r.ino === undefined) return { file: abs, ctimeOnly: false }
    const s = r.mode === LINK_MODE ? undefined : lstatOrAbsent(abs)
    if (outputHeld(r, abs, s, rows)) continue
    return {
      file: abs,
      ctimeOnly:
        s !== undefined &&
        Math.floor(s.ctimeMs) !== r.ctimeMs &&
        outputHeld({ ...r, ctimeMs: Math.floor(s.ctimeMs) }, abs, s, rows),
    }
  }
  return undefined
}

/**
 * Each output that was away since `from` and is back: a folder moved out and in
 * again keeps every time of the files in it, a link turned and turned back its
 * target. `claims`: what the reader writes itself.
 */
export function* swappedSince(
  rows: readonly OutputFileRow[],
  by: TaskNode,
  root: string,
  from: number,
  folders: FolderOnce,
  claims?: (abs: string) => boolean,
): Iterable<{ file: string; at: number }> {
  if (rows.length === 0) return
  for (const file of outputFolders(rows, by, root).keys()) {
    const at = folders.movedMs(file)
    if (at > from && claims?.(`${file}/x`) !== true) yield { file, at }
  }
  for (const r of rows) {
    if (r.mode !== LINK_MODE) continue
    const file = outputPath(r, by.projectDir, root)
    const at = statOf(file)?.ctimeMs ?? 0
    // A save under way while a dependant runs lays an absolute link again.
    if (at > from && at !== linkRelaidMs(file) && claims?.(file) !== true) yield { file, at }
  }
}

/**
 * When the task that left `rows` was done with them, for `swappedSince`: its
 * end by this process's clock, or, where that lies before a file it wrote (a
 * disk whose clock is ahead, outputs laid after it ended), what they say.
 */
export function doneAt(rows: readonly OutputFileRow[], endMs: number): number {
  return Math.max(endMs + FS_CLOCK_TICK_MS, newestOf(rows) > endMs ? leftAt(rows) : 0)
}

/** The folders an entry's files lie in, and each its globs name (true: it holds none), by its rows. */
const outputFoldersOf = new WeakMap<readonly OutputFileRow[], ReadonlyMap<string, boolean>>()

function outputFolders(
  rows: readonly OutputFileRow[],
  by: TaskNode,
  root: string,
): ReadonlyMap<string, boolean> {
  let folders = outputFoldersOf.get(rows)
  if (folders !== undefined) return folders
  const { files = [], workspaceFiles = [] } = by.config.outputs ?? {}
  const under = (base: string, globs: readonly string[]): string[] =>
    splitNegations(globs).positive.map((g) => path.join(base, staticPrefix(g)))
  const tops = [...under(by.projectDir, files), ...under(root, workspaceFiles)]
  const seen = new Map<string, boolean>()
  let last = ''
  for (const r of rows) {
    const abs = outputPath(r, by.projectDir, root)
    let dir = r.path.endsWith('/') ? abs.slice(0, -1) : path.dirname(abs)
    // Rows lie folder by folder.
    if (dir === last) continue
    last = dir
    for (; !seen.has(dir) && tops.some((t) => atOrUnder(dir, t)); dir = path.dirname(dir))
      seen.set(dir, false)
  }
  // One it left empty, or did not make.
  for (const t of tops) if (!seen.has(t)) seen.set(t, true)
  outputFoldersOf.set(rows, (folders = seen))
  return folders
}

export interface AddedSince {
  readonly root: string
  /** The workspace's `outputs.clean`. */
  readonly clean: boolean | undefined
  readonly from: number
  /** `from` was read off this process's clock, not off the file system's. */
  readonly wall?: boolean
  /** Looks this check took already. */
  readonly folders?: FolderOnce
  /** The folders in its project where the task's outputs stop: other projects', other workspaces'. */
  readonly nested: () => readonly string[]
}

/**
 * Each file `by` declares that lies beside the ones its entry holds (`rows`)
 * and came there since `from`: something else put it there, and a dependant
 * that reads the whole folder read it. Only a folder that moved since is read.
 */
export function* outputsAdded(
  rows: readonly OutputFileRow[],
  by: TaskNode,
  since: AddedSince,
): Generator<{ file: string; at: number }> {
  // What lay there stays: its rows do not tell every file.
  if (rows.length === 0) return
  if (keepsOutputs(by, since.clean)) return
  const { root, from, wall } = since
  const moved = (ms: number): boolean =>
    (wall === true ? ms + racyWindowMs(ms, FS_CLOCK_TICK_MS) : ms) >= from
  const folders = outputFolders(rows, by, root)
  let held: Set<string> | undefined
  let takes: ReturnType<typeof outputTakes> | undefined
  /** `cameAt`: when `dir` was moved here with all in it, which keeps its times. */
  function* look(dir: string, cameAt?: number): Generator<{ file: string; at: number }> {
    held ??= new Set(rows.map((r) => outputPath(r, by.projectDir, root).replace(/\/$/, '')))
    takes ??= outputTakes(by, root, since.nested())
    for (const e of entriesOf(dir)) {
      const abs = `${dir}/${e.name}`
      if (held.has(abs) || folders.has(abs)) continue
      const folder = e.isDirectory()
      if (!takes(abs, folder)) continue
      const st = statOf(abs)
      if (st === undefined || (cameAt === undefined && !moved(st.ctimeMs))) continue
      if (folder) yield* look(abs, cameAt ?? (moved(st.mtimeMs) ? undefined : st.ctimeMs))
      else yield { file: abs, at: Math.max(st.ctimeMs, cameAt ?? 0) }
    }
  }
  for (const [dir, bare] of folders) {
    const st = since.folders === undefined ? statOf(dir) : since.folders.at(dir)
    if (st?.isDirectory() !== true) continue
    // The ctime: a copy that keeps folder times sets the mtime back.
    if (moved(st.ctimeMs)) yield* look(dir, bare && !moved(st.mtimeMs) ? st.ctimeMs : undefined)
  }
}

/** One look at each folder, for one check of many outputs. */
export class FolderOnce {
  private readonly stats = new Map<string, Stats | undefined>()
  private readonly moved: Map<string, number>

  /** The workspace itself is not looked at. */
  constructor(root: string) {
    this.moved = new Map([[root, 0]])
  }

  readonly at = (dir: string): Stats | undefined => {
    if (!this.stats.has(dir)) this.stats.set(dir, statOf(dir))
    return this.stats.get(dir)
  }

  movedMs(dir: string): number {
    return folderMovedMs(dir, this.moved, this.at)
  }
}

/** `lstatSync`, or undefined where it cannot be asked: a folder listed but closed to this user. */
function statOf(abs: string): Stats | undefined {
  try {
    return lstatSync(abs)
  } catch {
    return undefined
  }
}

function entriesOf(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Whether nothing keeps the command of `node` from writing in another task's folder. */
export const writesAnywhere = (node: TaskNode): boolean => node.config.exec?.sandbox === undefined

/** Whether a save of `node` takes the file at an absolute path, or may take one in the folder there. */
function outputTakes(
  node: TaskNode,
  root: string,
  nested: readonly string[],
): (abs: string, folder: boolean) => boolean {
  const { files = [], workspaceFiles = [] } = node.config.outputs ?? {}
  const one = (base: string, globs: readonly string[], scope: 'project' | 'workspace') => {
    const file = restorableOutput(globs, scope, base)
    const out = outputExcluded(globs, scope, base)
    return (abs: string, folder: boolean): boolean => {
      const rel = relPosix(base, abs)
      return folder ? !out(`${rel}/x`) : file(rel)
    }
  }
  const own = one(node.projectDir, files, 'project')
  const ws = one(root, workspaceFiles, 'workspace')
  return (abs, folder) =>
    (files.length > 0 &&
      atOrUnder(abs, node.projectDir) &&
      !nested.some((p) => atOrUnder(abs, p)) &&
      own(abs, folder)) ||
    (workspaceFiles.length > 0 && ws(abs, folder))
}

/** Where output row `r` of a task in `projectDir` lies. */
export function outputPath(r: OutputFileRow, projectDir: string, root: string): string {
  if (r.path.startsWith(WORKSPACE_OUTPUT_PREFIX))
    return path.join(root, r.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
  return projectDir.endsWith('/') ? projectDir + r.path : `${projectDir}/${r.path}`
}

const newestOf = (rows: readonly OutputFileRow[]): number =>
  rows.reduce((max, r) => Math.max(max, r.ctimeMs ?? 0), 0)

const leftAtOf = new WeakMap<readonly OutputFileRow[], number>()

/** When a task left the outputs `rows` stamp: the newest of them, and a second for the links and folders beside them. */
function leftAt(rows: readonly OutputFileRow[]): number {
  let at = leftAtOf.get(rows)
  if (at === undefined) {
    at = newestOf(rows) + 1000
    leftAtOf.set(rows, at)
  }
  return at
}

/** Whether the file at `abs`, found as `s`, is the one row `r` of `rows` names by its stamp. A link is read, not judged by `s`. */
export function outputHeld(
  r: StampedOutputRow,
  abs: string,
  s: Stats | undefined,
  rows: readonly OutputFileRow[],
): boolean {
  // A link's row holds its target's length and CRC-32: one repointed
  // (`ln -sfn`) while the dependant ran led it to other bytes.
  if (r.mode === LINK_MODE) return linkHeld(abs, r)
  if (
    s === undefined ||
    s.ino !== r.ino ||
    s.size !== r.size ||
    (((Math.floor(s.ctimeMs) !== r.ctimeMs &&
      (!nameMoved(s) || writtenMs(abs, s) > leftAt(rows))) ||
      Math.abs(s.mtimeMs - (r.stampMtimeMs ?? r.mtimeMs)) >= 1) &&
      !timesAlone(r, abs, s))
  )
    return false
  if (r.racyDigest !== undefined) {
    if (digestOrAbsent(abs, s.size) !== r.racyDigest) return false
    // Held, and its second is over: a later write moves the ctime, so the
    // stat answers from here on and no other dependant reads it again.
    if (s.ctimeMs < Date.now() - racyWindowMs(s.ctimeMs, 0)) delete r.racyDigest
  }
  return true
}

/** Whether only the times of `r`'s file moved, where they move by themselves (`timesMayMove`). */
function timesAlone(r: StampedOutputRow, abs: string, s: Stats): boolean {
  if (r.bytes === undefined || fileDigest(abs) !== r.bytes) return false
  // Read once: these times answer for the next dependant.
  r.ctimeMs = Math.floor(s.ctimeMs)
  r.stampMtimeMs = s.mtimeMs
  return true
}

/** Whether `abs` is still the link `r` names: its target's length and CRC-32. */
function linkHeld(abs: string, r: OutputFileRow): boolean {
  if (lstatOrAbsent(abs)?.isSymbolicLink() !== true) return false
  const to = linkTargetBytes(abs)
  return to !== undefined && to.byteLength === r.size && Bun.hash.crc32(to) === r.mtimeMs
}

/** Whether `s` is dated the whole second `r` was stamped in and hashed for (`racyDigest`). */
export const inStampedSecond = (r: StampedOutputRow, s: Stats | undefined): boolean =>
  r.racyDigest !== undefined && s !== undefined && Math.floor(s.ctimeMs) === r.ctimeMs

/** A row as `recordOutputStamps` leaves it: the mtime it stamped, beside the entry's. */
type StampedOutputRow = OutputFileRow & {
  stampMtimeMs?: number
  racyDigest?: number | bigint
  bytes?: string
}

const claimsByNode = new WeakMap<TaskNode, ((abs: string) => boolean) | undefined>()

/** Whether `node` declares an absolute path its output; undefined when it declares none. */
function claimsOf(node: TaskNode, workspaceRoot: string): ((abs: string) => boolean) | undefined {
  if (claimsByNode.has(node)) return claimsByNode.get(node)
  const own = node.config.outputs?.files ?? []
  const ws = node.config.outputs?.workspaceFiles ?? []
  let claims: ((abs: string) => boolean) | undefined
  if (own.length > 0 || ws.length > 0) {
    const ownOut = outputMatcher(own)
    const wsOut = outputMatcher(ws)
    claims = (abs) =>
      (atOrUnder(abs, node.projectDir) && ownOut(relPosix(node.projectDir, abs))) ||
      (ws.length > 0 && wsOut(relPosix(workspaceRoot, abs)))
  }
  claimsByNode.set(node, claims)
  return claims
}

/**
 * Did the inputs sent to another machine hold what the key folded? What ran
 * here is judged once for every save (`KeyedTasks.unmoved`, `sweep`).
 */
export async function upstreamInputsHeld(m: MissRun, check: KeyCheck): Promise<boolean> {
  const { args } = m
  if (args.executor.capabilities?.remote !== true) return true
  // A worker has the bytes the request named, whatever was written here since.
  const moved = await args.run.closure?.moved(args, m.inputs.inputs?.folded ?? [], true)
  if (moved === undefined) return true
  const rel = printable(relPosix(args.run.workspaceRoot, moved.file))
  const by = args.run.commandWindows?.writerDuring(
    moved.task,
    moved.file,
    moved.sinceMs,
    writtenBy(moved.file),
    args.node.id,
  )
  const fails = args.run.keyedTasks?.failsOverInput(args, m.startedMs, moved) === true
  if (fails) check.movedFails = rel
  warnOf(args.log)(
    `[vx] ${args.node.id}: \`${rel}\`, an input of ${moved.task}, changed after that task's key was taken` +
      (by === undefined ? '' : ` while ${by} ran`) +
      (fails
        ? " — the result is not saved, and inputs.stability.severity is 'error', so the task fails"
        : ' — the result stands, but is not saved under a key that names the bytes it was built from') +
      movedInputHint(moved, by),
  )
  forgetUndeclaredWrites(args.node, args.run.gitFilesCache, 'project')
  args.run.gitFilesCache?.forgetListingsOf(moved.file, writtenBy(moved.file))
  // Its key folds one that no longer describes its bytes: nothing built on it saves either.
  check.unkeyed = true
  check.drifted = moved.file
  await backdateKeptOutputs(m)
  return false
}

/** The way out for an input of a task below that moved, `by` a command of the run. */
export function movedInputHint({ task, file, ownWrite }: MovedInput, by?: string): string {
  const own = ownOutputHint(file, `${task}'s`)
  if (own !== undefined) return own
  if (by !== undefined)
    return `; if ${by} writes it, exclude it from ${task}'s inputs or move the write into a task ${task} depends on`
  return ownWrite
    ? `; if ${task} writes it itself, declare it in its outputs, or set its inputs.stability: { strategy: 'mutable' } when it rewrites the same bytes`
    : ''
}

/** The latest a change to `file` can have been made: its ctime, or now for one that is gone. */
export function writtenBy(file: string): number {
  const ctimeMs = lstatOrAbsent(file)?.ctimeMs
  return ctimeMs === undefined ? Date.now() : ctimeMs + racyWindowMs(ctimeMs, 0)
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}
