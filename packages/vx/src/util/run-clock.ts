// The run's clock: time vx spends stopped (Ctrl-Z) does not count.

let stoppedTotal = 0
let stoppedSince: number | undefined

/** vx stopped (Ctrl-Z) or continued (`fg`, `bg`): its tasks' clocks stop with it. */
export function markStopped(stopped: boolean): void {
  if (stopped) stoppedSince ??= performance.now()
  else if (stoppedSince !== undefined) {
    stoppedTotal += performance.now() - stoppedSince
    stoppedSince = undefined
  }
}

/**
 * ms vx has spent stopped so far, a stop still open included: a timer due
 * while vx was stopped runs before the SIGCONT handler closes it.
 */
function stoppedMs(): number {
  return stoppedTotal + (stoppedSince === undefined ? 0 : performance.now() - stoppedSince)
}

/** `performance.now()` less the time vx spent stopped: the clock a task's duration reads. */
export function runTime(): number {
  return performance.now() - stoppedMs()
}

/**
 * Run `fn` after `ms` of run time. Time vx spent stopped (Ctrl-Z) is not run
 * time: its tasks were stopped too.
 */
export function afterRunTime(ms: number, fn: () => void): { clear: () => void } {
  // Re-arm for the run time left, or a long Ctrl-Z lifted the timeout.
  const due = runTime() + ms
  let timer: ReturnType<typeof setTimeout>
  const arm = (delay: number): void => {
    timer = setTimeout(() => {
      const left = due - runTime()
      if (left > 1) arm(left)
      // One turn later, after pending child exits are read: due in the same
      // turn as an exit, it fired before Bun reaped it, and a task that
      // exited 0 in time was failed as timed out.
      else timer = setTimeout(fn, 0)
    }, delay)
  }
  arm(ms)
  return { clear: () => clearTimeout(timer) }
}
