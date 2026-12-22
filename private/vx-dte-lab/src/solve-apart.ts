import type { Scenario } from './scenario.ts'
import type { Schedule } from './schedule.ts'
import type { Solution } from './solve.ts'

/** `solve` on a thread of its own, ended with `signal`. */
export async function solveApart(
  scenario: Scenario,
  budget: number,
  seeds: readonly Schedule[],
  signal: AbortSignal,
): Promise<Solution> {
  const w = new Worker(new URL('./solve-worker.ts', import.meta.url).href)
  try {
    return await new Promise<Solution>((resolve, reject) => {
      const stop = (): void => reject(new Error('stopped'))
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      w.onmessage = (e: MessageEvent<Solution>) => resolve(e.data)
      w.onerror = (e) => reject(new Error(e.message))
      w.postMessage([scenario, budget, seeds])
    })
  } finally {
    w.terminate()
  }
}
