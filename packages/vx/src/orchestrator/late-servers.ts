import { isGroupTask, isPassStatus, type TaskNode, type TaskOutcome } from '../graph/index.js'
import type { CacheEntry, CacheLayer } from '../cache/index.js'
import { undeclaredWriteReach } from '../sandbox/index.js'
import { remoteAsker } from './held-servers.js'
import type { ShortCircuit } from './local-shortcircuit.js'
import { restoreTierExclusions } from './local-shortcircuit.js'
import { getContext } from './remote-prefetch.js'
import {
  deriveStableKeys,
  type DeriveStableKeysArgs,
  probesAfterWrites,
  rederiveKeys,
  topoOrder,
} from './stable-keys.js'
import { earlyHashCache, forkHashCache } from './task-hash.js'
import { foldedKey } from './upstream.js'

export interface LateServers {
  /** Each held server → the dependants found cached once the tasks before them ended (`heldServers`). */
  held: Map<string, Promise<readonly string[]>>
  /** Per wait, the tasks above its servers that the remote holds: they wait for no server. */
  promoted: Promise<readonly string[]>[]
  finished(outcome: TaskOutcome): void
}

type KeyArgs = Omit<DeriveStableKeysArgs, 'uncachedKeys' | 'groupKeys' | 'keys'>

interface Ask {
  servers: string[]
  dependants: TaskNode[]
  /** The nodes under the dependants and themselves, in walk order. */
  under: Map<string, TaskNode>
  waitsOn: ReadonlySet<string>
  /** The tasks behind the servers that only a remote may hold: without one of them, a server is needed. */
  remote: ReadonlySet<string>
  /** Held on what the remote may hold of `waitsOn` alone: one it lacks lets the servers go. */
  hoped?: true
}

interface Open extends Ask {
  left: Set<string>
  resolve: (found: readonly string[]) => void
}

/**
 * A server whose every dependant replays, directly or behind unrequested groups
 * and servers, but one behind a task that may write what the dependant is keyed
 * on, or whose command input may read what the server writes: that key is taken
 * only at its turn, and by then the server had started. Such a server is held
 * until the tasks before it ended, and only where the key as it stands already
 * hits: an edited dependant's server starts as early as ever. Where all of them
 * hit, no server runs and none of its writes moves an answer. A task the
 * remote may hold (`remoteAsk`) counts as a hit until it answers.
 */
export async function lateServers(
  args: KeyArgs,
  cache: CacheLayer,
  shortCircuit: Pick<ShortCircuit, 'preProbed' | 'restoreTier' | 'remoteAsk'>,
  remoteOnly: ReadonlySet<string> | undefined,
): Promise<LateServers | undefined> {
  const { restoreTier, remoteAsk } = shortCircuit
  const hoped = new Set([...restoreTier, ...remoteAsk.keys()])
  const asks = await asksThatHit(
    args,
    cache,
    restoreTier,
    (id) => shortCircuit.preProbed.has(id) || remoteAsk.has(id) || remoteOnly?.has(id) === true,
    hoped,
  )
  const held = new Map<string, Promise<readonly string[]>>()
  const open = new Set<Open>()
  for (const ask of asks) {
    const answer = new Promise<readonly string[]>((resolve) => {
      open.add({ ...ask, left: new Set(ask.waitsOn), resolve })
    })
    for (const s of ask.servers) held.set(s, answer)
  }
  if (open.size === 0) return undefined
  const outcomes = new Map<string, TaskOutcome>()
  const answered = new Map<Open, Promise<readonly string[]>>()
  const letGo = new Set<Open>()
  const settle = async (ask: Open): Promise<void> => {
    await answered.get(ask)
    if (letGo.has(ask)) return
    const keys = new Map<string, string>()
    const own = new Set<string>()
    for (const id of ask.under.keys()) {
      const o = outcomes.get(id)
      if (o !== undefined && !isPassStatus(o.status)) return ask.resolve([])
      if (ask.waitsOn.has(id) && o?.hash === undefined) return ask.resolve([])
      if (o?.hash === undefined) own.add(id)
      keys.set(id, (o && foldedKey(o)) ?? '')
    }
    // Asked apart: where one misses, the server starts, and each task's command
    // is asked again after it.
    const hashCache = forkHashCache(args.hashCache)
    const late = probesAfterWrites(ask.under, args.workspaceRoot)
    await rederiveKeys({ ...args, hashCache, probesAfterWrites: late, nodes: ask.under }, keys, own)
    const found = await Promise.all(
      ask.dependants.map((d) =>
        cache.get(keys.get(d.id)!, getContext(d, d.config.exec?.command ?? '', true)),
      ),
    )
    if (found.some((hit) => hit === null)) return ask.resolve([])
    for (const [i, d] of ask.dependants.entries()) {
      shortCircuit.preProbed.set(d.id, { hash: keys.get(d.id)!, hit: found[i]! })
      restoreTier.add(d.id)
    }
    ask.resolve(ask.dependants.map((d) => d.id))
  }
  const settleIfDone = (ask: Open): void => {
    if (ask.left.size > 0) return
    open.delete(ask)
    settle(ask).catch(() => ask.resolve([]))
  }
  const askRemote = remoteAsker(args.nodes, shortCircuit, cache)
  // The servers go as soon as the remote lacks one: what runs needs them.
  const promote = async (ask: Open): Promise<readonly string[]> => {
    const lets = new Set(ask.remote)
    if (ask.hoped) for (const id of ask.waitsOn) if (!restoreTier.has(id)) lets.add(id)
    const hits = new Map<string, CacheEntry>()
    const all = await new Promise<boolean>((resolve) => {
      if (lets.size === 0) resolve(true)
      for (const id of lets)
        void askRemote(id).then((hit) => {
          if (hit === null) return resolve(false)
          hits.set(id, hit)
          if (hits.size === lets.size) resolve(true)
        })
    })
    if (!all) {
      open.delete(ask)
      letGo.add(ask)
      ask.resolve([])
      return []
    }
    for (const id of ask.remote) {
      shortCircuit.preProbed.set(id, { hash: remoteAsk.get(id)!, hit: hits.get(id)! })
      restoreTier.add(id)
    }
    return [...ask.remote]
  }
  for (const ask of open) if (ask.remote.size > 0 || ask.hoped) answered.set(ask, promote(ask))
  for (const ask of open) settleIfDone(ask)
  return {
    held,
    promoted: [...answered.values()],
    finished(o) {
      if (open.size === 0) return
      outcomes.set(o.node.id, o)
      for (const ask of open) if (ask.left.delete(o.node.id)) settleIfDone(ask)
    },
  }
}

/**
 * The dependants a run holds servers for (`lateServers`) as the disk stands: a
 * plan's `not run`.
 */
export async function lateHits(
  args: KeyArgs,
  cache: CacheLayer,
  restoreTier: ReadonlySet<string>,
  answered: (id: string) => boolean,
): Promise<string[]> {
  const asks = await asksThatHit(args, cache, restoreTier, answered)
  return asks.flatMap((ask) => ask.dependants.map((d) => d.id))
}

/** Each set of servers to hold, with dependants that all hit as the disk stands. */
async function asksThatHit(
  args: KeyArgs,
  cache: CacheLayer,
  restoreTier: ReadonlySet<string>,
  /** Whether the task's answer is known, or asked, without this. */
  answered: (id: string) => boolean,
  /** `restoreTier`, and what a remote may hold beside it. */
  hoped: ReadonlySet<string> = restoreTier,
  /** Servers that start whatever is asked. */
  starts: ReadonlySet<string> = new Set(),
): Promise<Ask[]> {
  const { nodes } = args
  const servers = [...nodes.values()].filter(
    (n) => n.config.exec?.persistent !== undefined && !n.requested && n.surfaced !== true,
  )
  if (servers.length === 0) return []
  const lateOf = new Map<string, TaskNode[]>()
  let keptOut: ReturnType<typeof restoreTierExclusions> | undefined
  const idle = new Set(servers.map((s) => s.id).filter((id) => !starts.has(id)))
  for (const n of nodes.values()) {
    for (const d of n.deps)
      if (idle.has(d) || isGroupTask(nodes.get(d)!))
        (lateOf.get(d) ?? lateOf.set(d, []).get(d)!).push(n)
  }
  // One an uncached task needs starts whatever the others' tests answer: held
  // with it, a server beside it was never held.
  for (const { id } of servers) {
    const above = new Set([id])
    for (const a of above)
      for (const d of lateOf.get(a) ?? []) {
        if (d.config.exec?.persistent !== undefined || isGroupTask(d)) above.add(d.id)
        else if (d.config.cache !== true) idle.delete(id)
      }
  }
  const askable = (n: TaskNode): boolean =>
    n.config.cache === true &&
    !answered(n.id) &&
    !(keptOut ??= restoreTierExclusions(nodes, args.workspaceRoot)).has(n.id)
  // Servers of one dependant are held together, or each waits for the other.
  const asks: Ask[] = []
  const seen = new Set<string>()
  for (const { id: first } of servers) {
    if (seen.has(first) || !idle.has(first)) continue
    const group = [first]
    const late = new Map<string, TaskNode>()
    const remote = new Set<string>()
    let holds = true
    for (let i = 0; i < group.length; i++) {
      const s = group[i]!
      if (seen.has(s)) continue
      seen.add(s)
      const above = [...(lateOf.get(s) ?? [])]
      for (let j = 0; j < above.length; j++) {
        const d = above[j]!
        if (hoped.has(d.id)) {
          if (!restoreTier.has(d.id)) remote.add(d.id)
          continue
        }
        if (idle.has(d.id)) {
          if (!group.includes(d.id)) group.push(d.id)
          continue
        }
        if (isGroupTask(d) && !d.requested && d.surfaced !== true) {
          for (const up of lateOf.get(d.id) ?? []) if (!above.includes(up)) above.push(up)
          continue
        }
        if (!askable(d)) holds = false
        late.set(d.id, d)
        for (const other of serversBelow(nodes, d, idle))
          if (!group.includes(other)) group.push(other)
      }
    }
    if (!holds || late.size === 0) continue
    const ask = askOf(nodes, restoreTier, hoped, askable, group, [...late.values()], remote)
    if (ask !== undefined) asks.push(ask)
  }

  const idleAll = new Set(servers.map((s) => s.id))
  const hit: Ask[] = []
  const near = new Set<string>()
  for (const ask of joined(nodes, restoreTier, hoped, askable, asks)) {
    // What fails here is said by the task whose key asks it again.
    const holds = await hitsAsItStands(args, cache, ask, restoreTier, hoped).catch(() => false)
    if (holds !== false) hit.push(holds === 'hoped' ? { ...ask, hoped: true } : ask)
    else {
      // A server beside its own project's dependant starts: held with it, the
      // others were let go too.
      const reached = ask.servers.filter((id) => !writesAway(args, ask, nodes.get(id)!))
      // Where only some have a dependant of their own there, those alone.
      const direct = ask.dependants.flatMap((d) =>
        serversBelow(nodes, d, idleAll).filter((s) => nodes.get(s)!.projectName === d.projectName),
      )
      const beside = reached.filter((id) => direct.includes(id))
      const own = beside.length > 0 ? beside : reached
      if (own.length < ask.servers.length) for (const id of own) near.add(id)
    }
  }
  if (near.size === 0) return hit
  return await asksThatHit(args, cache, restoreTier, answered, hoped, new Set([...starts, ...near]))
}

/** `servers` held for `dependants`, or undefined where a task they are held for waits for one. */
function askOf(
  nodes: ReadonlyMap<string, TaskNode>,
  restoreTier: ReadonlySet<string>,
  hoped: ReadonlySet<string>,
  askable: (n: TaskNode) => boolean,
  servers: string[],
  direct: readonly TaskNode[],
  /** Of the servers' direct dependants, those only a remote may hold. */
  behind: ReadonlySet<string>,
): Ask | undefined {
  const dependants = [...direct]
  const late = new Set(dependants.map((d) => d.id))
  const under = below(nodes, [...late])
  const waitsOn = new Set<string>()
  const remote = new Set(behind)
  const above = new Set(servers)
  for (const n of under.values()) {
    if (n.deps.some((d) => above.has(d))) above.add(n.id)
    if (late.has(n.id) || isGroupTask(n) || n.config.exec?.persistent !== undefined) continue
    // A confirmed hit waits for no server (one demoted lets it go, `demote`),
    // but what is above it starts only once the hit's own servers are settled.
    if (!above.has(n.id) || hoped.has(n.id)) {
      waitsOn.add(n.id)
      if (above.has(n.id) && !restoreTier.has(n.id)) remote.add(n.id)
      continue
    }
    // Held for it, the server would wait for good: a cached task between two
    // dependants is asked with them.
    if (!askable(n)) return undefined
    late.add(n.id)
    dependants.push(n)
  }
  return { servers, dependants, under, waitsOn, remote }
}

/**
 * `asks`, those held for each other's dependants as one: apart, each waited for
 * a task that needs the other's server, and the run never ended.
 */
function joined(
  nodes: ReadonlyMap<string, TaskNode>,
  restoreTier: ReadonlySet<string>,
  hoped: ReadonlySet<string>,
  askable: (n: TaskNode) => boolean,
  asks: readonly Ask[],
): Ask[] {
  if (asks.length < 2) return [...asks]
  const askOfDependant = new Map(asks.flatMap((a) => a.dependants.map((d) => [d.id, a])))
  const waitsFor = new Map(
    asks.map((ask) => {
      const others = new Set([ask])
      for (const a of others)
        for (const id of a.waitsOn) {
          const other = askOfDependant.get(id)
          if (other !== undefined) others.add(other)
        }
      return [ask, others]
    }),
  )
  const out: Ask[] = []
  const done = new Set<Ask>()
  for (const ask of asks) {
    if (done.has(ask)) continue
    const ring = [...waitsFor.get(ask)!].filter((a) => waitsFor.get(a)!.has(ask))
    for (const a of ring) done.add(a)
    const one =
      ring.length === 1
        ? ask
        : askOf(
            nodes,
            restoreTier,
            hoped,
            askable,
            ring.flatMap((a) => a.servers),
            ring.flatMap((a) => a.dependants),
            new Set(ring.flatMap((a) => [...a.remote])),
          )
    if (one !== undefined) out.push(one)
  }
  return out
}

/** The servers of `idle` that `n` waits for, directly or behind groups and one another. */
function serversBelow(
  nodes: ReadonlyMap<string, TaskNode>,
  n: TaskNode,
  idle: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const seen = new Set(n.deps)
  for (const id of seen) {
    const d = nodes.get(id)
    if (d === undefined) continue
    if (idle.has(id)) out.push(id)
    else if (!isGroupTask(d)) continue
    for (const m of d.deps) seen.add(m)
  }
  return out
}

function below(
  nodes: ReadonlyMap<string, TaskNode>,
  roots: readonly string[],
): Map<string, TaskNode> {
  const found = new Map<string, TaskNode>()
  const stack = [...roots]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (found.has(id)) continue
    const n = nodes.get(id)!
    found.set(id, n)
    stack.push(...n.deps)
  }
  return new Map(topoOrder(found).map((id) => [id, found.get(id)!]))
}

/** Whether nothing `server` writes can reach a dependant's project. */
function writesAway(args: KeyArgs, ask: Ask, server: TaskNode): boolean {
  return (
    !ask.dependants.some((d) => d.projectName === server.projectName) &&
    (server.config.outputs?.workspaceFiles?.length ?? 0) === 0 &&
    undeclaredWriteReach(
      server,
      args.workspaceRoot,
      args.nestedDirsByProject.get(server.projectName) ?? [],
    ) !== 'workspace'
  )
}

/**
 * Whether each dependant's key hits as the disk stands, and nothing but the
 * tasks before it can move it: with those ended, a key the server's own writes
 * could reach is still one taken after it started. A server in no dependant's
 * project, writing in its own, reaches none. `'hoped'` where that waits for a
 * remote to have the tasks before it.
 */
async function hitsAsItStands(
  args: KeyArgs,
  cache: CacheLayer,
  ask: Ask,
  restoreTier: ReadonlySet<string>,
  hoped: ReadonlySet<string>,
): Promise<boolean | 'hoped'> {
  // One held for others may run by then: it reaches no key either, but a
  // command a key asks may read what it wrote.
  const asksACommand = ask.dependants.some(
    (d) =>
      (d.config.inputs?.runtime?.length ?? 0) > 0 ||
      (d.config.inputs?.workspaceRuntime?.length ?? 0) > 0,
  )
  const reachesNoKey = (n: TaskNode): boolean =>
    ask.servers.includes(n.id) || (!asksACommand && n.config.exec?.persistent !== undefined)
  const ended = new Map(
    [...ask.under].map(([id, n]) => [
      id,
      ask.waitsOn.has(id) || (reachesNoKey(n) && writesAway(args, ask, n))
        ? { ...n, config: {} }
        : n,
    ]),
  )
  const early = { ...args, hashCache: earlyHashCache(args.hashCache), late: new Set<string>() }
  const settled = new Set(
    (await deriveStableKeys({ ...early, nodes: ended })).map((k) => k.node.id),
  )
  if (!ask.dependants.every((d) => settled.has(d.id))) return false
  // Hits alone before it: a fresh checkout has their files in no place yet, so
  // the key as it stands says nothing, and they take no longer than a restore.
  if ([...ask.waitsOn].every((id) => restoreTier.has(id))) return true
  const other = [...ask.waitsOn].every((id) => hoped.has(id)) ? 'hoped' : false
  const keys = new Map<string, string>()
  await deriveStableKeys({ ...early, nodes: ask.under, keys })
  for (const d of ask.dependants) {
    const key = keys.get(d.id)
    if (key === undefined || (await cache.has(key)) === null) return other
  }
  return true
}
