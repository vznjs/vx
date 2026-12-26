// What a MISS leaves behind once the command exited 0 and the task will
// save: the declared outputs resolved, the artifact and its rows saved in
// one transaction, the whole-subtree output prefixes recorded for the
// next hit's skip-restore, and the exact written paths marked against the
// git snapshot so a same-project consumer re-spawns git only when its
// globs can see them. Stale-hit-critical: a line moved here changes what
// a later run replays.

import type { KeyCheck } from './input-recheck.js'
import { existsSync, readdirSync, type Stats } from 'node:fs'
import path from 'node:path'
import {
  type CacheLayer,
  committedFiles,
  committedPastOutputLinks,
  type GitFilesCache,
  keptOpen,
  OutputMovedError,
  resolveOutputTree,
  outputWalkTakes,
  resolveOutputs,
  resolveWorkspaceOutputs,
  resolveWorkspaceOutputTree,
  type TaskInputComponent,
} from '../cache/index.js'
import { linkTargetBytes, type TakenStats, WORKSPACE_OUTPUT_PREFIX } from '../memo/index.js'
import type { TaskNode, TaskOutcome } from '../graph/index.js'
import {
  anyTaskGlob,
  braceAlternatives,
  asTrees,
  isLiteralPattern,
  literalPath,
  normalizeGlob,
  outputTreePrefixes,
  restorableOutput,
  outputExcluded,
  printable,
  lstatOrAbsent,
  relPosix,
  span,
  splitNegations,
  staticPrefix,
  statOrAbsent,
  stripTrailingSlash,
  taskGlob,
  xxh3hex,
} from '../util/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { atOrUnder } from '../sandbox/index.js'
import type { OutputSet } from './attempt-outputs.js'
import { laidRows } from './laid-rows.js'
import { forgetGroupVerdicts } from './task-policy.js'

/** A snapshot request for `recordOutputDirs`, taken at run end. */
export interface OutputDirSnapshot {
  hash: string
  projectDir: string
  prefixes: readonly string[]
  workspaceRoot: string
  /** Whether the files the run-end walk saw are the entry's rows (`recordOutputDirs`). */
  holds: (files: readonly string[], rows: ReadonlyArray<{ path: string }>) => boolean
  /**
   * Taken only at run end: a dependant's glob adds to this tree, and a walk
   * before it wrote would stamp directories its write then moves.
   */
  atEnd?: boolean
}

const ADDERS_MARK = '.vx-adders-'

export const isAddersMark = (prefix: string): boolean => prefix.startsWith(ADDERS_MARK)

/**
 * A snapshot's prefixes, with one that names no folder for the globs of the
 * tasks adding to this tree: the snapshot excuses their files, and one that
 * left the config leaves a stray no folder's date tells of.
 */
export function markAdders(
  node: TaskNode,
  prefixes: readonly string[] | null,
): readonly string[] | null {
  const added = node.outputsAddedToBy ?? []
  if (prefixes === null || added.length === 0) return prefixes
  return [...prefixes, ADDERS_MARK + xxh3hex(JSON.stringify(added))]
}

/**
 * The `holds` of a run-end snapshot: the files under the prefixes are the
 * entry's rows, by the rule the next hit's walk applies. An
 * additive task's rows need only be present (the upstream's files sit
 * beside them); an upstream's tree may also hold what a dependant's glob
 * adds. A stray a later task or another process wrote there before run
 * end refuses the snapshot, and the next hit walks and restores
 * (item 1087). The run reads every snapshot's rows in one batch.
 */
export function entryHolds(
  node: TaskNode,
  outputs: readonly string[],
  nestedProjectDirs: string[],
  workspaceRoot: string,
): (files: readonly string[], rows: ReadonlyArray<{ path: string }>) => boolean {
  const takesOwn = outputWalkTakes(node.projectDir, outputs, nestedProjectDirs)
  const takesWs = restorableOutput(
    node.config.outputs?.workspaceFiles ?? [],
    'workspace',
    workspaceRoot,
  )
  const ws = WORKSPACE_OUTPUT_PREFIX
  const takes = (p: string): boolean =>
    p.startsWith(ws) ? takesWs(p.slice(ws.length)) : takesOwn(p)
  return (walked, rows) => {
    // A root-anchored glob's snapshot walks the whole project: only what
    // the glob takes is the entry's.
    const files = walked.filter(takes)
    const expected = new Set(rows.map((r) => r.path).filter((p) => !p.endsWith('/')))
    const seen = new Set(files)
    if ((node.addsToOutputsOf?.length ?? 0) > 0) return [...expected].every((p) => seen.has(p))
    const added = (node.outputsAddedToBy ?? []).flatMap((g) => asTrees([g])).map(taskGlob)
    const isAdded = (f: string): boolean => {
      const rel = f.startsWith(ws) ? f.slice(ws.length) : f
      return added.some((g) => g.match(rel))
    }
    const kept = files.filter((f) => expected.has(f) || !isAdded(f))
    return kept.length === expected.size && kept.every((f) => expected.has(f))
  }
}

/**
 * The output-directory snapshots, taken once the directories are old enough
 * for the snapshot's racy window. Each walk is held to its entry's rows
 * (item 1087): the ones this process stamped as it saved or restored the
 * entry, else read in one batch (read per snapshot, each read also flushed
 * the snapshots before it, one transaction apiece: +110 ms at 1,000). A few
 * walks at a time: each is an lstat + readdir per prefix; the rows land
 * together at close, in one transaction. `unread`: a snapshot whose rows
 * this process holds none of goes there instead of being read.
 */
export async function recordOutputDirSnapshots(
  cache: CacheLayer,
  snapshots: readonly OutputDirSnapshot[],
  unread?: OutputDirSnapshot[],
): Promise<void> {
  const rowsOf = new Map<string, ReadonlyArray<{ path: string }>>()
  const toRead: OutputDirSnapshot[] = []
  for (const s of snapshots) {
    const stamped = cache.memo.stampedRowsOf?.(s.hash)
    if (stamped !== undefined) rowsOf.set(s.hash, stamped)
    else toRead.push(s)
  }
  let ready = snapshots
  if (unread !== undefined) {
    ready = snapshots.filter((s) => rowsOf.has(s.hash))
    unread.push(...toRead)
  } else {
    for (let i = 0; i < toRead.length; i += 900) {
      const batch = cache.memo.loadOutputFilesBatch(toRead.slice(i, i + 900).map((s) => s.hash))
      for (const [hash, rows] of batch) rowsOf.set(hash, rows)
    }
  }
  for (let i = 0; i < ready.length; i += 32) {
    await Promise.all(
      ready
        .slice(i, i + 32)
        .map((s) =>
          cache.memo.recordOutputDirs?.(
            s.hash,
            s.projectDir,
            s.prefixes,
            (files) => s.holds(files, rowsOf.get(s.hash) ?? []),
            s.workspaceRoot,
          ),
        ),
    )
  }
}

/** How long a snapshot waits, at least, before the run takes it while it goes. */
const SNAPSHOT_AGE_TICKS = 3
const SNAPSHOT_TICK_MS = 1000

/**
 * Takes `snapshots` while the run goes, each once it is two ticks (2 s) old,
 * far past the racy window, on a main thread a long run leaves mostly idle:
 * at its end, the walks of 8,002 tasks held a cold run's exit ~40 ms. Only
 * those whose rows this process stamped: a read here would make a run's
 * statements depend on how long it took. The returned stop waits for a walk
 * in flight and hands back the rest for the run-end pass: the last seconds'
 * snapshots, the unstamped, and those `atEnd` holds back.
 */
export function snapshotWhileRunning(
  cache: CacheLayer,
  snapshots: readonly OutputDirSnapshot[],
  tickMs = SNAPSHOT_TICK_MS,
): () => Promise<OutputDirSnapshot[]> {
  const marks: number[] = []
  let taken = 0
  const atEnd: OutputDirSnapshot[] = []
  let walking: Promise<void> = Promise.resolve()
  const timer = setInterval(() => {
    marks.push(snapshots.length)
    if (marks.length > SNAPSHOT_AGE_TICKS) marks.shift()
    if (marks.length < SNAPSHOT_AGE_TICKS || marks[0]! <= taken) return
    const fresh = snapshots.slice(taken, marks[0])
    taken = marks[0]!
    walking = walking
      .then(() => {
        const due: OutputDirSnapshot[] = []
        for (const s of fresh) (s.atEnd === true ? atEnd : due).push(s)
        // A snapshot only spares the next hit a walk: one that fails is
        // left to that walk, never to the run.
        return recordOutputDirSnapshots(cache, due, atEnd)
      })
      .catch(() => {})
  }, tickMs)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await walking
    return [...atEnd, ...snapshots.slice(taken)]
  }
}

export interface SaveMissArgs {
  node: TaskNode
  hash: string
  cache: CacheLayer
  log: Logger
  workspaceRoot: string
  nestedProjectDirs: string[]
  gitFilesCache?: GitFilesCache | undefined
  /** Declared `outputs.files` / `.workspaceFiles`. */
  outputs: readonly string[]
  wsOutputs: readonly string[]
  /**
   * An ADDITIVE task's own set (item 588): the files its run added or
   * changed under its declared outputs, resolved by execute-task against
   * the stamp it took before the run. Replaces the glob walk below, which
   * would also take the upstream's files the task adds beside.
   */
  ownOutputFiles?: string[] | undefined
  /** The empty folders an additive task made. */
  ownOutputDirs?: string[] | undefined
  /** `ownOutputFiles` for `outputs.workspaceFiles` (A-43). */
  ownWsOutputFiles?: string[] | undefined
  ownWsOutputDirs?: string[] | undefined
  /** `ExecuteResult.foreignOutputs`: not the task's, so not its entry's. */
  foreignOutputs?: readonly string[] | undefined
  /** The Tier-3 input fingerprint rows captured by the pre-exec describe. */
  captured: readonly TaskInputComponent[]
  command: string
  durationMs: number
  stdout: string
  /** The execution's usage, when the runner reported it — rides the artifact's sidecar. */
  cpuMs?: number | undefined
  peakRssBytes?: number | undefined
  /** When present, the directory snapshot is queued here instead of taken now. */
  outputDirSnapshots?: OutputDirSnapshot[] | undefined
  /**
   * When present, the cache save itself runs off the execution slot: the
   * outputs are resolved and the git snapshot marked here, in the slot
   * (a same-project downstream task reads both), and the pack + write +
   * index go to the run's save lane (save-lane.ts).
   */
  deferSave?: ((save: () => Promise<void>, taskId: string) => Promise<boolean>) | undefined
  /** Another machine ran it: its files here may be the ones the cache's own entry laid. */
  ranElsewhere?: boolean | undefined
  /** `outputs.clean: false`, its own or the workspace's (`TaskPolicy.keepOutputs`). */
  keepsOutputs?: boolean | undefined
  /** Time the save and size its artifact, for a telemetry sink: one stat. */
  measure?: boolean | undefined
  /** The attempt's outputs check, asked again (`missingOutputs`): whether it would refuse the disk now. */
  outputsMissing?: (() => boolean) | undefined
  /** A committed output written over since the save was decided (absolute). */
  writtenOver?: (() => string | undefined) | undefined
  /** The save found an output changed (absolute): it is not the one a dependant's key names. */
  onLost?: ((file: string) => void) | undefined
}

/** What a measured save cost, on the outcome once it lands. */
export interface SaveFacts {
  saveMs?: number
  artifactBytes?: number
  /** The saved files' bytes, as a hit's `outputBytes` counts them: the row's `outputs`. */
  outputBytes?: number
  /** The entry landed: the outcome's `saved`, set only once it has. */
  saved?: true
  /**
   * A save's re-check after the slot went, or outputs gone before the save
   * packed them (`TaskOutcome.cache.unkeyed`).
   */
  unkeyed?: true
  /** The input that re-check found moved (`TaskOutcome.cache.driftedInput`). */
  driftedInput?: string | null
}

/** `facts` with what a re-check run after the slot went found, and an unsaved miss's bytes. */
export function withCheckFacts(
  facts: SaveFacts,
  check: KeyCheck,
  unsavedBytes: number | undefined,
): SaveFacts {
  if (!check.unkeyed && check.drifted === undefined && unsavedBytes === undefined) return facts
  const out: SaveFacts = { ...facts }
  if (check.unkeyed) out.unkeyed = true
  if (check.drifted !== undefined) out.driftedInput = check.drifted
  if (unsavedBytes !== undefined) out.outputBytes = unsavedBytes
  return out
}

/** The outcome a deferred save settles: what the save cost, folded in. */
export function withSaveFacts(o: TaskOutcome, f: SaveFacts): TaskOutcome {
  if (f.saveMs !== undefined) (o.timing ??= {}).saveMs = f.saveMs
  if (
    f.artifactBytes === undefined &&
    f.outputBytes === undefined &&
    f.saved === undefined &&
    f.unkeyed === undefined &&
    f.driftedInput === undefined
  )
    return o
  const cache = (o.cache ??= {})
  if (f.unkeyed !== undefined) {
    cache.unkeyed = true
    forgetGroupVerdicts()
  }
  if (f.driftedInput !== undefined) cache.driftedInput = f.driftedInput
  if (f.artifactBytes !== undefined) cache.artifactBytes = f.artifactBytes
  if (f.outputBytes !== undefined) cache.outputBytes = f.outputBytes
  // One answered from the executor's own store is a hit, as one a cache layer restored.
  if (f.saved !== undefined && o.status !== 'cache-hit-remote') cache.saved = f.saved
  return o
}

/**
 * `tree` without what lies at or under `foreign`. With `folders`, one the task
 * made and only others filled is an empty one of its own.
 */
export function without<T extends { files: string[]; emptyDirs: string[]; special?: string[] }>(
  foreign: readonly string[] | undefined,
  tree: T,
  folders: boolean,
): T {
  if (foreign === undefined || foreign.length === 0) return tree
  const theirs = (f: string): boolean => foreign.some((d) => atOrUnder(stripTrailingSlash(f), d))
  const files = tree.files.filter((f) => !theirs(f))
  const emptyDirs = new Set(tree.emptyDirs.filter((f) => !theirs(f)))
  if (folders && files.length > 0)
    for (const d of new Set(tree.files.filter(theirs).map(path.dirname)))
      if (!theirs(d) && !files.some((f) => atOrUnder(f, d))) emptyDirs.add(d)
  return {
    ...tree,
    files,
    emptyDirs: [...emptyDirs].sort(),
    ...(tree.special === undefined ? {} : { special: tree.special.filter((f) => !theirs(f)) }),
  }
}

/**
 * `landed` settles when the entry is in the cache — at once without a lane —
 * with what it cost when `measure` asked.
 */
export async function saveMiss(
  a: SaveMissArgs,
): Promise<{ landed: Promise<SaveFacts>; gone?: true }> {
  const { node, cache, log } = a
  const endResolve = span('miss: resolve outputs')
  // An additive task owns only the files it wrote (item 588) and the empty folders it made.
  const own = laidOnly(a)
  const tree = own.project(
    without(
      a.foreignOutputs,
      a.ownOutputFiles !== undefined
        ? { files: a.ownOutputFiles, emptyDirs: a.ownOutputDirs ?? [], special: [] }
        : await resolveOutputTree({
            projectDir: node.projectDir,
            outputs: a.outputs,
            nestedProjectDirs: a.nestedProjectDirs,
            inputs: {
              projectDir: node.projectDir,
              workspaceRoot: a.workspaceRoot,
              declared: node.config.inputs,
            },
            special: true,
          }),
      a.ownOutputFiles === undefined,
    ),
  )
  const outputFiles = tree.files
  const wsTree = own.workspace(
    without(
      a.foreignOutputs,
      a.ownWsOutputFiles !== undefined
        ? { files: a.ownWsOutputFiles, emptyDirs: a.ownWsOutputDirs ?? [], special: [] }
        : await resolveWorkspaceOutputTree({
            workspaceRoot: a.workspaceRoot,
            outputs: a.wsOutputs,
            inputs: {
              projectDir: node.projectDir,
              workspaceRoot: a.workspaceRoot,
              declared: node.config.inputs,
            },
            special: true,
          }),
      a.ownWsOutputFiles === undefined,
    ),
  )
  const wsOutputFiles = wsTree.files
  endResolve()
  // A FIFO, socket or device holds no bytes to store (opening a FIFO waits
  // for a writer, nx#35228), so it stays out of the entry; said, because a
  // hit restores the tree without it.
  const special = [
    ...tree.special.map((p) => relPosix(node.projectDir, p)),
    ...wsTree.special.map((p) => relPosix(a.workspaceRoot, p)),
  ]
  if (special.length > 0) {
    warnOf(log)(
      `[vx] ${node.id}: ${special.join(', ')} ${special.length === 1 ? 'is' : 'are'} not a regular file or symlink ` +
        `(a FIFO, socket or device): vx does not cache ${special.length === 1 ? 'it' : 'them'}, so a hit restores the outputs without ${special.length === 1 ? 'it' : 'them'} ` +
        `— emit a file there, or take ${special.length === 1 ? 'it' : 'them'} back with a '!' entry`,
    )
  }
  // A committed file reached through a linked output head is keyed by no
  // name: saved, a hit would write these bytes over a newer commit of it.
  const pastLinks = [
    ...committedPastOutputLinks(
      node.projectDir,
      a.outputs,
      outputFiles,
      committedFiles(a.gitFilesCache, node.projectDir),
    ).map((f) => relPosix(node.projectDir, f)),
    ...committedPastOutputLinks(
      a.workspaceRoot,
      a.wsOutputs,
      wsOutputFiles,
      committedFiles(a.gitFilesCache, a.workspaceRoot),
    ).map((f) => relPosix(a.workspaceRoot, f)),
  ]
  if (pastLinks.length > 0) {
    warnOf(log)(pastLinksLine(node.id, pastLinks))
    markWritten(a, outputFiles, wsOutputFiles)
    return { landed: Promise.resolve({}) }
  }
  // `dist/*` takes `dist/assets` only while empty: a pass that saved the
  // page alone restored no assets elsewhere under a green run. An additive
  // task owns only the files it wrote, so a folder holds others' files.
  const reached = [
    ...(a.ownOutputFiles !== undefined
      ? []
      : reachedFolders(
          { base: node.projectDir, globs: a.outputs, nestedDirs: a.nestedProjectDirs },
          new Set(outputFiles),
        )),
    ...(a.ownWsOutputFiles !== undefined
      ? []
      : reachedFolders(
          { base: a.workspaceRoot, globs: a.wsOutputs, nestedDirs: [], scope: 'workspace' },
          new Set(wsOutputFiles),
        )),
  ]
  if (reached.length > 0) {
    warnOf(log)(reachedLine(node.id, reached))
    markWritten(a, outputFiles, wsOutputFiles)
    return { landed: Promise.resolve({}) }
  }
  // The mirror of the input warning: declared outputs that resolve to
  // nothing save an empty artifact, and the next hit "restores" it —
  // the build that ran nowhere looks like a build that ran. `files: []`
  // is a deliberate cached no-op and says nothing; a glob that matched
  // nothing is a glob against the wrong directory.
  const noFiles =
    a.outputs.length + a.wsOutputs.length > 0 && outputFiles.length + wsOutputFiles.length === 0
  // Empty directories are saved and a hit makes them, unless the attempt's
  // check would now refuse them: its files were deleted as the task ended,
  // the folder left standing, and every later hit was up to date with none.
  // One look: the save's verdict and the `gone` it hands dependants agree.
  const missingNow = noFiles ? a.outputsMissing?.() : undefined
  // One that adds to a folder other tasks fill, and had nothing to write there:
  // the files lie there as theirs, whose entries its key folds. Refused, a tool
  // that writes only what changed ran on every run over a committed `dist`.
  const adds = a.ownOutputFiles !== undefined || a.ownWsOutputFiles !== undefined
  const empty =
    noFiles &&
    (missingNow === true ||
      (tree.emptyDirs.length + wsTree.emptyDirs.length === 0 && !(adds && missingNow === false)))
  // A literal output the attempt found and the tree lacks was deleted as the
  // task ended: the entry would hold the others alone, up to date on every
  // hit. Judged on the tree the save packs, not a second look at the disk
  // (a file put back by then is still not in it). Only where the attempt
  // checked the disk, and not for an additive task's own files.
  if (
    !empty &&
    a.outputsMissing !== undefined &&
    ((a.ownOutputFiles === undefined &&
      literalOutsAbsent(a.outputs, node.projectDir, outputFiles, tree.emptyDirs)) ||
      (a.ownWsOutputFiles === undefined &&
        literalOutsAbsent(a.wsOutputs, a.workspaceRoot, wsOutputFiles, wsTree.emptyDirs)))
  ) {
    warnOf(log)(
      `[vx] ${node.id}: an output the task wrote is gone since its command ended — ` +
        `the result stands, but is not saved: a later hit would restore without it`,
    )
    markWritten(a, outputFiles, wsOutputFiles)
    return { landed: Promise.resolve({ unkeyed: true }), gone: true }
  }
  const dead = empty
    ? []
    : deadOutputGlobs(
        a,
        node.projectDir,
        [...outputFiles, ...tree.emptyDirs],
        [...wsOutputFiles, ...wsTree.emptyDirs],
      )
  if (empty) {
    // The attempt fails outputs that matched nothing, so here they matched
    // then and are gone now (a folder deleted as the task ended), or an
    // executor that does not check them landed none. An empty artifact
    // would make the next hit up to date with nothing restored.
    warnOf(log)(
      `[vx] ${node.id}: outputs matched no files (${[...a.outputs, ...a.wsOutputs].join(', ')}) — ` +
        `the result stands, but is not saved: a later hit would restore nothing` +
        bracketLiteralHint([
          ...a.outputs.map((g) => [node.projectDir, g] as const),
          ...a.wsOutputs.map((g) => [a.workspaceRoot, g] as const),
        ]),
    )
    markWritten(a, outputFiles, wsOutputFiles)
    // Gone only where the attempt's own rule says so now: an executor that
    // checks none may have landed none, an additive task added none, and a
    // socket the attempt counted is no file the save takes.
    if (missingNow !== true) return { landed: Promise.resolve({}) }
    return { landed: Promise.resolve({ unkeyed: true }), gone: true }
  }
  if (dead.length > 0) {
    const literal = [...a.outputs, ...a.wsOutputs].filter(
      (g) => !g.startsWith('!') && isLiteralPattern(g),
    )
    warnOf(log)(
      `[vx] ${node.id}: outputs matched no files (${dead.join(', ')}) — ` +
        `a later hit restores only the literal files (${literal.join(', ')})` +
        bracketLiteralHint([
          ...a.outputs.map((g) => [node.projectDir, g] as const),
          ...a.wsOutputs.map((g) => [a.workspaceRoot, g] as const),
        ]),
    )
  } else {
    // A look-alike beside outputs that matched: `café/**` typed composed
    // over a decomposed folder saved without it, and a hit restored none.
    for (const pair of [
      ...a.outputs.map((g) => [node.projectDir, g] as const),
      ...a.wsOutputs.map((g) => [a.workspaceRoot, g] as const),
    ]) {
      const hint = unicodeFormHint([pair])
      if (hint !== '')
        warnOf(log)(
          `[vx] ${node.id}: outputs matched no files (${pair[1]}) — a later hit restores none of it${hint}`,
        )
    }
  }
  const over = a.writtenOver?.()
  if (over !== undefined) {
    warnOf(log)(
      `[vx] ${node.id}: ${relPosix(a.workspaceRoot, over)} was changed as the task ended — the result stands, but is not saved`,
    )
    markWritten(a, outputFiles, wsOutputFiles)
    return { landed: Promise.resolve({ unkeyed: true }), gone: true }
  }
  const facts: SaveFacts = {}
  // Local writes off: the files' stats now, before the outcome lets a
  // dependant start; the save stamps only a file still as it was.
  const unstored = cache.localWritesEnabled === false
  const taken = unstored ? statsOf(outputFiles, true) : undefined
  const wsTaken = unstored ? statsOf(wsOutputFiles, true) : undefined
  // Taken before the outcome lets a dependant start, as the stats above.
  const held =
    a.ranElsewhere === true &&
    !unstored &&
    laidFromEntry(a, [...outputFiles, ...tree.emptyDirs], [...wsOutputFiles, ...wsTree.emptyDirs])
  const save = async (): Promise<void> => {
    const saveStart = a.measure === true ? performance.now() : 0
    const endSave = span('miss: save')
    // Tier-3 input fingerprint: the digest rows captured by the pre-exec
    // describe above, persisted with the entry inside `cache.save`'s
    // transaction. Miss path only — the warm/hit path never reaches here.
    const landing = cache.save({
      hash: a.hash,
      projectDir: node.projectDir,
      outputFiles,
      ...(tree.emptyDirs.length > 0 ? { outputDirs: tree.emptyDirs } : {}),
      // The root an output symlink's target must stay inside, outputs.workspaceFiles or not.
      workspaceRoot: a.workspaceRoot,
      ...(held ? { held } : {}),
      ...(a.writtenOver !== undefined ? { writtenOver: a.writtenOver } : {}),
      ...(wsOutputFiles.length > 0 ? { workspaceOutputFiles: wsOutputFiles } : {}),
      ...(wsTree.emptyDirs.length > 0 ? { workspaceOutputDirs: wsTree.emptyDirs } : {}),
      inputComponents: a.captured.map((c) => ({ entryHash: a.hash, ...c })),
      // No `exitCode`: the save only runs under `effectiveExitCode === 0`, and
      // the contract no longer accepts one — so the invariant is enforced by
      // the type rather than by every call site remembering the gate.
      entry: {
        taskId: node.id,
        command: a.command,
        durationMs: a.durationMs,
        stdout: a.stdout,
        ...(a.cpuMs !== undefined ? { cpuMs: a.cpuMs } : {}),
        ...(a.peakRssBytes !== undefined ? { peakRssBytes: a.peakRssBytes } : {}),
      },
    })
    await landing.catch((err: unknown) => {
      if (err instanceof OutputMovedError) a.onLost?.(err.file)
      // Gone as it was packed: a checkout removes a file before it writes it.
      else {
        const { code, path: file } = err as NodeJS.ErrnoException
        if (code === 'ENOENT' && file !== undefined) a.onLost?.(file)
      }
      throw err
    })
    endSave()
    // Local writes off (`--cache-policy local:`, or an unwritable cache
    // dir): the store kept what an earlier save of this key left, and its
    // rows name that build's files, not these. Stamped against them, a
    // dependant's save read its upstream's fresh outputs as changed
    // mid-run and was refused: these files are stamped in memory instead.
    const kept = !unstored
    const bytes = cache.outputBytes?.(a.hash)
    if (bytes !== undefined) facts.outputBytes = bytes
    if (a.measure === true) {
      facts.saveMs = Math.round(performance.now() - saveStart)
      // No local artifact (local writes off): no size to say.
      const size = !kept
        ? undefined
        : cache.artifactSize !== undefined
          ? cache.artifactSize(a.hash)
          : statOrAbsent(cache.outputsPath(a.hash))?.size
      if (size !== undefined) facts.artifactBytes = size
    }
    // The files the task just wrote are the entry's bytes: stamp them,
    // so the next hit can tell them from another entry's with the same
    // size and mtime (item 886).
    if (!kept) {
      const stamped = cache.memo.stampUnstored?.(
        a.hash,
        node.projectDir,
        a.workspaceRoot,
        taken!,
        wsTaken!,
      )
      if (stamped !== undefined) await stamped
      return
    }
    const stamped = cache.memo.recordOutputStamps?.(a.hash, node.projectDir, a.workspaceRoot)
    if (stamped !== undefined) await stamped
    // Saved whole, then put back by git before its stamp: left unstamped, it reads as unknown, not moved.
    const over = a.writtenOver?.()
    if (over !== undefined) a.onLost?.(over)
    const compared = cache.memo.settleResaved?.(a.hash, node.projectDir, a.workspaceRoot)
    if (compared !== undefined) await compared
    // The directory snapshot behind the next hit's skip-restore, taken at
    // run end from the run's list: the task wrote these directories
    // milliseconds ago, inside the snapshot's racy window, so a snapshot
    // taken here was refused and the next hit walked every output tree —
    // 1,000 walks, 296 ms accumulated, on the first warm run after a cold
    // build of the 1,000-project bench (2026-09-10). A caller with no
    // list gets no snapshot: recording here was that same refusal (item
    // 637 deleted the fallback and nothing reddened), and the next hit
    // walks, as it did.
    const savedDirPrefixes = markAdders(
      node,
      outputTreePrefixes(
        splitNegations(a.outputs).positive,
        splitNegations(a.wsOutputs).positive,
        WORKSPACE_OUTPUT_PREFIX,
      ),
    )
    if (savedDirPrefixes !== null && a.outputDirSnapshots !== undefined) {
      a.outputDirSnapshots.push({
        hash: a.hash,
        projectDir: node.projectDir,
        prefixes: savedDirPrefixes,
        workspaceRoot: a.workspaceRoot,
        holds: entryHolds(node, a.outputs, a.nestedProjectDirs, a.workspaceRoot),
        ...((node.outputsAddedToBy?.length ?? 0) > 0 ? { atEnd: true } : {}),
      })
    }
  }
  markWritten(a, outputFiles, wsOutputFiles)
  // Off the slot when the run keeps a lane (the save lane bounds and
  // drains it); in the slot otherwise — an embedder without a lane gets
  // the entry before the outcome.
  if (a.deferSave !== undefined) {
    return {
      landed: a
        .deferSave(save, node.id)
        .then((stored) => (stored ? { ...facts, saved: true } : facts)),
    }
  }
  await save()
  return { landed: Promise.resolve({ ...facts, saved: true }) }
}

type Tree = { files: string[]; emptyDirs: string[]; special: string[] }

/**
 * What of the output folders a save of `a` takes. A task that keeps its
 * outputs (`clean: false`) and ran elsewhere landed beside what lay here:
 * its entry is what that machine made, so one key holds one content.
 */
function laidOnly(a: SaveMissArgs): {
  project: (tree: Tree) => Tree
  workspace: (tree: Tree) => Tree
} {
  const rows =
    a.ranElsewhere === true && a.keepsOutputs === true ? laidRows(a.cache, a.node.id) : undefined
  if (rows === undefined) return { project: (t) => t, workspace: (t) => t }
  const names = new Set(rows.map((r) => r.path.replace(/\/$/, '')))
  const only = (base: string, prefix: string) => (tree: Tree) => {
    const laid = (abs: string): boolean => names.has(prefix + relPosix(base, abs))
    return { ...tree, files: tree.files.filter(laid), emptyDirs: tree.emptyDirs.filter(laid) }
  }
  return {
    project: only(a.node.projectDir, ''),
    workspace: only(a.workspaceRoot, WORKSPACE_OUTPUT_PREFIX),
  }
}

/** Whether `files` and `wsFiles` are what the store's entry under this key laid, each as it laid it. */
function laidFromEntry(
  a: SaveMissArgs,
  files: readonly string[],
  wsFiles: readonly string[],
): boolean {
  const { memo } = a.cache
  const rows = memo.loadOutputFilesBatch([a.hash]).get(a.hash) ?? []
  if (rows.length === 0 || rows.length !== files.length + wsFiles.length) return false
  const names = new Set([
    ...files.map((f) => relPosix(a.node.projectDir, f)),
    ...wsFiles.map((f) => WORKSPACE_OUTPUT_PREFIX + relPosix(a.workspaceRoot, f)),
  ])
  // An empty directory's row ends in a slash.
  if (!rows.every((r) => names.has(r.path.replace(/\/$/, '')))) return false
  const ws = rows.filter((r) => r.path.startsWith(WORKSPACE_OUTPUT_PREFIX))
  return (
    memo.isOutputsCurrent(
      a.node.projectDir,
      ws.length === 0 ? rows : rows.filter((r) => !r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)),
    ) &&
    memo.isOutputsCurrent(
      a.workspaceRoot,
      ws.map((r) => ({ ...r, path: r.path.slice(WORKSPACE_OUTPUT_PREFIX.length) })),
    )
  )
}

/** What `markUnsaved` reads of a miss: where its declared outputs are. */
export type UnsavedArgs = Pick<
  SaveMissArgs,
  'node' | 'workspaceRoot' | 'nestedProjectDirs' | 'gitFilesCache' | 'outputs' | 'wsOutputs'
>

/**
 * A miss that ran here and saves nothing (it failed, the policy writes
 * nothing, an upstream failed, its key no longer held) still wrote its
 * outputs, and a same-project reader after it must see them as it sees a
 * save's: resolved and marked the same way. Returns their bytes, the
 * row's `outputs`: blank, an unsaved miss read as one that wrote nothing.
 */
export async function markUnsaved(
  a: UnsavedArgs,
): Promise<{ bytes: number; thin: boolean; files: string[] }> {
  const { outputFiles, wsOutputFiles } = await resolveUnsaved(a)
  markWritten(a, outputFiles, wsOutputFiles)
  return {
    bytes: sizeOf(a.node.projectDir, outputFiles) + sizeOf(a.workspaceRoot, wsOutputFiles),
    thin: thinOutputs(a, outputFiles, wsOutputFiles),
    files: [...outputFiles, ...wsOutputFiles],
  }
}

/**
 * Whether the files listed lack what the attempt required (a literal, or
 * any file at all): only then is a second look at the disk worth its walk.
 */
function thinOutputs(
  a: Pick<UnsavedArgs, 'node' | 'workspaceRoot' | 'outputs' | 'wsOutputs'>,
  outputFiles: readonly string[],
  wsOutputFiles: readonly string[],
): boolean {
  return (
    outputFiles.length + wsOutputFiles.length === 0 ||
    literalOutsAbsent(a.outputs, a.node.projectDir, outputFiles, []) ||
    literalOutsAbsent(a.wsOutputs, a.workspaceRoot, wsOutputFiles, [])
  )
}

/**
 * An uncached task's outputs, written by its command since the clean marked
 * them, stamped in memory under its key: a dependant's save then sees one
 * edited or deleted while it ran, as it sees a cached dependency's.
 */
export async function markWrittenOutputs(
  a: UnsavedArgs &
    Pick<SaveMissArgs, 'hash' | 'cache'> & {
      /** A file it left as the run before did, which a later task adds here: that one's to judge. */
      readonly added: (file: string) => boolean
    },
): Promise<{ thin: boolean; files: string[] }> {
  const { outputFiles, wsOutputFiles } = await resolveUnsaved(a)
  markWritten(a, outputFiles, wsOutputFiles)
  const own = (files: readonly string[]): string[] => files.filter((f) => !a.added(f))
  const stamped = a.cache.memo.stampUnstored?.(
    a.hash,
    a.node.projectDir,
    a.workspaceRoot,
    statsOf(own(outputFiles)),
    statsOf(own(wsOutputFiles)),
    true,
  )
  if (stamped !== undefined) await stamped
  return {
    thin: thinOutputs(a, outputFiles, wsOutputFiles),
    files: [...outputFiles, ...wsOutputFiles],
  }
}

/** An unsaved miss nothing reads after: only the bytes of its outputs, its row's `outputs`. */
export async function unsavedOutputBytes(
  a: Pick<UnsavedArgs, 'node' | 'workspaceRoot' | 'nestedProjectDirs' | 'outputs' | 'wsOutputs'>,
): Promise<number> {
  const { outputFiles, wsOutputFiles } = await resolveUnsaved(a)
  return sizeOf(a.node.projectDir, outputFiles) + sizeOf(a.workspaceRoot, wsOutputFiles)
}

export async function resolveUnsaved(
  a: Pick<UnsavedArgs, 'node' | 'workspaceRoot' | 'nestedProjectDirs' | 'outputs' | 'wsOutputs'>,
): Promise<{ outputFiles: string[]; wsOutputFiles: string[] }> {
  const endResolve = span('miss: resolve outputs')
  const outputFiles = await resolveOutputs({
    projectDir: a.node.projectDir,
    outputs: a.outputs,
    nestedProjectDirs: a.nestedProjectDirs,
    inputs: {
      projectDir: a.node.projectDir,
      workspaceRoot: a.workspaceRoot,
      declared: a.node.config.inputs,
    },
  })
  const wsOutputFiles = await resolveWorkspaceOutputs({
    workspaceRoot: a.workspaceRoot,
    outputs: a.wsOutputs,
    inputs: {
      projectDir: a.node.projectDir,
      workspaceRoot: a.workspaceRoot,
      declared: a.node.config.inputs,
    },
  })
  endResolve()
  return { outputFiles, wsOutputFiles }
}

/** The bytes of `files` (absolute, or under `base`); one gone since it was listed counts none. */
function sizeOf(base: string, files: readonly string[]): number {
  let n = 0
  for (const f of files) n += statOrAbsent(path.resolve(base, f))?.size ?? 0
  return n
}

/**
 * The task just wrote outputs to the project's tree. Record the exact
 * declared-output paths as changed (same as the cache-hit restore path)
 * instead of dropping the whole snapshot: a downstream same-project task
 * then re-spawns git ONLY when its input globs can actually see one of
 * these paths. On a 1000-package cold run this removes ~one synchronous
 * `git ls-files` spawn per project (the single largest cold-run cost —
 * 22% of CPU in profiling). Contract: outputs must be declared — an
 * executed task that writes files outside `outputs.files` which a
 * same-project downstream task reads is undeclared behavior (the restore
 * path already assumes it).
 */
function markWritten(
  a: Pick<SaveMissArgs, 'node' | 'workspaceRoot' | 'gitFilesCache'>,
  outputFiles: readonly string[],
  wsOutputFiles: readonly string[],
): void {
  const { projectDir } = a.node
  if (outputFiles.length > 0) {
    a.gitFilesCache?.markOutputsChanged(
      projectDir,
      outputFiles.map((p) => relPosix(projectDir, p)),
    )
  }
  // Declared workspace outputs may have landed inside OTHER projects' dirs
  // (no-boundary escape hatch) — mark the exact paths against every
  // partition that can see them.
  if (wsOutputFiles.length > 0) {
    a.gitFilesCache?.markWorkspaceOutputsChanged(
      a.workspaceRoot,
      wsOutputFiles.map((f) => relPosix(a.workspaceRoot, f)),
    )
  }
  // The workspace-wide partition spans this project's subtree and takes the
  // same marks (`markOutputsChanged` forwards them): it stands for a reader
  // whose globs take none of them, as the project's does. Dropped here, each
  // `workspaceFiles` task after a save listed the workspace again and was
  // remembered under a token the next run's enumeration never names, so the
  // first run after a build derived every such key again (vueuse: ten of
  // twelve, 2026-11-12).
}

/**
 * The wildcard output globs, when not one of them matched: the literal
 * files beside them did, so the artifact is not empty and a later hit
 * restores only those. turbo()/nx() add `tsconfig.tsbuildinfo` to an
 * incremental tsc task; `tsc --outDir out` then left `dist/**` empty under
 * a silent save. `deadSourceGlobs`' rule (execute-task.ts) for outputs: an
 * empty directory a glob matched counts, a hit makes it. Stops at the
 * first matched path.
 */
function deadOutputGlobs(
  a: Pick<SaveMissArgs, 'outputs' | 'wsOutputs' | 'workspaceRoot'>,
  projectDir: string,
  own: readonly string[],
  ws: readonly string[],
): string[] {
  const wild = (globs: readonly string[]): string[] =>
    globs.filter((g) => !g.startsWith('!') && !isLiteralPattern(g))
  const ownWild = wild(a.outputs)
  const wsWild = wild(a.wsOutputs)
  if (ownWild.length === 0 && wsWild.length === 0) return []
  // As the walk reads them: `./dist/**` matched `dist/a.js` there, and
  // `dist/{a,b}` names two folders whose trees it saved.
  const ownMatch = anyTaskGlob(asTrees(ownWild))
  const wsMatch = anyTaskGlob(asTrees(wsWild))
  for (const p of own) if (ownMatch(relPosix(projectDir, p))) return []
  for (const p of ws) if (wsMatch(relPosix(a.workspaceRoot, p))) return []
  // As the input rule: a link to a directory is listed by its own name,
  // which a glob reaching below it does not match.
  for (const p of [...own, ...ws]) if (linksToDir(p)) return []
  return [...ownWild, ...wsWild]
}

/** Whether a positive literal of `globs` names nothing in the resolved tree. */
function literalOutsAbsent(
  globs: readonly string[],
  base: string,
  files: readonly string[],
  emptyDirs: readonly string[],
): boolean {
  const lits = splitNegations(globs)
    .positive.map((g) => literalPath(normalizeGlob(g))?.replace(/\/+$/, ''))
    .filter((l): l is string => l !== undefined && l !== null && l !== '')
  if (lits.length === 0) return false
  const have = new Set<string>()
  for (const p of [...files, ...emptyDirs]) {
    // A file names every folder above it: `dist` is in the tree as `dist/a`.
    for (let r = relPosix(base, p); r !== '' && !have.has(r); r = path.posix.dirname(r)) {
      have.add(r)
      if (!r.includes('/')) break
    }
  }
  return lits.some((l) => !have.has(l))
}

function linksToDir(abs: string): boolean {
  try {
    return statOrAbsent(abs)?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * The clause a "matched no files" warning gains when a glob holds an
 * unescaped `[` and, read as a literal path, names something on disk:
 * `app/[slug]/page.tsx` is a character class (caching.md) that matches
 * no route, so the key stops following the file and an edit replays the
 * old output. Only on a warning's path; one stat per such glob, on
 * its literal prefix up to the first segment holding another glob token.
 */
export function bracketLiteralHint(
  globs: readonly (readonly [base: string, glob: string])[],
): string {
  let hint = ''
  for (const [base, glob] of globs) {
    if (glob.startsWith('!') || !/(^|[^\\])\[/.test(glob)) continue
    const segments: string[] = []
    for (const seg of glob.split('/')) {
      if (/(^|[^\\])[*?{}]/.test(seg)) break
      segments.push(seg)
    }
    const prefix = segments.join('/')
    if (!/(^|[^\\])\[/.test(prefix)) continue
    const literal = prefix.replace(/\\(.)/g, '$1')
    if (!existsSync(path.join(base, literal))) continue
    const escaped = glob.replace(/(^|[^\\])(?=[[\]])/g, '$1\\')
    hint += ` — [ starts a character class and ${literal} exists: write ${escaped} to name it`
  }
  return hint
}

/**
 * For a glob whose literal head is not on disk in the form typed but is in the
 * other Unicode form (NFC typed, NFD on disk, as macOS names files): the two
 * look the same, so "matched no files" alone read as a wrong path.
 */
export function unicodeFormHint(globs: readonly (readonly [base: string, glob: string])[]): string {
  let hint = ''
  for (const [base, glob] of globs) {
    if (glob.startsWith('!') || glob.normalize('NFC') === glob.normalize('NFD')) continue
    const segments: string[] = []
    for (const seg of glob.split('/')) {
      if (/(^|[^\\])[*?{}[]/.test(seg)) break
      segments.push(seg)
    }
    const typed = segments.join('/').replace(/\\(.)/g, '$1')
    if (typed === '' || existsSync(path.join(base, typed))) continue
    for (const form of ['NFC', 'NFD'] as const) {
      const other = typed.normalize(form)
      if (other === typed || !existsSync(path.join(base, other))) continue
      hint += ` — ${typed} is on disk in the other Unicode form (${form}), which looks the same: retype it so both match`
      break
    }
  }
  return hint
}

function statsOf(files: readonly string[], targets = false): Map<string, Stats> {
  const out = new Map<string, Stats>()
  for (const f of files) {
    const s = lstatOrAbsent(f)
    if (s === undefined) continue
    // Taken now, before a dependant can start: the stamp checks the link
    // still names it (or, once a save rewrote it, its relative form).
    if (targets && s.isSymbolicLink()) {
      const to = linkTargetBytes(f)
      if (to !== undefined) (s as TakenStats).linkTarget = to
    }
    out.set(f, s)
  }
  return out
}

/** A folder a one-level wildcard output reached, with a file under it the save leaves out. */
export interface ReachedFolder {
  /** The folder, relative to the set's base. */
  readonly folder: string
  readonly glob: string
  /** A file under the folder no output saves, relative to the set's base. */
  readonly file: string
}

/** What is said of committed files a hit would write over (`committedPastOutputLinks`, not empty). */
export function pastLinksLine(taskId: string, files: readonly string[]): string {
  const one = files.length === 1
  return (
    `[vx] ${taskId}: ${files.map(printable).join(', ')} ${one ? 'is a file' : 'are files'} ` +
    `git tracks by another name, reached through a linked output directory — the result stands, but is not ` +
    `saved: a hit could restore ${one ? 'it' : 'them'} over a newer commit. Declare the ` +
    `outputs at the link's target, or keep committed files out of it`
  )
}

/** What is said of outputs a hit would restore short (`reachedFolders`, not empty). */
export function reachedLine(taskId: string, reached: ReturnType<typeof reachedFolders>): string {
  const r = reached[0]!
  const more = reached.length > 1 ? ` (and ${reached.length - 1} more)` : ''
  return (
    `[vx] ${taskId}: outputs ${r.glob} reach the folder ${printable(r.folder)}${more}, which a wildcard ` +
    `saves only while empty, and ${printable(r.file)} is in it — the result stands, but is not ` +
    `saved: a hit would restore the outputs without it. Write ${wholeTreeOf(r.glob, r.folder)}`
  )
}

/**
 * The folders a wildcard with no `**` reached that hold a file the save
 * leaves out: it takes such a folder only while empty, so `dist/*` over
 * `dist/index.html` and `dist/assets/a.js` saved the page alone, and a hit
 * elsewhere restored no assets under a green run. `saved` holds the
 * absolute paths the save takes; null counts every file.
 */
export function reachedFolders(
  set: OutputSet,
  saved: Pick<ReadonlySet<string>, 'has'> | null,
): ReachedFolder[] {
  const { base, globs } = set
  const { positive, negative } = splitNegations(globs)
  const trees = asTrees(positive)
  const shallow = trees.filter((g) => literalPath(g) === null && !g.split('/').includes('**'))
  if (shallow.length === 0) return []
  const takenBack = anyTaskGlob(asTrees(negative))
  const excluded = outputExcluded(globs, set.scope ?? 'project', base)
  const nested = set.nestedDirs
    .map((d) => path.relative(base, d))
    .filter((r) => r !== '' && !r.startsWith('..'))
  const kept = (rel: string): boolean =>
    !takenBack(rel) &&
    !excluded(rel) &&
    !keptOpen(rel) &&
    !nested.some((n) => rel === n || rel.startsWith(`${n}/`))
  const unsaved = (dir: string): string | null => {
    let entries
    try {
      entries = readdirSync(path.join(base, dir), { withFileTypes: true })
    } catch {
      // Unlisted, it holds something the save cannot take.
      return dir
    }
    for (const e of entries) {
      const rel = `${dir}/${e.name}`
      if (!kept(rel)) continue
      if (e.isDirectory()) {
        const deeper = unsaved(rel)
        if (deeper !== null) return deeper
      } else if (
        (e.isFile() || e.isSymbolicLink()) &&
        (saved === null || !saved.has(path.join(base, rel)))
      )
        return rel
    }
    return null
  }
  const found: ReachedFolder[] = []
  const seen = new Set<string>()
  for (const glob of shallow) {
    // Another glob that names a path in the folder chose what of it to save
    // (`build/*` beside `build/assets/*.js` leaves the maps out on purpose).
    const addressed = (rel: string): boolean =>
      trees.some((t) => {
        if (t === glob) return false
        const head = headOf(t)
        return head === rel || head.startsWith(`${rel}/`)
      })
    let rels: string[]
    try {
      rels = [
        ...taskGlob(glob).scanSync({
          onlyFiles: false,
          followSymlinks: false,
          dot: true,
          cwd: base,
        }),
      ]
    } catch {
      continue
    }
    for (const rel of rels) {
      if (rel === '' || seen.has(rel) || !kept(rel) || addressed(rel)) continue
      if (statOrAbsent(path.join(base, rel))?.isDirectory() !== true) continue
      if (lstatOrAbsent(path.join(base, rel))?.isSymbolicLink() === true) continue
      seen.add(rel)
      const file = unsaved(rel)
      if (file !== null) found.push({ folder: rel, glob, file })
    }
  }
  return found
}

/** A glob's fixed head, `''` for none. */
function headOf(glob: string): string {
  const p = staticPrefix(glob)
  return p === '.' ? '' : p
}

/**
 * What to write to save a reached folder: the glob down to the folder's
 * parent, whole. The fixed head alone said `**` for `{dist,out}/*` and
 * `ww/*\/*`, which takes the project's config.
 */
export function wholeTreeOf(glob: string, folder: string): string {
  const depth = folder.split('/').length - 1
  const alt =
    braceAlternatives(glob)
      .map(normalizeGlob)
      .find((a) =>
        taskGlob(
          a
            .split('/')
            .slice(0, depth + 1)
            .join('/'),
        ).match(folder),
      ) ?? normalizeGlob(glob)
  const head = alt.split('/').slice(0, depth).join('/')
  return head === '' ? '**' : `${head}/**`
}
