// A run per worker, as the docs' DTE timeline draws one: the hatched
// startup, then each task as a bar in its project's color, the critical
// path outlined, one row per core. Red spans: the worker online with nothing to run.

import { projectOf, type Scenario } from '../scenario.ts'
import {
  coresOf,
  canRun,
  place,
  type Lane,
  type Metrics,
  type Schedule,
  type Slot,
} from '../schedule.ts'

export interface TimelineView {
  /** The ms the width stands for, the same for every timeline on the page. */
  readonly spanMs: number
  readonly widthPx: number
  readonly colors: ReadonlyMap<string, string>
  /** Drag to change: the task's new worker, and the time dropped at, which orders it among the rest. */
  readonly onMove?: (id: string, worker: string, at: number, core: number) => void
  readonly onRemoveLane?: (id: string) => void
  /** Ask worker `lane` at `at` instead: it joins its startup later. */
  readonly onAsk?: (lane: Lane, at: number) => void
  /** Set the cores of a worker's kind (`size`), every worker of it. */
  readonly onLaneCores?: (lane: Lane, cores: number) => void
}

const ROW = 18
/** How near, on screen, a join is pulled to a task's end. */
const MAGNET_PX = 5

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

const sec = (ms: number): string => `${+(ms / 1000).toFixed(3)} s`

/**
 * Where each slot sits among its worker's cores: `at`, the first core it
 * takes, and `n`, how many it books: the core it was dropped on where that
 * is free for its whole span, else the lowest free one. One booked beyond the worker's cores sits below them.
 */
function seats(
  slots: readonly Slot[],
  need: (id: string) => number,
  cores: number,
): Map<string, { at: number; n: number }> {
  const out = new Map<string, { at: number; n: number; start: number; end: number }>()
  // A run placed here says its rows; a run from the planner is seated around them.
  const order = [...slots].sort(
    (a, b) =>
      Number(a.row === undefined) - Number(b.row === undefined) ||
      a.start - b.start ||
      a.id.localeCompare(b.id),
  )
  for (const x of order) {
    const n = need(x.id)
    const beside = [...out.values()].filter((o) => o.start < x.end - 1e-6 && x.start < o.end - 1e-6)
    const free = (at: number): boolean =>
      beside.every((o) => o.at + o.n <= at + 1e-9 || at + n <= o.at + 1e-9)
    const spots = [0, ...beside.map((o) => o.at + o.n)].sort((a, b) => a - b)
    const want = x.row === undefined ? [] : [x.row]
    const at =
      [...want, ...spots].find((a) => a + n <= cores + 1e-9 && free(a)) ?? spots.find(free)!
    out.set(x.id, { at, n, start: x.start, end: x.end })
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
  const px = view.widthPx / view.spanMs
  const x = (ms: number): number => ms * px
  const editable = view.onMove !== undefined
  const critical = new Set(m.criticalPath)
  host.innerHTML = ''
  const tl = document.createElement('div')
  tl.className = `tl${editable ? ' editable' : ''}`
  host.appendChild(tl)

  const axis = document.createElement('div')
  axis.className = 'axis'
  axis.style.width = `${view.widthPx}px`
  const step = niceStep(view.spanMs / Math.max(1, view.widthPx / 90))
  for (let t = 0; t <= view.spanMs; t += step) {
    const sp = document.createElement('span')
    sp.style.left = `${x(t)}px`
    sp.textContent = sec(t)
    axis.appendChild(sp)
  }
  tl.appendChild(axis)

  const byLane = new Map<string, Slot[]>()
  for (const sl of sched.slots) byLane.set(sl.worker, [...(byLane.get(sl.worker) ?? []), sl])
  const tracks = new Map<HTMLElement, Lane>()
  const ghost = document.createElement('div')
  ghost.className = 'ghost'

  for (const lane of sched.lanes) {
    const mine = byLane.get(lane.id) ?? []
    const need = (id: string): number => {
      const t = s.tasks.find((u) => u.id === id)
      return t === undefined ? 1 : coresOf(t)
    }
    const seat = seats(mine, need, lane.cores)
    const n = Math.max(lane.cores, ...[...seat.values()].map((v) => v.at + v.n))
    const el = document.createElement('div')
    el.className = 'lane'
    const label = document.createElement('div')
    label.className = 'label'
    const empty = lane.joinAt !== undefined && mine.length === 0
    const cores =
      view.onLaneCores === undefined
        ? String(lane.cores)
        : `<input type="number" class="cores" min="1" step="1" value="${lane.cores}" aria-label="${esc(lane.id)} cores">`
    label.innerHTML = `<span${empty ? ' class="bad"' : ''}>${esc(lane.id)}</span><small>${cores} cores${
      lane.cancelled === true
        ? ' · cancelled'
        : lane.lost === true
          ? ' · lost'
          : empty
            ? ' · <b class="bad">empty</b>'
            : ''
    }</small>`
    const input = label.querySelector<HTMLInputElement>('input.cores')
    if (input !== null)
      input.onchange = () => {
        const n = Number(input.value)
        if (n >= 1) view.onLaneCores!(lane, n)
      }
    if (editable && mine.length === 0 && view.onRemoveLane !== undefined) {
      const rm = document.createElement('button')
      rm.textContent = 'remove'
      rm.onclick = () => view.onRemoveLane!(lane.id)
      label.appendChild(rm)
    }
    el.appendChild(label)
    const track = document.createElement('div')
    track.className = 'track'
    track.style.width = `${view.widthPx}px`
    track.style.height = `${n * ROW + 4}px`
    tracks.set(track, lane)

    if (lane.joinAt !== undefined) {
      const on = document.createElement('div')
      on.className = 'online'
      on.style.left = `${x(lane.joinAt)}px`
      on.style.width = `${Math.max(0, x(lane.leaveAt - lane.joinAt))}px`
      track.appendChild(on)
    }
    for (const g of m.gaps)
      if (g.worker === lane.id) {
        const gap = document.createElement('div')
        gap.className = 'gap'
        gap.style.left = `${x(g.from)}px`
        gap.style.width = `${Math.max(1, x(g.to - g.from))}px`
        gap.title = `${lane.id} idle ${sec(g.from)} to ${sec(g.to)} (${sec(g.to - g.from)})`
        track.appendChild(gap)
      }
    const up = document.createElement('div')
    up.className = 'startup'
    const joined = lane.joinAt ?? lane.leaveAt
    up.style.left = `${x(lane.spawnAt)}px`
    up.style.width = `${Math.max(2, x(joined - lane.spawnAt))}px`
    up.title = `${lane.id}: asked at ${sec(lane.spawnAt)}, ${
      lane.joinAt === undefined
        ? `cancelled at ${sec(lane.leaveAt)}`
        : `joined at ${sec(lane.joinAt)}`
    }, left at ${sec(lane.leaveAt)}`
    track.appendChild(up)
    if (view.onAsk !== undefined && lane.joinAt !== undefined) {
      // Ask the worker sooner or later: it follows the pointer, its tasks are placed on drop.
      up.classList.add('movable')
      const startup = lane.joinAt - lane.spawnAt
      // Asks the magnet pulls to: the join on another worker's task end, so the first task
      // starts as that one ends; and the whole worker shifted so its last task ends on the
      // line or the run's end.
      const last = lane.leaveAt
      const asks = [
        ...sched.slots
          .filter((o) => o.worker !== lane.id)
          .flatMap((o) => [o.free - startup, o.end - startup]),
        ...(byLane.get(lane.id)?.length
          ? [m.lineMs, sched.endMs].map((e) => lane.spawnAt + e - last)
          : []),
      ].filter((a) => a >= 0)
      drag(up, (dx, _dy, _y, done) => {
        // Within MAGNET_PX of one of `asks` it snaps there; elsewhere it lands where dropped.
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
    // Every core drawn, busy or not, so a free core shows.
    for (let c = 0; c < lane.cores; c++) {
      const core = document.createElement('div')
      core.className = 'core'
      core.style.top = `${2 + c * ROW}px`
      track.appendChild(core)
    }

    for (const sl of mine) {
      const t = s.tasks.find((u) => u.id === sl.id)
      const { at: r, n: k } = seat.get(sl.id)!
      const bar = document.createElement('div')
      bar.className = `task${critical.has(sl.id) ? ' critical' : ''}`
      bar.style.left = `${x(sl.start)}px`
      bar.style.width = `${Math.max(3, x(sl.end - sl.start))}px`
      bar.style.top = `${2 + r * ROW}px`
      bar.style.height = `${k * ROW - 2}px`
      if (r + k > lane.cores + 1e-9) bar.classList.add('over')
      bar.style.background = view.colors.get(projectOf(sl.id)) ?? '#888'
      bar.textContent = sl.id
      if (sl.end > sl.free) {
        const save = document.createElement('div')
        save.className = 'save'
        save.style.width = `${x(sl.end - sl.free)}px`
        bar.appendChild(save)
      }
      const known = t?.known === undefined ? t?.ran?.ms : t.known === null ? undefined : t.known.ms
      bar.title = [
        sl.id,
        `${sec(sl.start)} → ${sec(sl.end)} on ${sl.worker}`,
        `took ${sec(sl.free - sl.start)}${sl.end > sl.free ? ` + ${sec(sl.end - sl.free)} save` : ''}`,
        `history: ${known === undefined ? 'none' : sec(known)} · ${t?.ran?.cores ?? 1} cores`,
      ].join('\n')
      track.appendChild(bar)
      if (editable) {
        // Where the drop lands: the whole run placed again with this task on the core
        // under the pointer, every task at its earliest. The pointer's time only says
        // who goes first on that core; nothing waits while its core is free.
        let last = ''
        let at: number | undefined
        const land = (lane2: Lane, hint: number, core: number): number | undefined => {
          const key = `${lane2.id}:${hint}:${core}`
          if (key === last) return at
          last = key
          at = !canRun(s, lane2, sl.id)
            ? undefined
            : place(s, {
                ...sched,
                slots: sched.slots.map((o) =>
                  o.id === sl.id ? { ...o, worker: lane2.id, start: hint, core } : o,
                ),
              }).slots.find((o) => o.id === sl.id)!.start
          return at
        }
        let top0 = 0
        bar.addEventListener('pointerdown', () => {
          top0 = bar.getBoundingClientRect().top
        })
        drag(bar, (dx, dy, y, done) => {
          bar.style.transform = done ? '' : `translate(${dx}px, ${dy}px)`
          bar.classList.toggle('dragging', !done)
          const over = trackAt(tracks, y) ?? track
          const lane2 = tracks.get(over)!
          const hint = Math.max(0, sl.start + dx / px)
          // The bar's top edge picks the core, as the bar is held.
          const top = over.getBoundingClientRect().top + 2
          const core = Math.max(0, Math.min(lane2.cores - k, Math.round((top0 + dy - top) / ROW)))
          const to = land(lane2, hint, core)
          for (const tr of tracks.keys()) tr.classList.toggle('drop', !done && tr === over)
          ghost.remove()
          if (!done) {
            ghost.classList.toggle('no', to === undefined)
            ghost.style.left = `${x(to ?? lane2.spawnAt)}px`
            ghost.style.width = bar.style.width
            ghost.style.top = `${2 + core * ROW}px`
            ghost.style.height = bar.style.height
            ghost.textContent =
              to === undefined ? `can't run on ${lane2.id}` : `${sec(to)} · ${lane2.id}`
            over.appendChild(ghost)
            return
          }
          if (to !== undefined) view.onMove!(sl.id, lane2.id, hint, core)
        })
      }
    }
    el.appendChild(track)
    tl.appendChild(el)
  }

  const markers = (ms: number, cls: string, text: string): void => {
    const mk = document.createElement('div')
    mk.className = `marker ${cls}`
    mk.style.left = `${130 + x(ms)}px`
    mk.style.top = '18px'
    mk.innerHTML = `<span>${text}</span>`
    tl.appendChild(mk)
  }
  markers(m.lineMs, 'line', `line ${sec(m.lineMs)}`)
  markers(sched.endMs, 'end', `end ${sec(sched.endMs)}`)
}

function trackAt(tracks: Map<HTMLElement, Lane>, y: number): HTMLElement | undefined {
  for (const t of tracks.keys()) {
    const r = t.getBoundingClientRect()
    if (y >= r.top - 2 && y <= r.bottom + 2) return t
  }
  return undefined
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, raw)))
  for (const k of [1, 2, 5, 10]) if (k * p >= raw) return k * p
  return 10 * p
}

/** Calls `on` with the pointer's x offset and y while it drags `el`, then once more with done. */
function drag(
  el: HTMLElement,
  on: (dx: number, dy: number, y: number, done: boolean) => void,
): void {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault()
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
