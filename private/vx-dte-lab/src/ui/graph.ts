// The graph editor: a box per task, colored by project; an arrow from a
// dependency to its dependant. Drag a box to move it, drag from its
// handle to another box to add an edge.

import { projectOf, runs, type Scenario, type SimTask } from '../scenario.ts'

export const W = 168
export const H = 40
const GAP_X = 52
const GAP_Y = 14

const PALETTE = [
  '#c084fc',
  '#f472b6',
  '#60a5fa',
  '#fbbf24',
  '#34d399',
  '#f87171',
  '#a3e635',
  '#22d3ee',
  '#fb923c',
  '#e879f9',
]

/** A project's color, stable by its order of first appearance. */
export function colors(s: Scenario): Map<string, string> {
  const out = new Map<string, string>()
  for (const t of s.tasks) {
    const p = projectOf(t.id)
    if (!out.has(p)) out.set(p, PALETTE[out.size % PALETTE.length]!)
  }
  return out
}

/** Columns by depth, rows by project: where each task sits when the scenario says nothing. */
export function autoLayout(s: Scenario): Record<string, { x: number; y: number }> {
  const byId = new Map(s.tasks.map((t) => [t.id, t]))
  const depth = new Map<string, number>()
  const of = (id: string, stack = new Set<string>()): number => {
    const d = depth.get(id)
    if (d !== undefined) return d
    if (stack.has(id)) return 0
    stack.add(id)
    let v = 0
    for (const u of byId.get(id)?.deps ?? []) if (byId.has(u)) v = Math.max(v, of(u, stack) + 1)
    depth.set(id, v)
    return v
  }
  const cols = new Map<number, SimTask[]>()
  for (const t of s.tasks) cols.set(of(t.id), [...(cols.get(of(t.id)) ?? []), t])
  const order = [...new Set(s.tasks.map((t) => projectOf(t.id)))]
  const out: Record<string, { x: number; y: number }> = {}
  for (const [d, ts] of cols) {
    ts.sort(
      (a, b) =>
        order.indexOf(projectOf(a.id)) - order.indexOf(projectOf(b.id)) || a.id.localeCompare(b.id),
    )
    ts.forEach((t, i) => (out[t.id] = { x: 20 + d * (W + GAP_X), y: 20 + i * (H + GAP_Y) }))
  }
  return out
}

export type Selection = { kind: 'task'; id: string } | { kind: 'edge'; from: string; to: string }

export interface GraphView {
  readonly selected: Selection | undefined
  readonly critical: ReadonlySet<string>
  onSelect(s: Selection | undefined): void
  onMove(id: string, x: number, y: number): void
  onEdge(from: string, to: string): void
}

const sec = (ms: number | undefined): string =>
  ms === undefined ? '?' : `${+(ms / 1000).toFixed(1)}s`

function label(t: SimTask): string {
  if (!t.exec) return 'no command'
  if (t.ran === undefined) return 'hit: restored'
  const known = t.known === undefined ? t.ran.ms : t.known === null ? undefined : t.known.ms
  const h = t.known === null ? 'no history' : `history ${sec(known)}`
  return `${sec(t.ran.ms)} · ${h}${t.ran.cores === 1 ? '' : ` · ${t.ran.cores}c`}`
}

const NS = 'http://www.w3.org/2000/svg'
function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
  parent?: Element,
): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v))
  parent?.appendChild(e)
  return e
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

export function renderGraph(host: HTMLElement, s: Scenario, view: GraphView): void {
  const layout = { ...autoLayout(s), ...s.layout }
  const color = colors(s)
  let maxX = 400
  let maxY = 200
  for (const p of Object.values(layout)) {
    maxX = Math.max(maxX, p.x + W + 40)
    maxY = Math.max(maxY, p.y + H + 40)
  }
  const scrollLeft = host.scrollLeft
  const scrollTop = host.scrollTop
  host.innerHTML = ''
  const svg = el('svg', { width: maxX, height: maxY })
  host.appendChild(svg)
  const defs = el('defs', {}, svg)
  const marker = el(
    'marker',
    {
      id: 'arrow',
      viewBox: '0 0 10 10',
      refX: 9,
      refY: 5,
      markerWidth: 7,
      markerHeight: 7,
      orient: 'auto',
    },
    defs,
  )
  el('path', { d: 'M0,0 L10,5 L0,10 z', fill: '#8b938f' }, marker)
  svg.addEventListener('pointerdown', (e) => {
    if (e.target === svg) view.onSelect(undefined)
  })

  const path = (a: { x: number; y: number }, b: { x: number; y: number }): string => {
    const x1 = a.x + W
    const y1 = a.y + H / 2
    const x2 = b.x - 2
    const y2 = b.y + H / 2
    const dx = Math.max(30, Math.abs(x2 - x1) / 2)
    return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`
  }
  const edges = el('g', {}, svg)
  // Each edge's two paths by its ends: a dragged node redraws its own live.
  const lines: { from: string; to: string; paths: SVGPathElement[] }[] = []
  for (const t of s.tasks)
    for (const d of t.deps) {
      const a = layout[d]
      const b = layout[t.id]
      if (a === undefined || b === undefined) continue
      const sel =
        view.selected?.kind === 'edge' && view.selected.from === d && view.selected.to === t.id
      const crit = view.critical.has(d) && view.critical.has(t.id)
      const line = el(
        'path',
        {
          d: path(a, b),
          class: `edge${sel ? ' selected' : ''}${crit ? ' critical' : ''}`,
          'marker-end': 'url(#arrow)',
        },
        edges,
      )
      const hit = el('path', { d: path(a, b), class: 'edge hit' }, edges)
      lines.push({ from: d, to: t.id, paths: [line, hit] })
      el('title', {}, hit).textContent = `${t.id} depends on ${d}`
      hit.addEventListener('pointerdown', (e) => {
        e.stopPropagation()
        view.onSelect({ kind: 'edge', from: d, to: t.id })
      })
    }

  const rubber = el('path', { class: 'edge selected', d: '' }, svg)
  const point = (e: PointerEvent): { x: number; y: number } => {
    const r = svg.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const at = (p: { x: number; y: number }): string | undefined =>
    s.tasks.find((t) => {
      const q = layout[t.id]!
      return p.x >= q.x && p.x <= q.x + W && p.y >= q.y && p.y <= q.y + H
    })?.id

  const nodes = new Map<string, SVGGElement>()
  for (const t of s.tasks) {
    const p = layout[t.id]!
    const sel = view.selected?.kind === 'task' && view.selected.id === t.id
    const g = el(
      'g',
      {
        class: `node${sel ? ' selected' : ''}${view.critical.has(t.id) ? ' critical' : ''}`,
        transform: `translate(${p.x},${p.y})`,
      },
      svg,
    )
    const c = color.get(projectOf(t.id))!
    el(
      'rect',
      {
        class: 'box',
        width: W,
        height: H,
        rx: 6,
        stroke: c,
        ...(runs(t) ? {} : { 'stroke-dasharray': '4 3' }),
        ...(view.critical.has(t.id) ? { 'stroke-width': 2.5 } : {}),
      },
      g,
    )
    el('rect', { width: 5, height: H, rx: 2, fill: c }, g)
    const name = el('text', { x: 11, y: 16 }, g)
    name.innerHTML = esc(t.id.length > 24 ? `…${t.id.slice(-23)}` : t.id)
    el('text', { x: 11, y: 31, class: 'sub' }, g).textContent = label(t)
    el('title', {}, g).textContent = t.id
    const handle = el('circle', { class: 'handle', cx: W, cy: H / 2, r: 5 }, g)
    nodes.set(t.id, g)

    g.addEventListener('pointerdown', (e) => {
      if (e.target === handle) return
      e.stopPropagation()
      e.preventDefault()
      // Selected in place: a redraw now would leave the drag moving a detached node.
      for (const n of svg.querySelectorAll('.node.selected')) n.classList.remove('selected')
      g.classList.add('selected', 'dragging')
      svg.appendChild(g)
      const start = point(e)
      const from = { ...p }
      let moved = false
      const move = (ev: PointerEvent): void => {
        const q = point(ev)
        const x = Math.max(0, from.x + q.x - start.x)
        const y = Math.max(0, from.y + q.y - start.y)
        moved ||= Math.abs(q.x - start.x) + Math.abs(q.y - start.y) > 2
        // A press that wobbles under 2 px is a click: the node stays.
        if (!moved) return
        g.setAttribute('transform', `translate(${x},${y})`)
        p.x = x
        p.y = y
        // The canvas grows under a node dragged past its edge, and follows it.
        if (x + W + 40 > Number(svg.getAttribute('width')))
          svg.setAttribute('width', String(x + W + 40))
        if (y + H + 40 > Number(svg.getAttribute('height')))
          svg.setAttribute('height', String(y + H + 40))
        g.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
        for (const l of lines)
          if (l.from === t.id || l.to === t.id)
            for (const el of l.paths) el.setAttribute('d', path(layout[l.from]!, layout[l.to]!))
      }
      const up = (): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        g.classList.remove('dragging')
        if (moved) view.onMove(t.id, Math.round(p.x), Math.round(p.y))
        else view.onSelect({ kind: 'task', id: t.id })
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    })
    handle.addEventListener('pointerdown', (e) => {
      e.stopPropagation()
      e.preventDefault()
      const a = { x: p.x + W, y: p.y + H / 2 }
      let over: SVGGElement | undefined
      const move = (ev: PointerEvent): void => {
        const q = point(ev)
        rubber.setAttribute('d', `M${a.x},${a.y} L${q.x},${q.y}`)
        const id = at(q)
        const next = id === undefined || id === t.id ? undefined : nodes.get(id)
        if (next !== over) {
          over?.classList.remove('target')
          next?.classList.add('target')
          over = next
        }
      }
      const up = (ev: PointerEvent): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        over?.classList.remove('target')
        rubber.setAttribute('d', '')
        const to = at(point(ev))
        if (to !== undefined && to !== t.id) view.onEdge(t.id, to)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    })
  }
  host.scrollLeft = scrollLeft
  host.scrollTop = scrollTop
}
