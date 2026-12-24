// The one entry a distributed executor's worker runs tasks through: a task
// another machine placed runs here as the local floor would run it, with
// this machine's sandbox walls, paths and probes.

import path from 'node:path'
import type { SandboxConfig, TaskConfig } from '../config.js'
import {
  answerRuntime,
  declaresInput,
  namedOutright,
  setLinkedOutputClash,
} from '../cache/index.js'
import {
  BoundedCapture,
  sampleTrees,
  type CapturedChunk,
  type ExecuteRequest,
  type ExecuteResult,
  type ReadableOutputs,
  type TreeUsage,
} from '../exec/index.js'
import { outputsOverlap } from '../graph/index.js'
import {
  commandWriteReach,
  dependencyReads,
  namedOutputFolders,
  namedTaskOutputs,
  sandboxRequestFor,
  sweepMadeFolders,
  type WriteReach,
} from '../sandbox/index.js'
import { relPosix, rootedGlob, setNestedWorkspaces, setProjectRels } from '../util/index.js'
import { lockedNestedWorkspaces } from '../workspace/index.js'
import { localFloor, type LocalFloor } from './local-floor.js'
import { worktreeWalls } from './worktree-walls.js'

/** A task's `exec.sandbox` as a worker receives it: built into walls on this machine. */
export interface WorkerSandbox {
  readonly config: SandboxConfig
  /** Keyed input files it may read: absolute paths. */
  readonly keyed?: readonly string[]
  /** Its dependencies' outputs it may read: absolute paths. */
  readonly reads?: readonly string[]
  /** The heads walked for them: a refused read under one is reported. */
  readonly reported?: readonly string[]
  /**
   * In place of `reads` and `reported`: the dependencies whose outputs it
   * may read (`ExecuteSandbox.readableDeps`, on this machine's paths),
   * listed here as the task is prepared, after they are restored.
   */
  readonly readable?: readonly ReadableOutputs[]
}

/** A task to run here: the request core would build, with its sandbox not yet built. */
export interface WorkerTask extends Omit<
  ExecuteRequest,
  'sandbox' | 'capture' | 'onStdout' | 'onStderr' | 'workspaceRoot'
> {
  readonly projectDir: string
  /** The projects nested in its own (their dirs): a wall its grants do not reach. */
  readonly nested: readonly string[]
  readonly sandbox?: WorkerSandbox
}

/** A task whose sandbox is built: the folders made for it stand until `sweep`. */
export interface PreparedTask {
  /** Runs it on the local floor; both streams kept as one bounded capture, in written order. */
  run(): Promise<ExecuteResult & { readonly output: CapturedChunk[] }>
  /** Removes each named output the task left as vx made it: it is not its output. */
  sweep(): Promise<void>
}

export interface WorkerRuntime {
  /**
   * Builds the task's sandbox here. Separate from `run`: a worker lists
   * the files under the task before the command and after its
   * folders are made, so one is not read as a stray.
   */
  prepare(task: WorkerTask): Promise<PreparedTask>
  /**
   * A runtime probe's answer here, once per (dir, command, path). `path`,
   * the task's own PATH when it is not this machine's (a defined or keyed
   * one), replaces this machine's as the probe's, behind the bins.
   */
  probe(command: string, dir: string, workspace: boolean, path?: string): Promise<string>
  /** CPU and memory of running process trees, by root pid. */
  sample(roots: readonly number[]): Promise<ReadonlyMap<number, TreeUsage>>
  /** Arms the sandbox for `sandboxes` from the next sandboxed task on; servers keep running. */
  rearm(sandboxes: readonly SandboxConfig[]): Promise<void>
  /**
   * Whether `file` (workspace-relative) is an input, by `config`'s `inputs`
   * and `outputs`, of a task in `project`, as its key reads them. A
   * committed file under its own outputs is one; an `untracked` one is not.
   * One git ignores (`'ignored'`) is only where an entry names it outright.
   */
  declares(
    project: string,
    config: Pick<TaskConfig, 'inputs' | 'outputs'>,
    file: string,
    untracked?: boolean | 'ignored',
  ): boolean
  /** Where a task's command may write (`WriteReach`), by its sandbox if it has one. */
  writes(task: {
    readonly projectDir: string
    readonly nested: readonly string[]
    readonly sandbox?: SandboxConfig | undefined
  }): WriteReach
  /**
   * Folders that hold a project (`projectFoldersOf`), beside those named
   * before: a `node_modules` there is installed, no output of a glob over it.
   */
  projects(folders: readonly string[]): void
  /** Stops server `taskId` if this started it. */
  stop(taskId: string): Promise<void>
  /** Stops its servers and the sandbox runtime it armed. */
  close(): Promise<void>
}

export function workerRuntime(opts: {
  /** This machine's checkout of the workspace. */
  readonly root: string
  /** `onServer` hears each server's pid as it spawns, and `undefined` as it stops. */
  readonly onServer?: (taskId: string, pid: number | undefined) => void
  /**
   * The tasks whose outputs lie here, `project` workspace-relative: an output
   * that is a link into another's is refused, as where the graph is built.
   */
  readonly tasks?: () => Iterable<{
    readonly task: string
    readonly project: string
    readonly outputs: {
      readonly files: readonly string[]
      readonly workspaceFiles: readonly string[]
    }
  }>
}): WorkerRuntime {
  const { root, tasks } = opts
  setNestedWorkspaces(root, [
    ...lockedNestedWorkspaces(root),
    ...worktreeWalls(root).map((dir) => relPosix(root, dir)),
  ])
  if (tasks !== undefined)
    setLinkedOutputClash(root, {
      tasks: (projectDir) =>
        [...tasks()]
          .filter((t) => path.join(root, t.project) === projectDir)
          .map((t) => ({ id: t.task, files: t.outputs.files })),
      everyTask: () =>
        [...tasks()].map((t) => ({
          id: t.task,
          files: [
            ...t.outputs.files.map((g) => rootedGlob(t.project, g)),
            ...t.outputs.workspaceFiles,
          ],
        })),
      overlap: outputsOverlap,
    })
  // Made at the first task or sandbox list: arming the sandbox is not free.
  let floor: LocalFloor | undefined
  const floorFor = (sandboxes: readonly SandboxConfig[] = []): LocalFloor =>
    (floor ??= localFloor(sandboxes, opts.onServer))
  const probes = new Map<string, Promise<string>>()
  const projects = new Set<string>()
  return {
    projects(folders) {
      for (const f of folders) projects.add(f)
      setProjectRels(root, [...projects])
    },
    declares(project, config, file, untracked = false) {
      const rel = relPosix(path.join(opts.root, project), path.join(opts.root, file))
      const inside = rel.startsWith('../') ? null : rel
      if (!declaresInput(config, inside, file, false, untracked !== false, project)) return false
      if (untracked !== 'ignored') return true
      const { files, workspaceFiles } = namedOutright(config)
      const at = (f: string) => (n: string) => f === n || f.startsWith(`${n}/`)
      return (inside !== null && files.some(at(inside))) || workspaceFiles.some(at(file))
    },
    writes({ projectDir, nested, sandbox }) {
      const exec = { command: '', ...(sandbox === undefined ? {} : { sandbox }) }
      return commandWriteReach({ projectDir, config: { exec } }, opts.root, nested)
    },
    async prepare(task) {
      const { projectDir, nested, sandbox, ...req } = task
      const listed =
        sandbox?.readable === undefined
          ? undefined
          : await dependencyReads(
              sandbox.readable.map((d) => ({
                id: d.taskId,
                projectDir: d.projectDir,
                config: { outputs: d.outputs },
              })),
              opts.root,
            )
      const sb =
        sandbox === undefined
          ? undefined
          : await sandboxRequestFor(
              {
                projectDir,
                outputs: namedTaskOutputs(projectDir, opts.root, req.outputs),
              },
              sandbox.config,
              opts.root,
              sandbox.keyed === undefined ? undefined : new Set(sandbox.keyed),
              nested,
              undefined,
              listed?.reads ?? sandbox.reads ?? [],
              listed?.reported ?? sandbox.reported ?? [],
              undefined,
              undefined,
              namedOutputFolders(opts.root, req.outputs),
            )
      return {
        async run() {
          const output = new BoundedCapture()
          const res = await floorFor().execute({
            ...req,
            workspaceRoot: opts.root,
            capture: { stdout: false, stderr: false },
            onStdout: (t) => output.push(t),
            onStderr: (t) => output.push(t, true),
            ...(sb === undefined ? {} : { sandbox: sb.sandbox }),
          })
          return { ...res, output: output.chunks() }
        },
        async sweep() {
          if (sb !== undefined)
            sweepMadeFolders(sb.made, namedTaskOutputs(projectDir, opts.root, req.outputs))
        },
      }
    },
    probe(command, dir, workspace, taskPath) {
      const k = `${dir}\0${command}\0${taskPath ?? ''}`
      let p = probes.get(k)
      if (p === undefined) {
        p = answerRuntime(command, dir, opts.root, workspace, taskPath)
        probes.set(k, p)
      }
      return p
    },
    sample: (roots) => sampleTrees(roots),
    async rearm(sandboxes) {
      if (floor === undefined) floorFor(sandboxes)
      else await floor.rearm(sandboxes)
    },
    stop: (taskId) => floor?.stop(taskId) ?? Promise.resolve(),
    close: () => floor?.close() ?? Promise.resolve(),
  }
}
