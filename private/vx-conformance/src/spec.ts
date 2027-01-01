// The neutral language a case is written in. It names what a user of any
// task runner asks for (a command, its order, what keys it, what it leaves
// behind) and what they can see afterwards (which commands ran, the files
// on disk, the exit code). No runner's terms appear here: each adapter
// translates a workspace into its tool's own config.

/** One task of one project. */
export interface TaskSpec {
  /**
   * A `sh` command, run in the project's directory. Omitted: the task runs
   * nothing; with `inputs` its files still reach its dependants (a no-op
   * task), without them it only groups its `dependsOn` (a group).
   */
  command?: string
  /** `^build`: build in every dependency first. `lint`: this project's lint. `lib#build`: one task. */
  dependsOn?: string[]
  /** Project-relative globs that key the task. Omitted: the tool's default. */
  inputs?: string[]
  /** Environment variables whose values key the task. */
  env?: string[]
  /** Environment variables that reach the command but never key the task. */
  passThrough?: string[]
  /** Variables the task itself sets for its command; `$ROOT` in a value is the workspace's absolute path. */
  define?: Record<string, string>
  /** Project-relative globs the task writes, stored and restored with it. Omitted: the tool's default; `[]`: none. */
  outputs?: string[]
  /** Project-relative globs the task may or may not write: stored and restored when it does, no failure when it does not. */
  optionalOutputs?: string[]
  /** A directory of `outputs` that holds programs: every task depending on this one runs them by name. */
  bin?: string
  /** Workspace-root-relative globs that also key the task, in any directory. */
  rootInputs?: string[]
  /** Workspace-root-relative globs the task also writes, stored and restored with it. */
  rootOutputs?: string[]
  /** Shell commands, run at the workspace root, whose output keys the task. */
  runtime?: string[]
  /** `false`: never replayed from a cache. Default `true`. */
  cache?: boolean
  /** The command may change the task's own inputs, as a formatter does: a tool that fails such a task unless told is told. */
  rewritesInputs?: true
  /** The command reads the args a run forwards (`run`'s `args`) as `"$@"`. */
  takesArgs?: boolean
  /** Seconds the command may run before the tool kills it and fails it. */
  timeout?: number
  /** How many more times a failed attempt runs before the task fails. */
  retries?: number
  /** `true`: the task may fail, on any exit code, and the run still passes. */
  allowFailure?: true
  /** Seconds the command may print nothing before the tool kills it and fails it. */
  idleTimeout?: number
  /** Tasks sharing this name never run at the same time, whatever else runs beside them. */
  mutex?: string
  /** `file` (one of the task's outputs, project-relative) must hold exactly `text`'s bytes, pinned by checksum: a build that writes other bytes fails. */
  checksum?: { file: string; text: string }
  /**
   * A long-running process (a dev server): never cached, and stopped by the
   * tool once nothing needs it. `ready`: text the process prints once it is
   * up; `port`: a local TCP port it accepts connections on once it is up.
   * Until then nothing that depends on it starts.
   */
  persistent?: true | { ready: string } | { port: number }
  /** `false`: what the task depends on runs first, but its inputs never key this task. Default: they do. */
  dependencyInputs?: false
  /** The project's installed dependencies, by name, that key the task, with what they install in turn. Omitted: every one. */
  external?: string[]
  /**
   * The command runs isolated: it may read only its inputs (and its
   * dependencies' installs and declared outputs) plus `read`, write only its outputs plus
   * `write`, and reach no host but those `network` names (`localhost:<port>`
   * is a server on this machine). `hermetic`: no file
   * of the machine outside the workspace either, beyond what the shell
   * needs to start.
   */
  sandbox?: { read?: string[]; write?: string[]; network?: string[]; hermetic?: true }
}

export interface ProjectSpec {
  /** Directory under the workspace root, or `.`: the root package itself. Default `packages/<name>`. */
  dir?: string
  /** Names of the workspace projects this one depends on (package.json `dependencies`). */
  deps?: string[]
  /** Labels a selector can pick the project by. */
  tags?: string[]
  tasks?: Record<string, TaskSpec>
  /** Files to create, relative to the project's directory. */
  files?: Record<string, string>
}

export interface WorkspaceSpec {
  projects: Record<string, ProjectSpec>
  /** Files to create, relative to the workspace root. */
  files?: Record<string, string>
  /**
   * Files to create outside the repository, relative to `../outside` from
   * the workspace root: a dependency that lives beside the checkout. A step
   * reaches them as `../outside/...`.
   */
  outside?: Record<string, string>
  /** Tasks ordered by an edge may write into one output tree: a tool that refuses such a pair unless told is told. */
  sharedOutputs?: boolean
}

/** What a step's run must show. Every field is optional; each one given is checked. */
export interface Expect {
  /** `0`: the run succeeds. `'fail'`: it exits non-zero. */
  exit?: 0 | 'fail'
  /** These tasks (`project#task`) ran their command. */
  ran?: string[]
  /** These did not: replayed from a cache, or not part of the run. */
  notRan?: string[]
  /** Each pair `[a, b]`: `a`'s command finished before `b`'s started. */
  order?: [string, string][]
  /** Text the run's output (stdout and stderr) must hold, replayed or live. */
  output?: string[]
  /** Workspace-relative file → its exact content, or `null`: it does not exist. */
  files?: Record<string, string | null>
  /** Workspace-relative file → text it must not hold: a stale result, where more than one fresh one is right. */
  filesNot?: Record<string, string>
  /** When this task (`project#task`) did not run its command, these files hold exactly this. */
  ifReplayed?: { task: string; files: Record<string, string | null> }
  /** What the tool reports about this task's run, through its output, files or API. */
  report?: { task: string } & ReportCheck
  /** A run that fails before any task starts (a tool refusing the workspace) also passes. */
  orRefused?: boolean
  /** A run that fails also passes, and nothing else of it is checked: an input changes under it, and a tool may refuse to call that a success. */
  orFailed?: boolean
  /** The run ends within this many seconds: it does not hang. */
  within?: number
  /** When the runner exits, no process it started (a task, what a task forked) is still alive. */
  alone?: true
}

/** A stop sent to a run in flight. */
export interface Stop {
  signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGQUIT' | 'SIGKILL'
  /** Workspace-relative file a task creates; the signal is sent once it exists (or after 30 s). */
  when: string
  /** The runner was started with this signal ignored, as `nohup` starts it. */
  ignored?: true
  /** The runner's parent, in the same process group, passes the signal on too, as `npm run` and `bun run` do. */
  relayed?: true
  /** Workspace-relative file whose appearance, after the first signal, sends the signal again: a second Ctrl-C. */
  again?: string
}

export interface TreeCheck {
  /** These files are executable. */
  executable?: string[]
  /** Each path is a symlink to this target. */
  links?: Record<string, string>
  /** These paths are directories. */
  dirs?: string[]
  /** Nothing stands at these paths, not even a dangling link. */
  missing?: string[]
  /** Each path's permission bits (`0o755`). */
  modes?: Record<string, number>
}

/** What a tool can report about one task's run. */
export interface TaskReport {
  /** Whether this run replayed the task from a cache. */
  cache?: 'hit' | 'miss'
  /** How long the task took in this run: its command on a miss, its restore on a hit. */
  durationMs?: number
  cpuMs?: number
  peakMemoryBytes?: number
  /** Bytes of the outputs the task wrote or restored. */
  outputBytes?: number
}

/** Each metric named must be reported: `cache` exactly, the rest within `[min, max]`. */
export type ReportCheck = {
  cache?: 'hit' | 'miss'
} & { [K in Exclude<keyof TaskReport, 'cache'>]?: [number, number] }

export type Step =
  /** Run `task` in every project that declares it, or only in `projects` (and what they depend on). */
  | {
      run: string
      /** More tasks the same run asks for beside `run`, each over the same projects. */
      also?: string[]
      projects?: string[]
      /** Variables set in the runner's environment for this run only; `$ROOT` in a value is the workspace's absolute path. */
      env?: Record<string, string>
      /** Args forwarded to the requested tasks' commands (a CLI's `-- <args>`). */
      args?: string[]
      /** Workspace-relative directory the runner is started from. Default the root. */
      cwd?: string
      /** Run `task` in the projects these select, in place of `projects`. */
      select?: Selector[]
      /** Run only the selected tasks: what they depend on is not run. */
      only?: true
      /** At most this many tasks at once. */
      concurrency?: number
      /** A failed task does not stop the run: what depends on it runs too. The run still fails. */
      continue?: true
      /** Stop the run at the first failure: the tasks still running are stopped, nothing else starts. */
      failFast?: true
      /** Run every task, ignoring the cache's entries, and save the results. */
      force?: true
      /** Replay from the cache but save nothing to it. */
      readOnlyCache?: true
      /** Plan the run without running any task. */
      dry?: true
      /** Run the requested tasks again though they are cached, and fail when what they write differs from what is stored. */
      verify?: true
      /** Stop the run as Ctrl-C or a supervisor does: `signal` to the runner's process group once `when` exists. */
      stop?: Stop
      /** The runner's input stream is a pipe left open and never written, as a terminal nobody types in is. */
      openStdin?: true
      /** The runner's output stream is a full disk (`/dev/full`): every write it makes fails. */
      fullStdout?: true
      /**
       * The runner writes to a terminal whose reader stops once `when` exists: a closed browser tab, a stalled ssh link.
       * It reads on once `until` exists; a run that has not made it within 20 s fails.
       */
      unread?: { when: string; until: string }
      expect: Expect
    }
  /** Write files (workspace-relative); `null` deletes. */
  | { write: Record<string, string | null> }
  /** Set file modes (workspace-relative). */
  | { chmod: Record<string, number> }
  /** Make each path a symlink to its target, replacing what was there. */
  | { link: Record<string, string> }
  /** Check the tree without running anything. */
  | { check: TreeCheck }
  /** Run the package manager's install again (offline), as a user does after editing a manifest. */
  | { install: true }
  /** Commit every change to git. */
  | { commit: string }
  /** A `sh` command the user runs in the workspace root (git plumbing, a nested repository, a file's times); it must succeed. */
  | { sh: string }
  /** Change the workspace's task definitions; the tool's config is written again. */
  | { configure: (ws: WorkspaceSpec) => WorkspaceSpec }
  /**
   * Run `task` only where the changes since `base` reach; with no `base`, the tool finds what
   * to compare with itself, from what its CI job says (`env`).
   */
  | { affected: string; base?: string; env?: Record<string, string>; expect: Expect }
  /**
   * Start the tool's watch mode for `watch` (in every project that declares
   * it, or in `projects` and what they depend on), then play each phase:
   * its change, then what must hold once the watch has acted on it. The
   * first phase, with no change, is the initial run. The watch is stopped
   * after the last phase.
   */
  | { watch: string; projects?: string[]; phases: WatchPhase[] }

/** One change made under a running watch, and what must follow it. */
export interface WatchPhase {
  /** Write files (workspace-relative); `null` deletes. */
  write?: Record<string, string | null>
  /** A `sh` command the user runs in the workspace root (a rename, a new directory); it must succeed. */
  sh?: string
  /** Change the workspace's task definitions; the tool's config is written again, as a user does. */
  configure?: (ws: WorkspaceSpec) => WorkspaceSpec
  expect: WatchExpect
}

/**
 * What must hold after a watch phase's change, judged by the marks and
 * files the tasks leave, never by the watch's log. `ran` means the task
 * ran to its end after the change; `notRan` and the once-only rule hold
 * through a quiet window in which no task starts or ends.
 */
export type WatchExpect = Pick<Expect, 'ran' | 'notRan' | 'order' | 'files' | 'filesNot'> & {
  /** Judge the moment the rest holds, a task maybe still running: the next change lands mid-run. */
  inFlight?: true
}

/**
 * Which projects a run selects, as a user names them. A run's selection is
 * the union of its includes minus its excludes; excludes alone take from
 * every project.
 */
export interface Selector {
  /** A project name, or a `*` glob over names. */
  name?: string
  /** A workspace-relative directory, or a glob over directories: the projects there. */
  dir?: string
  /** The projects carrying this tag. */
  tag?: string
  /** Also take the matched projects' dependencies, their dependents, or their dependents and all those depend on. */
  with?: 'dependencies' | 'dependents' | 'dependents-and-dependencies'
  /** `false`: leave the matched projects out, keeping only what `with` adds. */
  self?: false
  /** Take what this matches out of the selection. */
  exclude?: true
}

/**
 * `correctness`: a tool that fails it leaves a wrong tree or a wrong exit
 * code. `efficiency`: one that fails it reruns work nothing asked for.
 * `data`: what the tool reports about a run (time, CPU, memory, output
 * size): measurable, unlike how its log reads.
 */
export type Kind = 'correctness' | 'efficiency' | 'data'

/**
 * What a failure of the case costs a user; no score weighs it, every case
 * counts the same. `critical`: a silent wrong result (wrong files on disk, a
 * stale replay, a task run before what it needs, a missed affected project, a
 * failure reported as a pass). `major`: costs time or shows itself (an extra
 * rerun, the wrong projects picked, a run that fails, hangs or leaves a
 * process behind). `minor`: rare setups and odd spellings (unusual names,
 * characters, shell quoting or glob forms). Each case's is in
 * `cases/severity.json`.
 */
export type Severity = 'critical' | 'major' | 'minor'

export type Category =
  | 'graph'
  | 'inputs'
  | 'outputs'
  | 'env'
  | 'cache'
  | 'config'
  | 'affected'
  | 'report'
  | 'failure'
  | 'sandbox'
  | 'watch'

/** What a case needs from a tool beyond running tasks in order. A tool without it cannot express the case. */
export type Feature =
  | 'affected'
  | 'env-inputs'
  | 'uncached-task'
  | 'filter'
  /** A selector's `with`: a project's dependencies or dependents. */
  | 'select-walk'
  /** A selector's `dir`. */
  | 'select-dir'
  /** A `*` pattern over task names in dependsOn (`lint.*`). */
  | 'task-pattern'
  /** A per-task time limit. */
  | 'timeout'
  /** A time limit with a fraction of a second (`timeout: 0.9`). */
  | 'timeout-fraction'
  /** Re-running a failed task before failing it. */
  | 'retries'
  /** A task that may fail without failing the run. */
  | 'allow-failure'
  /** A long-running task the tool stops when the run ends. */
  | 'persistent'
  /** Holding a persistent task's dependants until it prints a ready line. */
  | 'ready'
  /** Inputs that are a command's output (`runtime`). */
  | 'runtime-inputs'
  /** Variables a task sets for its own command (`define`). */
  | 'task-env'
  /** More than one task named in one run (`also`). */
  | 'multi-task'
  /** A run that goes on past a failure, running what depends on it. */
  | 'continue'
  /** A run that stops at the first failure. */
  | 'fail-fast'
  /** A run that ignores cache entries and saves fresh ones. */
  | 'force'
  /** A run that reads the cache and writes nothing to it. */
  | 'read-only-cache'
  /** A run that plans and runs nothing. */
  | 'dry-run'
  /** Variables that reach a task without keying it. */
  | 'pass-through-env'
  /** Variables a task does not declare kept out of its environment. */
  | 'env-hidden'
  /** A name taken back from a pattern of declared variables (`!API_HOST` beside `API_*`). */
  | 'env-exclusion'
  /** A declared variable whose name is not upper case (`__proto__`). */
  | 'env-any-name'
  /** A task whose name holds a `:` (`test:unit`). */
  | 'colon-task-name'
  /** A task whose name holds `[`, `]` or a space (`build all`). */
  | 'any-char-task-name'
  /** A dependency ordered first whose inputs do not key the task. */
  | 'dependency-inputs-off'
  /** A task keyed on only some of its project's installed dependencies, named (`external`). */
  | 'external-dependencies'
  /** A task kept from reading, writing and reaching what it does not declare. */
  | 'sandbox'
  /** A run that stays up and runs tasks again on each edit. */
  | 'watch'
  /** Projects selected by a tag they carry. */
  | 'select-tag'
  /** A dependency's declared directory of programs on a dependant's PATH (`bin`). */
  | 'dependency-bin'
  /** Outputs a task may leave unwritten (`optionalOutputs`). */
  | 'optional-outputs'
  /** Tasks that share a name never overlapping (`mutex`). */
  | 'mutex'
  /** What a task left in an output another task writes too, kept to replay it or to put it back before a retry. */
  | 'shared-output-kept'
  /** A limit on how long a task may print nothing (`idleTimeout`). */
  | 'idle-timeout'
  /** An output pinned by checksum (`checksum`). */
  | 'output-checksum'
  /** A run that rebuilds a cached task and compares its bytes (`check`). */
  | 'determinism-check'
  /** Holding a persistent task's dependants until it accepts connections on a port. */
  | 'ready-port'
  /** An output path whose trailing slash (`dist/`) declares it a folder. */
  | 'folder-output'
  /** A glob that names a folder holding a nested project, which skips that project's files. */
  | 'glob-into-nested-project'
  /**
   * A package manager's workspace: dependencies named in package.json, a
   * lockfile, packages installed into node_modules and the programs they link.
   */
  | 'package-manager'
  /** A workspace that is not a git repository: files keyed by reading them. */
  | 'without-git'
  /** In a CI job, the tool finds itself which commit a pull request is compared with. */
  | 'affected-ci'
  /** A task's own run time in the run's report. */
  | 'report-duration'
  /** A task's CPU time in the run's report. */
  | 'report-cpu'
  /** A task's peak memory in the run's report. */
  | 'report-memory'
  /** The bytes of a task's outputs in the run's report. */
  | 'report-output-bytes'

export interface Case {
  /** `category/slug`, unique. */
  id: string
  category: Category
  kind: Kind
  /** The behaviour, one sentence, in a user's words. */
  title: string
  /** Why this outcome is right, in 3–4 sentences: the page shows it collapsed under the case. */
  why: string
  /** The vx tests or issues this case was drawn from. */
  from: string[]
  needs?: Feature[]
  /** Plays of the case, each from a fresh tree, when its outcome hangs on the order a tool
   * picks for unordered tasks: a tool that loses even once fails. */
  races?: number
  workspace: WorkspaceSpec
  steps: Step[]
}

export function defineCase(c: Case): Case {
  return c
}

/** Each report metric, and the feature a tool needs to report it. */
const REPORTS: Record<Exclude<keyof TaskReport, 'cache'>, Feature> = {
  durationMs: 'report-duration',
  cpuMs: 'report-cpu',
  peakMemoryBytes: 'report-memory',
  outputBytes: 'report-output-bytes',
}

/**
 * What a case needs: what it names, and every feature its steps use, so a
 * tool without one scores the case N/A and never fails it for a missing
 * feature (2026-11-23).
 */
export function needsOf(c: Case): Feature[] {
  const needs = new Set(c.needs)
  for (const s of c.steps) {
    if ('install' in s) needs.add('package-manager')
    if ('affected' in s) needs.add(s.base === undefined ? 'affected-ci' : 'affected')
    if ('watch' in s) needs.add('watch')
    if (!('run' in s)) continue
    if (s.only || s.select) needs.add('filter')
    for (const sel of s.select ?? []) {
      if (sel.with) needs.add('select-walk')
      if (sel.dir !== undefined) needs.add('select-dir')
      if (sel.tag !== undefined) needs.add('select-tag')
    }
    if (s.also?.length) needs.add('multi-task')
    if (s.continue) needs.add('continue')
    if (s.failFast) needs.add('fail-fast')
    if (s.force) needs.add('force')
    if (s.readOnlyCache) needs.add('read-only-cache')
    if (s.dry) needs.add('dry-run')
    if (s.verify) needs.add('determinism-check')
    for (const metric of Object.keys(s.expect.report ?? {}))
      if (metric in REPORTS) needs.add(REPORTS[metric as keyof typeof REPORTS])
  }
  return [...needs]
}

/** A project's directory, workspace-relative. */
export function projectDir(name: string, p: ProjectSpec): string {
  return p.dir ?? `packages/${name}`
}

/**
 * A directory of the case's home that tasks running at once share, to prove
 * they overlapped. Every tool's tasks reach it; Nix binds it into its sandbox.
 */
export const MEET = '.home/meet'
