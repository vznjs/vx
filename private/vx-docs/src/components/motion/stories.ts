// The stories the docs pages play (story.ts says how one is drawn).
import type { GraphStory } from './graph.js'
import type { Bar, Kind, Story } from './story.js'

const bar = (row: number, start: number, end: number, kind: Kind = 'run', label?: string): Bar => ({
  row,
  start,
  end,
  kind,
  ...(label === undefined ? {} : { label }),
})
const hit = (row: number, start: number, len = 0.1, tag = 'from cache'): Bar => ({
  row,
  start,
  end: start + len,
  kind: 'hit',
  tag,
})
const ghosts = (bars: Bar[]): Bar[] =>
  bars.map(({ row, start, end }) => ({ row, start, end, kind: 'ghost' as const }))

// Caching: four builds of the story workspace (web and admin use ui), run
// three times. Claim: an unchanged task does not run again.
const firstBuild = [bar(0, 0, 3), bar(1, 3, 7), bar(2, 3, 5.5), bar(3, 0, 2)]
export const caching: Story = {
  id: 'caching',
  command: 'vx run build',
  rows: ['ui#build', 'web#build', 'admin#build', 'api#build'],
  axis: { end: 7.5, ticks: [0, 1, 2, 3, 4, 5, 6, 7], unit: 's' },
  metricLabel: 'run time',
  steps: [
    {
      name: 'First run',
      did: 'first run',
      say: 'Every task runs, ui first, since web and admin depend on it.',
      bars: firstBuild,
    },
    {
      name: 'Run again',
      did: 'nothing changed',
      say: 'Nothing changed, so no task runs. vx puts back what each one made.',
      bars: [...ghosts(firstBuild), hit(0, 0), hit(1, 0.1), hit(2, 0.1), hit(3, 0)],
      saved: { to: 7, label: '6.8 s saved' },
    },
    {
      name: 'Edit a file',
      did: 'after editing api/src/index.ts',
      say: 'Only api read the file you changed, so only api runs.',
      bars: [...ghosts(firstBuild), hit(0, 0), hit(1, 0.1), hit(2, 0.1), bar(3, 0, 2)],
      saved: { to: 7, label: '5.0 s saved' },
    },
  ],
  caption: 'Run it again and vx skips the work. Only what an edit reaches runs.',
}

// History: six tasks on two slots. ui#build → web#build → web#e2e wait on
// each other (the critical path, 12 min); three short tasks do not.
// Claim: knowing task times, vx starts the long chain first and ends sooner.
export const criticalPath: Story = {
  id: 'critical-path',
  command: 'vx run build test lint',
  rows: ['slot 1', 'slot 2'],
  axis: { end: 15.5, ticks: [0, 3, 6, 9, 12, 15], unit: 'min' },
  metricLabel: 'run time',
  steps: [
    {
      name: 'No history',
      did: 'a fresh CI runner',
      say: 'vx does not know the times, so short lint and test tasks start first and the longest path waits.',
      bars: [
        bar(0, 0, 3),
        bar(1, 0, 3),
        bar(0, 3, 5),
        bar(1, 3, 7, 'focus', 'ui#build'),
        bar(1, 7, 11, 'focus', 'web#build'),
        bar(1, 11, 15, 'focus', 'web#e2e'),
      ],
    },
    {
      name: 'With history',
      did: 'with the history server',
      say: 'vx knows the longest path and starts it first. The short tasks fill the other slot.',
      bars: [
        bar(0, 0, 4, 'focus', 'ui#build'),
        bar(0, 4, 8, 'focus', 'web#build'),
        bar(0, 8, 12, 'focus', 'web#e2e'),
        bar(1, 0, 3),
        bar(1, 3, 6),
        bar(1, 6, 8),
      ],
      saved: { to: 15, label: '3.0 min saved' },
    },
  ],
  caption: 'Same tasks, same two slots. Starting the longest path first ends the run sooner.',
}

// Remote cache: a push to main builds and stores; a pull request later
// downloads the same results. Claim: CI builds a task once for everyone.
const mainBuild = [bar(0, 0, 4), bar(0, 4, 6)]
export const remoteCacheRun: Story = {
  id: 'remote-cache',
  command: 'vx run build test',
  rows: ['push to main', 'pull request'],
  axis: { end: 6.5, ticks: [0, 1, 2, 3, 4, 5, 6], unit: 'min' },
  metricLabel: 'run time',
  steps: [
    {
      name: 'Push to main',
      did: 'on main',
      say: 'main runs build and test, then sends both results to the cache server.',
      bars: mainBuild,
      marks: [{ at: 6, label: 'stored' }],
      metric: '6.0 min',
    },
    {
      name: 'Pull request',
      did: 'on a pull request',
      say: 'Nothing build and test read has changed, so the pull request downloads both results.',
      bars: [
        ...mainBuild.map((b) => ({ ...b, kind: 'past' as const })),
        ...ghosts(mainBuild).map((b) => ({ ...b, row: 1 })),
        hit(1, 0, 0.3, 'downloaded'),
      ],
      saved: { to: 6, label: '5.7 min saved' },
      metric: '0.3 min',
    },
  ],
  caption: 'CI builds a task once. Every later run with the same inputs downloads it.',
}

// Watch: three builds (web uses ui), two saves. Claim: a save reruns only
// the tasks the file reaches.
export const watch: Story = {
  id: 'watch',
  command: 'vx watch build',
  rows: ['ui#build', 'web#build', 'api#build'],
  axis: { end: 15, ticks: [0, 3, 6, 9, 12, 15], unit: 's' },
  metricLabel: 'ran',
  steps: [
    {
      name: 'Start',
      did: 'watch starts',
      say: 'Watch runs every task once, then waits for a save.',
      bars: [bar(0, 0, 2), bar(1, 2, 3.5), bar(2, 0, 2.5)],
      metric: '3 tasks',
    },
    {
      name: 'Save in ui',
      did: 'you save ui/src/button.ts',
      say: 'ui#build reads the file and web#build uses ui, so only those two run again.',
      bars: [
        bar(0, 0, 2, 'past'),
        bar(1, 2, 3.5, 'past'),
        bar(2, 0, 2.5, 'past'),
        bar(0, 6, 8, 'focus'),
        bar(1, 8, 9.5, 'focus'),
      ],
      marks: [{ at: 6, label: 'save' }],
      from: 4.5,
      metric: '2 tasks',
    },
    {
      name: 'Save in api',
      did: 'you save api/src/index.ts',
      say: 'Only api#build reads it. ui and web stay as they are.',
      bars: [
        bar(0, 0, 2, 'past'),
        bar(1, 2, 3.5, 'past'),
        bar(2, 0, 2.5, 'past'),
        bar(0, 6, 8, 'past'),
        bar(1, 8, 9.5, 'past'),
        bar(2, 12, 14.5, 'focus'),
      ],
      marks: [
        { at: 6, label: 'save' },
        { at: 12, label: 'save' },
      ],
      from: 10.5,
      metric: '1 task',
    },
  ],
  caption: 'Each save reruns only the tasks the saved file reaches.',
}

// Task graph: five tasks of the story workspace. web and admin use ui;
// web#test tests web's build; api stands alone. Claim: a task runs only
// after what it depends on, and everything else runs side by side.
export const dependsRun: GraphStory = {
  id: 'task-graph',
  command: 'vx run build test',
  nodes: [
    { id: 'ui#build', col: 0, row: 0, lane: 0, start: 0, end: 3 },
    { id: 'api#build', col: 0, row: 2, lane: 1, start: 0, end: 2 },
    { id: 'web#build', col: 1, row: 0, lane: 2, start: 3, end: 7 },
    { id: 'admin#build', col: 1, row: 1, lane: 3, start: 3, end: 5.5 },
    { id: 'web#test', col: 2, row: 0, lane: 4, start: 7, end: 9 },
  ],
  edges: [
    ['ui#build', 'web#build'],
    ['ui#build', 'admin#build'],
    ['web#build', 'web#test'],
  ],
  cols: 3,
  rows: 3,
  lanes: 5,
  axis: { end: 9.5, ticks: [0, 2, 4, 6, 8], unit: 's' },
  metricLabel: 'run time',
  steps: [
    {
      name: 'The graph',
      did: 'what waits for what',
      say: 'An arrow means "runs after". web and admin wait for ui; web#test waits for web.',
      view: 'graph',
      metric: '5 tasks',
      metricLabel: 'in the graph',
    },
    {
      name: 'The run',
      did: 'the run',
      say: 'ui and api start at once. web and admin start when ui ends, side by side.',
      view: 'run',
      metric: '9.0 s',
    },
  ],
  caption: 'vx runs a task after the tasks it waits for, and everything else at the same time.',
}

// Affected: the story workspace's four projects. A change in ui reaches
// web and admin, which use it; api is untouched.
export const affected: GraphStory = {
  id: 'affected',
  command: 'vx run build --affected=main',
  nodes: [
    { id: 'ui', col: 0, row: 1 },
    { id: 'web', col: 1, row: 0 },
    { id: 'admin', col: 1, row: 2 },
    { id: 'api', col: 2, row: 1 },
  ],
  edges: [
    ['ui', 'web'],
    ['ui', 'admin'],
  ],
  cols: 3,
  rows: 3,
  lanes: 0,
  axis: { end: 1, ticks: [], unit: 's' },
  metricLabel: 'builds that run',
  steps: [
    {
      name: 'The change',
      did: 'you edited ui/src/button.ts',
      say: 'Your branch changed one file, in ui.',
      view: 'graph',
      states: { ui: 'changed' },
      notes: { ui: 'changed' },
      metric: '1 file',
    },
    {
      name: 'What it reaches',
      did: 'web and admin use ui',
      say: 'web and admin use ui, so the change reaches them too.',
      view: 'graph',
      states: { ui: 'changed', web: 'reached', admin: 'reached' },
      notes: { ui: 'changed', web: 'uses ui', admin: 'uses ui' },
      metric: '3 of 4',
    },
    {
      name: 'The run',
      did: 'only what the change reaches',
      say: 'vx builds ui, web and admin. api is untouched, so it does not run at all.',
      view: 'graph',
      states: { ui: 'changed', web: 'reached', admin: 'reached', api: 'skipped' },
      notes: { ui: 'runs', web: 'runs', admin: 'runs', api: 'skipped' },
      metric: '3 of 4',
    },
  ],
  caption: 'With --affected, a run builds what your change can reach and skips the rest.',
}

export const inputsKey: GraphStory = {
  id: 'inputs-key',
  command: 'vx run ui#build',
  nodes: [
    { id: 'src/**', col: 0, row: 0 },
    { id: 'vite.config.ts', col: 0, row: 1 },
    { id: 'package.json', col: 0, row: 2 },
    { id: 'vite build', col: 1, row: 1 },
    { id: 'dist/index.js', col: 2, row: 1 },
  ],
  edges: [
    ['src/**', 'vite build'],
    ['vite.config.ts', 'vite build'],
    ['package.json', 'vite build'],
    ['vite build', 'dist/index.js'],
  ],
  cols: 3,
  rows: 3,
  nodeWidth: 30,
  lanes: 0,
  axis: { end: 1, ticks: [], unit: 's' },
  metricLabel: 'key',
  steps: [
    {
      name: 'Inputs',
      did: 'what build reads',
      say: 'build declares the files that change its result: src/**, vite.config.ts and package.json.',
      view: 'graph',
      states: { 'src/**': 'changed', 'vite.config.ts': 'changed', 'package.json': 'changed' },
      notes: { 'src/**': 'input', 'vite.config.ts': 'input', 'package.json': 'input' },
      metric: '3 inputs',
      metricLabel: 'declared',
    },
    {
      name: 'The key',
      did: 'vx hashes them',
      say: 'vx hashes those files into a key, before the command runs.',
      view: 'graph',
      states: { 'src/**': 'changed', 'vite.config.ts': 'changed', 'package.json': 'changed' },
      notes: { 'src/**': 'hashed', 'vite.config.ts': 'hashed', 'package.json': 'hashed' },
      metric: '7f3a91',
    },
    {
      name: 'First run',
      did: 'new key: it runs',
      say: 'The key is new, so vite build runs. vx saves dist/index.js under the key.',
      view: 'graph',
      states: {
        'src/**': 'changed',
        'vite.config.ts': 'changed',
        'package.json': 'changed',
        'vite build': 'reached',
        'dist/index.js': 'reached',
      },
      notes: { 'vite build': 'runs', 'dist/index.js': 'saved' },
      metric: '7f3a91',
    },
    {
      name: 'Run again',
      did: 'same key: from cache',
      say: 'Nothing changed, so the key is the same. vx puts dist/index.js back and skips the command.',
      view: 'graph',
      states: {
        'src/**': 'changed',
        'vite.config.ts': 'changed',
        'package.json': 'changed',
        'vite build': 'skipped',
        'dist/index.js': 'reached',
      },
      notes: { 'vite build': 'skipped', 'dist/index.js': 'from cache' },
      metric: '7f3a91',
    },
  ],
  caption: 'The inputs make the key. A key vx has seen puts the outputs back instead of running.',
}

export const sandboxReads: GraphStory = {
  id: 'sandbox-reads',
  command: 'vx run ui#build',
  nodes: [
    { id: 'src/', col: 0, row: 0 },
    { id: 'vite.config.ts', col: 0, row: 1 },
    { id: 'package.json', col: 0, row: 2 },
    { id: 'vite build', col: 1, row: 1 },
  ],
  edges: [
    ['src/', 'vite build'],
    ['vite.config.ts', 'vite build'],
    ['package.json', 'vite build'],
  ],
  cols: 2,
  rows: 3,
  nodeWidth: 34,
  lanes: 0,
  axis: { end: 1, ticks: [], unit: 's' },
  metricLabel: 'reads refused',
  steps: [
    {
      name: 'The grant',
      did: 'build may read src/',
      say: 'The task may read src/. Every other file in the workspace is out of reach.',
      view: 'graph',
      states: { 'src/': 'changed' },
      notes: { 'src/': 'granted' },
      metric: '0',
    },
    {
      name: 'The run',
      did: 'reads past the grant',
      say: 'vite also reads vite.config.ts and package.json. Both are refused, and vx names them.',
      view: 'graph',
      states: {
        'src/': 'changed',
        'vite.config.ts': 'blocked',
        'package.json': 'blocked',
        'vite build': 'blocked',
      },
      notes: {
        'src/': 'granted',
        'vite.config.ts': 'refused',
        'package.json': 'refused',
        'vite build': 'failed',
      },
      metric: '2',
    },
    {
      name: 'The fix',
      did: 'grant the two files',
      say: 'Grant both files and add them to the inputs. The build passes.',
      view: 'graph',
      states: {
        'src/': 'changed',
        'vite.config.ts': 'changed',
        'package.json': 'changed',
        'vite build': 'reached',
      },
      notes: {
        'src/': 'granted',
        'vite.config.ts': 'granted',
        'package.json': 'granted',
        'vite build': 'passes',
      },
      metric: '0',
    },
  ],
  caption: 'A sandboxed task sees only what you grant, so a hidden read fails and is named.',
}

// Distributed task execution: seven tasks, one chain (ui#build → web#build →
// web#e2e, 10 min). Claim: workers split the run, it ends with the longest
// chain plus one startup, and a run with nothing to do starts no machine.
const oneMachine = [
  bar(0, 0, 3, 'focus', 'ui#build'),
  bar(0, 3, 5),
  bar(0, 5, 9, 'focus', 'web#build'),
  bar(0, 9, 12),
  bar(0, 12, 14),
  bar(0, 14, 17),
  bar(0, 17, 20, 'focus', 'web#e2e'),
]
export const dteSpread: Story = {
  id: 'dte',
  command: 'vx run build test',
  rows: ['CI job', 'worker 1', 'worker 2'],
  axis: { end: 20.5, ticks: [0, 4, 8, 12, 16, 20], unit: 'min' },
  metricLabel: 'run time',
  steps: [
    {
      name: 'One machine',
      did: 'without dte()',
      say: 'The CI job runs all seven tasks itself. ui#build, web#build and web#e2e wait on each other: the longest path.',
      bars: oneMachine,
    },
    {
      name: 'Two workers',
      did: 'with dte()',
      say: 'Two workers start and split the tasks. The run ends when the longest path does.',
      bars: [
        ...ghosts(oneMachine),
        bar(1, 0, 1, 'start'),
        bar(1, 1, 4, 'focus', 'ui#build'),
        bar(1, 4, 8, 'focus', 'web#build'),
        bar(1, 8, 11, 'focus', 'web#e2e'),
        bar(2, 0, 1, 'start'),
        bar(2, 1, 3),
        bar(2, 3, 6),
        bar(2, 6, 8),
        bar(2, 8, 11),
      ],
      saved: { to: 20, label: '9.0 min saved' },
    },
    {
      name: 'No change',
      did: 'push again',
      say: 'Every result is in the cache, so vx starts no worker at all.',
      bars: [hit(0, 0, 0.4, '7 from cache')],
      metric: '0.4 min',
    },
  ],
  caption: 'Workers end the run with its longest path. A result in the cache needs no machine.',
}
