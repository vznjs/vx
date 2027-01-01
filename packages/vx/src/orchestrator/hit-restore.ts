// What a HIT leaves behind: the outputs of a confirmed cache entry
// materialised in the project — or proved already current and left alone —
// the exact changed paths marked so a same-project consumer need not
// re-spawn git, the stored stdout replayed, and the cache-hit outcome
// built. There is ONE restore path: `executeCachedTask` and the local
// short-circuit (a stable hit restored ahead of its deps) both come here,
// so the two cannot drift. Stale-hit-critical: a line moved here changes
// which bytes a green run replays. The mirror of miss-save.ts.

import { lstatSync, readdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import {
  type CacheEntry,
  type GitFilesCache,
  cleanOutputPaths,
  ArtifactVanishedError,
  committedFiles,
  inputsReadBelow,
  storedOids,
  resolveOutputTree,
  resolveWorkspaceOutputTree,
  sweepRestoreTemps,
  taskEntryHashes,
} from '../cache/index.js'
import {
  OUTPUT_DIRS_OVER_CAP,
  type OutputFileRow,
  WORKSPACE_OUTPUT_PREFIX,
  stampGrainMs,
  onSourceDisk,
  FS_CLOCK_TICK_MS,
} from '../memo/index.js'
import {
  isCacheHit,
  type OutcomeCache,
  type OutcomeTiming,
  type TaskOutcome,
  type TaskNode,
} from '../graph/index.js'
import {
  lstatOrAbsent,
  relPosix,
  restorableOutput,
  maskStreams,
  noteOutputsHeld,
  takenElsewhere,
  secretMask,
  span,
  splitNegations,
  stripTrailingSlash,
  outputTreePrefixes,
} from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'
import {
  identityOf,
  savedSince,
  holdsStart,
  isFileOrLink,
  keepUnsure,
  cleanStill,
  dropRunning,
  noteAt,
  noteUndone,
  noteCommitted,
  type OwnStart,
  ownStart,
  unvouched,
  settleUnsure,
  noteWiped,
  noteGone,
} from './committed-notes.js'
import { noteKept, noteRan, noteWhole, dropCut, noteOwnFiles, noteHollow } from './kept-notes.js'

import { entryHolds } from './miss-save.js'
import { decodeOutputLog } from './output-log.js'
import {
  goneOutputs,
  goneSources,
  heldStarts,
  heldAtStart,
  heldStat,
  keepsOutputs,
  asFirstSeen,
} from './task-hash.js'
import { taskPolicy } from './task-policy.js'
import { expandGroupUpstream } from './upstream.js'

export interface RestoreHitArgs {
  args: ExecuteArgs
  hash: string
  hit: CacheEntry
  /** `performance.now()` when the cache op (probe) started — the
   *  user-perceived restore duration is measured from here. */
  cacheOpStart: number
  /** ns offset from run start for the outcome's wallclock window. */
  taskStartNs: bigint
}

/**
 * Materialize a confirmed cache hit: decide skip-restore, clean +
 * restore declared outputs, mark the exact changed paths so downstream
 * same-project tasks needn't re-spawn git, replay stored output, and
 * build the cache-hit `TaskOutcome`. Extracted from `executeCachedTask`
 * so the local short-circuit can restore a stable-key hit ahead of the
 * schedule using the IDENTICAL logic — there is one restore path, not
 * two that could drift.
 */
export async function restoreHit(given: RestoreHitArgs): Promise<TaskOutcome> {
  const { args, hash } = given
  const { node } = args
  // Laid after what is still coming here: an upstream's files landing later
  // would lie over this task's.
  await args.run.trailing?.settle()
  const outputNested = args.outputNestedDirs ?? args.nestedProjectDirs
  const cfgOut = node.config.outputs
  const outputs = cfgOut?.files ?? []
  const wsOutputs = cfgOut?.workspaceFiles ?? []
  const anyOutputs = outputs.length > 0 || wsOutputs.length > 0
  // A layer that handed no rows: one SELECT, read by both paths below.
  const restore =
    anyOutputs && given.hit.outputRows === undefined
      ? {
          ...given,
          hit: {
            ...given.hit,
            outputRows: args.run.cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? [],
          },
        }
      : given
  const { hit } = restore
  if (anyOutputs) noteHeld(args, hit.outputRows ?? [])
  if (taskPolicy(args).keepOutputs) noteEmpty(args, hit.outputRows ?? [])
  // Asked already when the scheduler tried to settle it in place: a second
  // lstat per output directory of every restored hit.
  const stale = args.run.staleTrees
  const settled = stale?.get(node.id)
  if (settled !== undefined) stale!.delete(node.id)
  const asked = settled === hash
  const now = asked ? undefined : currentHit(restore)
  if (now !== undefined) return now()
  // The directories the positive globs cover whole. A `!` entry inside one
  // leaves the snapshot sound: a file added or removed there still bumps a
  // recorded directory, and the walk that follows applies the `!`. Asked only
  // of a task that declares outputs: most hits declare none, and a warm run of
  // 1,000 such hits paid this set-up for each.
  const dirPrefixes = anyOutputs ? dirPrefixesOf(outputs, wsOutputs) : null

  const ownInputs = {
    projectDir: node.projectDir,
    workspaceRoot: args.run.workspaceRoot,
    declared: node.config.inputs,
  }

  // "Tree is already current" short-circuit — skip cleanOutputs
  // + restoreOutputs when the on-disk state matches what this
  // entry recorded at save time. Integrity-preserving: we
  // require BOTH that the output-glob walk yields exactly the
  // expected paths (no strays, no missing) AND that every file's
  // (size, mode, mtime) matches the stored fingerprint. Any
  // divergence falls through to a real clean + restore.
  //
  // The output-file fingerprints can't be batch-loaded at prepareRun time —
  // non-leaf task hashes depend on upstream outputs that haven't been written
  // yet, so hashes are necessarily computed mid-run. The short-circuit's
  // batched probe loads the rows with the entry (`hit.outputRows`); only the
  // lazy path pays one SELECT here. Either beats reading the manifest from the
  // tar (decompress + parse) at the same point. A task with no declared outputs
  // has nothing to clean or restore: its output replays from the row
  // (`hit.stdout`), and its artifact holds only logs. Extracting it anyway cost
  // an `exists` + a tar read per hit — 1.7 ms each on a four-task real repo
  // whose `link` and `element` tasks declare `outputs: []` (`VX_DEBUG_TIMING`).
  let skipRestore = !anyOutputs
  // The walk that found the tree stale, handed to the clean when nothing was
  // awaited between them: the clean's own walk would only repeat it.
  let walked: { proj: Tree; ws: Tree } | undefined
  const ownRows = anyOutputs ? withoutTaken(args, hit.outputRows ?? []) : []
  if (anyOutputs) {
    const expected = ownRows
    if (expected.length > 0) {
      // Two namespaces in the rows: bare rels are project outputs,
      // `workspace-outputs/<rel>` rows anchor at the workspace root.
      const projExpected = expected.filter((e) => !e.path.startsWith(WORKSPACE_OUTPUT_PREFIX))
      const wsExpected = expected
        .filter((e) => e.path.startsWith(WORKSPACE_OUTPUT_PREFIX))
        .map((e) => ({ ...e, path: e.path.slice(WORKSPACE_OUTPUT_PREFIX.length) }))
      const endGlob = span('output glob')
      // The FIFOs, sockets and devices listed only if the tree is stale: a
      // listing reads every directory again, ~17% of a walk.
      const projTree = await resolveOutputTree({
        projectDir: node.projectDir,
        outputs,
        nestedProjectDirs: outputNested,
        inputs: ownInputs,
        special: 'later',
        clearing: true,
      })
      const wsTree = await resolveWorkspaceOutputTree({
        workspaceRoot: args.run.workspaceRoot,
        outputs: wsOutputs,
        inputs: ownInputs,
        special: 'later',
        clearing: true,
      })
      endGlob()
      const actualAbs = projTree.files
      const actualWsAbs = wsTree.files
      // An empty directory is an entry row (`dist/empty/`): one the entry
      // does not hold is a stray, as a file is. A directory row with a row
      // under it is one kept for its mode (`DIR_MODE`), and the walk lists
      // no such directory: only the files and empty directories it holds.
      const setsMatch = (
        actual: readonly string[],
        exp: ReadonlyArray<{ path: string }>,
      ): boolean => {
        const held = new Set<string>()
        for (const { path: p } of exp) {
          for (let i = p.lastIndexOf('/', p.length - 2); i > 0; i = p.lastIndexOf('/', i - 1))
            held.add(p.slice(0, i + 1))
        }
        const expSet = new Set(
          exp.map((e) => e.path).filter((p) => !p.endsWith('/') || !held.has(p)),
        )
        return actual.length === expSet.size && actual.every((r) => expSet.has(r))
      }
      const dirRels = (root: string, dirs: readonly string[]): string[] =>
        dirs.map((d) => `${relPosix(root, d)}/`)

      const actualRels = actualAbs.map((p) => relPosix(node.projectDir, p))
      const actualWsRels = actualWsAbs.map((p) => relPosix(args.run.workspaceRoot, p))
      const actualDirRels = dirRels(node.projectDir, projTree.emptyDirs)
      const actualWsDirRels = dirRels(args.run.workspaceRoot, wsTree.emptyDirs)

      const treeMatches =
        setsMatch([...actualRels, ...actualDirRels], projExpected) &&
        setsMatch([...actualWsRels, ...actualWsDirRels], wsExpected)
      if (!treeMatches) walked = { proj: projTree, ws: wsTree }
      if (treeMatches) {
        const endStat = span('output stat')
        skipRestore =
          args.run.cache.memo.isOutputsCurrent(node.projectDir, projExpected) &&
          args.run.cache.memo.isOutputsCurrent(args.run.workspaceRoot, wsExpected)

        endStat()
        // The walk ran and proved the tree current (rows absent, or a
        // directory had moved — a benign touch): snapshot the directories
        // so the next hit skips the walk.
        if (
          skipRestore &&
          dirPrefixes !== null &&
          hit.outputDirRows?.some((r) => r.mtimeMs === OUTPUT_DIRS_OVER_CAP) !== true
        ) {
          // Held to the rows like the run-end snapshot: a stray written since
          // the walk listed its directory, more than a racy window before this,
          // is not the entry's.
          const holds = entryHolds(node, outputs, outputNested, args.run.workspaceRoot)
          await args.run.cache.memo.recordOutputDirs?.(
            hash,
            node.projectDir,
            dirPrefixes,
            (files) => holds(files, expected),
            args.run.workspaceRoot,
          )
        }
      }
    }
  }
  // An entry with NO rows (its declared outputs matched nothing at save time,
  // the warned case) is current exactly when the globs still match nothing:
  // then the empty artifact has nothing to put back and the read of the tar is
  // spared. A stray under the glob still falls through to the clean, as strict
  // ownership requires.
  if (anyOutputs && !skipRestore) {
    const expected = ownRows
    if (expected.length === 0) {
      const endGlob = span('output glob')
      const actual = await resolveOutputTree({
        projectDir: node.projectDir,
        outputs,
        nestedProjectDirs: outputNested,
        inputs: ownInputs,
        special: 'later',
        clearing: true,
      })
      const actualWs = await resolveWorkspaceOutputTree({
        workspaceRoot: args.run.workspaceRoot,
        outputs: wsOutputs,
        inputs: ownInputs,
        special: 'later',
        clearing: true,
      })
      endGlob()
      skipRestore =
        actual.files.length + actual.emptyDirs.length + actualWs.files.length === 0 &&
        actualWs.emptyDirs.length === 0
      walked = { proj: actual, ws: actualWs }
    }
  }
  if (!skipRestore) {
    // This restore writes: the stats taken before the graph started
    // (`warmOutputs`) prove no later hit.
    args.run.cache.memo.dropWarm?.()
    const cleanArgs = {
      projectDir: node.projectDir,
      outputs,
      nestedProjectDirs: outputNested,
      inputs: ownInputs,
      committed: committedFiles(args.run.gitFilesCache, node.projectDir),
    }
    const wsCleanArgs = {
      workspaceRoot: args.run.workspaceRoot,
      outputs: wsOutputs,
      inputs: ownInputs,
      committed: committedFiles(args.run.gitFilesCache, args.run.workspaceRoot),
    }
    const heldRels = hit.outputFiles.filter((p) => !p.startsWith(WORKSPACE_OUTPUT_PREFIX))
    const heldWsRels = hit.outputFiles
      .filter((p) => p.startsWith(WORKSPACE_OUTPUT_PREFIX))
      .map((p) => p.slice(WORKSPACE_OUTPUT_PREFIX.length))
    const mayHold = [
      ...heldRels.map((r) => path.join(node.projectDir, r)).filter(cleanArgs.committed),
      ...heldWsRels.map((r) => path.join(args.run.workspaceRoot, r)).filter(wsCleanArgs.committed),
    ]

    await noteKept(args, hash, true)
    // Finer than `identityOf`: a save in the millisecond a file was laid shares its whole-ms ctime.
    const idOf = (abs: string): string | undefined => {
      const st = lstatOrAbsent(abs)
      return st === undefined ? undefined : `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    }
    const seen = new Map(mayHold.map((abs) => [abs, idOf(abs)]))
    // Saved while the restore ran, which takes a second over 4,000 files: the user's, as one saved right after it.
    const kept = new Set<string>()
    const git = args.run.gitFilesCache
    const savedOver = (abs: string): boolean => {
      if (!seen.has(abs)) return false
      const now = idOf(abs)
      if (now === seen.get(abs)) return false
      // Gone, it stays so where git took it away (a `git merge`): the restore itself
      // clears what blocks it, and an `rm -rf dist` is what a hit puts back.
      // A lock whose index is written lays no more files (`git commit -a` in its editor).
      if (
        now === undefined &&
        indexTaken(git)?.until !== Number.POSITIVE_INFINITY &&
        git?.droppedSince(abs) !== true
      )
        return false
      kept.add(abs)
      return true
    }
    const changed = changedSince(args, mayHold)
    if (changed !== undefined)
      throw new ArtifactVanishedError(
        hash,
        `${relPosix(args.run.workspaceRoot, changed)}, a committed output, was changed since the task's key was taken`,
      )
    // In place, never clean-then-restore: each file is renamed over the one it
    // replaces, so a reader of the tree never finds a declared output missing,
    // and a restore that fails before its renames (a full disk, a damaged
    // entry) leaves the outputs it found as they were. Only what blocks a
    // rename goes first; what the entry does not hold goes after. The clean
    // used to run first: a reader polling a 64 MB output while ten hits
    // restored met ENOENT on 153,336 of 204,411 reads.
    const walkArgs = { special: 'later', clearing: true } as const
    let foundRels: string[] = []
    let foundWsRels: string[] = []
    let staleRels: string[] = []
    let staleWsRels: string[] = []
    let staleDirs: string[] = []
    let staleWsDirs: string[] = []
    // The output heads the walk found absent: the copy lays them unasked.
    let absent: ReadonlySet<string> | undefined

    // The restore writes into the tree as a command would, and a write in a
    // cycle no window covers is the user's to `vx watch` (`sawEvent`): with
    // none, a hit's restore started one more cycle whenever the next
    // command opened its window more than a racy window later (CI stalls).
    const closeWindow =
      args.run.commandWindows?.open(
        node.id,
        node.projectDir,
        wsOutputs.length > 0 ? 'workspace' : 'project',
      ) ?? (() => {})
    try {
      const all = { ...walkArgs, ...cleanArgs }
      const wsAll = { ...walkArgs, ...wsCleanArgs }

      sweepRestoreTemps(node.projectDir, outputs, cleanArgs.committed)
      sweepRestoreTemps(args.run.workspaceRoot, wsOutputs, wsCleanArgs.committed)
      if (outputs.length > 0) {
        const tree = walked?.proj ?? (await resolveOutputTree(all))
        absent = tree.absent
        // A FIFO, socket or device is found too: one the entry does not hold
        // is a stray like any file, and one in a held path's way goes first.
        foundRels = [...tree.files, ...(tree.findSpecial?.() ?? [])].map((f) =>
          relPosix(node.projectDir, f),
        )
        respell(node.projectDir, foundRels, heldRels)
        respellOwn(node.projectDir, heldRels, cleanArgs.committed)
        const blocking = inTheWay(foundRels, heldRels)
        staleRels = notHeld(foundRels, heldRels).filter((f) => !blocking.has(f))
        const dirs = splitDirs(node.projectDir, tree.emptyDirs, heldRels)
        staleDirs = dirs.stale
        if (blocking.size > 0 || dirs.blocking.length > 0) {
          await cleanOutputPaths({
            projectDir: node.projectDir,
            rels: [...blocking],
            outputs,
            committed: cleanArgs.committed,
            emptyDirs: dirs.blocking,
          })
        }
      }
      if (wsOutputs.length > 0) {
        const tree = walked?.ws ?? (await resolveWorkspaceOutputTree(wsAll))
        foundWsRels = [...tree.files, ...(tree.findSpecial?.() ?? [])].map((f) =>
          relPosix(args.run.workspaceRoot, f),
        )
        respell(args.run.workspaceRoot, foundWsRels, heldWsRels)
        respellOwn(args.run.workspaceRoot, heldWsRels, wsCleanArgs.committed)
        const blocking = inTheWay(foundWsRels, heldWsRels)
        staleWsRels = notHeld(foundWsRels, heldWsRels).filter((f) => !blocking.has(f))
        const dirs = splitDirs(args.run.workspaceRoot, tree.emptyDirs, heldWsRels)
        staleWsDirs = dirs.stale
        if (blocking.size > 0 || dirs.blocking.length > 0) {
          await cleanOutputPaths({
            projectDir: args.run.workspaceRoot,
            rels: [...blocking],
            outputs: wsOutputs,
            committed: wsCleanArgs.committed,
            emptyDirs: dirs.blocking,
          })
        }
      }
      const committedAt = await committedStarts(args, [
        ...heldRels.map((r) => path.join(node.projectDir, r)).filter(cleanArgs.committed),
        ...heldWsRels
          .map((r) => path.join(args.run.workspaceRoot, r))
          .filter(wsCleanArgs.committed),
      ])
      // Kept for the next run's command (`outputs.clean: false`) and dated now,
      // they are newer than an input edited after the keys were taken (an
      // editor's save while this restored): a tool judging by mtime (`tsc -b`,
      // make) found itself up to date and saved these bytes under the edit's key.
      const dated = datedAt(args)
      if (dated.datedAt === undefined && taskPolicy(args).keepOutputs)
        args.run.keyedTasks?.restoredLate(args)
      const unsure = keepUnsure(
        args.run,
        committedAt.map((c) => c.abs),
      )
      await args.run.cache.restoreOutputs(hash, node.projectDir, args.run.workspaceRoot, {
        files: outputs,
        workspaceFiles: wsOutputs,
        ...(absent !== undefined ? { absent } : {}),
        ...dated,
        savedOver,
        readsBelow: (real) => inputsReadBelow(real, ownInputs),
        ...(seen.size > 0
          ? { laid: (abs: string) => void (seen.has(abs) && seen.set(abs, idOf(abs))) }
          : {}),
      })
      noteCommitted(
        args.run.workspaceRoot,
        committedAt.flatMap(({ abs, at, start }) => {
          const st = lstatOrAbsent(abs)
          if (st === undefined || kept.has(abs)) return []
          // One of the entry's bytes is not written: saved since, it is asked of here alone.
          if (savedOver(abs)) return []
          if (identityOf(st) !== at) return [{ abs, start, left: 'laid' as const }]
          noteUndone(args.run.workspaceRoot, abs)
          return []
        }),
        args.run.gitFilesCache,
        taskPolicy(args).clearsAlone,
      )
      if (kept.size > 0)
        args.run.cache.memo.leaveUnstamped?.(
          hash,
          [
            ...heldRels.filter((r) => kept.has(path.join(node.projectDir, r))),
            ...heldWsRels
              .filter((r) => kept.has(path.join(args.run.workspaceRoot, r)))
              .map((r) => WORKSPACE_OUTPUT_PREFIX + r),
          ],
          args.run.workspaceRoot,
        )
      const git = args.run.gitFilesCache
      const out = goneOutputs({ node, ...args.run })
      if (committedAt.length + out.length > 0 && git !== undefined)
        noteGone(args.run.workspaceRoot, node.id, goneSources({ node, ...args.run }), out, git)
      if (committedAt.length > 0)
        dropRunning(
          args.run.workspaceRoot,
          node.id,
          committedAt.map((c) => c.abs),
        )
      if (unsure.length > 0) {
        // Where the entry holds what the command started from, it leaves the
        // file alone, and what stood there was typed.
        const { gitFilesCache: git, cache } = args.run
        const startOf = new Map(committedAt.map(({ abs, start }) => [abs, start?.id]))
        const now = await Promise.all(
          unsure.map((k) => cache.memo.hashFile(k.abs).catch(() => undefined)),
        )
        const alone = new Set(
          unsure.filter(({ abs }, i) => {
            const start = startOf.get(abs) ?? git?.stagedOids.get(abs)
            return start === undefined || git?.isFiltered(abs) === true || start === now[i]
          }),
        )
        settleUnsure(args, unsure, (k) => alone.has(k))
      }

      if (staleRels.length > 0 || staleDirs.length > 0) {
        await cleanOutputPaths({
          projectDir: node.projectDir,
          rels: staleRels,
          emptyDirs: staleDirs,
          outputs,
          committed: cleanArgs.committed,
          // A stale file in an output directory the entry holds empty takes
          // only itself: the directory stays, as the miss left it.
          keep: new Set(
            heldRels
              .filter((r) => r.endsWith('/'))
              .map((r) => path.join(node.projectDir, r.slice(0, -1))),
          ),
        })
      }
      if (staleWsRels.length > 0 || staleWsDirs.length > 0) {
        await cleanOutputPaths({
          projectDir: args.run.workspaceRoot,
          rels: staleWsRels,
          emptyDirs: staleWsDirs,
          outputs: wsOutputs,
          committed: wsCleanArgs.committed,
          keep: new Set(
            heldWsRels
              .filter((r) => r.endsWith('/'))
              .map((r) => path.join(args.run.workspaceRoot, r.slice(0, -1))),
          ),
        })
      }
    } finally {
      closeWindow()
    }
    // The tree now holds this entry's bytes: stamp them for the next hit.
    const stamped = args.run.cache.memo.recordOutputStamps?.(
      hash,
      node.projectDir,
      args.run.workspaceRoot,
    )
    if (stamped !== undefined) await stamped
    // The directory snapshot behind the NEXT hit's skip-restore, taken at run
    // end from the run's list (as the miss path does, see miss-save.ts): the
    // restore renamed into these directories microseconds ago, inside the
    // snapshot's racy window, so a snapshot taken here was refused and the
    // first warm run after every restore walked its output trees — 41 of
    // payload's 45 tasks, 14,430 files, ~75 ms of the no-op's CPU. A caller
    // with no list gets no snapshot (recording here was that same refusal).
    if (dirPrefixes !== null && args.run.outputDirSnapshots !== undefined) {
      args.run.outputDirSnapshots.push({
        hash,
        projectDir: node.projectDir,
        prefixes: dirPrefixes,
        workspaceRoot: args.run.workspaceRoot,
        holds: entryHolds(node, outputs, outputNested, args.run.workspaceRoot),
      })
    }
    // Restored outputs changed the project's tree — but on this
    // path we know the EXACT changed paths (wiped declared
    // outputs + the artifact's files). Record them instead of
    // dropping the snapshot; downstream same-project tasks only
    // re-spawn git when their input globs can actually see one of
    // these paths. The cache-miss save path keeps the
    // unconditional drop (an executed task may write undeclared
    // files only git can see).
    if (outputs.length > 0) {
      args.run.gitFilesCache?.markOutputsChanged(node.projectDir, [...foundRels, ...heldRels])
    }
    if (wsOutputs.length > 0) {
      args.run.gitFilesCache?.markWorkspaceOutputsChanged(args.run.workspaceRoot, [
        ...foundWsRels,
        ...heldWsRels,
      ])
    }
  }

  if (!skipRestore && anyOutputs) noteRan(args, hash, false)

  if (!skipRestore && taskPolicy(args).keepOutputs)
    noteOwnFiles(args, filesOf(args, node, hit.outputRows ?? []))

  noteWhole(args, hash)
  if (taskPolicy(args).keepOutputs) dropCut(args)
  return hitOutcome(restore, !skipRestore && anyOutputs)
}

interface RanBefore {
  readonly id: string
  readonly window: readonly [number, number]
  readonly undeclared: boolean
}

/**
 * The same-project dependencies that ran a command earlier in this run, with
 * their wall-clock windows (ms): a file the clean deletes stamped inside one
 * is that task's write, which the clean is about to take (ngrx: an
 * ng-packagr step with no outputs, then `build` over the same `dist/`).
 */
export function ranBefore(args: ExecuteArgs): RanBefore[] {
  const out: RanBefore[] = []
  const from = onSourceDisk(args.run.runStartedAtMs)
  const toWall = (ns: bigint): number => from + Number(ns) / 1e6
  const seen = new Set<string>()
  const visit = (outcomes: readonly TaskOutcome[]): void => {
    for (const o of outcomes) {
      if (seen.has(o.node.id)) continue
      seen.add(o.node.id)
      if (o.groupUpstream !== undefined) visit(o.groupUpstream)
      const t = o.timing
      if (o.status !== 'success' || o.node.projectDir !== args.node.projectDir) continue
      if (t?.startNs === undefined || t.endNs === undefined || t.endNs <= t.startNs) continue
      out.push({
        id: o.node.id,
        window: [toWall(t.startNs), toWall(t.endNs)],
        undeclared: o.node.config.outputs === undefined,
      })
    }
  }
  // A hit laid before its dependencies are over has gaps here.
  visit(args.upstream.filter((o) => (o as TaskOutcome | undefined) !== undefined))
  return out
}

/**
 * Whether a file with these times was last written while such a task ran that
 * declares no outputs: a generator's work. One that declares them, or none
 * (`files: []`), did not write it, so a person did.
 */
export function wroteBefore(
  args: ExecuteArgs,
  /** Also where a whole-second time leaves it open: for what puts no text of a person's at stake. */
  maybe = false,
): (st: { ctimeMs: number }) => boolean {
  let windows: readonly (readonly [number, number])[] | undefined
  return ({ ctimeMs }) => {
    windows ??= ranBefore(args)
      .filter((w) => w.undeclared)
      .map((w) => w.window)
    const late = maybe ? stampGrainMs(ctimeMs) : 0
    return windows.some(([from, to]) => ctimeMs + late >= from - FS_CLOCK_TICK_MS && ctimeMs <= to)
  }
}

/**
 * The first of `files`, committed outputs a hit would lay, that no longer
 * holds the committed bytes the key names: a user's save, or a `git pull`,
 * while the task waited its turn. The hit is of other files, and laid over
 * it the text was gone.
 */
function changedSince(args: ExecuteArgs, files: readonly string[]): string | undefined {
  const { gitFilesCache: git, workspaceRoot } = args.run
  if (git === undefined) return undefined
  const theirs = wroteBefore(args)
  const maybeTheirs = wroteBefore(args, true)
  // Edited before the run and saved once more since: the key names the first edit.
  const startedMs = onSourceDisk(args.run.runStartedAtMs)
  const again = files.find((abs) => {
    if (git.cleanAtListing(abs) !== undefined) return false
    const st = heldStat(abs)
    return (
      st !== undefined &&
      (st.ctimeMs >= startedMs ||
        // Of the run's first second: saved before it, or since.
        (st.ctimeMs + stampGrainMs(st.ctimeMs) >= startedMs &&
          !asFirstSeen(git, workspaceRoot, abs) &&
          !maybeTheirs(st))) &&
      !theirs(st) &&
      savedSince(workspaceRoot, abs) &&
      !(heldAtStart(git, args.run.cache.memo, workspaceRoot, abs) && holdsStart(workspaceRoot, abs))
    )
  })
  if (again !== undefined) return again
  const touched = files.filter((abs) => {
    if (git.cleanAtListing(abs) === undefined) return false
    const st = heldStat(abs)
    if (st === undefined || !st.isFile() || cleanStill(git, abs, st) || theirs(st)) return false
    return noteAt(workspaceRoot, abs, st) === undefined
  })
  if (touched.length === 0) return undefined
  const now = storedOids(touched)
  return touched.find((abs) => {
    const was = git.cleanAtListing(abs)!
    return now.has(abs) && now.get(abs) !== was.slice(was.indexOf(':') + 1)
  })
}

/**
 * The committed files a hit is about to lay, with what the run behind it
 * started from: its key folded that, so the next one must too.
 */
async function committedStarts(
  args: ExecuteArgs,
  files: readonly string[],
): Promise<{ abs: string; at: string | undefined; start: OwnStart | undefined }[]> {
  const { gitFilesCache: git, cache, workspaceRoot } = args.run
  if (git === undefined || files.length === 0) return []
  const held = heldStarts(git, cache.memo, workspaceRoot, files)
  const now = unvouched(args, files)
  const out = []
  for (const abs of files) {
    const st = heldStat(abs)
    if (st !== undefined && !isFileOrLink(st)) continue
    const start = st === undefined ? undefined : await ownStart(args, abs, st, held.get(abs), now)
    out.push({ abs, at: st === undefined ? undefined : identityOf(st), start })
  }
  return out
}

/** The moment a run's hits are dated, and the tasks dated later than it, by run. */
const datesOf = new WeakMap<object, { at: number; late: Set<string> }>()

/**
 * What a hit's files are dated: when the run took its keys, the same for every
 * hit, as a dependency restored beside its dependant must not come out newer.
 * Any later edit is newer. That moment is after the run took its lock, so later than any file an
 * earlier run wrote (`tests/restore-mtime.test.ts`). Under a dependency that
 * ran since, or was itself dated so, it is now.
 */
function datedAt(args: ExecuteArgs): { datedAt?: number } {
  let dates = datesOf.get(args.run)
  if (dates === undefined) {
    // A key may hold what git's listing read, taken a little earlier.
    const { gitFilesCache, keyedTasks } = args.run
    const at = Math.min(
      Date.now(),
      (keyedTasks?.keysFromMs ?? Infinity) - 1,
      (gitFilesCache?.enumeratedAtMs ?? Infinity) - 1,
    )
    datesOf.set(args.run, (dates = { at: onSourceDisk(at), late: new Set() }))
  }
  const { at, late } = dates
  // A hit restored before its dependencies ended has none of them yet.
  const there = args.upstream.filter((o) => (o as TaskOutcome | undefined) !== undefined)
  if (!expandGroupUpstream(there).some((o) => !isCacheHit(o.status) || late.has(o.node.id)))
    return { datedAt: at }
  late.add(args.node.id)
  return {}
}

/** An older lock is one a killed git left: no checkout goes on under it. */
const INDEX_LOCK_LEFT_MS = 60_000

/** The git command that holds the index's lock now (`indexLocked`). */
export function indexTaken(
  git: GitFilesCache | undefined,
): { at: number; until: number } | undefined {
  const locked = git?.indexLocked()
  return locked === undefined || Date.now() - locked.at > INDEX_LOCK_LEFT_MS ? undefined : locked
}

/**
 * Whether the outputs of another step of the run name a file: an older entry of this one may
 * hold it, from before its making moved there.
 */
export function namedBeside({ node, run }: ExecuteArgs): (abs: string) => boolean {
  let names: ((abs: string) => boolean)[] | undefined
  const read = (): ((abs: string) => boolean)[] =>
    (run.steps?.() ?? [])
      .filter(
        (t) =>
          t.config.outputs !== undefined && t.config.exec?.remote !== 'only' && t.id !== node.id,
      )
      .map((t) => globsHold(t.projectDir, run.workspaceRoot, t.config.outputs))
  return (abs) => (names ??= read()).some((holds) => holds(abs))
}

const filesOf = (
  { run }: ExecuteArgs,
  { projectDir }: TaskNode,
  rows: readonly Pick<OutputFileRow, 'path'>[],
): string[] =>
  rows.map((r) =>
    r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      ? path.join(run.workspaceRoot, r.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
      : path.join(projectDir, r.path),
  )

/**
 * `taskEntryHashes` from the newest that lay in this checkout on: another
 * worktree shares the store, and its last build says nothing of what is gone here.
 */
export function lastHere(args: ExecuteArgs): string[] {
  const { cache } = args.run
  const hashes = taskEntryHashes(cache, args.node.id)
  const at = hashes.findIndex((h) =>
    (cache.memo.loadOutputFilesBatch([h]).get(h) ?? []).some((r) => r.ino !== undefined),
  )
  return at <= 0 ? hashes : hashes.slice(at)
}

/** An entry's rows are the task's own files, in another repository too. */
function noteHeld(args: ExecuteArgs, rows: readonly { path: string }[]): void {
  const { files = [], workspaceFiles = [] } = args.node.config.outputs ?? {}
  const prefix = WORKSPACE_OUTPUT_PREFIX
  noteOutputsHeld(args.node.projectDir, files, () => rows.map((r) => r.path))
  noteOutputsHeld(args.run.workspaceRoot, workspaceFiles, () =>
    rows.filter((r) => r.path.startsWith(prefix)).map((r) => r.path.slice(prefix.length)),
  )
}

/** The files an entry holds empty: no stop of the machine emptied them (`cutShort`). */
function noteEmpty(args: ExecuteArgs, rows: readonly { path: string; size: number }[]): void {
  const { workspaceRoot } = args.run
  const prefix = WORKSPACE_OUTPUT_PREFIX
  const at = ({ path: p }: { path: string }): string =>
    p.startsWith(prefix)
      ? path.join(workspaceRoot, p.slice(prefix.length))
      : path.join(args.node.projectDir, p)
  noteHollow(workspaceRoot, rows.filter((r) => r.size === 0).map(at), rows.map(at))
}

/**
 * `rows` less what another repository took into its git since: no restore
 * writes those, so they do not make the tree stale.
 */
function withoutTaken<R extends { path: string }>(
  args: ExecuteArgs,
  rows: readonly R[],
): readonly R[] {
  const { files = [], workspaceFiles = [] } = args.node.config.outputs ?? {}
  const own = takenElsewhere(files, args.node.projectDir)
  const ws = takenElsewhere(workspaceFiles, args.run.workspaceRoot)
  if (own === undefined && ws === undefined) return rows
  const prefix = WORKSPACE_OUTPUT_PREFIX
  return rows.filter(({ path: p }) =>
    p.startsWith(prefix) ? ws?.(p.slice(prefix.length)) !== true : own?.(p) !== true,
  )
}

/** Whether `outputs`, a task's in `projectDir`, name a file (absolute). */
function globsHold(
  projectDir: string,
  workspaceRoot: string,
  outputs:
    | { readonly files?: readonly string[]; readonly workspaceFiles?: readonly string[] }
    | undefined,
): (abs: string) => boolean {
  const files = outputs?.files ?? []
  const wsFiles = outputs?.workspaceFiles ?? []
  const inProject = files.length === 0 ? undefined : restorableOutput(files, 'project')
  const inRoot = wsFiles.length === 0 ? undefined : restorableOutput(wsFiles, 'workspace')
  return (abs) => {
    const rel = relPosix(projectDir, abs)
    if (inProject !== undefined && !rel.startsWith('../') && inProject(rel)) return true
    const wsRel = relPosix(workspaceRoot, abs)
    return inRoot !== undefined && !wsRel.startsWith('../') && inRoot(wsRel)
  }
}

/**
 * The hit's outcome now, when its tree is provably current without a walk
 * or an await: it declares no outputs, or every directory the entry
 * recorded and every file it holds are as the entry left them (the
 * directory snapshot proves the set, the stamps the bytes). Undefined
 * sends it down `restoreHit`'s full path. Nothing happens until the thunk
 * runs, which replays the stored output: the scheduler starts a hit it
 * settles in place first, so its output follows its start.
 */
export function currentHit(restore: RestoreHitArgs): (() => TaskOutcome) | undefined {
  const { args, hash, hit } = restore
  const { node } = args
  const outputs = node.config.outputs?.files ?? []
  const wsOutputs = node.config.outputs?.workspaceFiles ?? []
  if (outputs.length + wsOutputs.length > 0) {
    const { workspaceRoot } = args.run
    const dirPrefixes = dirPrefixesOf(outputs, wsOutputs)
    if (dirPrefixes === null || args.run.cache.memo.outputDirsCurrent === undefined)
      return undefined
    const expected =
      hit.outputRows ?? args.run.cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
    if (expected.length === 0) return undefined
    // Loaded with the entry (batched by getMany, or with the lazy get).
    const dirRows = hit.outputDirRows ?? []
    // Rows are recorded for these same prefixes under this same key (the
    // outputs are folded into it), so this cannot fail today. Kept: a row set
    // that shrank would otherwise vouch for a tree it never saw, and the
    // failure it would let through is a skipped restore.
    if (!dirPrefixes.every((pre) => dirRows.some((r) => r.path === pre))) return undefined
    // Asked back to back: the second reads the directories' modes the first
    // lstat'ed (`OutputIndex.dirModes`).
    if (!args.run.cache.memo.outputDirsCurrent(node.projectDir, dirRows, workspaceRoot))
      return undefined
    if (!args.run.cache.memo.isOutputsCurrent(node.projectDir, expected, workspaceRoot))
      return undefined
  }
  return () => hitOutcome(restore, false)
}

/** Replay the stored output and build the hit's outcome. */
function hitOutcome(restore: RestoreHitArgs, restored: boolean): TaskOutcome {
  const { args, hash, hit, cacheOpStart, taskStartNs } = restore
  const { node, log } = args
  // Its outputs are whole again: a page a person deletes later stays away.
  if (keepsOutputs(node, args.run.cleanOutputs) && hit.exitCode === 0)
    noteWiped(args.run.workspaceRoot, node.id, false)
  // Read here, once: a local entry reads its log from the index on access.
  const stored =
    hit.exitCode === 0 && args.run.replayHeard?.(node) === false ? undefined : hit.stdout
  if (stored) {
    // An entry saved before masking, or by another machine, can hold a
    // secret-named variable's value. Asked only of a hit that prints.
    const secrets = secretMask(
      [process.env, node.config.exec?.env?.define],
      node.config.exec?.env?.secret,
    )
    // The stored log holds both streams in the order the run printed them.
    for (const c of maskStreams(decodeOutputLog(stored), secrets ?? undefined)) {
      if (c.err) log.taskStderr(node, c.text)
      else log.taskStdout(node, c.text)
    }
  }
  const status =
    hit.exitCode !== 0 ? 'failed' : hit.source === 'remote' ? 'cache-hit-remote' : 'cache-hit'
  // `restored` distinguishes "we just wrote files to disk" from "disk already
  // matched the cached snapshot". Drives the "up-to-date" vs "local-cache" /
  // "remote-cache" label in the framed block. A hit the remote answered is
  // never up to date: up to date is fresh here, and a remote hit waited on the
  // network and downloaded its entry, outputs or none. Assigned, not spread:
  // one outcome per hit, and five conditional spreads were ~3 ms of an
  // 8,002-hit warm run.
  const skipped: NonNullable<OutcomeCache['stored']> = { durationMs: hit.durationMs }
  if (hit.cpuMs !== undefined) skipped.cpuMs = hit.cpuMs
  if (hit.peakRssBytes !== undefined) skipped.peakRssBytes = hit.peakRssBytes
  const cache: OutcomeCache = { stored: skipped, restored: restored || hit.source === 'remote' }
  if (hit.sizeBytes !== undefined) cache.artifactBytes = hit.sizeBytes
  if (hit.outputRows !== undefined) {
    let bytes = 0
    for (const r of hit.outputRows) bytes += r.size
    cache.outputBytes = bytes
  }
  const timing: OutcomeTiming = {
    startNs: taskStartNs,
    endNs: process.hrtime.bigint() - args.run.runStartHrTimeNs,
  }
  if (hit.fetchMs !== undefined) timing.fetchMs = hit.fetchMs
  const outcome: TaskOutcome = {
    node,
    status,
    exitCode: hit.exitCode,
    // What THIS run spent: probe + restore. `cache.stored` is what the hit skipped.
    durationMs: Math.round(performance.now() - cacheOpStart),
    hash,
    cache,
    timing,
  }
  return outcome
}

/**
 * The whole-subtree directories of a task's output globs, memoised by the
 * list: a function of the declared globs alone, and a workspace declares a
 * handful of output lists over thousands of tasks (~5 ms of a 1,000-hit
 * warm run, unmemoised). Callers only read the result.
 */
function dirPrefixesOf(
  outputs: readonly string[],
  wsOutputs: readonly string[],
): readonly string[] | null {
  const key = JSON.stringify([outputs, wsOutputs])
  let prefixes = prefixMemo.get(key)
  if (prefixes === undefined) {
    prefixes = outputTreePrefixes(
      splitNegations(outputs).positive,
      splitNegations(wsOutputs).positive,
      WORKSPACE_OUTPUT_PREFIX,
    )
    prefixMemo.set(key, prefixes)
  }
  return prefixes
}

const prefixMemo = new Map<string, readonly string[] | null>()

/**
 * On a case-insensitive volume (macOS's default) a rename onto `out.txt`
 * replaces `Out.txt`: the two are one file, and removing the found name
 * after the restore would remove the restored one.
 */
const MAC_NAMES = process.platform === 'darwin'
const fold: (rel: string) => string = MAC_NAMES ? foldCase : (rel) => rel

export function foldCase(rel: string): string {
  return rel.normalize('NFC').toLowerCase()
}

/**
 * The folders found under another spelling than the entry's (`dist/button`
 * for its `dist/Button`), parents first, each as it is once those above it are
 * renamed.
 */
export function misspelt(
  found: readonly string[],
  held: readonly string[],
  key: (rel: string) => string,
): Array<[from: string, to: string]> {
  const folders = (rels: readonly string[]): Set<string> => {
    const out = new Set<string>()
    for (const r of rels)
      for (let i = r.indexOf('/'); i !== -1; i = r.indexOf('/', i + 1)) out.add(r.slice(0, i))
    return out
  }
  const wanted = new Map<string, string>()
  const own = folders(held)
  for (const d of own) wanted.set(key(d), d)
  const out: Array<[string, string]> = []
  for (const d of folders(found)) {
    const to = wanted.get(key(d))
    if (to === undefined || own.has(d)) continue
    const from = path.posix.join(path.posix.dirname(to), path.posix.basename(d))
    if (from !== to) out.push([from, to])
  }
  return out.sort(([, a], [, b]) => a.length - b.length)
}

/**
 * A disk that takes `Button` and `button` for one name keeps the first
 * spelling, and a file restored into it leaves the folder's: the tree held a
 * name its build never wrote, missing on a disk that tells them apart.
 */
function respell(root: string, found: readonly string[], held: readonly string[]): void {
  if (!MAC_NAMES) return
  for (const [from, to] of misspelt(found, held, fold)) {
    try {
      renameSync(path.join(root, from), path.join(root, to))
    } catch {
      // Two folders, on a disk that tells them apart: neither is the other's.
    }
  }
}

/** Whether two names are one file or folder on this disk. */
function isOne(a: string, b: string): boolean {
  const [x, y] = [lstatOrAbsent(a), lstatOrAbsent(b)]
  return x !== undefined && x.ino === y?.ino && x.dev === y.dev
}

/**
 * `respell` for files, and for a folder only when all in it is the entry's: a
 * committed file stays as git spells it.
 */
function respellOwn(
  root: string,
  held: readonly string[],
  committed: (abs: string) => boolean,
): void {
  if (!MAC_NAMES) return
  const files = new Set(held.map((f) => fold(stripTrailingSlash(f))))
  const inFolder = new Map<string, Set<string>>()
  for (const f of held)
    for (let at = stripTrailingSlash(f); at !== '.'; at = path.posix.dirname(at)) {
      const dir = path.posix.dirname(at)
      const names = inFolder.get(dir)
      if (names === undefined) inFolder.set(dir, new Set([path.posix.basename(at)]))
      else names.add(path.posix.basename(at))
    }
  const allOwn = (dir: string): boolean => {
    const there = readdirSync(path.join(root, dir), { withFileTypes: true })
    if (there.length === 0) return files.has(fold(dir))
    return there.every((e) => {
      const rel = `${dir}/${e.name}`
      const abs = path.join(root, rel)
      if (e.isDirectory()) return allOwn(rel)
      if (committed(abs)) return false
      return files.has(fold(rel))
    })
  }
  // The outer folders first: what lies in one is found under its new name.
  for (const [dir, names] of [...inFolder].sort(([a], [b]) => a.length - b.length)) {
    try {
      const there = readdirSync(path.join(root, dir))
      const exact = new Set(there)
      if ([...names].every((n) => exact.has(n))) continue
      const byFold = new Map(there.map((t) => [fold(t), t]))
      for (const name of names) {
        const as = exact.has(name) ? undefined : byFold.get(fold(name))
        if (as === undefined) continue
        const [from, to] = [path.posix.join(dir, as), path.posix.join(dir, name)]
        const [a, b] = [path.join(root, from), path.join(root, to)]
        if (!isOne(a, b) || committed(a) || committed(b)) continue
        if (lstatSync(a).isDirectory() && !allOwn(from)) continue
        renameSync(a, b)
      }
    } catch {
      // Not there yet, or gone since: the restore lays it.
    }
  }
}

/**
 * The found outputs a rename cannot replace: a file where the entry needs a
 * directory (`dist/out` for `dist/out/a.js`) and a file under a path the
 * entry holds as a file (`dist/out/a.js` for `dist/out`), whose directory
 * the prune then takes.
 */
function inTheWay(found: readonly string[], held: readonly string[]): Set<string> {
  if (found.length === 0 || held.length === 0) return new Set()
  const files = new Set<string>()
  const dirs = new Set<string>()
  for (const h of held) {
    const key = fold(h)
    files.add(key)
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) dirs.add(key.slice(0, i))
  }
  const out = new Set<string>()
  for (const f of found) {
    const key = fold(f)
    if (dirs.has(key)) out.add(f)
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      if (files.has(key.slice(0, i))) out.add(f)
    }
  }
  return out
}

/** The found outputs the entry does not hold: the stale ones, once it has restored. */
type Tree = {
  files: string[]
  emptyDirs: string[]
  findSpecial?: () => string[]
  absent?: ReadonlySet<string>
}

/**
 * The empty directories found under the outputs (absolute) that the entry
 * does not hold, as rels: one where it holds a file blocks that file's
 * rename and goes first, the rest go after the restore, as a miss's clean
 * takes them.
 */
function splitDirs(
  root: string,
  emptyDirs: readonly string[],
  held: readonly string[],
): { blocking: string[]; stale: string[] } {
  const heldKeys = new Set(held.map(fold))
  const blocking: string[] = []
  const stale: string[] = []
  for (const d of emptyDirs) {
    const rel = relPosix(root, d)
    if (heldKeys.has(fold(`${rel}/`))) continue
    if (heldKeys.has(fold(rel)) || underHeldFile(fold(rel), heldKeys)) blocking.push(rel)
    else stale.push(rel)
  }
  return { blocking, stale }
}

/** Whether a path the entry holds as a file is a proper ancestor of `key`: `dist/out/x` under `dist/out`. */
function underHeldFile(key: string, heldKeys: ReadonlySet<string>): boolean {
  for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1))
    if (heldKeys.has(key.slice(0, i))) return true
  return false
}

function notHeld(found: readonly string[], held: readonly string[]): string[] {
  const keep = new Set(held.map(fold))
  return found.filter((f) => !keep.has(fold(f)))
}
