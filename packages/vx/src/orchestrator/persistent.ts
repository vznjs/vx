// End-of-run disposition of persistent children (dev servers, watchers).
// `executeTask` spawns them and returns at "ready" without awaiting exit;
// ownership moves to the run's registry, and this is the one place that
// decides which of them outlive the graph and how the rest go down.

import { type FailedOutcome, isGroupTask, type TaskNode, type TaskOutcome } from '../graph/index.js'
import { killGraceMs, statOrAbsent } from '../util/index.js'
import {
  holdGroups,
  killTree,
  serverExited,
  signalExitCode,
  type TaskExecutor,
  untilGroupsGone,
} from '../exec/index.js'
import type { HeldPersistent, HeldServer } from './options.js'
import { terminateChildren } from './signals.js'

type Child = ReturnType<typeof Bun.spawn>

/**
 * Grace after SIGTERMing the dependency-only persistent tasks before
 * force-killing any that trap or ignore it — so a wedged mock server can't
 * hang a normal run at completion. Well-behaved servers exit far under
 * this, so the happy path never waits it out.
 */
const PERSISTENT_SHUTDOWN_GRACE_MS = 2000

export interface KeepAlive {
  nodes: TaskNode[]
  children: Child[]
}

/**
 * A persistent task the user REQUESTED (or one surfaced for display) is the
 * run's whole purpose — it is left running and blocked on at the very end,
 * after the summary. So is every persistent task a requested group stands for,
 * and every one a kept one depends on, directly or through groups: `vx run dev
 * --filter app` stopped the api#dev its app#dev was started against. A
 * one-shot's persistent deps are not kept on its account; it has finished with
 * them. Only in the real CLI foreground: a custom logger or `handleSignals:
 * false` (watch mode, embedders) expects `run()` to return, not to sit on a
 * server.
 */
export function selectKeepAlive(
  registry: ReadonlyMap<string, Child>,
  nodes: ReadonlyMap<string, TaskNode>,
  foreground: boolean,
): KeepAlive {
  const out: KeepAlive = { nodes: [], children: [] }
  if (!foreground || registry.size === 0) return out
  const reached = keptServers(nodes, (id) => registry.has(id))
  for (const [id, child] of registry) {
    if (!reached.has(id)) continue
    out.nodes.push(nodes.get(id)!)
    out.children.push(child)
  }
  return out
}

/** Whether the run asks for a server it would keep up in the foreground. */
export function asksForServer(nodes: ReadonlyMap<string, TaskNode>): boolean {
  const isServer = (id: string): boolean => nodes.get(id)?.config.exec?.persistent !== undefined
  return [...keptServers(nodes, isServer)].some(isServer)
}

/** The servers and groups `selectKeepAlive` keeps in the foreground: the requested ones and what they stand on. */
function keptServers(
  nodes: ReadonlyMap<string, TaskNode>,
  isServer: (id: string) => boolean,
): Set<string> {
  // A requested GROUP is a requested server's stand-in: `vx run app#dev` over
  // `dev: { dependsOn: ['^dev'] }` started every server and exited 0 at the end
  // of the graph, stopping them all.
  const stack: string[] = []
  for (const [id, n] of nodes) {
    if (!n.requested && n.surfaced !== true) continue
    if (isServer(id) || isGroupTask(n)) stack.push(id)
  }
  const reached = new Set<string>()
  while (stack.length > 0) {
    const id = stack.pop()!
    if (reached.has(id)) continue
    reached.add(id)
    for (const dep of nodes.get(id)?.deps ?? []) {
      const d = nodes.get(dep)
      if (d !== undefined && (isServer(dep) || isGroupTask(d))) stack.push(dep)
    }
  }
  return reached
}

/**
 * The servers a hold keeps only while their key is unchanged: those no
 * requested task stands on as `selectKeepAlive` reads it. A requested dev
 * server reloads itself, and is replaced only on a config edit; e2e
 * against an api kept over an edit to its source tested the old api.
 */
export function keyedServers(nodes: ReadonlyMap<string, TaskNode>): ReadonlySet<string> {
  const isServer = (id: string): boolean => nodes.get(id)!.config.exec?.persistent !== undefined
  const kept = keptServers(nodes, isServer)
  const out = new Set<string>()
  for (const id of nodes.keys()) if (isServer(id) && !kept.has(id)) out.add(id)
  return out
}

/** No input file: no key sees an edit to what it serves, so no hold may keep it. */
export function keyBlind(node: TaskNode): boolean {
  const inputs = node.config.inputs
  return (inputs?.files?.length ?? 0) + (inputs?.workspaceFiles?.length ?? 0) === 0
}

const NONE: string[] = []

function someNode(nodes: ReadonlyMap<string, TaskNode>, is: (n: TaskNode) => boolean): boolean {
  for (const n of nodes.values()) if (is(n)) return true
  return false
}

/**
 * The servers no task left needs, as tasks finish: a dependency-only
 * server stops once every task that uses it, directly or through groups,
 * has finished, not at the end of the graph. A server that uses another
 * finishes only when it is stopped itself. `finished(id)` answers the
 * servers to stop now; a server kept in the foreground never is.
 */
export function unneededServers(
  nodes: ReadonlyMap<string, TaskNode>,
  foreground: boolean,
): (id: string) => string[] {
  const isServer = (n: TaskNode): boolean => n.config.exec?.persistent !== undefined
  // No server, nothing to stop: a dependents map of the whole graph was ~7 ms
  // of a 9,603-task warm run.
  if (!someNode(nodes, isServer)) return () => NONE
  const kept = foreground ? keptServers(nodes, (id) => isServer(nodes.get(id)!)) : new Set<string>()
  const dependents = new Map<string, string[]>()
  for (const [id, n] of nodes)
    for (const d of n.deps) {
      const list = dependents.get(d)
      if (list === undefined) dependents.set(d, [id])
      else list.push(id)
    }
  // Each server's users: its dependents, a group read through to its own.
  const users = new Map<string, Set<string>>()
  const usedBy = new Map<string, string[]>()
  for (const [id, n] of nodes) {
    if (!isServer(n) || kept.has(id)) continue
    const set = new Set<string>()
    const stack = [...(dependents.get(id) ?? [])]
    const seen = new Set<string>()
    while (stack.length > 0) {
      const d = stack.pop()!
      if (seen.has(d)) continue
      seen.add(d)
      if (isGroupTask(nodes.get(d)!)) stack.push(...(dependents.get(d) ?? []))
      else set.add(d)
    }
    if (set.size === 0) continue
    users.set(id, set)
    for (const u of set) {
      const list = usedBy.get(u)
      if (list === undefined) usedBy.set(u, [id])
      else list.push(id)
    }
  }
  const done = (id: string, out: string[]): void => {
    for (const s of usedBy.get(id) ?? []) {
      const left = users.get(s)
      if (left === undefined || !left.delete(id) || left.size > 0) continue
      users.delete(s)
      out.push(s)
      done(s, out)
    }
  }
  return (id) => {
    if (usedBy.size === 0) return []
    const n = nodes.get(id)
    // A server finishes when it is ready, still serving its users.
    if (n === undefined || isServer(n)) return []
    const out: string[] = []
    done(id, out)
    return out
  }
}

/**
 * The servers that use each server, directly or through groups. A server
 * stops only once these have: one may still talk to it while it shuts
 * down (a flush to its database), and both stopped at once took the
 * database away under that handler.
 */
export function serverUsers(
  nodes: ReadonlyMap<string, TaskNode>,
): ReadonlyMap<string, readonly string[]> {
  const isServer = (n: TaskNode | undefined): boolean => n?.config.exec?.persistent !== undefined
  const users = new Map<string, string[]>()
  for (const [id, n] of nodes) {
    if (!isServer(n)) continue
    const stack = [...n.deps]
    const seen = new Set<string>()
    while (stack.length > 0) {
      const d = stack.pop()!
      if (seen.has(d)) continue
      seen.add(d)
      const dn = nodes.get(d)
      if (dn !== undefined && isGroupTask(dn)) stack.push(...dn.deps)
      else if (isServer(dn)) {
        const list = users.get(d)
        if (list === undefined) users.set(d, [id])
        else list.push(id)
      }
    }
  }
  return users
}

/** The dependency-only servers a run stops as their last users finish. */
export interface ServerRelease {
  /** `id` finished: stop each server it was the last user of. */
  release(id: string): void
  /** The servers it stopped: their exit is no crash. */
  readonly released: ReadonlySet<string>
  /** Their stops, awaited before the run disposes the rest. */
  readonly stopping: readonly Promise<void>[]
}

/**
 * Stop each server once no task left needs it (`unneededServers`), after the
 * servers using it (`serverUsers`), which the same release reached first.
 * Under a `hold` nothing stops: the next cycle may reuse it.
 */
export function serverRelease(args: {
  nodes: ReadonlyMap<string, TaskNode>
  hold: boolean
  foreground: boolean
  executors: readonly TaskExecutor[]
  registry: Map<string, Child>
  stopped: () => boolean
}): ServerRelease {
  const released = new Set<string>()
  const stopping: Promise<void>[] = []
  if (args.hold) return { release: () => {}, released, stopping }
  const { registry } = args
  const unneeded = unneededServers(args.nodes, args.foreground)
  const usersOf = serverUsers(args.nodes)
  const serving = args.executors.filter(
    (e) => e.capabilities?.servers === true && e.distribution?.unneeded !== undefined,
  )
  const stops = new Map<string, Promise<void>>()
  const release = (id: string): void => {
    if (args.stopped()) return
    for (const s of unneeded(id)) {
      // Copies an executor started beside the dependants it ran.
      for (const e of serving)
        try {
          e.distribution!.unneeded!(s)
        } catch {
          // Its copies stop at its teardown, as before.
        }
      const child = registry.get(s)
      // One that died on its own stays: the end of the graph reports it.
      if (child === undefined || hasEnded(child)) continue
      released.add(s)
      registry.delete(s)
      const users: Promise<void>[] = []
      for (const u of usersOf.get(s) ?? []) {
        const p = stops.get(u)
        if (p !== undefined) users.push(p)
      }
      const p =
        users.length === 0
          ? stopServer(child)
          : Promise.allSettled(users).then(() => stopServer(child))
      stops.set(s, p)
      stopping.push(p)
    }
  }
  return { release, released, stopping }
}

/** Stop one server as `shutdownPersistent` stops the rest: SIGTERM, then SIGKILL past the grace. */
export async function stopServer(
  child: Child,
  graceMs: number = killGraceMs(PERSISTENT_SHUTDOWN_GRACE_MS),
): Promise<void> {
  if (hasEnded(child)) return
  const letGo = holdGroups([child])
  try {
    killTree(child, 'SIGTERM')
    for (const c of await untilGroupsGone([child], graceMs)) killTree(c, 'SIGKILL')
    await child.exited
  } finally {
    letGo()
  }
}

/**
 * SIGTERM every persistent child not kept alive and wait for them, bounded:
 * SIGTERM gives well-behaved servers (vite, next, esbuild --watch) a moment to
 * clean up; past the grace every group with a member left is SIGKILLed, so the
 * run's normal completion cannot hang on one that traps the signal. The GROUP,
 * not the leader: a `server & wait` shell dies on the SIGTERM while a server
 * that ignores it lives on, holding the task's pipe, and vx printed its summary
 * and never exited (nx#8286 reproduced on vx).
 */
export async function shutdownPersistent(
  registry: ReadonlyMap<string, Child>,
  keepAlive: readonly Child[],
  graceMs: number = killGraceMs(PERSISTENT_SHUTDOWN_GRACE_MS),
  usersOf: ReadonlyMap<string, readonly string[]> = new Map(),
): Promise<CrashedPersistent[]> {
  const kept = new Set(keepAlive)
  const crashed: CrashedPersistent[] = []
  for (const [id, child] of registry) {
    if (kept.has(child) || !hasEnded(child) || child.exitCode === 0) continue
    crashed.push({ id, code: child.exitCode ?? child.signalCode ?? 'unknown' })
  }
  const dying = [...registry].filter(([, c]) => !kept.has(c))
  if (dying.length === 0) return crashed
  const letGo = holdGroups(dying.map(([, c]) => c))
  // Each after the servers using it (`serverUsers`); the rest at once.
  const stops = new Map<string, Promise<void>>()
  const stop = (id: string, child: Child): Promise<void> => {
    const known = stops.get(id)
    if (known !== undefined) return known
    const users: Promise<void>[] = []
    for (const u of usersOf.get(id) ?? []) {
      const c = registry.get(u)
      if (c !== undefined && !kept.has(c)) users.push(stop(u, c))
    }
    const own = async (): Promise<void> => {
      killTree(child, 'SIGTERM')
      for (const c of await untilGroupsGone([child], graceMs)) killTree(c, 'SIGKILL')
      await child.exited
    }
    const p = users.length === 0 ? own() : Promise.allSettled(users).then(own)
    stops.set(id, p)
    return p
  }
  try {
    await Promise.allSettled(dying.map(([id, c]) => stop(id, c)))
  } finally {
    letGo()
  }
  return crashed
}

/**
 * A dependency-only persistent task that ended on its own, not by the stop
 * at the end of the graph, and not cleanly. Its dependants may still have
 * passed; the run fails, as a requested server's crash does.
 */
export interface CrashedPersistent {
  id: string
  /** The exit code, or the signal that killed it. */
  code: number | string
}

const exitSlots = new WeakMap<Child, Map<string, (code: number) => void>>()

/**
 * Runs `fn` when `child` exits, replacing what an earlier call put in the
 * same `slot`. A held server outlives the runs that keep it, and each
 * `.then` on its `exited` closed over that run until the server exited:
 * `vx watch dev` grew by its whole run graph every cycle (90 MB of RSS
 * over 460 saves). A later run's listener supersedes the earlier one's,
 * which by then has nothing left to say.
 */
export function onServerExit(child: Child, slot: string, fn: (code: number) => void): void {
  let slots = exitSlots.get(child)
  if (slots === undefined) {
    const own = new Map<string, (code: number) => void>()
    exitSlots.set(child, own)
    slots = own
    void serverExited(child).then((code) => {
      for (const f of own.values()) f(code)
    })
  }
  slots.set(slot, fn)
}

const exitNotes = new WeakMap<Child, (code: number) => string[]>()

/**
 * What a ready server's own failing exit needs said beside its code: the
 * shell verdict one dead before ready gets
 * (persistent-task.ts `exitNotes`). Each place that names the exit
 * asks `takeExitNotes`; the first one says them.
 */
export function explainServerExit(child: Child, notes: (code: number) => string[]): void {
  exitNotes.set(child, notes)
}

/** The notes for a server's exit, once: a crash named twice explains itself once. */
export function takeExitNotes(child: Child | undefined, code: number): string[] {
  const notes = child === undefined ? undefined : exitNotes.get(child)
  if (notes === undefined) return []
  exitNotes.delete(child!)
  return notes(code)
}

/** The child has exited or been killed; Bun sets these once it reaps it. */
export function hasEnded(child: Child): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** A server's identity across watch cycles: its resolved config and the args forwarded to it. */
function serverConfig(node: TaskNode, forwardArgs: readonly string[] | undefined): string {
  return JSON.stringify([node.config, forwardArgs ?? []])
}

/** The folder a server was first held in: a checkout that moves or remakes it leaves the server in a deleted one. */
const heldDirs = new WeakMap<Child, string>()

function dirIdentity(node: TaskNode): string {
  const st = statOrAbsent(node.projectDir)
  return `${node.projectDir}\0${st?.dev}\0${st?.ino}`
}

/**
 * Split an earlier run's held servers into the ones this graph may keep
 * (still up, a node of this graph, same config) and the ones it stops. A
 * stopped one is handed over now, so the earlier run names no exit; a kept
 * one only when its task is reached, and one never reached (a dependency
 * failed) is the earlier run's to stop.
 */
export function takeHeldServers(
  held: ReadonlyMap<string, HeldServer> | undefined,
  nodes: ReadonlyMap<string, TaskNode>,
  forwardArgs: readonly string[] | undefined,
): { kept: Map<string, HeldServer>; stale: Child[] } {
  const kept = new Map<string, HeldServer>()
  const stale: Child[] = []
  for (const [id, server] of held ?? []) {
    if (hasEnded(server.child)) {
      forgetServer(server.child)
      continue
    }
    const node = nodes.get(id)
    if (
      node?.config.exec?.persistent !== undefined &&
      serverConfig(node, forwardArgs) === server.config &&
      heldDirs.get(server.child) === dirIdentity(node)
    )
      kept.set(id, server)
    else {
      server.handOver()
      stale.push(server.child)
    }
  }
  return { kept, stale }
}

/**
 * The kept server whose exit ends a foreground session, and its code. A server
 * that exits 0 is a daemon that forked and returned (schema.md), not the end of
 * the session: a `db: 'docker compose up -d'` beside `app#dev` stopped the dev
 * server right after the summary. It ends the wait only as the last one asked
 * for: those kept because it stands on them do not outlive it.
 */
export function sessionEnd(keepAlive: KeepAlive): Promise<{ code: number; i: number }> {
  return new Promise((resolve) => {
    const asked = keepAlive.nodes.map((n) => n.requested || n.surfaced === true)
    const counts = (i: number): boolean => asked[i]! || !asked.includes(true)
    let left = asked.filter((_, i) => counts(i)).length
    keepAlive.children.forEach((c, i) => {
      void serverExited(c).then((code) => {
        if (counts(i)) left--
        if (code !== 0 || left === 0) resolve({ code, i })
      })
    })
  })
}

export interface HoldArgs {
  forwardArgs: readonly string[] | undefined
  /** A keyed server's key (`keyedServers`); undefined for the rest. */
  keyOf: (id: string) => string | undefined
  /** Where a held server's output, and the notice of its death, go. */
  outOf: (id: string) => HeldServer['out']
  /** Those with `HeldServer.spared`. */
  spared: ReadonlySet<Child>
  /** The run's own stop signalled its servers: a stop landing after it chose to hold them. */
  stopped: () => boolean
}

/** The kept servers handed to the caller (`RunOptions.hold`) instead of waited on. */
export function holdServers(keepAlive: KeepAlive, args: HoldArgs): HeldPersistent {
  const held = keepAlive.children
  // A held server that dies on its own is said, as the foreground's
  // keep-alive says it: `vx watch` sat on "watching" over a dead dev
  // server. The holder's own stop() is not such a death.
  const state = { stopping: false }
  // Taken by a later run (`RunHandoff.keep`): kept or stopped there.
  const handed = new Set<Child>()
  return {
    ids: keepAlive.nodes.map((n) => n.id),
    servers: heldServerMap(keepAlive, args, state, handed),
    stop: (signal) => {
      state.stopping = true
      return terminateChildren(() => held.filter((c) => !handed.has(c)), signal)
    },
  }
}

/**
 * Apart from `holdServers`, and in a loop, so that no closure the
 * hand-back keeps sees `args`: its `outOf` reads the run that held it,
 * which the next cycle's run keeps through this hand-back
 * (`RunHandoff.keep`).
 */
function heldServerMap(
  keepAlive: KeepAlive,
  args: HoldArgs,
  state: { stopping: boolean },
  handed: Set<Child>,
): Map<string, HeldServer> {
  const servers = new Map<string, HeldServer>()
  for (let i = 0; i < keepAlive.nodes.length; i++) {
    const n = keepAlive.nodes[i]!
    const child = keepAlive.children[i]!
    const out = args.outOf(n.id)
    const key = args.keyOf(n.id)
    if (!heldDirs.has(child)) heldDirs.set(child, dirIdentity(n))
    servers.set(n.id, {
      child,
      config: serverConfig(n, args.forwardArgs),
      ...(key === undefined ? {} : { key }),
      out,
      ...(args.spared.has(child) ? { spared: true as const } : {}),
      handOver: () => void handed.add(child),
    })
    // One that died during the graph was said then.
    if (!hasEnded(child)) sayHeldExit(child, n.id, out, state, handed, args.stopped)
  }
  return servers
}

/**
 * A held server's own death, said where its output goes: a later run
 * that keeps it owns the terminal from its start, and this run's renderer
 * wrote over its rows.
 */
function sayHeldExit(
  child: Child,
  id: string,
  out: HeldServer['out'],
  state: { stopping: boolean },
  handed: ReadonlySet<Child>,
  stopped: () => boolean,
): void {
  onServerExit(child, 'held', (code) => {
    if (!state.stopping && !stopped() && !handed.has(child) && code !== 0)
      for (const line of [`vx: ${id} exited with code ${code}`, ...takeExitNotes(child, code)])
        out.bus.emit({ kind: 'run:status', line, warn: true })
  })
}

/**
 * A server that died on its own before the stop failed, whatever its outcome
 * said when it became ready: the footer counted it a success over the run's red
 * exit. Its code is its own, or the shell's report of the signal that took it.
 * In place: the renderer holds this outcome (events carry live refs) and closes
 * the server's output block from it at runEnd, where a copy left it reading
 * `running` under its exit line.
 */
export function failServer(
  outcomes: ReadonlyMap<string, TaskOutcome>,
  id: string,
  code: number | string,
  child?: Child,
): void {
  const o = outcomes.get(id)
  if (o === undefined) return
  o.status = 'failed'
  // One kept from an earlier cycle has a run to tell of now.
  delete o.cache?.kept
  o.exitCode = typeof code === 'number' ? code : signalExitCode(code)
  // Its outcome was timed to ready: a server up 1.5 s read 17ms in the
  // footer and `vx last`. It ran until it died.
  const lived = child === undefined ? undefined : liveTimes.get(child)
  if (lived !== undefined) {
    o.durationMs = lived.liveMs()
    // Its span as well: `vx last`'s end and the profile's bar stopped at ready.
    const start = o.timing?.startNs
    if (start !== undefined)
      o.timing = { ...o.timing, endNs: start + BigInt(o.durationMs) * 1_000_000n }
  }
  // What it wrote, as a failed one-shot task keeps it for `vx last --log`.
  if (lived !== undefined) o.failedOutput ??= lived.output()
}

export interface Boot {
  ready: Promise<void>
  /** Says once, through `warn`, that readiness is slow, unless `stopped` by then. */
  notice(warn: (line: string) => void, stopped: () => boolean): void
  /** What `ready`'s rejection makes of the task, once its reason is printed under its output. */
  failed(err: unknown): Promise<NotReady>
}

export type NotReady = Pick<FailedOutcome, 'exitCode' | 'notReady' | 'failedOutput'>

/**
 * The servers spawned and not yet ready, with the wait for it: a stop that
 * lets them start on (`CYCLE_KEEP_STARTING`) hands them to the next run as a
 * ready one is handed, and that run waits on the same promise.
 */
export const starting = new WeakMap<Child, Boot>()

/** The ones a later run waits on: its task says why one never got ready, so no exit line does. */
export const awaited = new WeakSet<Child>()

/**
 * The interactive tasks that ran before an interactive server took the
 * terminal, by their outcome then. While the server holds it, a later run asks
 * none of them again: both would read the same keys.
 */
export const askedBefore = new WeakMap<Child, ReadonlyMap<string, TaskOutcome>>()

interface Lived {
  liveMs: () => number
  output: () => string
  /** The output while it still runs: what a mask holds back stays held. */
  soFar: () => string
}

const liveTimes = new WeakMap<Child, Lived>()

/**
 * How to time `child` if it dies on its own: from its spawn to its exit
 * (`PersistentSpawn.liveMs`), and what it wrote by then (`failedOutput`).
 */
export function timeServer(child: Child, lived: Lived): void {
  liveTimes.set(child, lived)
}

/**
 * Drops what an ended server holds of the run that started it: the run that
 * took it over holds the child, so each `vx watch` cycle that restarts a
 * server kept every run before it.
 */
export function forgetServer(child: Child): void {
  exitSlots.delete(child)
  exitNotes.delete(child)
  liveTimes.delete(child)
}

export function livedOf(child: Child): Lived | undefined {
  return liveTimes.get(child)
}

function holdAll(
  registry: ReadonlyMap<string, Child>,
  nodes: ReadonlyMap<string, TaskNode>,
  keyed: ReadonlySet<string>,
  outcomes: ReadonlyMap<string, TaskOutcome>,
  spared: ReadonlySet<Child>,
): KeepAlive {
  const out: KeepAlive = { nodes: [], children: [] }
  for (const [id, child] of registry) {
    const node = nodes.get(id)!
    // Started on files its key does not describe: the next cycle's key may be the same.
    if (keyed.has(id)) {
      if (keyBlind(node) && !spared.has(child)) continue
      if (outcomes.get(id)?.cache?.unkeyed === true) continue
    }
    out.nodes.push(node)
    out.children.push(child)
  }
  return out
}

/**
 * The end of the graph for its servers: which stay up (`selectKeepAlive`, or
 * every one under a hold), the bounded shutdown of the rest, and each one that
 * died on its own failed. A failure elsewhere keeps them too: it skips only
 * its dependants, and a server is none (`vx run dev` stopped app#dev when an
 * unrelated lib#dev failed; Nx keeps it). The run still exits 1 when the
 * session ends (a Ctrl-C dies of its signal, as always); `--fail-fast` stops
 * them all at the first failure. A kept server that has already died fails; the keep-alive wait
 * names it.
 */
export async function disposeServers(args: {
  registry: ReadonlyMap<string, Child>
  nodes: ReadonlyMap<string, TaskNode>
  outcomes: ReadonlyMap<string, TaskOutcome>
  /** Keep the requested servers up: the CLI foreground, or a hold (which keeps them all). */
  keep: boolean
  hold: boolean
  /** Under a hold, those still starting when an edit that cannot reach them ended the cycle (`CYCLE_KEEP_STARTING`): kept, though no key judges one. */
  spared: ReadonlySet<Child>
  /** Under a hold, `keyedServers`: one of them with no input file is not kept (`keyBlind`). */
  keyed: ReadonlySet<string>
  /** The servers that had ended when a stop landed; undefined without a stop. */
  endedBeforeStop: ReadonlySet<Child> | undefined
}): Promise<{ keepAlive: KeepAlive; crashed: CrashedPersistent[] }> {
  const { registry, outcomes, endedBeforeStop } = args
  // No server ran: nothing to keep, stop or fail.
  if (registry.size === 0) return { keepAlive: { nodes: [], children: [] }, crashed: [] }
  // One turn of the event loop first, so Bun reaps what has already died:
  // `exitCode` stays null until it does. A server dead at once, with
  // nothing between its spawn and here to yield, was judged still up: the
  // footer counted it a success, pinned it `running`, and a teardown read
  // the run ok over vx's exit 1.
  if (registry.size > 0) await new Promise((resolve) => setTimeout(resolve, 0))
  // A hold keeps a dependency-only server too, for its next cycle to keep
  // while its key is unchanged: `vx watch e2e` over its db and api booted
  // the stack again every edit.
  const keepAlive = args.hold
    ? holdAll(registry, args.nodes, args.keyed, outcomes, args.spared)
    : selectKeepAlive(registry, args.nodes, args.keep)
  const crashed = (
    await shutdownPersistent(registry, keepAlive.children, undefined, serverUsers(args.nodes))
  ).filter((c) => endedBeforeStop?.has(registry.get(c.id)!) ?? true)
  for (const c of crashed) failServer(outcomes, c.id, c.code, registry.get(c.id))
  keepAlive.nodes.forEach((n, i) => {
    const child = keepAlive.children[i]!
    if (!hasEnded(child) || child.exitCode === 0) return
    if (endedBeforeStop !== undefined && !endedBeforeStop.has(child)) return
    failServer(outcomes, n.id, child.exitCode ?? child.signalCode ?? 'unknown', child)
  })
  return { keepAlive, crashed }
}
