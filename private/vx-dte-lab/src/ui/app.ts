// The page: tasks in a graph, workers as the rows of one timeline, the
// planner's run drawn on them, and the JSON that carries all of it.

import { read, report } from '../report.ts'
import { projectOf, SIZES, starter, worker, type Scenario, type SimTask } from '../scenario.ts'
import {
  cannotRun,
  metrics,
  place,
  renamed,
  type Lane,
  type Metrics,
  type Schedule,
} from '../schedule.ts'
import { colors, renderGraph, type Selection } from './graph.ts'
import { renderTimeline } from './timeline.ts'

interface State {
  scenario: Scenario
  planner: Schedule | undefined
  plannerM: Metrics | undefined
  /** The best run the scenario allows, by trying every move. */
  best: { schedule: Schedule; exhaustive: boolean; moves: number } | undefined
  /** The run as moved by hand, once a task was dragged; else the planner's is shown. */
  mine: Schedule | undefined
  /** Workers removed from your run: a replan does not bring them back. */
  removed: Set<string>
  selected: Selection | undefined
  problems: readonly string[]
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T
const st: State = {
  scenario: starter(),
  planner: undefined,
  plannerM: undefined,
  best: undefined,
  mine: undefined,
  removed: new Set(),
  selected: undefined,
  problems: [],
}
const SAVED = 'vx-dte-lab:last'
/** Your run and the workers you removed, beside the scenario: a reload keeps what you drew. */
const SAVED_MINE = 'vx-dte-lab:mine'
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

// ---- undo --------------------------------------------------------------------

/** What an edit changes: the scenario, your run and the workers you removed. */
const snapshot = (): string =>
  JSON.stringify({
    scenario: st.scenario,
    mine: st.mine ?? null,
    removed: [...st.removed],
    planner: st.planner ?? null,
  })
const undo: string[] = []
const redo: string[] = []
let remembered = false

/** Before an edit: the state to go back to. One per task, so an edit of many steps undoes at once. */
function remember(): void {
  if (remembered) return
  remembered = true
  queueMicrotask(() => (remembered = false))
  const now = snapshot()
  if (undo.at(-1) === now) return
  undo.push(now)
  if (undo.length > 200) undo.shift()
  redo.length = 0
}

function restore(from: string[], to: string[]): void {
  const back = from.pop()
  if (back === undefined) return status(from === undo ? 'nothing to undo' : 'nothing to redo')
  to.push(snapshot())
  const s = JSON.parse(back) as {
    scenario: Scenario
    mine: Schedule | null
    removed: string[]
    planner: Schedule | null
  }
  // The planner's run as it was: it follows from the scenario, so nothing plays again.
  clearTimeout(timer)
  seq++
  st.scenario = s.scenario
  // A planner's run from before a replay finished may not fit the scenario: play it again then.
  const ids = new Set(s.scenario.tasks.map((t) => t.id))
  const fits = s.planner !== null && s.planner.slots.every((x) => ids.has(x.id))
  st.planner = fits ? s.planner! : undefined
  st.plannerM = st.planner === undefined ? undefined : metrics(st.scenario, st.planner)
  st.mine = s.mine ?? undefined
  st.removed.clear()
  for (const id of s.removed) st.removed.add(id)
  localStorage.setItem(SAVED, JSON.stringify(st.scenario))
  $<HTMLInputElement>('any').checked = st.scenario.anyKind === true
  if (st.selected?.kind === 'task' && task(st.selected.id) === undefined) st.selected = undefined
  st.best = undefined
  if (st.planner === undefined) schedulePlay()
  else void solveNow(seq)
  drawGraph()
  drawTask()
  drawRun()
  status(from === undo ? 'undone' : 'redone')
}

window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey)) return
  const k = e.key.toLowerCase()
  if (k !== 'z' && k !== 'y') return
  // A field keeps its own undo for the text in it.
  const at = document.activeElement
  if (at instanceof HTMLInputElement && at.type !== 'checkbox') return
  if (at instanceof HTMLTextAreaElement) return
  e.preventDefault()
  if (k === 'y' || e.shiftKey) restore(redo, undo)
  else restore(undo, redo)
})

// ---- edits -------------------------------------------------------------------

function set(next: Scenario, replan = true): void {
  remember()
  st.scenario = next
  localStorage.setItem(SAVED, JSON.stringify(next))
  if (replan) schedulePlay()
  drawGraph()
  drawTask()
  $<HTMLInputElement>('any').checked = next.anyKind === true
}

const task = (id: string): SimTask | undefined => st.scenario.tasks.find((t) => t.id === id)

function updateTask(id: string, patch: (t: SimTask) => SimTask): void {
  set({ ...st.scenario, tasks: st.scenario.tasks.map((t) => (t.id === id ? patch(t) : t)) })
}

function renameTask(from: string, to: string): void {
  if (from === to) return
  if (task(to) !== undefined) return status(`${to} exists already`)
  const s = st.scenario
  const layout = { ...s.layout }
  if (layout[from] !== undefined) {
    layout[to] = layout[from]!
    delete layout[from]
  }
  st.selected = { kind: 'task', id: to }
  set({
    ...s,
    layout,
    tasks: s.tasks.map((t) => ({
      ...t,
      id: t.id === from ? to : t.id,
      deps: t.deps.map((d) => (d === from ? to : d)),
    })),
  })
  // After `set`, whose undo keeps the old name.
  if (st.mine !== undefined) st.mine = renamed(st.mine, from, to)
}

function addTask(project: string): void {
  const s = st.scenario
  let i = 1
  const id = (n: number): string => (project === '' ? `task${n}` : `${project}#task${n}`)
  while (task(id(i)) !== undefined) i++
  const t: SimTask = {
    id: id(i),
    deps: [],
    exec: true,
    cache: true,
    ran: { ms: 30_000, cores: 1, memory: 5e8 },
  }
  st.selected = { kind: 'task', id: t.id }
  set({ ...s, tasks: [...s.tasks, t] })
}

function remove(sel: Selection): void {
  const s = st.scenario
  st.selected = undefined
  if (sel.kind === 'edge')
    return set({
      ...s,
      tasks: s.tasks.map((t) =>
        t.id === sel.to ? { ...t, deps: t.deps.filter((d) => d !== sel.from) } : t,
      ),
    })
  const { [sel.id]: _gone, ...layout } = s.layout ?? {}
  set({
    ...s,
    layout,
    tasks: s.tasks
      .filter((t) => t.id !== sel.id)
      .map((t) => ({ ...t, deps: t.deps.filter((d) => d !== sel.id) })),
  })
}

function addEdge(from: string, to: string): void {
  if (task(to)?.deps.includes(from) === true) return
  const seen = new Set<string>()
  const reaches = (id: string): boolean => {
    if (id === to) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (task(id)?.deps ?? []).some(reaches)
  }
  if (reaches(from)) return status(`${from} already waits on ${to}: that link would make a cycle`)
  updateTask(to, (t) => ({ ...t, deps: [...t.deps, from] }))
}

function addWorker(): void {
  const s = st.scenario
  let n = 1
  // A fresh name: never one a removed worker had, which stays removed.
  while (s.sizes.some((z) => z.name === `w${n}`) || st.removed.has(`w${n}#1`)) n++
  set({ ...s, sizes: [...s.sizes, worker(n, 4)] })
}

function setCores(size: string, cpu: number): void {
  const s = st.scenario
  set({
    ...s,
    sizes: s.sizes.map((z) => (z.name === size ? { ...z, cpu, memory: cpu * 4e9 } : z)),
  })
}

// ---- the planner's play ------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | undefined
let seq = 0
/** The search for the best run now going: an edit or another case ends it. */
let search = new AbortController()
function schedulePlay(): void {
  clearTimeout(timer)
  search.abort()
  // An answer still coming is for the scenario before this edit.
  seq++
  timer = setTimeout(() => void plan(), 150)
}

async function plan(): Promise<void> {
  const mine = ++seq
  const res = await fetch('/api/play', { method: 'POST', body: JSON.stringify(st.scenario) })
  const body = (await res.json()) as { schedule?: Schedule; problems?: string[] }
  if (mine !== seq) return
  st.problems = body.schedule === undefined ? (body.problems ?? ['the planner failed']) : []
  st.planner = body.schedule
  st.plannerM = body.schedule === undefined ? undefined : metrics(st.scenario, body.schedule)
  if (st.mine !== undefined && st.planner !== undefined) st.mine = replace(st.mine, st.planner)
  st.best = undefined
  drawRun()
  await solveNow(mine)
}

/** The best run for the scenario now, unless an edit came since (`at`, the play it follows). */
async function solveNow(at: number): Promise<void> {
  const body = { ...st.scenario, ...(st.mine === undefined ? {} : { expected: st.mine }) }
  search.abort()
  search = new AbortController()
  const best = await fetch('/api/solve', {
    method: 'POST',
    body: JSON.stringify(body),
    signal: search.signal,
  })
    .then(async (r) => (r.ok ? ((await r.json()) as State['best']) : undefined))
    // quiet: ended by the edit that starts the next
    .catch(() => undefined)
  if (at !== seq || best === undefined) return
  st.best = best
  drawRun()
}

/**
 * Every worker the scenario declares, asked or not, beside the planner's: what a task can be
 * moved to. Each planner worker closes once its last task is done, never idling to a later leave.
 */
function withIdle(p: Schedule): Schedule {
  const used = new Set(p.lanes.map((l) => l.size))
  const home = st.scenario.options.home ?? st.scenario.sizes[0]?.platform ?? ''
  const idle: Lane[] = st.scenario.sizes
    .filter((z) => !used.has(z.name))
    .map((z) => ({
      id: `${z.name}#1`,
      size: z.name,
      cores: z.cpu,
      platform: z.platform ?? home,
      spawnAt: 0,
      joinAt: z.startupMs,
      leaveAt: z.startupMs,
    }))
  // A lost worker held its cores until it was lost, working: it keeps its leave.
  const closed = p.lanes.map((l) =>
    l.lost === true
      ? l
      : {
          ...l,
          leaveAt: Math.max(
            l.joinAt ?? l.spawnAt,
            ...p.slots.filter((x) => x.worker === l.id).map((x) => x.end),
          ),
        },
  )
  return { ...p, lanes: [...closed, ...idle] }
}

/** The moved run again after an edit: each task kept on its worker where it still runs, else the planner's. */
function replace(mine: Schedule, planner: Schedule): Schedule {
  const base = withIdle(planner)
  const cpu = new Map(st.scenario.sizes.map((z) => [z.name, z.cpu]))
  // A preset kind stays a kind with Any size off: a switch never takes a row from you.
  const kinds = new Map([...SIZES.map((z) => [z.name, z.cpu] as const), ...cpu])
  const lanes = [
    ...mine.lanes
      .filter((l) => kinds.has(l.size) || base.lanes.some((b) => b.id === l.id))
      .map((l) => ({ ...l, cores: kinds.get(l.size) ?? l.cores })),
    // Your rows are yours: only a worker you declared since (+ Worker) joins them, never one
    // the planner asked, so the Any size switch changes the planner's run, not yours.
    ...base.lanes.filter(
      (b) => !st.removed.has(b.id) && cpu.has(b.size) && !mine.lanes.some((l) => l.size === b.size),
    ),
  ]
  const kept = new Map(mine.slots.map((x) => [x.id, x]))
  const slots = planner.slots.map((x) => {
    const k = kept.get(x.id)
    if (k !== undefined && lanes.some((l) => l.id === k.worker)) return k
    if (lanes.some((l) => l.id === x.worker)) return x
    // On a worker you removed: the first that can run it.
    const to = lanes.find((l) => cannotRun(st.scenario, l, x.id) === undefined)
    return to === undefined ? x : { ...x, worker: to.id }
  })
  return noEmpty(place(st.scenario, { lanes, slots, endMs: 0 }))
}

/** A run's numbers count only the workers it asked: a declared worker with no task costs nothing. */
const asked = (r: Schedule): Schedule => ({
  ...r,
  lanes: r.lanes.filter((l) => r.slots.some((x) => x.worker === l.id)),
})

// ---- drawing -----------------------------------------------------------------

function drawGraph(): void {
  renderGraph($('canvas'), st.scenario, {
    selected: st.selected,
    critical: new Set(st.plannerM?.criticalPath ?? []),
    onSelect: (sel) => {
      st.selected = sel
      drawGraph()
      drawTask()
    },
    onMove: (id, x, y) => {
      st.selected = { kind: 'task', id }
      drawTask()
      const layout = { ...st.scenario.layout, [id]: { x, y } }
      set({ ...st.scenario, layout }, false)
    },
    onEdge: addEdge,
  })
}

/** The seconds a run took, with digits enough for a sub-second case. */
const num = (ms: number): string => {
  const v = ms / 1000
  return v.toFixed(Math.abs(v) < 10 ? 3 : 1)
}

/** Each run's wall time and CPU as bars, each on one scale: the difference at a glance. */
function computeBars(
  runs: readonly { name: string; heldCoreMs: number; endMs: number; workers: number }[],
  scaleMs = Math.max(1, ...runs.map((r) => r.heldCoreMs)),
): string {
  // One bar per run, one colour per run everywhere: its length is CPU time, and the strip
  // inside it is wall time, on the same scale (a second is a core·second), so wall always
  // sits inside CPU. `scaleMs` is shared by every bar compared. The numbers say how far from the least.
  const kind = (name: string): string =>
    name === 'Planner' ? 'planner' : name === 'Yours' ? 'mine' : 'best'
  const leastCpu = Math.min(...runs.map((r) => r.heldCoreMs))
  const leastWall = Math.min(...runs.map((r) => r.endMs))
  const vs = (v: number, least: number, unit: string): string =>
    v > least + 0.5 ? ` <em class="worse">+${num(v - least)} ${unit}</em>` : ''
  return `<div class="compute">${runs
    .map(
      (r) =>
        `<span class="name ${kind(r.name)}">${esc(r.name)}</span><span class="track"><span class="fill ${kind(r.name)}" style="width:${(100 * r.heldCoreMs) / scaleMs}%"></span><span class="wall ${kind(r.name)}" style="width:${(100 * r.endMs) / scaleMs}%"></span></span><span class="val">CPU <b>${num(r.heldCoreMs)} core·s</b>${vs(r.heldCoreMs, leastCpu, 'core·s')} · wall <b>${num(r.endMs)} s</b>${vs(r.endMs, leastWall, 's')} · ${r.workers} worker${r.workers === 1 ? '' : 's'}</span>`,
    )
    .join('')}</div>`
}

/** A run's broken rules, named: such a run is no answer to beat. */
const broken = (v: readonly string[]): string =>
  v.length === 0
    ? ''
    : `<span class="bad" title="${esc(v.join('\n'))}">breaks ${v.length} rule${v.length === 1 ? '' : 's'}</span>`

const used = (x: Schedule): number => new Set(x.slots.map((sl) => sl.worker)).size

function drawRun(): void {
  localStorage.setItem(
    SAVED_MINE,
    JSON.stringify(st.mine === undefined ? null : { mine: st.mine, removed: [...st.removed] }),
  )
  // A test result is of the run it tested: an edit since clears it.
  if (tested !== JSON.stringify([st.scenario, st.mine])) $('stress').innerHTML = ''
  const p = st.planner
  const pm = st.plannerM
  if (st.problems.length > 0 || p === undefined || pm === undefined) {
    $('numbers').innerHTML = `<div class="problems">${st.problems.map(esc).join('<br>')}</div>`
    $('planner-numbers').innerHTML = ''
    $('planner').innerHTML = ''
    $('best-numbers').innerHTML = ''
    $('best').innerHTML = ''
    $('run').innerHTML = ''
    $('compute').innerHTML = ''
    return
  }
  // Placed by the lab's rules (whole cores, earliest start), as every edit and the test place it.
  const run = st.mine ?? place(st.scenario, withIdle(p))
  const m = metrics(st.scenario, asked(run))
  const diff = (a: number, b: number, unit: string): string =>
    Math.abs(b - a) < 0.5
      ? ''
      : ` <em class="${b < a ? 'better' : 'worse'}">${b > a ? '+' : '−'}${num(Math.abs(b - a))} ${unit}</em>`
  // The benchmark: no run can end sooner than its longest chain after the first startup.
  const ideal = pm.lineMs
  const vsIdeal = (end: number): string =>
    end - ideal > 0.5
      ? ` <em class="worse" title="past the ideal">+${num(end - ideal)} s</em>`
      : ' <em class="better">ideal</em>'
  const idealTitle = `the longest chain, ${pm.criticalPath.join(' → ')}: ${num(pm.criticalPathMs)} s, after the first startup`
  $('planner-numbers').innerHTML =
    `<span title="${esc(idealTitle)}">Ideal <b>${num(ideal)} s</b></span><span>Wall <b>${num(p.endMs)} s</b>${vsIdeal(p.endMs)}</span><span>CPU <b>${num(pm.heldCoreMs)} core·s</b></span>${broken(pm.violations)}`
  $('numbers').innerHTML =
    `<span title="${esc(idealTitle)}">Ideal <b>${num(ideal)} s</b></span><span>Wall <b>${num(run.endMs)} s</b>${vsIdeal(run.endMs)}</span><span>CPU <b>${num(m.heldCoreMs)} core·s</b>${diff(pm.heldCoreMs, m.heldCoreMs, 'core·s')}</span>${broken(m.violations)}${
      m.violations.length === 0 &&
      (run.endMs < p.endMs - 0.5 ||
        (Math.abs(run.endMs - p.endMs) < 0.5 && m.heldCoreMs < pm.heldCoreMs - 0.5))
        ? '<button id="test" type="button" title="Play your run and the planner on every mix of task times: each faster, as history, slower">Test</button>'
        : ''
    }${st.mine === undefined ? '' : '<button id="reset" type="button">Back to the planner\'s</button>'}`
  const bestRun = st.best?.schedule.lanes.length ? st.best.schedule : undefined
  $('compute').innerHTML = computeBars([
    { name: 'Planner', heldCoreMs: pm.heldCoreMs, endMs: p.endMs, workers: used(p) },
    ...(bestRun === undefined
      ? []
      : [
          {
            name: 'Best possible',
            heldCoreMs: metrics(st.scenario, bestRun).heldCoreMs,
            endMs: bestRun.endMs,
            workers: used(bestRun),
          },
        ]),
    { name: 'Yours', heldCoreMs: m.heldCoreMs, endMs: run.endMs, workers: used(run) },
  ])
  const test = document.getElementById('test')
  if (test !== null) test.onclick = () => void stressTest(run)
  const reset = document.getElementById('reset')
  if (reset !== null)
    reset.onclick = () => {
      remember()
      st.mine = undefined
      st.removed.clear()
      drawRun()
    }
  const widthPx = Math.max(600, $('run').clientWidth - 230)
  // One scale for both: the planner's run and yours, end against end.
  const spanMs = Math.max(p.endMs, run.endMs, st.best?.schedule.endMs ?? 0, pm.lineMs, 1) * 1.04
  // The planner's own run: only the workers it asked, as it asked them.
  renderTimeline($('planner'), st.scenario, p, pm, {
    widthPx,
    spanMs,
    colors: colors(st.scenario),
    asked: () => true,
    header: (lane, ran) => {
      const el = document.createElement('div')
      el.innerHTML = `<span${ran === 0 ? ' class="bad"' : ''}>${esc(lane.id)}</span><small>${lane.cores} cores${ran === 0 ? ' · <b class="bad">empty</b>' : ''}</small>`
      return el
    },
  })
  const best = st.best
  // A drawn run better than the best found is the best found: search again from it.
  if (best !== undefined && !best.exhaustive && st.mine !== undefined) {
    const mm = metrics(st.scenario, st.mine)
    const bm = metrics(st.scenario, best.schedule)
    const mineEnd = Math.max(0, ...st.mine.slots.map((x) => x.end))
    if (
      mm.violations.length === 0 &&
      (mineEnd < best.schedule.endMs - 1e-6 ||
        (mineEnd < best.schedule.endMs + 1e-6 && mm.heldCoreMs < bm.heldCoreMs - 1e-6))
    ) {
      st.best = undefined
      void solveNow(seq)
    }
  }
  if (best === undefined || best.schedule.lanes.length === 0) {
    $('best-numbers').innerHTML = best === undefined ? '<span>trying every move…</span>' : ''
    $('best').innerHTML = ''
  } else {
    const bm = metrics(st.scenario, best.schedule)
    $('best-numbers').innerHTML =
      `<span title="${best.moves.toLocaleString()} moves tried">${best.exhaustive ? 'every move tried' : '<b class="bad">search stopped: best found so far</b>'}</span><span>Wall <b>${num(best.schedule.endMs)} s</b>${vsIdeal(best.schedule.endMs)}</span><span>CPU <b>${num(bm.heldCoreMs)} core·s</b>${diff(pm.heldCoreMs, bm.heldCoreMs, 'core·s')}</span>`
    renderTimeline($('best'), st.scenario, best.schedule, bm, {
      widthPx,
      spanMs,
      colors: colors(st.scenario),
      asked: () => true,
      header: (lane) => {
        const el = document.createElement('div')
        el.innerHTML = `<span>${esc(lane.id)}</span><small>${lane.cores} cores</small>`
        return el
      },
    })
  }
  renderTimeline($('run'), st.scenario, run, m, {
    widthPx,
    spanMs,
    colors: colors(st.scenario),
    header,
    asked: isAsked,
    onAsk: (lane, at) =>
      editMine((r) => ({
        ...r,
        lanes: r.lanes.map((l) =>
          l.id === lane.id ? { ...l, spawnAt: at, joinAt: at + (l.joinAt! - l.spawnAt) } : l,
        ),
      })),
    onMove: (id, worker, start, core) => {
      const from = st.mine ?? withIdle(p)
      remember()
      st.mine = noEmpty(
        place(st.scenario, {
          ...from,
          slots: from.slots.map((x) => (x.id === id ? { ...x, worker, start, core } : x)),
        }),
      )
      drawRun()
    },
  })
}

/** Asked by the run shown: it ran a task there, or the planner asked it (and left it empty). */
function isAsked(lane: Lane): boolean {
  const run = st.mine ?? st.planner
  if (run === undefined) return false
  return (
    run.slots.some((x) => x.worker === lane.id) ||
    (st.mine === undefined && run.lanes.some((l) => l.id === lane.id))
  )
}

/** A worker's row header: its cores as a preset or a number, for a worker the scenario declares. */
function header(lane: Lane, ran: number): HTMLElement {
  const el = document.createElement('div')
  const own = st.scenario.sizes.find((z) => z.name === lane.size)
  const note = !isAsked(lane) ? 'not asked' : ran === 0 ? 'empty' : own ? '' : 'any size'
  const preset = SIZES.find((z) => z.cpu === lane.cores)
  el.innerHTML = `<span>${esc(lane.id)}</span>
    <div class="cores">
      <select aria-label="${esc(lane.id)} size">${SIZES.map((z) => `<option value="${z.cpu}"${z === preset ? ' selected' : ''}>${z.name}</option>`).join('')}<option value=""${preset ? '' : ' selected'}>cores</option></select>
      <input type="number" min="1" step="1" value="${lane.cores}" aria-label="${esc(lane.id)} cores">
      <button title="Remove this worker">×</button>
    </div>${note ? `<small class="${note === 'empty' ? 'bad' : ''}">${note}</small>` : ''}`
  const select = el.querySelector('select')!
  const input = el.querySelector('input')!
  // A worker the scenario declares changes for the planner too; one the planner picked
  // changes in your run alone.
  const resize = (cpu: number): void => {
    if (own !== undefined) return setCores(own.name, cpu)
    editMine((r) => ({
      ...r,
      lanes: r.lanes.map((l) => (l.id === lane.id ? { ...l, cores: cpu } : l)),
    }))
  }
  select.onchange = () => {
    if (select.value !== '') resize(Number(select.value))
    else input.focus()
  }
  input.onchange = () => {
    if (Number(input.value) >= 1) resize(Number(input.value))
  }
  el.querySelector('button')!.onclick = () => removeWorker(lane, own?.name)
  return el
}

/** Your run changed by `f`, every task placed again at its earliest. */
interface StressRow {
  change: string
  history: boolean
  lineMs: number
  planner: { endMs: number; heldCoreMs: number }
  mine: { endMs: number; heldCoreMs: number }
  drawn?: { tasks: SimTask[]; planner: Schedule; mine: Schedule }
}

let tested = ''
/** How many mixes the test draws; the rest it counts. */
const DRAWN_MIXES = 30

/**
 * Your run and the planner's on every mix of task times, drawn: each mix either run fails,
 * the planner's timeline above yours, all on one time scale. Yours fails a mix when it ends
 * past the ideal (the longest chain after the first startup), or when the planner ends sooner or, as soon, with less CPU.
 */
async function stressTest(mine: Schedule): Promise<void> {
  tested = JSON.stringify([st.scenario, st.mine])
  const out = $('stress')
  out.innerHTML = '<p class="hint">Testing…</p>'
  const res = await fetch('/api/stress', {
    method: 'POST',
    body: JSON.stringify({ scenario: st.scenario, mine }),
  })
  const body = (await res.json()) as { rows?: StressRow[]; problems?: string[] }
  if (body.rows === undefined) {
    out.innerHTML = `<p class="bad">${esc((body.problems ?? ['failed']).join('; '))}</p>`
    return
  }
  const over = (r: StressRow, x: { endMs: number }): boolean => x.endMs > r.lineMs + 0.5
  const loses = (r: StressRow): boolean =>
    r.planner.endMs < r.mine.endMs - 0.5 ||
    (Math.abs(r.planner.endMs - r.mine.endMs) < 0.5 &&
      r.planner.heldCoreMs < r.mine.heldCoreMs - 0.5)
  const fails = (r: StressRow): boolean => over(r, r.mine) || loses(r)
  const rows = body.rows
  const mineFail = rows.filter(fails)
  const plannerOver = rows.filter((r) => over(r, r.planner))
  const shown = rows
    .filter((r) => r.drawn !== undefined)
    .sort((a, b) => Number(fails(b)) - Number(fails(a)) || a.change.length - b.change.length)
  out.innerHTML = `<h2>Test: ${rows.length} mixes of task times (each ×0.5, ×1, ×1.5; with history and without)</h2>
    <p class="numbers"><span>Yours fails <b class="${mineFail.length > 0 ? 'bad' : 'good'}">${mineFail.length}</b></span><span>Planner past the ideal <b class="${plannerOver.length > 0 ? 'bad' : 'good'}">${plannerOver.length}</b></span></p>
    ${shown.length === 0 ? '<p class="hint">Yours ends at the ideal and beats or ties the planner on every mix.</p>' : ''}`
  const drawn = shown.slice(0, DRAWN_MIXES)
  const spanMs =
    Math.max(1, ...drawn.flatMap((r) => [r.planner.endMs, r.mine.endMs, r.lineMs])) * 1.04
  const widthPx = Math.max(600, $('run').clientWidth - 230)
  // Every card's bars on one scale: lengths compare across cards too.
  const cpuScale = Math.max(1, ...drawn.flatMap((r) => [r.planner.heldCoreMs, r.mine.heldCoreMs]))
  const lane = (lane: Lane, ran: number): HTMLElement => {
    const el = document.createElement('div')
    el.innerHTML = `<span${ran === 0 ? ' class="bad"' : ''}>${esc(lane.id)}</span><small>${lane.cores} cores</small>`
    return el
  }
  for (const r of drawn) {
    const s = { ...st.scenario, tasks: r.drawn!.tasks }
    // Collapsed: the title and each run's wall and CPU bars; open it for the timelines.
    const card = document.createElement('details')
    card.className = `mix${fails(r) ? ' fail' : ''}`
    const why = [
      over(r, r.mine) ? `yours past the ideal by ${num(r.mine.endMs - r.lineMs)} s` : '',
      loses(r)
        ? r.planner.endMs < r.mine.endMs - 0.5
          ? `planner ends sooner: ${num(r.planner.endMs)} s vs yours ${num(r.mine.endMs)} s`
          : `same wall ${num(r.mine.endMs)} s, planner less CPU: ${num(r.planner.heldCoreMs)} vs yours ${num(r.mine.heldCoreMs)} core·s`
        : '',
      over(r, r.planner) ? `planner past the ideal by ${num(r.planner.endMs - r.lineMs)} s` : '',
    ].filter((v) => v !== '')
    card.innerHTML = `<summary><h3>${esc(r.change || 'as drawn')} · ${r.history ? 'with history' : 'no history'} <em>${esc(why.join(' · '))}</em></h3>
      ${computeBars(
        [
          { name: 'Planner', ...r.planner, workers: used(r.drawn!.planner) },
          { name: 'Yours', ...r.mine, workers: used(r.drawn!.mine) },
        ],
        cpuScale,
      )}</summary>
      <div class="bar"><b>Planner</b></div><div class="tl"></div>
      <div class="bar"><b>Yours</b></div><div class="tl"></div>`
    const [pt, mt] = card.querySelectorAll<HTMLElement>('.tl')
    const view = { widthPx, spanMs, colors: colors(s), header: lane }
    renderTimeline(pt!, s, r.drawn!.planner, metrics(s, r.drawn!.planner), {
      ...view,
      asked: () => true,
    })
    renderTimeline(mt!, s, r.drawn!.mine, metrics(s, r.drawn!.mine), {
      ...view,
      asked: (l) => r.drawn!.mine.slots.some((x) => x.worker === l.id),
    })
    out.appendChild(card)
  }
  if (shown.length > drawn.length) {
    const more = document.createElement('p')
    more.className = 'hint'
    more.textContent = `${shown.length - drawn.length} more failing mixes not drawn.`
    out.appendChild(more)
  }
}

/**
 * Your run without a worker that runs nothing: one of a kind you did not declare leaves the
 * moment its last task moves off it (a declared kind stays as a row to drop on, never asked).
 */
function noEmpty(r: Schedule): Schedule {
  const declared = new Set(st.scenario.sizes.map((z) => z.name))
  return {
    ...r,
    lanes: r.lanes.filter((l) => declared.has(l.size) || r.slots.some((x) => x.worker === l.id)),
  }
}

function editMine(f: (r: Schedule) => Schedule): void {
  if (st.planner === undefined) return
  remember()
  st.mine = noEmpty(place(st.scenario, f(st.mine ?? withIdle(st.planner))))
  drawRun()
}

/**
 * Worker `lane` gone from your run; its tasks move to the first worker that can run them.
 * A worker the scenario declares is gone for the planner too.
 */
function removeWorker(lane: Lane, size: string | undefined): void {
  const run = st.mine ?? (st.planner === undefined ? undefined : withIdle(st.planner))
  if (run === undefined) return
  const rest = run.lanes.filter((l) => l.id !== lane.id)
  const moved = run.slots.map((x) => {
    if (x.worker !== lane.id) return x
    const to = rest.find((l) => cannotRun(st.scenario, l, x.id) === undefined)
    return to === undefined ? undefined : { ...x, worker: to.id }
  })
  if (moved.includes(undefined))
    return status(`no other worker can run ${lane.id}'s tasks: resize one or add one first`)
  if (
    size !== undefined &&
    st.scenario.anyKind !== true &&
    st.scenario.sizes.every((z) => z.name === size)
  )
    return status(`${lane.id} is the last worker kind: add one first, or turn on Any size workers`)
  remember()
  st.removed.add(lane.id)
  st.mine = place(st.scenario, { ...run, lanes: rest, slots: moved as Schedule['slots'] })
  if (size !== undefined)
    set({ ...st.scenario, sizes: st.scenario.sizes.filter((z) => z.name !== size) })
  drawRun()
}

function drawTask(): void {
  const box = $('task')
  const sel = st.selected
  if (sel?.kind === 'edge') {
    box.innerHTML = `<p><code>${esc(sel.to)}</code> waits for <code>${esc(sel.from)}</code>.</p><button class="danger" id="rm">Remove link</button>`
    $('rm').onclick = () => remove(sel)
    return
  }
  const t = sel?.kind === 'task' ? task(sel.id) : undefined
  if (t === undefined) {
    box.innerHTML =
      '<p class="hint">Select a task to edit it. Drag from its ● to another task: that one waits for it.</p>'
    return
  }
  const project = projectOf(t.id)
  const name = project === '' ? t.id : t.id.slice(project.length + 1)
  const ms = t.ran?.ms ?? 0
  const known = t.known === null ? undefined : (t.known?.ms ?? ms)
  box.innerHTML = `<label>Project <input type="text" id="t-project" value="${esc(project)}"></label>
    <label>Name <input type="text" id="t-name" value="${esc(name)}"></label>
    <label>Takes (s) <input type="number" id="t-ms" min="0" step="0.1" value="${ms / 1000}"></label>
    <label>Cores <input type="number" id="t-cores" min="0" step="0.25" value="${t.ran?.cores ?? 1}"></label>
    <label>History (s) <input type="number" id="t-known" min="0" step="0.1" placeholder="none" value="${known === undefined ? '' : known / 1000}"></label>
    <button class="danger" id="t-rm">Delete task</button>`
  const val = (id: string): string => $<HTMLInputElement>(id).value.trim()
  // History is written only when its own field changes: untouched, it keeps meaning what it
  // meant (the task's own time, a number, or none). A cache hit stays one until given a time.
  const apply = (history: boolean): void => {
    const hit = t.ran === undefined && Number(val('t-ms')) === 0
    const ran = {
      ...(t.ran ?? { memory: 5e8 }),
      ms: Number(val('t-ms')) * 1000,
      cores: Number(val('t-cores')),
    }
    updateTask(t.id, (u) => {
      const { ran: _r, known, ...rest } = u
      const k = !history
        ? known
        : val('t-known') === ''
          ? null
          : { ms: Number(val('t-known')) * 1000, memory: ran.memory }
      return { ...rest, ...(hit ? {} : { ran }), ...(k === undefined ? {} : { known: k }) }
    })
  }
  $('t-ms').onchange = () => apply(false)
  $('t-cores').onchange = () => apply(false)
  $('t-known').onchange = () => apply(true)
  const rename = (): void => {
    const p = val('t-project')
    const n = val('t-name')
    if (n !== '') renameTask(t.id, p === '' ? n : `${p}#${n}`)
  }
  $('t-project').onchange = rename
  $('t-name').onchange = rename
  $('t-rm').onclick = () => remove({ kind: 'task', id: t.id })
}

// ---- load and export ----------------------------------------------------------

function status(text: string): void {
  $('status').textContent = text
}

function load(s: Scenario, from: string): void {
  remember()
  st.selected = undefined
  st.planner = undefined
  st.mine = undefined
  st.removed.clear()
  set(s)
  status(`loaded ${from}`)
}

function loadText(text: string, from: string): void {
  const r = read(text)
  // Not a case: say why and keep what is open.
  if (r.scenario === undefined) return status(`${from} is not a lab case: ${r.problems.join('; ')}`)
  load(r.scenario, from)
}

async function fillPicker(): Promise<void> {
  const [cases, files] = await Promise.all([
    fetch('/api/cases').then(
      (r) => r.json() as Promise<{ phase: string; cases: { i: number; name: string }[] }>,
    ),
    fetch('/api/files').then((r) => r.json() as Promise<{ i: number; name: string }[]>),
  ])
  $('pick').innerHTML =
    `<option value="">Load a case…</option><option value="starter">New</option>${files
      .map((f) => `<option value="file:${f.i}">${esc(f.name)}</option>`)
      .join(
        '',
      )}${cases.cases.map((c) => `<option value="case:${c.i}">${esc(c.name)}</option>`).join('')}`
  if (cases.phase === 'loading') setTimeout(() => void fillPicker(), 3000)
}

$('pick').onchange = async () => {
  const v = $<HTMLSelectElement>('pick').value
  if (v === 'starter') return load(starter(), 'a new scenario')
  const [kind, i] = v.split(':')
  if (kind === 'case') loadText(await (await fetch(`/api/cases/${i}`)).text(), 'a sim test case')
  if (kind === 'file') loadText(await (await fetch(`/api/files/${i}`)).text(), 'a file')
}
$('import').onclick = () => $('file').click()
$('paste').onclick = async () => {
  try {
    loadText(await navigator.clipboard.readText(), 'the clipboard')
  } catch {
    status('the browser refused the clipboard: press Cmd+V instead')
  }
}
// Cmd+V anywhere but a text field loads the case on the clipboard.
window.addEventListener('paste', (e) => {
  const at = document.activeElement
  if (at instanceof HTMLInputElement && at.type !== 'checkbox') return
  if (at instanceof HTMLTextAreaElement) return
  const text = (e.clipboardData?.getData('text') ?? '').trim()
  if (!text.startsWith('{')) return
  e.preventDefault()
  loadText(text, 'the clipboard')
})
$<HTMLInputElement>('file').onchange = async () => {
  const f = $<HTMLInputElement>('file').files?.[0]
  if (f !== undefined) loadText(await f.text(), f.name)
}
document.addEventListener('dragover', (e) => e.preventDefault())
document.addEventListener('drop', async (e) => {
  e.preventDefault()
  const f = e.dataTransfer?.files[0]
  if (f !== undefined) loadText(await f.text(), f.name)
})
$('export').onclick = () => {
  if (st.planner === undefined) return status('nothing planned yet')
  const text = JSON.stringify(report(st.scenario, st.planner, undefined, ''), null, 1)
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  a.download = `${st.scenario.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'scenario'}.json`
  a.click()
  status(`saved ${a.download}`)
}
$<HTMLInputElement>('any').onchange = () => {
  const on = $<HTMLInputElement>('any').checked
  if (!on && st.scenario.sizes.length === 0) {
    $<HTMLInputElement>('any').checked = true
    return status('no worker is declared: add one before turning Any size workers off')
  }
  set({ ...st.scenario, anyKind: on })
}
$('add-worker').onclick = addWorker
$('add-task').onclick = () => {
  const sel = st.selected
  const p = sel?.kind === 'task' ? projectOf(sel.id) : projectOf(st.scenario.tasks[0]?.id ?? '')
  addTask(p)
}
$('add-project').onclick = () => {
  const name = prompt('Project name')?.trim()
  if (name) addTask(name)
}
document.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  if ((e.key === 'Delete' || e.key === 'Backspace') && st.selected !== undefined)
    remove(st.selected)
})
window.addEventListener('resize', drawRun)

const url = new URLSearchParams(location.search).get('url')
if (url !== null)
  void fetch(url).then(async (r) => {
    loadText(await r.text(), url)
    undo.length = 0
  })
else {
  const saved = localStorage.getItem(SAVED)
  if (saved === null) load(starter(), 'a new scenario')
  else {
    const mine = JSON.parse(localStorage.getItem(SAVED_MINE) ?? 'null') as {
      mine: Schedule
      removed: string[]
    } | null
    loadText(saved, 'your last scenario')
    if (mine !== null) {
      st.mine = mine.mine
      for (const id of mine.removed) st.removed.add(id)
    }
  }
  // Opening the lab is not an edit to undo.
  undo.length = 0
}
void fillPicker()
$('tidy').onclick = () => {
  const { layout: _drawn, ...s } = st.scenario
  set(s, false)
}
