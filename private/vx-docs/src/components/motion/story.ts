// The docs' motion pictures: a run drawn as itself, lanes of bars on one
// time axis, played step by step (plan: claude.ai/artifact/K7hdK2zJoX5EcTjbxZWZGU).
// Each story proves one claim; each step changes one thing. Values are
// ideal examples, not recorded runs (M 12-07).
//
// A bar's kind is its job, and its colour follows the job:
//   run     grey: work the run does
//   focus   accent: the work the claim is about (the critical chain)
//   hit     accent sliver: a result from the cache, labelled
//   start   hatched: a machine starting, no task yet
//   ghost   faint: what an earlier step ran, for comparison
//   past    faint: what this step ran before its last change

export type Kind = 'run' | 'focus' | 'hit' | 'start' | 'ghost' | 'past'

export interface Bar {
  row: number
  start: number
  end: number
  kind: Kind
  /** Words inside the bar, when it is wide enough. */
  label?: string
  /** Words right of the bar, such as "from cache". */
  tag?: string
}

export interface Mark {
  at: number
  label: string
}

export interface Step {
  name: string
  /** The command line's shell comment: what happened before this run. */
  did: string
  /** The one sentence the step proves. */
  say: string
  bars: Bar[]
  /** Vertical lines with a label, such as a file save. */
  marks?: Mark[]
  /** A shaded span from this run's end to an earlier one's, labelled. */
  saved?: { to: number; label: string }
  /** Where the playhead starts, when the step follows on from the last. */
  from?: number
  /** The headline; the run's end when absent. */
  metric?: string
}

export interface Story {
  id: string
  /** The command every step runs, shown with its comment. */
  command: string
  rows: string[]
  axis: { end: number; ticks: number[]; unit: string }
  /** The headline's label. */
  metricLabel: string
  steps: Step[]
  caption: string
}

/** Bars the run itself draws (not ghosts or what came before). */
export const live = (b: Bar): boolean => b.kind !== 'ghost' && b.kind !== 'past'

/** When a step's run ends: its last live bar's end, or its last mark. */
export const ends = (step: Step): number =>
  Math.max(0, ...step.bars.filter(live).map((b) => b.end), ...(step.marks ?? []).map((m) => m.at))

export const amount = (n: number, unit: string): string => `${n.toFixed(1)} ${unit}`

export const metric = (story: Story, step: Step): string =>
  step.metric ?? amount(ends(step), story.axis.unit)

export const pct = (v: number, axis: number): string => `${((v / axis) * 100).toFixed(3)}%`

// The narrowest plot a story gets, in px, on a phone and wider (measured at
// 390 and 1280 px viewports), and a label's width at 11px mono.
const PLOT_PX = { phone: 270, wide: 500 }
const labelPx = (label: string): number => label.length * 6.7 + 15

/** Where a bar's label fits whole: everywhere, only wider than a phone, or nowhere. */
function barFit(story: Story, b: Bar): 'all' | 'wide' | 'none' {
  const share = (b.end - b.start) / story.axis.end
  const need = labelPx(b.label ?? '')
  if (share * PLOT_PX.phone >= need) return 'all'
  return share * PLOT_PX.wide >= need ? 'wide' : 'none'
}
const RANK = { all: 2, wide: 1, none: 0 } as const

/** Where a step's labels show: all of them or none, so no bar reads as unnamed beside named ones. */
export function labelFit(story: Story, step: Step): 'all' | 'wide' | 'none' {
  let fit: 'all' | 'wide' | 'none' = 'all'
  for (const b of step.bars) {
    if (b.label === undefined) continue
    const f = barFit(story, b)
    if (RANK[f] < RANK[fit]) fit = f
  }
  return fit
}

/** One lane's bars as HTML, `t` units into the step's run. */
export function laneHtml(story: Story, step: Step, row: number, t: number): string {
  const done = t >= ends(step)
  const end = story.axis.end
  const fit = labelFit(story, step)
  return step.bars
    .filter((b) => b.row === row)
    .map((b) => {
      const grown = live(b) ? Math.max(0, Math.min(t, b.end) - b.start) : b.end - b.start
      const seen = !live(b) || t > b.start || done
      // A labelled bar keeps its height when its words do not fit.
      const label =
        b.label === undefined
          ? ''
          : fit === 'none'
            ? '<span class="lbl"></span>'
            : `<span class="lbl${fit === 'wide' ? ' wide' : ''}">${b.label}</span>`
      const tag =
        b.tag === undefined
          ? ''
          : `<span class="tag"${done ? '' : ' data-off'} style="left:${pct(b.end, end)}">${b.tag}</span>`
      return (
        `<span class="bar ${b.kind}" data-s="${b.start}" data-e="${b.end}"${seen ? '' : ' data-off'}` +
        ` style="left:${pct(b.start, end)};width:${pct(grown, end)}">${label}</span>${tag}`
      )
    })
    .join('')
}

/** The saved span's position, from the step's end to the earlier end. */
export const savedStyle = (story: Story, step: Step): string => {
  const from = ends(step)
  const to = step.saved?.to ?? from
  return `left:${pct(from, story.axis.end)};width:${pct(Math.max(0, to - from), story.axis.end)}`
}

/** The step's marks, each shown once the playhead reaches it. */
export const marksHtml = (story: Story, step: Step, t: number): string =>
  (step.marks ?? [])
    .map(
      (m) =>
        `<span class="st-mark" data-at="${m.at}"${t >= m.at ? '' : ' data-off'} style="left:${pct(m.at, story.axis.end)}"><span>${m.label}</span></span>`,
    )
    .join('')
