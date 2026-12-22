// `vx last --stats [<task>]`: per-task numbers over the recent history
// window, the ones the scheduler and `--dry` read, from the terminal.
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
const vx = (...args: string[]) => {
  const p = Bun.spawnSync({
    cmd: [process.execPath, BIN, ...args],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}

beforeAll(async () => {
  root = await makeWorkspace({ prefix: 'vx-last-stats-' })
  const config = `const outputs = { files: [] }
const inputs = { files: ['package.json'] }
export default { tasks: {
  build: { exec: { command: 'echo built' }, inputs, outputs, cache: true },
  bad: { exec: { command: 'exit 3' } },
  after: { dependsOn: ['bad'], exec: { command: 'echo after' } },
} }
`
  await addProject(root, 'a', config)
  await addProject(root, 'b', config)
  expect(vx('run', 'build', '--all').code).toBe(0)
  expect(vx('run', 'build', '--all').code).toBe(0)
  // a#bad fails, so a#after is only ever skipped.
  expect(vx('run', 'a#after').code).toBe(1)
}, 60_000)
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const row = (taskId: string, over: Record<string, unknown>) => ({
  taskId,
  runs: 2,
  p50DurationMs: expect.any(Number),
  p99DurationMs: expect.any(Number),
  successRate: 1,
  hitRate: 0.5,
  failureMode: 'stable',
  ...over,
})
// What a task used depends on the host (a task lighter than vx shows no
// peak): a number or null, checked apart from the rest.
const unhosted = ({ maxPeakRssBytes, maxCpuParallelism, ...s }: Record<string, unknown>) => {
  for (const v of [maxPeakRssBytes, maxCpuParallelism]) {
    expect(v === null || typeof v === 'number').toBe(true)
  }
  return s
}

it('--stats --format json lists every task in the window, sorted by id', () => {
  const r = vx('last', '--stats', '--format', 'json')
  expect(r.code).toBe(0)
  const { branch, ...out } = JSON.parse(r.out) as {
    window: number
    branch: string | null
    stats: Record<string, unknown>[]
  }
  // The checkout's branch: none here, the CI provider's on CI.
  expect(branch === null || typeof branch === 'string').toBe(true)
  expect({ ...out, stats: out.stats.map(unhosted) }).toEqual({
    window: 50,
    stats: [
      row('a#bad', {
        runs: 1,
        p50DurationMs: null,
        p99DurationMs: null,
        successRate: 0,
        hitRate: 0,
      }),
      row('a#build', {}),
      row('b#build', {}),
    ],
  })
})

// The window is this checkout's; the flake is on the repo's record, which a
// run and `vx info` read: the run said flaky and the table said stable.
it('a task that flaked on a key another worktree passed is not stable', async () => {
  const main = await makeWorkspace({ prefix: 'vx-last-stats-wt-', git: 'commit' })
  const wt = `${main}-wt`
  const home = `${main}-home`
  await mkdir(home)
  try {
    await addProject(
      main,
      'a',
      `export default { tasks: { flip: { exec: { command: 'test ! -e ../../red' }, inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true } } }\n`,
    )
    const git = gitIn(main)
    git('add', '-A')
    git('commit', '-qm', 'x')
    git('worktree', 'add', '-q', wt)
    const at = (cwd: string, ...args: string[]) => {
      const p = Bun.spawnSync({
        cmd: [process.execPath, BIN, ...args],
        cwd,
        // The store both share, under a home of their own.
        env: { ...process.env, NO_COLOR: '1', HOME: home, VX_CACHE_DIR: undefined },
      })
      return { code: p.exitCode, out: p.stdout.toString() }
    }
    await Bun.write(path.join(main, 'red'), '')
    expect(at(main, 'run', 'flip', '--all').code).toBe(1)
    await rm(path.join(main, 'red'))
    expect(at(main, 'run', 'flip', '--all').code).toBe(0)
    await Bun.write(path.join(wt, 'red'), '')
    expect(at(wt, 'run', 'flip', '--all', '--force').code).toBe(1)
    const { stats } = JSON.parse(at(wt, 'last', '--stats', '--format', 'json').out) as {
      stats: { runs: number; failureMode: string }[]
    }
    expect(stats.map((s) => [s.runs, s.failureMode])).toEqual([[1, 'flaky-recoverable']])
  } finally {
    await rm(main, { recursive: true, force: true })
    await rm(wt, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
}, 60_000)

it('a task id narrows to that task, a task name to it in every project', () => {
  const ids = (target: string) =>
    (
      JSON.parse(vx('last', '--stats', target, '--format', 'json').out) as {
        stats: { taskId: string }[]
      }
    ).stats.map((s) => s.taskId)
  expect([ids('a#build'), ids('build')]).toEqual([['a#build'], ['a#build', 'b#build']])
})

it('the text view is one table, a row per task', () => {
  const r = vx('last', '--stats', 'build')
  expect(r.code).toBe(0)
  // Under the Task stats title, a header and a row per task.
  expect(r.out).toStartWith('  Task stats\n')
  const lines = r.out
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
  expect(lines[0]).toMatch(/^task\s+runs\s+p50\s+p99\s+pass\s+hit\s+failure mode\s+peak rss\s+cpu$/)
  expect(lines.slice(1).map((l) => l.split(/\s+/).slice(0, 2))).toEqual([
    ['a#build', '2'],
    ['b#build', '2'],
  ])
  expect(lines[1]).toContain('100%')
  expect(lines[1]).toContain('50%')
  expect(lines[1]).toContain('stable')
  // The run grid's units and unknown mark: cpu as `127%`, never `1.3×` or `-`.
  expect(lines[1]).toMatch(/ (\d+%|\u2014)$/)
  expect(lines[1]).not.toMatch(/×| - /)
})

it('a task nothing recorded is refused; --stats combines with no run selector', () => {
  // A typo of a task id is named, as `--log` names it.
  expect(vx('last', '--stats', 'a#biuld').err).toBe(
    '✗ vx last  no recorded run of a#biuld in the last 50 runs\n\n  fix  a#build\n',
  )
  expect(vx('last', '--stats', 'a#nope')).toEqual({
    code: 1,
    out: '',
    err: '✗ vx last  no recorded run of a#nope in the last 50 runs\n',
  })
  // A project's name where a task goes: its tasks, as `--log` lists them.
  expect(vx('last', '--stats', 'a').err).toBe(
    '✗ vx last  no recorded run of a in the last 50 runs; a is a project: name one of its tasks, as a#bad, a#build\n',
  )
  // Only skipped: recorded, as `vx last` lists it, but never timed.
  expect(vx('last', '--stats', 'a#after')).toEqual({
    code: 1,
    out: '',
    err: '✗ vx last  a#after did not run in the last 50 runs: it was skipped or aborted each time, so it has no timing (`vx last --log a#after` says why)\n',
  })
  expect(vx('last', '--stats', '--list').err).toContain('--stats does not combine')
  expect(vx('last', '--stats', '--failed').err).toContain('--stats does not combine')
  expect(vx('last', '--stats', '--log', 'a#bad').err).toContain('--stats does not combine')
})
