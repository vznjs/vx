// The request one attempt hands its executor.

import type { ExecuteRequest, OutputOwnerOf } from '../exec/index.js'
import os from 'node:os'
import path from 'node:path'
import { atOrUnder, dependencyReads, sandboxRequestFor, toRealPath } from '../sandbox/index.js'
import { grantPrefix, newFilesIgnoredSync } from '../util/index.js'
import type { MissRun } from './miss-run.js'
import { serverSpec } from './task-process.js'
import { describeTaskInputs } from './task-hash.js'
import { hashArgsOf } from './execute-args.js'

export async function buildRequest(m: MissRun, local: boolean): Promise<ExecuteRequest> {
  const { args, policy, stream, secrets } = m
  const { node } = args
  const exec = policy.exec
  // A remote executor enforces it where it runs the task. Armed before the
  // streams' mask: its start holds the proxy's token, which the task's env
  // carries (`initSandbox`).
  if (policy.sandboxed && args.executor.capabilities?.remote !== true) {
    await args.run.armSandbox?.()
    secrets.refresh()
  }
  const { onStdout, onStderr } = stream.open(
    policy.save || args.run.keepRun !== undefined,
    secrets.mask,
  )
  // A plugin executor gets frozen copies of what core goes on reading: the
  // outputs it saves, the config two tasks declared alike share, the run's
  // args. One that emptied its outputs saved an empty artifact a later hit
  // restored; one that set its define ran the next task with it.
  const own = <T extends object>(v: T): T =>
    local ? v : Object.freeze(Array.isArray(v) ? ([...v] as T) : { ...v })
  const base: ExecuteRequest = {
    taskId: node.id,
    ...(m.attempt > 1 ? { attempt: m.attempt } : {}),
    workspaceRoot: args.run.workspaceRoot,
    command: exec.command,
    forwardArgs: own(policy.forwardArgs),
    cwd: node.projectDir,
    env: m.env,
    envDefine: own(exec.env?.define ?? {}),
    // The executor retains nothing: the entry's output is the attempt's
    // stream capture. Both streams are still drained and streamed.
    capture: { stdout: false, stderr: false },
    onStdout,
    onStderr,
    ...(args.run.liveChildren !== undefined ? { liveChildren: args.run.liveChildren } : {}),
    ...(args.run.track !== undefined
      ? {
          onSpawn: (pid: number) => {
            m.load.untrack?.()
            m.load.untrack = args.run.track!(node.id, pid)
          },
        }
      : {}),
    ...(policy.timeout !== undefined ? { timeoutMs: policy.timeout } : {}),
    ...(m.inputs.inputs !== undefined ? { inputs: m.inputs.inputs } : {}),
    ...(policy.cacheable ? { cacheKey: m.hash } : {}),
    ...(policy.unsaved ? { unsaved: true } : {}),
    ...(policy.remoteOnly ? { remoteOnly: true } : {}),
    ...(node.platform !== undefined ? { platform: node.platform } : {}),
    ...(node.worker !== undefined ? { worker: node.worker } : {}),
    ...(policy.deferred ? { download: 'deferred' as const } : {}),
    ...(args.download === 'trailing' && !local ? { download: 'trailing' as const } : {}),
    // `--force`/`--no-cache` reach a remote executor's private record
    // through this flag: the policy gates only cover vx's OWN cache.
    ...(policy.refresh ? { refresh: true } : {}),
    outputs: { files: own(policy.outputs), workspaceFiles: own(policy.wsOutputs) },
    ...(args.terminal === true ? { terminal: true as const } : {}),
    ...(args.servers === undefined
      ? {}
      : {
          servers: args.servers.map((s) => serverSpec(s, args.run.workspaceRoot, args.run.timeout)),
        }),
  }
  // The signal last: it arms a plugin's `exec.timeout`, and the sandbox's
  // arming above is vx's work, not the task's. Armed first, a 60 ms timeout
  // expired before the spawn and failed `echo` as timed out, unrun.
  if (!policy.sandboxed) return { ...base, signal: m.signal.request(local) }
  // An executor that lists them where the task runs is handed the
  // dependencies, not their files: walked here, a dependant waited for each
  // upstream's files to come to this machine before it could be sent.
  const there = !local && args.executor.capabilities?.dependencyOutputs === true
  const readable = args.run.readableDeps?.(node) ?? []
  const deps = there
    ? { reads: [], reported: [] }
    : await dependencyReads(readable, args.run.workspaceRoot)
  const sb = await sandboxRequestFor(
    node,
    exec.sandbox!,
    args.run.workspaceRoot,
    // A task with inputs is held to its key cached or not: a cached
    // dependant folds an uncached one's (outputs are a task's own, M 12-05).
    policy.cacheable || node.config.inputs !== undefined ? args.run.keyedProjects(node) : undefined,
    args.nestedProjectDirs,
    args.run.cacheDir,
    deps.reads,
    deps.reported,
    args.run.nestedDirsOf,
    // Noted only from Linux's trace: elsewhere git is not asked.
    local && process.platform === 'linux' ? args.run.unkeyedIgnoredOf : undefined,
  )
  m.sandbox.placeholders = sb.placeholders
  m.sandbox.withheld = sb.withheld
  m.sandbox.upstreamOutputs = [...deps.reads, ...deps.reported]
  m.sandbox.listedThere = there
  const c = sb.sandbox.config
  m.sandbox.writes = local
    ? [
        ...c.allowWrite,
        ...(c.pendingWrites ?? []),
        ...(c.linkedWrites ?? []).flatMap((l) => [l.link, l.target]),
      ]
    : undefined
  const unkeyed = [
    ...sb.unkeyed.map((u) => ({
      path: u.path,
      tasks: readable.filter((d) => d.projectDir === u.dir).map((d) => d.id),
    })),
    ...(local && process.platform === 'linux'
      ? grantedElsewhere(readable, node.projectDir, args.run.workspaceRoot)
      : []),
  ]
  const owners = args.run.outputOwners
  let ownersOf: Promise<{ root: string; owners: readonly OutputOwnerOf[] }> | undefined
  const sandbox = there
    ? {
        ...sb.sandbox,
        readableDeps: readable.flatMap((d) =>
          d.config.outputs === undefined
            ? []
            : [
                {
                  taskId: d.id,
                  projectDir: d.projectDir,
                  outputs: {
                    files: [...d.config.outputs.files],
                    workspaceFiles: [...(d.config.outputs.workspaceFiles ?? [])],
                  },
                },
              ],
        ),
      }
    : local && owners !== undefined
      ? {
          ...sb.sandbox,
          // Asked before the spawn and again after it: walked once.
          outputOwners: () =>
            (ownersOf ??= owners(node).then((o) => ({ root: args.run.workspaceRoot, owners: o }))),
          ...(unkeyed.length === 0 ? {} : { unkeyedReads: unkeyed }),
        }
      : sb.sandbox
  // An uncached task keys no file list up front: resolved only when the
  // note on a hollow pass asks (the resolution is memoized for its key).
  const inputFiles =
    local && !policy.cacheable && node.config.inputs !== undefined
      ? async () => (await describeTaskInputs(hashArgsOf(args))).inputs.files.map((f) => f.path)
      : undefined
  return {
    ...base,
    sandbox: inputFiles === undefined ? sandbox : { ...sandbox, inputFiles },
    signal: m.signal.request(local),
  }
}

/**
 * The dependencies' outputs as this machine lists them, for a task whose
 * executor listed them where it ran (`dependencyOutputs`): read only once
 * that run refused something, to say which refusals were upstream's.
 */
export async function upstreamOutputsHere(m: MissRun): Promise<string[]> {
  const { args } = m
  try {
    const deps = await dependencyReads(
      args.run.readableDeps?.(args.node) ?? [],
      args.run.workspaceRoot,
    )
    return [...deps.reads, ...deps.reported]
  } catch {
    // quiet: more binds than a command line holds, which the run already said where it ran
    return []
  }
}

/**
 * The folders git ignores that a dependency's write grants reach outside
 * its project, in the workspace (this task's project too: `../api/gen/`),
 * that no `outputs.workspaceFiles` of its claims: a generator writing `../../node_modules/.gen/` under
 * `outputs: { files: [] }`. No hit lays them, so after a branch switch the
 * folder held the other branch's client, and the dependant cached what it
 * built from it. A read of one is noted, as a dependency's ignored files are.
 */
function grantedElsewhere(
  readable: readonly {
    readonly id: string
    readonly projectDir: string
    readonly config: {
      readonly exec?: {
        readonly sandbox?: { readonly allow?: { readonly write?: readonly string[] } }
      }
      readonly outputs?: { readonly workspaceFiles?: readonly string[] }
    }
  }[],
  projectDir: string,
  workspaceRoot: string,
): Array<{ path: string; tasks: string[] }> {
  const root = toRealPath(workspaceRoot)
  const home = toRealPath(projectDir)
  const out = new Map<string, string[]>()
  for (const d of readable) {
    const writes = d.config.exec?.sandbox?.allow?.write ?? []
    if (writes.length === 0) continue
    const own = toRealPath(d.projectDir)
    const declared = (d.config.outputs?.workspaceFiles ?? [])
      .filter((g) => !g.startsWith('!'))
      .map((g) => toRealPath(path.join(workspaceRoot, grantPrefix(g))))
    for (const w of writes) {
      const head = grantPrefix(w)
      const at = toRealPath(
        head.startsWith('~')
          ? path.join(os.homedir(), head.slice(1))
          : path.resolve(d.projectDir, head),
      )
      if (at === root || !atOrUnder(at, root) || atOrUnder(at, own) || atOrUnder(home, at)) continue
      if (declared.some((g) => atOrUnder(at, g) || atOrUnder(g, at))) continue
      // One git keeps is keyed where an input glob covers it: codegen into
      // the reader's tracked `src/generated/`.
      if (!newFilesIgnoredSync(root, path.relative(root, at))) continue
      out.set(at, [...new Set([...(out.get(at) ?? []), d.id])])
    }
  }
  return [...out].map(([p, tasks]) => ({ path: p, tasks }))
}
