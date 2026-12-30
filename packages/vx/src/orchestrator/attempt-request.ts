// The request one attempt hands its executor.

import type {
  ExecuteRequest,
  GlobPattern,
  OutputOwnerOf,
  UncoveredRead,
  UnkeyedClaim,
} from '../exec/index.js'
import os from 'node:os'
import path from 'node:path'
import {
  atOrUnder,
  dependencyReads,
  namedOutputFolders,
  namedTaskOutputs,
  sandboxRequestFor,
  toRealPath,
} from '../sandbox/index.js'
import { grantPrefix, normalizeBunGlob, relPosix } from '../util/index.js'
import type { MissRun } from './miss-run.js'
import { serverSpec } from './task-process.js'
import { describeTaskInputs, heldBlobs } from './task-hash.js'
import { hashArgsOf } from './execute-args.js'
import { movedUpstreamOutput, upstreamMade } from './input-recheck.js'
import { namedBeside, upstreamFolders, upstreamRows } from './hit-restore.js'

export async function buildRequest(m: MissRun, local: boolean): Promise<ExecuteRequest> {
  const { args, policy, stream, secrets } = m
  const { node } = args
  const exec = policy.exec
  // A plugin's executor enforces it where it runs the task. Armed before the
  // streams' mask: its start holds the proxy's token, which the task's env
  // carries (`initSandbox`).
  if (policy.sandboxed && local) {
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
  const nestedDirs = (args.outputNestedDirs ?? args.nestedProjectDirs).map((d) =>
    relPosix(node.projectDir, d),
  )
  // An uncached task's too: its command starts from the same bytes. The clean
  // before this attempt laid them all here.
  const starts = local ? undefined : m.guard.starting
  // One whose files stay there is cleaned nothing here: its key's own.
  const from = starts === undefined && !local ? m.inputs.described?.held : starts
  const committed = heldBlobs(args.run.gitFilesCache, from)
  const edited = [...(from?.keys() ?? [])].filter((f) => committed?.has(f) !== true)
  // An input or a dependency's output written since a key was taken: what the
  // command builds is not what the key names, so an executor's own record
  // keeps nothing of it either.
  const unsaved =
    policy.unsaved ||
    (!local && policy.cacheable && movedUpstreamOutput(args) !== undefined) ||
    // An uncached task it depends on ran elsewhere over a file its key lacks.
    (!local &&
      policy.cacheable &&
      args.run.keyedTasks?.declaredUnder(node, [], args.run.workspaceRoot) !== undefined) ||
    (m.inputs.described !== undefined && m.inputs.described.hash !== m.hash) ||
    (m.inputs.inputs?.folded !== undefined &&
      (await args.run.closure?.moved(args, m.inputs.inputs.folded, false)) !== undefined)
  const lookAgain = local ? m.guard.lookAgain : undefined
  const beside = local || !policy.additive ? undefined : namedBeside(args)
  const base: ExecuteRequest = {
    taskId: node.id,
    ...(m.attempt > 1 ? { attempt: m.attempt } : {}),
    ...(!local &&
    (m.attempt < policy.maxAttempts ||
      (m.attempt === 1 && policy.retryCanFollow && args.run.knownFlaky?.(node, m.hash) === true))
      ? { mayRetry: true as const }
      : {}),
    ...(!local && policy.maxAttempts > 1 ? { attempts: policy.maxAttempts } : {}),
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
    ...(lookAgain !== undefined ? { beforeSpawn: lookAgain } : {}),
    ...(policy.timeout !== undefined ? { timeoutMs: policy.timeout } : {}),
    ...(m.inputs.inputs !== undefined ? { inputs: m.inputs.inputs } : {}),
    ...(!local && m.inputs.inputs === undefined && node.config.inputs !== undefined
      ? { describeInputs: async () => (await describeTaskInputs(hashArgsOf(args))).inputs }
      : {}),
    ...(policy.cacheable ? { cacheKey: m.hash } : {}),
    ...(unsaved ? { unsaved: true } : {}),
    ...(committed !== undefined && committed.size > 0 ? { committedOutputs: committed } : {}),
    ...(edited.length > 0 ? { editedOutputs: edited } : {}),
    ...(local ? {} : { onKeptEdit: (file: string) => m.guard.keptEdit(file) }),
    ...(policy.keepOutputs && !policy.additive ? { keepOutputs: true } : {}),
    ...(policy.additive && !local
      ? {
          upstreamHolds: (abs) =>
            upstreamRows(args)?.(abs) === true ||
            upstreamFolders(args).has(abs) ||
            beside?.(abs) === true,
        }
      : {}),
    ...(policy.stability.strategy === 'immutable' ? {} : { rewrites: policy.stability.strategy }),
    ...(policy.remoteOnly ? { remoteOnly: true } : {}),
    ...(node.platform !== undefined ? { platform: node.platform } : {}),
    ...(node.worker !== undefined ? { worker: node.worker } : {}),
    ...(policy.deferred ? { download: 'deferred' as const } : {}),
    ...(args.download === 'trailing' && !local ? { download: 'trailing' as const } : {}),
    // `--force`/`--no-cache` reach a remote executor's private record
    // through this flag: the policy gates only cover vx's OWN cache.
    ...(policy.refresh ? { refresh: true } : {}),
    outputs: {
      files: own(policy.outputs),
      workspaceFiles: own(policy.wsOutputs),
      ...((node.addsToOutputsOf?.length ?? 0) +
        (node.outputsAddedToBy?.length ?? 0) +
        (node.outsideAdders?.length ?? 0) >
      0
        ? { shared: true as const }
        : {}),
      ...(nestedDirs.length > 0 ? { nestedDirs: own(nestedDirs) } : {}),
    },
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
    {
      projectDir: node.projectDir,
      outputs: namedTaskOutputs(node.projectDir, args.run.workspaceRoot, node.config.outputs),
    },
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
    namedOutputFolders(args.run.workspaceRoot, node.config.outputs),
  )
  m.sandbox.made = sb.made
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
  const elsewhere =
    local && process.platform === 'linux'
      ? grantedElsewhere(readable, node, args.run.workspaceRoot)
      : { reads: [], claims: [] }
  const unkeyed = [
    ...sb.unkeyed.map((u) => ({
      path: u.path,
      tasks: readable.filter((d) => d.projectDir === u.dir).map((d) => d.id),
    })),
    ...elsewhere.reads,
  ]
  const uncovered =
    local &&
    process.platform === 'linux' &&
    args.run.keyHolders !== undefined &&
    sb.reached.length > 0
      ? uncoveredIn(
          sb.reached,
          args.run.keyHolders(node, new Set(sb.reached.map((r) => r.dir))),
          node,
          args.run.workspaceRoot,
        )
      : { reads: [], claims: [] }
  const owners = args.run.outputOwners
  let made: ReadonlySet<string> | undefined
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
          dependencyMade: (abs: string) => (made ??= upstreamMade(args)).has(abs),
          ...(unkeyed.length === 0 ? {} : { unkeyedReads: unkeyed }),
          ...(elsewhere.claims.length + uncovered.claims.length === 0
            ? {}
            : { unkeyedClaims: [...elsewhere.claims, ...uncovered.claims] }),
          ...(uncovered.reads.length === 0 ? {} : { uncoveredReads: uncovered.reads }),
        }
      : sb.sandbox
  // An uncached task keys no file list up front: resolved only when the
  // note on a hollow pass asks (the resolution is memoized for its key).
  const inputFiles =
    local && !policy.cacheable && node.config.inputs !== undefined
      ? async () => (await describeTaskInputs(hashArgsOf(args))).inputs.files.map((f) => f.path)
      : undefined
  const committedOutputs = local && policy.sandboxed ? m.guard.committedOutputs : undefined
  return {
    ...base,
    sandbox: {
      ...sandbox,
      ...(inputFiles === undefined ? {} : { inputFiles }),
      ...(committedOutputs === undefined ? {} : { committedOutputs }),
    },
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

/** Globs that may hold files. */
interface Globs {
  readonly files?: readonly string[]
  readonly workspaceFiles?: readonly string[]
}
type Pattern = GlobPattern
/** A glob a key holds, less the `!` entries of its list. */
interface Claim extends Pattern {
  readonly except: readonly Pattern[]
}
interface Reader {
  readonly projectDir: string
  readonly config: { readonly inputs?: Globs }
}
interface Writer extends Reader {
  readonly id: string
  readonly config: {
    readonly exec?: {
      readonly sandbox?: { readonly allow?: { readonly write?: readonly string[] } }
    }
    readonly inputs?: Globs
    readonly outputs?: Globs
  }
}

function claimsOf(globs: Globs | undefined, dir: string, workspaceRoot: string): Claim[] {
  const at = (base: string, list: readonly string[] | undefined): Claim[] => {
    const all = (list ?? []).map((g) => ({ not: g.startsWith('!'), p: patternOf(base, g) }))
    const except = all.filter((g) => g.not).map((g) => g.p)
    return all.filter((g) => !g.not).map((g) => ({ ...g.p, except }))
  }
  return [...at(dir, globs?.files), ...at(workspaceRoot, globs?.workspaceFiles)]
}

function patternOf(base: string, raw: string): Pattern {
  const g = normalizeBunGlob(raw.startsWith('!') ? raw.slice(1) : raw)
  const head = grantPrefix(g)
  // `*.js` has no folder before its wildcard: its head is `.`, its tail all of it.
  const tail = g === head ? '' : head === '.' && !g.startsWith('./') ? g : g.slice(head.length)
  return { head: toRealPath(path.join(base, head)), tail: tail.replace(/^\/+/, '') }
}

/** A glob takes every file under its head: `**\/*.ts` keys no `gen/c.js`. */
const whole = (c: Pattern): boolean => c.tail === '' || c.tail === '**' || c.tail === '**/*'

/**
 * The keyed projects a link or read grant reaches whose files the key holds
 * only in part: their folded tasks' inputs and outputs, and this task's
 * own inputs, are the claims; a read of another file there is noted
 * (`uncoveredReadsNote`). `ui#build` keyed on `src/**` left
 * `ui/package.json` out, and an edit to its `main` replayed the app's
 * build. A project a glob claims whole (the default build's `**`) is
 * left out.
 */
function uncoveredIn(
  reached: ReadonlyArray<{ dir: string; nested: readonly string[] }>,
  tasks: ReadonlyMap<string, readonly Writer[]>,
  reader: Reader,
  workspaceRoot: string,
): { reads: UncoveredRead[]; claims: UnkeyedClaim[] } {
  const own = claimsOf(reader.config.inputs, reader.projectDir, workspaceRoot)
  const reads: UncoveredRead[] = []
  const claims: UnkeyedClaim[] = []
  for (const { dir, nested } of reached) {
    const at = toRealPath(dir)
    const of = tasks.get(dir) ?? []
    const reaches = (c: Pattern) => atOrUnder(at, c.head) || atOrUnder(c.head, at)
    const outputs = of.flatMap((t) => claimsOf(t.config.outputs, t.projectDir, workspaceRoot))
    const near = [
      ...own,
      ...outputs,
      ...of.flatMap((t) => claimsOf(t.config.inputs, t.projectDir, workspaceRoot)),
    ].filter(reaches)
    // `['**', '!dist/**']` beside `dist/**` in outputs holds every file.
    const held = (e: Pattern) =>
      outputs.some((c) => whole(c) && atOrUnder(e.head, c.head) && c.except.length === 0)
    const covers = (c: Claim) =>
      whole(c) && atOrUnder(at, c.head) && c.except.filter(reaches).every(held)
    if (near.some(covers)) continue
    // Only the project's own: a task elsewhere is no place to key its files.
    reads.push({
      path: at,
      tasks: of
        .filter((t) => t.projectDir === dir)
        .map((t) => t.id)
        .sort(),
    })
    for (const c of near) claims.push({ ...c, path: at })
    // A nested project is its own: globs stop there, and its link is walled
    // unless its own key is folded. Its installed packages are the
    // lockfile's (`packages/b/node_modules/lodash/`).
    for (const head of [...nested, path.join(at, 'node_modules')])
      claims.push({ head, tail: '', except: [], path: at })
  }
  return { reads, claims }
}

/**
 * The folders a dependency's write grants reach in the workspace that no
 * key holds and no hit lays: none of its outputs or inputs, nor this
 * task's inputs, claims them whole. A generator writing `../../node_modules/.gen/`,
 * or a `gen/` git keeps no rule for, under `outputs: { files: [] }`: after
 * a branch switch the folder held the other branch's client, and the
 * dependant cached what it built from it. A read of one is noted, as a
 * dependency's ignored files are. A glob that claims part of one
 * (`node_modules/.gen/client/**`, `*.d.ts`) keys only what it matches:
 * the rest of the folder is noted file by file.
 */
function grantedElsewhere(
  readable: readonly Writer[],
  reader: Reader,
  workspaceRoot: string,
): { reads: Array<{ path: string; tasks: string[] }>; claims: UnkeyedClaim[] } {
  const root = toRealPath(workspaceRoot)
  const home = toRealPath(reader.projectDir)
  const keyed = claimsOf(reader.config.inputs, reader.projectDir, workspaceRoot)
  const covered = (at: string, near: readonly Claim[]): boolean =>
    near.some(
      (c) =>
        whole(c) &&
        atOrUnder(at, c.head) &&
        !c.except.some((e) => atOrUnder(at, e.head) || atOrUnder(e.head, at)),
    )
  const claimsOfTask = (d: Writer): Claim[] => [
    ...claimsOf(d.config.outputs, d.projectDir, workspaceRoot),
    ...claimsOf(d.config.inputs, d.projectDir, workspaceRoot),
  ]
  // What a task's own globs hold, nearly every grant, is asked no further.
  const open = new Map<string, Set<string>>()
  for (const d of readable) {
    const writes = d.config.exec?.sandbox?.allow?.write ?? []
    if (writes.length === 0) continue
    let own: Claim[] | undefined
    for (const w of writes) {
      if (outputWhole(d, w)) continue
      const head = grantPrefix(w)
      const at = toRealPath(
        head.startsWith('~')
          ? path.join(os.homedir(), head.slice(1))
          : path.resolve(d.projectDir, head),
      )
      if (at === root || !atOrUnder(at, root) || atOrUnder(home, at)) continue
      if (atOrUnder(toRealPath(d.projectDir), at)) continue
      if (covered(at, (own ??= [...keyed, ...claimsOfTask(d)]))) continue
      const tasks = open.get(at)
      if (tasks === undefined) open.set(at, new Set([d.id]))
      else tasks.add(d.id)
    }
  }
  if (open.size === 0) return { reads: [], claims: [] }
  // Every folded task's globs hold files too: `js`, granted `dist/*.js`,
  // reaches the `dist/types` that `types` declares. Looked up by folder, as
  // each grant asked of each claim is the square of the graph.
  const claims = new Map(
    [...keyed, ...readable.flatMap(claimsOfTask)].map((c) => [JSON.stringify(c), c]),
  )
  const from = new Map<string, Claim[]>()
  const below = new Map([...open.keys()].map((at): [string, Claim[]] => [at, []]))
  for (const c of claims.values()) {
    const same = from.get(c.head)
    if (same === undefined) from.set(c.head, [c])
    else same.push(c)
    for (const dir of foldersAbove(c.head)) below.get(dir)?.push(c)
  }
  const reads: Array<{ path: string; tasks: string[] }> = []
  const noted: UnkeyedClaim[] = []
  for (const [at, tasks] of open) {
    const near = [
      ...[at, ...foldersAbove(at)].flatMap((dir) => from.get(dir) ?? []),
      ...below.get(at)!,
    ]
    if (covered(at, near)) continue
    reads.push({ path: at, tasks: [...tasks] })
    for (const c of near) noted.push({ ...c, path: at })
  }
  return { reads, claims: noted }
}

/**
 * A write grant spelled as one of the task's outputs, a folder claimed whole
 * with no `!` entry: its own, whatever its path resolves to. Nearly every
 * grant is, and each task behind it resolved both.
 */
function outputWhole(d: Writer, grant: string): boolean {
  const files = d.config.outputs?.files ?? []
  if (grant.startsWith('~') || files.some((g) => g.startsWith('!'))) return false
  const dir = grant.replace(/\/(?:\*\*)?$/, '')
  return grantPrefix(grant) === dir && (files.includes(dir) || files.includes(`${dir}/**`))
}

/** The folders above `p`, nearest first. */
function foldersAbove(p: string): string[] {
  const out: string[] = []
  for (let d = p, up = path.dirname(d); up !== d; d = up, up = path.dirname(d)) out.push(up)
  return out
}
