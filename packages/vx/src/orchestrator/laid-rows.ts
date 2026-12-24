// What a result landed from another machine laid here, by task.

import type { CacheLayer } from '../cache/index.js'

/**
 * The rows of the entry a landing laid here this run, by cache, then task
 * id (`noteLaid`): the entry's key is the machine's that ran it, not the
 * run's, and the store holds its rows only at the run's end.
 */
const laidOf = new WeakMap<object, Map<string, readonly { path: string; mode?: number }[]>>()

/** Notes the rows of the entry a landing laid here for `taskId` (`TaskArtifacts.restore`). */
export function noteLaid(
  cache: CacheLayer,
  taskId: string,
  rows: readonly { path: string; mode?: number }[],
): void {
  let laid = laidOf.get(cache)
  if (laid === undefined) laidOf.set(cache, (laid = new Map()))
  laid.set(taskId, rows)
}

/**
 * Forgets what an earlier landing laid for `taskId`, before it runs:
 * an earlier run's (a watch cycle) is not this one's.
 */
export function forgetLaid(cache: CacheLayer, taskId: string): void {
  laidOf.get(cache)?.delete(taskId)
}

/** The rows `noteLaid` noted for `taskId`, if a landing laid its entry here this run. */
export function laidRows(
  cache: CacheLayer,
  taskId: string,
): readonly { path: string; mode?: number }[] | undefined {
  return laidOf.get(cache)?.get(taskId)
}
