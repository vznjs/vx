// "Now" as a checkout's own disk dates a write. A network share keeps its own
// clock: against this machine's, the files a worker had just laid read as the
// task's writes, or the task's own as older than it (2026-12-26).

import { accessSync, constants, statSync } from 'node:fs'
import path from 'node:path'
import { fsClockNow } from '@vzn/vx'

/** Each checkout's folder to ask, `undefined` where none takes a file. */
const asked = new Map<string, string | undefined>()

/** `tick` is taken off where only this machine's clock is left: a kernel dates a write up to 10 ms back. */
export function diskNow(root: string, tick = 0): number {
  if (!asked.has(root)) asked.set(root, clockDir(root))
  const dir = asked.get(root)
  return dir === undefined ? Date.now() - tick : fsClockNow(dir)
}

/**
 * The git-ignored cache folder, or `.vx` where there is none or it lies on
 * another disk than the sources. Not made here: with one in each worker's
 * checkout a small run took 1.5 s longer.
 */
function clockDir(root: string): string | undefined {
  const own = path.join(root, '.vx')
  const cache = path.join(own, 'cache')
  return [cache, own].find((dir) => {
    try {
      accessSync(dir, constants.W_OK | constants.X_OK)
      return statSync(dir).dev === statSync(own).dev
    } catch {
      // quiet: a folder nothing can be written to has no clock to ask
      return false
    }
  })
}
