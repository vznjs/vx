// A key is taken BEFORE the command runs, and a miss files the command's
// outputs under it. When an input changes in between — the task rewrites
// its own input (a formatter, turborepo#10111), the user edits one mid-run
// (turborepo#1146) — the entry holds bytes built from one state under the
// key of another, and restoring the old state replays them as up-to-date.
// The miss re-checks its inputs before the save and withholds the entry
// when one moved (item 743). Every row but the controls failed on the tree
// before the fix.

import { existsSync, lstatSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  Cache,
  type CacheLayer,
  parseCachePolicy,
  type RemoteCacheLayer,
  GitFilesCache,
  applyGitEnumeration,
  startGitEnumeration,
} from '../src/cache/index.js'
import { FILE_HASH_RACY_MS } from '../src/memo/index.js'
import { exitCodeOf, type TaskNode } from '../src/graph/index.js'
import type { RunSummary } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { failedLabel } from '../src/report/events.js'
import { run } from './helpers/orchestrator.js'
import { describeTaskInputs, movedInput } from '../src/orchestrator/task-hash.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { writeLocalWorkspace, workspaceWith } from './helpers/local-workspace.js'
import { edgesSource } from './helpers/plugin.js'

const TIMEOUT = 30_000
const MOVED = /changed after its key was taken/
const ALONGSIDE = (other: string) =>
  `; vx cannot tell ${other}'s writes from this task's: make one depend on the other so they never run together`

let root: string
let status: string[]

const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

// `VX_INPUTS_STABILITY_STRATEGY(_SEVERITY)` set the defaults the rows below judge; each row
// starts without it and sets it only to say so.
const saved = {
  stability: process.env['VX_INPUTS_STABILITY_STRATEGY'],
  severity: process.env['VX_INPUTS_STABILITY_SEVERITY'],
}
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-moved-', edges: { app: ['lib'] } })
  status = []
  delete process.env['VX_INPUTS_STABILITY_STRATEGY']
  // What a changed input costs under `warn`; `error`, the default, is strict-inputs.test.ts.
  process.env['VX_INPUTS_STABILITY_SEVERITY'] = 'warn'
})

afterEach(async () => {
  if (saved.stability === undefined) delete process.env['VX_INPUTS_STABILITY_STRATEGY']
  else process.env['VX_INPUTS_STABILITY_STRATEGY'] = saved.stability
  if (saved.severity === undefined) delete process.env['VX_INPUTS_STABILITY_SEVERITY']
  else process.env['VX_INPUTS_STABILITY_SEVERITY'] = saved.severity
  await rm(root, { recursive: true, force: true })
})

function commit(): void {
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}

async function runTask(task: string): Promise<RunSummary> {
  status = []
  const r = await run({ cwd: root, tasks: [task], log: logger })
  expect(r.ok).toBe(true)
  return r
}

const statusOf = (r: RunSummary, id: string): string | undefined =>
  r.outcomes.find((o) => o.node.id === id)?.status

/** Resolves once `file` exists: the task under test has reached that line. */
async function reached(file: string): Promise<void> {
  while (!existsSync(file)) await Bun.sleep(5)
}

describe('a task that rewrites its own input', () => {
  it(
    'is not saved under the key of the bytes it rewrote, so restoring them re-runs it',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              format: {
                exec: { command: "sed -i.bak 's/unformatted/formatted/' a.ts && rm a.ts.bak" },
                inputs: { files: ['a.ts'] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
        files: { 'a.ts': 'const x = "unformatted"\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()

      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#format: `packages/app/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])
      gitIn(root)('checkout', '--', 'packages/app/a.ts')
      const again = await runTask('format')
      // Before the fix: `up-to-date`, and a.ts stayed unformatted.
      expect(statusOf(again, 'app#format')).toBe('success')
      expect(await readFile(path.join(app, 'a.ts'), 'utf8')).toBe('const x = "formatted"\n')
    },
    TIMEOUT,
  )

  it(
    'a rewrite to the SAME bytes while the command runs is not saved either',
    async () => {
      // sed -i rewrites the file (a new inode, a new ctime) even when it
      // changes nothing. Its bytes match the key, but a write during the
      // command is indistinguishable from an edit reverted while it ran,
      // whose output the entry would have filed under the key (item 1015):
      // the write withholds the save. A formatter that rewrites what it
      // does not change pays a re-run, never a stale hit.
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              format: {
                exec: { command: "sed -i.bak 's/unformatted/formatted/' a.ts && rm a.ts.bak" },
                inputs: { files: ['a.ts'] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
        files: { 'a.ts': 'const x = "formatted"\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#format: `packages/app/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])
      expect(statusOf(await runTask('format'), 'app#format')).toBe('success')
    },
    TIMEOUT,
  )
})

describe('inputs.stability: what a write during the command means', () => {
  const MOVED_LINE =
    '[vx] app#format: `packages/app/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it'
  // A formatter's sources cannot be its outputs, so 'mutable' is named too,
  // but not under 'mutable' itself.
  const WITHHELD = [
    `${MOVED_LINE}; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }`,
  ]
  const formatter = (from: string, stability?: object) => ({
    config: `
      export default {
        tasks: {
          format: {
            exec: { command: "sed -i.bak 's/unformatted/formatted/' a.ts && rm a.ts.bak" },
            inputs: {
              files: ['a.ts'],
              ${stability === undefined ? '' : `stability: ${JSON.stringify(stability)},`}
            },
            outputs: { files: [] },
            cache: true,
          },
        },
      }
    `,
    files: { 'a.ts': `const x = "${from}"\n` },
  })
  async function fixture(from: string, stability?: object): Promise<void> {
    await addProject(root, 'app', formatter(from, stability))
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
    commit()
  }

  it(
    "'mutable', the same bytes rewritten: saved, and the next run is a hit",
    async () => {
      await fixture('formatted', { strategy: 'mutable' })
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      expect(statusOf(await runTask('format'), 'app#format')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    "'mutable', different bytes: still withheld",
    async () => {
      await fixture('unformatted', { strategy: 'mutable' })
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        `${MOVED_LINE}; if the task generates it, declare it in outputs`,
      ])
    },
    TIMEOUT,
  )

  it(
    'VX_INPUTS_STABILITY_STRATEGY=mutable is the default for a task that does not say',
    async () => {
      process.env['VX_INPUTS_STABILITY_STRATEGY'] = 'mutable'
      await fixture('formatted')
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      expect(statusOf(await runTask('format'), 'app#format')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    "'mutable': another task that writes an input and puts it back during the command withholds the save",
    async () => {
      // The bytes match the key, but `meddle` held other bytes while `read`
      // ran: the save filed what `read` saw under the key of what is there
      // now (STATUS item 28). Control: the same write, finished before
      // `read` starts (dependsOn), is saved. Files order the overlap, not
      // sleeps: on a slow runner `read` was keyed after `meddle` put the
      // bytes back, which saw nothing to withhold (macOS CI, #3683).
      const signals = await mkdtemp(path.join(os.tmpdir(), 'vx-moved-signals-'))
      const waitFor = (file: string) =>
        `i=0; while [ ! -f ${signals}/${file} ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done`
      const swap = 'cp a.ts a.keep && printf bad > a.ts && cat a.keep > a.ts && rm a.keep'
      const project = (ordered: boolean) => ({
        config: `
          export default {
            tasks: {
              read: {
                exec: { command: ${JSON.stringify(ordered ? 'true' : `touch ${signals}/started; ${waitFor('restored')}`)} },
                ${ordered ? "dependsOn: ['meddle']," : ''}
                inputs: { files: ['a.ts'], stability: { strategy: 'mutable' } },
                outputs: { files: [] },
                cache: true,
              },
              meddle: {
                exec: { command: ${JSON.stringify(ordered ? swap : `${waitFor('started')}; ${swap} && touch ${signals}/restored`)} },
                inputs: { files: [] },
              },
            },
          }
        `,
        files: { 'a.ts': 'const x = 1\n' },
      })
      await addProject(root, 'app', project(false))
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()
      status = []
      const r = await run({ cwd: root, tasks: ['read', 'meddle'], log: logger })
      expect(r.ok).toBe(true)
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        '[vx] app#read: `packages/app/a.ts` changed after its key was taken while app#meddle ran — the result stands, but is not saved under a key that no longer describes it' +
          ALONGSIDE('app#meddle'),
      ])
      await addProject(root, 'app', project(true))
      commit()
      status = []
      expect((await run({ cwd: root, tasks: ['read'], log: logger })).ok).toBe(true)
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      expect(statusOf(await runTask('read'), 'app#read')).toBe('cache-hit')
      await rm(signals, { recursive: true, force: true })
    },
    TIMEOUT,
  )

  // trpc: `typecheck` read package.json while its sibling `build` (tsdown)
  // rewrote it. The note told `typecheck` to declare the file in its
  // outputs or make it 'mutable', naming neither the other task nor the
  // way out: so they never run together.
  it(
    'names another task that may have written an input during the command, and the way out',
    async () => {
      const signals = await mkdtemp(path.join(os.tmpdir(), 'vx-moved-signals-'))
      const waitFor = (file: string) =>
        `i=0; while [ ! -f ${signals}/${file} ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done`
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              read: {
                exec: { command: ${JSON.stringify(`touch ${signals}/started; ${waitFor('restored')}`)} },
                inputs: { files: ['a.ts'] },
                outputs: { files: [] },
                cache: true,
              },
              meddle: {
                exec: { command: ${JSON.stringify(`${waitFor('started')}; cat a.ts > a.keep && cat a.keep > a.ts && rm a.keep && touch ${signals}/restored`)} },
                inputs: { files: [] },
              },
            },
          }
        `,
        files: { 'a.ts': 'const x = 1\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()
      status = []
      expect((await run({ cwd: root, tasks: ['read', 'meddle'], log: logger })).ok).toBe(true)
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        '[vx] app#read: `packages/app/a.ts` changed after its key was taken while app#meddle ran — the result stands, but is not saved under a key that no longer describes it' +
          ALONGSIDE('app#meddle'),
      ])
      await rm(signals, { recursive: true, force: true })
    },
    TIMEOUT,
  )

  // `lint` had ended before the write, and it was the one named.
  it(
    'names the task that ran as the input was written, not one that had ended',
    async () => {
      const signals = await mkdtemp(path.join(os.tmpdir(), 'vx-moved-signals-'))
      const waitFor = (file: string) =>
        `i=0; while [ ! -f ${signals}/${file} ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done`
      const task = (command: string, rest: string): string =>
        `{ exec: { command: ${JSON.stringify(command)} }, ${rest} }`
      await addProject(root, 'app', {
        config: `export default { tasks: {
          read: ${task(`touch ${signals}/started; ${waitFor('written')}`, "inputs: { files: ['a.ts'] }, outputs: { files: [] }, cache: true")},
          lint: ${task(waitFor('started'), 'inputs: { files: [] }')},
          build: ${task(`${waitFor('started')}; sleep 0.4; echo 2 > a.ts; touch ${signals}/written`, 'inputs: { files: [] }')},
        } }`,
        files: { 'a.ts': 'const x = 1\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()
      status = []
      const tasks = ['read', 'lint', 'build']
      expect((await run({ cwd: root, tasks, log: logger, concurrency: 3 })).ok).toBe(true)
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        '[vx] app#read: `packages/app/a.ts` changed after its key was taken while app#build ran — the result stands, but is not saved under a key that no longer describes it' +
          ALONGSIDE('app#build'),
      ])
      await rm(signals, { recursive: true, force: true })
    },
    TIMEOUT,
  )

  // An uncached dependency under 'mutable' is judged by its bytes at a
  // cached dependant's save, as a saving task's re-check is: only while no
  // other command that may write there ran. `meddle` put the bytes back, so
  // the bytes alone passed and `app#build` saved BAD under the key of X.
  it(
    "'mutable': another task that edits an uncached dependency's input and puts it back withholds a dependant's save",
    async () => {
      const signals = await mkdtemp(path.join(os.tmpdir(), 'vx-moved-signals-'))
      const waitFor = (file: string) =>
        `i=0; while [ ! -f ${signals}/${file} ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done`
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: ${JSON.stringify(`mkdir -p dist; touch ${signals}/started; ${waitFor('edited')}; cat src/a.ts > dist/out.js; touch ${signals}/read; ${waitFor('restored')}`)} },
                inputs: { files: ['src/**'], stability: { strategy: 'mutable' } },
                outputs: { files: ['dist/**'] },
              },
              meddle: {
                exec: { command: ${JSON.stringify(`${waitFor('started')}; cp src/a.ts a.keep; printf 'BAD\\n' > src/a.ts; touch ${signals}/edited; ${waitFor('read')}; cat a.keep > src/a.ts; rm a.keep; touch ${signals}/restored`)} },
                inputs: { files: [] },
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat ../lib/dist/out.js > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/b.ts': 'B\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      status = []
      const r = await run({ cwd: root, tasks: ['build', 'meddle'], log: logger })
      expect(r.ok).toBe(true)
      expect(await readFile(path.join(lib, 'dist', 'out.js'), 'utf8')).toBe('BAD\n')
      expect(await readFile(path.join(lib, 'src', 'a.ts'), 'utf8')).toBe('X\n')

      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
      await rm(signals, { recursive: true, force: true })
    },
    TIMEOUT,
  )

  it(
    "'mutable': a server held from an earlier run that writes an input and puts it back withholds the save",
    async () => {
      // `vx watch` hands a run's server to the next run; it runs through
      // that run too, so its write is another task's, not `read`'s own.
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              read: {
                exec: { command: 'touch go && sleep 0.8' },
                inputs: { files: ['a.ts'], stability: { strategy: 'mutable' } },
                outputs: { files: [] },
                cache: true,
              },
              srv: {
                exec: {
                  command: 'echo READY; while [ ! -f go ]; do sleep 0.02; done; sleep 0.2; cp a.ts a.keep; printf bad > a.ts; sleep 0.2; cat a.keep > a.ts; rm a.keep; exec sleep 30',
                  persistent: { readyWhen: 'READY' },
                },
              },
            },
          }
        `,
        files: { 'a.ts': 'const x = 1\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()
      const first = await run({
        cwd: root,
        tasks: ['srv'],
        log: logger,
        handoff: { holdPersistent: true },
      })
      status = []
      const second = await run({
        cwd: root,
        tasks: ['srv', 'read'],
        log: logger,
        handoff: { holdPersistent: true, keep: first.persistent! },
      })
      await second.persistent?.stop()
      await first.persistent!.stop()
      expect(second.ok).toBe(true)
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        '[vx] app#read: `packages/app/a.ts` changed after its key was taken while app#srv ran — the result stands, but is not saved under a key that no longer describes it' +
          "; vx cannot tell app#srv's writes from this task's: keep that server from writing it",
      ])
    },
    TIMEOUT,
  )

  it(
    "the env var wins over a task's own setting, for the run",
    async () => {
      process.env['VX_INPUTS_STABILITY_STRATEGY'] = 'mutable'
      await fixture('formatted', { strategy: 'immutable' })
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
    },
    TIMEOUT,
  )

  it(
    "the workspace's inputs.stability is the default; a task's own field wins over it",
    async () => {
      await fixture('formatted')
      const ws = path.join(root, '.vx/workspace.mjs')
      await writeFile(ws, workspaceWith("inputs: { stability: { strategy: 'mutable' } }"))
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      await addProject(root, 'app', formatter('formatted', { strategy: 'immutable' }))
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual(WITHHELD)
    },
    TIMEOUT,
  )

  it(
    "the workspace's strategy is in the key: an entry kept unchecked is no hit once the check is back",
    async () => {
      await fixture('unformatted')
      const ws = path.join(root, '.vx/workspace.mjs')
      await writeFile(ws, workspaceWith("inputs: { stability: { strategy: 'unchecked' } }"))
      await runTask('format')
      // Warm runs leave the run key memo a row the flip must not read back.
      await runTask('format')
      await runTask('format')
      gitIn(root)('checkout', '--', 'packages/app/a.ts')
      await writeFile(ws, workspaceWith("inputs: { stability: { strategy: 'immutable' } }"))
      expect(statusOf(await runTask('format'), 'app#format')).toBe('success')
      expect(await readFile(path.join(root, 'packages/app/a.ts'), 'utf8')).toBe(
        'const x = "formatted"\n',
      )
      expect(status.filter((l) => MOVED.test(l))).toEqual(WITHHELD)
    },
    TIMEOUT,
  )

  it(
    'VX_INPUTS_STABILITY_STRATEGY is in the key too',
    async () => {
      process.env['VX_INPUTS_STABILITY_STRATEGY'] = 'unchecked'
      await fixture('unformatted')
      await runTask('format')
      await runTask('format')
      gitIn(root)('checkout', '--', 'packages/app/a.ts')
      delete process.env['VX_INPUTS_STABILITY_STRATEGY']
      expect(statusOf(await runTask('format'), 'app#format')).toBe('success')
      expect(status.filter((l) => MOVED.test(l))).toEqual(WITHHELD)
    },
    TIMEOUT,
  )

  it(
    'on CI the default still withholds (2026-10-12: a concurrent task can put an input back)',
    async () => {
      const ci = process.env['CI']
      process.env['CI'] = 'true'
      try {
        await fixture('formatted')
        await runTask('format')
        expect(status.filter((l) => MOVED.test(l))).toEqual(WITHHELD)
      } finally {
        if (ci === undefined) delete process.env['CI']
        else process.env['CI'] = ci
      }
    },
    TIMEOUT,
  )

  it(
    "severity 'error': the save is withheld and the task fails, naming the file",
    async () => {
      delete process.env['VX_INPUTS_STABILITY_SEVERITY']
      await fixture('unformatted', { severity: 'error' })
      const r = await run({ cwd: root, tasks: ['format'], log: logger })
      expect(r.ok).toBe(false)
      expect(statusOf(r, 'app#format')).toBe('failed')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#format: `packages/app/a.ts` changed after its key was taken — the result is not saved, and inputs.stability.severity is 'error', so the task fails; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }, or { severity: 'warn' } where the bytes change",
      ])
      // The outcome names it too, so the label and `vx last` say why the
      // exit is 1 when the command itself passed.
      const o = r.outcomes.find((x) => x.node.id === 'app#format')!
      expect([o.exitCode, o.inputMoved]).toEqual([1, 'packages/app/a.ts'])
      expect(
        failedLabel(exitCodeOf(o), o.timedOut, o.sandbox?.violations, o.notReady, o.inputMoved),
      ).toBe('failed (packages/app/a.ts changed during the run, exit 1)')
    },
    TIMEOUT,
  )

  it(
    'VX_INPUTS_STABILITY_SEVERITY=error is the default for a task that does not say',
    async () => {
      process.env['VX_INPUTS_STABILITY_SEVERITY'] = 'error'
      await fixture('unformatted')
      const r = await run({ cwd: root, tasks: ['format'], log: logger })
      expect(statusOf(r, 'app#format')).toBe('failed')
    },
    TIMEOUT,
  )

  it(
    "'unchecked': no check, the entry is saved under the key of the bytes it rewrote",
    async () => {
      delete process.env['VX_INPUTS_STABILITY_SEVERITY']
      await fixture('unformatted', { strategy: 'unchecked', severity: 'error' })
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      // The old bytes back: the entry taken before the rewrite answers.
      gitIn(root)('checkout', '--', 'packages/app/a.ts')
      expect(statusOf(await runTask('format'), 'app#format')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'VX_INPUTS_STABILITY_STRATEGY=unchecked skips the check, and a value naming no mode is refused before any task',
    async () => {
      process.env['VX_INPUTS_STABILITY_STRATEGY'] = 'unchecked'
      await fixture('unformatted')
      await runTask('format')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      process.env['VX_INPUTS_STABILITY_STRATEGY'] = 'content'
      await expect(run({ cwd: root, tasks: ['format'], log: logger })).rejects.toThrow(
        "VX_INPUTS_STABILITY_STRATEGY must be one of 'immutable', 'mutable', 'unchecked' (got content)",
      )
      delete process.env['VX_INPUTS_STABILITY_STRATEGY']
      process.env['VX_INPUTS_STABILITY_SEVERITY'] = 'fail'
      await expect(run({ cwd: root, tasks: ['format'], log: logger })).rejects.toThrow(
        "VX_INPUTS_STABILITY_SEVERITY must be one of 'warn', 'error' (got fail)",
      )
    },
    TIMEOUT,
  )

  // Inputs are a task property (M, 2026-12-05): `severity: 'error'` fails an
  // uncached task whose input was written while it ran, as it fails a cached
  // one, and its strategy judges the write the same way. It passed green.
  it(
    "severity 'error' fails an uncached task whose input moved, judged by its strategy",
    async () => {
      delete process.env['VX_INPUTS_STABILITY_SEVERITY']
      const uncached = (from: string, stability: object) => {
        const p = formatter(from, stability)
        return { ...p, config: p.config.replace('cache: true,', '') }
      }
      const outcome = async (from: string, stability: object) => {
        await addProject(root, 'app', uncached(from, stability))
        await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
        commit()
        status = []
        const r = await run({ cwd: root, tasks: ['format'], log: logger })
        return { ok: r.ok, moved: status.filter((l) => l.includes('packages/app/a.ts')) }
      }
      // The cached task's line, but nothing was going to be saved.
      const FAILS =
        "[vx] app#format: `packages/app/a.ts` changed after its key was taken — inputs.stability.severity is 'error', so the task fails; if the task generates it, declare it in outputs"
      const MUTABLE =
        "; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }, or { severity: 'warn' } where the bytes change"
      const WARN = "; if it rewrites it in place, set inputs.stability: { severity: 'warn' }"
      expect(await outcome('unformatted', { severity: 'error' })).toEqual({
        ok: false,
        moved: [`${FAILS}${MUTABLE}`],
      })
      expect(await outcome('formatted', { severity: 'error' })).toEqual({
        ok: false,
        moved: [`${FAILS}${MUTABLE}`],
      })
      expect(await outcome('unformatted', { strategy: 'mutable', severity: 'error' })).toEqual({
        ok: false,
        moved: [`${FAILS}${WARN}`],
      })
      expect(await outcome('formatted', { strategy: 'mutable', severity: 'error' })).toEqual({
        ok: true,
        moved: [],
      })
      expect(await outcome('unformatted', { strategy: 'unchecked', severity: 'error' })).toEqual({
        ok: true,
        moved: [],
      })
      // Nothing to withhold: 'warn' says nothing of a task that saves nothing.
      expect(await outcome('unformatted', { severity: 'warn' })).toEqual({ ok: true, moved: [] })
    },
    TIMEOUT,
  )
})

describe('the other moves', () => {
  it(
    'an input the task runs chmod on: the line says only its ctime moved, and mutable saves it',
    async () => {
      // A chmod bumps the source's ctime and nothing else, which the
      // line called a change and answered with a hint for a rewrite. It is
      // still withheld: an edit undone with its mtime put back reads the same.
      // The sleep only clears the kernel's coarse tick (~10 ms, fs-clock.ts),
      // which can date a chmod made at once before the command began.
      const config = (stability: string) => `
        export default {
          tasks: {
            build: {
              exec: { command: 'sleep 0.1 && mkdir -p dist && chmod 644 src/a.txt && cp src/a.txt dist/a.txt' },
              inputs: { files: ['src/**']${stability} },
              outputs: { files: ['dist/**'] }, cache: true,
            },
          },
        }
      `
      const app = await addProject(root, 'app', {
        config: config(''),
        files: { 'src/a.txt': 'a' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await runTask('build')
      expect(status.filter((l) => l.includes('packages/app/src/a.txt'))).toEqual([
        "[vx] app#build: `packages/app/src/a.txt`'s ctime moved while the task ran, but not its bytes or mtime (a chmod or chown) — vx cannot tell that from an edit undone, so the result stands but is not saved; if the task does it, set inputs.stability: { strategy: 'mutable' }",
      ])
      await writeFile(
        path.join(app, 'vx.config.mjs'),
        config(", stability: { strategy: 'mutable' }"),
      )
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      expect(status.filter((l) => l.includes('packages/app/src/a.txt'))).toEqual([])
      expect(statusOf(await runTask('build'), 'app#build')).toBe('cache-hit')
    },
    TIMEOUT,
  )

  it(
    'an input the task deletes: the entry is withheld',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist; cat in/* > dist/out.txt; rm in/b.txt' },
                inputs: { files: ['in/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'in/a.txt': 'a', 'in/b.txt': 'b' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await runTask('build')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        '[vx] app#build: `packages/app/in/b.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it',
      ])
      gitIn(root)('checkout', '--', 'packages/app/in/b.txt')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      expect(statusOf(await runTask('build'), 'app#build')).toBe('success')
    },
    TIMEOUT,
  )

  it(
    "the project's package.json, unlisted, is no input: the entry is saved",
    async () => {
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              bump: {
                exec: { command: 'cp next.json package.json' },
                inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
              },
            },
          }
        `,
        files: {
          'src/a.txt': 'a',
          'next.json': JSON.stringify({ name: 'app', version: '1.0.0' }),
        },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n')
      commit()
      // Core keys no package file (2026-10-14), so a rewrite of one the
      // task does not list moves nothing it keyed.
      await runTask('bump')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      gitIn(root)('checkout', '--', 'packages/app/package.json')
      expect(statusOf(await runTask('bump'), 'app#bump')).toBe('cache-hit')
    },
    TIMEOUT,
  )
})

describe('what the run knew about the project goes with a move', () => {
  it(
    'a same-project reader after the rewrite is keyed on the new bytes, not the index OID',
    async () => {
      // `build` folds no upstream key (`tasks: []`) and is keyed after
      // `format` (which declares an output, so `build` is not keyed up
      // front). The first run's `format` leaves `a.ts` alone and `build`
      // saves under a.ts = U. Then `format` learns to rewrite U to F: the
      // rewritten file is tracked and was clean when the run listed it, so
      // a key from that listing is the first run's, and restores U's build.
      const format = (cmd: string) => `
        export default {
          tasks: {
            format: {
              exec: { command: ${JSON.stringify(cmd)} },
              inputs: { files: ['a.ts'] }, outputs: { files: ['fmt.log'] }, cache: true,
            },
            build: {
              dependsOn: ['format'],
              exec: { command: 'mkdir -p dist; cat a.ts > dist/out.txt' },
              inputs: { files: ['a.ts'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
            },
          },
        }
      `
      const app = await addProject(root, 'app', {
        config: format('echo ok > fmt.log'),
        files: { 'a.ts': 'U\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nfmt.log\n')
      commit()
      await runTask('build')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('U\n')

      await writeFile(
        path.join(app, 'vx.config.mjs'),
        format("sed -i.bak 's/U/F/' a.ts && rm a.ts.bak && echo ok > fmt.log"),
      )
      commit()
      const r = await runTask('build')
      expect(statusOf(r, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('F\n')
    },
    TIMEOUT,
  )
})

describe('what a moved task wrote elsewhere is seen too', () => {
  it(
    "a workspace output it created in another project reaches that project's reader",
    async () => {
      await writeLocalWorkspace(root, [edgesSource({ app: ['lib'] })])
      // Its save would have marked the output against `app`'s listing; the
      // save is withheld, and the listing must not outlive the write.
      await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: "sed -i.bak 's/U/F/' a.ts && rm a.ts.bak && printf G > ../app/gen.txt" },
                inputs: { files: ['a.ts'] },
                outputs: { files: [], workspaceFiles: ['packages/app/gen.txt'] },
                cache: true,
              },
            },
          }
        `,
        files: { 'a.ts': 'U\n' },
      })
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat gen.txt > dist/out.txt' },
                inputs: { files: ['gen.txt'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await runTask('build')
      expect(status.filter((l) => l.includes('app#build'))).toEqual([])
    },
    TIMEOUT,
  )
})

describe('an input the user edits during the run', () => {
  const BUILD = `
    export default {
      tasks: {
        build: {
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done; mkdir -p dist; cat src/a.ts > dist/out.js' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `

  it(
    'while the command runs: the entry is withheld, and the restored file rebuilds',
    async () => {
      const app = await addProject(root, 'app', { config: BUILD, files: { 'src/a.ts': 'X\n' } })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      await pending
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])

      gitIn(root)('checkout', '--', 'packages/app/src/a.ts')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      const again = await runTask('build')
      // Before the fix: a local hit restoring `EDITED`.
      expect(statusOf(again, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  // 2026-11-07: a `vx watch` cycle's line read as if the user's own edit
  // were the task's to declare; the next cycle runs on it.
  it(
    'under vx watch: the line says the next cycle runs on the edit',
    async () => {
      const app = await addProject(root, 'app', { config: BUILD, files: { 'src/a.ts': 'X\n' } })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      status = []
      const pending = run({ cwd: root, tasks: ['build'], log: logger, handoff: { watch: true } })
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      expect((await pending).ok).toBe(true)
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; the next cycle runs on it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])
    },
    TIMEOUT,
  )

  // Edited and edited BACK while the command ran: the content matches the
  // key again, the output was built from the edit, and the entry filed it
  // under the key — the next run restored it over the original source
  // (item 1015). A write during the command withholds the save.
  it(
    'edited and reverted while the command runs: still withheld, and the next run rebuilds',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done; mkdir -p dist; cat src/a.ts > dist/out.js; touch built; while [ ! -f done ]; do sleep 0.01; done' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\nstarted\ngo\nbuilt\ndone\n',
      )
      commit()
      const pending = runTask('build')
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      await reached(path.join(app, 'built'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'X\n')
      await writeFile(path.join(app, 'done'), '')
      await pending
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      for (const f of ['started', 'go', 'built', 'done']) await writeFile(path.join(app, f), '')
      const again = await runTask('build')
      // Before the fix: a local hit restoring `EDITED` over `X`.
      expect(statusOf(again, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  // `lib#gate` holds the run until the test releases it; `app#build` is
  // after it but keyed up front (another project, no outputs), so the edit
  // lands between the key and the command.
  async function gated(files: Record<string, string>): Promise<{ app: string; lib: string }> {
    const lib = await addProject(root, 'lib', {
      config: `
        export default {
          tasks: {
            gate: {
              exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done' },
              inputs: { files: [] },
            },
          },
        }
      `,
    })
    const app = await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            build: {
              dependsOn: ['^gate'],
              exec: { command: 'mkdir -p dist; cat src/a.ts > dist/out.js' },
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
            },
          },
        }
      `,
      files,
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
    return { app, lib }
  }

  it(
    'before the task starts, a TRACKED input: its index OID is not trusted past the edit',
    async () => {
      const { app, lib } = await gated({ 'src/a.ts': 'X\n' })
      commit()
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      // Past the racy window: the edit is older than the describe by more
      // than it, so only dating the OID from the enumeration (not from the
      // describe) sends the file to be hashed again.
      await Bun.sleep(FILE_HASH_RACY_MS * 2)
      await writeFile(path.join(lib, 'go'), '')
      await pending
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])

      gitIn(root)('checkout', '--', 'packages/app/src/a.ts')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      expect(statusOf(await runTask('build'), 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  it(
    'before the task starts, an UNTRACKED input: the key re-derived at the command differs',
    async () => {
      const { app, lib } = await gated({ 'src/b.ts': 'b\n' })
      commit()
      // An empty cache keys each task as it starts, with no up-front key.
      await writeFile(path.join(app, 'src', 'a.ts'), 'seed\n')
      await writeFile(path.join(lib, 'go'), '')
      await runTask('build')
      await rm(path.join(lib, 'go'))
      await rm(path.join(lib, 'started'))
      // Untracked: hashed by content, at the up-front key and again at the describe.
      await writeFile(path.join(app, 'src', 'a.ts'), 'X\n')
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      // Past the racy window, so the file's ctime clears the describe's fact
      // and the post-command re-check alone would pass: this row holds the
      // comparison of the two keys.
      await Bun.sleep(FILE_HASH_RACY_MS * 2)
      await writeFile(path.join(lib, 'go'), '')
      await pending
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/a.ts` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if a task it depends on writes it, declare it in that task's outputs",
      ])

      await writeFile(path.join(app, 'src', 'a.ts'), 'X\n')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      expect(statusOf(await runTask('build'), 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )
})

// An input that is a symlink folds the content behind it (linked-inputs.ts),
// but the re-check looked only at the link itself, whose target string did
// not change: an edit behind it while the command ran was saved under the
// pre-edit key, and restoring the file replayed the edit as a hit.
describe('an edit behind a linked input during the run', () => {
  for (const [kind, link, target, files] of [
    ['directory', 'lib', '../../shared', 'lib/**'],
    ['file', 'src/l.txt', '../../../shared/a.txt', 'src/**'],
  ] as const) {
    it(
      `a ${kind} link: the entry is withheld, and the restored file rebuilds`,
      async () => {
        const read = kind === 'directory' ? 'lib/a.txt' : 'src/l.txt'
        const app = await addProject(root, 'app', {
          config: `
            export default {
              tasks: {
                build: {
                  exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done; mkdir -p dist; cat ${read} > dist/out.txt' },
                  inputs: { files: ['${files}'] }, outputs: { files: ['dist/**'] }, cache: true,
                },
              },
            }
          `,
          files: { 'src/x.txt': 'x\n' },
        })
        await mkdir(path.join(root, 'shared'), { recursive: true })
        await writeFile(path.join(root, 'shared', 'a.txt'), 'A1\n')
        await mkdir(path.dirname(path.join(app, link)), { recursive: true })
        await symlink(target, path.join(app, link))
        await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
        commit()
        const pending = runTask('build')
        await reached(path.join(app, 'started'))
        await writeFile(path.join(root, 'shared', 'a.txt'), 'MID\n')
        await writeFile(path.join(app, 'go'), '')
        await pending
        expect(status.filter((l) => MOVED.test(l))).toHaveLength(1)

        await writeFile(path.join(root, 'shared', 'a.txt'), 'A1\n')
        await rm(path.join(app, 'dist'), { recursive: true, force: true })
        await writeFile(path.join(app, 'go'), '')
        const r = await run({ cwd: root, tasks: ['build'], log: logger })
        // Before the fix: a local hit restoring `MID`.
        expect(statusOf(r, 'app#build')).toBe('success')
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('A1\n')
      },
      TIMEOUT,
    )
  }
})

// The key folds the files the listing held; a file ADDED under an input glob
// while the command ran was read by it (`cat src/*`) and folded by nothing,
// and the entry replayed it after the file was gone.
describe('an input file added during the run', () => {
  const ADDS = (cmd: string, files = "['src/**']") => `
    export default {
      tasks: {
        build: {
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done; ${cmd}' },
          inputs: { files: ${files} }, outputs: { files: ['dist/**'] }, cache: true,
        },
      },
    }
  `
  const BUILD = 'mkdir -p dist; cat src/* src/*/* > dist/out.txt 2>/dev/null; true'

  async function addedDuring(rel: string, config = ADDS(BUILD)): Promise<string> {
    const app = await addProject(root, 'app', { config, files: { 'src/in.txt': 'hi\n' } })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n*.log\n')
    commit()
    const pending = runTask('build')
    await reached(path.join(app, 'started'))
    await mkdir(path.dirname(path.join(app, rel)), { recursive: true })
    await writeFile(path.join(app, rel), 'NEW\n')
    await writeFile(path.join(app, 'go'), '')
    await pending
    return app
  }

  it(
    'in a listed directory: the entry is withheld, naming the file, and the next run rebuilds',
    async () => {
      const app = await addedDuring('src/new.txt')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/new.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!src/new.txt') and declare it in outputs",
      ])
      await rm(path.join(app, 'src', 'new.txt'))
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      const again = await runTask('build')
      // Before the fix: a local hit restoring `hi NEW`.
      expect(statusOf(again, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  // The save looks for new names only at its end: a file added while the
  // task waited for its turn and removed by then was read and never seen,
  // and the entry was filed under the key without it.
  it(
    'while the task waited, and gone again by its save: the entry is withheld',
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `export default { tasks: { hold: {
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done' },
        } } }`,
      })
      const app = await addProject(root, 'app', {
        config: `export default { tasks: {
          build: {
            dependsOn: ['lib#hold'],
            exec: { command: 'mkdir -p dist; cat src/* > dist/out.txt; touch read; while [ ! -f removed ]; do sleep 0.01; done' },
            inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
          },
          bundle: {
            dependsOn: ['build'],
            exec: { command: 'mkdir -p bundle; cp dist/out.txt bundle/o' },
            inputs: { files: [] }, outputs: { files: ['bundle/**'] }, cache: true,
          },
        } }`,
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\nbundle/\nstarted\ngo\nread\nremoved\n',
      )
      commit()
      const pending = runTask('app#bundle')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(app, 'src', 'new.txt'), 'NEW\n')
      await writeFile(path.join(lib, 'go'), '')
      await reached(path.join(app, 'read'))
      await rm(path.join(app, 'src', 'new.txt'))
      await writeFile(path.join(app, 'removed'), '')
      await pending
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\nNEW\n')
      expect(status.filter((l) => MOVED.test(l)).map((l) => l.split(' — ')[0])).toEqual([
        '[vx] app#build: `packages/app/src/new.txt` changed after its key was taken',
      ])
      await rm(path.join(app, 'dist'), { recursive: true })
      await rm(path.join(app, 'bundle'), { recursive: true })
      // Before the fix: local hits restoring `hi NEW`; the bundle's too, had
      // its save believed the build's key.
      const again = await runTask('app#bundle')
      expect(statusOf(again, 'app#build')).toBe('success')
      expect(statusOf(again, 'app#bundle')).toBe('success')
      expect(await readFile(path.join(app, 'bundle', 'o'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  // Uncached, the build re-checks nothing itself: its describe just before
  // the command disagreed with its key, and the dependant judged it by the
  // files listed at its save, where the added file was gone again.
  it(
    'while an uncached task waited, and gone again by its end: its dependant is withheld',
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `export default { tasks: { hold: {
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done' },
        } } }`,
      })
      const app = await addProject(root, 'app', {
        config: `export default { tasks: {
          build: {
            dependsOn: ['lib#hold'],
            exec: { command: 'mkdir -p dist; cat src/* > dist/out.txt; touch read; while [ ! -f removed ]; do sleep 0.01; done' },
            inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['dist/**'] },
          },
          bundle: {
            dependsOn: ['build'],
            exec: { command: 'mkdir -p bundle; cp dist/out.txt bundle/o' },
            inputs: { files: [] }, outputs: { files: ['bundle/**'] }, cache: true,
          },
        } }`,
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\nbundle/\nstarted\ngo\nread\nremoved\n',
      )
      commit()
      const pending = runTask('app#bundle')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(app, 'src', 'new.txt'), 'NEW\n')
      await writeFile(path.join(lib, 'go'), '')
      await reached(path.join(app, 'read'))
      await rm(path.join(app, 'src', 'new.txt'))
      await writeFile(path.join(app, 'removed'), '')
      await pending
      expect(await readFile(path.join(app, 'bundle', 'o'), 'utf8')).toBe('hi\nNEW\n')
      // Before the fix: the bundle saved `hi NEW` under the build's key, and
      // the next run replayed it over the build's `hi`.
      const again = await runTask('app#bundle')
      expect(statusOf(again, 'app#bundle')).toBe('success')
      expect(await readFile(path.join(app, 'bundle', 'o'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  // A no-op task's inputs are listed for its dependant from the run's
  // snapshot: a file added while the dependant waited and removed by its
  // save was read by its command and in no listing.
  it(
    "while a no-op dependency's dependant waited, and gone again by its save: the entry is withheld",
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `export default { tasks: { hold: {
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done' },
        } } }`,
      })
      const app = await addProject(root, 'app', {
        config: `export default { tasks: {
          srcs: { inputs: { files: ['src/**'] } },
          build: {
            dependsOn: ['srcs', 'lib#hold'],
            exec: { command: 'mkdir -p dist; cat src/* > dist/out.txt; touch read; while [ ! -f removed ]; do sleep 0.01; done' },
            inputs: { files: [], tasks: ['srcs'] }, outputs: { files: ['dist/**'] }, cache: true,
          },
        } }`,
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\nstarted\ngo\nread\nremoved\n',
      )
      commit()
      const pending = runTask('app#build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(app, 'src', 'new.txt'), 'NEW\n')
      await writeFile(path.join(lib, 'go'), '')
      await reached(path.join(app, 'read'))
      await rm(path.join(app, 'src', 'new.txt'))
      await writeFile(path.join(app, 'removed'), '')
      await pending
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\nNEW\n')
      await rm(path.join(app, 'dist'), { recursive: true })
      // Before the fix: a local hit restoring `hi NEW`.
      const again = await runTask('app#build')
      expect(statusOf(again, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  it(
    'while a dependency that ran waited for its dependant, and gone again by its save: the entry is withheld',
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `export default { tasks: { hold: {
          dependsOn: ['gen#build'],
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done' },
        } } }`,
      })
      const gen = await addProject(root, 'gen', {
        config: `export default { tasks: { build: {
          exec: { command: 'cat src/* > gen.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['gen.txt'] }, cache: true,
        } } }`,
        files: { 'src/in.txt': 'hi\n' },
      })
      const app = await addProject(root, 'app', {
        config: `export default { tasks: { build: {
          dependsOn: ['gen#build', 'lib#hold'],
          exec: { command: 'mkdir -p dist; cat ../gen/src/* > dist/out.txt; touch read; while [ ! -f removed ]; do sleep 0.01; done' },
          inputs: { files: [], tasks: ['gen#build'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }`,
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\ngen.txt\nstarted\ngo\nread\nremoved\n',
      )
      commit()
      const pending = runTask('app#build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(gen, 'src', 'new.txt'), 'NEW\n')
      await writeFile(path.join(lib, 'go'), '')
      await reached(path.join(app, 'read'))
      await rm(path.join(gen, 'src', 'new.txt'))
      await writeFile(path.join(app, 'removed'), '')
      await pending
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\nNEW\n')
      await rm(path.join(app, 'dist'), { recursive: true })
      const again = await runTask('app#build')
      expect(statusOf(again, 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  it(
    'while an uncached task folding a no-op waited, and gone again by its end: its dependant is withheld',
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `export default { tasks: { hold: {
          exec: { command: 'touch started; while [ ! -f go ]; do sleep 0.01; done' },
        } } }`,
      })
      const app = await addProject(root, 'app', {
        config: `export default { tasks: {
          srcs: { inputs: { files: ['src/**'] } },
          build: {
            dependsOn: ['srcs', 'lib#hold'],
            exec: { command: 'mkdir -p dist; cat src/* > dist/out.txt; touch read; while [ ! -f removed ]; do sleep 0.01; done' },
            inputs: { files: [], tasks: ['srcs'] }, outputs: { files: ['dist/**'] },
          },
          bundle: {
            dependsOn: ['build'],
            exec: { command: 'mkdir -p bundle; cp dist/out.txt bundle/o' },
            inputs: { files: [] }, outputs: { files: ['bundle/**'] }, cache: true,
          },
        } }`,
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\nbundle/\nstarted\ngo\nread\nremoved\n',
      )
      commit()
      const pending = runTask('app#bundle')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(app, 'src', 'new.txt'), 'NEW\n')
      await writeFile(path.join(lib, 'go'), '')
      await reached(path.join(app, 'read'))
      await rm(path.join(app, 'src', 'new.txt'))
      await writeFile(path.join(app, 'removed'), '')
      await pending
      expect(await readFile(path.join(app, 'bundle', 'o'), 'utf8')).toBe('hi\nNEW\n')
      const again = await runTask('app#bundle')
      expect(statusOf(again, 'app#bundle')).toBe('success')
      expect(await readFile(path.join(app, 'bundle', 'o'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  it(
    'in a directory created during the run: the entry is withheld',
    async () => {
      await addedDuring('src/sub/new.txt')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/sub/new.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!src/sub/new.txt') and declare it in outputs",
      ])
    },
    TIMEOUT,
  )

  // A directory that held no listed file is no listing's, and adding a
  // name there moves only its own ctime: the entry was saved under the key
  // without the file, and a run after its removal replayed it.
  it(
    'in a directory that was empty when the key was taken: the entry is withheld',
    async () => {
      await mkdir(path.join(root, 'packages', 'app', 'src', 'empty', 'deeper'), { recursive: true })
      const app = await addedDuring('src/empty/deeper/new.txt')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/empty/deeper/new.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!src/empty/deeper/new.txt') and declare it in outputs",
      ])
      await rm(path.join(app, 'src', 'empty', 'deeper', 'new.txt'))
      expect(statusOf(await runTask('build'), 'app#build')).toBe('success')
    },
    TIMEOUT,
  )

  it(
    'under a glob whose folder was absent when the key was taken: the entry is withheld',
    async () => {
      const app = await addedDuring(
        'gen/new.txt',
        ADDS(
          'mkdir -p dist; cat src/* gen/* > dist/out.txt 2>/dev/null; true',
          "['src/**', 'gen/**']",
        ),
      )
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/gen/new.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!gen/new.txt') and declare it in outputs",
      ])
      await rm(path.join(app, 'gen'), { recursive: true })
      expect(statusOf(await runTask('build'), 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  it(
    'a literal input absent when the key was taken: the entry is withheld',
    async () => {
      await addedDuring('extra.txt', ADDS(BUILD, "['src/**', 'extra.txt']"))
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/extra.txt` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!extra.txt') and declare it in outputs",
      ])
    },
    TIMEOUT,
  )

  // A link to a directory below a glob's fixed prefix is an input (its key
  // folds the files behind it), but its name fits no `*.txt`, so one added
  // while the command read through it was no move (2026-10-28).
  it(
    'a link to a directory below the glob’s fixed prefix: the entry is withheld',
    async () => {
      await mkdir(path.join(root, 'shared'))
      await writeFile(path.join(root, 'shared', 'x.txt'), 'NEW\n')
      const app = await addProject(root, 'app', {
        config: ADDS(BUILD, "['src/**/*.txt']"),
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(app, 'started'))
      await symlink('../../../shared', path.join(app, 'src', 'v'))
      await writeFile(path.join(app, 'go'), '')
      await pending
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/v` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!src/v') and declare it in outputs",
      ])
      await rm(path.join(app, 'src', 'v'))
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      // Before the fix: a local hit restoring `hi NEW`.
      expect(statusOf(await runTask('build'), 'app#build')).toBe('success')
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hi\n')
    },
    TIMEOUT,
  )

  // vitest's first run writes `src/__snapshots__/*.snap` under its own
  // inputs. The line said to declare it in outputs: vx then deleted the
  // uncommitted snapshot before every run, vitest wrote it anew, and a
  // changed value passed. A file that appeared is committed (a file the
  // task checks against) or, generated, taken out of the inputs first.
  it(
    'one the task itself created: the line says to commit it, or to exclude it before declaring it an output',
    async () => {
      await addProject(root, 'app', {
        config: ADDS(
          `mkdir -p src/__snapshots__; [ -f src/__snapshots__/a.snap ] || echo v1 > src/__snapshots__/a.snap; ${BUILD}`,
        ),
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      await writeFile(path.join(root, 'packages', 'app', 'go'), '')
      await runTask('build')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/__snapshots__/a.snap` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; it appeared during the run: if the task checks against it (a test snapshot), commit it; if the task generates it, exclude it from inputs.files ('!src/__snapshots__/a.snap') and declare it in outputs",
      ])
    },
    TIMEOUT,
  )

  // vx reads no tool's file names (M 2026-12-08): a committed snapshot the
  // task rewrote gets the line any committed input it rewrote gets.
  it(
    'a committed snapshot the task updated: the line names no tool',
    async () => {
      await addProject(root, 'app', {
        config: ADDS(`echo v2 > src/__snapshots__/a.snap; ${BUILD}`),
        files: { 'src/in.txt': 'hi\n', 'src/__snapshots__/a.snap': 'v1\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      await writeFile(path.join(root, 'packages', 'app', 'go'), '')
      await runTask('build')
      expect(status.filter((l) => MOVED.test(l))).toEqual([
        "[vx] app#build: `packages/app/src/__snapshots__/a.snap` changed after its key was taken — the result stands, but is not saved under a key that no longer describes it; if the task generates it, declare it in outputs; if it rewrites it in place, set inputs.stability: { strategy: 'mutable' }",
      ])
    },
    TIMEOUT,
  )

  it(
    'control: an ignored file, or one no glob matches, added during the run is no move',
    async () => {
      const app = await addProject(root, 'app', {
        config: ADDS(`touch src/x.log other.txt; ${BUILD}`),
        files: { 'src/in.txt': 'hi\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n*.log\n')
      commit()
      await writeFile(path.join(app, 'go'), '')
      await runTask('build')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      expect(statusOf(await runTask('build'), 'app#build')).toBe('cache-hit')
    },
    TIMEOUT,
  )
})

describe('control: inputs an upstream wrote just before are not a move', () => {
  it(
    'a codegen consumer is saved on its first run and hits on its second',
    async () => {
      // `gen` writes the consumer's input milliseconds before the consumer's
      // key: inside the racy window, so the re-check hashes it — and finds
      // the digest the key folded.
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'printf generated > gen.txt' },
                inputs: { files: ['src/**'] }, outputs: { files: ['gen.txt'] }, cache: true,
              },
              build: {
                dependsOn: ['gen'],
                exec: { command: 'mkdir -p dist; cat gen.txt > dist/out.txt' },
                inputs: { files: ['src/**', 'gen.txt'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.txt': 'a' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await writeLocalWorkspace(root, [edgesSource({ app: ['lib'] })])
      await runTask('build')
      expect(status.filter((l) => MOVED.test(l))).toEqual([])
      expect(statusOf(await runTask('build'), 'app#build')).toBe('cache-hit')
    },
    TIMEOUT,
  )
})

describe('movedInput — which files the re-check hashes again', () => {
  /** A cache whose `hashFile` records each call and answers `digest`. */
  const counting = (digest: string): { cache: CacheLayer; calls: string[] } => {
    const calls: string[] = []
    const cache = {
      get memo() {
        return this
      },
      hashFile: async (p: string) => {
        calls.push(p)
        return digest
      },
    } as unknown as CacheLayer
    return { cache, calls }
  }

  it('a file last changed well before its fact is not read at all', async () => {
    const f = path.join(root, 'old.txt')
    await writeFile(f, 'x')
    const ctime = lstatSync(f).ctimeMs
    const { cache, calls } = counting('d')
    const facts = [{ path: f, digest: 'OTHER', since: ctime + FILE_HASH_RACY_MS * 4 }]
    expect(await movedInput(facts, cache)).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('one changed inside the racy window BEFORE its fact is read again, as git reads its index', async () => {
    // A coarse clock stamps a write just after the fact with a time just
    // before it; the window is what catches that write.
    const f = path.join(root, 'racy.txt')
    await writeFile(f, 'x')
    const ctime = lstatSync(f).ctimeMs
    const same = counting('d')
    expect(
      await movedInput(
        [{ path: f, digest: 'd', since: ctime + FILE_HASH_RACY_MS / 2 }],
        same.cache,
      ),
    ).toBeUndefined()
    expect(same.calls).toEqual([f])
    const other = counting('e')
    expect(
      await movedInput(
        [{ path: f, digest: 'd', since: ctime + FILE_HASH_RACY_MS / 2 }],
        other.cache,
      ),
    ).toBe(f)
  })

  it('one written at or after the command started has moved, whatever it holds, and is not read', async () => {
    const f = path.join(root, 'during.txt')
    await writeFile(f, 'x')
    const ctime = lstatSync(f).ctimeMs
    const { cache, calls } = counting('d')
    expect(await movedInput([{ path: f, digest: 'd', since: ctime - 1000 }], cache, ctime)).toBe(f)
    expect(calls).toEqual([])
    // CONTROL: the same file written before the command is judged by content.
    expect(
      await movedInput([{ path: f, digest: 'd', since: ctime }], cache, ctime + 1),
    ).toBeUndefined()
    expect(calls).toEqual([f])
  })

  it('one in a folder moved here during the command is judged by its bytes where a rewrite is', async () => {
    await mkdir(path.join(root, 'new'))
    await writeFile(path.join(root, 'new/a'), 'x')
    await Bun.sleep(20)
    const from = Date.now()
    await Bun.sleep(20)
    await rename(path.join(root, 'new'), path.join(root, 'gen'))
    const f = path.join(root, 'gen/a')
    const fact = { path: f, digest: 'd', since: from }
    const { cache } = counting('d')
    expect(await movedInput([fact], cache, from)).toBe(f)
    expect(await movedInput([fact], cache, from, () => true)).toBeUndefined()
    expect(await movedInput([fact], counting('e').cache, from, () => true)).toBe(f)
  })

  it("one stamped in the command start's own tick is the upstream's only if the describe saw that ctime", async () => {
    // A coarse clock dates a write in the start's tick at the start, an
    // upstream's just before it and the command's first just after. Read
    // as the command's, a fast upstream's output withheld its reader's save.
    const f = path.join(root, 'tick.txt')
    await writeFile(f, 'x')
    const ctime = lstatSync(f).ctimeMs
    const seen = counting('d')
    expect(
      await movedInput([{ path: f, digest: 'd', since: ctime, ctimeMs: ctime }], seen.cache, ctime),
    ).toBeUndefined()
    expect(seen.calls).toEqual([f])
    // An index OID's file was not stat'ed at the describe: the tie is the command's.
    const unseen = counting('d')
    expect(await movedInput([{ path: f, digest: 'd', since: ctime }], unseen.cache, ctime)).toBe(f)
    expect(unseen.calls).toEqual([])
    // Nor is a ctime the describe saw differently.
    expect(
      await movedInput(
        [{ path: f, digest: 'd', since: ctime, ctimeMs: ctime - 1 }],
        unseen.cache,
        ctime,
      ),
    ).toBe(f)
  })

  it('a file that is gone has moved, and nothing is read', async () => {
    const { cache, calls } = counting('d')
    const gone = path.join(root, 'gone.txt')
    expect(await movedInput([{ path: gone, digest: 'd', since: 0 }], cache)).toBe(gone)
    expect(calls).toEqual([])
  })
})

describe('describeTaskInputs dates each fact from where it was learned', () => {
  it(
    'an index OID from the enumeration start, a hashed file from the describe',
    async () => {
      const dir = await addProject(root, 'app', { files: { 'tracked.txt': 't' } })
      commit()
      await writeFile(path.join(dir, 'untracked.txt'), 'u')
      const before = Date.now()
      const git = new GitFilesCache()
      await applyGitEnumeration(await startGitEnumeration(root, ['.']), root, [dir], git)
      const after = Date.now()
      expect(git.enumeratedAtMs).toBeGreaterThanOrEqual(before)
      expect(git.enumeratedAtMs).toBeLessThanOrEqual(after)
      // Later than the enumeration by more than any clock step between them.
      await Bun.sleep(5)
      const cache = new Cache(path.join(root, '.vx', 'cache'))
      try {
        const described = await describeTaskInputs({
          node: {
            id: 'app#t',
            projectName: 'app',
            projectDir: dir,
            taskName: 't',
            config: {
              exec: { command: 'true' },
              inputs: { files: ['*.txt'] },
              outputs: { files: [] },
              cache: true,
            },
            deps: [],
            requested: true,
          } as TaskNode,
          upstream: [],
          workspaceRoot: root,
          cache,
          nestedProjectDirs: [],
          gitFilesCache: git,
        })
        const since = Object.fromEntries(
          described.facts.map((f) => [path.relative(dir, f.path), f.since]),
        )
        expect(Object.keys(since).sort()).toEqual(['tracked.txt', 'untracked.txt'])
        expect(since['tracked.txt']).toBe(git.enumeratedAtMs!)
        expect(since['untracked.txt']).toBeGreaterThan(git.enumeratedAtMs!)
      } finally {
        cache.close()
      }
    },
    TIMEOUT,
  )
})

// A tool that judges by mtime (`tsc -b`, make) and keeps its last outputs
// (`outputs.clean: false`): an edit while it ran left outputs newer than
// the edit, so the next run did nothing, passed, and saved the old bytes
// under the edit's key. The withheld run's kept outputs are dated back to
// the key's moment, before the edit.
describe('outputs.clean: false and an edit during the command', () => {
  it(
    'the next run of an mtime-judging tool rebuilds, and saves the edit',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/tmp; touch started; while [ ! -f go ]; do sleep 0.01; done; cp dist/tmp dist/out.js; rm dist/tmp' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      await pending
      expect(status.filter((l) => MOVED.test(l))).toHaveLength(1)

      await runTask('build')
      // Before the fix: `X`, filed under the key of `EDITED`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  // Failed by severity 'error', its kept outputs were dated now: newer than
  // the edit, so the next run's tool judged itself up to date over `X`.
  it(
    "an uncached task failed by severity 'error' dates its kept outputs before the edit",
    async () => {
      delete process.env['VX_INPUTS_STABILITY_SEVERITY']
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/tmp; touch started; while [ ! -f go ]; do sleep 0.01; done; cp dist/tmp dist/out.js; rm dist/tmp' },
                inputs: { files: ['src/**'], stability: { severity: 'error' } },
                outputs: { files: ['dist/**'], clean: false },
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = run({ cwd: root, tasks: ['gen'], log: logger })
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      expect((await pending).ok).toBe(false)

      await runTask('gen')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  it(
    "an uncached dependency's outputs are dated before an edit made while it ran",
    async () => {
      // vx never cleans an uncached task's outputs, so a make-style one
      // keeps them whatever outputs.clean says, and its cached dependant
      // folds its key.
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/tmp; touch started; while [ ! -f go ]; do sleep 0.01; done; cp dist/tmp dist/out.js; rm dist/tmp' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat ../lib/dist/out.js > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/b.ts': 'B\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(lib, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(lib, 'go'), '')
      await pending

      await runTask('build')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await rm(path.join(lib, 'dist'), { recursive: true, force: true })
      await runTask('build')
      // Before the fix: `X`, saved under the key of `EDITED`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  it(
    "a cached dependant saves nothing over an uncached dependency's input edited while it ran",
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist; touch started; while [ ! -f go ]; do sleep 0.01; done; cat src/a.ts > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat ../lib/dist/out.js > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/b.ts': 'B\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(lib, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(lib, 'go'), '')
      await pending

      await writeFile(path.join(lib, 'src', 'a.ts'), 'X\n')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      // Before the fix: `EDITED`, saved under the key of `X`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  // The edit its command read was put back before it ended (`git stash`,
  // then `pop`, mid-build): the bytes match the key again, yet the
  // dependant built from the edit. Judged by bytes, it was saved under
  // the key of `X` and replayed `EDITED` on every later run.
  it(
    "a cached dependant saves nothing over an uncached dependency's input edited and put back while it ran",
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist; touch started; while [ ! -f go ]; do sleep 0.01; done; cat src/a.ts > dist/out.js; touch read; while [ ! -f done ]; do sleep 0.01; done' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat ../lib/dist/out.js > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/b.ts': 'B\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\nread\ndone\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(lib, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(lib, 'go'), '')
      await reached(path.join(lib, 'read'))
      await writeFile(path.join(lib, 'src', 'a.ts'), 'X\n')
      await writeFile(path.join(lib, 'done'), '')
      await pending

      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  it(
    "a cached dependant saves nothing over a file added to an uncached dependency's inputs while it ran",
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist; touch started; while [ ! -f go ]; do sleep 0.01; done; cat src/* > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat ../lib/dist/out.js > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/b.ts': 'B\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(lib, 'src', 'new.ts'), 'NEW\n')
      await writeFile(path.join(lib, 'go'), '')
      await pending

      await rm(path.join(lib, 'src', 'new.ts'))
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      // Before the fix: `X NEW`, saved under the key of `X` alone.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  it(
    "a cached dependant saves nothing over what an uncached dependency's input link reaches, edited while it ran",
    async () => {
      const lib = await addProject(root, 'lib', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p dist; touch started; while [ ! -f go ]; do sleep 0.01; done; cat src/a.ts > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] },
              },
            },
          }
        `,
        files: { 'data/real.ts': 'X\n' },
      })
      await mkdir(path.join(lib, 'src'), { recursive: true })
      await symlink('../data/real.ts', path.join(lib, 'src', 'a.ts'))
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                dependsOn: ['^gen'],
                exec: { command: 'mkdir -p dist; cat ../lib/dist/out.js > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
              },
            },
          }
        `,
        files: { 'src/b.ts': 'B\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = runTask('build')
      await reached(path.join(lib, 'started'))
      await writeFile(path.join(lib, 'data', 'real.ts'), 'EDITED\n')
      await writeFile(path.join(lib, 'go'), '')
      await pending

      await writeFile(path.join(lib, 'data', 'real.ts'), 'X\n')
      await rm(path.join(app, 'dist'), { recursive: true, force: true })
      await runTask('build')
      // Before the fix: `EDITED`, saved under the key of `X`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')
    },
    TIMEOUT,
  )

  it(
    'a run that saves nothing still dates its kept outputs before an edit made while it ran',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/tmp; touch started; while [ ! -f go ]; do sleep 0.01; done; cp dist/tmp dist/out.js; rm dist/tmp' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = run({
        cwd: root,
        tasks: ['build'],
        log: logger,
        cache: parseCachePolicy('local:r'),
      })
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      expect((await pending).ok).toBe(true)

      await runTask('build')
      // Before the fix: `X`, saved under the key of `EDITED`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  it(
    'a failed run dates its kept outputs before an edit made while it ran',
    async () => {
      // make's way: a target newer than its sources is up to date, and a
      // failing recipe leaves what it wrote. The fix and the edit land mid-run.
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'ok=$(cat src/ok); mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/tmp; touch started; while [ ! -f go ]; do sleep 0.01; done; cp dist/tmp dist/out.js; rm dist/tmp; [ "$ok" = yes ]' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n', 'src/ok': 'no\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\nstarted\ngo\n')
      commit()
      const pending = run({ cwd: root, tasks: ['build'], log: logger })
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'src', 'ok'), 'yes\n')
      await writeFile(path.join(app, 'go'), '')
      expect((await pending).ok).toBe(false)

      await runTask('build')
      // Before the fix: `X`, saved under the key of `EDITED`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  it(
    'a failed run never dates a kept output it left alone after an edit made before it',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'grep -q yes src/ok || exit 1; mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n', 'src/ok': 'yes\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      await runTask('build')
      const old = new Date(Date.now() - 60_000)
      await utimes(path.join(app, 'dist', 'out.js'), old, old)
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'src', 'ok'), 'no\n')
      expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(false)
      await writeFile(path.join(app, 'src', 'ok'), 'yes\n')

      await runTask('build')
      // Dated to the failed run's start, `X` read as newer than `EDITED`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  it(
    'a failed run whose output is a link out of its project still fails as itself',
    async () => {
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'ln -s .. dist; exit 3' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist\n')
      commit()
      const r = await run({ cwd: root, tasks: ['build'], log: logger })
      expect(statusOf(r, 'app#build')).toBe('failed')
      expect(r.outcomes[0]?.exitCode).toBe(3)
    },
    TIMEOUT,
  )

  it(
    'a task fail-fast killed dates its kept outputs before an edit made while it ran',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/tmp; touch started; while [ ! -f go ]; do sleep 0.01; done; cp dist/tmp dist/out.js; touch written; if [ -f hold ]; then sleep 30; fi' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
              fail: { exec: { command: 'while [ ! -f written ]; do sleep 0.01; done; exit 1' } },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n', hold: '' },
      })
      await writeFile(
        path.join(root, '.gitignore'),
        '.vx/cache/\ndist/\nstarted\ngo\nwritten\nhold\n',
      )
      commit()
      const pending = run({ cwd: root, tasks: ['build', 'fail'], log: logger, failFast: true })
      await reached(path.join(app, 'started'))
      await writeFile(path.join(app, 'src', 'a.ts'), 'EDITED\n')
      await writeFile(path.join(app, 'go'), '')
      expect((await pending).ok).toBe(false)
      await rm(path.join(app, 'hold'))

      await runTask('build')
      // Before the fix: `X`, saved under the key of `EDITED`.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )

  it(
    'an input edited while a hit restores leaves the restored files older than the edit',
    async () => {
      const app = await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p dist; if [ -f dist/out.js ] && [ -n "$(find dist/out.js -newer src/a.ts)" ]; then exit 0; fi; cat src/a.ts > dist/out.js' },
                inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true,
              },
            },
          }
        `,
        files: { 'src/a.ts': 'X\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
      commit()
      const store = new Map<string, Uint8Array>()
      // The editor's save lands while the hit's artifact is on its way.
      let editOnGet: string | undefined
      const remoteCache: RemoteCacheLayer = {
        has: async (h) => (store.has(h) ? {} : null),
        get: async (h) => {
          if (editOnGet !== undefined) {
            await writeFile(path.join(app, 'src', 'a.ts'), editOnGet)
            editOnGet = undefined
          }
          const b = store.get(h)
          return b === undefined ? null : { body: new Blob([b]), durationMs: undefined }
        },
        put: async (h, body) => void store.set(h, new Uint8Array(await body.arrayBuffer())),
      }
      const remoteRun = async (): Promise<RunSummary> => {
        status = []
        const r = await run({
          cwd: root,
          tasks: ['build'],
          log: logger,
          remoteCache,
          cache: parseCachePolicy('local:,remote:rw'),
        })
        expect(r.ok).toBe(true)
        return r
      }
      await remoteRun()
      await writeFile(path.join(app, 'src', 'a.ts'), 'Y\n')
      await remoteRun()
      await writeFile(path.join(app, 'src', 'a.ts'), 'X\n')
      editOnGet = 'EDITED\n'
      expect(statusOf(await remoteRun(), 'app#build')).toBe('cache-hit-remote')
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('X\n')

      await remoteRun()
      // Before the fix: `X`, the restored file newer than the edit, saved under its key.
      expect(await readFile(path.join(app, 'dist', 'out.js'), 'utf8')).toBe('EDITED\n')
    },
    TIMEOUT,
  )
})
