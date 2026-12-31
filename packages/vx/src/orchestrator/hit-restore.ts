// What a HIT leaves behind: the outputs of a confirmed cache entry
// materialised in the project — or proved already current and left alone —
// the exact changed paths marked so a same-project consumer need not
// re-spawn git, the stored stdout replayed, and the cache-hit outcome
// built. There is ONE restore path: `executeCachedTask` and the local
// short-circuit (a stable hit restored ahead of its deps) both come here,
// so the two cannot drift. Stale-hit-critical: a line moved here changes
// which bytes a green run replays. The mirror of miss-save.ts.

import type { Stats } from 'node:fs'
import { lstatSync, readdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import {
  type CacheEntry,
  type CacheLayer,
  type GitFilesCache,
  cleanOutputPaths,
  ArtifactVanishedError,
  committedFiles,
  entryCommand,
  inputsReadBelow,
  storedOids,
  resolveOutputTree,
  resolveWorkspaceOutputTree,
  sweepRestoreTemps,
  taskEntryHashes,
} from '../cache/index.js'
import {
  LINK_MODE,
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
  asTrees,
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
  taskGlob,
  outputTreePrefixes,
  xxh3hex,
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
import {
  addedAs,
  allNamed,
  lastAdded,
  lastUnknown,
  type Adder,
  lastAdders,
  hasAdded,
  lastMade,
  lastTheirs,
  noteAdder,
  ranBeside,
  laidBeside,
  type Made,
  laidLast,
  dropInto,
  lastInto,
  lastCompiled,
  lastJoined,
  noteHollow,
  tookAs,
  type Took,
  lastStamped,
  noteStamped,
  lastOldPages,
  lastPages,
  movedBy,
  notePages,
  lastSources,
  sharedOnce,
  lastThere,
  noteCompiles,
  dropSources,
  noteSources,
  noteStampedKey,
  noteThere,
  stampedKey,
  noteLaidBeside,
  noteTheirs,
  lastLaid,
  noteLaid,
  withRights,
  ranElsewhere,
  rightsOf,
  mayHaveMoved,
  NO_PAGE,
  isBanner,
  everBanner,
  madeUnder,
  markedBy,
  wroteAfter,
  wroteLast,
  noteMovedUp,
  ranAlone,
  gaveAway,
  noteOlder,
  olderTill,
  noteWork,
  writtenIn,
  holdsBytesOf,
  sameAdded,
} from './added-notes.js'
import { keyedAs, keyMoved, liesAs, overNow, preRunOf, sharers } from './pre-run.js'
import {
  doubtedOwn,
  lastOwnFiles,
  noteKept,
  noteLater,
  noteRan,
  noteWhole,
  dropCut,
  noteOwnFiles,
  dropMade,
  stillDoubted,
  noteStartsClean,
  noteTaken,
  takenMadeGood,
  lastShort,
  noteShort,
  tookFiles,
} from './kept-notes.js'
import { laidRows } from './laid-rows.js'
import { isLocalExecutor } from './local-executor.js'
import { entryHolds, isAddersMark, markAdders } from './miss-save.js'
import { decodeOutputLog } from './output-log.js'
import {
  goneOutputs,
  goneSources,
  heldStarts,
  heldAtStart,
  heldStat,
  keepsOutputs,
  asFirstSeen,
  inputFilesOf,
  stemOf,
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
  if (taskPolicy(args).keepOutputs || (node.addsToOutputsOf ?? []).length > 0)
    noteEmpty(args, hit.outputRows ?? [])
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
  const dirPrefixes = anyOutputs ? markAdders(node, dirPrefixesOf(outputs, wsOutputs)) : null
  // The two sides of an overlapping pair. An ADDITIVE task owns only its
  // recorded rows: its glob also selects the upstream's files it adds beside,
  // so "no strays" is not a claim it can make, and its clean takes the rows,
  // never the glob. The UPSTREAM ignores what its dependants declare they add
  // when it judges its own tree current — an addition below is not a stray —
  // while its glob clean still takes them: the dependant restores or runs after
  // it, by the edge.
  const additive = (node.addsToOutputsOf?.length ?? 0) > 0
  const addedGlobs =
    anyOutputs && node.outputsAddedToBy !== undefined
      ? node.outputsAddedToBy.flatMap((g) => asTrees([g])).map((g) => taskGlob(g))
      : []
  // Of a run of its that did not pass: no later task has seen them.
  const short = addedGlobs.length > 0 ? lastShort(args) : undefined
  const isAddition = (rel: string, root = node.projectDir): boolean =>
    addedGlobs.some((g) => g.match(rel)) && short?.has(path.join(root, rel)) !== true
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
  // An additive task's leftovers the current-tree check found, for its restore.
  let found: Leftovers | undefined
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
      // A stray a dependant's glob could have added is not a stray; a path
      // this entry recorded is never dropped, even where that glob covers
      // the whole tree (strapi's shape: both on `dist`).
      const expectedRels = new Set(projExpected.map((e) => e.path))
      const expectedWsRels = new Set(wsExpected.map((e) => e.path))
      const actualRels = actualAbs
        .map((p) => relPosix(node.projectDir, p))
        .filter((rel) => expectedRels.has(rel) || !isAddition(rel))
      const actualWsRels = actualWsAbs
        .map((p) => relPosix(args.run.workspaceRoot, p))
        .filter((rel) => expectedWsRels.has(rel) || !isAddition(rel, args.run.workspaceRoot))
      const actualDirRels = dirRels(node.projectDir, projTree.emptyDirs).filter(
        (rel) => expectedRels.has(rel) || !isAddition(rel.slice(0, -1)),
      )
      const actualWsDirRels = dirRels(args.run.workspaceRoot, wsTree.emptyDirs).filter(
        (rel) => expectedWsRels.has(rel) || !isAddition(rel.slice(0, -1)),
      )
      const rowsPresent = (
        actual: readonly string[],
        exp: ReadonlyArray<{ path: string }>,
      ): boolean => {
        const have = new Set(actual)
        return exp.every((e) => e.path.endsWith('/') || have.has(e.path))
      }
      const treeMatches = additive
        ? rowsPresent(actualRels, projExpected) && rowsPresent(actualWsRels, wsExpected)
        : setsMatch([...actualRels, ...actualDirRels], projExpected) &&
          setsMatch([...actualWsRels, ...actualWsDirRels], wsExpected)
      if (!treeMatches || additive) walked = { proj: projTree, ws: wsTree }
      if (treeMatches) {
        const endStat = span('output stat')
        skipRestore =
          args.run.cache.memo.isOutputsCurrent(node.projectDir, projExpected) &&
          args.run.cache.memo.isOutputsCurrent(args.run.workspaceRoot, wsExpected)
        // An upstream excuses what its dependants' globs add, but not a file
        // another of its own entries left there (that entry's restore laid
        // it): current by its rows, the tree still held it, and the dependant
        // built over it and saved the result under a key without it.
        if (skipRestore && !additive && addedGlobs.length > 0) {
          const excused = (abs: readonly string[], root: string, held: ReadonlySet<string>) =>
            new Set(abs.map((p) => relPosix(root, p)).filter((r) => !held.has(r)))
          const rels = excused(actualAbs, node.projectDir, expectedRels)
          const wsRels = excused(actualWsAbs, args.run.workspaceRoot, expectedWsRels)
          if (rels.size + wsRels.size > 0) {
            const left = ownLeftovers(
              placeOf(args),
              hash,
              projExpected.map((e) => e.path),
              wsExpected.map((e) => e.path),
              { rels, wsRels },
            )
            if (left.rels.length + left.wsRels.length > 0) skipRestore = false
            // Nor a file a dependant's glob names that no entry of it holds:
            // a stray an unsaved run left, which the restore takes away.
            if (skipRestore) {
              // By path alone: a warm hit asks this of every addition it
              // finds, and a stat each took a warm run over 2,000 of them
              // from 189 to 214 ms (by path, 191).
              const added = addedByEntries(args, true, false)
              const stray = (set: ReadonlySet<string>, root: string) =>
                [...set].some((r) => !added(path.join(root, r)))
              if (stray(rels, node.projectDir) || stray(wsRels, args.run.workspaceRoot))
                skipRestore = false
            }
          }
        }
        // Its rows current, an additive tree is not while a file another of
        // its entries left lies there: the restore takes it away. The
        // snapshot below is then not taken, so `currentHit`, which trusts
        // it, never meets such a tree.
        if (skipRestore && additive) {
          const left = ownLeftovers(
            placeOf(args),
            hash,
            projExpected.map((e) => e.path),
            wsExpected.map((e) => e.path),
            {
              rels: new Set(actualAbs.map((p) => relPosix(node.projectDir, p))),
              wsRels: new Set(actualWsAbs.map((p) => relPosix(args.run.workspaceRoot, p))),
            },
          )
          let above: ReturnType<typeof madeAbove> | null = null
          const spares = (abs: string): boolean =>
            (above === null ? (above = madeAbove(args)) : above)?.(abs) === true
          const mayGo = joined(
            left,
            strays(
              args,
              {
                rels: actualAbs.map((p) => relPosix(node.projectDir, p)),
                wsRels: actualWsAbs.map((p) => relPosix(args.run.workspaceRoot, p)),
              },
              {
                rels: projExpected.map((e) => e.path),
                wsRels: wsExpected.map((e) => e.path),
              },
              false,
              spares,
            ),
          )
          const goes = (root: string) => (r: string) => !spares(path.join(root, r))
          const all = {
            rels: mayGo.rels.filter(goes(node.projectDir)),
            wsRels: mayGo.wsRels.filter(goes(args.run.workspaceRoot)),
          }
          if (all.rels.length + all.wsRels.length > 0) {
            found = all
            skipRestore = false
          } else if (
            leftFolders(
              args,
              [...projTree.emptyDirs, ...wsTree.emptyDirs],
              projExpected.map((e) => e.path),
              wsExpected.map((e) => e.path),
            ).length > 0
          )
            skipRestore = false
        }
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
    // First: it dates a killed run's files back, which would read as a save below.
    // Asked before its notes are written.
    foundIsOwn(args)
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
    // restored met ENOENT on 153,336 of 204,411 reads. An ADDITIVE task owns
    // only its rows: the restore rewrites those and takes away what another
    // of its entries left (`ownLeftovers`).
    const walkArgs = { special: 'later', clearing: true } as const
    let foundRels: string[] = []
    let foundWsRels: string[] = []
    let staleRels: string[] = []
    let staleWsRels: string[] = []
    let staleDirs: string[] = []
    let staleWsDirs: string[] = []
    // The output heads the walk found absent: the copy lays them unasked.
    let absent: ReadonlySet<string> | undefined
    // An additive task's files another of its entries left that this one
    // does not hold: a restore of this entry alone left them, so the tree
    // held a file no run of this key writes.
    let leftovers: Leftovers | undefined
    // Those that block no rename: they go once the entry is laid.
    let after: Leftovers | undefined
    // Empty ones the entry or an upstream holds stay as the last file in one goes.
    const keptFolders = (): ReadonlySet<string> =>
      new Set([
        ...upstreamFolders(args),
        ...heldRels
          .filter((r) => r.endsWith('/'))
          .map((r) => path.join(node.projectDir, r.slice(0, -1))),
        ...heldWsRels
          .filter((r) => r.endsWith('/'))
          .map((r) => path.join(args.run.workspaceRoot, r.slice(0, -1))),
      ])
    let empties: readonly string[] = []
    // What lay there before an additive task's restore.
    let beside: readonly string[] | undefined
    const clearLeft = async ({ rels, wsRels }: Leftovers): Promise<void> => {
      const { committed } = cleanArgs
      if (rels.length > 0)
        await cleanOutputPaths({
          projectDir: node.projectDir,
          rels,
          outputs,
          committed,
          keep: keptFolders(),
        })
      if (wsRels.length > 0)
        await cleanOutputPaths({
          projectDir: args.run.workspaceRoot,
          rels: wsRels,
          outputs: wsOutputs,
          committed: wsCleanArgs.committed,
          keep: keptFolders(),
        })
    }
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
      // Beside a step that keeps its folder, what a later one made of a page it took.
      const overlapping = args.run.overlapping?.get(node.id) ?? []
      const stayed =
        overlapping.length > 0 && taskPolicy(args).keepOutputs
          ? await Promise.all([node, ...overlapping].map((a) => madeOfTaken(args, a)))
          : []
      const itsOwn = stayed.length > 0 ? entriesHold(args, node, false) : undefined
      // Of a run that saved none its note tells: a record of that page, by its name.
      const wrote = stayed.length > 0 ? wroteLast(args.run, node, true) : undefined
      const madeOf = stayed.length > 0 ? await renamedBy(args, node, true) : undefined
      // Its entries also name a page a later one made, once it has written into that.
      const theirOwn = await Promise.all(overlapping.map((a) => renamedBy(args, a, true)))
      // The making moved there since: that step's record tells of it, and an entry names it still.
      // Where all goes, a step that starts clean makes its own again, so none of its stay here.
      const gave = overlapping
        .filter((a) => additive || keepsOutputs(a, args.run.cleanOutputs))
        .map((a) => gaveAway(args.run, node, a, true))
      const renamed = (abs: string): boolean =>
        theirOwn.some((is) => is(abs)) ||
        gave.some((to) => to(abs)) ||
        (stayed.some((is) => is(abs)) &&
          itsOwn?.(abs) !== true &&
          (wrote?.(abs) !== true || madeOf?.(abs) === true))
      if (!additive) {
        // A file of a dependant that is not in this run stays: nothing here lays
        // it again, and a committed record that names it stays too.
        const outside = (node.outsideAdders ?? [])
          .filter((a) => a.config.cache === true)
          .map((a) => entriesHold(args, a))
        // Not one of the entry laid here before this one: its source went, and that dependant
        // only wrote into it. Under another command it may have made what that dependant makes now.
        const before =
          outside.length > 0
            ? laidLast(args.run.workspaceRoot, node.id, taskEntryHashes(args.run.cache, node.id))
            : undefined
        const wasOwn =
          before === undefined || before === hash || underAnother(args, hash)
            ? undefined
            : entriesHold(args, node, false, (h) => h === before)
        const beside = keptBeside(args)
        // This task's own, though that step wrote it again: an entry names it, or the note of a
        // run that saved none.
        const once = beside === undefined ? undefined : entriesHold(args, node, false)
        const left = beside === undefined ? undefined : lastOwnFiles(args)
        // Of files that lay there before any note, that run could not tell its own from that step's.
        const doubted = beside === undefined ? undefined : doubtedOwn(args)
        const made = taskPolicy(args).keepOutputs ? madeByAwayUncached(args) : undefined
        // Under another command this task may have made them itself (`awayStays`).
        const away = made !== undefined && !underAnother(args, hash) ? made : undefined
        let theirs = (abs: string): boolean =>
          short?.has(abs) !== true &&
          ((outside.some((holds) => holds(abs)) && wasOwn?.(abs) !== true) ||
            away?.(abs) === true ||
            renamed(abs) ||
            (beside?.(abs) === true &&
              once?.(abs) !== true &&
              (left?.has(abs) !== true || doubted?.has(abs) === true)))
        const poppedTo = (root: string, rels: readonly string[]): void => {
          const pages = pagesOfPopped(
            args,
            rels.map((r) => path.join(root, r)),
          )
          const before = theirs
          if (pages !== undefined) theirs = (abs) => before(abs) || pages(abs)
        }
        const all = { ...walkArgs, ...cleanArgs }
        const wsAll = { ...walkArgs, ...wsCleanArgs }
        const untold = await mayBeUntold(args, async () => [
          ...(outputs.length === 0 ? [] : (walked?.proj ?? (await resolveOutputTree(all))).files),
          ...(wsOutputs.length === 0
            ? []
            : (walked?.ws ?? (await resolveWorkspaceOutputTree(wsAll))).files),
        ])
        if (untold !== undefined) {
          const before = theirs
          theirs = (abs) => before(abs) || (short?.has(abs) !== true && untold(abs))
        }
        // One a later step made since, whose record stays here: an old entry of this one names it.
        const lessTheirs = async (): Promise<void> => {
          const absOf = (rels: readonly string[], wsRels: readonly string[]): string[] => [
            ...rels.map((r) => path.join(node.projectDir, r)),
            ...wsRels.map((r) => path.join(args.run.workspaceRoot, r)),
          ]
          const goes = new Set(absOf(staleRels, staleWsRels))
          if (goes.size === 0 || overlapping.length === 0) return
          const keeps = taskPolicy(args).keepOutputs
          const last = wroteLast(args.run, node)
          const kept = new Set<string>()
          const others: { readonly id: string; readonly its: readonly string[] }[] = []
          const all = overlapping.map((a) => wroteLast(args.run, a, true))
          for (const [i, a] of overlapping.entries()) {
            // One this one made till then, its note may name still.
            const gave = gaveAway(args.run, node, a)
            const made = all[i]!
            const its = [...goes].filter((f) => made(f) === true && (last(f) === false || gave(f)))
            if (its.length === 0) continue
            // With one all that step made: it may be its record. Else it makes them all again.
            const makes = keeps
              ? await makesStill(args, a)
              : absOf(foundRels, foundWsRels).some((f) => !goes.has(f) && made(f) === true)
                ? () => true
                : NO_PAGE
            if (its.some(makes)) for (const f of its) kept.add(f)
            else others.push({ id: a.id, its })
          }
          // Nor what a step made of a page of one with files left here: its record may be among them.
          let rest = others
          for (let before = -1; rest.length > 0 && before !== rest.length;) {
            before = rest.length
            const lie = absOf(foundRels, foundWsRels).filter((f) => !goes.has(f) || kept.has(f))
            const left = all.filter((made) => lie.some((f) => made(f) === true))
            rest = rest.filter(({ id, its }) => {
              const took = [...tookAs(args.run.workspaceRoot, id).keys()]
              if (!took.some((f) => left.some((of) => of(f)))) return true
              for (const f of its) kept.add(f)
              return false
            })
          }
          if (kept.size === 0) return
          staleRels = staleRels.filter((r) => !kept.has(path.join(node.projectDir, r)))
          staleWsRels = staleWsRels.filter((r) => !kept.has(path.join(args.run.workspaceRoot, r)))
        }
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
          respellOwn(node.projectDir, heldRels, [], cleanArgs.committed)
          poppedTo(node.projectDir, foundRels)
          const blocking = inTheWay(foundRels, heldRels)
          staleRels = notHeld(foundRels, heldRels).filter(
            (f) => !blocking.has(f) && !theirs(path.join(node.projectDir, f)),
          )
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
          respellOwn(args.run.workspaceRoot, heldWsRels, [], wsCleanArgs.committed)
          poppedTo(args.run.workspaceRoot, foundWsRels)
          const blocking = inTheWay(foundWsRels, heldWsRels)
          staleWsRels = notHeld(foundWsRels, heldWsRels).filter(
            (f) => !blocking.has(f) && !theirs(path.join(args.run.workspaceRoot, f)),
          )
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
        await lessTheirs()
      } else {
        leftovers = found ?? ownLeftovers(placeOf(args), hash, heldRels, heldWsRels)
        const rowsAbove = upstreamRows(args)
        const made = madeAbove(args)
        const wrote = await wroteAbove(args)
        const back = await backAbove(args)
        const named = namedBeside(args)
        const spared = (abs: string): boolean =>
          made?.(abs) === true || wrote?.(abs) === true || back?.(abs) === true || named(abs)
        const stays = (abs: string): boolean => rowsAbove?.(abs) === true || spared(abs)
        leftovers = {
          rels: leftovers.rels.filter((r) => !stays(path.join(node.projectDir, r))),
          wsRels: leftovers.wsRels.filter((r) => !stays(path.join(args.run.workspaceRoot, r))),
        }
        empties = [...(walked?.proj.emptyDirs ?? []), ...(walked?.ws.emptyDirs ?? [])]
        beside = [...(walked?.proj.files ?? []), ...(walked?.ws.files ?? [])]
        if (found === undefined && upstreamHeld(args) !== undefined) {
          const proj =
            walked?.proj ??
            (outputs.length > 0
              ? await resolveOutputTree({ ...walkArgs, ...cleanArgs })
              : undefined)
          const ws =
            walked?.ws ??
            (wsOutputs.length > 0
              ? await resolveWorkspaceOutputTree({ ...walkArgs, ...wsCleanArgs })
              : undefined)
          empties = [...(proj?.emptyDirs ?? []), ...(ws?.emptyDirs ?? [])]
          beside = [...(proj?.files ?? []), ...(ws?.files ?? [])]
          leftovers = joined(
            leftovers,
            strays(
              args,
              {
                rels: (proj?.files ?? []).map((f) => relPosix(node.projectDir, f)),
                wsRels: (ws?.files ?? []).map((f) => relPosix(args.run.workspaceRoot, f)),
              },
              { rels: heldRels, wsRels: heldWsRels },
              true,
              spared,
            ),
          )
        }
        // One file with the entry's own, on a Mac's disk: cleared, it took that along.
        leftovers = {
          rels: noTwins(node.projectDir, leftovers.rels, heldRels).filter(
            (r) => !renamed(path.join(node.projectDir, r)),
          ),
          wsRels: noTwins(args.run.workspaceRoot, leftovers.wsRels, heldWsRels).filter(
            (r) => !renamed(path.join(args.run.workspaceRoot, r)),
          ),
        }
        const blocking = {
          rels: inTheWay(leftovers.rels, heldRels),
          wsRels: inTheWay(leftovers.wsRels, heldWsRels),
        }
        await clearLeft({ rels: [...blocking.rels], wsRels: [...blocking.wsRels] })
        // What is there still no entry of this task's names: a file a later task
        // added in the folder, an empty folder. A command would clear it too.
        const clearWay = async (
          root: string,
          held: readonly string[],
          globs: readonly string[],
          committed: (abs: string) => boolean,
          walk: () => ReturnType<typeof resolveOutputTree>,
        ): Promise<string[]> => {
          // Not known what the tasks above laid: the restore says what is in its way.
          const above = upstreamLaid(args)
          if (above === undefined || !isBlocked(root, held)) return []
          const tree = await walk()
          const found = tree.files.filter((f) => !above(f))
          const rels = [
            ...inTheWay(
              found.map((f) => relPosix(root, f)),
              held,
            ),
          ]
          const emptyDirs = splitDirs(root, tree.emptyDirs, held).blocking
          if (rels.length + emptyDirs.length > 0)
            await cleanOutputPaths({ projectDir: root, rels, outputs: globs, committed, emptyDirs })
          return rels
        }
        foundRels = await clearWay(node.projectDir, heldRels, outputs, cleanArgs.committed, () =>
          resolveOutputTree({ ...walkArgs, ...cleanArgs }),
        )
        foundWsRels = await clearWay(
          args.run.workspaceRoot,
          heldWsRels,
          wsOutputs,
          wsCleanArgs.committed,
          () => resolveWorkspaceOutputTree({ ...walkArgs, ...wsCleanArgs }),
        )
        after = {
          rels: leftovers.rels.filter((r) => !blocking.rels.has(r)),
          wsRels: leftovers.wsRels.filter((r) => !blocking.wsRels.has(r)),
        }
        const above = heldFor(args)?.namesOf
        respellOwn(node.projectDir, heldRels, after.rels, cleanArgs.committed, above)
        respellOwn(args.run.workspaceRoot, heldWsRels, after.wsRels, wsCleanArgs.committed, above)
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
      if (after !== undefined) {
        await clearLeft(after)
        const left = leftFolders(args, empties, heldRels, heldWsRels)
        const keep = keptFolders()
        for (const [root, outs] of [
          [node.projectDir, outputs],
          [args.run.workspaceRoot, wsOutputs],
        ] as const)
          if (left.length > 0 && outs.length > 0)
            await cleanOutputPaths({
              projectDir: root,
              rels: [],
              outputs: outs,
              emptyDirs: left.map((d) => relPosix(root, d)),
              keep,
            })
      }
      const gone = [
        ...staleRels.map((r) => path.join(node.projectDir, r)),
        ...staleWsRels.map((r) => path.join(args.run.workspaceRoot, r)),
      ]
      if (staleRels.length + staleDirs.length + staleWsRels.length + staleWsDirs.length > 0)
        tookFiles(args, wholeAdders(args, gone))
      noteTakenFrom(args, gone)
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
        ...((node.outputsAddedToBy?.length ?? 0) > 0 ? { atEnd: true } : {}),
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
      args.run.gitFilesCache?.markOutputsChanged(node.projectDir, [
        ...foundRels,
        ...heldRels,
        ...(leftovers?.rels ?? []),
      ])
    }
    if (wsOutputs.length > 0) {
      args.run.gitFilesCache?.markWorkspaceOutputsChanged(args.run.workspaceRoot, [
        ...foundWsRels,
        ...heldWsRels,
        ...(leftovers?.wsRels ?? []),
      ])
    }
    if (beside !== undefined) {
      const own = new Set([
        ...heldRels.map((r) => path.join(node.projectDir, stripTrailingSlash(r))),
        ...heldWsRels.map((r) => path.join(args.run.workspaceRoot, stripTrailingSlash(r))),
      ])
      noteBeside(
        args,
        beside.filter((f) => !own.has(f)),
      )
    }
  }
  if (!skipRestore && anyOutputs) takenMadeGood(args)
  noteAsAdder(args)
  if (anyOutputs) noteLaidBeside(args, hash)
  if (additive && !skipRestore) noteLaidStamps(args, hash, hit)
  if (additive) notePagesThere(args, hash)
  // What lies here is this entry's now, not the last command's.
  if (!skipRestore && anyOutputs) dropMade(args)
  if (addedGlobs.length > 0) noteShort(args, [])
  if (!skipRestore && anyOutputs) noteRan(args, hash, false)
  if (!skipRestore && additive && !taskPolicy(args).keepOutputs)
    await noteSourcesOf(args, undefined, true)
  const laidFiles = (): string[] => filesOf(args, node, hit.outputRows ?? [])
  if (!skipRestore && anyOutputs && (sharers(args).length > 0 || sharedOnce(args.run, node.id))) {
    // A page of its entry that a later step makes since is no work of this one's.
    const gave = (args.run.overlapping?.get(node.id) ?? []).map((a) => gaveAway(args.run, node, a))
    noteWork(
      args.run,
      node,
      sharers(args),
      laidFiles(),
      (f) => !gave.some((to) => to(f)),
      undefined,
      true,
      args.run.overlapping?.get(node.id),
    )
  }
  if (!skipRestore && anyOutputs && taskPolicy(args).keepOutputs) {
    const laid = laidFiles()
    noteOwnFiles(args, laid)
    const own = new Set(laid)
    stillDoubted(args, (f) => !own.has(f))
  }
  noteLater(args, false)
  noteWhole(args, hash)
  if (taskPolicy(args).keepOutputs) dropCut(args)
  return hitOutcome(restore, !skipRestore && anyOutputs)
}

/**
 * Whether a file is one the entries its upstreams it adds to hold, or a
 * committed one, for an additive task; undefined when the outcome of one
 * of those is unknown: neither a direct upstream nor one a task between
 * them saw end (`noteUpstreams`). One with no rows to ask (uncached, or it ran
 * this run: a run's rows are saved only at its end) holds what its globs
 * name. A found file neither held is one an earlier
 * run of this task left with no entry to vouch for it (`--no-cache`, a DTE
 * landing): its own, so a miss saves it and a hit of another key takes it
 * away (2026-12-03). A dependant's additions to this task's outputs are
 * held too, by its globs.
 */
export function upstreamHeld(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  return heldFor(args)?.held
}

/**
 * Of the files `upstreamHeld` holds, whether one is held only by the globs
 * of an upstream with no rows to ask: its file, or one an earlier run of
 * this task left, and no entry can tell which.
 */
export function upstreamUnsure(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  return heldFor(args)?.unsure
}

/** Whether this task's last run, one that saved no entry, added the file, and nobody wrote it since. */
export function addedLast(args: ExecuteArgs): (abs: string) => boolean {
  let last: ReadonlyMap<string, string> | undefined
  return (abs) => {
    last ??= lastAdded(args.run.workspaceRoot, args.node.id)
    const was = last.get(abs)
    const st = was === undefined ? undefined : heldStat(abs)
    return st !== undefined && sameAdded(was!, abs, st)
  }
}

/**
 * Whether an upstream this task adds to holds a file, a later task's
 * additions left out: before a run, those are an earlier run's.
 */
export function upstreamOwns(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  return heldFor(args)?.upstreams
}

/**
 * Whether no task this one adds to made the file; undefined where it adds to none.
 * One that git holds is never said to be free of them, but `gits`.
 */
export function notUpstreams(
  args: ExecuteArgs,
  gits = false,
): ((abs: string) => boolean) | undefined {
  const held = heldFor(args)
  return gits ? held?.noneAbove : held?.notUpstreams
}

/** The tasks this one adds to that ran here this run; none where one of them was a hit. */
export function ranAbove(args: ExecuteArgs): string[] {
  const seen = seenOf.get(args.run)
  const above = (args.node.addsToOutputsOf ?? []).map((id) => seen?.get(id))
  return above.every((o) => o !== undefined && !isCacheHit(o.status))
    ? above.map((o) => o!.node.id)
    : []
}

/** Whether a task this one adds to laid the file; undefined where it adds to none. */
export function upstreamLaid(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  return heldFor(args)?.laid
}

/** Whether the entry an upstream's outcome this run stands on holds the file; undefined where none is asked. */
export function upstreamRows(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  return heldFor(args)?.rows
}

/** Whether an empty folder is an upstream's; undefined when none can be told. */
export function folderAbove(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  return heldFor(args)?.folderAbove
}

/**
 * The empty folders the upstreams this one adds to hold by their entries
 * (absolute): one that ran here, by any of its entries.
 */
export function upstreamFolders(args: ExecuteArgs): ReadonlySet<string> {
  return heldFor(args)?.folders ?? new Set()
}

interface Held {
  readonly folders: ReadonlySet<string>
  /** Whether an empty folder is an upstream's (absolute). */
  readonly folderAbove: (abs: string) => boolean
  /** In a row of an upstream's entry of this run. */
  readonly rows: (abs: string) => boolean
  /** The names such rows have for it: other spellings too, on a Mac's disk. */
  readonly namesOf: (abs: string) => readonly string[]
  /** Laid by an upstream this one adds to, by its rows or, with none, its globs. */
  readonly laid: (abs: string) => boolean
  /** Held by an upstream, or committed. */
  readonly upstreams: (abs: string) => boolean
  readonly held: (abs: string) => boolean
  readonly unsure: (abs: string, look?: (abs: string) => Stats | undefined) => boolean
  /** `unsure`, and what this task's last run noted as its own though a later task's globs name it. */
  readonly left: (abs: string) => boolean
  /** No upstream's: none holds it, and each that ran here found it and left it. */
  readonly notUpstreams: (abs: string) => boolean
  /** As `notUpstreams`, for a file git holds too. */
  readonly noneAbove: (abs: string) => boolean
  /** Held by an upstream, or by an entry of a dependant that adds to this task: never a stray. */
  readonly kept: (abs: string) => boolean
}

function heldFor(args: ExecuteArgs): Held | undefined {
  if (heldOf.has(args)) return heldOf.get(args)
  const held = readUpstreamHeld(args)
  heldOf.set(args, held)
  return held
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
 * Whose of `found` a dependant in this run keeps, where its tool's committed
 * record there is one popped from a stash, or started from one: its command
 * goes on from that, and it names each page an entry of its holds.
 */
function pagesOfPopped(
  args: ExecuteArgs,
  found: readonly string[],
): ((abs: string) => boolean) | undefined {
  const { gitFilesCache: git, cache, workspaceRoot, overlapping } = args.run
  const keepers = (overlapping?.get(args.node.id) ?? []).filter(
    (a) => a.config.cache === true && keepsOutputs(a, args.run.cleanOutputs),
  )
  if (git === undefined || git.stagedOids.size === 0 || keepers.length === 0) return undefined
  const names = keepers.map((a) => entriesHold(args, a, false))
  const pages = (abs: string): boolean => names.some((holds) => holds(abs))
  const changed = found.filter((abs) => git.stagedOids.has(abs) && pages(abs))
  const held = heldStarts(git, cache.memo, workspaceRoot, changed)
  return changed.some((abs) => held.get(abs) !== git.stagedOids.get(abs)) ? pages : undefined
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

/** The upstream outcomes each task of a run with an overlapping pair saw, by run, then task id. */
const seenOf = new WeakMap<object, Map<string, TaskOutcome>>()

function seenIn(args: ExecuteArgs): Map<string, TaskOutcome> {
  let seen = seenOf.get(args.run)
  if (seen === undefined) seenOf.set(args.run, (seen = new Map()))
  return seen
}

/** Notes a task's own outcome: a hit after it restored first, and saw none. */
export function noteEnded(args: ExecuteArgs, outcome: TaskOutcome): TaskOutcome {
  seenIn(args).set(outcome.node.id, outcome)
  return outcome
}

/** The key of a task that ended or was a hit in this run, as far as one behind it was told. */
export const keySeen = (args: ExecuteArgs, taskId: string): string | undefined =>
  keyedAs(args.run, taskId) ?? seenIn(args).get(taskId)?.hash

/**
 * Notes the upstream outcomes a task saw, in a run with an overlapping
 * pair, for a dependant further down that adds to one of them
 * (`upstreamHeld`).
 */
export function noteUpstreams(args: ExecuteArgs): void {
  const seen = seenIn(args)
  // A hit restored before its dependencies ended has none of them yet.
  const there = args.upstream.filter((o) => (o as TaskOutcome | undefined) !== undefined)
  for (const o of expandGroupUpstream(there)) seen.set(o.node.id, o)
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
 * The files the entries of `above` hold: tasks up to date or landed here this
 * run. A later writer's entry that a pool or a worker saved names its
 * upstream's files too.
 */
export function heldAbove(args: ExecuteArgs, above: ReadonlySet<string>): ReadonlySet<string> {
  const held = new Set<string>()
  const outcomes = [...(seenOf.get(args.run)?.values() ?? [])].filter((o) => above.has(o.node.id))
  const read = args.run.cache.memo.loadOutputFilesBatch(
    outcomes.flatMap((o) => (isCacheHit(o.status) && o.hash !== undefined ? [o.hash] : [])),
  )
  for (const o of outcomes)
    for (const row of laidRows(args.run.cache, o.node.id) ?? read.get(o.hash ?? '') ?? []) {
      const ws = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      const rel = ws ? row.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : row.path
      held.add(path.join(ws ? args.run.workspaceRoot : o.node.projectDir, rel))
    }
  return held
}

/**
 * Whether a task above this one that starts clean, and so keeps no note of its pages, laid the
 * file: a hit by its entry, one that ran in this run by its globs and the file's time.
 */
export function laidByCleanAbove(args: ExecuteArgs): (abs: string) => boolean {
  const { run, node } = args
  const seen = seenOf.get(run)
  const above = (node.addsToOutputsOf ?? [])
    .flatMap((id) => seen?.get(id) ?? [])
    .filter((o) => !keepsOutputs(o.node, run.cleanOutputs))
  if (above.length === 0) return () => false
  const held = heldAbove(args, new Set(above.map((o) => o.node.id)))
  const ran = above
    .filter((o) => !isCacheHit(o.status))
    .map((o) => globsHold(o.node.projectDir, run.workspaceRoot, o.node.config.outputs))
  const startedMs = onSourceDisk(run.runStartedAtMs)
  return (abs) => {
    if (held.has(abs)) return true
    if (!ran.some((names) => names(abs))) return false
    // Half a page of the stopped run is older: these globs may name that one too.
    const at = lstatOrAbsent(abs)?.ctimeMs ?? 0
    return at + stampGrainMs(at) >= startedMs
  }
}

/**
 * Whether a task of `above` that ran here and keeps its outputs (`clean:
 * false`) made the file in an earlier run, and so did not write it again: its
 * own even where a later writer's entry holds it too. The run's rows are not
 * saved yet, so its earlier entries tell; with no cache, its note of all it made, or its globs.
 */
export function keptAbove(args: ExecuteArgs, above: ReadonlySet<string>): (abs: string) => boolean {
  const { run } = args
  const holds = [...(seenOf.get(run)?.values() ?? [])]
    .filter(
      (o) =>
        above.has(o.node.id) && !isCacheHit(o.status) && keepsOutputs(o.node, run.cleanOutputs),
    )
    .map((o) =>
      o.node.config.cache === true
        ? entriesHold(args, o.node, false)
        : madeByNote(run.workspaceRoot, o.node),
    )
  return (abs) => holds.some((h) => h(abs))
}

/**
 * Whether an uncached step that adds here and keeps its outputs made a file, by its notes:
 * its tool may go by a record of its own (`tsc --incremental`) and write only what changed, so
 * nobody else removes it. Undefined with no such file.
 */
export function keptBeside(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  const steps = uncachedAdders(args)
  if (steps.length === 0) return undefined
  const root = args.run.workspaceRoot
  const notes = steps.flatMap((a) => notesOf(args, a)).filter((n) => n.size > 0)
  // Its notes may leave out some (`.vx/cache` deleted, an upgrade, its tool run by hand): each page
  // its outputs name may be its own, but for those known to be another's.
  const unnoted = steps.map((a) => {
    const names = globsHold(a.projectDir, root, a.config.outputs)
    const theirs = lastTheirs(root, a.id)
    return (f: string): boolean => names(f) && !theirs.has(f)
  })
  // A step after it may only have written into the page (a banner): its entry names that one too.
  const before = (t: TaskNode): boolean => !steps.some((a) => t.addsToOutputsOf?.includes(a.id))
  let named: ReadonlySet<string> | undefined
  // One another step made till now, whose entry names it still.
  let gave: ((abs: string) => boolean)[] | undefined
  const given = (abs: string): boolean =>
    (gave ??= cachedBeside(args).flatMap((t) => steps.map((a) => gaveAway(args.run, t, a)))).some(
      (to) => to(abs),
    )
  return (abs) =>
    notes.some((n) => n.has(abs)) ||
    given(abs) ||
    (unnoted.some((names) => names(abs)) &&
      !(named ??= inEntries(args, cachedBeside(args).filter(before))).has(abs))
}

/**
 * Which pages an uncached step behind this one may make by now, where nothing is noted of it any
 * more (`.vx/cache` deleted, a clone given an old folder) and one of `found` no entry names is
 * there: perhaps its tool's record, which calls also those done that an entry of this one names.
 * Not one of this task's whose source, by its name, is gone.
 */
export async function mayBeUntold(
  args: ExecuteArgs,
  found: () => Promise<readonly string[]>,
): Promise<((abs: string) => boolean) | undefined> {
  if (args.node.config.cache !== true) return undefined
  const root = args.run.workspaceRoot
  const steps = uncachedAdders(args)
    .filter((a) => lastMade(root, a.id) === undefined && lastAdded(root, a.id).size === 0)
    .map((a) => ({ a, names: globsHold(a.projectDir, root, a.config.outputs) }))
  if (steps.length === 0) return undefined
  const under = (await found()).filter((f) => steps.some(({ names }) => names(f)))
  if (under.length === 0) return undefined
  const named = inEntries(args, cachedBeside(args))
  if (under.every((f) => named.has(f))) return undefined
  const its = await Promise.all(
    steps.map(async ({ a, names }) => ({ names, sources: await sourcesOf(args, a) })),
  )
  // Its last run tells what is its own.
  const own = lastOwnFiles(args)
  return (abs) =>
    own?.has(abs) !== true &&
    its.some(
      ({ names, sources }) =>
        names(abs) && (!named.has(abs) || sources?.has(stemOf(abs)) !== false),
    )
}

const cachedBeside = ({ node, run }: ExecuteArgs): TaskNode[] =>
  [node, ...(run.overlapping?.get(node.id) ?? [])].filter((t) => t.config.cache === true)

/** Each file (absolute) that an entry of `tasks` names, laid here or not. */
function inEntries({ run }: ExecuteArgs, tasks: readonly TaskNode[]): ReadonlySet<string> {
  const files = new Set<string>()
  for (const { id, projectDir } of tasks)
    for (const rows of run.cache.memo.loadOutputFilesBatch(taskEntryHashes(run.cache, id)).values())
      for (const { path: rel } of rows)
        files.add(
          rel.startsWith(WORKSPACE_OUTPUT_PREFIX)
            ? path.join(run.workspaceRoot, rel.slice(WORKSPACE_OUTPUT_PREFIX.length))
            : path.join(projectDir, rel),
        )
  return files
}

const uncachedAdders = ({ node, run }: ExecuteArgs): TaskNode[] =>
  (run.overlapping?.get(node.id) ?? []).filter(
    (a) => a.config.cache !== true && keepsOutputs(a, run.cleanOutputs),
  )

const notesOf = (
  { run }: ExecuteArgs,
  a: TaskNode,
): { has: (f: string) => boolean; size: number }[] => [
  lastAdded(run.workspaceRoot, a.id),
  lastMade(run.workspaceRoot, a.id)?.made ?? new Set<string>(),
]

/**
 * Whether `a`, a step nothing is noted of (`.vx/cache` deleted, an upgrade), still has files in the
 * folder it shares with the task that took `gone`, and that one does not declare them: it cleared
 * its own pages only.
 */
function keptItsOwn(args: ExecuteArgs, a: TaskNode, gone: readonly string[]): boolean {
  const { run, node } = args
  const root = run.workspaceRoot
  const added = lastAdded(root, a.id)
  if (
    keepsOutputs(node, run.cleanOutputs) ||
    lastMade(root, a.id) !== undefined ||
    lastUnknown(root, a.id) !== undefined ||
    // A first run that was stopped left a note, though not on what it found there.
    (hasAdded(root, a.id) && allNamed(root, a.id)) ||
    gone.some((f) => added.has(f)) ||
    ranElsewhere(root, a.id) ||
    taskEntryHashes(run.cache, a.id).length > 0
  )
    return false
  const its = globsHold(a.projectDir, root, a.config.outputs)
  // Nor what another task that starts clean declares: a stylesheet, say.
  const cleans = [
    node,
    ...(a.addsToOutputsOf ?? []).flatMap((id) => run.laterWriters?.node(id) ?? []),
  ]
    .filter((o) => !keepsOutputs(o, run.cleanOutputs))
    .map((o) => globsHold(o.projectDir, root, o.config.outputs))
  // The topmost folder both write under: its pages may lie in another one below it.
  const tops = new Set<string>()
  for (const f of gone.filter(its)) {
    let top = path.dirname(f)
    for (
      let up = path.dirname(top);
      up !== top && its(path.join(up, path.basename(f)));
      up = path.dirname(up)
    )
      top = up
    tops.add(top)
  }
  const holdsOne = (dir: string): boolean => {
    let found
    try {
      found = readdirSync(dir, { withFileTypes: true })
    } catch {
      return false // It went with its last page.
    }
    return found.some((e) => {
      const f = path.join(dir, e.name)
      return e.isDirectory() ? holdsOne(f) : its(f) && !cleans.some((holds) => holds(f))
    })
  }
  return [...tops].some(holdsOne)
}

/**
 * Of those, the ones that made none of `gone` and hold all they made: told to start clean, they
 * would lose it. A file under a step's outputs that nobody is known to have made may be its own.
 */
export function wholeAdders(args: ExecuteArgs, gone: readonly string[]): ReadonlySet<string> {
  const steps = uncachedAdders(args)
  if (steps.length === 0) return new Set()
  const root = args.run.workspaceRoot
  const kept = keptAsOwn(args, args.node)
  const short = lastShort(args)
  const own = (f: string): boolean => short.has(f) || kept(f)
  const made = lastMade(root, args.node.id)?.made
  const others = args.run.overlapping?.get(args.node.id) ?? []
  let entryPages: ReadonlySet<string> | undefined
  // An entry of a cached step names it.
  const saved = (f: string): boolean => (entryPages ??= inEntries(args, cachedBeside(args))).has(f)
  const whole = steps.filter((a) => {
    if (keptItsOwn(args, a, gone)) return true
    const last = lastMade(root, a.id)
    const added = lastAdded(root, a.id)
    const names = globsHold(a.projectDir, root, a.config.outputs)
    // For sure another's: also one of a task that is out of the config by now.
    const theirs = lastTheirs(root, a.id)
    const noneIts = (): boolean =>
      gone.every((f) => !added.has(f) && (!names(f) || theirs.has(f) || saved(f)))
    // One cached till now: its entries do.
    const entries = taskEntryHashes(args.run.cache, a.id).length > 0
    const all = [...added.keys(), ...(last?.made ?? [])]
    // One is gone, by hand perhaps. A clean start brings it back only where the step's record, a
    // file of its own beside the folder, goes too: else its tool takes the rest for built.
    if (all.some((f) => lstatOrAbsent(f) === undefined)) {
      const shared = [args.node, ...others.filter((o) => o !== a)].map((o) =>
        globsHold(o.projectDir, root, o.config.outputs),
      )
      if (all.some((f) => !shared.some((holds) => holds(f)))) return false
    }
    // Its last run was a worker's: its notes tell of an older one.
    if (ranElsewhere(root, a.id)) return noneIts()
    // Stopped, or with no word on all it made: only what is surely another's is none of its.
    const untold = !entries && !(hasAdded(root, a.id) && allNamed(root, a.id))
    if (last === undefined ? untold : last.running) {
      return noneIts()
    }
    const known = (f: string): boolean =>
      own(f) || made?.has(f) === true || others.some((o) => o !== a && keptAsOwn(args, o)(f))
    // One it found in its first run is this step's where that one's own note says so.
    const maybe = (f: string): boolean =>
      last?.unknown.has(f) ? !saved(f) && made?.has(f) !== true && !own(f) : !known(f)
    if (gone.some((f) => names(f) && !theirs.has(f) && maybe(f))) return false
    const notes = notesOf(args, a)
    const held = entries ? entriesHold(args, a, false) : undefined
    const its = (f: string): boolean => held?.(f) === true || notes.some((n) => n.has(f))
    // Its first run may have written none, and found its pages there in doubt.
    const some = entries || notes.some((n) => n.size > 0) || (last?.unknown.size ?? 0) > 0
    return some && !gone.some(its)
  })
  return new Set(whole.map((a) => a.id))
}

/** Whether an uncached keeper made a file, by its note of all it made; with none, by its globs. */
export function madeByNote(root: string, node: TaskNode): (abs: string) => boolean {
  const last = lastMade(root, node.id)
  return last === undefined || last.running
    ? globsHold(node.projectDir, root, node.config.outputs)
    : (abs) => last.made.has(abs) || last.unknown.has(abs)
}

/**
 * After an additive task's entry landed from the machine that ran
 * it: takes away what that machine's tree never held, as a hit's restore
 * does (`strays`). The landing spares every file an upstream's glob
 * covers, so one an earlier unsaved run left here, whose entry this
 * machine no longer has, stayed beside the new files (2026-12-03).
 */
export async function sweepLanded(args: ExecuteArgs): Promise<void> {
  const { node } = args
  if ((node.addsToOutputsOf?.length ?? 0) === 0) return
  const rows = laidRows(args.run.cache, node.id)
  if (rows === undefined) return
  const outputs = node.config.outputs?.files ?? []
  const wsOutputs = node.config.outputs?.workspaceFiles ?? []
  const nested = args.outputNestedDirs ?? args.nestedProjectDirs
  const projCommitted = committedFiles(args.run.gitFilesCache, node.projectDir)
  const wsCommitted = committedFiles(args.run.gitFilesCache, args.run.workspaceRoot)
  const walk = {
    inputs: {
      projectDir: node.projectDir,
      workspaceRoot: args.run.workspaceRoot,
      declared: node.config.inputs,
    },
    special: 'later',
    clearing: true,
  } as const
  const [proj, ws] = await Promise.all([
    outputs.length > 0
      ? resolveOutputTree({
          projectDir: node.projectDir,
          outputs,
          nestedProjectDirs: nested,
          ...walk,
        })
      : undefined,
    wsOutputs.length > 0
      ? resolveWorkspaceOutputTree({
          workspaceRoot: args.run.workspaceRoot,
          outputs: wsOutputs,
          ...walk,
        })
      : undefined,
  ])
  const prefix = WORKSPACE_OUTPUT_PREFIX
  const left = strays(
    args,
    {
      rels: (proj?.files ?? []).map((f) => relPosix(node.projectDir, f)),
      wsRels: (ws?.files ?? []).map((f) => relPosix(args.run.workspaceRoot, f)),
    },
    {
      rels: rows.filter((r) => !r.path.startsWith(prefix)).map((r) => r.path),
      wsRels: rows.filter((r) => r.path.startsWith(prefix)).map((r) => r.path.slice(prefix.length)),
    },
  )
  // The save reads each as a removal a hit makes too, not the command's.
  const taken = new Set([
    ...left.rels.map((r) => path.join(node.projectDir, r)),
    ...left.wsRels.map((r) => path.join(args.run.workspaceRoot, r)),
  ])
  if (taken.size > 0) sweptOf.set(args, taken)
  const keep = new Set([
    ...upstreamFolders(args),
    ...rows
      .filter((r) => r.path.endsWith('/'))
      .map((r) =>
        r.path.startsWith(prefix)
          ? path.join(args.run.workspaceRoot, r.path.slice(prefix.length, -1))
          : path.join(node.projectDir, r.path.slice(0, -1)),
      ),
  ])
  if (left.rels.length > 0)
    await cleanOutputPaths({
      projectDir: node.projectDir,
      rels: left.rels,
      outputs,
      committed: projCommitted,
      keep,
    })
  if (left.wsRels.length > 0)
    await cleanOutputPaths({
      projectDir: args.run.workspaceRoot,
      rels: left.wsRels,
      outputs: wsOutputs,
      committed: wsCommitted,
      keep,
    })
}

/** The files `sweepLanded` took away, by task execution. */
const sweptOf = new WeakMap<ExecuteArgs, ReadonlySet<string>>()

/** Whether `sweepLanded` took `abs` away for this task execution: a hit takes it too. */
export function sweptAway(args: ExecuteArgs, abs: string): boolean {
  return sweptOf.get(args)?.has(abs) === true
}

/** One answer per task execution: a hit asks it from the check and the restore. */
const heldOf = new WeakMap<ExecuteArgs, Held | undefined>()

function readUpstreamHeld(args: ExecuteArgs): Held | undefined {
  const { node } = args
  // A dependant's additions are told by its globs, read from either root:
  // the globs of a workspace-wide side are rebased to it.
  const added = (node.outputsAddedToBy ?? []).flatMap((g) => asTrees([g])).map((g) => taskGlob(g))
  const isAddition = (abs: string): boolean => {
    if (added.length === 0) return false
    const rel = relPosix(node.projectDir, abs)
    const wsRel = relPosix(args.run.workspaceRoot, abs)
    return added.some(
      (g) =>
        (!rel.startsWith('../') && g.match(rel)) || (!wsRel.startsWith('../') && g.match(wsRel)),
    )
  }
  const ids = new Set(node.addsToOutputsOf)
  const deps = new Map<string, TaskOutcome>()
  const there = args.upstream.filter((o) => (o as TaskOutcome | undefined) !== undefined)
  for (const o of expandGroupUpstream(there)) if (ids.has(o.node.id)) deps.set(o.node.id, o)
  // One it adds to beyond its direct upstreams (gen → mid → post, post's
  // files inside gen's tree): as a task between them saw it end.
  for (const id of ids) {
    const o = deps.has(id) ? undefined : seenOf.get(args.run)?.get(id)
    if (o !== undefined) deps.set(id, o)
  }
  if (ids.size === 0 || deps.size !== ids.size) return undefined
  // A hit's rows hold what it laid; so do those of one another machine ran,
  // whose entry landed here this run: its worker's tree, not this disk, made them.
  const laid = (d: TaskOutcome) =>
    isCacheHit(d.status) ? undefined : laidRows(args.run.cache, d.node.id)
  const hits = [...deps.values()].filter(
    (d) => (isCacheHit(d.status) || laid(d) !== undefined) && d.hash !== undefined,
  )
  const read = args.run.cache.memo.loadOutputFilesBatch(hits.map((d) => d.hash!))
  const held = new Set<string>()
  const folders = new Set<string>()
  const dirs: string[] = []
  // An upstream with no rows to ask (uncached, or it ran this run, whose
  // rows are saved at the run's end) holds whatever its globs name.
  const named: { holds: (abs: string) => boolean; d: TaskOutcome }[] = []
  for (const d of deps.values()) {
    const rows = d.hash === undefined ? undefined : (laid(d) ?? read.get(d.hash))
    // A hit whose entry is here and holds no file laid none, whatever its globs name.
    if (
      isCacheHit(d.status) &&
      (rows?.length ?? 0) === 0 &&
      taskEntryHashes(args.run.cache, d.node.id).includes(d.hash!)
    )
      continue
    if (!hits.includes(d) || rows === undefined || rows.length === 0) {
      for (const f of foldersNamed(args, d.node)) folders.add(f)
      named.push({
        holds: globsHold(d.node.projectDir, args.run.workspaceRoot, d.node.config.outputs),
        d,
      })
      continue
    }
    for (const row of rows) {
      const ws = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      const rel = ws ? row.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : row.path
      const at = path.join(ws ? args.run.workspaceRoot : d.node.projectDir, stripTrailingSlash(rel))
      held.add(at)
      if (rel.endsWith('/')) folders.add(at)
      // A linked directory holds what lies under it. A plain one was empty
      // when it was saved: a file in it now is another task's.
      if (row.mode === LINK_MODE) dirs.push(at + path.sep)
    }
  }
  const projCommitted = committedFiles(args.run.gitFilesCache, node.projectDir)
  const wsCommitted = committedFiles(args.run.gitFilesCache, args.run.workspaceRoot)
  const namesOf = spelledIn(() => held)
  const sure = (abs: string): boolean =>
    namesOf(abs).length > 0 ||
    dirs.some((d) => abs.startsWith(d)) ||
    projCommitted(abs) ||
    wsCommitted(abs)
  // A file a dependant's globs name is its addition only when an entry of
  // that dependant holds it as it is: else it may be one an earlier run of
  // this task left (the store that held its rows lost them).
  const addersHold = addedByEntries(args, false)
  const byGlobs = (abs: string): boolean => named.some((n) => n.holds(abs))
  // An uncached dependant's globs say so of a page this task's last run left too.
  let last: ReadonlySet<string> | undefined
  const leftOwn = (abs: string): boolean =>
    keepsOutputs(node, args.run.cleanOutputs) && (last ??= lastOwnFiles(args) ?? new Set()).has(abs)
  // Unsure of a file only when every such upstream naming it ran here,
  // found it before it ran and left it as it was, and none of its own
  // entries holds it as it is (an incremental `tsc`'s file): one it wrote
  // this run, or ran elsewhere, stays its own.
  const left = new Map<string, ReturnType<typeof leftAloneBy>>()
  const leftBy = (d: TaskOutcome): ReturnType<typeof leftAloneBy> => {
    let f = left.get(d.node.id)
    if (f === undefined) left.set(d.node.id, (f = leftAloneBy(args, d)))
    return f
  }
  const noneNames = (abs: string): boolean => named.every((n) => !n.holds(abs) || leftBy(n.d)(abs))
  let own: ReadonlySet<string> | undefined
  const folderAbove = (abs: string): boolean => {
    if (namesOf(abs).length > 0) return true
    const by = named.filter((n) => n.holds(abs))
    if (by.length === 0) return false
    // One that ran here cleared the folders it found first, unless it keeps its
    // own: then this task's entries tell, and those of that one.
    own ??= foldersNamed(args)
    return (
      !own.has(abs) ||
      by.some(
        ({ d }) =>
          !keepsOutputs(d.node, args.run.cleanOutputs) || foldersNamed(args, d.node).has(abs),
      )
    )
  }
  const rows = (abs: string): boolean =>
    namesOf(abs).length > 0 || dirs.some((d) => abs.startsWith(d))
  // An uncached dependant's globs name this task's own files too. Nothing noted (a cache
  // cleaned beside a kept folder), they are no proof: saved as that one's, an entry of this
  // task held none of its files.
  let proofs: ((abs: string) => boolean)[] | undefined
  let stamped: ReadonlyMap<string, string> | undefined
  const addersProve = (abs: string): boolean => {
    stamped ??= lastStamped(args.run.workspaceRoot, node.id)
    proofs ??= (args.run.overlapping?.get(node.id) ?? []).map((a) => {
      if (a.config.cache === true) {
        // After a run that saved nothing its note alone names them: as it left them, since a page a
        // step wrote again may have moved to this one.
        const added = lastAdded(args.run.workspaceRoot, a.id)
        const held = entriesHold(args, a)
        const lies = (f: string): boolean => {
          const was = added.get(f)
          const st = was === undefined ? undefined : heldStat(f)
          return st !== undefined && sameAdded(was!, f, st)
        }
        // Or as a step behind that one (a banner) left it, which wrote into it.
        const behind = (args.run.overlapping?.get(a.id) ?? []).map((b) =>
          lastStamped(args.run.workspaceRoot, b.id),
        )
        const named = entriesHold(args, a, false)
        const moved = movedBy(args.run.workspaceRoot, a.id)
        const its = (f: string): boolean =>
          (added.has(f) || moved.has(f) || named(f)) && stamped?.has(f) !== true && !mayBeOwn(f)
        const stampedOver = (f: string): boolean => {
          if (!behind.some((files) => files.has(f)) || !its(f)) return false
          const st = heldStat(f)
          return st !== undefined && behind.some((files) => holdsBytesOf(files.get(f) ?? '', f, st))
        }
        return (f) => lies(f) || held(f) || stampedOver(f)
      }
      if (!ranElsewhere(args.run.workspaceRoot, a.id)) {
        const noted = lastAdded(args.run.workspaceRoot, a.id)
        // One a step behind that one wrote again (a banner) is in this note alone. Of a source of
        // that one: another may have moved to this one since.
        const last = lastMade(args.run.workspaceRoot, a.id)
        const made = last?.running === false ? last.made : new Set<string>()
        const sources = lastSources(args.run.workspaceRoot, a.id)
        // Or by its note of what it made of a page it removed.
        const moved = movedBy(args.run.workspaceRoot, a.id)
        const its = (f: string): boolean =>
          made.has(f) && (moved.has(f) || sources.has(stemOf(f))) && stamped?.has(f) !== true
        return (f) => noted.has(f) || (its(f) && !mayBeOwn(f))
      }
      // What it sent is in no note: it may be any file, once this task's own have names.
      if (!allNamed(args.run.workspaceRoot, node.id)) return () => false
      return globsHold(a.projectDir, args.run.workspaceRoot, a.config.outputs)
    })
    return proofs.some((holds) => holds(abs))
  }
  let ownEntries: ((abs: string) => boolean) | undefined
  let addedThen: ReadonlyMap<string, string> | undefined
  // Its note of what it added names one a step above wrote again too: it may be its own.
  const mayBeOwn = (abs: string): boolean =>
    (ownEntries ??= entriesHold(args, node, false))(abs) ||
    (addedThen ??= lastAdded(args.run.workspaceRoot, node.id)).has(abs)
  let theirs: ReadonlyMap<string, string> | undefined
  const mayLeave = (abs: string, byNote: boolean, look = heldStat): boolean => {
    if (sure(abs)) return false
    const naming = named.filter((n) => n.holds(abs))
    if (naming.length > 0 && !naming.every((n) => leftBy(n.d)(abs, look))) return false
    if (isAddition(abs)) {
      if (byNote && leftOwn(abs)) return true
      // One this task's last note names was its own, written again by a dependant since.
      if (addersProve(abs) || (addersHold(abs) && leftOwn(abs))) return false
    } else if (naming.length === 0) return false
    // Known for another's since a run before, and not written since, where no entry says otherwise.
    theirs ??= lastTheirs(args.run.workspaceRoot, node.id)
    const was = theirs.get(abs)
    const st = was === undefined ? undefined : look(abs)
    if (st === undefined || !sameAdded(was!, abs, st)) return true
    return mayBeOwn(abs)
  }
  return {
    folders,
    folderAbove,
    rows,
    namesOf,
    laid: (abs) => namesOf(abs).length > 0 || dirs.some((d) => abs.startsWith(d)) || byGlobs(abs),
    upstreams: (abs) => sure(abs) || byGlobs(abs),
    held: (abs) => sure(abs) || isAddition(abs) || byGlobs(abs),
    kept: (abs) => sure(abs) || byGlobs(abs) || (isAddition(abs) && addersHold(abs)),
    notUpstreams: (abs) => !sure(abs) && noneNames(abs),
    noneAbove: (abs) => !rows(abs) && noneNames(abs),
    unsure: (abs, look) => mayLeave(abs, false, look),
    left: (abs) => mayLeave(abs, true),
  }
}

/**
 * Whether a task that keeps its outputs holds a file as its own: by an entry of its, but one
 * of a run that could not tell its files from a dependant's (`doubtedOwn`), or its last note.
 */
export function keptAsOwn(args: ExecuteArgs, task: TaskNode): (abs: string) => boolean {
  const at = { ...args, node: task }
  const doubted = doubtedOwn(at)
  const noted = lastOwnFiles(at)
  // Where its note tells, an entry that names the file tells only of one as that entry left
  // it: an old one names pages the task has not made since.
  const held = entriesHold(args, task, noted !== undefined)
  return (abs) => noted?.has(abs) === true || (!doubted.has(abs) && held(abs))
}

/**
 * Leaves word for each task that adds to this one's outputs and lost some of `files`, as far
 * as its entries and notes tell: one outside this run, or that it never gets to, starts its
 * next one clean.
 */
export function noteTakenFrom(args: ExecuteArgs, files: readonly string[]): void {
  if (files.length === 0) return
  const { workspaceRoot, overlapping } = args.run
  const away = awayAdders(args).map((a) => asNode(args, a))
  const adders = [...(overlapping?.get(args.node.id) ?? []), ...away]
  if (adders.length === 0) return
  const whole = wholeAdders(args, files)
  const own = keptAsOwn(args, args.node)
  const made = lastMade(workspaceRoot, args.node.id)?.made
  const mine = (f: string): boolean => made?.has(f) === true || own(f)
  for (const w of adders) {
    const unknown = lastUnknown(workspaceRoot, w.id)
    const added = lastAdded(workspaceRoot, w.id)
    const named = entriesHold(args, w, false)
    const lost = (f: string): boolean =>
      added.has(f) ||
      unknown?.files.some(([rel]) => path.join(workspaceRoot, rel) === f) === true ||
      named(f)
    // One that was never cached tells of all it made by its own notes (`asNode`: its config is
    // not known here where it is out of this one).
    const noted =
      taskEntryHashes(args.run.cache, w.id).length === 0 && !ranElsewhere(workspaceRoot, w.id)
    const last = noted ? lastMade(workspaceRoot, w.id) : undefined
    const told =
      noted &&
      (last === undefined
        ? hasAdded(workspaceRoot, w.id) && allNamed(workspaceRoot, w.id)
        : !last.running &&
          files.every((f) => !last.made.has(f) && (!last.unknown.has(f) || mine(f))))
    if ((unknown === undefined && !told && !whole.has(w.id)) || files.some(lost))
      noteTaken(workspaceRoot, w.id)
  }
}

/** The pages for which a task ran in place of a hit (`takesFromAbove`), each as it lay. */
const refusedOf = new WeakMap<
  ExecuteArgs['run'],
  Map<
    string,
    {
      readonly hash: string
      readonly files: ReadonlyMap<string, string>
      /** Of them, those a later step has written since: its bytes are in there still. */
      readonly late: ReadonlySet<string>
      readonly above: readonly TaskNode[]
    }
  >
>()

/**
 * Whether a hit would take away a page an uncached step above made, that this task wrote again
 * here (a stamp the hit's entry does not name): its first bytes are in no entry, and that step
 * takes it for made. Only the command gives them back.
 */
export function takesFromAbove(args: ExecuteArgs, hash: string, hit: CacheEntry): boolean {
  const { node, run } = args
  const root = run.workspaceRoot
  // What a worker makes lands later.
  const spared = isLocalExecutor(args.executor) ? madeAbove(args) : undefined
  if (spared === undefined) return false
  const makers = (node.addsToOutputsOf ?? []).flatMap((id) => {
    const up = run.laterWriters?.node(id)
    if (up === undefined || up.config.cache === true || !keepsOutputs(up, run.cleanOutputs))
      return []
    return [{ up, made: lastMade(root, id)?.made }]
  })
  const wsRel = (r: string): string | undefined =>
    r.startsWith(WORKSPACE_OUTPUT_PREFIX) ? r.slice(WORKSPACE_OUTPUT_PREFIX.length) : undefined
  const rels = hit.outputFiles.filter((r) => wsRel(r) === undefined)
  const wsRels = hit.outputFiles.flatMap((r) => wsRel(r) ?? [])
  const left = ownLeftovers(placeOf(args), hash, rels, wsRels)
  const held = new Set([
    ...rels.map((r) => path.join(node.projectDir, r)),
    ...wsRels.map((r) => path.join(root, r)),
  ])
  // Those of a run that saved nothing (`--no-cache`) are in no entry.
  const noted = [...lastAdded(root, node.id), ...lastStamped(root, node.id)].flatMap(([f, was]) => {
    const st = held.has(f) ? undefined : heldStat(f)
    return st !== undefined && (sameAdded(was, f, st) || holdsBytesOf(was, f)) ? [f] : []
  })
  // One this task wrote for another key, that a step above has written into since: its bytes
  // may be in there still.
  const into = new Set<string>()
  const late = new Set<string>()
  if (stampedKey(root, node.id) !== hash) {
    for (const [f, was] of lastStamped(root, node.id)) {
      if (held.has(f)) continue
      if (lateStamp(args, f, was)) late.add(f)
    }
    for (const f of lastInto(root, node.id)) if (!held.has(f)) into.add(f)
  }
  const laidAbove = upstreamRows(args)
  const byGit = [node.projectDir, root].map((at) => committedFiles(run.gitFilesCache, at))
  const goes = (f: string): boolean =>
    makers.some(({ made }) => made?.has(f)) &&
    (into.has(f) || late.has(f) || !spared(f)) &&
    laidAbove?.(f) !== true &&
    !byGit.some((committed) => committed(f))
  // A page of this very key's run lay there then: one that did not is of a source that is gone.
  // Not known of that run, as of one elsewhere: one its step left alone since a source went.
  const there = lastThere(root, node.id, hash)
  let old: ReadonlySet<string> | undefined
  const ofGone = (f: string): boolean =>
    there === undefined
      ? (old ??= new Set(makers.flatMap(({ up }) => [...lastOldPages(root, up.id)]))).has(f)
      : !there.has(f)
  const refused = new Map<string, string>()
  for (const f of [
    ...left.rels.map((r) => path.join(node.projectDir, r)),
    ...left.wsRels.map((r) => path.join(root, r)),
    ...noted,
    ...into,
    ...late,
  ]) {
    const st = goes(f) && !ofGone(f) ? heldStat(f) : undefined
    if (st) refused.set(f, identityOf(st))
  }
  // One its last command moved away or removed for another key: that step takes it for made, and
  // only this command, which found it gone, may put it back.
  const took = stampedKey(root, node.id) === hash ? [] : [...tookOfUncached(args, node).keys()]
  const gone = makers.length === 0 ? [] : took.filter((f) => !held.has(f))
  for (const f of gone) refused.set(f, 'gone')
  if (refused.size === 0) return false
  const above = makers.flatMap(({ up, made }) =>
    gone.length > 0 || [...refused.keys()].some((f) => made?.has(f)) ? [up] : [],
  )
  const byTask = refusedOf.get(run) ?? new Map()
  refusedOf.set(run, byTask.set(node.id, { hash, files: refused, late, above }))
  // Should the command fail, or leave them as they lay: then the next run's restore is right.
  // Not one with no file of its own beside these: its record, declared nowhere, outlives that
  // clean and calls them done.
  const names = globsHold(node.projectDir, root, node.config.outputs)
  for (const up of above)
    if ([...(lastMade(root, up.id)?.made ?? [])].some((f) => !names(f)))
      noteStartsClean(args, up, true)
  return true
}

/**
 * Whether a hit of one that keeps its outputs would lay an old text of a page that a later step
 * makes since: a run found it there and saved it before that step wrote it. Newer than its source
 * then, a tool that goes by dates leaves it so. Its command makes it no more, and is saved without.
 */
export function laysMoved(args: ExecuteArgs, hash: string): boolean {
  const { node, run } = args
  const later = run.overlapping?.get(node.id) ?? []
  if (later.length === 0 || !keepsOutputs(node, run.cleanOutputs)) return false
  if (!isLocalExecutor(args.executor)) return false
  // Read only where a page is not as it was saved or laid.
  let gave: ((abs: string) => boolean)[] | undefined
  let made: ((abs: string) => boolean | undefined) | undefined
  return (run.cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []).some((row) => {
    const f = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      ? path.join(run.workspaceRoot, row.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
      : path.join(node.projectDir, row.path)
    // As it was saved or laid, it is that step's as it is.
    const st = heldStat(f)
    if (st !== undefined && st.ino === row.ino && Math.floor(st.ctimeMs) === row.ctimeMs)
      return false
    if ((made ??= wroteLast(run, node))(f) === false) return false
    return (gave ??= later.map((a) => gaveAway(run, node, a))).some((to) => to(f))
  })
}

/** Whether a later task wrote again what this one left as `was` tells: by what that one noted of it. */
export function lateStamp({ node, run }: ExecuteArgs, f: string, was: string): boolean {
  const st = heldStat(f)
  if (st === undefined || holdsBytesOf(was, f, st)) return false
  return (run.overlapping?.get(node.id) ?? []).some((a) => {
    const theirs = lastStamped(run.workspaceRoot, a.id).get(f)
    return theirs !== undefined && holdsBytesOf(theirs, f, st)
  })
}

/** Whether a task that ran here this run found a file as `was` (an `addedAs`) tells, and wrote it. */
export function wroteInto(
  args: ExecuteArgs,
  id: string,
  f: string,
  was: string,
  look: (abs: string) => Stats | undefined = heldStat,
): boolean {
  const found = preRunOf(args, id)?.get(f)
  // Not by its dates: a run that saves nothing sets them back after the note.
  const [ino, , , size] = was.split(':')
  return (
    found !== undefined &&
    String(found.ino) === ino &&
    String(found.size) === size &&
    !liesAs(f, found, look)
  )
}

/** After a keeper's command over `files`, where later steps add to its outputs (`takesFromAbove`). */
export async function noteSourcesOf(
  args: ExecuteArgs,
  files: readonly string[] | undefined,
  /** Here, and with success. */
  passed: boolean,
): Promise<void> {
  const { node, run } = args
  // A cached last one may rename pages: its sources tell those of a deleted one (`clearEarlierRun`).
  const beside = [...(run.overlapping?.get(node.id) ?? []), ...(node.addsToOutputsOf ?? [])]
  if (node.config.cache === true ? beside.length === 0 : !run.overlapping?.get(node.id)?.length)
    return
  if (!keepsOutputs(node, run.cleanOutputs)) {
    if (!node.addsToOutputsOf?.length) return
    // What a failed one left may be half made: none of it is known to be right.
    const all = passed ? await sourcesWithAbove(args) : undefined
    if (all === undefined) dropSources(run.workspaceRoot, node.id)
    else noteSources(run.workspaceRoot, node.id, all, () => [], false)
    return
  }
  if (files === undefined) return
  noteSources(run.workspaceRoot, node.id, files, () => {
    const pre = preRunOf(args, node.id)
    return [...(lastMade(run.workspaceRoot, node.id)?.made ?? [])].filter((f) => {
      const st = heldStat(f)
      return st !== undefined && pre?.get(f)?.ctimeMs === st.ctimeMs
    })
  })
}

/** Which pages of uncached steps above lie there as a run or hit of `hash` ends (`takesFromAbove`). */
export function notePagesThere(args: ExecuteArgs, hash: string): void {
  const { node, run } = args
  const pages = (node.addsToOutputsOf ?? []).flatMap((id) => {
    const up = run.laterWriters?.node(id)
    if (up === undefined || up.config.cache === true || !keepsOutputs(up, run.cleanOutputs))
      return []
    return [...(lastMade(run.workspaceRoot, id)?.made ?? [])].filter((f) => heldStat(f))
  })
  noteThere(run.workspaceRoot, node.id, hash, pages)
}

/**
 * The pages of uncached steps above that a hit's entry laid anew: as those a run writes again.
 * And those of a cached step that its last run noted.
 */
function noteLaidStamps(args: ExecuteArgs, hash: string, hit: CacheEntry): void {
  const { node, run } = args
  const root = run.workspaceRoot
  const made = (node.addsToOutputsOf ?? []).flatMap((id) => {
    const up = run.laterWriters?.node(id)
    return up === undefined || up.config.cache === true ? [] : [lastMade(root, id)?.made]
  })
  const before = lastStamped(root, node.id)
  const stamped = new Map<string, string>()
  for (const r of made.length === 0 && before.size === 0 ? [] : hit.outputFiles) {
    const f = r.startsWith(WORKSPACE_OUTPUT_PREFIX)
      ? path.join(root, r.slice(WORKSPACE_OUTPUT_PREFIX.length))
      : path.join(node.projectDir, r)
    const st = before.has(f) || made.some((m) => m?.has(f)) ? heldStat(f) : undefined
    if (st !== undefined) stamped.set(f, addedAs(f, st, before.get(f), true))
  }
  noteStamped(root, node.id, stamped)
  dropInto(root, node.id, (f) => stamped.has(f))
  noteStampedKey(root, node.id, hash)
}

/** Whether a task ran in this run in place of a hit, for `f`: its entry says what the page is. */
export function refusedFor(args: ExecuteArgs, f: string): boolean {
  return refusedOf.get(args.run)?.get(args.node.id)?.files.has(f) === true
}

/**
 * For a task that ran in place of a hit of this key: a page it ran for, and whether its command
 * left that one as it lay. The hit's entry is right as it is.
 */
export function leftFromHit(
  args: ExecuteArgs,
  hash: string,
): { page: string; left: boolean } | undefined {
  const refused = refusedOf.get(args.run)?.get(args.node.id)
  if (refused?.hash !== hash) return undefined
  const pages = [...refused.files].map(([f, was]) => ({ f, was, st: heldStat(f) }))
  // One that is gone still is as it lay too.
  const left = pages.find(({ was, st }) => was === (st === undefined ? 'gone' : identityOf(st)))
  if (left !== undefined) return { page: left.f, left: true }
  const root = args.run.workspaceRoot
  for (const up of refused.above) {
    noteStartsClean(args, up, false)
    // As that step's own from here on, though this one wrote it a little otherwise.
    const made = lastMade(root, up.id)?.made
    const laid = new Map(lastLaid(root, up.id))
    for (const { f, st } of pages)
      if (st !== undefined && made?.has(f) === true && !refused.late.has(f))
        laid.set(f, withRights(addedAs(f, st, undefined, true), st.mode))
    noteLaid(root, up.id, laid)
  }
  return { page: pages[0]!.f, left: false }
}

/**
 * Whether a file is one of an uncached step above, for a hit of one that adds to it. That step has
 * no rows: its note names what it made and leaves as it is, though an entry of this task, of a
 * branch where both are one step, names it too. So does one nobody knows the maker of (that
 * branch's hit laid it), but for what this task made.
 */
function madeAbove(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  const { node, run } = args
  const root = run.workspaceRoot
  const above = (node.addsToOutputsOf ?? []).flatMap((id) => {
    const up = run.laterWriters?.node(id)
    if (up === undefined || up.config.cache === true) return []
    if (!keepsOutputs(up, run.cleanOutputs)) return []
    const last = lastMade(root, id)
    if (last === undefined) return []
    const shared = laidBeside(root, node.id, id)
    // One of an older vx is in no note: this command's are this task's.
    const command = node.config.exec?.command
    const own = (h: string): boolean => shared.has(h) || entryCommand(run.cache, h) === command
    const named = entriesHold(args, node, false, own)
    const added = lastAdded(root, node.id)
    const laid = lastLaid(root, id)
    const stamps = lastStamped(root, node.id)
    const beside = lastTheirs(root, node.id)
    // Of a run that saved nothing, no entry names it.
    const stamped = (f: string): boolean => {
      const was = stamps.get(f)
      return was !== undefined && heldStat(f) !== undefined && holdsBytesOf(was, f)
    }
    // One this task wrote again (a banner) is that one's still where its note says so, and one
    // that lay beside this task's own when it last ran, unwritten since.
    const left = (f: string): boolean => {
      const st = heldStat(f)
      if (st === undefined) return false
      const [was, found] = [laid.get(f), beside.get(f)]
      const rights = was === undefined ? undefined : rightsOf(was)
      if (rights !== undefined && rights !== (st.mode & 0o777)) return false
      if (found !== undefined && sameAdded(found, f, st)) return true
      return was !== undefined && (sameAdded(was, f, st) || holdsBytesOf(was, f))
    }
    // One that step makes since, though an entry of this one names it still.
    const gave = gaveAway(run, node, up, true)
    return [
      (f: string) =>
        (last.made.has(f) || last.unknown.has(f)) &&
        ((!added.has(f) && !stamped(f) && (gave(f) || !named(f))) || left(f)),
    ]
  })
  return above.length === 0 ? undefined : (abs) => above.some((made) => made(abs))
}

/** Notes which of the files a task found beside its own, and did not write, are another's for sure. */
export function noteBeside(
  args: ExecuteArgs,
  found: readonly string[],
  look: (abs: string) => Stats | undefined = heldStat,
): void {
  const held = heldFor(args)
  if (held === undefined) return
  // One left out of this run (`--exclude-dependencies`) says nothing of what is its.
  const { addsToOutputsOf, excludedUpstream } = args.node
  if (addsToOutputsOf?.some((id) => excludedUpstream?.some((u) => u.node.id === id))) return
  const before = lastTheirs(args.run.workspaceRoot, args.node.id)
  const theirs = new Map<string, string>()
  const { node, run } = args
  // Found there before any note, a page that only steps after this one name may be this one's: a
  // banner step names each page it wrote into.
  const unknown =
    node.config.cache === true ? undefined : lastMade(run.workspaceRoot, node.id)?.unknown
  let above: ReadonlySet<string> | undefined
  // One above that starts clean wrote its pages in this very run.
  let clean: ((abs: string) => boolean) | undefined
  const doubted = (f: string): boolean =>
    unknown?.has(f) === true &&
    !(clean ??= laidByCleanAbove(args))(f) &&
    !(above ??= inEntries(
      args,
      cachedBeside(args).filter((t) => t.addsToOutputsOf?.includes(node.id) !== true),
    )).has(f)
  for (const f of found) {
    // Named by no other task, it is this one's.
    const st = held.held(f) ? look(f) : undefined
    if (st === undefined || doubted(f)) continue
    // One noted before stays so while nobody wrote it, whatever an old entry of this task names.
    const was = before.get(f)
    if (!held.unsure(f, look) || (was !== undefined && sameAdded(was, f, st)))
      theirs.set(f, addedAs(f, st, was))
  }
  noteTheirs(args.run.workspaceRoot, args.node.id, theirs)
}

const ranHere = new WeakMap<object, Map<string, boolean>>()

/**
 * Whether a page found before this step has a note may be its own: it ran here in a build before,
 * or no step of its folder did (a clone with its `dist` in git). Each is asked before it runs.
 */
export function foundIsOwn(args: ExecuteArgs): boolean {
  const { run } = args
  const others = sharers(args)
  if (others.length === 0) return false
  let known = ranHere.get(run)
  if (known === undefined) ranHere.set(run, (known = new Map()))
  const noted = (node: TaskNode): boolean =>
    ranAlone(run.workspaceRoot, node.id) ||
    lastMade(run.workspaceRoot, node.id) !== undefined ||
    lastOwnFiles({ ...args, node }) !== undefined
  const steps = [args.node, ...others]
  // The first run since a vx without notes: the steps of the folder now are the ones it knew.
  const tillMs = known.has(args.node.id) ? 0 : (run.cache.memo.noNotesTill?.() ?? 0)
  if (tillMs > 0 && !steps.some((t) => noted(t) || hasAdded(run.workspaceRoot, t.id)))
    for (const { id } of steps) noteOlder(run.workspaceRoot, id, onSourceDisk(tillMs))
  const [own, ...rest] = steps.map((node) => {
    const ran =
      known.get(node.id) ?? (taskEntryHashes(run.cache, node.id).length > 0 || noted(node))
    known.set(node.id, ran)
    return ran
  })
  return own === true || !rest.includes(true)
}

/**
 * Whether a page there may be made by a task before this one now, whose tool found it. Of a cached
 * task's, where no command tells of a change: only one whose source, by its name, is there.
 */
export async function mayBeMovedUp(
  args: ExecuteArgs,
  /** Tasks after it that fill the folder too, though they name no file of its own. */
  later: readonly TaskNode[] = [],
): Promise<(abs: string) => boolean> {
  const { node, run } = args
  const steps = [...new Set([node, ...sharers(args), ...later])]
  // One of those may fill it with a step above that this one shares nothing with.
  const under = later.length === 0 ? undefined : run.laterWriters?.under(node.id)
  const far = [...new Set(later.flatMap((w) => w.addsToOutputsOf ?? []))]
    .filter((id) => under?.has(id) === true && !steps.some((t) => t.id === id))
    .flatMap((id) => run.laterWriters?.node(id) ?? [])
  const moved = await Promise.all(
    [...steps.filter((t) => node.addsToOutputsOf?.includes(t.id)), ...far]
      .flatMap((t) =>
        [...steps, ...far].filter((maker) => maker !== t).map((maker) => ({ maker, t })),
      )
      .map(async ({ maker, t }) => {
        const could = mayHaveMoved(run, maker, t)
        if (could === NO_PAGE) return could
        // A hit ran no tool: what it makes now, its entry names.
        const hit = isHit(args, t) ? laidBy(args, t) : undefined
        // One that keeps its files may have made one its script names and the lock not yet.
        const names =
          far.includes(t) || !keepsOutputs(t, run.cleanOutputs)
            ? globsHold(t.projectDir, run.workspaceRoot, t.config.outputs)
            : undefined
        const may = (abs: string): boolean =>
          could(abs) && hit?.has(abs) !== false && names?.(abs) !== false
        if (maker.config.cache !== true) return may
        const [told, sources] = [mayHaveMoved(run, maker, t, 'both'), await sourcesOf(args, t)]
        // One it made before, it may make again, whatever the page is named.
        const once =
          t.config.cache === true ? entriesHold(args, t, false) : madeByNote(run.workspaceRoot, t)
        return (abs: string) =>
          may(abs) && (told(abs) || sources?.has(stemOf(abs)) !== false || once(abs))
      }),
  )
  return (abs) => moved.some((m) => m(abs))
}

/**
 * Whether a page of an older entry may be made by a step above again, that ran in this run and
 * found it: one this task made beside other work of both, whose source, by its name, is there.
 * That one's note names it from there on: this one's no longer does.
 */
async function backAbove(args: ExecuteArgs): Promise<((abs: string) => boolean) | undefined> {
  const { run, node } = args
  const above = (node.addsToOutputsOf ?? []).flatMap((id) => {
    const up = run.laterWriters?.node(id)
    const may = up === undefined ? NO_PAGE : mayHaveMoved(run, node, up)
    return may === NO_PAGE ? [] : [{ may, up: up! }]
  })
  if (above.length === 0) return undefined
  const asked = await Promise.all(
    above.map(async ({ may, up }) => ({
      up,
      may,
      ran: preRunOf(args, up.id),
      // One that declares none: this task's tell.
      sources: (await sourcesOf(args, up)) ?? (await sourcesOf(args, node)),
    })),
  )
  return (abs) => {
    const by = asked.find(
      ({ may, ran, sources }) =>
        ran?.has(abs) === true && may(abs) && sources?.has(stemOf(abs)) === true,
    )
    if (by !== undefined) noteMovedUp(run, by.up, abs)
    return by !== undefined
  }
}

/**
 * Whether a step above wrote a page last, by its note, and this one's own names it no more: that
 * one's tool may find it up to date in this run, though an old entry of this one holds it.
 */
export async function wroteAbove(
  args: ExecuteArgs,
): Promise<((abs: string) => boolean) | undefined> {
  const { run, node } = args
  const above = (node.addsToOutputsOf ?? []).flatMap((id) => run.laterWriters?.node(id) ?? [])
  if (above.length === 0) return undefined
  const own = wroteLast(run, node)
  const theirs = above.map((t) => wroteLast(run, t, true))
  // The note of a banner names what it only marked, too.
  const makes = everBanner(run.workspaceRoot, node)
    ? await Promise.all(above.map((t) => makesStill(args, t)))
    : []
  return (abs) =>
    (own(abs) === false && theirs.some((wrote) => wrote(abs) === true)) ||
    makes.some((made) => made(abs))
}

/**
 * Whether the outputs of another step of the run name a file, where those and this one's name none
 * alike: an older entry of this one may hold it, from before its making moved there.
 */
export function namedBeside({ node, run }: ExecuteArgs): (abs: string) => boolean {
  let names: ((abs: string) => boolean)[] | undefined
  const read = (): ((abs: string) => boolean)[] => {
    const own = new Set([
      node.id,
      ...(node.addsToOutputsOf ?? []),
      ...(run.overlapping?.get(node.id) ?? []).map((t) => t.id),
    ])
    return (run.steps?.() ?? [])
      .filter(
        (t) => t.config.outputs !== undefined && t.config.exec?.remote !== 'only' && !own.has(t.id),
      )
      .map((t) => globsHold(t.projectDir, run.workspaceRoot, t.config.outputs))
  }
  return (abs) => (names ??= read()).some((holds) => holds(abs))
}

/**
 * Whose a page is that this task found and left, by the notes of the tasks that fill the folder:
 * another's, its own, or none says. Undefined where one has no note yet.
 */
export function madeBy(
  args: ExecuteArgs,
  /** Whether this task's command wrote every page of its own anew. */
  anew: () => boolean = () => false,
): (abs: string) => 'other' | 'own' | 'none' | undefined {
  const { run, node } = args
  const read = () => ({
    own: wroteLast(run, node),
    makes: madeUnder(run, node),
    others: sharers(args).map((t) => ({
      marks: isBanner(run.workspaceRoot, t) ? () => true : markedBy(run, t),
      above: node.addsToOutputsOf?.includes(t.id) === true,
      laid: laidBy(args, t),
      wrote: wroteLast(run, t),
      before: wroteAfter(run, node, t),
      moved: mayHaveMoved(run, t, node),
      told: mayHaveMoved(run, t, node, 'one'),
      only: markedBy(run, t),
      since: mayHaveMoved(run, node, t),
    })),
  })
  let older: boolean | undefined
  let notes: ReturnType<typeof read> | undefined
  return (abs) => {
    const by = writtenIn(run, abs)
    if (by !== undefined && by !== node.id) return 'other'
    const { own, makes, others } = (notes ??= read())
    if (others.some((t) => t.laid.has(abs))) return 'other'
    // A banner after it only marked one this task makes.
    const wrote = others.filter(
      (t) => t.wrote(abs) === true && !(!t.above && t.marks(abs) && makes(abs)) && !t.before(abs),
    )
    const alone = wrote.filter((t) => !t.marks(abs))
    const makers = alone.length > 0 ? alone : wrote
    const mayMove = (t: (typeof others)[number]): boolean =>
      t.moved(abs) && (t.told(abs) || !anew())
    // One only banners wrote since, and that moved here from a step whose note names it no more, is
    // none of theirs.
    const marked = alone.length === 0 && !wrote.some((t) => t.above)
    const from = marked && others.some((t) => !t.marks(abs) && mayMove(t))
    // Nor of theirs is one this task made under other work, while they did the same as now.
    const made = wrote.some((t) => !t.only(abs) && t.since(abs))
    const its = marked && own(abs) === true && !made && !others.some(mayMove)
    if (makers.length > 0 && !from && !its) return makers.some(mayMove) ? 'none' : 'other'
    if (own(abs) === true) return 'own'
    if (!others.some((t) => t.wrote(abs) === undefined)) return 'none'
    // One a vx without notes left, perhaps: which step made it, only its next writing tells. Its
    // date does not: a `chmod` or a copy moves that.
    older ??= [node, ...sharers(args)].some((t) => olderTill(run.workspaceRoot, t.id) > 0)
    return older ? 'none' : undefined
  }
}

/** The files the entry of `t` holds, where that is a hit in this run. */
function laidBy(args: ExecuteArgs, t: TaskNode): ReadonlySet<string> {
  const o = seenOf.get(args.run)?.get(t.id)
  return new Set(o?.hash === undefined || !isCacheHit(o.status) ? [] : entryFiles(args, t, o.hash))
}

const isHit = (args: ExecuteArgs, t: TaskNode): boolean => {
  const o = seenOf.get(args.run)?.get(t.id)
  return o?.hash !== undefined && isCacheHit(o.status)
}

const entryFiles = (args: ExecuteArgs, node: TaskNode, hash: string): string[] =>
  filesOf(args, node, args.run.cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? [])

export const filesOf = (
  { run }: ExecuteArgs,
  { projectDir }: TaskNode,
  rows: readonly Pick<OutputFileRow, 'path'>[],
): string[] =>
  rows.map((r) =>
    r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      ? path.join(run.workspaceRoot, r.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
      : path.join(projectDir, r.path),
  )

/** Whether `d`, which ran here, found a file before it ran and left it, with no entry of its own holding it. */
function leftAloneBy(
  args: ExecuteArgs,
  d: TaskOutcome,
): (abs: string, look?: (abs: string) => Stats | undefined) => boolean {
  const pre = preRunOf(args, d.node.id)
  if (pre === undefined) return () => false
  // One that keeps its folder wrote its files in earlier runs: they stay its
  // own though a dependant wrote them again.
  const keeps = keepsOutputs(d.node, args.run.cleanOutputs)
  const own = keeps ? keptAsOwn(args, d.node) : entriesHold(args, d.node, true)
  let laid: ReadonlyMap<string, string> | undefined
  let made: Made | null | undefined
  let theirs: ReadonlyMap<string, string> | undefined
  let stamps: ReadonlyMap<string, string>[] | undefined
  // One no entry names, written by a run of it alone: known by its note.
  const wrote = (abs: string, look: (abs: string) => Stats | undefined): boolean => {
    if (!keeps || d.node.config.cache === true) return false
    laid ??= lastLaid(args.run.workspaceRoot, d.node.id)
    const was = laid.get(abs)
    const st = was === undefined ? undefined : look(abs)
    if (st !== undefined && sameAdded(was!, abs, st)) return true
    // A later task alone wrote it again since (a banner), or no task did: that step's tool, run by
    // hand or watching in another terminal. The asking one left it as that step's. Where that step
    // had nothing new to build, or the asking one has a new command, that one may have been run by
    // hand and have written it.
    if (st === undefined) return false
    const { run, node } = args
    theirs ??= lastTheirs(run.workspaceRoot, node.id)
    if (!theirs.has(abs)) return false
    made ??= lastMade(run.workspaceRoot, d.node.id) ?? null
    if (made?.running !== false || !made.made.has(abs)) return false
    stamps ??= (run.overlapping?.get(node.id) ?? []).map((a) =>
      lastStamped(run.workspaceRoot, a.id),
    )
    const wroteIt = stamps.filter((later) => later.has(abs))
    if (wroteIt.length === 0)
      return (
        keyMoved(run, d.node.id, d.hash) && node.config.cache === true && !underAnother(args, '')
      )
    return wroteIt.some((later) => holdsBytesOf(later.get(abs)!, abs, st))
  }
  return (abs, look = heldStat) => liesAs(abs, pre.get(abs), look) && !own(abs) && !wrote(abs, look)
}

interface Names {
  readonly version: string
  readonly names: ReadonlySet<string>
  readonly folders: readonly string[]
}
const namesByTask = new WeakMap<object, Map<string, Names>>()

/**
 * Whether any entry of `task` names a path, or a folder or a link above it. Kept while its entries
 * stay the same: a step has one per edit, and most asked are another step's pages, in none of them.
 */
export function entriesName({ run }: ExecuteArgs, task: TaskNode): (abs: string) => boolean {
  const { memo } = run.cache
  const hashes = taskEntryHashes(run.cache, task.id)
  const version = memo.namesVersion(hashes)
  let byTask = namesByTask.get(memo)
  if (byTask === undefined) namesByTask.set(memo, (byTask = new Map()))
  let of = byTask.get(task.id)
  if (of?.version !== version) {
    const names = new Set<string>()
    const folders: string[] = []
    for (const { path: p, link } of memo.loadOutputNames(hashes)) {
      const ws = p.startsWith(WORKSPACE_OUTPUT_PREFIX)
      const rel = ws ? p.slice(WORKSPACE_OUTPUT_PREFIX.length) : p
      const at = path.join(ws ? run.workspaceRoot : task.projectDir, stripTrailingSlash(rel))
      names.add(at)
      if (link || rel.endsWith('/')) folders.push(at + path.sep)
    }
    byTask.set(task.id, (of = { version, names, folders }))
  }
  const { names, folders } = of
  return (abs) => names.has(abs) || folders.some((d) => abs.startsWith(d))
}

/**
 * Whether an entry of `task` holds a file as it is now. Its rows are read on
 * the first ask, and only the rows of an asked path are stat'ed: an upstream's
 * warm hit asks this of each dependant's addition it finds.
 */
export function entriesHold(
  args: ExecuteArgs,
  task: TaskNode,
  asIs = true,
  of: (hash: string) => boolean = () => true,
): (abs: string) => boolean {
  type HeldRow = { root: string; row: OutputFileRow; rel: string }
  const byPath = new Map<string, HeldRow[]>()
  const dirs: { at: string; held: HeldRow }[] = []
  // Newest first: the last few mostly say yes, and a step has an entry per edit.
  let left: string[] | undefined
  let size = 4
  const more = (): boolean => {
    left ??= taskEntryHashes(args.run.cache, task.id).filter(of)
    if (left.length === 0) return false
    const hashes = left.slice(0, size)
    left = left.slice(size)
    size *= 8
    for (const entryRows of args.run.cache.memo.loadOutputFilesBatch(hashes).values()) {
      for (const row of entryRows) {
        // A link's row has no inode: its target tells.
        if (row.ino === undefined && row.mode !== LINK_MODE) continue
        const ws = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
        const root = ws ? args.run.workspaceRoot : task.projectDir
        const rel = ws ? row.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : row.path
        const at = path.join(root, stripTrailingSlash(rel))
        const held = { root, row, rel }
        const list = byPath.get(at)
        if (list === undefined) byPath.set(at, [held])
        else list.push(held)
        // A directory row holds what lies under it (a linked directory).
        if (rel.endsWith('/') || row.mode === LINK_MODE) dirs.push({ at: at + path.sep, held })
      }
    }
    return true
  }
  // Every spelling of a name has to be known before one is asked for.
  const rows = (): Map<string, HeldRow[]> => {
    if (MAC_NAMES) while (more());
    return byPath
  }
  const current = (h: HeldRow): boolean =>
    !asIs || args.run.cache.memo.isOutputsCurrent(h.root, [{ ...h.row, path: h.rel }])
  const namesOf = spelledIn(rows)
  let everNamed: ((abs: string) => boolean) | undefined
  const held = (abs: string): boolean =>
    namesOf(abs).some((n) => rows().get(n)!.some(current)) ||
    dirs.some((d) => abs.startsWith(d.at) && current(d.held))
  return (abs) => {
    left ??= taskEntryHashes(args.run.cache, task.id).filter(of)
    // For a few, their rows cost no more than their names.
    if (!MAC_NAMES && left.length > 0 && (byPath.size > 0 || left.length > size))
      if (!(everNamed ??= entriesName(args, task))(abs)) return false
    do if (held(abs)) return true
    while (more())
    return false
  }
}

/**
 * Whether a file a dependant's globs name is that dependant's addition: an
 * entry of one holds it as it is. An uncached dependant has no entries: the
 * note of its last run says, or without one its globs alone. Else the file may be one an earlier run left (an unsaved
 * run's, a store that lost its rows): a stray.
 */
function addedByEntries(
  args: ExecuteArgs,
  unknown: boolean,
  asIs = true,
): (abs: string) => boolean {
  const adders = args.run.overlapping?.get(args.node.id) ?? []
  // None known (outside the run and unmarked): `unknown` says.
  if (adders.length === 0) return () => unknown
  const holds: ((abs: string) => boolean)[] = []
  for (const a of adders) {
    if (a.config.cache === true) {
      holds.push(entriesHold(args, a, asIs))
      continue
    }
    // Its tool's record may name a file its note does not: cleared in part, that is never
    // written again. One that clears first writes all of them anew.
    if (keepsOutputs(a, args.run.cleanOutputs)) return () => true
    const last = lastAdded(args.run.workspaceRoot, a.id)
    if (last.size === 0 || ranElsewhere(args.run.workspaceRoot, a.id)) return () => true
    holds.push((abs) => last.has(abs))
  }
  return (abs) => holds.some((h) => h(abs))
}

/**
 * Whether an entry of a task adding to this one's outputs holds a file as it
 * is; undefined where none has entries. An uncached one's went before the run
 * (`unknownFound`).
 */
export function heldByAdders(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  const adders = (args.run.overlapping?.get(args.node.id) ?? []).filter(
    (a) => a.config.cache === true,
  )
  if (adders.length === 0) return undefined
  const holds = adders.map((a) => entriesHold(args, a))
  return (abs) => holds.some((h) => h(abs))
}

/** The tasks that added to this one's outputs here and are out of the config now, as on another branch. */
function awayAdders({ node, run }: ExecuteArgs, id: string = node.id): readonly Adder[] {
  const here = new Set((run.overlapping?.get(id) ?? []).map((a) => a.id))
  return lastAdders(run, run.workspaceRoot, id).filter((a) => !here.has(a.id))
}

const asNode = (args: ExecuteArgs, { id, projectDir }: Adder): TaskNode => ({
  ...args.node,
  id,
  projectDir,
})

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

/** Whether the last entry that lay here is of another command than the one laid now. */
function underAnother(args: ExecuteArgs, hash: string): boolean {
  const [last] = lastHere(args)
  const { cache } = args.run
  const now = entryCommand(cache, hash) ?? args.node.config.exec?.command
  return last !== undefined && entryCommand(cache, last) !== now
}

/**
 * What an uncached task with `clean: false` that added here made, now out of the config, and this one never did. No
 * entry gives it back, and its tool may go by a record of its own: it stays for that task's
 * return, as on another branch. Undefined where there is none, or where an uncached task that
 * never ran here may have taken its place.
 */
export function madeByAwayUncached(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  const { workspaceRoot: root } = args.run
  // One that ran between this task and one above it added to that one's.
  const away = [args.node.id, ...(args.node.addsToOutputsOf ?? [])]
    .flatMap((id) => awayAdders(args, id))
    .filter((a) => a.keeps === true)
  if (away.length === 0) return undefined
  const adders = args.run.overlapping?.get(args.node.id) ?? []
  if (adders.some((a) => a.config.cache !== true && !hasAdded(root, a.id))) return undefined
  const notes = away.flatMap(({ id }) => [
    lastAdded(root, id),
    lastMade(root, id)?.made ?? new Set<string>(),
  ])
  const own = keptAsOwn(args, args.node)
  return (abs) => notes.some((n) => n.has(abs)) && !own(abs)
}

/**
 * Whether a file lies as a task left it that added to this one's outputs here and is out of
 * the config now; undefined where none is.
 */
export function heldByAwayAdders(args: ExecuteArgs): ((abs: string) => boolean) | undefined {
  const { workspaceRoot } = args.run
  const away = awayAdders(args)
  if (away.length === 0) return undefined
  const holds = away.map((a) => entriesHold(args, asNode(args, a)))
  const notes = away.flatMap(({ id }) => [
    lastAdded(workspaceRoot, id),
    lastLaid(workspaceRoot, id),
  ])
  return (abs) => {
    const st = heldStat(abs)
    if (st === undefined) return false
    return (
      holds.some((h) => h(abs)) ||
      notes.some((n) => {
        const was = n.get(abs)
        return was !== undefined && sameAdded(was, abs, st)
      })
    )
  }
}

/**
 * Whether a task that adds to this one's outputs may make a file this one made till now: such a
 * task is new here, and this one runs another command than its last entry (one step made two).
 */
export function splitOff(
  args: ExecuteArgs,
  otherCommand: () => boolean,
  adders: readonly TaskNode[] = args.run.overlapping?.get(args.node.id) ?? [],
): ((abs: string) => boolean) | undefined {
  const { node, run } = args
  const known = new Set(lastAdders(run, run.workspaceRoot, node.id).map((a) => a.id))
  let added = adders.filter((a) => !known.has(a.id) && !hasAdded(run.workspaceRoot, a.id))
  if (added.length === 0) return undefined
  // One that ran before this one till now is new here by the order alone.
  const before = ranBeside(run, node)
  added = added.filter((a) => !before.has(a.id))
  if (added.length === 0 || !otherCommand()) return undefined
  const names = added.map((a) => globsHold(a.projectDir, run.workspaceRoot, a.config.outputs))
  return (abs) => names.some((holds) => holds(abs))
}

/** Leaves word with each task this one adds to that it ran or was laid here. */
export function noteAsAdder({ node, run }: ExecuteArgs): void {
  for (const id of node.addsToOutputsOf ?? [])
    noteAdder(run.workspaceRoot, id, adderOf(node), run.overlapping?.get(id))
}

export function adderOf({ id, projectDir, config }: TaskNode): Adder {
  if (config.cache === true) return { id, projectDir }
  const { exec, outputs } = config
  const does = xxh3hex(JSON.stringify([exec?.command, exec?.env?.define, outputs]))
  return { id, projectDir, does, keeps: outputs?.clean === false ? true : undefined }
}

/**
 * Whether a file an entry of a task adding to this one's outputs names lies as
 * it did before the command (git, a stash or a restore laid it since).
 */
export function leftForAdders(args: ExecuteArgs): (abs: string) => boolean {
  const pre = preRunOf(args, args.node.id)
  const names = (args.run.overlapping?.get(args.node.id) ?? [])
    .filter((a) => a.config.cache === true)
    .map((a) => entriesHold(args, a, false))
  if (pre === undefined || names.length === 0) return () => false
  return (abs) => liesAs(abs, pre.get(abs)) && names.some((holds) => holds(abs))
}

/**
 * Whether a later task added a file of this one's outputs, by
 * an entry or note of that one and none of this one's or a step's above. Not once either
 * has another command: the page may have moved from the one to the other. `inRun`: only of the
 * later tasks that run after this one now.
 */
export function addedLater(
  args: ExecuteArgs,
  /** What an uncached one is known to have made before its command. */
  before: Made | null = lastMade(args.run.workspaceRoot, args.node.id) ?? null,
  inRun = false,
): (abs: string) => boolean {
  const { node, run } = args
  const { cache, workspaceRoot: root } = run
  const now = ({ config }: TaskNode) => {
    const command = config.exec?.command
    return (h: string): boolean => entryCommand(cache, h) === command
  }
  const names = (run.overlapping?.get(node.id) ?? [])
    .filter((a) => !inRun || node.outsideAdders?.includes(a) !== true)
    .map((a) => {
      // Of a run that saved nothing, and of one never saved, its note tells.
      const added = lastAdded(root, a.id)
      if (a.config.cache !== true) return (f: string): boolean => added.has(f)
      const last = laidLast(root, a.id, taskEntryHashes(cache, a.id))
      const same = last === undefined || now(a)(last)
      const held = entriesHold(args, a, false, now(a))
      return (f: string): boolean => held(f) || (same && added.has(f))
    })
  if (names.length === 0) return () => false
  if (node.config.cache === true) {
    const last = laidLast(root, node.id, taskEntryHashes(cache, node.id))
    if (last !== undefined && !now(node)(last)) return () => false
  }
  let ours: (abs: string) => boolean
  if (node.config.cache === true) {
    const own = keptAsOwn(args, node)
    // Not cached till this run, it made those pages all the same. With one it did not write again
    // among them, that may be of a source that is gone: then it is to start clean.
    const laid = lastOwnFiles(args) === undefined ? lastLaid(root, node.id) : undefined
    const pre = laid && preRunOf(args, node.id)
    const again =
      pre !== undefined &&
      [...laid!.keys()].every((f) => heldStat(f) === undefined || !liesAs(f, pre.get(f)))
    ours = (f) => own(f) || (again && laid!.has(f))
  } else if (keepsOutputs(node, run.cleanOutputs)) {
    // With no note of all it made, one may be its own, and so may each it could not tell.
    if (before === null || before.running) return () => false
    const laid = lastLaid(root, node.id)
    ours = (f) => before.made.has(f) || before.unknown.has(f) || laid.has(f)
  } else {
    const added = lastAdded(root, node.id)
    ours = (f) => added.has(f)
  }
  const above = madeByStepsAbove(args)
  return (abs) => names.some((holds) => holds(abs)) && !ours(abs) && !above(abs)
}

/** Whether a step above made a file this task finds: no later one's page, though one wrote it again. */
function madeByStepsAbove(args: ExecuteArgs): (abs: string) => boolean {
  const { node, run } = args
  const rows = upstreamRows(args)
  const steps = (node.addsToOutputsOf ?? []).map((id) => ({
    found: preRunOf(args, id),
    laid: lastLaid(run.workspaceRoot, id),
    over: overNow(args, id),
  }))
  // One a clean leaves for git (a committed page) lay there before it wrote it. Not a later
  // task's page, which it wrote into.
  const start = preRunOf(args, node.id)
  const wroteAbove = (abs: string): boolean => {
    const at = start?.get(abs)
    return (
      at !== undefined &&
      !steps.some(({ over }) => over?.has(abs) === true) &&
      steps.some(({ found }) => {
        const was = found?.get(abs)
        return (
          was !== undefined &&
          (was.ino !== at.ino || was.size !== at.size || was.mtimeMs !== at.mtimeMs)
        )
      })
    )
  }
  // A cached one that ran and had no need to write a page has no row for it: its entries and note tell.
  let owners: ((abs: string) => boolean)[] | undefined
  const owned = (abs: string): boolean =>
    (owners ??= (node.addsToOutputsOf ?? []).flatMap((id) => {
      const up = run.laterWriters?.node(id)
      if (up === undefined || !keepsOutputs(up, run.cleanOutputs)) return []
      if (up.config.cache === true) return [keptAsOwn(args, up)]
      // Of an uncached one its note tells. Those it is not sure of may be a later step's old
      // pages, which no entry should hold: they count only where this task saves none.
      const last = lastMade(run.workspaceRoot, id)
      const doubted = node.config.cache !== true
      return last === undefined || last.running
        ? []
        : [(f: string): boolean => last.made.has(f) || (doubted && last.unknown.has(f))]
    })).some((holds) => holds(abs))
  return (abs) =>
    rows?.(abs) === true ||
    steps.some(({ found, laid }) => laid.has(abs) || found?.has(abs) === false) ||
    wroteAbove(abs) ||
    owned(abs)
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
export function globsHold(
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
 * An additive hit's found files that neither this entry nor an upstream
 * holds (`upstreamHeld`): an unsaved earlier run's, which no run of this
 * key writes. Empty when the upstreams' files cannot be told. One another
 * entry of this task names (where the hit does not `lay` its own, only the
 * entry laid here before it) goes too, though a
 * dependant wrote it again since: its source is gone, or the entry would
 * hold it.
 */
function strays(
  args: ExecuteArgs,
  found: { rels: readonly string[]; wsRels: readonly string[] },
  held: { rels: readonly string[]; wsRels: readonly string[] },
  lays = false,
  spared: (abs: string) => boolean = () => false,
): Leftovers {
  const none = { rels: [], wsRels: [] }
  if (found.rels.length + found.wsRels.length === 0) return none
  const upstream = heldFor(args)?.kept
  if (upstream === undefined) return none
  // Laid already, only one that the entry before this one here holds: an older one's may be the
  // dependant's by now, which would lay it again after each hit.
  const last = lays
    ? undefined
    : laidLast(args.run.workspaceRoot, args.node.id, taskEntryHashes(args.run.cache, args.node.id))
  const once = entriesHold(args, args.node, false, (h) => lays || h === last)
  const left = heldFor(args)?.left
  const added = addedLast(args)
  const above = notUpstreams(args)
  // Of a run that saved nothing, only its note names it.
  let noted: ReadonlySet<string> | undefined
  const own = (abs: string): boolean =>
    keepsOutputs(args.node, args.run.cleanOutputs) &&
    (noted ??= lastOwnFiles(args) ?? new Set()).has(abs)
  const gone = (abs: string): boolean =>
    (once(abs) || own(abs)) && above?.(abs) === true && !spared(abs)
  const pick = (rels: readonly string[], heldRels: readonly string[], root: string): string[] => {
    const own = new Set(heldRels)
    return rels.filter((r) => {
      const abs = path.join(root, r)
      if (own.has(r)) return false
      if (!upstream(abs) || (left?.(abs) === true && added(abs) && !spared(abs))) return true
      if (!gone(abs)) return false
      // The dependant's too, where both write one path: its tool starts anew.
      tookFiles(args, wholeAdders(args, [abs]))
      noteTakenFrom(args, [abs])
      return true
    })
  }
  return {
    rels: pick(found.rels, held.rels, args.node.projectDir),
    wsRels: pick(found.wsRels, held.wsRels, args.run.workspaceRoot),
  }
}

const joined = (a: Leftovers, b: Leftovers): Leftovers => ({
  rels: [...new Set([...a.rels, ...b.rels])],
  wsRels: [...new Set([...a.wsRels, ...b.wsRels])],
})

/** The empty folders the entries of a task hold (absolute). */
export function foldersNamed(args: ExecuteArgs, task: TaskNode = args.node): Set<string> {
  const { cache, workspaceRoot } = args.run
  const out = new Set<string>()
  for (const p of cache.memo.loadOutputFolders(taskEntryHashes(cache, task.id))) {
    const ws = p.startsWith(WORKSPACE_OUTPUT_PREFIX)
    const rel = (ws ? p.slice(WORKSPACE_OUTPUT_PREFIX.length) : p).slice(0, -1)
    out.add(path.join(ws ? workspaceRoot : task.projectDir, rel))
  }
  return out
}

/**
 * Whether a task adding to this one's outputs holds an empty folder: by its
 * entries, and by its globs where `byGlobs` says so of it (one that is uncached).
 */
export function addersFolders(
  args: ExecuteArgs,
  byGlobs = (adder: TaskNode): boolean => adder.config.cache !== true,
): (abs: string) => boolean {
  const holds = (args.run.overlapping?.get(args.node.id) ?? []).map((a) => {
    if (byGlobs(a)) return globsHold(a.projectDir, args.run.workspaceRoot, a.config.outputs)
    const named = foldersNamed(args, a)
    return (abs: string) => named.has(abs)
  })
  return (abs) => holds.some((h) => h(abs))
}

/**
 * Of the empty folders a hit of an additive task found, those neither its entry,
 * a task above nor one below holds: an earlier run's, as `strays` is for files.
 */
function leftFolders(
  args: ExecuteArgs,
  empties: readonly string[],
  heldRels: readonly string[],
  heldWsRels: readonly string[],
): string[] {
  const above = heldFor(args)?.folderAbove
  if (above === undefined || empties.length === 0) return []
  // On a Mac's disk another spelling of one just laid is that one.
  const mine = new Set([
    ...heldRels.map((r) => fold(path.join(args.node.projectDir, stripTrailingSlash(r)))),
    ...heldWsRels.map((r) => fold(path.join(args.run.workspaceRoot, stripTrailingSlash(r)))),
  ])
  const below = addersFolders(args)
  return empties.filter((d) => !mine.has(fold(d)) && !above(d) && !below(d))
}

/** Files an additive task's other entries left, project and workspace rels. */
interface Leftovers {
  readonly rels: string[]
  readonly wsRels: string[]
}

/** Whose leftovers `ownLeftovers` asks for, and where its outputs lie. */
interface LeftoverPlace {
  readonly cache: CacheLayer
  readonly taskId: string
  readonly projectDir: string
  readonly workspaceRoot: string
  readonly gitFilesCache?: GitFilesCache
}

/** `ownLeftovers` of a hit restored here. */
const placeOf = (args: ExecuteArgs): LeftoverPlace => ({
  cache: args.run.cache,
  taskId: args.node.id,
  projectDir: args.node.projectDir,
  workspaceRoot: args.run.workspaceRoot,
  ...(args.run.gitFilesCache !== undefined ? { gitFilesCache: args.run.gitFilesCache } : {}),
})

/**
 * The files an additive task's other entries hold that this entry does not,
 * where they lie as that entry left them (the proof a hit trusts): its own,
 * from an earlier run or restore. The upstream's files have no row of this
 * task's, and one it rewrote in place is current for the upstream instead.
 * A committed file is left out: no clean deletes it, so a restore for it
 * would leave it. `present`, from a walk, spares a stat of each path the
 * tree does not hold.
 */
export function ownLeftovers(
  at: LeftoverPlace,
  hash: string,
  heldRels: readonly string[],
  heldWsRels: readonly string[],
  present?: { rels: ReadonlySet<string>; wsRels: ReadonlySet<string> },
): Leftovers {
  const { cache, taskId, projectDir, workspaceRoot, gitFilesCache } = at
  const rels = new Set<string>()
  const wsRels = new Set<string>()
  const others = taskEntryHashes(cache, taskId).filter((h) => h !== hash)
  if (others.length === 0) return { rels: [], wsRels: [] }
  const held = new Set(heldRels)
  const heldWs = new Set(heldWsRels)
  let projCommitted: ((abs: string) => boolean) | undefined
  let wsCommitted: ((abs: string) => boolean) | undefined
  for (const rows of cache.memo.loadOutputFilesBatch(others).values()) {
    for (const row of rows) {
      if (row.ino === undefined) continue
      const ws = row.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
      const rel = ws ? row.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : row.path
      const found = ws ? wsRels : rels
      if ((ws ? heldWs : held).has(rel) || found.has(rel)) continue
      if (present !== undefined && !(ws ? present.wsRels : present.rels).has(rel)) continue
      const root = ws ? workspaceRoot : projectDir
      const committed = ws
        ? (wsCommitted ??= committedFiles(gitFilesCache, root))
        : (projCommitted ??= committedFiles(gitFilesCache, root))
      if (committed(path.join(root, rel))) continue
      if (cache.memo.isOutputsCurrent(root, [{ ...row, path: rel }])) found.add(rel)
    }
  }
  return { rels: [...rels], wsRels: [...wsRels] }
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
    const dirPrefixes = markAdders(node, dirPrefixesOf(outputs, wsOutputs))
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
    // Taken while another set of tasks added to this tree: a file it excused may be a stray now.
    if (dirRows.some((r) => isAddersMark(r.path) && !dirPrefixes.includes(r.path))) return undefined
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

/**
 * The names `names` has for a path: itself, and on a Mac's disk each other
 * spelling of the same file (its folder keeps the first task's).
 */
function spelledIn(
  names: () => { has(abs: string): boolean; keys(): Iterable<string> },
): (abs: string) => readonly string[] {
  let byFold: Map<string, string[]> | undefined
  return (abs) => {
    if (!MAC_NAMES) return names().has(abs) ? [abs] : []
    if (byFold === undefined) {
      byFold = new Map()
      for (const n of names().keys()) {
        const same = byFold.get(fold(n))
        if (same === undefined) byFold.set(fold(n), [n])
        else same.push(n)
      }
    }
    return (byFold.get(fold(abs)) ?? []).filter((n) => n === abs || isOne(n, abs))
  }
}

/** Whether two names are one file or folder on this disk. */
function isOne(a: string, b: string): boolean {
  const [x, y] = [lstatOrAbsent(a), lstatOrAbsent(b)]
  return x !== undefined && x.ino === y?.ino && x.dev === y.dev
}

/**
 * `respell` where tasks share the folder: a file gets the entry's spelling, and
 * a folder only when all in it is the entry's, `going`, or has that spelling in
 * the rows of a task `above`. Another task's file keeps the name its own entry
 * holds. A committed file stays as git spells it.
 */
function respellOwn(
  root: string,
  held: readonly string[],
  going: readonly string[],
  committed: (abs: string) => boolean,
  above?: (abs: string) => readonly string[],
): void {
  if (!MAC_NAMES) return
  const files = new Set([...held, ...going].map((f) => fold(stripTrailingSlash(f))))
  const inFolder = new Map<string, Set<string>>()
  for (const f of held)
    for (let at = stripTrailingSlash(f); at !== '.'; at = path.posix.dirname(at)) {
      const dir = path.posix.dirname(at)
      const names = inFolder.get(dir)
      if (names === undefined) inFolder.set(dir, new Set([path.posix.basename(at)]))
      else names.add(path.posix.basename(at))
    }
  const allOwn = (dir: string, to: string): boolean => {
    const there = readdirSync(path.join(root, dir), { withFileTypes: true })
    if (there.length === 0) return files.has(fold(dir))
    return there.every((e) => {
      const rel = `${dir}/${e.name}`
      const abs = path.join(root, rel)
      if (e.isDirectory()) return allOwn(rel, to)
      if (committed(abs)) return false
      return files.has(fold(rel)) || above?.(abs).some((n) => n.startsWith(to)) === true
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
        if (lstatSync(a).isDirectory() && !allOwn(from, b + path.sep)) continue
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

/** Whether a folder stands where the entry holds a file, or something else where it holds a folder. */
function isBlocked(root: string, held: readonly string[]): boolean {
  const dirs = new Set<string>()
  for (const h of held) {
    if (h.endsWith('/')) continue
    if (lstatOrAbsent(path.join(root, h))?.isDirectory() === true) return true
    for (let i = h.lastIndexOf('/'); i > 0; i = h.lastIndexOf('/', i - 1)) {
      const dir = h.slice(0, i)
      if (dirs.has(dir)) break
      dirs.add(dir)
      if (lstatOrAbsent(path.join(root, dir))?.isDirectory() === false) return true
    }
  }
  return false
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

/** `found` without another spelling of a file in `held`, where the disk takes both for one. */
function noTwins(root: string, found: string[], held: readonly string[]): string[] {
  if (!MAC_NAMES || found.length === 0) return found
  const wanted = new Map(held.map((h) => [fold(h), h]))
  return found.filter((f) => {
    const twin = wanted.get(fold(f))
    return twin === undefined || !isOne(path.join(root, twin), path.join(root, f))
  })
}

function notHeld(found: readonly string[], held: readonly string[]): string[] {
  const keep = new Set(held.map(fold))
  return found.filter((f) => !keep.has(fold(f)))
}

/** The step that runs next, and whether what a step after it made is cleared first. */
export interface RunsNext {
  readonly id: string
  readonly again: (id: string) => boolean
}

/**
 * `tookAs`, less what a cached task above made: that one's entry, or its next run, lays it again.
 * `ran`: with it, where that run was now and wrote only what changed.
 */
export function tookOfUncached(
  args: ExecuteArgs,
  { id, addsToOutputsOf }: TaskNode,
  ran = false,
  runs?: RunsNext,
): ReadonlyMap<string, Took> {
  const { run } = args
  const took = tookAs(run.workspaceRoot, id)
  if (took.size === 0) return took
  // One outside the run is told here only of those above it that run.
  const adds = run.laterWriters?.anywhere(id)?.addsToOutputsOf ?? addsToOutputsOf ?? []
  const above = adds.flatMap((up) => run.laterWriters?.anywhere(up) ?? [])
  const keepers = above.filter((up) => keepsOutputs(up, run.cleanOutputs))
  // One that starts clean makes its own again, once they go before a task above it runs.
  // One that keeps its files too, where all are cached and that task clears them (`clearEarlierRun`).
  const all =
    keepers.every((up) => up.config.cache === true) &&
    keepers.some((up) => up.id === runs?.id && (up.addsToOutputsOf?.length ?? 0) > 0)
  const again = above
    .filter((up) => !keepsOutputs(up, run.cleanOutputs) || (all && up.config.cache === true))
    .filter((up) => runs?.again(up.id) === true && up.addsToOutputsOf?.includes(runs.id) === true)
    .map((up) => {
      const wrote = wroteLast(run, up)
      // Not what it made of a page it took itself, where nobody makes that one again.
      const took = tookOfUncached(args, up, ran, runs)
      if (took.size === 0) return wrote
      const of = new Set([...took.values()].flatMap(({ to }) => to))
      for (const f of lastJoined(run.workspaceRoot, up.id)) of.add(f)
      return (f: string) => (of.has(f) ? false : wrote(f))
    })
  const lost = (f: string): boolean => !again.some((wrote) => wrote(f) === true)
  if (keepers.every((up) => up.config.cache === true)) {
    // Before the only one that keeps its files runs, those of one that starts clean are made again.
    const here = (id: string): boolean =>
      id === runs?.id ? keepers.length > 1 : preRunOf(args, id) !== undefined
    return ran && keepers.some((up) => here(up.id))
      ? new Map([...took].filter(([f]) => heldStat(f) === undefined && lost(f)))
      : new Map()
  }
  // One behind an uncached one works on the pages that one wrote now: its next entry lacks others.
  const uncached = keepers.filter((up) => up.config.cache !== true).map((up) => up.id)
  const cached = keepers
    .filter((up) => up.config.cache === true)
    .filter((up) => !uncached.some((u) => up.addsToOutputsOf?.includes(u)))
    // Nor the one that runs, or one behind it: that goes by its record, and no entry lays them.
    .filter(({ id: at, addsToOutputsOf: of }) => at !== runs?.id && !of?.includes(runs?.id ?? ''))
    // Not one its note names no more: an old entry holds that, and one after it makes it now.
    // Nor the one asked for, of a page it made by other work: it may make that no more.
    .map((up) => {
      const wrote = wroteLast(run, up)
      const now = up.id === args.node.id && !isBanner(run.workspaceRoot, up) && madeUnder(run, up)
      return {
        holds: entriesHold(args, up, false),
        wrote: (f: string) => (now !== false && wrote(f) === true ? now(f) : wrote(f)),
      }
    })
  return new Map(
    [...took]
      .filter(([f]) => !cached.some(({ holds, wrote }) => holds(f) && wrote(f) !== false))
      .filter(([f]) => lost(f)),
  )
}

/** The names, up to the first dot, of what the tasks above `w` read. Undefined: one names no inputs. */
export async function sourcesAbove(
  args: ExecuteArgs,
  w: TaskNode,
): Promise<ReadonlySet<string> | undefined> {
  const { run } = args
  const sources = new Set<string>()
  for (const id of run.laterWriters?.anywhere(w.id)?.addsToOutputsOf ?? w.addsToOutputsOf ?? []) {
    const up = run.laterWriters?.anywhere(id)
    if (up === undefined || !keepsOutputs(up, run.cleanOutputs)) continue
    const its = await sourcesOf(args, up)
    if (its === undefined) return undefined
    for (const name of its) sources.add(name)
  }
  return sources
}

/** Which pages a step made here by its note, in whichever of its runs, but one whose source is gone. */
export async function makesStill(
  args: ExecuteArgs,
  node: TaskNode,
): Promise<(abs: string) => boolean> {
  const made = wroteLast(args.run, node, true)
  const sources = await sourcesOf(args, node)
  return (abs) => made(abs) === true && sources?.has(stemOf(abs)) !== false
}

/** One of `pages` whose source was saved after it was made: this step's tool would have made it anew. */
export async function olderThanSource(
  args: ExecuteArgs,
  pages: readonly string[],
): Promise<string | undefined> {
  if (pages.length === 0) return undefined
  const files = await inputsOf(args, args.node)
  return pages.find((page) => {
    const made = heldStat(page)?.mtimeMs ?? Infinity
    return files?.some((f) => stemOf(f) === stemOf(page) && (heldStat(f)?.mtimeMs ?? 0) > made)
  })
}

/** The files a task and those above it read, workspace-relative. Undefined: one names no inputs. */
export async function sourcesWithAbove(args: ExecuteArgs): Promise<string[] | undefined> {
  const { node, run } = args
  const files = new Set<string>()
  for (const id of [node.id, ...(node.addsToOutputsOf ?? [])]) {
    const t = id === node.id ? node : run.laterWriters?.node(id)
    const its = t && (await inputsOf(args, t))
    if (its === undefined) return undefined
    for (const f of its) files.add(relPosix(run.workspaceRoot, f))
  }
  return [...files]
}

async function sourcesOf(
  args: ExecuteArgs,
  node: TaskNode,
): Promise<ReadonlySet<string> | undefined> {
  const files = await inputsOf(args, node)
  return files && new Set(files.map(stemOf))
}

async function inputsOf(
  { run }: ExecuteArgs,
  node: TaskNode,
): Promise<readonly string[] | undefined> {
  if (node.config.inputs === undefined) return undefined
  const nestedProjectDirs = [...(run.nestedDirsOf?.(node.projectDir, node.projectName) ?? [])]
  return await inputFilesOf({ ...run, node, upstream: [], nestedProjectDirs })
}

/**
 * What stands for the pages of a cached task under `key`: their bytes, as a library's edit moves
 * the key and no page. The key where no entry names them. Asked of the disk once a key.
 */
export async function pagesOf(args: ExecuteArgs, node: TaskNode, key: string): Promise<string> {
  const { cache, workspaceRoot: root } = args.run
  const known = lastPages(root, node.id, key)
  if (known !== undefined) return known
  const rows = cache.memo.loadOutputFilesBatch([key]).get(key) ?? []
  if (rows.length === 0 || rows.some((r) => r.path.endsWith('/') || r.mode === LINK_MODE))
    return key
  const pages = await Promise.all(
    rows.map(async ({ path: at, mode }) => {
      const ws = at.startsWith(WORKSPACE_OUTPUT_PREFIX)
      const abs = ws
        ? path.join(root, at.slice(WORKSPACE_OUTPUT_PREFIX.length))
        : path.join(node.projectDir, at)
      return [at, mode, await cache.memo.hashFile(abs).catch(() => undefined)]
    }),
  )
  if (pages.some(([, , bytes]) => bytes === undefined)) return key
  const as = xxh3hex(JSON.stringify(pages.sort(([a], [b]) => (a! < b! ? -1 : 1))))
  notePages(root, node.id, key, as)
  return as
}

/** Whether a task makes its pages of files it reads as inputs, not of the pages of the tasks above. */
export async function compiles(args: ExecuteArgs, node: TaskNode): Promise<boolean> {
  if ((node.addsToOutputsOf ?? []).length === 0) return true
  const root = args.run.workspaceRoot
  if (tookAs(root, node.id).size > 0) return false
  const sources = await sourcesOf(args, node)
  if (sources === undefined) return false
  const theirs = (node.addsToOutputsOf ?? []).map((id) => lastMade(root, id)?.made)
  const its = (f: string): boolean =>
    sources.has(stemOf(f)) && !theirs.some((made) => made?.has(f) === true)
  const made = [...(lastMade(root, node.id)?.made ?? [])]
  // Its own page, written again, lay there too.
  const stamped = [...lastStamped(root, node.id).keys()]
  const command = JSON.stringify(node.config.exec)
  // It writes nothing once all is up to date, and a later step took its pages away.
  if (made.length === 0 && stamped.every(its)) return lastCompiled(root, node.id, command)
  const is = stamped.every(its) && made.some(its)
  noteCompiles(root, node.id, command, is)
  return is
}

/**
 * What `w` made of a page that it removed (`x.js` renamed to `x.mjs`), where the uncached task
 * above has not written that one again: its tool's record, which nobody declared, calls it done,
 * and nobody would make either again. Not where the page's source, by its name, is gone.
 * `exact`: only what was noted as made, not each file with the page's name (another task's then).
 */
export async function renamedBy(
  args: ExecuteArgs,
  w: TaskNode,
  exact = false,
  runs?: RunsNext,
): Promise<(abs: string) => boolean> {
  const taken = await takenBy(args, w, runs)
  if (taken.size === 0) return () => false
  const kept = [...taken].filter(([, { stays }]) => stays)
  const stems = new Set(exact ? [] : kept.map(([f]) => stemOf(f)))
  const named = new Set(kept.flatMap(([, { to }]) => to))
  if (kept.length > 0) for (const f of lastJoined(args.run.workspaceRoot, w.id)) named.add(f)
  return (abs) => named.has(abs) || stems.has(stemOf(abs))
}

/** The files this task made of pages it removed, by its note, as it would make them now (`by`). */
export async function madeHere(args: ExecuteArgs, by: string): Promise<(abs: string) => boolean> {
  if (by === '') return () => false
  const taken = [...(await takenBy(args, args.node)).values()]
  const made = new Set(taken.flatMap((t) => (t.stays && t.by === by ? t.to : [])))
  return (abs) => made.has(abs)
}

const lastEnd = (f: string): string => path.extname(f).slice(1)

/**
 * `renamedBy` of `w`, and what it made of a page that another task then removed: by that page's
 * name without its ends (`x.js.gz`, `x.min.js` and its map of `x.js`), but no `x.css`; or with
 * more before or behind it (`old-x.js`, `x-1a2b.js`).
 */
export async function madeOfTaken(
  args: ExecuteArgs,
  w: TaskNode,
  exact = false,
  runs?: RunsNext,
): Promise<(abs: string) => boolean> {
  const renamed = await renamedBy(args, w, exact, runs)
  /** By name without ends, the last ends of the pages; none for one of a deleted source. */
  const pages = new Map<string, Set<string>>()
  /** What that task made of them, whatever its name: this one may have written into it since. */
  const theirs = new Set<string>()
  // Made of its own pages alone, a page goes with them: its tool's record, perhaps.
  const own = lastAdded(args.run.workspaceRoot, w.id)
  let ofOthers = false
  // Also one out of the config since: nobody makes again what it took.
  const away = awayAdders(args, w.id).map((a) => ({ ...w, id: a.id, projectDir: a.projectDir }))
  for (const a of [...(args.run.overlapping?.get(w.id) ?? []), ...away])
    for (const [f, { stays, to }] of await takenBy(args, a, runs)) {
      if (stays) for (const made of to) theirs.add(made)
      if (stays && !own.has(f)) ofOthers = true
      const ends = pages.get(stemOf(f)) ?? new Set()
      pages.set(stemOf(f), stays ? ends.add(lastEnd(f)) : ends)
    }
  if (![...pages.values()].some((ends) => ends.size > 0)) return renamed
  const joined = new Set(ofOthers ? lastJoined(args.run.workspaceRoot, w.id) : [])
  return (abs) => {
    if (renamed(abs) || theirs.has(abs)) return true
    const of = piecesOf(stemOf(abs)).flatMap((name) => pages.get(name) ?? [])
    if (of.length === 0) return joined.has(abs)
    const ends = of.flatMap((names) => [...names])
    const its = path.basename(abs).split('.').slice(1)
    // `x.d.mts` of `x.d.ts`.
    return ends.some((end) => end === '' || its.some((e) => e.endsWith(end)))
  }
}

/** `a-b-c`, and each run of whole words in it: `a`, `a-b`, `b`, `b-c`, `c`. */
function piecesOf(stem: string): string[] {
  const words = [...stem.matchAll(/[a-z\d]+/gi)].map((m) => [m.index, m.index + m[0].length])
  const pieces = words.flatMap(([from], i) => words.slice(i).map(([, to]) => stem.slice(from, to)))
  return [...new Set([stem, ...pieces])]
}

/** The pages `w` removed that nobody makes again, and whether each one's source is still there. */
async function takenBy(
  args: ExecuteArgs,
  w: TaskNode,
  runs?: RunsNext,
): Promise<ReadonlyMap<string, Took & { stays: boolean }>> {
  const took = tookOfUncached(args, w, true, runs)
  if (took.size === 0) return new Map()
  const sources = await sourcesAbove(args, w)
  return new Map(
    [...took].map(([f, was]) => {
      const stays = !was.sourced || sources?.has(stemOf(f)) !== false
      return [f, { ...was, stays }]
    }),
  )
}
