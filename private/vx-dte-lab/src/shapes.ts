// The smallest cases that each prove one shape: at most 3 projects and a
// handful of tasks. The picker lists them; a planner run worse than the
// best possible run on any of them is a planner bug.

import {
  DEFAULT_STARTUP_MS,
  FORMAT,
  SIZES,
  type Scenario,
  type SimTask,
  type WorkerSpec,
} from './scenario.ts'

/** A preset kind (`xs` … `xxl`), at most `max` at once, starting in `startup` seconds. */
const kind = (name: string, max = Infinity, startup = DEFAULT_STARTUP_MS / 1000): WorkerSpec => {
  const z = SIZES.find((x) => x.name === name)!
  return { ...z, max, startupMs: startup * 1000 }
}

/**
 * `'a#test 45 <a#build h40 c2'`: id, seconds it ran, `<` its deps, `h` what history said
 * (`h-`: none; absent: as it ran), `c` its cores. `hit`: it was cached and did not run.
 */
function task(line: string): SimTask {
  const [id, s, ...rest] = line.split(' ')
  const deps = rest.filter((x) => x.startsWith('<')).map((x) => x.slice(1))
  const h = rest.find((x) => x.startsWith('h'))?.slice(1)
  const cores = Number(rest.find((x) => x.startsWith('c'))?.slice(1) ?? 1)
  if (s === 'hit') return { id: id!, deps, exec: true, cache: true }
  const ms = Number(s) * 1000
  return {
    id: id!,
    deps,
    exec: true,
    cache: true,
    ran: { ms, cores, memory: 5e8 },
    ...(h === undefined
      ? {}
      : { known: h === '-' ? null : { ms: Number(h) * 1000, cores, memory: 5e8 } }),
  }
}

const shape = (
  name: string,
  note: string,
  sizes: WorkerSpec[],
  tasks: string[],
  anyKind = false,
): Scenario => ({
  format: FORMAT,
  name: `Shape: ${name}`,
  note,
  sizes,
  options: {},
  tasks: tasks.map(task),
  ...(anyKind ? { anyKind } : {}),
})

const xs = [kind('xs')]

export const SHAPES: readonly Scenario[] = [
  shape('one task', 'One task, one worker: the run is its startup and the task.', xs, [
    'a#build 30',
  ]),
  shape('chain', 'A chain runs on one worker, never two.', xs, [
    'a#build 30',
    'a#test 30 <a#build',
  ]),
  shape(
    'two at once',
    'Two tasks with no link, only 1-core workers: two workers, or one if waiting stays within the line.',
    xs,
    ['a#build 30', 'b#build 30'],
  ),
  shape(
    'two on one wide',
    'Two tasks with no link and one 2-core worker: both on it at once.',
    [kind('sm', 1)],
    ['a#build 30', 'b#build 30'],
  ),
  shape('fork', 'One build, two tests after it.', xs, [
    'a#build 30',
    'a#test 20 <a#build',
    'b#test 20 <a#build',
  ]),
  shape('join', 'Two builds, one task after both.', xs, [
    'a#build 20',
    'b#build 30',
    'c#build 20 <a#build <b#build',
  ]),
  shape('diamond', 'A build, two tasks after it, one after both.', xs, [
    'a#build 20',
    'b#build 30 <a#build',
    'c#build 10 <a#build',
    'c#test 20 <b#build <c#build',
  ]),
  shape(
    'slack fits exactly',
    "A side task exactly fills the chain's slack on its own worker: one worker ends on the line.",
    [kind('xs', 2)],
    ['a#build 30', 'a#test 30 <a#build', 'b#lint 20'],
  ),
  shape(
    'slack 1 s short',
    'The side task is 1 s longer than one worker allows: a second worker, or end 1 s late is worse.',
    [kind('xs', 2)],
    ['a#build 30', 'a#test 30 <a#build', 'b#lint 21'],
  ),
  shape(
    'long and shorts',
    'One long task and three short ones: the shorts share one worker beside it.',
    xs,
    ['a#test 60', 'b#build 10', 'b#lint 10', 'c#lint 10'],
  ),
  shape('no history', 'The last task of the chain has no history.', xs, [
    'a#build 30',
    'a#test 30 <a#build h-',
    'b#lint 20',
  ]),
  shape('history too short', 'A task runs longer than history says.', xs, [
    'a#build 30',
    'a#test 45 <a#build h30',
    'b#lint 20',
  ]),
  shape('history too long', 'A task runs shorter than history says.', xs, [
    'a#build 30',
    'a#test 20 <a#build h40',
    'b#lint 20',
  ]),
  shape(
    'two-core task',
    'A task that needs 2 cores never runs on a 1-core worker.',
    [kind('xs'), kind('sm')],
    ['a#build 30 c2', 'b#build 20'],
  ),
  shape(
    'big task beside small',
    'One 4-core task and two 1-core tasks, one 4-core kind.',
    [kind('md', 2)],
    ['a#build 30 c4', 'b#lint 20', 'c#lint 20'],
  ),
  shape(
    'one wide worker',
    'Three tasks with no link and one 4-core worker.',
    [kind('md', 1)],
    ['a#build 30', 'b#build 20', 'c#build 10'],
  ),
  shape(
    'wide or many',
    'Five tasks with no link, 1-core and 4-core kinds.',
    [kind('xs'), kind('md')],
    ['a#build 30', 'a#lint 30', 'b#build 30', 'b#lint 30', 'c#build 30'],
  ),
  shape(
    'startups differ',
    'A 2-core kind starts in 10 s, a 4-core kind in 40 s.',
    [kind('sm', Infinity, 10), kind('md', Infinity, 40)],
    ['a#build 30', 'a#test 30 <a#build', 'b#build 30', 'c#build 30'],
  ),
  shape('staircase', 'A chain of three short tasks beside one long task.', xs, [
    'a#build 10',
    'a#test 10 <a#build',
    'a#lint 10 <a#test',
    'b#build 30',
  ]),
  shape('cached build', 'The build was cached; only the tests run.', xs, [
    'a#build hit',
    'a#test 30 <a#build',
    'b#test 30 <a#build',
  ]),
  shape('fan-out', 'One build, five tests after it, over three projects.', xs, [
    'a#build 10',
    'a#test 20 <a#build',
    'b#test 20 <a#build',
    'b#lint 20 <a#build',
    'c#test 20 <a#build',
    'c#lint 20 <a#build',
  ]),
  shape('two chains', 'A long chain and a short chain.', xs, [
    'a#build 20',
    'a#test 40 <a#build',
    'b#build 10',
    'b#test 10 <b#build',
  ]),
  shape(
    'any size',
    'Three tasks with no link, a 4-core kind declared, any size allowed.',
    [kind('md')],
    ['a#build 30', 'b#build 20', 'c#build 10'],
    true,
  ),
  shape(
    'three projects, one 4-core and two 2-core kinds',
    'A run drawn by hand ended on the line where the planner did not: one 2-core worker takes both chains.',
    [
      { ...kind('sm', 1), name: 'w2' },
      { ...kind('md', 1), name: 'w1' },
      { ...kind('sm', 1), name: 'w3' },
    ],
    [
      'ui#build 30',
      'ui#test 45 <ui#build',
      'api#build 20',
      'api#test 60 <api#build h40',
      'web#build 40 <ui#build <api#build',
      'web#test 30 <ui#build h-',
      'web#lint 10 <web#build',
    ],
    true,
  ),
  shape(
    'any size chain',
    'A build and two tests, any size allowed.',
    [kind('md')],
    ['a#build 20', 'a#test 40 <a#build', 'b#test 20 <a#build'],
    true,
  ),
]
