// What an executor that ships an input root needs of the tasks below one.
// Here a command finds the outputs of every task under it on disk, and the
// sources its key folds through them (a library used from its `src`): a
// worker has only what the request names.

import type { InputFile } from '../exec/index.js'
import { foldedDeps, type TaskNode, type TaskOutcome } from '../graph/index.js'
import { type ComputeHashArgs, describedFiles } from './task-hash.js'
import type { ExecuteArgs } from './execute-task.js'
import type { MovedInput } from './upstream-inputs.js'
import { closureOf } from './upstream.js'

export interface FoldedInputs {
  readonly taskId: string
  readonly files: readonly InputFile[]
}

export class DependencyClosure {
  private readonly settled = new Map<string, TaskOutcome>()
  private readonly folds = new Map<string, readonly TaskNode[]>()
  private readonly files = new Map<string, Promise<readonly InputFile[]>>()

  private readonly before = new Map<string, Promise<MovedInput | undefined>>()
  private readonly after = new Map<string, Promise<MovedInput | undefined>>()

  constructor(
    private readonly nodes: ReadonlyMap<string, TaskNode>,
    private readonly keyOnly: ReadonlyMap<string, TaskNode>,
    /** What `--exclude-dependencies` left out, each with the key it would have. */
    private readonly excluded: ReadonlyMap<string, TaskOutcome>,
    private readonly nestedDirsOf: (projectDir: string) => readonly string[],
  ) {}

  settle(outcome: TaskOutcome): void {
    this.settled.set(outcome.node.id, outcome)
  }

  /** The task's outcome, once it has one. */
  outcomeOf(id: string): TaskOutcome | undefined {
    return this.settled.get(id)
  }

  /** Whether the run left the task out: its outputs are what this disk holds. */
  isExcluded(id: string): boolean {
    return this.excluded.has(id)
  }

  /**
   * Every task `upstream` stands on, each after the ones below it. Looked up
   * among the run's settled tasks: a hit is taken before its own
   * dependencies end, so the outcomes it was handed have holes.
   */
  of(upstream: readonly TaskOutcome[]): TaskOutcome[] {
    return closureOf(upstream, (id) => this.settled.get(id) ?? this.excluded.get(id))
  }

  /** The input files of every task `args.node`'s key folds, listed once a run. */
  async foldedInputs(args: ComputeHashArgs): Promise<FoldedInputs[]> {
    const seen = new Set([args.node.id])
    const found: TaskNode[] = []
    const stack = [args.node]
    while (stack.length > 0) {
      for (const dep of this.foldsOf(stack.pop()!)) {
        if (seen.has(dep.id)) continue
        seen.add(dep.id)
        stack.push(dep)
        if (dep.config.inputs !== undefined) found.push(dep)
      }
    }
    const listed = await Promise.all(
      found.map(async (node) => ({ taskId: node.id, files: await this.filesOf(args, node) })),
    )
    return listed.filter(({ files }) => files.length > 0)
  }

  /**
   * An input among `folded` that no longer holds the bytes its task's key
   * names. Asked once of each listing: before its first use, and once the
   * first task given it `ran`. An executor that ships it has read it by then.
   */
  async moved(
    args: ExecuteArgs,
    folded: readonly FoldedInputs[],
    ran: boolean,
  ): Promise<MovedInput | undefined> {
    const keyed = args.run.keyedTasks
    if (keyed === undefined) return undefined
    const asked = ran ? this.after : this.before
    const found = await Promise.all(
      folded.map(({ taskId }) => {
        let moved = asked.get(taskId)
        if (moved === undefined) asked.set(taskId, (moved = keyed.movedFor(taskId, args)))
        return moved
      }),
    )
    return found.find((m) => m !== undefined)
  }

  private foldsOf(node: TaskNode): readonly TaskNode[] {
    let deps = this.folds.get(node.id)
    if (deps === undefined) {
      deps = foldedDeps(node, (id) => this.nodes.get(id) ?? this.keyOnly.get(id)!).map(
        (d) => d.node,
      )
      this.folds.set(node.id, deps)
    }
    return deps
  }

  private filesOf(args: ComputeHashArgs, node: TaskNode): Promise<readonly InputFile[]> {
    let files = this.files.get(node.id)
    if (files === undefined) {
      const { captureInto: _rows, ...rest } = args
      files = describedFiles({
        ...rest,
        node,
        upstream: [],
        nestedProjectDirs: [...this.nestedDirsOf(node.projectDir)],
      })
      this.files.set(node.id, files)
    }
    return files
  }
}
