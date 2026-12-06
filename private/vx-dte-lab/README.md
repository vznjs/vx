# vx DTE lab

A local app to see what the DTE planner does with a graph, draw what it
should have done, and hand both over as one JSON.

```sh
vx run @vzn/vx-dte-lab#dev        # or: bun private/vx-dte-lab/src/serve.ts
# open http://localhost:4747
bun private/vx-dte-lab/src/serve.ts report.json other.json   # these show under "Files"
```

- **Graph**: add projects and tasks, drag from a task's ● to another to
  make it wait for the first. Per task: how long it takes, its cores, and
  its history (a number, or none).
- **Workers**: each kind's cores, startup and max.
- **Planner**: vx-dte's own sim (`packages/vx-dte/tests/sim.ts`) over its
  own `Planner`, the code the orchestrator runs. Never a copy.
- **Yours**: drag a task to another time or worker. It lands at the first
  start the graph allows (its dependencies saved, the worker joined, its
  cores free), and what waits on it moves along.
- **Metrics**: the end against the line (each platform's first startup
  plus the critical path), compute held against the floor (every task's
  core time plus the startups of the fewest workers that end by the line),
  workers, empty workers, idle time, and impossible or over-booked starts.
- **Sim tests**: every `simulate` call of vx-dte's sim tests, recorded
  with `VX_DTE_SIM_RECORD` the first time the server starts (about 20 s),
  and again whenever vx-dte's sources change (cached in `.cases/`). Only
  small cases are listed: 3 projects and 10 tasks at most.

## The JSON

One shape for a scenario, an import and an export (`src/scenario.ts`,
`src/report.ts`): `format: "vx-dte-lab/1"`, `name`, `sizes` (each with
`startupMs`), `tasks` (the sim's `SimTask`: `ran` is how it ran, `known`
what history said, `null` for none), `options` (the sim's options),
optional `layout`, `note` and `expected` (the run drawn by hand). An export adds
`report`: the planner's schedule and metrics, the expected ones, and the
delta (expected less planner). An import ignores `report`. `null` stands
for Infinity (a size with no max).
