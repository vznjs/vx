#!/usr/bin/env bun
// The lab on localhost: the page, the planner's play of a scenario, and
// every sim test's play as a scenario to load.
//
//   bun src/serve.ts [scenario.json ...] [--port 4747]

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import page from './ui/index.html'
import { capture, sourcesKey } from './cases.ts'
import { play } from './play.ts'
import type { Schedule } from './schedule.ts'
import { SHAPES } from './shapes.ts'
import { solveApart } from './solve-apart.ts'
import { stress } from './stress.ts'
import { problems, projectOf, type Scenario } from './scenario.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '4747' } },
})

/** A case proves one thing, it does not bench: one with more projects or tasks is not listed. */
const MAX_PROJECTS = 3
const MAX_TASKS = 10
/** Moves the lab's solver may try: a few seconds; the lane says when it stopped short. */
const SOLVE_BUDGET = 1_500_000
const CASES = path.resolve(import.meta.dir, '../.cases')
let cases: Scenario[] = []
let state: { phase: 'loading' | 'ready' | 'error'; error?: string } = { phase: 'ready' }

async function load(): Promise<void> {
  state = { phase: 'loading' }
  try {
    cases = await capture(CASES)
    state = { phase: 'ready' }
  } catch (e) {
    state = { phase: 'error', error: (e as Error).message }
  }
}
// Recorded from the planner and tests as they are now, or again.
try {
  const saved = JSON.parse(readFileSync(path.join(CASES, 'cases.json'), 'utf8')) as {
    key: string
    cases: Scenario[]
  }
  if (saved.key !== (await sourcesKey())) throw new Error('stale')
  cases = saved.cases
  state = { phase: 'ready' }
} catch {
  void load()
}

/** Scenarios named on the command line: what a thread wrote for someone to load. */
const files = [
  ...positionals.map((f) => {
    const file = path.resolve(f)
    return { file, name: path.basename(file), text: () => readFileSync(file, 'utf8') }
  }),
  ...SHAPES.map((s) => ({ file: undefined, name: s.name, text: () => JSON.stringify(s) })),
]

const server = Bun.serve({
  port: Number(values.port),
  development: true,
  routes: {
    '/': page,
    '/api/cases': () =>
      Response.json({
        ...state,
        cases: cases
          .map((c, i) => ({ i, name: c.name, source: c.source, c }))
          .filter(
            ({ c }) =>
              c.tasks.length <= MAX_TASKS &&
              new Set(c.tasks.map((t) => projectOf(t.id))).size <= MAX_PROJECTS,
          )
          .map(({ c: _c, ...row }) => row),
      }),
    '/api/cases/:i': (req) => {
      const c = cases[Number(req.params.i)]
      return c === undefined ? new Response('no such case', { status: 404 }) : Response.json(c)
    },
    '/api/files': () => Response.json(files.map((f, i) => ({ i, name: f.name, file: f.file }))),
    '/api/files/:i': (req) => {
      const f = files[Number(req.params.i)]
      if (f === undefined) return new Response('no such file', { status: 404 })
      return new Response(f.text(), {
        headers: { 'content-type': 'application/json' },
      })
    },
    '/api/solve': {
      POST: async (req, srv) => {
        // Bun ends a request quiet for 10 s.
        srv.timeout(req, 0)
        const scenario = (await req.json()) as Scenario
        const bad = problems(scenario)
        if (bad.length > 0) return Response.json({ problems: bad }, { status: 400 })
        // A page waits for it: past this many moves it shows the best found so far.
        const { expected, ...rest } = scenario
        // Never worse than the planner's run or the one drawn by hand (`expected`).
        const seeds = [play(rest), ...(expected === undefined ? [] : [expected])]
        try {
          return Response.json(await solveApart(rest, SOLVE_BUDGET, seeds, req.signal))
        } catch (e) {
          return Response.json({ problems: [(e as Error).message] }, { status: 400 })
        }
      },
    },
    '/api/stress': {
      POST: async (req) => {
        const { scenario, mine } = (await req.json()) as { scenario: Scenario; mine: Schedule }
        const bad = problems(scenario)
        if (bad.length > 0) return Response.json({ problems: bad }, { status: 400 })
        try {
          return Response.json({ rows: stress(scenario, mine) })
        } catch (e) {
          return Response.json({ problems: [(e as Error).message] }, { status: 400 })
        }
      },
    },
    '/api/play': {
      POST: async (req) => {
        const s = (await req.json()) as Scenario
        const bad = problems(s)
        if (bad.length > 0) return Response.json({ problems: bad }, { status: 400 })
        try {
          return Response.json({ schedule: play(s) })
        } catch (e) {
          return Response.json({ problems: [(e as Error).message] }, { status: 400 })
        }
      },
    },
  },
})

console.log(`vx DTE lab: ${server.url}`)
