// The look at what lies under a run's saves as it goes takes 1 % of the run at
// most. Once every save had passed, the next one forgot that and looked after a
// second: a 9,600-task cold build looked 43 times, 4.5 s of its main thread.
import { expect, it, spyOn } from 'bun:test'
import type { Cache } from '../src/cache/index.js'
import type { RunContext } from '../src/orchestrator/execute-task.js'
import { SaveSettler } from '../src/orchestrator/settle-unswept.js'
import type { KeyedTasks } from '../src/orchestrator/upstream-inputs.js'

it('a save after all have passed waits as long as the last look says', async () => {
  const LOOK_MS = 40
  let left = 1
  const keyed = {
    pausedMs: 0,
    get hasSaves() {
      return left > 0
    },
    unmoved: async () => {
      await Bun.sleep(LOOK_MS * 2)
      // Others had the thread for half of it.
      keyed.pausedMs += LOOK_MS
      return ['h']
    },
    settled: () => (left = 0),
  }
  const cache = { isUnswept: () => true, passSwept: () => {} } as unknown as Cache
  const settler = new SaveSettler(
    {} as RunContext,
    keyed as unknown as KeyedTasks,
    cache,
    () => undefined,
    async () => new Map(),
  )
  const waits: { look: () => void; ms: number }[] = []
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
    look: () => void,
    ms: number,
  ) => {
    waits.push({ look, ms })
    return { unref: () => {} }
  }) as never)
  try {
    settler.saved()
    expect(waits.map((w) => w.ms)).toEqual([1_000])
    const from = performance.now()
    waits[0]!.look()
    while (left > 0) await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    const took = performance.now() - from
    left = 1
    settler.saved()
    expect(waits.length).toBe(2)
    expect(waits[1]!.ms).toBeGreaterThan(LOOK_MS * 90)
    // Its pauses are no work of its own.
    expect(waits[1]!.ms).toBeLessThan((took - LOOK_MS + 1) * 100)
  } finally {
    timer.mockRestore()
  }
})
