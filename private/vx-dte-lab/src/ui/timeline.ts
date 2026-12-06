// A run per worker, as the docs' DTE timeline draws one: the hatched
// startup, then each task as a bar in its project's color, the critical
// path outlined. Red spans: the worker online with nothing to run. An
// orange line before a bar: it waited while a worker had its cores free.

import { projectOf, type Scenario } from '../scenario.ts'
import type { Lane, Metrics, Schedule, Slot } from '../schedule.ts'

export interface TimelineView {
  /** The ms the width stands for, the same for every timeline on the page. */
  readonly spanMs: number
  readonly widthPx: number
  readonly colors: ReadonlyMap<string, string>
  /** Drag to change: called with the drawn schedule, before it settles. */
  readonly onChange?: (next: Schedule) => void
  readonly onRemoveLane?: (id: string) => void
}

const ROW = 18
const SNAP_MS = 100

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

export const sec = (ms: number): string => `${+(ms / 1000).toFixed(1)} s`

/** Each slot's row in its lane: the first row free by its start. */
function rows(slots: readonly Slot[]): Map<string, number> {
  const ends: number[] = []
  const out = new Map<string, number>()
  for (const x of [...slots].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))) {
    let r = ends.findIndex((e) => e <= x.start + 1e-6)
    if (r < 0) r = ends.length
    ends[r] = x.end
    out.set(x.id, r)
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
  const editable = view.onChange !== undefined
  const critical = new Set(m.criticalPath)
  const waits = new Map(m.fakeWaits.map((w) => [w.task, w]))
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
    const row = rows(mine)
    const n = Math.max(1, ...[...row.values()].map((r) => r + 1))
    const el = document.createElement('div')
    el.className = 'lane'
    const label = document.createElement('div')
    label.className = 'label'
    const empty = lane.joinAt !== undefined && mine.length === 0
    label.innerHTML = `<span${empty ? ' class="bad"' : ''}>${esc(lane.id)}</span><small>${lane.cores} cores${
      lane.cancelled === true
        ? ' · cancelled'
        : lane.lost === true
          ? ' · lost'
          : empty
            ? ' · <b class="bad">empty</b>'
            : ''
    }</small>`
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
    if (editable && lane.joinAt !== undefined)
      drag(up, (dx, _dy, _y, done) => {
        const d = snap(dx / px)
        const spawnAt = Math.max(0, lane.spawnAt + d)
        up.style.left = `${x(spawnAt)}px`
        if (done)
          view.onChange!({
            ...sched,
            lanes: sched.lanes.map((l) =>
              l.id === lane.id
                ? { ...l, spawnAt, joinAt: spawnAt + (lane.joinAt! - lane.spawnAt) }
                : l,
            ),
          })
      })

    for (const sl of mine) {
      const t = s.tasks.find((u) => u.id === sl.id)
      const r = row.get(sl.id)!
      const w = waits.get(sl.id)
      if (w !== undefined) {
        const line = document.createElement('div')
        line.className = 'wait'
        line.style.left = `${x(w.readyAt)}px`
        line.style.width = `${Math.max(1, x(sl.start - w.readyAt))}px`
        line.style.top = `${2 + r * ROW}px`
        line.title = `${sl.id} ready at ${sec(w.readyAt)}, started ${sec(sl.start)}: ${sec(w.freeMs)} of it with cores free`
        track.appendChild(line)
      }
      const bar = document.createElement('div')
      bar.className = `task${critical.has(sl.id) ? ' critical' : ''}`
      bar.style.left = `${x(sl.start)}px`
      bar.style.width = `${Math.max(3, x(sl.end - sl.start))}px`
      bar.style.top = `${2 + r * ROW}px`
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
      if (editable)
        drag(bar, (dx, dy, y, done) => {
          const start = Math.max(0, snap(sl.start + dx / px))
          // The bar follows the pointer; a ghost shows where it lands, snapped.
          bar.style.transform = done ? '' : `translate(${dx}px, ${dy}px)`
          bar.classList.toggle('dragging', !done)
          const over = trackAt(tracks, y) ?? track
          for (const tr of tracks.keys()) tr.classList.toggle('drop', !done && tr === over)
          ghost.remove()
          if (!done) {
            ghost.style.left = `${x(start)}px`
            ghost.style.width = bar.style.width
            ghost.style.top = over === track ? bar.style.top : '2px'
            ghost.textContent = `${sec(start)} · ${tracks.get(over)!.id}`
            over.appendChild(ghost)
            return
          }
          const lane2 = tracks.get(over)!
          view.onChange!({
            ...sched,
            slots: sched.slots.map((o) => (o.id === sl.id ? { ...o, start, worker: lane2.id } : o)),
          })
        })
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

const snap = (ms: number): number => Math.round(ms / SNAP_MS) * SNAP_MS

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
