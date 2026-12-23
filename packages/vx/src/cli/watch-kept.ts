// The results a watch cycle may keep instead of running a task again
// (orchestrator/watch-kept.ts): each uncached pass and each failure, by task,
// as the last cycle that ran it left it.

import path from 'node:path'
import { keepsOutcome, keptByKey, noteStood } from '../orchestrator/index.js'
import type { TaskOutcome } from '../graph/index.js'

export class KeptResults {
  private readonly last = new Map<string, TaskOutcome>()

  /** A cycle's outcomes: each one that may stand replaces the last, any other drops it. */
  record(outcomes: readonly TaskOutcome[]): void {
    for (const o of outcomes) {
      if (keepsOutcome(o)) {
        noteStood(o)
        this.last.set(o.node.id, o)
      } else this.last.delete(o.node.id)
    }
  }

  /** Forget every result: a cycle that failed before its run said nothing of what it changed. */
  clear(): void {
    this.last.clear()
  }

  /**
   * What the next cycle may keep, given the paths that started it. A result
   * whose project holds one of them is forgotten for good (an interrupted
   * cycle may never record the task again): an uncached task reads what it
   * likes in its project. The project is the deepest one holding the path, so
   * an edit in a package leaves the root project's results be. Every result
   * goes when a path lies in no project but the root one (a root file a task
   * may read without declaring it) or none is known. One its key alone
   * decides (`keptByKey`) stays: the task compares it.
   */
  forCycle(
    changed: readonly string[],
    projectDirs: readonly string[],
    workspaceRoot: string,
  ): ReadonlyMap<string, TaskOutcome> {
    const dirs = new Set(projectDirs)
    const edited = new Set(changed.map((p) => deepest(p, dirs, workspaceRoot)))
    const all = changed.length === 0 || edited.has(undefined)
    for (const [id, o] of this.last)
      if (!keptByKey(o) && (all || edited.has(o.node.projectDir))) this.last.delete(id)
    return new Map(this.last)
  }
}

/** The deepest of `dirs` below `root` that is `p` or holds it. */
export function deepest(p: string, dirs: ReadonlySet<string>, root: string): string | undefined {
  for (let d = p; d !== root; d = path.dirname(d)) {
    if (dirs.has(d)) return d
    if (d === path.dirname(d)) return undefined
  }
  return undefined
}
