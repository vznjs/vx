# vx DTE lab

A local app to see what the DTE planner does with a graph, draw what it
should have done, and hand both over as one JSON.

```sh
vx run @vzn/vx-dte-lab#dev        # or: bun private/vx-dte-lab/src/serve.ts
# open http://localhost:4747
bun private/vx-dte-lab/src/serve.ts report.json other.json   # these show under "Files"
```

- **Graph**: projects, tasks and links. Drag from a task's ● to another
  to make it wait for the first. Per task: its time, cores and history
  (empty: none).
- **Workers**: one timeline, a row per worker, each with its cores as a
  preset (xs 1 to xxl 32) or a number. **Any size workers** lets the
  planner also ask any number of each preset.
- **Planner**: vx-dte's own sim (`packages/vx-dte/tests/sim.ts`) over its
  own `Planner`, the code the orchestrator runs. Never a copy. Its run is
  drawn on the rows, with its wall time and CPU time (every worker's cores
  from its ask to its leave).
- **Moving**: drag a task to another worker or core. It starts as soon as
  its dependencies are done and its core is free; a worker with fewer
  cores than the task books refuses it. The moved run's numbers show
  beside the planner's. A worker closes once its last task is done.
- **Ideal**: the wall time no run can beat: the graph's longest chain after
  the first startup. Both runs show their wall time against it.
- **Best possible**: the best run found by trying every move (`src/solve.ts`):
  every task order the graph allows, on every worker and core, at every start
  that lines up with another task. Best = least wall time, then least CPU,
  then fewest workers. It says when the search stopped before trying all.
  It keeps the sim's rules: a task that reads files an uncached task left
  runs on that task's worker; a task wider than every kind runs on the
  widest, as many times longer (tasks sharing cores past a worker's size,
  each slowed, are no move of its own: the benchmark seeds it with the
  planner's plays, so the best is never worse than those); a worker leaves at its last command's end,
  its save going on without it. A planner run worse than it is a planner bug
  (gaps under 5 ms are the sim's steps, not a choice). The solver does not
  lose workers, so a case that loses one has a best no run reaches.
- **Benchmark**: `bun src/benchmark.ts` (on your machine, never in CI: it
  takes minutes) has the solver write the best run of every shape, the
  starter and each small sim test case, under every Test mix, to
  `tests/best.json`. `bun src/score.ts` plays the planner on all of them
  (with history and with none) and lists every gap: wall, then CPU, then
  workers. The lab's test fails if a planner run that keeps the rules ever
  beats a stored best. Grow it by adding a shape and running the benchmark.
- **Test**: shown when your run beats the planner. Plays both on every mix
  of task times (each task ×0.5, ×1, ×1.5; all combinations up to 729,
  else each task alone and all together), with history and without, and
  lists each mix your run fails (past the ideal wall time, or the planner better).
- **Shapes**: the smallest cases that each prove one shape (`src/shapes.ts`):
  a chain, a fork, a join, slack that fits, no history, a wide task, any
  size. Listed first in the picker.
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
