import path from 'node:path'
import { ESSENTIAL_ENV, ownEnv, withoutWorkspaceBins } from '../util/index.js'

// Build the environment exposed to a task.
//
// Layers, lowest to highest priority:
//   1. Essentials (hard-coded allowlist for shell tooling), less those a
//      `!` in the task's passThrough takes back. PATH always stays.
//   2. passThrough: parent process.env values for the named vars.
//   3. define: explicit name=value pairs from the task config.
//   4. binPaths prepended to PATH (after all the above resolve PATH).

/**
 * The two variables vx sets on every task it spawns, over the layers
 * above: the workspace root the run is in and the `project#task` running.
 * `run()` reads them back so a task that shells out to `vx run` in its OWN
 * workspace is refused before it forks without bound (a different
 * workspace — a fixture, a benchmark — is fine). Not in the allowlist:
 * they come from this run, never from the parent environment.
 */
export const VX_RUN_WORKSPACE_ENV = 'VX_RUN_WORKSPACE'
export const VX_RUN_TASK_ENV = 'VX_RUN_TASK'

export interface BuildEnvOptions {
  passThrough: readonly string[]
  define: Readonly<Record<string, string>>
  /** Whether the task's passThrough takes an essential name back (`!CI`). */
  excluded?: (name: string) => boolean
  source: NodeJS.ProcessEnv
  /**
   * Directories prepended to the child's PATH (highest priority first).
   * Used to expose the project's own `node_modules/.bin` so user commands
   * (`oxlint`, `tsc`, `vitest`, …) resolve without a PM wrapper. Matches
   * vite-task's behavior — explicit per-project bin, no tree walk, so
   * sibling projects' bins stay invisible per the project-isolation rule.
   * One holding `path.delimiter` is left out: PATH cannot name it.
   */
  binPaths?: readonly string[]
  /** When set, the PATH taken from `source` drops each `node_modules/.bin` inside it. */
  workspaceRoot?: string
}

export function buildIsolatedEnv(opts: BuildEnvOptions): NodeJS.ProcessEnv {
  // No prototype: on `{}`, a name `__proto__` hit the setter and reached
  // no task, though the key folded it.
  const out: NodeJS.ProcessEnv = Object.create(null)

  for (const name of ESSENTIAL_ENV) {
    if (name !== 'PATH' && opts.excluded?.(name) === true) continue
    const value = opts.source[name]
    if (value !== undefined) out[name] = value
  }
  for (const name of opts.passThrough) {
    const value = ownEnv(opts.source, name)
    if (value !== undefined) out[name] = value
  }
  if (opts.workspaceRoot !== undefined && out['PATH'] !== undefined) {
    out['PATH'] = withoutWorkspaceBins(out['PATH'], opts.workspaceRoot)
  }
  for (const [name, value] of Object.entries(opts.define)) {
    out[name] = value
  }
  // A task's output is a pipe, so a tool asks no TTY and prints plain. vx
  // forces colour, as Nx and Turbo do, and strips it where its own output
  // is plain (`plainOutput`), so the cache holds one form for every
  // machine. Any FORCE_COLOR the task already sees, or a NO_COLOR, wins.
  if (out['FORCE_COLOR'] === undefined && !out['NO_COLOR']) out['FORCE_COLOR'] = '1'

  // A directory holding the delimiter cannot be named in PATH: split, it
  // became two entries naming nothing, the second RELATIVE, so resolved
  // against the task's cwd. The 127 verdict says why it is missing.
  const bins = opts.binPaths?.filter((dir) => !dir.includes(path.delimiter)) ?? []
  if (bins.length > 0) {
    const prefix = bins.join(path.delimiter)
    out['PATH'] = out['PATH'] ? `${prefix}${path.delimiter}${out['PATH']}` : prefix
  }

  return out
}
