// What of a step's key is its own (inputs, command, env), apart from the keys of the steps above
// it. Once that changed, a page it wrote into before is not one it may find again: a version it
// put in place of a placeholder cannot be put there twice.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { TaskInputComponent } from '../cache/index.js'
import { lastStamped, noteOf, sameAdded, writeNote } from './added-notes.js'
import { hashArgsOf } from './execute-args.js'
import type { ExecuteArgs } from './execute-task.js'
import { globsHold } from './hit-restore.js'
import {
  type ComputeHashArgs,
  describeTaskInputs,
  forkHashCache,
  heldStat,
  keepsOutputs,
} from './task-hash.js'

/** By kind and name what a step's own part holds, under the key its pages were written with. */
export interface OwnPart {
  readonly key: string
  readonly rows: Readonly<Record<string, string>>
  /** The keys of the steps above it that fill no folder with it. */
  readonly apart?: string
  /** What each task above that fills no folder with it goes by. */
  readonly above?: Readonly<Record<string, Above>>
}

/** What a task goes by, `all` of it and `apart` from the files the steps above in the folder read too. */
interface Above {
  readonly key?: string
  readonly all: string
  readonly apart: string
}

/**
 * What the tasks above `node` that fill no folder with it go by, told before any of them ran: a
 * file they make (a version) lies there as before when the first step starts. Never their keys,
 * which not every run knows ahead; one it knows, and noted, saves telling that task again.
 */
async function tellAbove(args: ExecuteArgs, at: ComputeHashArgs): Promise<Record<string, Above>> {
  const { run } = args
  const root = run.workspaceRoot
  const steps = at.node.addsToOutputsOf ?? []
  const read = steps.flatMap((id) => {
    const up = run.laterWriters?.node(id)
    return up === undefined ? [] : [globsHold(up.projectDir, root, up.config.inputs)]
  })
  const noted = lastOwnPart(root, at.node.id)?.above ?? {}
  const told: Record<string, Above> = {}
  const tell = async (id: string): Promise<Above | undefined> => {
    if (told[id] !== undefined) return told[id]
    const up = run.laterWriters?.node(id)
    if (up === undefined || id === at.node.id || steps.includes(id)) return undefined
    const { exec, inputs } = up.config
    // The key of one that names no inputs says nothing of what it reads.
    const key = exec !== undefined && inputs === undefined ? undefined : run.keyAhead?.(id)
    if (key !== undefined && noted[id]?.key === key) return (told[id] = noted[id])
    const all: string[] = []
    const apart: string[] = []
    for (const dep of up.deps) {
      const d = await tell(dep)
      if (d === undefined) continue
      all.push(`${dep} ${d.all}`)
      apart.push(`${dep} ${d.apart}`)
    }
    const rows: TaskInputComponent[] = []
    // One that declares no output (a test, a lint) makes no file to read.
    const { files = [], workspaceFiles = [] } = up.config.outputs ?? {}
    if (exec !== undefined && files.length + workspaceFiles.length > 0)
      await describeTaskInputs({
        ...at,
        // Of its own, as in `ownPartAhead`.
        node: { ...up },
        upstream: [],
        nestedProjectDirs: [...(run.nestedDirsOf?.(up.projectDir) ?? args.nestedProjectDirs)],
        hashCache: at.hashCache === undefined ? undefined : forkHashCache(at.hashCache),
        probesAfterWrites: run.probesAfterWrites,
        captureInto: rows,
      })
    for (const { kind, name, hash } of rows) {
      if (kind === 'upstream' || kind === 'format') continue
      all.push(`${kind} ${name} ${hash}`)
      if (kind !== 'file' || !read.some((r) => r(path.join(root, name)))) apart.push(all.at(-1)!)
    }
    const digest = (of: readonly string[]): string => Bun.hash.xxHash3(of.join('\n')).toString(16)
    return (told[id] = {
      ...(key === undefined ? {} : { key }),
      all: digest(all),
      apart: digest(apart),
    })
  }
  for (const id of at.node.deps) await tell(id)
  return told
}

const fileOf = (root: string, id: string): string => `${noteOf(root, id)}.ownpart`

function lastOwnPart(root: string, id: string): OwnPart | undefined {
  try {
    return JSON.parse(readFileSync(fileOf(root, id), 'utf8')) as OwnPart
  } catch {
    return undefined
  }
}

async function ownPartOf(args: ExecuteArgs, hashArgs: ComputeHashArgs): Promise<OwnPart> {
  const rows: TaskInputComponent[] = []
  const { hash } = await describeTaskInputs({
    ...hashArgs,
    probesAfterWrites: args.run.probesAfterWrites,
    captureInto: rows,
  })
  const { config, projectDir, addsToOutputsOf = [] } = hashArgs.node
  const root = args.run.workspaceRoot
  // An output git holds is an input too: each commit of it would be a change.
  const output = globsHold(projectDir, root, config.outputs)
  const own = rows.filter(
    ({ kind, name }) =>
      kind !== 'upstream' &&
      // Of vx, not of the step.
      kind !== 'format' &&
      !((kind === 'file' || kind === 'linked') && output(path.join(root, name))),
  )
  const apart = rows.filter((r) => r.kind === 'upstream' && !addsToOutputsOf.includes(r.name))
  return {
    key: hash,
    rows: Object.fromEntries(own.map((r) => [`${r.kind} ${r.name}`, r.hash])),
    above: await tellAbove(args, hashArgs),
    apart: apart.map((r) => `${r.name} ${r.hash}`).join('\n'),
  }
}

/** The key it last ran under, where only the steps above that fill the folder with it changed since. */
export function onlyPagesSince(args: ExecuteArgs, now: OwnPart | undefined): string | undefined {
  const was = now && lastOwnPart(args.run.workspaceRoot, args.node.id)
  const same = was?.apart === now?.apart && isDeepStrictEqual(was?.rows, now?.rows)
  return same ? was?.key : undefined
}

/** An uncached keeper later steps work on (`sourcesSince`). */
function workedOn({ node, run }: ExecuteArgs): boolean {
  const kept = node.config.cache !== true && keepsOutputs(node, run.cleanOutputs)
  return kept && run.overlapping?.has(node.id) === true
}

/**
 * Whether an input file of its last run is `gone` (a page may be of it), and whether any `edited`,
 * one new or anything else it reads; undefined where that run is not known.
 */
export function sourcesSince(
  args: ExecuteArgs,
  now: OwnPart | undefined,
): { gone: boolean; edited: boolean } | undefined {
  const last = lastOwnPart(args.run.workspaceRoot, args.node.id)
  if (last === undefined || now === undefined) return undefined
  const was = last.rows
  return {
    gone: Object.keys(was).some((r) => /^(file|linked) /.test(r) && now.rows[r] === undefined),
    edited:
      Object.keys(now.rows).some((r) => now.rows[r] !== was[r]) ||
      Object.entries(now.above ?? {}).some(([id, { all }]) => last.above?.[id]?.all !== all),
  }
}

/** The own part of `hash`, the key `args`'s task runs under; none where an input moved since. */
export async function ownPartNow(args: ExecuteArgs, hash: string): Promise<OwnPart | undefined> {
  if ((args.node.addsToOutputsOf ?? []).length === 0 && !workedOn(args)) return undefined
  try {
    const part = await ownPartOf(args, hashArgsOf(args))
    return part.key === hash ? part : undefined
  } catch {
    // Not known, so changed.
    return undefined
  }
}

/** After a run that passed: what the pages it wrote into were written with. */
export function noteOwnPart(args: ExecuteArgs, part: OwnPart | undefined): void {
  const { node, run } = args
  if (!workedOn(args)) {
    if ((node.addsToOutputsOf ?? []).length === 0) return
    if (lastStamped(run.workspaceRoot, node.id).size === 0) return
  }
  // With a step above left out (`--exclude-dependencies`) its pages held this one's own work.
  const out = new Set(node.excludedUpstream?.map((u) => u.node.id))
  const none = part === undefined || node.addsToOutputsOf?.some((id) => out.has(id)) === true
  writeNote(fileOf(run.workspaceRoot, node.id), none ? [] : [JSON.stringify(part)])
}

/** After a hit of `hash`; one that follows a run or hit of that key finds it noted. */
export async function noteOwnPartOfHit(args: ExecuteArgs, hash: string): Promise<void> {
  const { node, run } = args
  if ((node.addsToOutputsOf ?? []).length === 0) return
  if (lastStamped(run.workspaceRoot, node.id).size === 0) return
  if (lastOwnPart(run.workspaceRoot, node.id)?.key === hash) return
  noteOwnPart(args, await ownPartNow(args, hash))
}

/**
 * The later steps whose work lies in pages under this one's outputs and whose own part changed
 * since. Asked before the steps between have run: nothing learned here answers another key.
 */
export async function changedLater(args: ExecuteArgs): Promise<ReadonlySet<string>> {
  const { node, run } = args
  const changed = new Set<string>()
  let mine: OwnPart | undefined
  const steps = run.overlapping?.get(node.id) ?? []
  const stamps = new Map(steps.map(({ id }) => [id, lastStamped(run.workspaceRoot, id)]))
  // As it left the page, or as one behind it did, on top of its work.
  const lies = (f: string): boolean => {
    const st = heldStat(f)
    return (
      st !== undefined && [...stamps.values()].some((s) => s.has(f) && sameAdded(s.get(f)!, f, st))
    )
  }
  for (const later of steps) {
    if (![...stamps.get(later.id)!.keys()].some(lies)) continue
    const last = lastOwnPart(run.workspaceRoot, later.id)
    const ahead = last === undefined ? undefined : await ownPartAhead(args, later)
    if (last === undefined || ahead === undefined) {
      changed.add(later.id)
      continue
    }
    const was = last.rows
    const now = ahead.rows
    const moved = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter(
      (r) => was[r] !== now[r],
    )
    // One that is not in this run makes no file anew.
    const above = Object.entries(ahead.above ?? {}).filter(
      ([id, { all }]) => last.above?.[id]?.all !== all,
    )
    if (moved.length === 0 && above.length === 0) continue
    // One not cached would build all anew at each edit of a source both steps name.
    // Nor does a step that goes by a record of its own write its line again on a page not edited.
    if (node.config.cache !== true || keepsOutputs(later, run.cleanOutputs)) {
      mine ??= await ownPartOf(args, hashArgsOf(args)).catch(() => ({ key: '', rows: {} }))
      const { inputs } = node.config
      // A deleted source is in neither's rows any more, and as much this one's edit.
      const reads = globsHold(node.projectDir, run.workspaceRoot, inputs)
      const both = (r: string): boolean =>
        r.startsWith('file ') &&
        (mine!.rows[r] !== undefined ||
          (now[r] === undefined && reads(path.join(run.workspaceRoot, r.slice(5)))))
      const bothAbove = ([id, { apart }]: (typeof above)[number]): boolean =>
        last.above?.[id]?.apart === apart || mine!.above?.[id] !== undefined
      if (moved.every(both) && above.every(bothAbove)) continue
    }
    changed.add(later.id)
  }
  return changed
}

async function ownPartAhead(
  args: ExecuteArgs,
  later: ExecuteArgs['node'],
): Promise<OwnPart | undefined> {
  const { hashCache, nestedDirsOf } = args.run
  // A node of its own: what a key saw of the tree is noted by node.
  const at = {
    ...args,
    node: { ...later },
    upstream: [],
    nestedProjectDirs: [...(nestedDirsOf?.(later.projectDir) ?? args.nestedProjectDirs)],
  }
  try {
    const ahead = hashCache === undefined ? undefined : forkHashCache(hashCache)
    return await ownPartOf(args, { ...hashArgsOf(at), hashCache: ahead })
  } catch {
    return undefined
  }
}
