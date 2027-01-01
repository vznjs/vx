// vx's own work on a miss's declared outputs around each attempt: the clean
// before it, and after a pass, whether they may be saved. What it finds that no
// entry could replay (a removed committed file, a found file a failed attempt
// touched) makes `own()` answer false: the task saves nothing. A declared output
// the pass never wrote, if a literal path, fails it (`missingOutputs`).

import path from 'node:path'

import { lstatSync, readdirSync, type Stats } from 'node:fs'
import {
  cleanOutputs,
  cleanWorkspaceOutputs,
  committedFiles,
  doubtedSinceBoot,
  hollowAsMade,
  keptOpen,
  type OutputStamp,
  resolveOutputs,
  resolveWorkspaceOutputs,
  rewrittenYoung,
  stampCommitted,
  stampOf,
} from '../cache/index.js'
import {
  fsClockNow,
  type OutputFileRow,
  runClockDir,
  WORKSPACE_OUTPUT_PREFIX,
} from '../memo/index.js'
import { OutputsFailed } from '../graph/index.js'
import { warnOf } from '../report/index.js'
import {
  outputMatcher,
  anyTaskGlob,
  asTrees,
  braceAlternatives,
  grantPrefix,
  isLiteralPattern,
  literalPath,
  lstatOrAbsent,
  normalizeGlob,
  outputExcluded,
  outputWritesBegin,
  outputWritesEnded,
  relPosix,
  span,
  splitNegations,
  statOrAbsent,
  stripTrailingSlash,
  taskGlob,
} from '../util/index.js'
import type { ExecuteArgs } from './execute-task.js'
import { ranBefore, lastHere } from './hit-restore.js'
import {
  lastOwnFiles,
  lastGlobs,
  dropCut,
  lastCut,
  lastHollow,
  noteHollow,
  leftHalfWay,
  noteGlobs,
  noteOwnFiles,
  noteWholeSince,
  lastWrote,
  wholeSince,
} from './kept-notes.js'

import { ownSources } from './input-recheck.js'
import { bracketLiteralHint } from './miss-save.js'
import { heldStat } from './task-hash.js'
import type { TaskPolicy } from './task-policy.js'

/** vx's own work on the outputs, around a command that exited `exitCode`. */
export async function outputsStep<T>(
  step: 'clean' | 'save',
  exitCode: number,
  spentMs: number,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work()
  } catch (err) {
    throw new OutputsFailed(err, step, exitCode, spentMs)
  }
}

export class OutputGuard {
  readonly cleanArgs
  readonly wsCleanArgs

  // The committed files under the outputs as the first attempt found them,
  // stamped only when a retry can follow.
  private committedBefore: ReadonlyMap<string, OutputStamp> | undefined
  // The committed files the last attempt's clean found and left (absolute).
  // One its run removed cannot be replayed by a hit, whose restore leaves
  // it too: that run saves nothing.
  private committedKept: string[] = []
  /** A failed attempt changed, made or removed a committed file: the next one started from that. */
  private failedTouchedFound = false
  /** What someone wrote here while the command ran elsewhere: no work of the task's. */
  private late: string | undefined

  constructor(
    private readonly args: ExecuteArgs,
    private readonly policy: TaskPolicy,
  ) {
    const { node } = args
    const ownInputs = {
      projectDir: node.projectDir,
      workspaceRoot: args.run.workspaceRoot,
      declared: node.config.inputs,
    }
    this.cleanArgs = {
      projectDir: node.projectDir,
      outputs: policy.outputs,
      nestedProjectDirs: args.outputNestedDirs ?? args.nestedProjectDirs,
      inputs: ownInputs,
      committed: committedFiles(args.run.gitFilesCache, node.projectDir),
    }
    this.wsCleanArgs = {
      workspaceRoot: args.run.workspaceRoot,
      outputs: policy.wsOutputs,
      inputs: ownInputs,
      committed: committedFiles(args.run.gitFilesCache, args.run.workspaceRoot),
    }
  }

  /**
   * Before attempt `attempt`: clean the declared outputs (before EVERY
   * attempt, so a stale prior-build artifact can't survive into a fresh
   * run, and a failed attempt's partial outputs can't leak into the next),
   * whatever the cache policy: `--no-cache` cleans too. A committed file is
   * left as it lies: the command starts from that, and only a hit writes one.
   */
  async prepare(attempt: number): Promise<void> {
    const { args, policy, cleanArgs, wsCleanArgs } = this
    const { node } = args

    const { outputs, wsOutputs, write, cleans, keepOutputs, retryCanFollow } = policy
    // A deferred task (`--cache-download`) cleans too: its files stay remote,
    // and what stayed here would be the last build's beside a green run.
    // The first attempt under `clean: false` finds its last outputs (tsc's
    // `.tsbuildinfo`), unless part of them is gone (`halfGone`) or a run
    // stopped or killed left them half way.
    // An uncached task cleans too: its outputs are its own, not the cache's.
    // One that shares a folder (`exclusiveOutputs: false`) goes by nothing it
    // left: it runs on what lies there, and only the first of them clears it.
    const clean =
      cleans &&
      node.sharesOutputs !== 'after' &&
      (policy.remembers || !keepOutputs || attempt > 1) &&
      !(
        keepOutputs &&
        attempt === 1 &&
        !leftHalfWay(args) &&
        !this.fileGone() &&
        !(await this.halfGone()) &&
        !(await this.cutShort())
      )
    if (clean && keepOutputs) dropCut(args)
    this.committedKept = []
    const sources =
      clean && keepOutputs && !policy.cacheable
        ? await ownSources(args, [...(await this.outputsNow()), ...(await this.wsOutputsNow())])
        : new Set<string>()
    const sparing = <T extends { committed: (abs: string) => boolean }>(a: T): T =>
      sources.size === 0 ? a : { ...a, committed: (f) => sources.has(f) || a.committed(f) }
    if (clean && outputs.length > 0) {
      // Mark the wiped paths, exactly as the workspace twin below does. The
      // git snapshot still lists them with their committed index OIDs, and
      // resolveFiles SKIPS its existence probe for any path carrying a
      // trusted OID: a declared output the producer deletes and does not
      // re-create would stay in a same-project consumer's input set, keeping
      // that consumer's key unchanged while the file is gone from disk.
      const endClean = span('miss: clean outputs')
      const watch = upstreamWrites(args, attempt, node.projectDir)
      const cleanedRels = await cleanOutputs({
        ...sparing(cleanArgs),
        beforeRun: true,
        kept: this.committedKept,
        written: watch.written,
      })
      endClean()
      watch.say()
      args.run.gitFilesCache?.markOutputsChanged(node.projectDir, cleanedRels)
    } else if (keepOutputs && (write || cleans) && outputs.length > 0) {
      this.committedKept.push(...(await resolveOutputs(cleanArgs)).filter(cleanArgs.committed))
    }
    if (clean && wsOutputs.length > 0) {
      // Root-anchored deletions can land in other projects' dirs; mark
      // them so stale per-project git snapshots can't survive the wipe.
      const watch = upstreamWrites(args, attempt, args.run.workspaceRoot)
      const cleanedWsRels = await cleanWorkspaceOutputs({
        ...sparing(wsCleanArgs),
        beforeRun: true,
        kept: this.committedKept,
        written: watch.written,
      })
      watch.say()
      args.run.gitFilesCache?.markWorkspaceOutputsChanged(args.run.workspaceRoot, cleanedWsRels)
    } else if (keepOutputs && (write || cleans) && wsOutputs.length > 0) {
      this.committedKept.push(
        ...(await resolveWorkspaceOutputs(wsCleanArgs)).filter(wsCleanArgs.committed),
      )
    }
    if (!retryCanFollow) return
    if (this.committedBefore === undefined)
      this.committedBefore = stampCommitted(this.committedKept, () => true)
    else if (!this.foundIntact()) this.failedTouchedFound = true
  }

  /** The command starts, or is over: what it writes in another repository is its output too. */
  writing(on: boolean): void {
    const { run, node } = this.args
    const now = (): number => fsClockNow(runClockDir(run.cacheDir, run.workspaceRoot))
    const note = on ? outputWritesBegin : outputWritesEnded
    note(node.projectDir, this.policy.outputs, now)
    note(run.workspaceRoot, this.policy.wsOutputs, now)
  }

  /**
   * Whether a glob of the outputs finds nothing beside one that does, though
   * the last entry held files under it (`rm -rf dist`, its `.tsbuildinfo`
   * left): a tool judging by what it left would make only what changed, and
   * the save would hold that part. A wildcard the last entry held nothing
   * under is one the task does not write.
   */
  private async halfGone(): Promise<boolean> {
    const { some, absent } = await this.globsNow()
    if (some.length === 0 || absent.length === 0) return false
    if (this.args.node.config.cache !== true) {
      const last = lastGlobs(this.args)
      return absent.some((g) => last.includes(String(g.ws) + g.glob))
    }
    const { cache } = this.args.run
    const last = lastHere(this.args)[0]
    if (last === undefined) return true
    const rows = cache.memo.loadOutputFilesBatch([last]).get(last) ?? []
    return absent.some(({ glob, ws }) => {
      const under = outputMatcher([glob])
      return rows.some((r) => {
        const root = r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
        const rel = root ? r.path.slice(WORKSPACE_OUTPUT_PREFIX.length) : r.path
        // An empty folder is a row too, and no file: there, it is not gone.
        const base = root ? this.args.run.workspaceRoot : this.args.node.projectDir
        return root === ws && under(rel) && lstatOrAbsent(path.join(base, rel)) === undefined
      })
    })
  }

  /** Which globs of the outputs find a file now, and which none; neither of a single one. */
  private async globsNow(): Promise<{
    some: { glob: string; ws: boolean }[]
    absent: { glob: string; ws: boolean }[]
  }> {
    const { outputs, wsOutputs } = this.policy
    const sides = [
      { globs: outputs, ws: false },
      { globs: wsOutputs, ws: true },
    ].map(({ globs, ws }) => ({
      ws,
      nots: globs.filter((g) => g.startsWith('!')),
      wanted: globs.filter((g) => !g.startsWith('!')),
    }))
    const absent: { glob: string; ws: boolean }[] = []
    const some: { glob: string; ws: boolean }[] = []
    if (sides[0]!.wanted.length + sides[1]!.wanted.length < 2) return { some, absent }
    for (const { ws, nots, wanted } of sides)
      for (const glob of wanted) {
        const files = ws
          ? await resolveWorkspaceOutputs({ ...this.wsCleanArgs, outputs: [glob, ...nots] })
          : await resolveOutputs({ ...this.cleanArgs, outputs: [glob, ...nots] })
        const to = files.length > 0 ? some : absent
        to.push({ glob, ws })
      }
    return { some, absent }
  }

  /**
   * Whether the machine stopped (a power cut) in the minute after some of these
   * files were written and left them empty or with holes, dated as built: a tool
   * that goes by dates kept them. Not one its command made so, or that came after it
   * (`touch`, another machine's `dist` unpacked), nor a committed one: it outlives each clean.
   */
  private async cutShort(): Promise<boolean> {
    const cut = doubtedSinceBoot(this.args.run.cache)
    if (cut === undefined || wholeSince(this.args, cut.bootMs)) return false
    const wroteMs = lastWrote(this.args)
    let hollow: ReadonlySet<string> | undefined
    const damaged = [
      ...(await this.outputsNow()).filter((f) => !this.cleanArgs.committed(f)),
      ...(await this.wsOutputsNow()).filter((f) => !this.wsCleanArgs.committed(f)),
    ].some((f) => {
      const st = lstatOrAbsent(f)
      if (st === undefined || st.ctimeMs > wroteMs || !cut.lost(f, st.ctimeMs)) return false
      return !(hollow ??= lastHollow(this.args.run.workspaceRoot)).has(f)
    })
    // Read once: the pages keep their dates.
    if (!damaged) noteWholeSince(this.args, cut.bootMs)
    return damaged
  }

  /** After a keeper's command: the files it left. */
  async noteOwn(passed: boolean): Promise<void> {
    const { remembers, outputs, wsOutputs } = this.policy
    if (!remembers || outputs.length + wsOutputs.length === 0) return
    if (passed && this.args.node.config.cache !== true) {
      // One vx cannot list (an unreadable folder) is no fault of a command that passed.
      const { some } = await this.globsNow().catch(() => ({ some: [] }))
      if (some.length > 0)
        noteGlobs(
          this.args,
          some.map((g) => String(g.ws) + g.glob),
        )
    }
    this.looked = { stats: new Map(), gone: new Set() }
    try {
      await this.noteHollow()
      await this.writeNotes()
    } finally {
      this.looked = undefined
    }
  }

  /**
   * The outputs as the command left them, looked at once for all that `noteOwn` notes: nothing
   * writes there till it is done.
   */
  private looked:
    | {
        files?: Promise<string[]>
        wsFiles?: Promise<string[]>
        readonly stats: Map<string, Stats>
        readonly gone: Set<string>
      }
    | undefined

  private readonly look = (f: string): Stats | undefined => {
    if (this.looked === undefined) return heldStat(f)
    const { stats, gone } = this.looked
    const was = stats.get(f)
    if (was !== undefined || gone.has(f)) return was
    const st = heldStat(f)
    if (st === undefined) gone.add(f)
    else stats.set(f, st)
    return st
  }

  /** Which files the command left empty or with holes, for `cutShort`. */
  private async noteHollow(): Promise<void> {
    const { run } = this.args
    let now: string[]
    try {
      now = [...(await this.outputsNow()), ...(await this.wsOutputsNow())]
    } catch {
      return // As in `noteOwn`.
    }
    const made = now.filter((f) => {
      const st = this.look(f)
      return st !== undefined && hollowAsMade(f, st)
    })
    noteHollow(run.workspaceRoot, made, now)
  }

  private async writeNotes(): Promise<void> {
    const { args } = this
    // No entry says what it left: the note of its last cached run tells of older files.
    if (args.node.config.cache !== true) return noteOwnFiles(args, undefined)
    try {
      noteOwnFiles(args, [...(await this.outputsNow()), ...(await this.wsOutputsNow())])
    } catch {
      // The save refuses such outputs in its own words; a failed run keeps its own exit.
    }
  }

  private outputsNow(): Promise<string[]> | [] {
    if (this.policy.outputs.length === 0) return []
    if (this.looked === undefined) return resolveOutputs(this.cleanArgs)
    const { stats } = this.looked
    return (this.looked.files ??= resolveOutputs({ ...this.cleanArgs, stats }))
  }

  private wsOutputsNow(): Promise<string[]> | [] {
    if (this.policy.wsOutputs.length === 0) return []
    if (this.looked === undefined) return resolveWorkspaceOutputs(this.wsCleanArgs)
    return (this.looked.wsFiles ??= resolveWorkspaceOutputs(this.wsCleanArgs))
  }

  /**
   * Whether the folder misses a file the last entry holds, and no older entry
   * alone lies there whole (a switch back restored that one): a tool that goes
   * by its own record would not make the file again, and the save would lack it.
   */
  private fileGone(): boolean {
    const { node, run } = this.args
    const left = lastOwnFiles(this.args)
    if (left !== undefined) return this.partGone(left)
    // Its entry is of when it was cached, or of another repository's step: builds since saved none,
    // and the page of a source deleted since is gone for good.
    if (node.config.cache !== true) return false
    const [last, ...older] = lastHere(this.args)
    if (last === undefined || !this.partGone()) return false
    const rowsOf = (hash: string): readonly OutputFileRow[] =>
      run.cache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
    const isWs = (r: OutputFileRow): boolean => r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
    const inWs = (r: OutputFileRow): string => r.path.slice(WORKSPACE_OUTPUT_PREFIX.length)
    const there = rowsOf(last)
      .filter(
        (r) =>
          lstatOrAbsent(
            isWs(r) ? path.join(run.workspaceRoot, inWs(r)) : path.join(node.projectDir, r.path),
          ) !== undefined,
      )
      .map((r) => r.path)
    return !older.some((hash) => {
      const rows = rowsOf(hash)
      const paths = new Set(rows.map((r) => r.path))
      return (
        rows.length > 0 &&
        there.every((p) => paths.has(p)) &&
        run.cache.memo.isOutputsCurrent(
          node.projectDir,
          rows.filter((r) => !isWs(r)),
        ) &&
        run.cache.memo.isOutputsCurrent(
          run.workspaceRoot,
          rows.filter(isWs).map((r) => ({ ...r, path: inWs(r) })),
        )
      )
    })
  }

  /** Whether a file of the last run or hit here is not there. */
  private partGone(left = lastOwnFiles(this.args)): boolean {
    // With neither a note nor an entry nothing tells what there was.
    if (left === undefined && lastHere(this.args).length === 0)
      return this.args.node.config.cache === true
    return this.missing(left).length > 0
  }

  /** The files (absolute) the last run or hit here left, or else its entry names, that are not there. */
  private missing(left = lastOwnFiles(this.args)): string[] {
    const { node, run } = this.args
    // What the last run or hit here left says it outright.
    // One vx removed after a stopped run no person deleted.
    let cut: ReadonlySet<string> | undefined
    const gone = (f: string): boolean =>
      lstatOrAbsent(f) === undefined && !(cut ??= new Set(lastCut(this.args))).has(f)
    if (left !== undefined) return [...left].filter(gone)
    const last = lastHere(this.args)[0]
    if (last === undefined) return []
    const rows = run.cache.memo.loadOutputFilesBatch([last]).get(last) ?? []
    return rows
      .map((r) =>
        r.path.startsWith(WORKSPACE_OUTPUT_PREFIX)
          ? path.join(run.workspaceRoot, r.path.slice(WORKSPACE_OUTPUT_PREFIX.length))
          : path.join(node.projectDir, r.path),
      )
      .filter(gone)
  }

  /**
   * Whether the attempts so far left every committed file they found. A retry
   * only the run history wants is given up where not, as it could save nothing.
   */
  foundIntact(): boolean {
    const before = this.committedBefore ?? new Map<string, OutputStamp>()
    return (
      this.committedKept.every((f) => before.has(f)) &&
      [...before].every(([f, was]) => {
        const now = stampOf(f)
        // Not by its change time: a sandbox links a task's outputs aside.
        return (
          now !== undefined &&
          now.ino === was.ino &&
          now.size === was.size &&
          now.mtimeMs === was.mtimeMs &&
          !rewrittenYoung(f, was)
        )
      })
    )
  }

  /**
   * Whether what lies there is the work the key names, as a save asks. False where its run
   * removed a committed file its clean left (`committedKept`): no entry replays that.
   */
  own(): boolean {
    const at = (f: string): string => relPosix(this.args.run.workspaceRoot, f)
    if (this.late !== undefined)
      return this.unsaved(`${at(this.late)} was changed while it ran: that change is kept`)
    if (this.failedTouchedFound)
      return this.unsaved(
        'a failed attempt changed a committed file under its outputs, and the next one started from that',
      )
    const gone = this.markWent()[0]
    if (gone !== undefined)
      return this.unsaved(
        `it removed ${at(gone)}, a committed file under its outputs, which no hit puts back`,
      )
    return true
  }

  /** Whether someone wrote here while the command ran elsewhere: a dependant reads that. */
  get editedMeanwhile(): boolean {
    return this.late !== undefined
  }

  /**
   * The committed files the command removed, marked changed: with
   * `clean: false` no clear before it did, and a reader keyed next took git's.
   */
  markWent(): string[] {
    const { gitFilesCache, workspaceRoot } = this.args.run
    const went = this.committedKept.filter((f) => lstatOrAbsent(f) === undefined)
    gitFilesCache?.markWorkspaceOutputsChanged(
      workspaceRoot,
      went.map((f) => relPosix(workspaceRoot, f)),
    )
    return went
  }

  /** `file` is what someone wrote here while the command ran elsewhere, not what it made. */
  keptEdit(file: string): void {
    this.late ??= file
  }

  /** The footer counted it `not saved` and nothing said why; `vx why` reads this line back. */
  private unsaved(why: string): false {
    warnOf(this.args.log)(`[vx] ${this.args.node.id}: ${why} — the result stands, but is not saved`)
    return false
  }
}

/**
 * What a first attempt's clean deletes that a same-project dependency wrote
 * earlier in this run, collected while it deletes and said after: the
 * config is wrong, and the user is told which task to declare it on.
 * Paths are shown relative to `base` (the project, or the workspace for a
 * root-anchored output).
 */
function upstreamWrites(
  args: ExecuteArgs,
  attempt: number,
  base: string,
): { written: Parameters<typeof cleanOutputs>[0]['written']; say: () => void } {
  // Asked at the first file a clean deletes: the walk passes every group below the task.
  let known: ReturnType<typeof ranBefore> | undefined
  const writers = (): ReturnType<typeof ranBefore> => (known ??= ranBefore(args))
  const found = new Map<string, string[]>()
  const { id: self } = args.node
  return {
    written:
      attempt !== 1
        ? undefined
        : {
            get windows() {
              return writers().map((w) => w.window)
            },
            onWritten: (abs, i) => {
              const id = writers()[i]!.id
              let files = found.get(id)
              if (files === undefined) found.set(id, (files = []))
              files.push(relPosix(base, abs))
            },
          },
    say: () => {
      for (const [id, files] of found) {
        const shown =
          files.length > 3
            ? `${files.slice(0, 3).join(', ')} and ${files.length - 3} more`
            : files.join(', ')
        warnOf(args.log)(
          `[vx] ${self}: its outputs' clean before it ran deleted ${shown}, which ${id} wrote earlier in this run ` +
            `— declare ${files.length === 1 ? 'it' : 'them'} in ${id}'s outputs, or have ${id} write outside ${self}'s outputs`,
        )
      }
    },
  }
}

// A literal output is required, a wildcard is optional, and a task that
// declares outputs writes at least one (M 2026-11-23): once the command
// exited 0, a positive literal path (`dist/index.js`, `dist`) that matches
// nothing fails the task, and so does a run that matched no output at all.
// A wildcard (`dist/**`, `.next/**`) may match nothing beside one that
// matched: a shared list fits a Vite app and a Next app alike. A missing
// output is a pattern against the wrong directory, a sandbox with no write
// grant or an incremental tool that skipped its emit.

const SCAN = { onlyFiles: false, followSymlinks: false, dot: true } as const

/** What `outputMatches` found: the literals that matched nothing fail the task. */
interface OutputMatches {
  /** Positive literal paths that match nothing. */
  readonly required: string[]
  /** Positive wildcard globs that match nothing (allowed). */
  readonly optional: string[]
  /** Positive globs declared. */
  readonly declared: number
}

/** One side of a task's outputs: `outputs.files` under the project, or `outputs.workspaceFiles` under the root. */
export interface OutputSet {
  readonly base: string
  readonly globs: readonly string[]
  /** Paths (absolute) whose files are none of the task's: projects inside this one, `ExecuteResult.foreignOutputs`. */
  readonly nestedDirs: readonly string[]
  /** `outputs.workspaceFiles`: what the save never takes is read from the root. Default `project`. */
  readonly scope?: 'project' | 'workspace'
}

/**
 * The positive literal paths of `sets` that match no path a `!` leaves, or,
 * when no positive glob of any set matched, every one: each fails the task.
 * A wildcard may match nothing beside one that matched.
 */
export function missingOutputs(sets: readonly OutputSet[]): string[] {
  const m = sets.map((s) => outputMatches(s.base, s.globs, s.nestedDirs, s.scope ?? 'project'))
  const required = m.flatMap((x) => x.required)
  const optional = m.flatMap((x) => x.optional)
  const declared = m.reduce((n, x) => n + x.declared, 0)
  return declared > 0 && required.length + optional.length === declared
    ? [...required, ...optional]
    : required
}

/**
 * The positive globs of `globs` (relative to `base`) that match no path a `!`
 * leaves, split into literals and wildcards. Each stops at its first match:
 * `dist/**` costs one directory read, not the walk the save does.
 */
function outputMatches(
  base: string,
  globs: readonly string[],
  nestedDirs: readonly string[],
  scope: 'project' | 'workspace',
): OutputMatches {
  const { positive, negative } = splitNegations(globs)
  const required: string[] = []
  const optional: string[] = []
  if (positive.length === 0) return { required, optional, declared: 0 }
  // Read as the save reads it: `!dist/a` takes back the whole tree there.
  const takenBack = anyTaskGlob(asTrees(negative))
  // What the save never takes (an installed file a wildcard reaches, vx's
  // own) is no match: counted, the task passed and saved an empty entry.
  const excluded = outputExcluded(globs, scope, base)
  const nested = nestedDirs
    .map((d) => path.relative(base, d))
    .filter((r) => r !== '' && !r.startsWith('..'))
  const kept = (rel: string): boolean =>
    !takenBack(rel) &&
    !excluded(rel) &&
    !keptOpen(rel) &&
    !nested.some((n) => rel === n || rel.startsWith(`${n}/`))
  for (const g of positive) {
    // `{out/,lib/}` with `out` a file and `lib/` a folder matched, and the
    // save took the file a folder was declared for: as `out/` alone, it fails.
    if (folderWrittenAsFile(base, [g]).length > 0) required.push(g)
    else if (matchesAny(base, g, kept)) continue
    // `app/[id]/out.js` typed for the folder of that name, which is there: a
    // class matching nothing, so a hit restored without it in silence.
    else if (literalPath(normalizeGlob(g)) === null && bracketLiteralHint([[base, g]]) === '')
      optional.push(g)
    else required.push(g)
  }
  return { required, optional, declared: positive.length }
}

/**
 * The first path each positive glob of `globs` matches inside a project
 * nested in `base` (`nestedDirs`, absolute), which `missingOutputs` never
 * counts: on a failure's path only, what its line names.
 */
export function nestedOutputMatches(
  base: string,
  globs: readonly string[],
  nestedDirs: readonly string[],
): string[] {
  const { positive, negative } = splitNegations(globs)
  const takenBack = anyTaskGlob(asTrees(negative))
  const nested = nestedDirs
    .map((d) => path.relative(base, d))
    .filter((r) => r !== '' && !r.startsWith('..'))
  if (nested.length === 0) return []
  const inNested = (rel: string): boolean =>
    !takenBack(rel) && nested.some((n) => rel === n || rel.startsWith(`${n}/`))
  return positive.flatMap((g) => {
    const hit = firstMatch(base, g, inNested)
    return hit === null || hit === true ? [] : [hit]
  })
}

/**
 * The first path each positive glob of `globs` matches that the save never
 * takes (`outputExcluded`): on a failure's path only, what its line names.
 */
export function unsavedOutputMatches(
  base: string,
  globs: readonly string[],
  scope: 'project' | 'workspace',
): string[] {
  const { positive, negative } = splitNegations(globs)
  const takenBack = anyTaskGlob(asTrees(negative))
  const excluded = outputExcluded(globs, scope, base)
  const unsaved = (rel: string): boolean => !takenBack(rel) && excluded(rel)
  return positive.flatMap((g) => {
    const hit = firstMatch(base, g, unsaved)
    return hit === null || hit === true ? [] : [hit]
  })
}

function matchesAny(base: string, glob: string, kept: (rel: string) => boolean): boolean {
  return firstMatch(base, glob, kept) !== null
}

/** The first kept path `glob` matches; `true` for a directory it cannot list. */
function firstMatch(
  base: string,
  glob: string,
  kept: (rel: string) => boolean,
): string | true | null {
  // `out/` names a folder: a file of that name is no match (M 2026-11-24),
  // as each alternative of `{out/,lib/}` does.
  for (const alt of braceAlternatives(glob)) {
    const hit = firstMatchOne(base, alt, kept)
    if (hit !== null) return hit
  }
  return null
}

function firstMatchOne(
  base: string,
  glob: string,
  kept: (rel: string) => boolean,
): string | true | null {
  const folder = glob.endsWith('/')
  for (const tree of asTrees([glob])) {
    if (isLiteralPattern(tree)) {
      const abs = path.join(base, tree)
      if (kept(tree) && (folder ? isDir(abs) : savable(abs))) return tree
      continue
    }
    const prefix = staticPrefix(tree)
    const from = prefix === '' ? 'folder' : folderAt(path.join(base, prefix))
    // A link to a directory is listed by its own name, which a glob reaching
    // below it does not match: its target holds the outputs.
    if (from === 'link' && kept(prefix)) return prefix
    if (from === undefined) continue
    // `dir/**` left empty matched nothing: the clean keeps the root, so an
    // empty one is no sign the command wrote. A literal `dir` is required
    // as itself, and the clean removes it.
    // Synchronous: it stops at the first match, and the async scan's answer
    // waited its turn on a busy run's loop with the task's slot held (1.1 ms
    // a build on the bench's cold run, against 0.05 ms).
    try {
      // From its own folder: `Bun.Glob` lists every folder on the way down, and
      // one holding a folder per package cost each save packages.
      const at = prefix !== '' && from !== 'other' ? `${prefix}/` : ''
      const scan = taskGlob(tree.slice(at.length)).scanSync({ ...SCAN, cwd: path.join(base, at) })
      for (const below of scan) {
        const rel = at + below
        if (below !== '' && kept(rel) && held(path.join(base, rel))) return rel
      }
    } catch {
      // A directory it cannot list holds something: the save names it.
      return true
    }
  }
  return null
}

/**
 * Whether the save holds what a wildcard reached: a folder only while empty.
 * `deep/*` over `deep/a/f` passed and saved nothing. A path no lstat reaches
 * (a name that is not UTF-8) counts, so the save refuses it by name.
 */
function held(abs: string): boolean {
  if (lstatOrAbsent(abs)?.isDirectory() !== true) return true
  try {
    return readdirSync(abs).length === 0
  } catch {
    return true
  }
}

function staticPrefix(glob: string): string {
  const parts = glob.split('/')
  const i = parts.findIndex((p) => !isLiteralPattern(p))
  return parts.slice(0, i).join('/')
}

function exists(abs: string): boolean {
  try {
    return lstatOrAbsent(abs) !== undefined
  } catch {
    return false
  }
}

/** A file, link or directory: what a save holds. A FIFO, socket or device it never does. */
function savable(abs: string): boolean {
  try {
    const st = lstatOrAbsent(abs)
    return st !== undefined && (st.isFile() || st.isSymbolicLink() || st.isDirectory())
  } catch {
    return false
  }
}

/** The positive literals of `globs` that name a FIFO, socket or device: what a failure's line names. */
export function specialOutputs(base: string, globs: readonly string[]): string[] {
  return asTrees(splitNegations(globs).positive).filter(
    (t) => isLiteralPattern(t) && exists(path.join(base, t)) && !savable(path.join(base, t)),
  )
}

function isDir(abs: string): boolean {
  try {
    return statOrAbsent(abs)?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * The trailing-slash outputs of `globs` (relative to `base`) that name a
 * file, not the folder they declare: why such a glob matched nothing.
 */
export function folderWrittenAsFile(base: string, globs: readonly string[]): string[] {
  return globs.flatMap(braceAlternatives).flatMap((g) => {
    if (!g.endsWith('/')) return []
    const rel = stripTrailingSlash(normalizeGlob(g))
    const abs = path.join(base, rel)
    return exists(abs) && !isDir(abs) ? [rel] : []
  })
}

/** What stands at `abs`, in one look: a folder, a link to one, something else, or nothing. */
function folderAt(abs: string): 'folder' | 'link' | 'other' | undefined {
  try {
    const st = lstatOrAbsent(abs)
    if (st === undefined) return undefined
    if (st.isDirectory()) return 'folder'
    return st.isSymbolicLink() && isDir(abs) ? 'link' : 'other'
  } catch {
    return undefined
  }
}

/**
 * The files a sandboxed task wrote under its own write grants inside the
 * project since `sinceMs`: where its writes went when its declared outputs
 * matched nothing (`dist/` written, `build/**` declared). What the disk
 * holds under the grants, no tool's word. A glob grant is walked from its
 * literal folder; installed packages and their caches (`node_modules`) are
 * never named. At most `cap` files are looked at: `more` says it stopped.
 */
export function writtenUnderGrants(
  projectDir: string,
  grants: readonly string[],
  sinceMs: number,
  cap = 2000,
): { files: string[]; more: boolean } {
  const found = new Set<string>()
  let seen = 0
  let more = false
  const walk = (abs: string): void => {
    if (more) return
    let st
    try {
      st = lstatSync(abs)
    } catch {
      return
    }
    if (st.isDirectory()) {
      if (path.basename(abs) === 'node_modules') return
      let names: string[]
      try {
        names = readdirSync(abs)
      } catch {
        return
      }
      for (const n of names) walk(path.join(abs, n))
    } else if (st.isFile()) {
      if (seen++ >= cap) more = true
      else if (st.mtimeMs >= sinceMs) found.add(path.relative(projectDir, abs))
    }
  }
  for (const g of grants) {
    if (g === '' || path.isAbsolute(g) || g.startsWith('~')) continue
    const abs = path.resolve(projectDir, literalPath(g) ?? grantPrefix(g))
    if (abs === projectDir || !abs.startsWith(`${projectDir}${path.sep}`)) continue
    if (abs.split(path.sep).includes('node_modules')) continue
    walk(abs)
  }
  return { files: [...found].sort(), more }
}
