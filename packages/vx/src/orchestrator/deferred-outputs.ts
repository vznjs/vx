// The run-scoped registry of tasks whose outputs were left in the remote
// store (`--cache-download=none`), and the lazy materialisation that fetches
// them when a locally-placed task turns out to need them.
//
// See docs/design/download-policy-cas-cache-2026-08.md §5. The two
// invariants that keep this from becoming a second cache:
//
//   - A deferred task writes NOTHING locally — no artifact, no rows. The
//     remote store (the executor's own record) is the entry.
//   - Materialisation CONVERGES: after the bytes land, core runs the
//     ordinary `cache.save`, so the machine is indistinguishable from a
//     `--cache-download=all` run and every later reader (get, prune, verify,
//     metrics) sees one entry shape, not two.

import {
  cleanOutputs,
  committedFiles,
  committedPastOutputLinks,
  resolveOutputTree,
  type CacheLayer,
  type GitFilesCache,
} from '../cache/index.js'
import type { TaskNode } from '../graph/index.js'
import { type Logger, warnOf } from '../report/index.js'
import { relPosix } from '../util/index.js'
import type { CommandWindows } from './command-windows.js'
import { bracketLiteralHint, pastLinksLine, reachedFolders, reachedLine } from './miss-save.js'

export interface DeferredEntry {
  /** Fetches this task's outputs onto disk. At-most-once by construction. */
  materialize: () => Promise<void>
  /** The key a fetch saves the bytes under; absent when the inputs moved after it was taken. */
  hash?: string
  entry: { taskId: string; command: string; durationMs: number; stdout: string }
}

export interface DeferredOutputsArgs {
  nodes: Map<string, TaskNode>
  cache: CacheLayer
  workspaceRoot: string
  /** Where each project's outputs stop (prepare.ts `outputWallsOf`). */
  nestedDirsByProject: ReadonlyMap<string, string[]>
  gitFilesCache?: GitFilesCache
  /** False when the run's policy writes no local entries. */
  localWrite: boolean
  log: Logger
  /** The run's command windows: a fetch writes into the tree as a restore does. */
  commandWindows?: CommandWindows
}

export class DeferredOutputs {
  private readonly entries = new Map<string, DeferredEntry>()
  private readonly inflight = new Map<string, Promise<void>>()

  constructor(private readonly args: DeferredOutputsArgs) {}

  register(taskId: string, entry: DeferredEntry): void {
    this.entries.set(taskId, entry)
  }

  /**
   * Task ids whose outputs are still remote — the summary's list. An entry
   * is removed only when materialisation SUCCEEDS, so this covers both
   * "nothing needed them" and "fetching them failed"; the second is
   * precisely when a user needs to be told the tree is not current, and an
   * `inflight` filter here used to hide it.
   */
  pending(): string[] {
    return [...this.entries.keys()].sort()
  }

  /**
   * Materialise every deferred producer in `node`'s TRANSITIVE dependency
   * closure. Which upstream bytes a command reads is unknowable — that is
   * what `dependsOn` declares — so the whole closure is taken. Each
   * producer materialises at most once per run (memoised on the promise,
   * so two concurrent consumers share one fetch), and they run
   * concurrently.
   *
   * A failure is the CONSUMER's failure: executing against a
   * half-materialised tree is the stale-input class with extra steps, so
   * this throws and the caller fails the task naming the producer.
   */
  async materializeFor(node: TaskNode): Promise<void> {
    // Nothing deferred, nothing to find: the closure walk is the size of
    // the graph, and every task of a run without `--cache-download=none` paid it
    // (1.4 s of a 3,270-task cold run's main thread).
    if (this.entries.size === 0) return
    const needed: string[] = []
    const seen = new Set<string>()
    // Pre-order on an explicit stack of dependency lists: a closure is as deep
    // as the graph, and a recursion per edge threw `RangeError` at the 50,000
    // the builder takes.
    const stack: Array<[deps: readonly string[], next: number]> = [
      [this.args.nodes.get(node.id)?.deps ?? [], 0],
    ]
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!
      if (frame[1] === frame[0].length) {
        stack.pop()
        continue
      }
      const dep = frame[0][frame[1]++]!
      if (seen.has(dep)) continue
      seen.add(dep)
      if (this.entries.has(dep)) needed.push(dep)
      stack.push([this.args.nodes.get(dep)?.deps ?? [], 0])
    }
    if (needed.length === 0) return
    await Promise.all(needed.map((id) => this.materializeOne(id)))
  }

  private materializeOne(taskId: string): Promise<void> {
    const existing = this.inflight.get(taskId)
    if (existing !== undefined) return existing
    const started = this.run(taskId)
    this.inflight.set(taskId, started)
    return started
  }

  private async run(taskId: string): Promise<void> {
    const entry = this.entries.get(taskId)!
    const producer = this.args.nodes.get(taskId)!
    // Project outputs only: a task declaring `outputs.workspaceFiles` is
    // never deferred (`deferralEligibility` forces it eager), so nothing
    // workspace-anchored can reach this path.
    const outputs = producer.config.outputs?.files ?? []
    const nestedProjectDirs = this.args.nestedDirsByProject.get(producer.projectName) ?? []
    const cleanArgs = {
      projectDir: producer.projectDir,
      outputs,
      nestedProjectDirs,
      inputs: {
        projectDir: producer.projectDir,
        workspaceRoot: this.args.workspaceRoot,
        declared: producer.config.inputs,
      },
      committed: committedFiles(this.args.gitFilesCache, producer.projectDir),
    }

    // Mirror `restoreHit`'s sequencing so the two paths cannot drift: wipe the
    // declared outputs, write, then tell the git snapshot what moved. The wipe
    // is a rule (a straggler in the declared tree is gone after the fetch); the
    // two marks are the mirror's cost, not a rule: no reader of these outputs
    // can be in the run — `deferralEligibility` keeps every same-project reader
    // and every workspaceFiles reader eager — so deleting the post-fetch mark
    // survives the whole core suite. In a window, as a hit's restore
    // (hit-restore.ts): without one, `vx watch` took the fetched outputs for
    // the user's edit and ran one more cycle.
    const closeWindow =
      this.args.commandWindows?.open(taskId, producer.projectDir, 'project') ?? (() => {})
    try {
      if (outputs.length > 0) {
        const cleaned = await cleanOutputs(cleanArgs)
        this.args.gitFilesCache?.markOutputsChanged(producer.projectDir, cleaned)
      }
      try {
        await entry.materialize()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(
          `could not fetch deferred outputs of ${taskId}: ${msg} — re-run it with --force, or use --cache-download=all`,
        )
      }
    } finally {
      closeWindow()
    }
    const { files: outputFiles, emptyDirs } = await resolveOutputTree(cleanArgs)
    this.args.gitFilesCache?.markOutputsChanged(
      producer.projectDir,
      outputFiles.map((f) => f.slice(producer.projectDir.length + 1)),
    )
    // Convergence: an ordinary entry, so the next run is a plain local hit
    // and nothing downstream learns a second shape. Policy still governs —
    // a run that writes no local entries writes none here either.
    if (this.args.localWrite && entry.hash !== undefined) {
      // As the eager save: a fetch that landed nothing under the declared
      // outputs is not saved, or the next run's hit restores nothing.
      if (outputs.length > 0 && outputFiles.length === 0 && emptyDirs.length === 0) {
        warnOf(this.args.log)(
          `[vx] ${taskId}: outputs matched no files (${outputs.join(', ')}) — ` +
            `the result stands, but is not saved: a later hit would restore nothing` +
            bracketLiteralHint(outputs.map((g) => [producer.projectDir, g] as const)),
        )
        this.entries.delete(taskId)
        return
      }
      // As the eager save: what a hit would restore short, or over a
      // committed file, is not saved.
      const reached = reachedFolders(
        { base: producer.projectDir, globs: outputs, nestedDirs: nestedProjectDirs },
        new Set(outputFiles),
      )
      const past = committedPastOutputLinks(
        producer.projectDir,
        outputs,
        outputFiles,
        cleanArgs.committed,
      ).map((f) => relPosix(producer.projectDir, f))
      if (reached.length > 0 || past.length > 0) {
        warnOf(this.args.log)(
          past.length > 0 ? pastLinksLine(taskId, past) : reachedLine(taskId, reached),
        )
        this.entries.delete(taskId)
        return
      }
      await this.args.cache.save({
        hash: entry.hash,
        projectDir: producer.projectDir,
        // As saveMiss: a link is bounded by the workspace, not the project.
        workspaceRoot: this.args.workspaceRoot,
        outputFiles,
        ...(emptyDirs.length > 0 ? { outputDirs: emptyDirs } : {}),
        entry: entry.entry,
      })
      // Without the stamps a dependant's save read these files as changed
      // while it ran, and was refused every time.
      const stamped = this.args.cache.memo.recordOutputStamps?.(
        entry.hash,
        producer.projectDir,
        this.args.workspaceRoot,
      )
      if (stamped !== undefined) await stamped
    }
    this.entries.delete(taskId)
  }
}
