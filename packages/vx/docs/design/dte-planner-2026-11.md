# DTE planner: one model, one objective (2026-11)

Status: shipped, 2026-11-19. Code: `packages/vx-dte/src/plan/engine.ts`.

## Why

`@vzn/vx-dte` placed and sized a run with about 9,000 lines of greedy
rules (best-fit, holds, soon-holds, packing, a play, a flexible fallback)
and about twenty constants that each carried a guess about the world
(`UNKNOWN_MS`, `HEDGE`, `RISK`, `CHAIN_TIMES`, `OVERBOOK`, `LANES`,
`PIN_WAIT_MS`, the 5% margin, hold counts). Each rule fixed one measured
run; together they moved each other (#5325, reverted by #5326). The
`scheduler` option exposed four layers of them.

The engine replaces all of it with one model: a forecast, one objective,
one plan that every choice comes from. The live run and the sim drive the
same engine (`plan/planner.ts`), event by event.

## The model

**The machine.** A worker's tasks share its cores less what its machine
spends besides them, as an earlier run measured it of its size (a 4-core
small's runner agent and worker: 0.7 to 1.2 cores). Planned on all 4,
main 6604a3b's first waves booked up to 4.75 task cores a small and their
shards ran 1.5 to 2 times their history (2026-12-08). A worker is still
held, and priced, at its machine's cores. While their cores fit,
each runs at its own pace; past them each runs at `cores / Σ cores`. A
new worker costs its warm-up of held cores. A task fills a worker before
another is asked: a 10-core task facing one free core asks a worker, and
two small tasks share a busy one rather than pay a warm-up. A task wider
than every worker, ready now, may run on the whole cores free now, as
many times as long as it is short of its cores, when that ends sooner
than the worker whole later. A worker measuring more load than its tasks'
history and its machine's own use say spreads the excess over its unmeasured
tasks, else over all; the load it says is its tasks', its machine's own
use as the orchestrator books it already out. A
running task's pace is read from what its worker measures its tasks use,
more or less than history's cores: its share of that use, never what the
worker booked or its machine spends besides.

**Joins.** A size's warm-up is the mean of this run's joins, else
history's. Workers asked together join one after another, as a CI queue
lets them in: each a spread after the one of its size asked before it
(the spread this run's batches showed, else history's). A worker past
when it was due is queued, and no more of its size is asked meanwhile.

**The forecast.** A task's time is history's mean, scaled by how this
platform's finished tasks compared to history once two of them have
ended (one task is its own time, not the pace: M 2026-12-06), else an
earlier run's pace, with its spread: the spread of
took / history over its mean, this run's once two measured tasks ended,
before that an earlier run's (`pace-spread`, 0.22-0.25 on every main
run). Read as 0 at the start, every time was a fact: each lane planned to
end on the dot, workers asked at the last moment, and main 9600386's docs
chain began 39 s in (98 s, ideal 70.6; its sim 77.0 s, 72.5 with the
spread). A running
task's rest is the lognormal residual of what it has run. One backward
pass, with Clark's moments of a maximum (1961), gives each task its tail
to the run's end and the end's mean and variance. A task history never
measured counts for `unmeasured` cores, else the measured tasks' mean,
and takes the censored mean of every time seen: the measured tasks', the
unmeasured that ended, and each unmeasured still running past that mean
counted as ended at what it has run (the fixed point
`m = (Σ ended + Σ ran > m) / (#ended + #(ran > m))`). The first to end
are the short ones; they alone would say every unmeasured task is short
(a09 with a third unmeasured: 152 s, 135 s with the censored mean).
A running task short of the mean says nothing yet: counted in, two
0.35 s tasks ended and one 0.2 s into its run read 0.47 s, and a
worker was asked for nothing. While no task's time is known at
all, no idle worker leaves: the forecast has nothing to judge by.

**The objective,** compared in order, no weights: the run's expected
end, then the core-time workers are held (warm-ups included), then fewer
workers: workers asked at the start are judged one more at a time, and one
that ends as soon and holds as much on fewer workers wins (five 1-core
workers or one 4-core and one 1-core, 250 core·s each: the two). When every
time left is a fact, the plan is also made most slack first, on the workers
judged and on one more of each size: least slack first gives a long task
the wide worker the short ones would share (one 45 s task and four 30 s:
a 4-core worker for the four and a 1-core for the long one, not five). Lateness is `E[max(path, end)] − E[end]`, so a choice that only
spends slack costs nothing.

A task never runs on fewer cores than it uses while its platform has a
size with as many that the run may ask, or a worker of it online (M
2026-12-06: "a task can never run on smaller cpu"),
even when twice as long on half the cores would hold less; one pinned to
a worker that holds the files it reads runs there.

**The plan** (`plan3`). Each task, least slack first, is inserted where
it adds least expected lateness, then least held time: a worker's room
free the moment it is ready (a task may overshoot a worker's cores by
under one, every task there then running that much slower: what that
stretch adds past the run's end through the tasks running there,
started now or, on a worker asked now, starting as it joins, counts as
its lateness, so a 2.25-core task goes beside a 2-core chain on a 4-core
worker only when nothing else ends sooner, a
worker with room soon after included; a task the plan starts later is
planned again then, beside what runs), or a new worker asked one warm-up before it
is ready (now, for a size whose spread no run has learned: when it joins
is not known). A size whose joins spread is asked a lead (a fleet's
spread, then the slowest join seen) before the task is ready, or a
warm-up before when the task's slack covers that spread: a late join eats
slack, not the run's end. Asked now, its worker joined and waited held
(learned spread 15% of each warm-up: 6.5% more core-time than main, 0.5%
to 1.5% after). A task ready on an upstream with no history is ready on a
guess: asked a spread of that guess later when its slack covers it, and so
is one more worker whose first task is such a task; asked on the guess, a
worker that cannot be cancelled joined and waited for it (a third
unmeasured: up to 0.4% less core-time, no sim run ending later). A worker
asked for a task keeps its room for it: the risk to a task the plan placed
there since does not keep it from it (a ready task asked a new worker each
decide for 1 to 3 ms of such risk: 0.5 to 3.2 points less core-time against
main for both guessed families under every join). It waits for room behind
an unrelated task only when no new worker can join by then: a wait there
is a dependency the graph does not have (M 2026-12-06). The one
exception is a task whose time history keeps exactly (no spread; a pace
the run learned is in its time) and whose slack is at least its own time:
it may wait, since twice as long it still does not end the run. Read as
uncertain on a slower platform, a run twice its history asked a worker
for a task with 52 s of slack, and the sim's runs slower than history
held 7.6% more core-time than main. Its worker is asked by its latest start, so a worker asked
later for another task can take it too; with just its own time of slack,
by its ready time, as a late ask would spend that slack. While every
time left is known, a plan that asks each ready task's worker by its
latest start, whatever its slack, is made too and kept when it holds
less: its ready time cannot move earlier, and a 10 s startup asked 5 s
before its task could use it held 10 core·s for nothing. A task waiting
on an upstream keeps the ready-time ask, as a faster upstream would leave
it late on a line that moved. With few open tasks (every order within
the restarts' budget, twins counted once), that plan is made in every
order the graph allows: which tasks a late worker shares depends on
which is placed first. Without the
exception a sim of generated graphs held 15 to 20% more core-time than
main on the same line; the lab's benchmark of best possible runs scores
3,897 of 4,538 runs at the best (3,927 with each kind's startup as history), main 3,785. While no measured task has spread, the same
tasks inserted in the order they can start are planned too, and the
better plan kept: least slack first gave M's lab case's ui#test the worker
api#test was ready on. Not while a task waits on an unmeasured task's
guessed time: which order holds less is then the guess's, and with a
third unmeasured 10 more sim runs ended later than main. Two prices keep it honest under spread:

- A task's expected start past running tasks of uncertain end is the
  Clark mean over the ones it waits for, not their means; its own
  upstream's end counts once, as its ready time, not again as its
  worker's occupant.
- A filler placed before a task whose ready time has spread pays the
  expected lateness its overrun adds to that task. An upstream past its
  time with no spread known ends "as long again as it ran": a guess, as
  likely any moment as late, so its spread is that rest, and a filler on
  its worker counts what else the worker holds, as the dependant wants
  the upstream's cores and the rest (a sim run slower than its history
  let a 1-core filler take a 3-core chain task's room, 20 s late).

When every open time is a fact (measured, no spread), restarts draw each
start within its slack and keep the best plan by the objective: up to 16
tries a decide, fewer as tasks grow (1,600 placements in all), the same
draws each decide. The order that won is tried first at the next decide
while it still beats the plain one, so the search carries through the
run: 64 fresh tries a decide planned the same and took sims 3 to 7 times
as long. Under spread a draw judged on means loses, so it does not run.
Advice's replays (`advise`) plan without restarts: a live run never has
them, and they doubled advice's time for ends within its margin.

Idle workers no forecast task needs leave. Leaving is judged by the same
objective: the plan without the worker against the plan with it. A plan
charges an idle gap a warm-up at most, as one asked again would cost, so
the worker kept is charged its whole wait for its next work, unless the
plan without it asks one of its size now (a sim held a 3-core worker
idle 90 s for its next task, 20% more core-time). A
joined worker stays for tasks whose handover no forecast knows: one history
never measured, or one waiting on a running task at or past its time. As
many stay as their cores need, counting only those a running task's end hands over
within a warm-up; one handed over later gets a worker asked in time. Such
a task is ready the moment its last running dependency ends, and takes
that dependency's cores on its worker, so those cores count against its
need whichever dependency ends last (a CI-shaped run held a 4-core
worker idle 61 s without it, 35% more core-time than main). The free
cores of a worker running tasks count against it too. All
staying while any such task was open held 2.2 to 3.4 times the floor on
graphs a third unmeasured, 1.5 to 2.1 times after. A joined worker that has run no task yet stays for the work the
plan gives it: leaving would make it a worker that joined for nothing.
One the plan gives no task takes the ready task with the longest chain
after it that the plan starts later: it only starts sooner. A worker
asked is never cancelled before it joins while its platform has a task
to start: a CI starts every worker asked, so cancelling it saves nothing,
and it may leave only once joined (M 2026-12-07). Once every task of its
platform has started it is let go, for an adapter that can stop it; the
sim holds it to its join all the same, and counts it a worker that joined
for nothing. A worker more that the plan first gives work past a warm-up is
asked then, even in place of one the plan alone asked now: asked now, it
waited joined for its first task (a run 30% off history, asked at 260 s,
first task at 676 s). With the cancel before a join, that took the sim
families a third unmeasured from 6.2% to 0.6% more core-time than main,
30% off history from 8.1% to 1.8%; held to its join, as CI does, they
hold 1.0% and 1.2% more than main, which joins 31 and 44 of their runs to
a worker that runs nothing, against 6 and 11.
A big plan asks a
worker for a task at its latest start only if no worker it asked a moment
before has room: 50 lints due together once asked 43, 31 joining to none.
One it asks joins by the task's ready time, so it takes waiting tasks from
its join to that latest start too, and a worker's room kept for the task it
was asked for goes to a ready task before it in order: 45 lints of 0.1 s
with 0.1 s of slack asked 10 workers running 4 each, now 5 running 8.
A running task 5% past its time makes the plan again then
(M 2026-12-06: "more than 5%").

**Big graphs** (`plan4`). Past 10,000 open tasks one forward, event-driven
list schedule with backfill plans instead: each worker's next task the
one with the longest tail that fits now (on the worker whose tasks running
or started now its overshoot stretches least past the run's end), workers asked one
warm-up before a task with no room is ready. A task whose only room
stretches the run past its end further than the task itself would end
late, started there or once room frees, waits: a 209-task CI graph's
fillers beside its 98 s test ended it 4 s late (114.3 s, main 114.8).

## The constants

None is a guess about the world. `BIG` (10,000), `RESTARTS` (16) and
`RESTART_BUDGET` (1,600) bound the solver's own time. Protocol timers
(`STALL_MS`, `RELEND_MS`, `BATCH_BYTES`) stay. `SHAPES` and
`MEMORY_PER_CORE` list the machines `advise` may suggest.

## Judged

On the sim, against the planner it replaces (families: random, dense,
layered, wide, trap; 10 seeds each, 40 for unmeasured):

| Fixture                       | Old                         | New                         |
| ----------------------------- | --------------------------- | --------------------------- |
| blog a09 (end / core-s)       | 120.5 s / 4,623             | 120.5 s / 4,587             |
| exact families, cost vs ideal | 1.10–1.24                   | 1.08–1.19, all on time      |
| varied warm-ups               | 117 s late / 1.197          | 14 s late / 1.203           |
| a third unmeasured, % late    | 2.0 / 2.7 / 5.9 / 7.1 / 3.3 | 1.8 / 1.6 / 2.1 / 2.7 / 0.3 |
| noise, % late                 | 3.3 / 5.4 / 1.5 / 5.3 / 6.8 | 2.6 / 0.4 / 0.2 / 3.8 / 1.5 |
| d36eed9, 30 join orders       | 165.7 s                     | 148.2 s                     |
| a09, a third unmeasured       | 135.4 s                     | 134.7 s                     |

Where it holds more: with a third of the tasks unmeasured, compute is
1–11% above the old planner's on random, layered and wide graphs, and
0.5% with varied warm-ups: the price of fewer late runs, wall time first.

A million tasks: 0.3 s to build the engine and 2.0 s for the first
decide, on the container these were judged on.

After merge: three clean main runs against the three before, wall time
and compute. If either is worse, revert.
