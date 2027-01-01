import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { Cache, LayeredCache } from '../cache/index.js'
import type { TaskNode, TaskOutcome } from '../graph/index.js'
import type { Logger } from '../report/index.js'
import {
  braceAlternatives,
  isLiteralPattern,
  outputMatcher,
  relPosix,
  staticPrefix,
} from '../util/index.js'
import { outputsAdded, outputHeld, outputPath } from './input-recheck.js'
import { outputWallsOf } from './prepare.js'
import { type StableKey, topoOrder } from './stable-keys.js'
import { type ComputeHashArgs, describeTaskInputs, workspaceCleanOf } from './task-hash.js'
import type { RunContext } from './execute-task.js'
import type { FingerprintWatch } from './fingerprint-watch.js'
import type { KeyedTasks, ProbesMoved } from './upstream-inputs.js'

/** The least time from a save to the look at what lies under it: a short run takes the end's alone. */
const SETTLE_AFTER_MS = 1_000
/** A look waits this many times what the last one took: 1 % of a run at most. */
const SETTLE_SHARE = 100
/** Probes are commands: they are asked again this seldom, on a run this long. */
const PROBES_EVERY_MS = 10_000

/**
 * Looks at what lies under a run's saves as it goes, so a run killed at any
 * moment (out of memory, a machine that went off) leaves all but its last
 * builds to the next. Taken at the end alone, a kill left every build named,
 * and the next run built most of them again: it finds no trace of what an
 * edit or a deleted output was then. What passes is uploaded at once: sent at
 * the end, 24 builds of 15 MB held a CI job 9 s past its last task.
 */
export class SaveSettler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private look: Promise<void> | undefined
  private probesAt = performance.now()
  /** When the next look may start: `SETTLE_SHARE` times what the last one took after it, its pauses left out. */
  private nextAt = 0
  private over = false

  constructor(
    private readonly run: RunContext,
    private readonly keyed: KeyedTasks,
    private readonly cache: Cache,
    private readonly outcomeOf: (id: string) => TaskOutcome | undefined,
    private readonly probesMoved: ProbesMoved,
    /** The run's remotes: each holds a save's upload until its look. */
    private readonly remotes?: Pick<LayeredCache, 'isHeld' | 'uploaded'>,
  ) {}

  /** A task ended: its save is looked at soon. */
  saved(): void {
    if (this.over || this.timer !== undefined || this.look !== undefined) return
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        const from = performance.now()
        const { pausedMs } = this.keyed
        this.look = this.settle(from).finally(() => {
          this.look = undefined
          const now = performance.now()
          const took = now - from - (this.keyed.pausedMs - pausedMs)
          this.nextAt = now + took * SETTLE_SHARE
          if (this.keyed.hasSaves) this.saved()
        })
      },
      Math.max(SETTLE_AFTER_MS, this.nextAt - performance.now()),
    )
    this.timer.unref()
  }

  /**
   * The end's look at what `o` was built from, taken now: another machine
   * waits for it. What held is uploaded; what did not is no longer saved, and
   * fails where the run's end would fail it. What is found is said to `log`.
   */
  async judge(
    o: TaskOutcome,
    outcomes: ReadonlyMap<string, TaskOutcome>,
    log: Logger,
  ): Promise<void> {
    const { id } = o.node
    const hash = o.cache?.saved === true ? o.hash : undefined
    if (hash !== undefined) {
      const held = await this.keyed.unmoved(
        this.run,
        (h) => h === hash,
        this.outcomeOf,
        this.probesMoved,
      )
      if (held.includes(hash)) return this.passed(hash)
    }
    const removed = await this.keyed.sweep(this.run, log, this.probesMoved, outcomes, id)
    const moved = this.keyed.failed.get(id)
    if (removed.has(id)) {
      delete o.cache!.saved
      o.cache!.unkeyed = true
    } else if (hash !== undefined) this.passed(hash)
    if (moved !== undefined) Object.assign(o, { status: 'failed', exitCode: 1, inputMoved: moved })
  }

  private passed(hash: string): void {
    this.cache.passSwept([hash])
    this.keyed.settled([hash])
    void this.remotes?.uploaded(hash)
  }

  /** An entry under a run's own key (`HostedRun.keep`): no other run can ask for it, so nothing under it is looked at. */
  kept(hash: string): void {
    this.cache.passSwept([hash])
  }

  /** The graph is done: the end sweep looks at the rest. */
  async stop(): Promise<void> {
    this.over = true
    clearTimeout(this.timer)
    await this.look
  }

  private async settle(from: number): Promise<void> {
    const probes = from - this.probesAt >= PROBES_EVERY_MS
    if (probes) this.probesAt = from
    try {
      const hashes = await this.keyed.unmoved(
        this.run,
        // With local writes off no store has it: its upload is held alone.
        (hash) => this.cache.isUnswept(hash) || this.remotes?.isHeld(hash) === true,
        this.outcomeOf,
        probes ? this.probesMoved : undefined,
      )
      if (hashes.length === 0) return
      this.cache.passSwept(hashes)
      this.keyed.settled(hashes)
      for (const hash of hashes) void this.remotes?.uploaded(hash)
    } catch {
      // A busy index, a folder that cannot be read: the end sweep's to say.
    }
  }
}

export interface SettleArgs extends Pick<ComputeHashArgs, 'gitFilesCache' | 'hashCache'> {
  localCache: Cache
  keys: readonly StableKey[]
  nodes: ReadonlyMap<string, TaskNode>
  workspaceRoot: string
  nestedDirsByProject: ReadonlyMap<string, string[]>
  fingerprintWatch: FingerprintWatch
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
  // A lockfile written since, back to its bytes or not: another install may
  // have lain there while that run built.
  const watch = args.fingerprintWatch.asOf(since)
  if ((await watch.movedExtrasBut(() => false, true)) !== undefined) return
  const hashOf = new Map(args.keys.map((k) => [k.node.id, k.hash]))
  const under = new Set<string>()
  const stack = args.keys.flatMap((k) => (left.has(k.hash) ? k.node.deps : []))
  while (stack.length > 0) {
    const id = stack.pop()!
    if (under.has(id)) continue
    under.add(id)
    stack.push(...(nodes.get(id)?.deps ?? []))
  }
  // One matcher a task: a `!` takes back from its own list alone.
  const outputsOf = new Map<string, ((rel: string) => boolean)[]>()
  for (const n of nodes.values()) {
    const files = n.config.outputs?.files
    if (files === undefined || files.length === 0) continue
    const list = outputsOf.get(n.projectName)
    if (list === undefined) outputsOf.set(n.projectName, [outputMatcher(files)])
    else list.push(outputMatcher(files))
  }
  // And what took a dependency folder's files that a task built since.
  const rebuilt = new Set(
    await watch.movedBuilt(
      args.keys.flatMap(({ hash, node }) => (left.has(hash) || under.has(node.id) ? [node] : [])),
    ),
  )
  const written = new Set(rebuilt)
  await Promise.all(
    [...under].map(async (id) => {
      const node = nodes.get(id)!
      const moved =
        asksCommand(node) ||
        (await inputWrittenSince(args, node, since, outputsOf.get(node.projectName) ?? [])) ||
        (await outputMoved(args, node, hashOf.get(id), since))
      if (moved) written.add(id)
    }),
  )
  for (const id of topoOrder(nodes))
    if (under.has(id) && nodes.get(id)!.deps.some((d) => written.has(d))) written.add(id)
  // Its own files its save looked at; one new in a list tasks share, only the end look sees (`SharedLooks`).
  const added = new Set<string>()
  await Promise.all(
    args.keys.map(async ({ hash, node }) => {
      if (!left.has(hash) || written.has(node.id)) return
      if (node.config.inputs?.workspaceFiles?.every(isLiteralPattern) !== false) return
      const outputs = outputsOf.get(node.projectName) ?? []
      if (await inputWrittenSince(args, node, since, outputs)) added.add(node.id)
    }),
  )
  localCache.passSwept(
    args.keys
      .filter(
        ({ hash, node }) =>
          !added.has(node.id) &&
          left.has(hash) &&
          !rebuilt.has(node.id) &&
          !asksCommand(node) &&
          !node.deps.some((d) => written.has(d)),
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
  /** Its project's: a task of the run wrote those, and `outputMoved` answers for them. */
  outputs: readonly ((rel: string) => boolean)[],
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
  const output = (rel: string): boolean => outputs.some((m) => m(rel))
  if (await folderWrittenSince(args, node, since, output)) return true
  for (const { path } of facts) {
    if (output(relPosix(node.projectDir, path))) continue
    const st = await lstat(path).catch(() => undefined)
    if (st === undefined || st.ctimeMs >= since) return true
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
  since: number,
): Promise<boolean> {
  if (hash === undefined) return false
  const rows = args.localCache.memo.loadOutputFilesBatch([hash]).get(hash) ?? []
  for (const r of rows) {
    if (r.path.endsWith('/')) continue
    const abs = outputPath(r, node.projectDir, args.workspaceRoot)
    if (!outputHeld(r, abs, await lstat(abs).catch(() => undefined), rows)) return true
  }
  const added = outputsAdded(rows, node, {
    root: args.workspaceRoot,
    clean: args.hashCache && workspaceCleanOf(args.hashCache),
    from: since,
    wall: true,
    nested: () => outputWallsOf(args.nestedDirsByProject).get(node.projectName) ?? [],
  })
  return added.next().done !== true
}
