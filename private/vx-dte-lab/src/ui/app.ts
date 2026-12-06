// The page: pick or build a scenario, the planner plays it on the server,
// you draw a better run, and the JSON carries all of it.

import { read, report } from '../report.ts'
import {
  FORMAT,
  projectOf,
  runs,
  starter,
  type Scenario,
  type SimTask,
  type WorkerSpec,
} from '../scenario.ts'
import { compact, dependants, metrics, place, type Metrics, type Schedule } from '../schedule.ts'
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
    st.edited && drawn !== undefined
      ? place(st.scenario, merge(drawn, st.planner), () => true)
      : st.planner
  st.mineM = metrics(st.scenario, st.mine)
  status(`planned in ${Math.round(performance.now() - started)} ms`)
  drawRun()
}

/** The drawn run kept where its tasks still run; a task new to the graph where the planner put it. */
function merge(mine: Schedule, planner: Schedule): Schedule {
  const live = new Set(st.scenario.tasks.filter(runs).map((t) => t.id))
  const slots = mine.slots.filter((x) => live.has(x.id))
  const have = new Set(slots.map((x) => x.id))
  const cpu = new Map(st.scenario.sizes.map((z) => [z.name, z.cpu]))
  const lanes = mine.lanes.map((l) => ({ ...l, cores: cpu.get(l.size) ?? l.cores }))
  for (const x of planner.slots)
    if (!have.has(x.id)) {
      slots.push(x)
      if (!lanes.some((l) => l.id === x.worker))
        lanes.push(planner.lanes.find((l) => l.id === x.worker)!)
    }
  return { lanes, slots, endMs: 0 }
}

/** `next` placed so the graph holds: a task never starts before its dependencies end or where its cores are taken. */
function changeMine(next: Schedule, moved?: string): void {
  st.edited = true
  // What waits on a moved task follows it, earlier too; every other task keeps its start where it can.
  const loose = moved === undefined ? new Set<string>() : dependants(st.scenario, moved)
  st.mine = place(st.scenario, next, (id) => !loose.has(id))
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
    onMove: (id, worker, start) =>
      changeMine(
        {
          ...st.mine!,
          slots: st.mine!.slots.map((x) => (x.id === id ? { ...x, worker, start } : x)),
        },
        id,
      ),
    // A worker's cores are its kind's, so the planner plays the same workers yours do.
    onLaneCores: (size, cpu) =>
      set({
        ...st.scenario,
        sizes: st.scenario.sizes.map((z) => (z.name === size ? { ...z, cpu } : z)),
      }),
    onRemoveLane: (id) =>
      changeMine({ ...st.mine!, lanes: st.mine!.lanes.filter((l) => l.id !== id) }),
  })
  box.innerHTML = metricsTable(pm, st.mineM)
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
    ['Compute: cores held, startups included', (m) => m.heldCoreMs, (v) => cs(v)],
    ['Over the compute floor', (m) => m.overFloorCoreMs, (v, m) => cs(v) + pct(v, m.floorCoreMs)],
    ['Workers', (m) => m.workers, (v, m) => `${v} <small>fewest ${m.minWorkers}</small>`],
    ['Empty workers', (m) => m.empty.length, (v) => String(v)],
    ['Idle on a worker', (m) => m.gapMs, (v) => sec(v)],
    [
      'Impossible: before its dependencies, wrong worker',
      (m) => m.violations.length,
      (v) => String(v),
    ],
    ['Workers over-booked', (m) => m.overbooked.length, (v) => String(v)],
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

function drawInspector(): void {
  // The workers stay in view: what a selection shows goes under them.
  $('inspector').innerHTML = '<div id="kinds"></div><div id="picked"></div>'
  workersForm($('kinds'))
  const box = $('picked')
  const sel = st.selected
  if (sel?.kind === 'edge') {
    box.innerHTML = `<h3>Edge</h3><p><code>${esc(sel.to)}</code> waits for <code>${esc(sel.from)}</code>.</p><button class="danger" id="rm">Remove edge</button>`
    $('rm').onclick = () => remove(sel)
    return
  }
  const t = sel?.kind === 'task' ? task(sel.id) : undefined
  if (t !== undefined) taskForm(box, t)
  else box.innerHTML = '<p class="hint">Select a task to edit it.</p>'
}

function taskForm(box: HTMLElement, t: SimTask): void {
  const project = projectOf(t.id)
  const name = project === '' ? t.id : t.id.slice(project.length + 1)
  const ms = t.ran?.ms ?? 0
  const known = t.known === null ? undefined : (t.known?.ms ?? ms)
  const projects = [...new Set(st.scenario.tasks.map((u) => projectOf(u.id)))]
  box.innerHTML = `<h3>Task</h3>
    <label>Project <input type="text" id="t-project" list="projects" value="${esc(project)}"></label>
    <datalist id="projects">${projects.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
    <label>Name <input type="text" id="t-name" value="${esc(name)}"></label>
    <label>Takes (s) <input type="number" id="t-ms" min="0" step="0.1" value="${ms / 1000}"></label>
    <label>Cores <input type="number" id="t-cores" min="0" step="0.25" value="${t.ran?.cores ?? 1}"></label>
    <label class="check"><input type="checkbox" id="t-has"${known === undefined ? '' : ' checked'}> History</label>
    <label id="t-known-row">History says (s) <input type="number" id="t-known" min="0" step="0.1" value="${(known ?? ms) / 1000}"></label>
    <p class="source">Waits for: ${t.deps.length === 0 ? 'nothing' : t.deps.map(esc).join(', ')}</p>
    <div class="row"><button class="danger" id="t-rm">Delete task</button></div>`
  const has = $<HTMLInputElement>('t-has')
  $('t-known-row').hidden = !has.checked
  const num = (id: string): number => Number($<HTMLInputElement>(id).value)
  // History is written only when its own fields change: untouched, it keeps meaning
  // what it meant (the task's own time, a number, or none). A cache hit stays one
  // until it is given a time.
  const apply = (history: boolean): void => {
    const hit = t.ran === undefined && num('t-ms') === 0
    const ran = { ...(t.ran ?? { memory: 5e8 }), ms: num('t-ms') * 1000, cores: num('t-cores') }
    updateTask(t.id, (u) => {
      const { ran: _r, known, ...rest } = u
      const k = !history
        ? known
        : has.checked
          ? { ms: num('t-known') * 1000, memory: ran.memory }
          : null
      return { ...rest, ...(hit ? {} : { ran }), ...(k === undefined ? {} : { known: k }) }
    })
  }
  for (const id of ['t-ms', 't-cores']) $(id).onchange = () => apply(false)
  for (const id of ['t-known', 't-has']) $(id).onchange = () => apply(true)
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
  box.innerHTML = `<h3>Workers</h3>
    <table><thead><tr><th>kind</th><th>cores</th><th>startup s</th><th>max</th><th></th></tr></thead><tbody>
    ${s.sizes
      .map(
        (
          z,
          i,
        ) => `<tr><td><input type="text" data-i="${i}" data-k="name" value="${esc(z.name)}"></td>
      <td><input type="number" data-i="${i}" data-k="cpu" min="1" value="${z.cpu}"></td>
      <td><input type="number" data-i="${i}" data-k="startupMs" min="0" step="0.5" value="${z.startupMs / 1000}"></td>
      <td><input type="number" data-i="${i}" data-k="max" min="1" placeholder="∞" value="${Number.isFinite(z.max) ? z.max : ''}"></td>
      <td>${s.sizes.length > 1 ? `<button data-rm="${i}">×</button>` : ''}</td></tr>`,
      )
      .join('')}
    </tbody></table>
    <p class="hint">Startup: from the ask to the join. Max: how many the run may ask.</p>
    ${s.source === undefined ? '' : `<p class="source">From ${esc(s.source.file)}:${s.source.line}<br>${esc(s.source.title)}</p>`}`
  for (const input of box.querySelectorAll<HTMLInputElement>('input[data-k]'))
    input.onchange = () => {
      const i = Number(input.dataset.i)
      const k = input.dataset.k!
      const z = s.sizes[i]!
      const v = input.value.trim()
      let next: WorkerSpec = z
      if (k === 'name') next = { ...z, name: v }
      if (k === 'cpu') next = { ...z, cpu: Number(v) }
      if (k === 'startupMs') next = { ...z, startupMs: Number(v) * 1000 }
      if (k === 'max') next = { ...z, max: v === '' ? Infinity : Number(v) }
      // A recorded startup per worker would hide the one typed here.
      const warmUps = k === 'startupMs' ? s.warmUps?.filter((w) => w.size !== z.name) : s.warmUps
      set({
        ...s,
        sizes: s.sizes.map((y, j) => (j === i ? next : y)),
        ...(warmUps === undefined || warmUps.length === 0 ? { warmUps: undefined } : { warmUps }),
      } as Scenario)
    }
  for (const b of box.querySelectorAll<HTMLButtonElement>('button[data-rm]'))
    b.onclick = () => set({ ...s, sizes: s.sizes.filter((_, j) => j !== Number(b.dataset.rm)) })
}

function addSize(): void {
  const s = st.scenario
  let n = s.sizes.length + 1
  while (s.sizes.some((z) => z.name === `kind${n}`)) n++
  st.selected = undefined
  set({ ...s, sizes: [...s.sizes, { ...s.sizes[0]!, name: `kind${n}` }] })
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
$('add-kind').onclick = addSize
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
