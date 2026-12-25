// The sandbox seam: what core hands a sandbox plugin (`VxPlugin.sandbox`)
// and what it calls back. Core holds `exec.sandbox`'s config and these
// types; the plugin holds everything that runs one.

import type { ExecConfig, InputsConfig, ProjectConfig, TaskOutputs } from '../config.js'
import type {
  CaptureConfig,
  ExecuteRequest,
  ExecuteSandbox,
  InputFile,
  OutputOwnerOf,
  ResolvedSandboxConfig,
  RunResult,
  SandboxViolation,
} from '../exec/index.js'
import type { SandboxFix } from '../graph/index.js'
import type { MadeFolder } from './made-folders.js'

/** A task whose outputs another reads: the owner a hint names. */
export type OutputOwner = OutputOwnerOf

/**
 * Arm the sandbox runtime for a run, lazily: only when at least one task
 * opts in through its `sandbox: {...}` block. A task that needs sandboxing
 * on a platform without one is a hard error, so it never silently runs
 * unsandboxed. Returns whether the runtime was armed — the run resets it
 * at the end (`resetSandbox`), or the next run inits on top of stale
 * proxy state.
 */
export interface SandboxArmer {
  /**
   * Probe availability and start the runtime, once; every later call
   * shares the same promise. Throws the `sandbox not available` UserError
   * when the platform cannot host it.
   */
  arm(): Promise<void>
  /** True once `arm()` has completed — the run then owns a runtime to reset. */
  readonly armed: boolean
}

/** What the run's sandbox union reads of a task: a `TaskNode`, or a worker's order. */
export interface SandboxedNode {
  readonly config: { readonly exec?: { readonly sandbox?: ExecConfig['sandbox'] } }
}

/** A dependency as `dependencyReads` reads it: a `TaskNode`, or what an order carries of one. */
export interface ReadableDep {
  readonly id: string
  readonly projectDir: string
  readonly config: {
    readonly outputs?: {
      readonly files: readonly string[]
      readonly workspaceFiles?: readonly string[]
    }
  }
}

/** `dependencyReads`: the paths to bind, and the heads whose refused reads are reported. */
export interface DependencyReads {
  readonly reads: readonly string[]
  readonly reported: readonly string[]
}

/**
 * The sandbox half of the request, plus the folders vx made so a write
 * grant had something to bind (`made`). `withheld` names the linked
 * dependencies a cached task was denied, for the hint a denial under one
 * earns (`withheldLinkLine`).
 */
export interface SandboxRequest {
  sandbox: NonNullable<ExecuteRequest['sandbox']>
  made: MadeFolder[]
  withheld: WithheldLink[]
  /** Ignored paths no task declares in a keyed project a link or read grant reaches (canonical), by its dir as vx holds it. */
  unkeyed: Array<{ dir: string; path: string }>
  /** The keyed projects a link or read grant reaches, by their dirs as vx holds them, with their nested projects' (canonical) (Linux, as `unkeyed`). */
  reached: Array<{ dir: string; nested: string[] }>
}

/** A workspace link whose target the task's key does not answer for. */
export interface WithheldLink {
  /** The canonical target, inside the workspace root. */
  dir: string
  /** The name it is installed under (`@x/ui`). */
  name: string
  /** The target and the link, workspace-relative POSIX, for the hint. */
  target: string
  link: string
}

export interface SandboxedRunArgs {
  command: string
  cwd: string
  /** The task's `exec.env.define`, in `env` too: a proxy variable of its own wins over the sandbox's. */
  readonly envDefine?: Readonly<Record<string, string>>
  env: NodeJS.ProcessEnv
  forwardArgs?: readonly string[] | undefined
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  /** See `RunOptions.liveChildren` — same contract for sandboxed spawns. */
  liveChildren?: Set<ReturnType<typeof Bun.spawn>>
  /** See `RunOptions.onSpawn`. */
  onSpawn?: (pid: number) => void
  /** See `ExecuteRequest.beforeSpawn`. */
  beforeSpawn?: () => Promise<void>
  /** `ExecuteRequest.signal`: once aborted, the tracer retry spawns nothing. */
  signal?: AbortSignal
  /** See `RunOptions.timeoutMs` — SIGTERM the child after this many ms. */
  timeoutMs?: number
  /** See `CaptureConfig` — which streams are retained on the result. */
  capture?: CaptureConfig
  /**
   * Baseline reads — paths the sandbox allows beside the task's own
   * `allow.read`. Core passes the project's and the root's
   * `node_modules` and the workspace dependencies linked from them
   * (sandbox/request.ts); nothing is derived from `cache`.
   */
  baseAllowRead: readonly string[]
  /**
   * Read-deny anchor. Combined with allowRead it produces the effective
   * deny set: anything under one of these paths that isn't in allowRead
   * is forbidden. Pass `[workspaceRoot]` to enforce project boundaries.
   */
  baseDenyRead: readonly string[]
  /**
   * Only denials on a path under this directory are reported. A denial
   * outside it is still ENFORCED — the task cannot leave its project — but
   * that is the wall doing its job, not a finding to fail a run over.
   */
  readonly reportWithin: string
  /** Canonical directories whose denials are reported too (`ExecuteSandbox.reportLinked`). */
  readonly reportLinked: readonly string[]
  /** `ExecuteSandbox.keyRoot`. */
  readonly keyRoot?: string
  /** `ExecuteSandbox.keyNested`. */
  readonly keyNested?: readonly string[]
  /** `ExecuteSandbox.dependencyReads` and `dependencyReported`: the dependencies' outputs. */
  readonly upstreamOutputs?: readonly string[]
  /**
   * Directories the task's declared outputs claim whole (`dist/**`),
   * absolute: only these may be staged (`stagedOutputs`), since no other
   * task may write or rely on what is in them while it runs.
   */
  readonly ownedOutputs?: readonly string[]
  /** `ExecuteRequest.outputs.shared`: what is staged must leave the files' change times alone. */
  readonly sharedOutputs?: true
  /** `ExecuteSandbox.committedOutputs`. */
  readonly committedOutputs?: ReadonlyMap<string, string | undefined>
  /** `ExecuteSandbox.outputOwners`. */
  readonly outputOwners?: ExecuteSandbox['outputOwners']
  /** `ExecuteSandbox.dependencyMade`. */
  readonly dependencyMade?: ExecuteSandbox['dependencyMade']
  /** A cached task's keyed files (`TaskInputs.files`, workspace-relative), for the note on a hollow pass. */
  readonly keyedFiles?: readonly InputFile[]
  /** `ExecuteSandbox.inputFiles`: an uncached task's, for the same note. */
  readonly inputFiles?: () => Promise<readonly string[]>
  /** `ExecuteSandbox.unkeyedReads`: a read of one is noted (`unkeyedReadsNote`). */
  readonly unkeyedReads?: ExecuteSandbox['unkeyedReads']
  /** `ExecuteSandbox.unkeyedClaims`: the keyed globs in those folders. */
  readonly unkeyedClaims?: ExecuteSandbox['unkeyedClaims']
  /** `ExecuteSandbox.uncoveredReads`: a read of another file there is noted (`uncoveredReadsNote`). */
  readonly uncoveredReads?: ExecuteSandbox['uncoveredReads']
  /**
   * User-declared sandbox block (after path-resolution). Path lists are
   * unioned with the baselines; bool/object fields fall through to SRT.
   */
  config: ResolvedSandboxConfig
}

export interface SandboxedRunResult extends RunResult {
  /** Violations captured during this task. Empty when nothing tripped. */
  violations: SandboxViolation[]
  /** `ExecuteResult.foreignOutputs`. */
  foreignOutputs?: readonly string[]
}

export interface SandboxAvailability {
  available: boolean
  /** Reason it isn't available (platform / missing deps). Empty when available. */
  reason: string
}

/**
 * A sandbox plugin's runtime: every call core makes into a sandbox. Core
 * calls it only for a task with `exec.sandbox`, and a run with none never
 * loads it.
 */
export interface SandboxRuntime {
  /** The variables the runtime sets in a sandboxed task's env (a task's own value is not the shell's). */
  readonly setEnv: ReadonlySet<string>
  /** `vx lock`: the first task whose `allow.network`/`deny.network` the runtime cannot take, as the refusal. */
  networkPatternRefusal(
    projects: Iterable<{ readonly name: string; readonly config: ProjectConfig }>,
  ): Promise<string | undefined>
  /** Whether this host can sandbox at all, and why not. */
  probeSandbox(opts?: { weakerNested?: boolean }): Promise<SandboxAvailability>
  /** Ends the run's runtime (proxies, bridges); the next run arms again. */
  resetSandbox(): Promise<void>
  /** Why a sandboxed task's reads go untraced here, or null. */
  untracedReason(): Promise<string | null>
  /** The `/dev` temp directory a sandbox hides, if the run's is one. */
  tmpUnderDev(): string | undefined
  /** Arms the runtime for `nodes`, or null when none is sandboxed. */
  prepareSandbox(nodes: Iterable<SandboxedNode>): SandboxArmer | null
  /** Moves the process to the workspace root for the run; the returned call moves it back. */
  standAtRoot(workspaceRoot: string): () => void
  sandboxRequestFor(
    /** `outputs`: what `namedTaskOutputs` names, `outputFolders` what `namedOutputFolders` does; absolute. */
    node: { readonly projectDir: string; readonly outputs?: readonly string[] },
    sandbox: NonNullable<ExecConfig['sandbox']>,
    workspaceRoot: string,
    keyed: ReadonlySet<string> | undefined,
    nested?: readonly string[],
    cacheDir?: string,
    dependencyOutputs?: readonly string[],
    dependencyReported?: readonly string[],
    nestedOf?: (projectDir: string) => readonly string[],
    ignoredOf?: (projectDir: string) => Promise<readonly string[]>,
    outputFolders?: readonly string[],
  ): Promise<SandboxRequest>
  dependencyReads(deps: readonly ReadableDep[], workspaceRoot: string): Promise<DependencyReads>
  runSandboxed(args: SandboxedRunArgs): Promise<SandboxedRunResult>
  reachedWithheld(
    withheld: readonly WithheldLink[],
    violations: readonly SandboxViolation[],
  ): WithheldLink[]
  withheldLinkLine(
    taskId: string,
    w: WithheldLink,
    project: string | undefined,
    keying?: readonly string[],
    cut?: string,
    dependsOn?: readonly string[],
  ): string
  keyedOutsideGrants(
    sandbox: {
      readonly baseAllowRead: readonly string[]
      readonly baseDenyRead: readonly string[]
      readonly config: ResolvedSandboxConfig
    },
    workspaceRoot: string,
    rels: readonly string[],
  ): string[]
  inputFolders(
    unseen: readonly string[],
    inputs: readonly { readonly base: string; readonly globs: readonly string[] }[],
    projectDir?: string,
    nested?: readonly string[],
  ): Map<string, string[]>
  outputsOutsideWrites(
    write: readonly string[],
    outputs: readonly { readonly base: string; readonly globs: readonly string[] }[],
    projectDir: string,
  ): { shown: string; grant: string }[]
  sandboxFix(
    violations: readonly SandboxViolation[],
    projectDir: string,
    workspaceRoot: string,
    mask?: (text: string) => string,
    inputs?: Pick<InputsConfig, 'files' | 'workspaceFiles'>,
    upstream?: readonly string[],
    outputs?: Partial<TaskOutputs>,
    nested?: readonly string[],
    reads?: readonly string[],
    ignored?: (dir: string) => boolean,
    others?: readonly OutputOwner[],
  ): SandboxFix | undefined
  nestedWritesHint(
    violations: readonly SandboxViolation[],
    projectDir: string,
    workspaceRoot: string,
    nested: readonly string[],
    upstream?: readonly string[],
    others?: readonly OutputOwner[],
  ): SandboxViolation | undefined
  othersOutputsHint(
    violations: readonly SandboxViolation[],
    projectDir: string,
    workspaceRoot: string,
    others: readonly OutputOwner[],
    upstream?: readonly string[],
    kind?: 'read' | 'write' | 'missed',
  ): SandboxViolation | undefined
  rootFileWriteHint(
    violations: readonly SandboxViolation[],
    projectDir: string,
    workspaceRoot: string,
  ): SandboxViolation | undefined
}
