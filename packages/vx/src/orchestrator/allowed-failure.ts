// `exec.allowFailures`: a failed task whose exit code the list allows is
// marked `allowed` once it ends. It stays failed (never cached, its
// dependants skipped); only the run's verdict and `--fail-fast` read it.

import { isKeyFailed, outputsFailedOf, type TaskOutcome } from '../graph/index.js'

/** Whether `list` allows exit `code`: `'*'` or the code, and no `'!code'`. */
export function allowsExit(list: readonly string[], code: number): boolean {
  const own = String(code)
  if (list.includes(`!${own}`)) return false
  return list.includes('*') || list.includes(own)
}

/**
 * Mark `o` allowed when it failed on its command's own exit and the task's
 * list allows that code. A timeout, and a failure vx made (the sandbox,
 * missing outputs, a moved input, a key, restore or download that threw),
 * always fails.
 */
export function markAllowed(o: TaskOutcome): TaskOutcome {
  if (o.status !== 'failed') return o
  const list = o.node.config.exec?.allowFailures
  if (list === undefined || list.length === 0) return o
  if (
    o.timedOut === true ||
    o.notReady !== undefined ||
    o.inputMoved !== undefined ||
    o.outputsMissing !== undefined ||
    o.sandboxFailed === true ||
    o.restoreFailed === true ||
    o.fetchFailed === true ||
    o.executorFailed === true ||
    isKeyFailed(o) ||
    outputsFailedOf(o) !== undefined ||
    (o.sandbox?.violations ?? 0) > 0
  )
    return o
  if (allowsExit(list, o.exitCode)) o.allowed = true
  return o
}
