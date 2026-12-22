// `--cache-download` policy: which tasks may leave their outputs in the remote
// store instead of landing them on this machine, and which must not.
//
// See docs/design/download-policy-cas-cache-2026-08.md. Two decisions live
// here, both made ONCE per run at plan time (never per attempt), so
// `--dry` can show them and the scheduler never re-derives them.

import { isGroupTask, type TaskNode } from '../graph/index.js'
import { staticPrefix } from '../util/index.js'

/** Where a task's outputs go. `never` is `exec.remote: 'only'`. */
export type DownloadMode = 'eager' | 'deferred' | 'never'

/**
 * Deferral eligibility: the tasks whose outputs NO key in this run could
 * observe on disk. Returns the INELIGIBLE ids mapped to the reason, so a
 * downgrade can name itself in `--dry`.
 *
 * The channel this closes is narrow and specific. A dependent's key folds
 * an upstream's KEY, never its output content (pure-input transitive
 * hashing), so deferral cannot move a dependent's key that way. The one
 * real channel is a task whose `inputs` globs can MATCH a producer's
 * declared outputs on disk: then its key differs by whether the bytes
 * arrived.
 *
 * DELIBERATELY TIGHTER than "any task sharing the producer's project"
 * (the shape the design doc first sketched): that rule fires whenever a
 * sibling reads the project at all, which is every ordinary workspace —
 * `test` reads `src/**` while `build` writes `dist/**` — and would leave
 * `--cache-download=none` with nothing to defer. Comparing the globs' static
 * prefixes answers the question actually being asked, and stays
 * conservative in every direction that matters: a leading wildcard yields
 * `.` and reaches everything, a task with empty `inputs.files`
 * is treated as reading its whole project, and `workspaceFiles` on either
 * side ignores project boundaries — all three force ineligible.
 */
export function deferralEligibility(
  nodes: Map<string, TaskNode>,
  /** The workspace's `outputs.clean` default. */
  cleanOutputs?: boolean,
): Map<string, string> {
  const ineligible = new Map<string, string>()
  // A later fetch lays each one's files whole, in no order: the one written
  // first could land last.
  for (const n of nodes.values())
    for (const id of n.addsToOutputsOf ?? []) {
      ineligible.set(id, `${n.id} writes into the same outputs`)
      ineligible.set(n.id, `it writes into the outputs of ${id}`)
    }

  type Reader = { taskId: string; prefixes: string[]; via: string }
  const readersByProject = new Map<string, Reader[]>()
  const addReader = (n: TaskNode, prefixes: string[], via: string): void => {
    const list = readersByProject.get(n.projectName)
    if (list) list.push({ taskId: n.id, prefixes, via })
    else readersByProject.set(n.projectName, [{ taskId: n.id, prefixes, via }])
  }
  // A task without `cache: true` keys on its inputs, and a cached task that
  // depends on it folds that key: deferring a producer there moved both
  // keys with the transfer flag. Only such a task is a reader — one nothing
  // cached folds keys nothing that lasts.
  const folded = new Set<string>()
  const stack = [...nodes.values()].filter((n) => n.config.cache === true).flatMap((n) => n.deps)
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (folded.has(id)) continue
    folded.add(id)
    stack.push(...(nodes.get(id)?.deps ?? []))
  }
  let workspaceReader: string | undefined
  let runtimeReader: string | undefined
  for (const n of nodes.values()) {
    const inputs = n.config.inputs
    // A task with no inputs has no key to read; an uncached one with inputs
    // is read only for the cached tasks that fold its key.
    if (inputs === undefined || (n.config.cache !== true && !folded.has(n.id))) continue
    if ((inputs?.workspaceFiles?.length ?? 0) > 0) workspaceReader ??= n.id
    // A `runtime` input is a SHELL COMMAND whose reads are unknowable —
    // the same reason vx refuses to infer inputs by tracing. It can `cat` a
    // producer's output (or path-escape its project to do it), and its
    // stdout is folded into the key, so its answer would differ by whether
    // the bytes were fetched. Deferral makes that sharper than it already
    // was: it deliberately skips the output clean, so a stale prior build
    // is exactly what such a command would sample. Nothing defers in a run
    // that declares one — worse than nothing would be a key that moves with
    // a transfer flag.
    if ((inputs?.runtime?.length ?? 0) > 0 || (inputs?.workspaceRuntime?.length ?? 0) > 0) {
      runtimeReader ??= n.id
    }
    const files = inputs?.files
    addReader(
      n,
      files === undefined || files.length === 0 ? ['.'] : files.map(staticPrefix),
      'with inputs.files',
    )
  }

  for (const n of nodes.values()) {
    const outputs = n.config.outputs
    if ((outputs?.workspaceFiles?.length ?? 0) > 0) {
      ineligible.set(
        n.id,
        'declares outputs.workspaceFiles — root-anchored outputs can land where any project-relative input reads',
      )
      continue
    }
    const files = outputs?.files ?? []
    if (files.length === 0) continue
    // The later fetch replaces the folder, as a hit does; this task's files
    // are added to it.
    if ((outputs?.clean ?? cleanOutputs ?? true) === false) {
      ineligible.set(
        n.id,
        'declares outputs.clean: false — its outputs are added to what is on disk',
      )
      continue
    }
    if (runtimeReader !== undefined) {
      ineligible.set(
        n.id,
        `${runtimeReader} declares a inputs.runtime command, whose reads cannot be bounded`,
      )
      continue
    }
    if (workspaceReader !== undefined) {
      ineligible.set(
        n.id,
        `${workspaceReader} declares inputs.workspaceFiles, which can read any project`,
      )
      continue
    }
    const outPrefixes = files.map(staticPrefix)
    // Project boundaries are hard, so only a SAME-project reader can reach a
    // project-relative output. A task never observes its own outputs — they
    // are excluded from its own key by construction.
    for (const reader of readersByProject.get(n.projectName) ?? []) {
      if (reader.taskId === n.id) continue
      const clash = reader.prefixes.find((ip) => outPrefixes.some((op) => prefixesOverlap(ip, op)))
      if (clash !== undefined) {
        ineligible.set(
          n.id,
          `${reader.taskId} reads ${clash === '.' ? 'the whole project' : clash} ${reader.via}`,
        )
        break
      }
    }
  }
  return ineligible
}

/** Could two glob prefixes, anchored at the same dir, name overlapping paths? */
function prefixesOverlap(a: string, b: string): boolean {
  if (a === '.' || b === '.' || a === '' || b === '' || a === '/' || b === '/') return true
  if (a === b) return true
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * The requested tasks, and behind a requested group the real ones it stands
 * for: its own project's, and one its `dependsOn` names in another. What
 * `^build` reaches is an intermediate.
 */
function askedFor(nodes: ReadonlyMap<string, TaskNode>): ReadonlySet<string> {
  const asked = new Set<string>()
  const stack = [...nodes.values()].filter((n) => n.requested)
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (asked.has(n.id)) continue
    asked.add(n.id)
    if (!isGroupTask(n)) continue
    for (const id of n.deps) {
      const dep = nodes.get(id)
      if (dep === undefined) continue
      if (dep.projectName === n.projectName || n.config.dependsOn?.includes(id) === true)
        stack.push(dep)
    }
  }
  return asked
}

/**
 * Tasks something on another remote executor builds on, and why: one
 * executor's workers read no other's records, so a file kept there reached
 * neither, and the dependant built without it and was saved.
 */
function readElsewhere(args: {
  nodes: Map<string, TaskNode>
  localPlaced: (id: string) => boolean
  executors?: ReadonlyMap<string, object>
}): Map<string, string> {
  const out = new Map<string, string>()
  const executors = args.executors ?? new Map<string, object>()
  const remotes = new Map<object, string[]>()
  for (const n of args.nodes.values()) {
    const on = executors.get(n.id)
    if (on === undefined || isGroupTask(n) || args.localPlaced(n.id)) continue
    const list = remotes.get(on)
    if (list === undefined) remotes.set(on, [n.id])
    else list.push(n.id)
  }
  if (remotes.size < 2) return out
  for (const [on, ids] of remotes) {
    const seen = new Set<string>()
    for (const reader of ids) {
      const stack = [...(args.nodes.get(reader)?.deps ?? [])]
      for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
        if (seen.has(id)) continue
        seen.add(id)
        if (executors.get(id) !== on && !out.has(id))
          out.set(id, `${reader} builds on it and runs on another remote executor`)
        stack.push(...(args.nodes.get(id)?.deps ?? []))
      }
    }
  }
  return out
}

/**
 * The effective per-task download mode. `all` (the default) reproduces
 * today's behaviour exactly: every task eager.
 */
export function resolveDownloadModes(args: {
  nodes: Map<string, TaskNode>
  policy: 'all' | 'toplevel' | 'none'
  /** Placed on a LOCAL executor: it writes in place. */
  localPlaced: (id: string) => boolean
  /** Task ids with `exec.remote: 'only'`. */
  remoteOnly: ReadonlySet<string>
  /** What each task is placed on. */
  executors?: ReadonlyMap<string, object>
  /** The workspace's `outputs.clean` default. */
  cleanOutputs?: boolean | undefined
}): { modeOf: Map<string, DownloadMode>; downgrades: Map<string, string> } {
  const modeOf = new Map<string, DownloadMode>()
  const downgrades = new Map<string, string>()
  const ineligible =
    args.policy === 'all' ? new Map() : deferralEligibility(args.nodes, args.cleanOutputs)
  const asked = args.policy === 'toplevel' ? askedFor(args.nodes) : new Set<string>()
  const elsewhere = args.policy === 'all' ? new Map<string, string>() : readElsewhere(args)

  for (const n of args.nodes.values()) {
    if (isGroupTask(n)) continue
    if (args.remoteOnly.has(n.id)) {
      modeOf.set(n.id, 'never')
      continue
    }
    if (args.policy === 'all' || args.localPlaced(n.id)) {
      modeOf.set(n.id, 'eager')
      continue
    }
    // `toplevel` = the outputs you ASKED for come home; intermediates stay
    // remote. Decided here rather than by materialising at run end: eager
    // materialisation rides each task's own completion, overlapped with the
    // rest of the run, where a run-end batch would serialise every download
    // after the last task finishes.
    //
    // A requested GROUP has no outputs of its own: the tasks behind it count
    // (`askedFor`), or `vx run ci --cache-download=toplevel` (ci being a
    // group) brings home NOTHING.
    if (asked.has(n.id)) {
      modeOf.set(n.id, 'eager')
      continue
    }
    const reason = ineligible.get(n.id) ?? elsewhere.get(n.id)
    if (reason !== undefined) {
      modeOf.set(n.id, 'eager')
      downgrades.set(n.id, reason)
      continue
    }
    modeOf.set(n.id, 'deferred')
  }
  return { modeOf, downgrades }
}
