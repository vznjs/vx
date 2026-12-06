// The run, one row per worker: its startup hatched, then one line per core
// with each task as a bar in its project's color, the critical path
// outlined. The row's header is the caller's (the worker's controls).

import { projectOf, type Scenario } from '../scenario.ts'
import {
  cannotRun,
  coresOf,
  place,
  type Lane,
  type Metrics,
  type Schedule,
  type Slot,
} from '../schedule.ts'

export interface TimelineView {
  readonly widthPx: number
  /** The time the width spans: one for every timeline shown together, so they share a scale. */
  readonly spanMs: number
  readonly colors: ReadonlyMap<string, string>
  /** The header of a worker's row. */
  readonly header: (lane: Lane, ran: number) => HTMLElement
  /** Whether the run asked `lane`: without onAsk, a worker it never asked draws no startup. */
  readonly asked: (lane: Lane) => boolean
  /** Ask worker `lane` at `at`: it joins its startup later. */
  readonly onAsk?: (lane: Lane, at: number) => void
  /** A task dropped on core `core` of worker `lane`; `at`, the time dropped at, orders it there. */
  readonly onMove?: (id: string, lane: string, at: number, core: number) => void
}

const ROW = 18
const LABEL_PX = 210
/** How near, on screen, a startup is pulled to a snap point. */
const MAGNET_PX = 5

const sec = (ms: number): string => `${+(ms / 1000).toFixed(3)} s`

/** Where each slot sits among its worker's cores: the lowest cores free for its whole span. */
function seats(
  slots: readonly Slot[],
  need: (id: string) => number,
  cores: number,
): Map<string, { at: number; n: number }> {
  const out = new Map<string, { at: number; n: number; start: number; free: number }>()
  // A run placed by the lab says each slot's row; the planner's is seated around them.
  const order = [...slots].sort(
    (a, b) =>
      Number(a.row === undefined) - Number(b.row === undefined) ||
      a.start - b.start ||
      a.id.localeCompare(b.id),
  )
  for (const x of order) {
    const n = Math.max(1, Math.ceil(need(x.id) - 1e-9))
    const beside = [...out.values()].filter(
      (o) => o.start < x.free - 1e-6 && x.start < o.free - 1e-6,
    )
    const free = (at: number): boolean => beside.every((o) => o.at + o.n <= at || at + n <= o.at)
    const spots = [0, ...beside.map((o) => o.at + o.n)].sort((a, b) => a - b)
    const want = x.row === undefined ? [] : [x.row]
    const at = [...want, ...spots].find((a) => a + n <= cores && free(a)) ?? spots.find(free)!
    out.set(x.id, { at, n, start: x.start, free: x.free })
  }
  return out
}

export function renderTimeline(
  host: HTMLElement,
  s: Scenario,
  sched: Schedule,
  m: Metrics,
  view: TimelineView,
): void {
  const spanMs = view.spanMs
  const px = view.widthPx / spanMs
  const x = (ms: number): number => ms * px
  const critical = new Set(m.criticalPath)
  host.innerHTML = ''
  const tl = document.createElement('div')
  tl.className = 'tl'
  host.appendChild(tl)

  const axis = document.createElement('div')
  axis.className = 'axis'
  axis.style.width = `${view.widthPx}px`
  const step = niceStep(spanMs / Math.max(1, view.widthPx / 90))
  for (let t = 0; t <= spanMs; t += step) {
    const sp = document.createElement('span')
    sp.style.left = `${x(t)}px`
    sp.textContent = sec(t)
    axis.appendChild(sp)
  }
  tl.appendChild(axis)

  const need = (id: string): number => {
    const t = s.tasks.find((u) => u.id === id)
    return t === undefined ? 1 : coresOf(t)
  }
  const tracks = new Map<HTMLElement, Lane>()
  const ghost = document.createElement('div')
  ghost.className = 'ghost'
  for (const lane of sched.lanes) {
    const mine = sched.slots.filter((sl) => sl.worker === lane.id)
    const seat = seats(mine, need, lane.cores)
    // A worker no task runs on is no worker yet: one thin row to drop a task on, no startup.
    const unasked = !view.asked(lane)
    const rows = unasked ? 1 : Math.max(lane.cores, ...[...seat.values()].map((v) => v.at + v.n))
    const el = document.createElement('div')
    el.className = 'lane'
    const head = view.header(lane, mine.length)
    head.classList.add('label')
    el.appendChild(head)
    const track = document.createElement('div')
    track.className = 'track'
    track.style.width = `${view.widthPx}px`
    track.style.height = `${rows * ROW + 4}px`
    tracks.set(track, lane)
    // Yours draws every worker's startup, asked or not, so any of them can be moved.
    if (unasked) {
      track.classList.add('unasked')
      track.textContent = 'not asked: drop a task here to ask it'
    } else {
      const up = document.createElement('div')
      up.className = 'startup'
      const joined = lane.joinAt ?? lane.leaveAt
      up.style.left = `${x(lane.spawnAt)}px`
      up.style.width = `${Math.max(2, x(joined - lane.spawnAt))}px`
      up.title = `${lane.id}: asked at ${sec(lane.spawnAt)}, joined at ${sec(joined)}, left at ${sec(lane.leaveAt)}`
      track.appendChild(up)
      if (view.onAsk !== undefined && lane.joinAt !== undefined) {
        // Asked sooner or later: the startup follows the pointer, free to land anywhere
        // from 0; within MAGNET_PX it snaps so the worker joins as another worker's task
        // ends, or its last task ends on the line or the run's end.
        up.classList.add('movable')
        const startup = lane.joinAt - lane.spawnAt
        const asks = [
          ...sched.slots
            .filter((o) => o.worker !== lane.id)
            .flatMap((o) => [o.free - startup, o.end - startup]),
          ...(mine.length > 0
            ? [m.lineMs, sched.endMs].map((e) => lane.spawnAt + e - lane.leaveAt)
            : []),
        ].filter((a) => a >= 0)
        drag(up, (dx, _dy, _y, done) => {
          const free = Math.max(0, lane.spawnAt + dx / px)
          const near = asks
            .filter((a) => Math.abs(a - free) * px <= MAGNET_PX)
            .sort((a, b) => Math.abs(a - free) - Math.abs(b - free))[0]
          const at = near ?? free
          up.classList.toggle('snapped', !done && near !== undefined)
          up.style.left = `${x(at)}px`
          up.textContent = done ? '' : `ask ${sec(at)} · join ${sec(at + startup)}`
          if (done) view.onAsk!(lane, at)
        })
      }
    }
    for (let c = 0; c < (unasked ? 0 : lane.cores); c++) {
      const core = document.createElement('div')
      core.className = 'core'
      core.style.top = `${2 + c * ROW}px`
      track.appendChild(core)
    }
    // A worker closes once its last task is done: past its leave the row is shut, and
    // any time it stayed with no task left is marked idle (held, so counted in CPU).
    if (view.asked(lane)) {
      const lastEnd = Math.max(lane.joinAt ?? lane.spawnAt, ...mine.map((sl) => sl.end))
      if (lane.lost === true) {
        // Lost mid-task: its task ran again on another worker, so the time here was work, not idle.
        const lost = document.createElement('div')
        lost.className = 'lost-tail'
        lost.style.left = `${x(lastEnd)}px`
        lost.style.width = `${x(lane.leaveAt - lastEnd)}px`
        lost.textContent = `lost at ${sec(lane.leaveAt)}`
        lost.title = `${lane.id} was lost at ${sec(lane.leaveAt)}; what it ran then ran again on another worker`
        track.appendChild(lost)
      } else if (lane.leaveAt - lastEnd > 1) {
        const idle = document.createElement('div')
        idle.className = 'idle-tail'
        idle.style.left = `${x(lastEnd)}px`
        idle.style.width = `${x(lane.leaveAt - lastEnd)}px`
        idle.title = `${lane.id} stayed ${sec(lane.leaveAt - lastEnd)} with no task left`
        idle.textContent = `idle ${sec(lane.leaveAt - lastEnd)}`
        track.appendChild(idle)
      }
      const off = document.createElement('div')
      off.className = 'closed'
      off.style.left = `${x(lane.leaveAt)}px`
      off.title = `${lane.id} closed at ${sec(lane.leaveAt)}`
      track.appendChild(off)
    }
    for (const sl of mine) {
      const { at: row, n } = seat.get(sl.id)!
      const bar = document.createElement('div')
      bar.className = `task${critical.has(sl.id) ? ' critical' : ''}${row + n > lane.cores ? ' over' : ''}`
      bar.style.left = `${x(sl.start)}px`
      bar.style.width = `${Math.max(3, x(sl.end - sl.start))}px`
      bar.style.top = `${2 + row * ROW}px`
      bar.style.height = `${n * ROW - 2}px`
      bar.style.background = view.colors.get(projectOf(sl.id)) ?? '#888'
      bar.textContent = sl.id
      bar.title = `${sl.id}\n${sec(sl.start)} → ${sec(sl.end)} on ${lane.id}`
      track.appendChild(bar)
      // The bar follows the pointer; the ghost shows where it lands: the run placed again
      // with it on the core under the bar, every task at its earliest. A worker it can
      // never run on (too few cores, never joins) refuses it.
      if (view.onMove === undefined) continue
      let last = ''
      let landed: number | string = 0
      const land = (to: Lane, at: number, core: number): number | string => {
        const key = `${to.id}:${at}:${core}`
        if (key === last) return landed
        last = key
        landed =
          cannotRun(s, to, sl.id) ??
          place(s, {
            ...sched,
            slots: sched.slots.map((o) =>
              o.id === sl.id ? { ...o, worker: to.id, start: at, core } : o,
            ),
          }).slots.find((o) => o.id === sl.id)!.start
        return landed
      }
      let top0 = 0
      bar.addEventListener('pointerdown', () => {
        top0 = bar.getBoundingClientRect().top
      })
      drag(bar, (dx, dy, y, done) => {
        bar.style.transform = done ? '' : `translate(${dx}px, ${dy}px)`
        bar.classList.toggle('dragging', !done)
        const over = trackAt(tracks, y) ?? track
        const to = tracks.get(over)!
        const at = Math.max(0, sl.start + dx / px)
        const top = over.getBoundingClientRect().top + 2
        const core = Math.max(0, Math.min(to.cores - n, Math.round((top0 + dy - top) / ROW)))
        const where = land(to, at, core)
        ghost.remove()
        if (!done) {
          ghost.classList.toggle('no', typeof where === 'string')
          ghost.style.left = `${x(typeof where === 'string' ? at : where)}px`
          ghost.style.width = bar.style.width
          ghost.style.top = `${2 + core * ROW}px`
          ghost.style.height = bar.style.height
          ghost.textContent = typeof where === 'string' ? where : `${sec(where)} · ${to.id}`
          over.appendChild(ghost)
          return
        }
        if (typeof where === 'number') view.onMove!(sl.id, to.id, at, core)
      })
    }
    el.appendChild(track)
    tl.appendChild(el)
  }

  const marker = (ms: number, cls: string, text: string): void => {
    const mk = document.createElement('div')
    mk.className = `marker ${cls}`
    mk.style.left = `${LABEL_PX + x(ms)}px`
    mk.style.top = '18px'
    mk.innerHTML = `<span>${text}</span>`
    tl.appendChild(mk)
  }
  marker(m.lineMs, 'line', `ideal ${sec(m.lineMs)}`)
  marker(sched.endMs, 'end', `end ${sec(sched.endMs)}`)
}

function trackAt(tracks: Map<HTMLElement, Lane>, y: number): HTMLElement | undefined {
  for (const t of tracks.keys()) {
    const r = t.getBoundingClientRect()
    if (y >= r.top - 2 && y <= r.bottom + 2) return t
  }
  return undefined
}

/** Calls `on` with the pointer's offset and y while it drags `el`, then once more when dropped. */
function drag(
  el: HTMLElement,
  on: (dx: number, dy: number, y: number, done: boolean) => void,
): void {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    el.setPointerCapture(e.pointerId)
    const x0 = e.clientX
    const y0 = e.clientY
    let moved = false
    const move = (ev: PointerEvent): void => {
      moved = true
      on(ev.clientX - x0, ev.clientY - y0, ev.clientY, false)
    }
    const up = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (moved) on(ev.clientX - x0, ev.clientY - y0, ev.clientY, true)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  })
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(1e-3, raw)))
  for (const k of [1, 2, 5, 10]) if (k * p >= raw) return k * p
  return 10 * p
}
