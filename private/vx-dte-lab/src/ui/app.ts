// The page: pick or build a scenario, the planner plays it on the server,
// you draw a better run, and the JSON carries all of it.

import { read, report } from '../report.ts'
import {
  DEFAULT_STARTUP_MS,
  FORMAT,
  projectOf,
  runs,
  starter,
  type Scenario,
  type SimTask,
  type WorkerSpec,
} from '../scenario.ts'
import { compact, metrics, settle, type Metrics, type Schedule } from '../schedule.ts'
import { autoLayout, colors, H, renderGraph, W, type Selection } from './graph.ts'
import { renderTimeline, sec } from './timeline.ts'

interface State {
  scenario: Scenario
  planner: Schedule | undefined
  plannerM: Metrics | undefined
  mine: Schedule | undefined
  mineM: Metrics | undefined
  /** The drawn run was moved: keep it across replans. */
  edited: boolean
  selected: Selection | undefined
  problems: readonly string[]
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T
const st: State = {
  scenario: starter(),
  planner: undefined,
  plannerM: undefined,
  mine: undefined,
  mineM: undefined,
  edited: false,
  selected: undefined,
  problems: [],
}
const SAVED = 'vx-dte-lab:last'

// ---- scenario edits -------------------------------------------------------

function set(next: Scenario, replan = true): void {
  st.scenario = next
  localStorage.setItem(SAVED, JSON.stringify(next))
  if (replan) schedulePlay()
  drawGraph()
  drawInspector()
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
  if (st.mine !== undefined)
    st.mine = {
      ...st.mine,
      slots: st.mine.slots.map((x) => (x.id === from ? { ...x, id: to } : x)),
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
}

function addTask(project: string, at?: { x: number; y: number }): void {
  const s = st.scenario
  let i = 1
  const id = (n: number): string => (project === '' ? `task${n}` : `${project}#task${n}`)
  while (task(id(i)) !== undefined) i++
  const layout = { ...autoLayout(s), ...s.layout }
  const same = Object.entries(layout).filter(([k]) => projectOf(k) === project)
  const pos = at ?? {
    x: same.length > 0 ? Math.max(...same.map(([, p]) => p.x)) + W + 52 : 20,
    y:
      same.length > 0
        ? same[0]![1].y
        : Math.max(20, ...Object.values(layout).map((p) => p.y + H + 14)),
  }
  const t: SimTask = {
    id: id(i),
    deps: [],
    exec: true,
    cache: true,
    ran: { ms: 30_000, cores: 1, memory: 5e8 },
  }
  st.selected = { kind: 'task', id: t.id }
  set({ ...s, tasks: [...s.tasks, t], layout: { ...layout, [t.id]: pos } })
}

function remove(sel: Selection): void {
  const s = st.scenario
  if (sel.kind === 'edge') {
    st.selected = undefined
    set({
      ...s,
      tasks: s.tasks.map((t) =>
        t.id === sel.to ? { ...t, deps: t.deps.filter((d) => d !== sel.from) } : t,
      ),
    })
    return
  }
  const { [sel.id]: _gone, ...layout } = s.layout ?? {}
  st.selected = undefined
  set({
    ...s,
    layout,
    tasks: s.tasks
      .filter((t) => t.id !== sel.id)
      .map((t) => ({ ...t, deps: t.deps.filter((d) => d !== sel.id) })),
  })
}

function dependsOn(a: string, b: string): boolean {
  const seen = new Set<string>()
  const walk = (id: string): boolean => {
    if (id === b) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (task(id)?.deps ?? []).some(walk)
  }
  return walk(a)
}

function addEdge(from: string, to: string): void {
  if (task(to)?.deps.includes(from) === true) return
  if (dependsOn(from, to))
    return status(`${from} already waits on ${to}: that edge would make a cycle`)
  updateTask(to, (t) => ({ ...t, deps: [...t.deps, from] }))
}

// ---- the planner's play -------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | undefined
let seq = 0
function schedulePlay(): void {
  clearTimeout(timer)
  timer = setTimeout(() => void plan(), 200)
}

async function plan(): Promise<void> {
  const mine = ++seq
  const started = performance.now()
  status('planning…')
  const res = await fetch('/api/play', { method: 'POST', body: JSON.stringify(st.scenario) })
  const body = (await res.json()) as { schedule?: Schedule; problems?: string[] }
  if (mine !== seq) return
  if (body.schedule === undefined) {
    st.problems = body.problems ?? ['the planner failed']
    status('')
    drawRun()
    return
  }
  st.problems = []
  st.planner = body.schedule
  st.plannerM = metrics(st.scenario, st.planner)
  if (st.scenario.expected !== undefined && !st.edited) st.edited = true
  const drawn = st.mine ?? st.scenario.expected
  // Untouched, the drawn run is the planner's as the sim played it; settled only once moved.
  st.mine =
    st.edited && drawn !== undefined ? settle(st.scenario, merge(drawn, st.planner)) : st.planner
  st.mineM = metrics(st.scenario, st.mine)
  status(`planned in ${Math.round(performance.now() - started)} ms`)
  drawRun()
}

/** The drawn run kept where its tasks still run; a task new to the graph where the planner put it. */
function merge(mine: Schedule, planner: Schedule): Schedule {
  const live = new Set(st.scenario.tasks.filter(runs).map((t) => t.id))
  const slots = mine.slots.filter((x) => live.has(x.id))
  const have = new Set(slots.map((x) => x.id))
  const lanes = [...mine.lanes]
  for (const x of planner.slots)
    if (!have.has(x.id)) {
      slots.push(x)
      if (!lanes.some((l) => l.id === x.worker))
        lanes.push(planner.lanes.find((l) => l.id === x.worker)!)
    }
  return { lanes, slots, endMs: 0 }
}

function changeMine(next: Schedule): void {
  st.edited = true
  st.mine = settle(st.scenario, next)
  st.mineM = metrics(st.scenario, st.mine)
  set({ ...st.scenario, expected: st.mine }, false)
  drawRun()
}

// ---- drawing ---------------------------------------------------------------

function drawGraph(): void {
  renderGraph($('canvas'), st.scenario, {
    selected: st.selected,
    critical: new Set(st.plannerM?.criticalPath ?? []),
    onSelect: (sel) => {
      st.selected = sel
      drawGraph()
      drawInspector()
    },
    onMove: (id, x, y) => {
      st.selected = { kind: 'task', id }
      drawInspector()
      const layout = { ...autoLayout(st.scenario), ...st.scenario.layout, [id]: { x, y } }
      set({ ...st.scenario, layout }, false)
    },
    onEdge: addEdge,
  })
  const name = $<HTMLInputElement>('name')
  if (document.activeElement !== name) name.value = st.scenario.name
}

function drawRun(): void {
  const p = st.planner
  const pm = st.plannerM
  const box = $('metrics')
  if (st.problems.length > 0) {
    box.innerHTML = `<div class="problems">${st.problems.map(esc).join('<br>')}</div>`
    return
  }
  if (p === undefined || pm === undefined || st.mine === undefined || st.mineM === undefined) return
  const span = Math.max(p.endMs, st.mine.endMs, pm.lineMs, 1) * 1.04
  const widthPx = Math.max(600, $('planner').clientWidth - 170)
  const view = { spanMs: span, widthPx, colors: colors(st.scenario) }
  renderTimeline($('planner'), st.scenario, p, pm, view)
  renderTimeline($('mine'), st.scenario, st.mine, st.mineM, {
    ...view,
    onChange: changeMine,
    onRemoveLane: (id) =>
      changeMine({ ...st.mine!, lanes: st.mine!.lanes.filter((l) => l.id !== id) }),
  })
  box.innerHTML = metricsTable(pm, st.mineM) + legend()
  $('details').innerHTML =
    `<div class="lists">${details('Planner', pm)}${details('Yours', st.mineM)}</div>`
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
const cs = (coreMs: number): string => `${+(coreMs / 1000).toFixed(0)} core·s`
const pct = (v: number, of: number): string =>
  of > 0 ? ` <small>${v >= 0 ? '+' : ''}${((v / of) * 100).toFixed(1)}%</small>` : ''

function metricsTable(a: Metrics, b: Metrics): string {
  type Row = [
    label: string,
    get: (m: Metrics) => number,
    fmt: (v: number, m: Metrics) => string,
    lower?: boolean,
  ]
  const rows: Row[] = [
    ['Run ends', (m) => m.endMs, (v) => sec(v)],
    ['Line: first startup + critical path', (m) => m.lineMs, (v) => sec(v), false],
    ['Over the line', (m) => m.overLineMs, (v, m) => sec(v) + pct(v, m.lineMs)],
    ['Compute held', (m) => m.heldCoreMs, (v) => cs(v)],
    ['Compute floor: task core time + fewest startups', (m) => m.floorCoreMs, (v) => cs(v), false],
    ['Over the floor', (m) => m.overFloorCoreMs, (v, m) => cs(v) + pct(v, m.floorCoreMs)],
    [
      'Workers joined (fewest that fit the line)',
      (m) => m.workers,
      (v, m) => `${v} <small>(${m.minWorkers})</small>`,
    ],
    ['Empty workers', (m) => m.empty.length, (v) => String(v)],
    ['Asked, cancelled before joining', (m) => m.cancelled.length, (v) => String(v)],
    [
      'Idle gaps: online, nothing running',
      (m) => m.gapMs,
      (v, m) => `${sec(v)} <small>in ${m.gaps.length}</small>`,
    ],
    ['Idle cores while online', (m) => m.idleCoreMs, (v) => cs(v)],
    [
      'Fake waits: ready, cores free, not started',
      (m) => m.fakeWaitMs,
      (v, m) => `${sec(v)} <small>over ${m.fakeWaits.length} tasks</small>`,
    ],
    ['Workers over-booked: a task slowed', (m) => m.overbooked.length, (v) => String(v)],
    ['Impossible: before its dependencies or worker', (m) => m.violations.length, (v) => String(v)],
  ]
  const body = rows
    .map(([label, get, fmt, lower = true]) => {
      const d = get(b) - get(a)
      const cls = !lower || Math.abs(d) < 1e-6 ? '' : d < 0 ? 'better' : 'worse'
      const ds =
        Math.abs(d) < 1e-6
          ? ''
          : `${d > 0 ? '+' : '−'}${fmt(Math.abs(d), b).replace(/<small>.*<\/small>/, '')}`
      return `<tr><td>${label}</td><td>${fmt(get(a), a)}</td><td>${fmt(get(b), b)}</td><td class="${cls}">${ds}</td></tr>`
    })
    .join('')
  return `<table><thead><tr><th></th><th>Planner</th><th>Yours</th><th>Yours − planner</th></tr></thead><tbody>${body}</tbody></table>`
}

function legend(): string {
  const projects = [...colors(st.scenario)]
    .slice(0, 12)
    .map(
      ([p, c]) =>
        `<span><i style="background:${c}"></i>${esc(p === '' ? '(no project)' : p)}</span>`,
    )
    .join('')
  return `<div class="legend"><span><i style="background:repeating-linear-gradient(135deg,#2c333b 0 3px,transparent 3px 6px)"></i>worker starting</span>${projects}<span><i style="outline:2px solid #f2f5ef;outline-offset:-2px"></i>critical path</span><span><i style="background:rgb(255 107 107 / 30%)"></i>idle gap</span><span><i style="background:#ff9d42;height:2px"></i>fake wait</span><span><i style="background:rgb(0 0 0 / 50%)"></i>check and save</span></div>`
}

function details(title: string, m: Metrics): string {
  const li = (xs: readonly string[]): string =>
    xs.length === 0 ? '<li>none</li>' : xs.map((x) => `<li>${esc(x)}</li>`).join('')
  const gaps = [...m.gaps].sort((a, b) => b.to - b.from - (a.to - a.from)).slice(0, 8)
  return `<div><h3>${title}</h3>
    <b>Empty workers</b><ul>${li(m.empty)}</ul>
    <b>Fake waits</b><ul>${li(m.fakeWaits.slice(0, 8).map((w) => `${w.task}: ready ${sec(w.readyAt)}, started ${sec(w.startAt)}, ${sec(w.freeMs)} with cores free`))}</ul>
    <b>Longest idle gaps</b><ul>${li(gaps.map((g) => `${g.worker}: ${sec(g.from)} to ${sec(g.to)}`))}</ul>
    <b>Impossible</b><ul>${li(m.violations.slice(0, 12))}</ul>
    <b>Over-booked</b><ul>${li(m.overbooked.slice(0, 8))}</ul></div>`
}

function drawInspector(): void {
  const box = $('inspector')
  const sel = st.selected
  if (sel?.kind === 'edge') {
    box.innerHTML = `<h3>Edge</h3><p><code>${esc(sel.to)}</code> waits for <code>${esc(sel.from)}</code>.</p><button class="danger" id="rm">Remove edge</button>`
    $('rm').onclick = () => remove(sel)
    return
  }
  const t = sel?.kind === 'task' ? task(sel.id) : undefined
  if (t !== undefined) return taskForm(box, t)
  workersForm(box)
}

function taskForm(box: HTMLElement, t: SimTask): void {
  const project = projectOf(t.id)
  const name = project === '' ? t.id : t.id.slice(project.length + 1)
  const mode = t.known === null ? 'none' : t.known === undefined ? 'same' : 'number'
  const projects = [...new Set(st.scenario.tasks.map((u) => projectOf(u.id)))]
  box.innerHTML = `<h3>Task</h3>
    <label>Project <input type="text" id="t-project" list="projects" value="${esc(project)}"></label>
    <datalist id="projects">${projects.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
    <label>Name <input type="text" id="t-name" value="${esc(name)}"></label>
    <label>Runs <select id="t-runs"><option value="miss">missed: runs on a worker</option><option value="hit">cache hit: restored</option></select></label>
    <div id="t-ran">
      <label>Takes (s) <input type="number" id="t-ms" min="0" step="0.1" value="${(t.ran?.ms ?? 30_000) / 1000}"></label>
      <label>Cores <input type="number" id="t-cores" min="0.1" step="0.25" value="${t.ran?.cores ?? 1}"></label>
      <label>Save after (s) <input type="number" id="t-after" min="0" step="0.1" value="${(t.ran?.afterMs ?? 0) / 1000}"></label>
      <label>History <select id="t-mode"><option value="same">same as it takes</option><option value="none">none (unknown)</option><option value="number">a number</option></select></label>
      <label id="t-known-row">History (s) <input type="number" id="t-known" min="0" step="0.1" value="${t.known ? t.known.ms / 1000 : (t.ran?.ms ?? 0) / 1000}"></label>
    </div>
    <p class="source">Waits for: ${t.deps.length === 0 ? 'nothing' : t.deps.map(esc).join(', ')}</p>
    <div class="row"><button class="danger" id="t-rm">Delete task</button></div>`
  const runsSel = $<HTMLSelectElement>('t-runs')
  runsSel.value = t.ran === undefined ? 'hit' : 'miss'
  $('t-ran').hidden = t.ran === undefined
  const modeSel = $<HTMLSelectElement>('t-mode')
  modeSel.value = mode
  $('t-known-row').hidden = mode !== 'number'
  const num = (id: string): number => Number($<HTMLInputElement>(id).value)
  const apply = (): void => {
    const ran =
      runsSel.value === 'hit'
        ? undefined
        : {
            ...(t.ran ?? { memory: 5e8 }),
            ms: num('t-ms') * 1000,
            cores: num('t-cores'),
            ...(num('t-after') > 0 ? { afterMs: num('t-after') * 1000 } : {}),
          }
    if (ran !== undefined && num('t-after') <= 0) delete (ran as { afterMs?: number }).afterMs
    const m = modeSel.value
    updateTask(t.id, (u) => {
      const { ran: _r, known: _k, ...rest } = u
      return {
        ...rest,
        ...(ran === undefined ? {} : { ran }),
        ...(m === 'none'
          ? { known: null }
          : m === 'number'
            ? { known: { ms: num('t-known') * 1000, memory: ran?.memory ?? 5e8 } }
            : {}),
      }
    })
  }
  for (const id of ['t-ms', 't-cores', 't-after', 't-known']) $(id).onchange = apply
  runsSel.onchange = apply
  modeSel.onchange = apply
  const rename = (): void => {
    const p = $<HTMLInputElement>('t-project').value.trim()
    const n = $<HTMLInputElement>('t-name').value.trim()
    if (n !== '') renameTask(t.id, p === '' ? n : `${p}#${n}`)
  }
  $('t-project').onchange = rename
  $('t-name').onchange = rename
  $('t-rm').onclick = () => remove({ kind: 'task', id: t.id })
}

function workersForm(box: HTMLElement): void {
  const s = st.scenario
  const expects = s.options.warmUpsMs ?? {}
  const src = s.source
  box.innerHTML = `<h3>Workers</h3>
    <table><thead><tr><th>kind</th><th>cores</th><th>startup s</th><th>planner expects s</th><th>max</th><th></th></tr></thead><tbody>
    ${s.sizes
      .map(
        (
          z,
          i,
        ) => `<tr><td><input type="text" data-i="${i}" data-k="name" value="${esc(z.name)}"></td>
      <td><input type="number" data-i="${i}" data-k="cpu" min="1" value="${z.cpu}"></td>
      <td><input type="number" data-i="${i}" data-k="startupMs" min="0" step="0.5" value="${z.startupMs / 1000}"></td>
      <td><input type="number" data-i="${i}" data-k="expects" min="0" step="0.5" placeholder="20" value="${expects[z.name] === undefined ? '' : expects[z.name]! / 1000}"></td>
      <td><input type="number" data-i="${i}" data-k="max" min="1" placeholder="∞" value="${Number.isFinite(z.max) ? z.max : ''}"></td>
      <td>${s.sizes.length > 1 ? `<button data-rm="${i}">×</button>` : ''}</td></tr>`,
      )
      .join('')}
    </tbody></table>
    <div class="row"><button id="add-size">+ Worker kind</button></div>
    ${s.warmUps === undefined ? '' : '<p class="hint">This case recorded each worker\'s own startup; changing a kind\'s startup drops that record for it.</p>'}
    <p class="hint">Startup: from the ask to the join. Planner expects: the warm-up it learned from earlier runs (empty: its 20 s default).</p>
    <h3>Run options <small>the sim's, as JSON</small></h3>
    <textarea id="opts" rows="8">${esc(JSON.stringify({ options: s.options, ...(s.lost ? { lost: s.lost } : {}), ...(s.warmUps ? { warmUps: s.warmUps } : {}) }, null, 1))}</textarea>
    <div class="row"><button id="opts-apply">Apply options</button></div>
    ${src === undefined ? '' : `<h3>From the suite</h3><p class="source">${esc(src.file)}:${src.line}<br>${esc(src.title)}${src.endMs === undefined ? '' : `<br>ended at ${sec(src.endMs)} there`}</p>`}
    <p class="hint">Select a task to edit it. ${s.tasks.length} tasks.</p>`
  for (const input of box.querySelectorAll<HTMLInputElement>('input[data-k]'))
    input.onchange = () => {
      const i = Number(input.dataset.i)
      const k = input.dataset.k!
      const z = s.sizes[i]!
      const v = input.value.trim()
      if (k === 'expects') {
        const w = { ...expects }
        if (v === '') delete w[z.name]
        else w[z.name] = Number(v) * 1000
        return set({ ...s, options: { ...s.options, warmUpsMs: w } })
      }
      let next: WorkerSpec = z
      if (k === 'name') next = { ...z, name: v }
      if (k === 'cpu') next = { ...z, cpu: Number(v) }
      if (k === 'startupMs') next = { ...z, startupMs: Number(v) * 1000 }
      if (k === 'max') next = { ...z, max: v === '' ? Infinity : Number(v) }
      const warmUps = k === 'startupMs' ? s.warmUps?.filter((w) => w.size !== z.name) : s.warmUps
      set({
        ...s,
        sizes: s.sizes.map((y, j) => (j === i ? next : y)),
        ...(warmUps === undefined || warmUps.length === 0 ? { warmUps: undefined } : { warmUps }),
      } as Scenario)
    }
  for (const b of box.querySelectorAll<HTMLButtonElement>('button[data-rm]'))
    b.onclick = () => set({ ...s, sizes: s.sizes.filter((_, j) => j !== Number(b.dataset.rm)) })
  $('add-size').onclick = () => {
    let n = s.sizes.length + 1
    while (s.sizes.some((z) => z.name === `kind${n}`)) n++
    const base = s.sizes[0]!
    set({ ...s, sizes: [...s.sizes, { ...base, name: `kind${n}`, startupMs: DEFAULT_STARTUP_MS }] })
  }
  $('opts-apply').onclick = () => {
    try {
      const v = JSON.parse($<HTMLTextAreaElement>('opts').value) as Pick<
        Scenario,
        'options' | 'lost' | 'warmUps'
      >
      const { lost: _l, warmUps: _w, ...rest } = s
      set({
        ...rest,
        options: v.options ?? {},
        ...(v.lost ? { lost: v.lost } : {}),
        ...(v.warmUps ? { warmUps: v.warmUps } : {}),
      })
    } catch (e) {
      status(`options: ${(e as Error).message}`)
    }
  }
}

// ---- picking, import, export ---------------------------------------------

function status(text: string): void {
  $('status').textContent = text
}

function load(s: Scenario, from: string): void {
  st.selected = undefined
  st.edited = false
  st.mine = undefined
  st.planner = undefined
  set(s)
  status(`loaded ${from}`)
}

function loadText(text: string, from: string): void {
  const r = read(text)
  if (r.scenario === undefined) {
    st.problems = r.problems
    drawRun()
    return status(`${from}: ${r.problems.length} problems`)
  }
  load(r.scenario, from)
}

interface CaseRow {
  i: number
  name: string
  source?: { file: string; line: number }
}

async function fillPicker(): Promise<void> {
  const pick = $<HTMLSelectElement>('pick')
  const [cases, files] = await Promise.all([
    fetch('/api/cases').then(
      (r) => r.json() as Promise<{ phase: string; error?: string; cases: CaseRow[] }>,
    ),
    fetch('/api/files').then((r) => r.json() as Promise<{ i: number; name: string }[]>),
  ])
  const groups = new Map<string, CaseRow[]>()
  for (const c of cases.cases)
    groups.set(c.source?.file ?? 'other', [...(groups.get(c.source?.file ?? 'other') ?? []), c])
  pick.innerHTML = `<option value="">Pick a scenario…</option><option value="starter">New: three projects</option>${
    files.length === 0
      ? ''
      : `<optgroup label="Files">${files.map((f) => `<option value="file:${f.i}">${esc(f.name)}</option>`).join('')}</optgroup>`
  }${[...groups]
    .map(
      ([file, cs]) =>
        `<optgroup label="${esc(file)}">${cs.map((c) => `<option value="case:${c.i}">${esc(c.name)}</option>`).join('')}</optgroup>`,
    )
    .join('')}${
    cases.phase === 'loading'
      ? '<option disabled>sim tests: recording every case…</option>'
      : cases.phase === 'error'
        ? `<option disabled>sim tests failed: ${esc(cases.error ?? '')}</option>`
        : ''
  }`
  if (cases.phase === 'loading') setTimeout(() => void fillPicker(), 3000)
}

$('pick').onchange = async () => {
  const v = $<HTMLSelectElement>('pick').value
  if (v === 'starter') return load(starter(), 'a new scenario')
  const [kind, i] = v.split(':')
  if (kind === 'case') loadText(await (await fetch(`/api/cases/${i}`)).text(), 'a sim test case')
  if (kind === 'file') loadText(await (await fetch(`/api/files/${i}`)).text(), 'a file')
}
$('new').onclick = () =>
  load(
    {
      format: FORMAT,
      name: 'New scenario',
      sizes: starter().sizes,
      options: starter().options,
      tasks: [],
    },
    'an empty scenario',
  )
$('import').onclick = () => $('file').click()
$('rerecord').onclick = async () => {
  await fetch('/api/cases/refresh', { method: 'POST' })
  status('recording the sim tests…')
  void fillPicker()
}
$<HTMLInputElement>('file').onchange = async () => {
  const f = $<HTMLInputElement>('file').files?.[0]
  if (f !== undefined) loadText(await f.text(), f.name)
}
$('paste').onclick = () => $<HTMLDialogElement>('paste-dialog').showModal()
$<HTMLDialogElement>('paste-dialog').onclose = () => {
  if ($<HTMLDialogElement>('paste-dialog').returnValue === 'load')
    loadText($<HTMLTextAreaElement>('paste-text').value, 'pasted JSON')
}
document.addEventListener('dragover', (e) => e.preventDefault())
document.addEventListener('drop', async (e) => {
  e.preventDefault()
  const f = e.dataTransfer?.files[0]
  if (f !== undefined) loadText(await f.text(), f.name)
})
$('export').onclick = () => $<HTMLDialogElement>('export-dialog').showModal()
$<HTMLDialogElement>('export-dialog').onclose = async () => {
  const how = $<HTMLDialogElement>('export-dialog').returnValue
  if (how !== 'copy' && how !== 'save') return
  if (st.planner === undefined) return status('nothing planned yet')
  const r = report(
    st.scenario,
    st.planner,
    st.edited ? st.mine : undefined,
    $<HTMLTextAreaElement>('note').value,
  )
  const text = JSON.stringify(r, null, 1)
  if (how === 'copy') {
    await navigator.clipboard.writeText(text)
    return status('copied the JSON')
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  a.download = `${st.scenario.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'scenario'}.json`
  a.click()
  status(`saved ${a.download}`)
}
$<HTMLInputElement>('name').onchange = () =>
  set({ ...st.scenario, name: $<HTMLInputElement>('name').value }, false)
$('add-project').onclick = () => {
  const name = prompt('Project name')?.trim()
  if (name) addTask(name)
}
$('add-task').onclick = () => {
  const sel = st.selected
  const p = sel?.kind === 'task' ? projectOf(sel.id) : projectOf(st.scenario.tasks[0]?.id ?? '')
  addTask(p)
}
$('layout').onclick = () => {
  const { layout: _l, ...rest } = st.scenario
  set(rest as Scenario, false)
}
$('reset').onclick = () => {
  if (st.planner === undefined) return
  st.edited = false
  const { expected: _e, ...rest } = st.scenario
  st.mine = st.planner
  st.mineM = st.plannerM
  set(rest as Scenario, false)
  drawRun()
}
$('compact').onclick = () => st.mine && changeMine(compact(st.scenario, st.mine))
$('add-worker').onclick = () => {
  if (st.mine === undefined) return
  const z = st.scenario.sizes[0]!
  let k = 1
  while (st.mine.lanes.some((l) => l.id === `${z.name}#${k}`)) k++
  changeMine({
    ...st.mine,
    lanes: [
      ...st.mine.lanes,
      {
        id: `${z.name}#${k}`,
        size: z.name,
        cores: z.cpu,
        platform: z.platform ?? st.scenario.options.home ?? '',
        spawnAt: 0,
        joinAt: z.startupMs,
        leaveAt: z.startupMs,
      },
    ],
  })
}
document.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  if ((e.key === 'Delete' || e.key === 'Backspace') && st.selected !== undefined)
    remove(st.selected)
})
window.addEventListener('resize', drawRun)

// ---- start -----------------------------------------------------------------

const url = new URLSearchParams(location.search).get('url')
if (url !== null) {
  void fetch(url).then(async (r) => loadText(await r.text(), url))
} else {
  const saved = localStorage.getItem(SAVED)
  if (saved === null) load(starter(), 'a new scenario')
  else loadText(saved, 'your last scenario')
}
void fillPicker()
