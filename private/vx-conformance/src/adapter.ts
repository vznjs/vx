import type { Feature, Selector, TaskReport, WorkspaceSpec } from './spec.ts'

/** Runs a command in the case's sandbox; resolves to its output. */
export type Read = (argv: string[]) => Promise<string>

/** A task's command as the tool must run it: the case's command, with the harness's marks around it; `undefined` when the task has none. */
export type Command = (project: string, task: string) => string | undefined

/**
 * One tool under test. An adapter only translates: the neutral workspace
 * into the tool's own config, a neutral run into the tool's own CLI. It never
 * decides an outcome.
 */
export interface Adapter {
  name: string
  /** The package whose version the report names, linked into the workspace from its install (tools.ts). Absent: a tool installed on the machine. */
  pkg?: string
  /** Bins linked into the workspace's node_modules/.bin. */
  bins: string[]
  /** The version the report names, for a tool with no `pkg`. */
  version?(): Promise<string>
  /**
   * `false`: the harness runs the tool outside bubblewrap, as its own
   * sandbox isolates what it runs (Nix's build sandbox). It still sees only
   * the case's home, and what it starts ends with each run.
   */
  sandboxed?: false
  /**
   * Workspace-relative globs of the directories where the tool mirrors the
   * workspace while a task runs (Nix's build directories): a file a task
   * makes appears there, never in the tree, until the run copies it back.
   */
  mirrors?: string[]
  /** What makes this tool print as on no terminal (flags, variables of `env`): left out where a step gives it one. */
  plain?: string[]
  /**
   * The features the tool does not have, each with why, in a sentence the
   * page shows: a case needing one is not applicable to it. A feature the
   * tool has but runs another way is not here: its cases pass or fail.
   */
  lacks: Partial<Record<Feature, string>>
  /** Variables every invocation of the tool sees. */
  env: Record<string, string>
  /** Prepare the case's home (`home`) before any run: what the tool would otherwise fetch. */
  seed?(home: string): Promise<void>
  /** Write the tool's config for `ws` into `dir`. Returns the commands to run after (each an argv). */
  configure(dir: string, ws: WorkspaceSpec, command: Command): Promise<string[][]>
  /** What a user runs after each install the case makes (each an argv); a failure refuses every run, as `configure`'s does. */
  installed?: string[][]
  /** What a user runs after editing a package.json by hand (each an argv); a failure refuses every run until one passes. */
  edited?: string[][]
  /** Run `task` in every project declaring it, or in `projects` and what they depend on. */
  run(task: string, projects?: string[], opts?: RunOptions): string[]
  /** Run `task` where the changes since `base` reach, or since the base the tool finds itself. */
  affected(task: string, base: string | undefined): string[]
  /** Run `task` as `run` does, then again as files change, until stopped (SIGINT). A tool lacking `watch` has none. */
  watch?(task: string, projects?: string[]): string[]
  /** What the tool reports about its last run, per `project#task`, from its own output, files or API. */
  report(root: string, read: Read): Promise<Record<string, TaskReport>>
}

/** How a run is asked to run, beyond what it runs. */
export interface RunOptions {
  /** More tasks run beside the first, over the same projects. */
  also?: string[]
  /** At most this many tasks at once. */
  concurrency?: number
  /** The projects to run in, in place of `projects`. */
  select?: Selector[]
  /** Leave out what the selected tasks depend on. */
  only?: boolean
  /** Forwarded to the requested tasks' commands (a CLI's `-- <args>`). */
  args?: string[]
  /** Go on past a failure. */
  continue?: boolean
  /** Stop the run at the first failure. */
  failFast?: boolean
  /** Ignore cache entries; save fresh ones. */
  force?: boolean
  /** Read the cache, write nothing. */
  readOnlyCache?: boolean
  /** The name of the project at the workspace root, if one is there (Turborepo selects it as `//`). */
  root?: string
  /** Plan only. */
  dry?: boolean
  /** The workspace as configured: a tool whose CLI must be told where a task is declared reads it. */
  workspace?: WorkspaceSpec
  /** Rebuild cached tasks and fail when their bytes differ. */
  verify?: boolean
}

/** A selector in the pnpm filter grammar Turborepo, Vite Task and vx share. */
export function pnpmFilter(s: Selector): string {
  const base = s.tag ? `tag:${s.tag}` : (s.name ?? (s.with ? `{./${s.dir}}` : `./${s.dir}`))
  const caret = s.self === false ? '^' : ''
  const walked =
    s.with === 'dependencies'
      ? `${base}${caret}...`
      : s.with === 'dependents'
        ? `...${caret}${base}`
        : s.with === 'dependents-and-dependencies'
          ? `...${caret}${base}...`
          : base
  return (s.exclude ? '!' : '') + walked
}

/** A task's `define` with `$ROOT` in each value read as the workspace's absolute path `dir`. */
export function rootedDefine(define: Record<string, string>, dir: string): Record<string, string> {
  return Object.fromEntries(Object.entries(define).map(([k, v]) => [k, v.replaceAll('$ROOT', dir)]))
}

/**
 * `ws` with each task's `optionalOutputs` among its `outputs`: for a tool
 * whose outputs are stored when written and never required, that is how
 * it says an output may be left unwritten.
 */
export function optionalAsOutputs(ws: WorkspaceSpec): WorkspaceSpec {
  return {
    ...ws,
    projects: Object.fromEntries(
      Object.entries(ws.projects).map(([name, p]) => [
        name,
        p.tasks === undefined
          ? p
          : {
              ...p,
              tasks: Object.fromEntries(
                Object.entries(p.tasks).map(([t, spec]) => [
                  t,
                  spec.optionalOutputs === undefined
                    ? spec
                    : { ...spec, outputs: [...(spec.outputs ?? []), ...spec.optionalOutputs] },
                ]),
              ),
            },
      ]),
    ),
  }
}
