// The data behind <DteSpread>: an illustration, not a recording (M 12-07).
// The demo workspace's `vx run build test lint --all` over 2-core workers,
// one run per push (every task changed, an edit in packages/web, nothing
// changed) and per `max` (1 to 3), each drawn as the ideal plan: no worker
// starts that would not end the run sooner, no worker waits, the run ends
// with its longest path. Times in ms.

export type Push = 'all' | 'web' | 'none'

export interface Bar {
  id: string
  lane: number // 0 = your CI job, 1.. = worker n
  start: number
  end: number
  kind: 'task' | 'warm' | 'hit' | 'wait'
  slot?: number // which of the lane's rows, when its bars overlap
}

export interface Run {
  bars: Bar[]
  workers: number
  end: number
}

// Which task waits on which, as the demo's configs say (`dependsOn: ['^build']`).
const NEEDS: Record<string, string[]> = {
  '@demo/web#build': ['@demo/ui#build'],
  '@demo/web#test': ['@demo/ui#build'],
}

const WARM = 200

// The CI job stays one job: after its restores it waits for the workers'
// results, so its lane is never blank.
const waits = (from: number, end: number): Bar => ({
  id: 'waits for the workers',
  lane: 0,
  start: from,
  end,
  kind: 'wait',
})

const task = (id: string, lane: number, slot: number, start: number, end: number): Bar => ({
  id: `@demo/${id}`,
  lane,
  slot,
  start,
  end,
  kind: 'task',
})
const warm = (lane: number): Bar => ({
  id: `worker ${lane}`,
  lane,
  start: 0,
  end: WARM,
  kind: 'warm',
})
const hit = (id: string, slot: number, start: number): Bar => ({
  id: `@demo/${id}`,
  lane: 0,
  slot,
  start,
  end: start + 10,
  kind: 'hit',
})

// One worker: both cores busy from its start to the run's end.
const allOne: Run = {
  bars: [
    warm(1),
    task('ui#test', 1, 0, 200, 800),
    task('web#build', 1, 0, 800, 1100),
    task('ui#build', 1, 1, 200, 350),
    task('web#test', 1, 1, 350, 800),
    task('ui#lint', 1, 1, 800, 950),
    task('web#lint', 1, 1, 950, 1100),
    waits(0, 1100),
  ],
  workers: 1,
  end: 1100,
}

// Two workers end with the longest path; a third would not end it sooner,
// so vx never starts it.
const allTwo: Run = {
  bars: [
    warm(1),
    warm(2),
    task('ui#build', 1, 0, 200, 350),
    task('web#test', 1, 0, 350, 800),
    task('ui#lint', 1, 1, 200, 350),
    task('web#lint', 1, 1, 350, 500),
    task('web#build', 1, 1, 500, 800),
    task('ui#test', 2, 0, 200, 800),
    waits(0, 800),
  ],
  workers: 2,
  end: 800,
}

// ui's tasks come from the cache in the CI job; web's fit one worker.
const webOne: Run = {
  bars: [
    hit('ui#build', 0, 0),
    hit('ui#test', 0, 10),
    hit('ui#lint', 0, 20),
    warm(1),
    task('web#test', 1, 0, 200, 650),
    task('web#build', 1, 1, 200, 500),
    task('web#lint', 1, 1, 500, 650),
    waits(30, 650),
  ],
  workers: 1,
  end: 650,
}

const none: Run = {
  bars: [
    hit('ui#build', 0, 0),
    hit('ui#test', 0, 10),
    hit('ui#lint', 0, 20),
    hit('web#build', 1, 0),
    hit('web#test', 1, 10),
    hit('web#lint', 1, 20),
  ],
  workers: 0,
  end: 30,
}

export const RUNS: Record<`${Push}-${1 | 2 | 3}`, Run> = {
  'all-1': allOne,
  'all-2': allTwo,
  'all-3': allTwo,
  'web-1': webOne,
  'web-2': webOne,
  'web-3': webOne,
  'none-1': none,
  'none-2': none,
  'none-3': none,
}

export const project = (id: string): string =>
  id.startsWith('@demo/ui') ? 'ui' : id.startsWith('@demo/web') ? 'web' : ''

// Every task on a longest path of tasks that wait on each other: no number
// of workers ends the run sooner.
export function longest(run: Run): Set<string> {
  const ms = new Map(run.bars.filter((b) => b.kind === 'task').map((b) => [b.id, b.end - b.start]))
  const before = (id: string) => (NEEDS[id] ?? []).filter((d) => ms.has(d))
  const after = (id: string) => [...ms.keys()].filter((x) => NEEDS[x]?.includes(id))
  const from = (id: string): number => ms.get(id)! + Math.max(0, ...after(id).map(from))
  const to = (id: string): number => ms.get(id)! + Math.max(0, ...before(id).map(to))
  const through = (id: string) => from(id) + to(id) - ms.get(id)!
  const top = Math.max(0, ...[...ms.keys()].map(through))
  return new Set([...ms.keys()].filter((id) => through(id) === top))
}

/** How many rows a lane's bars need. */
export const rows = (run: Run, lane: number): number =>
  Math.max(1, ...run.bars.filter((b) => b.lane === lane).map((b) => (b.slot ?? 0) + 1))

export const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`

/** A bar's words: a task's colour names its project, a restore's does not. */
export const words = (b: Bar): string =>
  b.kind === 'wait' ? b.id : b.kind === 'hit' ? b.id.replace('@demo/', '') : b.id.split('#')[1]!

/** Axis ticks for a run of `end` ms: a round step, at most five ticks. */
export function ticks(end: number): Array<[number, string]> {
  const step = [5, 10, 25, 50, 100, 250, 500, 1000].find((s) => end / s <= 4) ?? 1000
  const out: Array<[number, string]> = []
  for (let ms = 0; ms <= end * 0.95; ms += step)
    out.push([ms, step < 100 ? `${ms}ms` : `${ms / 1000}s`])
  return out
}
