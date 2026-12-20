// The one sandbox runtime of this process: the declared sandbox plugin's
// (`VxPlugin.sandbox`), set as the workspace's plugins load. Every call
// core makes into a sandbox goes through here. With none set no task is
// sandboxed, so a call a run makes regardless answers "nothing sandboxed".

import type { ProjectConfig } from '../config.js'
import { UserError } from '../util/index.js'
import type { SandboxRuntime } from './types.js'

let current: SandboxRuntime | undefined

/** Sets this process's sandbox runtime (undefined: none declared). */
export function setSandboxRuntime(runtime: SandboxRuntime | undefined): void {
  current = runtime
}

/** This process's sandbox runtime, or undefined when no plugin declares one. */
export function sandboxRuntime(): SandboxRuntime | undefined {
  return current
}

// A run with no sandbox plugin drops every task's `exec.sandbox` as it
// loads (`orchestrator/projects.ts`), so only a caller that skipped that
// reaches here with none (a DTE worker's order): that task fails, the run
// goes on.
function needed(): SandboxRuntime {
  if (current === undefined)
    throw new UserError('no sandbox plugin is declared in .vx/workspace.ts')
  return current
}

type Rt = SandboxRuntime

export const SANDBOX_SET_ENV: { has(name: string): boolean } = {
  has: (name) => current?.setEnv.has(name) === true,
}
/** `vx lock`: the sandbox plugin's word on the sandboxed tasks; with none
 *  declared, a task that sets `exec.sandbox` is refused (M, 2026-12-20). */
export function sandboxConfigRefusal(
  projects: Iterable<{ readonly name: string; readonly config: ProjectConfig }>,
): Promise<string | undefined> {
  if (current !== undefined) return current.networkPatternRefusal(projects)
  const boxed: string[] = []
  for (const p of projects)
    for (const [task, t] of Object.entries(p.config.tasks ?? {}))
      if (t.exec?.sandbox !== undefined) boxed.push(`${p.name}#${task}`)
  if (boxed.length === 0) return Promise.resolve(undefined)
  const more = boxed.length > 1 ? ` and ${boxed.length - 1} more` : ''
  return Promise.resolve(
    `${boxed[0]}${more} set exec.sandbox, but no plugin in .vx/workspace.ts runs a sandbox: declare one in plugins, or remove exec.sandbox`,
  )
}
export const probeSandbox: Rt['probeSandbox'] = (opts) => needed().probeSandbox(opts)
export const resetSandbox: Rt['resetSandbox'] = () =>
  current === undefined ? Promise.resolve() : current.resetSandbox()
export const untracedReason: Rt['untracedReason'] = () => needed().untracedReason()
export const tmpUnderDev: Rt['tmpUnderDev'] = () => needed().tmpUnderDev()
export const prepareSandbox: Rt['prepareSandbox'] = (nodes) =>
  current === undefined ? null : current.prepareSandbox(nodes)
export const standAtRoot: Rt['standAtRoot'] = (root) => needed().standAtRoot(root)
export const sandboxRequestFor: Rt['sandboxRequestFor'] = (...a) => needed().sandboxRequestFor(...a)
export const dependencyReads: Rt['dependencyReads'] = (deps, root) =>
  current === undefined
    ? Promise.resolve({ reads: [], reported: [] })
    : current.dependencyReads(deps, root)
export const runSandboxed: Rt['runSandboxed'] = (args) => needed().runSandboxed(args)
export const sweepPlaceholders: Rt['sweepPlaceholders'] = (p) =>
  p.length === 0 ? Promise.resolve([]) : needed().sweepPlaceholders(p)
export const untouchedPlaceholderLine: Rt['untouchedPlaceholderLine'] = (dir, p) =>
  needed().untouchedPlaceholderLine(dir, p)
export const reachedWithheld: Rt['reachedWithheld'] = (withheld, violations) =>
  withheld.length === 0 ? [] : needed().reachedWithheld(withheld, violations)
export const withheldLinkLine: Rt['withheldLinkLine'] = (...a) => needed().withheldLinkLine(...a)
export const keyedOutsideGrants: Rt['keyedOutsideGrants'] = (...a) =>
  needed().keyedOutsideGrants(...a)
export const inputFolders: Rt['inputFolders'] = (...a) => needed().inputFolders(...a)
export const outputsOutsideWrites: Rt['outputsOutsideWrites'] = (...a) =>
  needed().outputsOutsideWrites(...a)
export const sandboxFix: Rt['sandboxFix'] = (...a) => needed().sandboxFix(...a)
export const nestedWritesHint: Rt['nestedWritesHint'] = (...a) => needed().nestedWritesHint(...a)
export const othersOutputsHint: Rt['othersOutputsHint'] = (...a) => needed().othersOutputsHint(...a)
export const rootFileWriteHint: Rt['rootFileWriteHint'] = (...a) => needed().rootFileWriteHint(...a)
