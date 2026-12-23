import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { Cache } from '../cache/index.js'
import type { TaskNode } from '../graph/index.js'
import {
  braceAlternatives,
  isLiteralPattern,
  outputMatcher,
  relPosix,
  staticPrefix,
} from '../util/index.js'
import { outputHeld, outputPath } from './input-recheck.js'
import { type StableKey, topoOrder } from './stable-keys.js'
import { type ComputeHashArgs, describeTaskInputs } from './task-hash.js'

export interface SettleArgs extends Pick<ComputeHashArgs, 'gitFilesCache' | 'hashCache'> {
  localCache: Cache
  keys: readonly StableKey[]
  nodes: ReadonlyMap<string, TaskNode>
  workspaceRoot: string
  nestedDirsByProject: ReadonlyMap<string, string[]>
}

/**
 * The last look a killed run of this workspace never took at what lies under
 * its saves (`cache/unswept.ts`), for the entries this run asks for: one with
 * nothing under it written since that run began is any run's to take, as
 * nothing could have been edited and put back. The others are built again.
 */
export async function settleUnswept(args: SettleArgs): Promise<void> {
  const { localCache, nodes, workspaceRoot } = args
  const left = localCache.unsweptOf(
    workspaceRoot,
    args.keys.map((k) => k.hash),
  )
  if (left.size === 0) return
  const since = Math.min(...left.values())
  const hashOf = new Map(args.keys.map((k) => [k.node.id, k.hash]))
  const under = new Set<string>()
  const stack = args.keys.flatMap((k) => (left.has(k.hash) ? k.node.deps : []))
  while (stack.length > 0) {
    const id = stack.pop()!
    if (under.has(id)) continue
    under.add(id)
    stack.push(...(nodes.get(id)?.deps ?? []))
  }
  const written = new Set<string>()
  await Promise.all(
    [...under].map(async (id) => {
      const node = nodes.get(id)!
      const moved =
        asksCommand(node) ||
        (await inputWrittenSince(args, node, since)) ||
        (await outputMoved(args, node, hashOf.get(id)))
      if (moved) written.add(id)
    }),
  )
  for (const id of topoOrder(nodes))
    if (under.has(id) && nodes.get(id)!.deps.some((d) => written.has(d))) written.add(id)
  localCache.passSwept(
    args.keys
      .filter(
        ({ hash, node }) =>
          left.has(hash) && !asksCommand(node) && !node.deps.some((d) => written.has(d)),
      )
      .map((k) => k.hash),
  )
}

/** Its answer then is not known: only that it is the key's again. */
function asksCommand(node: TaskNode): boolean {
  const inputs = node.config.inputs
  return (inputs?.runtime?.length ?? 0) > 0 || (inputs?.workspaceRuntime?.length ?? 0) > 0
}

async function inputWrittenSince(
  args: SettleArgs,
  node: TaskNode,
  since: number,
): Promise<boolean> {
  if (node.config.inputs === undefined) return false
  const { facts } = await describeTaskInputs({
    node,
    upstream: [],
    workspaceRoot: args.workspaceRoot,
    cache: args.localCache,
    nestedProjectDirs: args.nestedDirsByProject.get(node.projectName) ?? [],
    gitFilesCache: args.gitFilesCache,
    hashCache: args.hashCache,
  })
  // A task of the run wrote those: `outputMoved` answers for them.
  // One matcher a task: a `!` takes back from its own list alone.
  const matchers = [...args.nodes.values()]
    .filter((n) => n.projectName === node.projectName)
    .map((n) => outputMatcher(n.config.outputs?.files ?? []))
  const output = (rel: string): boolean => matchers.some((m) => m(rel))
  if (await folderWrittenSince(args, node, since, output)) return true
  for (const { path, behindCtimes } of facts) {
    if (output(relPosix(node.projectDir, path))) continue
    const st = await lstat(path).catch(() => undefined)
    if (st === undefined || st.ctimeMs >= since) return true
    if (behindCtimes !== undefined)
      for (const at of behindCtimes.values()) if (at >= since) return true
  }
  return false
}

/**
 * A file its globs would have taken, added while that run went and gone again,
 * leaves only its folder's time: a folder there was a change in counts as one.
 */
async function folderWrittenSince(
  args: SettleArgs,
  node: TaskNode,
  since: number,
  output: (rel: string) => boolean,
): Promise<boolean> {
  const { files = [], workspaceFiles = [] } = node.config.inputs ?? {}
  const nested = new Set(args.nestedDirsByProject.get(node.projectName))
  const stack: string[] = []
  for (const [root, globs] of [
    [node.projectDir, files],
    [args.workspaceRoot, workspaceFiles],
  ] as const)
    for (const glob of globs.flatMap(braceAlternatives)) {
      if (glob.startsWith('!')) continue
      const abs = path.join(root, isLiteralPattern(glob) ? glob : staticPrefix(glob))
      const st = await lstat(abs).catch(() => undefined)
      if (st?.isDirectory() === true) stack.push(abs)
      // Not there now: the folder above it knows whether it was.
      else if (st === undefined) stack.push(await nearestFolder(abs))
    }
  const seen = new Set<string>()
  while (stack.length > 0) {
    const dir = stack.pop()!
    if (seen.has(dir) || nested.has(dir)) continue
    seen.add(dir)
    if (output(`${relPosix(node.projectDir, dir)}/x`)) continue
    const st = await lstat(dir).catch(() => undefined)
    if (st === undefined || st.ctimeMs >= since) return true
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => []))
      if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git' && e.name !== '.vx')
        stack.push(path.join(dir, e.name))
  }
  return false
}

async function nearestFolder(abs: string): Promise<string> {
  for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
    const st = await lstat(dir).catch(() => undefined)
    if (st !== undefined || path.dirname(dir) === dir) return dir
  }
}

async function outputMoved(
  args: SettleArgs,
  node: TaskNode,
  hash: string | undefined,
): Promise<boolean> {
  if (hash === undefined) return false
  const rows = args.localCache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
  for (const r of rows) {
    if (r.path.endsWith('/')) continue
    const abs = outputPath(r, node.projectDir, args.workspaceRoot)
    if (!outputHeld(r, abs, await lstat(abs).catch(() => undefined))) return true
  }
  return false
}
