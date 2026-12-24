// What an edge past a default build on a package cycle stands in for. Such
// a build folds nothing of its cycle, so the walk takes edges past it
// (`goPast`, `walkHolders` in task-graph.ts), and `inputs.tasks` selecting
// it selects them (`selectFoldedDeps`).
//
// Kept off the public `TaskNode` shape under a symbol key: a spread copy
// (the scheduler's restore view, an executor's `accepts` copy) carries it,
// and `applyGraphStage` re-attaches it by id to a node a hook rebuilt.

import type { TaskNode } from './task-graph.js'

/**
 * Each edge's id, to the edges it was taken right after. It stands in for
 * those and for what they stand in for (`standingFor`): the whole way
 * written out per edge was the cube of a cycle's packages, 4.6 GB at 800.
 */
export type StandIns = Readonly<Record<string, readonly string[]>>

const STAND_INS = Symbol('vx.standIns')
type Carrier = TaskNode & { [STAND_INS]?: Record<string, string[]> }

/** The node's stand-ins; undefined off a package cycle. */
export function standInsOf(node: TaskNode): StandIns | undefined {
  return (node as Carrier)[STAND_INS]
}

/** Give `node` its stand-ins: a graph read back, or a node a hook rebuilt. */
export function setStandIns(node: TaskNode, standIns: StandIns): void {
  const own: Record<string, string[]> = {}
  for (const [edge, past] of Object.entries(standIns)) own[edge] = [...past]
  ;(node as Carrier)[STAND_INS] = own
}

/** Record that `node`'s edge to `id` was taken past its edge to `past`. */
export function addStandIn(node: TaskNode, id: string, past: string): void {
  const map = ((node as Carrier)[STAND_INS] ??= {})
  const known = map[id]
  if (known === undefined) map[id] = [past]
  else if (!known.includes(past)) known.push(past)
}

/** The edges that stand in, directly or through another, for one in `ids`. */
export function standingFor(standIns: StandIns, ids: Iterable<string>): Set<string> {
  const after = new Map<string, string[]>()
  for (const [edge, past] of Object.entries(standIns))
    for (const p of past) {
      const edges = after.get(p)
      if (edges === undefined) after.set(p, [edge])
      else edges.push(edge)
    }
  const found = new Set<string>()
  const open = [...ids]
  while (open.length > 0)
    for (const edge of after.get(open.pop()!) ?? [])
      if (!found.has(edge)) {
        found.add(edge)
        open.push(edge)
      }
  return found
}

const TWIN_OF = Symbol('vx.twinOf')

/** Mark `node` as a second node of the task `id`, run at another moment (`orderDefaultBuilds`). */
export function setTwinOf(node: TaskNode, id: string): void {
  ;(node as { [TWIN_OF]?: string })[TWIN_OF] = id
}

/** Whether `node` is a second node of a task: a key and a report name the task once. */
export function isTwin(node: TaskNode): boolean {
  return TWIN_OF in node
}

/** The task `node` is: its id, or a twin's task. What a key folds and a row names. */
export function idOfTask(node: TaskNode): string {
  return (node as { [TWIN_OF]?: string })[TWIN_OF] ?? node.id
}
