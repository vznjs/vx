// The caching picture's data: four build tasks of the story workspace and
// three runs of them. Ideal example values, not a recorded run (M 12-07:
// docs views show the idea, not a measurement). Times are seconds.

export type Kind = 'run' | 'hit'

export interface Bar {
  task: string
  start: number
  end: number
  kind: Kind
}

export interface Step {
  name: string
  /** What the reader did before this run, shown as a shell comment. */
  did: string
  /** The one sentence the step proves. */
  say: string
  bars: Bar[]
}

export const TASKS = ['ui#build', 'web#build', 'admin#build', 'api#build'] as const

/** The axis every step shares, so the runs compare by length. */
export const AXIS_END = 7.5

/** A cache hit: vx copies the outputs back instead of running the command. */
const HIT = 0.1

const run = (task: string, start: number, end: number): Bar => ({ task, start, end, kind: 'run' })
const hit = (task: string, start: number): Bar => ({ task, start, end: start + HIT, kind: 'hit' })

export const STEPS: Step[] = [
  {
    name: 'First run',
    did: 'first run',
    say: 'Every task runs, ui first, since web and admin depend on it.',
    bars: [
      run('ui#build', 0, 3),
      run('web#build', 3, 7),
      run('admin#build', 3, 5.5),
      run('api#build', 0, 2),
    ],
  },
  {
    name: 'Run again',
    did: 'nothing changed',
    say: 'Nothing changed, so no task runs. vx puts back what each one made.',
    bars: [hit('ui#build', 0), hit('web#build', HIT), hit('admin#build', HIT), hit('api#build', 0)],
  },
  {
    name: 'Edit a file',
    did: 'after editing api/src/index.ts',
    say: 'Only api read the file you changed, so only api runs.',
    bars: [
      hit('ui#build', 0),
      hit('web#build', HIT),
      hit('admin#build', HIT),
      run('api#build', 0, 2),
    ],
  },
]

/** When a run ends: its last bar's end. */
export const wall = (step: Step): number => Math.max(...step.bars.map((b) => b.end))

export const seconds = (s: number): string => `${s.toFixed(1)} s`

/** Axis ticks, in seconds. */
export const TICKS = [0, 1, 2, 3, 4, 5, 6, 7]

export const pct = (s: number): string => `${((s / AXIS_END) * 100).toFixed(3)}%`
