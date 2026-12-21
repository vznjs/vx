// A run's result as a picture, in place of its terminal output: where the
// bytes went (the files the task reads, the tool, the folder it writes, the
// cache) and the word vx ended with. Terminal output changes with every tool
// and release; this says only what the reader needs. `RunResult.astro` draws it.

/** The word vx prints at the end of a task's line. */
export type Outcome = 'success' | 'up-to-date' | 'restored-local' | 'failed'

export type Part = 'src' | 'run' | 'out' | 'cache'

export interface Result {
  id: string
  /** The task, as vx names it. */
  task: string
  /** The folder the task reads, the tool it runs, the folder it writes. */
  reads: string
  tool: string
  writes: string
  outcome: Outcome
  /** The task's time, from a real run. */
  ms: number
  /** The longest run of the set, so pictures beside each other share one bar scale. */
  scale: number
  /** What each part did. */
  src: { state: 'same' | 'edited' }
  run: { state: 'ran' | 'skipped' | 'failed' }
  out: { state: 'written' | 'kept' | 'copied' | 'gone' }
  cache: { state: 'stored' | 'found' }
  /** The parts the step is about: they take the accent, the rest stays grey. */
  focus: Part[]
  /** One sentence for a reader who cannot see the picture. */
  label: string
}

/** Whether the tool did the work; a cache step's bar takes the accent. */
export const fromCache = (r: Result): boolean => r.run.state === 'skipped'

/** The time bar's length, at least a sliver so a 5 ms run is seen. */
export const barPct = (r: Result): string => `${Math.max(2, (r.ms / r.scale) * 100).toFixed(1)}%`

/** The words under each part. */
export const SAYS = {
  src: { same: 'unchanged', edited: 'edited' },
  run: { ran: 'ran', skipped: 'did not run', failed: 'failed' },
  out: { written: 'written', kept: 'already right', copied: 'copied back', gone: 'gone' },
  cache: { stored: 'stored', found: 'key found' },
} as const

/** Which way the line between the output folder and the cache points. */
export const cacheFlow = (r: Result): 'store' | 'restore' | 'none' =>
  r.cache.state === 'stored' ? 'store' : r.out.state === 'copied' ? 'restore' : 'none'

const ui = {
  task: '@demo/ui#build',
  reads: 'src/',
  tool: 'vite build',
  writes: 'dist/',
  scale: 231,
} as const

// Caching walkthrough: one build, four runs. Times and words from the run
// the page recorded.
export const cachingRuns: Result[] = [
  {
    ...ui,
    id: 'first-run',
    focus: ['cache'],
    outcome: 'success',
    ms: 185,
    src: { state: 'same' },
    run: { state: 'ran' },
    out: { state: 'written' },
    cache: { state: 'stored' },
    label:
      'First run: vite build ran, wrote dist/, and vx stored dist/ in the cache. success, 185 ms.',
  },
  {
    ...ui,
    id: 'run-again',
    focus: ['out', 'cache'],
    outcome: 'up-to-date',
    ms: 5,
    src: { state: 'same' },
    run: { state: 'skipped' },
    out: { state: 'kept' },
    cache: { state: 'found' },
    label:
      'Run again: vx found the key, dist/ is already what it stored, so vite did not run. up-to-date, 5 ms.',
  },
  {
    ...ui,
    id: 'dist-deleted',
    focus: ['out', 'cache'],
    outcome: 'restored-local',
    ms: 10,
    src: { state: 'same' },
    run: { state: 'skipped' },
    out: { state: 'copied' },
    cache: { state: 'found' },
    label:
      'After deleting dist/: vx found the key and copied dist/ back from the cache; vite did not run. restored-local, 10 ms.',
  },
  {
    ...ui,
    id: 'src-edited',
    focus: ['src'],
    outcome: 'success',
    ms: 231,
    src: { state: 'edited' },
    run: { state: 'ran' },
    out: { state: 'written' },
    cache: { state: 'stored' },
    label:
      'After editing src/index.ts: a new key, so vite build ran, wrote dist/, and vx stored it. success, 231 ms.',
  },
]

/** A task's row in a run's result (`RunTable.astro`), with the word vx ended
 *  it with. A plan (`--dry`) has only `run` and `cached`. */
export type Status =
  | 'success'
  | 'up-to-date'
  | 'restored-local'
  | 'restored-remote'
  | 'failed'
  /** Failed on a code its `exec.allowFailures` allows: it fails no run. */
  | 'allowed'
  | 'aborted'
  | 'skipped'
  | 'run'
  | 'cached'
  /** A persistent task (a server). */
  | 'running'
  | 'stopped'
  /** A task with no command: nothing to run. */
  | 'noop'

export interface Row {
  task: string
  status: Status
  /** The task's time, from a real run; none in a plan or for a task vx ran quietly. */
  ms?: number
  /** The command it ran, where the page is about the command. */
  cmd?: string
  /** The worker it ran on, and its CPU, in a run with distributed task execution. */
  worker?: string
  cpu?: string
  /** Its cache key, where the page is about keys. */
  key?: string
  /** How many tasks wait on it. */
  blocks?: number
  /** A line of its log, where the page is about what it printed. */
  log?: string[]
  /** Why the task is in the run (`--affected`), in vx's words. */
  why?: string
  /** What the sandbox refused, in vx's words, and the grant that fixes it. */
  violations?: string[]
  fix?: string
  /** The lines that say why it failed, trimmed from its log. */
  error?: string[]
}

/** The look of a status: work, from the cache, failed, or did not happen. */
export const statusTone = (s: Status): 'ink' | 'accent' | 'danger' | 'warn' | 'idle' =>
  s === 'failed'
    ? 'danger'
    : s === 'allowed'
      ? 'warn'
      : s === 'aborted' || s === 'skipped' || s === 'noop'
        ? 'idle'
        : s === 'up-to-date' || s.startsWith('restored') || s === 'cached'
          ? 'accent'
          : 'ink'

/** The word vx ends a row's task with. */
export const statusWord = (s: Status): string => (s === 'allowed' ? 'failed (allowed)' : s)

/** The time as vx prints it. */
export const showMs = (ms: number): string =>
  ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`

/** The head's count: what ran, what came from the cache, what failed. */
export const tally = (rows: Row[]): string => {
  const n = (t: ReturnType<typeof statusTone>) =>
    rows.filter((r) => statusTone(r.status) === t).length
  const plan = rows.some((r) => r.status === 'run' || r.status === 'cached')
  const parts = [
    [n('ink'), plan ? 'would run' : 'ran'],
    [n('accent'), 'from cache'],
    [n('danger'), 'failed'],
    [n('warn'), 'failed (allowed)'],
    [
      n('idle'),
      rows.some((r) => r.status === 'aborted')
        ? 'aborted'
        : rows.some((r) => r.status === 'noop')
          ? 'no-op'
          : 'skipped',
    ],
  ] as const
  return parts
    .filter(([k]) => k > 0)
    .map(([k, w]) => `${k} ${w}`)
    .join(' · ')
}

// Quickstart walkthrough: the reader's own app, built three times.
const app = {
  task: 'my-app#build',
  reads: 'src/',
  tool: 'vite build',
  writes: 'dist/',
  scale: 626,
} as const
export const quickstartRuns: Result[] = [
  {
    ...cachingRuns[0]!,
    ...app,
    id: 'qs-first',
    ms: 626,
    label:
      'First run: vite build ran, wrote dist/, and vx stored dist/ in the cache. success, 626 ms.',
  },
  {
    ...cachingRuns[1]!,
    ...app,
    id: 'qs-again',
    ms: 5,
    label:
      'Second run: vx found the key and dist/ is already what it stored, so vite did not run. up-to-date, 5 ms.',
  },
  {
    ...cachingRuns[2]!,
    ...app,
    id: 'qs-restore',
    ms: 10,
    label:
      'After deleting dist/: vx found the key and copied dist/ back from the cache; vite did not run. restored-local, 10 ms.',
  },
]

/** A run with distributed task execution's worker, as its workers line says. */
export interface Worker {
  name: string
  state: 'stopped' | 'left'
  done: number
  tasks?: string[]
}
