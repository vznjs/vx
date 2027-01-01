// Outputs still on their way to this machine after their task ended: a task
// another machine's vx ran (`settled-elsewhere.ts`) is done once it ran
// there, and its dependants there start at once; its files come here
// meanwhile. Only a task no later reader on this machine can observe
// may trail (`trailable`), and whatever does write or read this disk after
// it waits (`settle`).

import path from 'node:path'
import type { ListedAtStart } from '../cache/index.js'
import { isGroupTask, type TaskNode } from '../graph/index.js'
import { lstatOrAbsent, relPosix, thrownMessage, unlessBarred } from '../util/index.js'
import { outputsLeft } from './run-report.js'
import { foldersAbove, headsOf } from './stable-keys.js'

/** What keys still to be taken may read of the files that land meanwhile. */
export interface LateKeys {
  /** Whether the key of `n` could read any file: no output of a task below it may come later. */
  readonly any: (n: TaskNode) => boolean
  /** Of the others: whether one of `keyed` may read an output of the task asked of. */
  readonly readBy: (keyed: readonly TaskNode[]) => (n: TaskNode) => boolean
}

const isLink = (abs: string): boolean => lstatOrAbsent(abs)?.isSymbolicLink() === true

/** Paths, and every folder above one. */
class Places {
  private readonly at = new Set<string>()
  private readonly above = new Set<string>()
  add(p: string): void {
    this.at.add(p)
    for (const f of foldersAbove(p)) this.above.add(f)
  }
  /** Whether one lies at, over or under `head`. */
  meets(head: string): boolean {
    if (head === '') return this.at.size > 0
    const { at } = this
    return (
      at.has('') ||
      at.has(head) ||
      this.above.has(head) ||
      foldersAbove(head).some((f) => at.has(f))
    )
  }
}

/** Where the globs `of` declares start, workspace-relative. */
const rootHeads = (n: TaskNode, of: TaskNode['config']['outputs'], root: string): string[] => [
  ...headsOf(of?.files).map((h) => relPosix(root, path.join(n.projectDir, h))),
  ...headsOf(of?.workspaceFiles),
]

/**
 * Judged by the folders globs start in: half of what lands, or the last
 * build's, in a key would name an old result, so where they can't tell, it may
 * be read. A command's answer may read any file, and so may a key through a
 * link or an ignored path. Undefined where git did not say what is there.
 */
export function lateKeys(
  workspaceRoot: string,
  listed: ListedAtStart | undefined,
): LateKeys | undefined {
  if (listed?.loose === undefined) return undefined
  const { links, loose, ignored } = listed
  let known: { links: Places; unsure: Places } | undefined
  const places = (): { links: Places; unsure: Places } => {
    if (known !== undefined) return known
    known = { links: new Places(), unsure: new Places() }
    const mayLink = (f: string): boolean =>
      unlessBarred(() => lstatOrAbsent(path.join(workspaceRoot, f)))?.isSymbolicLink() !== false
    for (const f of [...links, ...loose.filter(mayLink)]) {
      known.links.add(f)
      known.unsure.add(f)
    }
    for (const f of ignored) {
      known.unsure.add(f.endsWith('/') ? f.slice(0, -1) : f)
      if (!f.endsWith('/') && mayLink(f)) known.links.add(f)
    }
    return known
  }
  const heads = (n: TaskNode, of: TaskNode['config']['outputs']): string[] =>
    rootHeads(n, of, workspaceRoot)
  return {
    any: (n) => {
      const { inputs } = n.config
      return (
        (inputs?.runtime?.length ?? 0) + (inputs?.workspaceRuntime?.length ?? 0) > 0 ||
        heads(n, inputs).some((h) => places().unsure.meets(h))
      )
    },
    readBy: (keyed) => {
      const read = new Places()
      for (const n of keyed) for (const h of heads(n, n.config.inputs)) read.add(h)
      return (n) =>
        keyed.length > 0 &&
        // Declared through a link, they lie elsewhere.
        heads(n, n.config.outputs).some((h) => read.meets(h) || places().links.meets(h))
    },
  }
}

/**
 * The tasks whose outputs may trail: commands placed on another
 * machine, none of whose dependants, however far, runs here or takes a key
 * from this disk after it. `upfront` says a task's key is already taken;
 * `remote` that it is placed on another machine; `late` tells what a key still
 * to be taken may read, where that is known: it holds up only those files. A
 * server that tests start, whose key is never taken ahead, kept every build
 * below it waiting for a download.
 */
export function trailable(
  nodes: ReadonlyMap<string, TaskNode>,
  upfront: (id: string) => boolean,
  remote: (id: string) => boolean,
  late?: LateKeys,
  /** Hears each task that does not trail as such a key may read its outputs. */
  onRead?: (id: string) => void,
): Set<string> {
  const dependants = new Map<string, string[]>()
  for (const n of nodes.values())
    for (const d of n.deps) {
      const list = dependants.get(d)
      if (list === undefined) dependants.set(d, [n.id])
      else list.push(n.id)
    }
  // A dependant that reads this disk after the task: one that runs here, or
  // whose key is still to be taken from files.
  const pending = (n: TaskNode): boolean => n.config.inputs !== undefined && !upfront(n.id)
  const reads = (n: TaskNode): boolean =>
    (!isGroupTask(n) && !remote(n.id)) || (pending(n) && (late === undefined || late.any(n)))
  const read = late?.readBy([...nodes.values()].filter((n) => pending(n) && !late.any(n)))
  // Whether a reader is below: memoized, on an explicit stack (a graph is as
  // deep as its longest chain).
  const below = new Map<string, boolean>()
  const readerBelow = (start: string): boolean => {
    const stack = [start]
    while (stack.length > 0) {
      const id = stack[stack.length - 1]!
      if (below.has(id)) {
        stack.pop()
        continue
      }
      let found = false
      let pending = false
      for (const d of dependants.get(id) ?? []) {
        const node = nodes.get(d)
        if (node === undefined) continue
        if (reads(node) || below.get(d) === true) {
          found = true
          break
        }
        if (!below.has(d)) {
          stack.push(d)
          pending = true
        }
      }
      if (found) below.set(id, true)
      else if (!pending) below.set(id, false)
      if (found || !pending) stack.pop()
    }
    return below.get(start)!
  }
  const out = new Set<string>()
  for (const n of nodes.values()) {
    if (isGroupTask(n) || n.config.exec?.persistent !== undefined) continue
    const readLate = read?.(n) === true
    if (readLate) onRead?.(n.id)
    if (!remote(n.id)) continue
    // Another task writes there too: its files must lie here before that one starts.
    if (n.sharesOutputs !== undefined) continue
    if (!readLate && !readerBelow(n.id)) out.add(n.id)
  }
  return out
}

/** The run's trailing outputs: who is still coming, and whose never came. */
export class TrailingOutputs {
  private readonly coming = new Map<string, Promise<void>>()
  /** Each task whose files did not come, with why. */
  readonly lost: { id: string; message: string }[] = []
  /** The tasks a key still to be taken may read outputs of (`trailable`). */
  readonly readLate = new Set<string>()
  /** The links each of `readLate` left, once it ran. */
  private readonly linksOf = new Map<string, Promise<string[]>>()

  add(id: string, landed: Promise<void>): void {
    const settled = landed.then(
      () => {},
      (err: unknown) => {
        this.lost.push({ id, message: thrownMessage(err) })
      },
    )
    const kept = settled.then(() => {
      if (this.coming.get(id) === kept) this.coming.delete(id)
    })
    this.coming.set(id, kept)
  }

  /**
   * Settled where the globs of `n` start behind a link, or may reach one that
   * a task of `ran` made. `lateKeys` knew the links that lay there as the run
   * began; one made since may lead into files still to come, and a glob whose
   * wildcard covers it (`out/*\/x`) finds nothing there until they are here.
   */
  async settleBehindLinks(
    n: TaskNode,
    workspaceRoot: string,
    ran: () => readonly { readonly node: TaskNode }[],
  ): Promise<void> {
    if (this.coming.size === 0) return
    const { inputs } = n.config
    const below = (root: string, globs: readonly string[] | undefined): string[] =>
      headsOf(globs).flatMap((h) => foldersAbove(`${h}/`).map((f) => path.join(root, f)))
    await this.settleIfLink(() => [
      ...below(n.projectDir, inputs?.files),
      ...below(workspaceRoot, inputs?.workspaceFiles),
    ])
    if (this.coming.size === 0 || this.readLate.size === 0) return
    const made = new Places()
    const links = ran()
      .filter(({ node }) => this.readLate.has(node.id))
      .map(({ node }) => {
        let of = this.linksOf.get(node.id)
        if (of === undefined)
          this.linksOf.set(
            node.id,
            (of = outputsLeft(node, workspaceRoot, []).then((files) =>
              files.filter((f) => isLink(path.join(workspaceRoot, f))),
            )),
          )
        return of
      })
    for (const f of (await Promise.all(links)).flat()) made.add(f)
    if (rootHeads(n, inputs, workspaceRoot).some((h) => made.meets(h))) await this.settle()
  }

  /** Settled where one of `files`, asked for only while some are coming, is a link: a key reads what lies behind it. */
  async settleIfLink(files: () => Iterable<string>): Promise<void> {
    if (this.coming.size === 0) return
    for (const f of files()) if (isLink(f)) return this.settle()
  }

  /** The files of tasks `ids` still on their way are here, or lost. */
  async settledOf(ids: readonly string[]): Promise<void> {
    if (this.coming.size > 0) await Promise.all(ids.map((id) => this.coming.get(id)))
  }

  /** Every file on its way is here, or lost: before this disk is written or read for a task. */
  async settle(): Promise<void> {
    while (this.coming.size > 0) await Promise.all(this.coming.values())
  }
}
