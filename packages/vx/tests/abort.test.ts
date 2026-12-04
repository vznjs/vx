// `RunOptions.signal`: an embedder aborts a run from outside. The running
// child is SIGTERMed (SIGKILLed after the grace when it traps TERM), the
// never-started dependents complete `aborted`, and run() returns to its
// caller — the watch loop's Ctrl-C path, and the seam for any host that
// owns its process's signals instead of `handleSignals`.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { isAlive, waitForDead } from './helpers/alive.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { type RunSummaryRecord } from '../src/orchestrator/index.js'
import { type Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

process.env['VX_RUN_KILL_GRACE'] = '200ms'

const silent: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

async function waitForPid(file: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const f = Bun.file(file)
    if (await f.exists()) {
      const pid = Number((await f.text()).trim())
      if (Number.isInteger(pid) && pid > 0) return pid
    }
    await Bun.sleep(20)
  }
  throw new Error(`timed out waiting for a pid in ${file}`)
}

describe('RunOptions.signal aborts a run in flight', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-abort-' })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('kills the running child, marks it and its dependents aborted, and returns', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            slow: { exec: { command: 'echo $$ > pid.txt; exec sleep 30' } },
            after: { dependsOn: ['slow'], exec: { command: 'echo never' } },
          },
        }
      `,
    )
    const ac = new AbortController()
    const started = Date.now()
    const running = run({
      cwd: root,
      tasks: ['after'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    expect(isAlive(pid)).toBe(true)
    ac.abort()
    const r = await running
    expect(r.ok).toBe(false)
    expect(
      r.outcomes.map((o) => [o.node.id, o.status]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
    ).toEqual([
      ['app#after', 'aborted'],
      ['app#slow', 'aborted'],
    ])
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // Turbo #6210: a task that ends well after the stop readied its
  // dependents, and the walk started them.
  it('a task that exits 0 after the stop starts none of its dependents', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            slow: { exec: { command: "trap 'exit 0' TERM; echo $$ > pid.txt; while :; do sleep 0.05; done" } },
            after: { dependsOn: ['slow'], exec: { command: 'echo ran > after.txt' } },
          },
        }
      `,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['after'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    ac.abort()
    const r = await running
    expect(r.ok).toBe(false)
    expect(r.outcomes.find((o) => o.node.id === 'app#after')?.status).toBe('aborted')
    expect(await Bun.file(path.join(dir, 'after.txt')).exists()).toBe(false)
  }, 30_000)

  it('the summary a sink hears lists the task the stop cut short and counts the one it reached first', async () => {
    // Without the counts a stopped run reads as a failure with nothing failed
    // (item 851). They say what the terminal says: `1 aborted · 1 not run`.
    // Counting the never-started task aborted too read `2 aborted`, and the
    // job summary's table left out the one task that really was.
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/summary-probe',
          `{ telemetry() { return { onRecord() {}, onRunSummary(s) { globalThis.__vxAbortSummary = s } } } }`,
        ),
      ]),
    )
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            slow: { exec: { command: 'echo $$ > pid.txt; exec sleep 30' } },
            after: { dependsOn: ['slow'], exec: { command: 'echo never' } },
          },
        }
      `,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['after'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    ac.abort()
    await running
    const s = (globalThis as { __vxAbortSummary?: RunSummaryRecord }).__vxAbortSummary!
    expect({
      exitOk: s.exitOk,
      taskCount: s.taskCount,
      failedCount: s.failedCount,
      abortedCount: s.abortedCount,
      notRunCount: s.notRunCount,
      notRun: s.notRun,
      tasks: s.tasks.map((t) => [t.taskId, t.status]),
    }).toEqual({
      exitOk: false,
      // The terminal's total: the task the stop reached first counts too.
      taskCount: 2,
      failedCount: 0,
      abortedCount: 1,
      notRunCount: 1,
      // Named, so a sink can list it as the terminal counts it.
      notRun: ['app#after'],
      tasks: [['app#slow', 'aborted']],
    })
  }, 30_000)

  it('a child that ignores SIGTERM is SIGKILLed after the grace', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            stubborn: { exec: { command: "trap '' TERM; echo $$ > pid.txt; exec sleep 30" } },
          },
        }
      `,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['stubborn'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    ac.abort()
    const r = await running
    expect(r.ok).toBe(false)
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // C-19: an abort names no signal, so the task hears SIGTERM; one that
  // forwarded SIGINT for it survived the suite.
  it('an embedder abort reaches the task as SIGTERM', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { t: { exec: {
        command: "trap 'echo SIGINT > got.txt; exit 0' INT; trap 'echo SIGTERM > got.txt; exit 0' TERM; echo $$ > pid.txt; while :; do sleep 0.05; done",
      } } } }`,
    )
    const ac = new AbortController()
    // The trap is the subject: a long grace keeps the SIGKILL off it.
    process.env['VX_RUN_KILL_GRACE'] = '5000ms'
    try {
      const running = run({
        cwd: root,
        tasks: ['t'],
        projects: ['app'],
        log: silent,
        handleSignals: false,
        signal: ac.signal,
      })
      await waitForPid(path.join(dir, 'pid.txt'), 10_000)
      ac.abort()
      expect((await running).ok).toBe(false)
    } finally {
      process.env['VX_RUN_KILL_GRACE'] = '200ms'
    }
    expect(await Bun.file(path.join(dir, 'got.txt')).text()).toBe('SIGTERM\n')
  }, 30_000)

  it('an already-aborted signal runs nothing: every task completes aborted', async () => {
    await addProject(
      root,
      'app',
      `
        export default {
          tasks: { hello: { exec: { command: 'echo hello > ran.txt' } } },
        }
      `,
    )
    const ac = new AbortController()
    ac.abort()
    const r = await run({
      cwd: root,
      tasks: ['hello'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    expect(r.ok).toBe(false)
    expect(r.outcomes.map((o) => o.status)).toEqual(['aborted'])
    expect(await Bun.file(path.join(root, 'packages', 'app', 'ran.txt')).exists()).toBe(false)
  }, 30_000)

  // C-65: a runtime probe still running when the run stopped held it until
  // the probe ended (a Ctrl-C waited out the signal bound, ~7 s), and the
  // task read failed for the probe the stop cut short.
  it('the stop kills a running inputs.runtime probe; the task is aborted', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { t: {
        exec: { command: 'true' },
        inputs: { files: ['package.json'], runtime: ['echo $$ > probe.pid; exec sleep 30'] }, outputs: { files: [] }, cache: true,
      } } }`,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['t'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'probe.pid'), 10_000)
    ac.abort()
    const r = await running
    expect(r.outcomes.map((o) => o.status)).toEqual(['aborted'])
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // The run-end ask of a probe (`movedProbes`) is the run's too: a stop
  // while it hung waited out its bound (~7 s of a Ctrl-C) and left the probe
  // running after vx died of the signal.
  it("the stop kills a probe the run's end asks again, at once", async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { t: {
        exec: { command: 'true' },
        inputs: { files: ['package.json'], runtime: ['if [ -e asked ]; then echo $$ > probe.pid; exec sleep 30; fi; touch asked; echo v1'] },
        outputs: { files: [] }, cache: true,
      } } }`,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['t'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'probe.pid'), 10_000)
    const stopped = performance.now()
    ac.abort()
    await running
    expect(performance.now() - stopped).toBeLessThan(2_000)
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // C-62: a server the stop killed while it started read `failed (never
  // ready: exited)` with a recap, where every other task the stop kills
  // is aborted.
  it('a server still starting when the run stops is aborted, not failed', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { srv: { exec: {
        command: 'echo $$ > pid.txt; sleep 3; echo READY; exec sleep 30',
        persistent: { readyWhen: 'READY' },
      } } } }`,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['srv'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    ac.abort()
    const r = await running
    expect(r.outcomes.map((o) => [o.status, o.notReady])).toEqual([['aborted', undefined]])
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // A server whose readyWhen matches only once the stop has landed (its
  // trap prints the marker on the way down) read `success`, where a
  // one-shot that exits 0 on the stop is aborted (item 962).
  it('a server that turns ready after the run stops is aborted, not a success', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
        srv: { exec: {
          command: "trap 'echo READY; exit 0' TERM; echo $$ > pid.txt; while :; do sleep 0.05; done",
          persistent: { readyWhen: 'READY' },
        } },
        e2e: { dependsOn: ['srv'], exec: { command: 'true' } },
      } }`,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['e2e'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    ac.abort()
    const r = await running
    expect(
      r.outcomes.map((o) => [o.node.id, o.status]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
    ).toEqual([
      ['app#e2e', 'aborted'],
      ['app#srv', 'aborted'],
    ])
    // Its key, as an aborted one-shot keeps its own (hash-only, `vx last`).
    expect(r.outcomes.find((o) => o.node.id === 'app#srv')!.hash).toMatch(/^[0-9a-f]{16}$/)
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // C-65: probes are the run's own. Two runs in one process (an embedder's
  // daemon, the `inflight` case): stopping one kills its probe, not the
  // other's, whose task still answers.
  it("one run's stop leaves another run's runtime probe alone", async () => {
    const config = (pidFile: string, rest: string) => `export default { tasks: { t: {
      exec: { command: 'true' },
      inputs: { files: ['package.json'], runtime: ['echo $$ > ${pidFile}; ${rest}'] }, outputs: { files: [] }, cache: true,
    } } }`
    const a = await addProject(root, 'app', config('probe.pid', 'exec sleep 30'))
    const otherRoot = await makeWorkspace({ prefix: 'vx-abort-other-' })
    try {
      const b = await addProject(otherRoot, 'app', config('probe.pid', 'sleep 1; echo v1'))
      const ac = new AbortController()
      const runA = run({
        cwd: root,
        tasks: ['t'],
        projects: ['app'],
        log: silent,
        handleSignals: false,
        signal: ac.signal,
      })
      const runB = run({
        cwd: otherRoot,
        tasks: ['t'],
        projects: ['app'],
        log: silent,
        handleSignals: false,
      })
      await waitForPid(path.join(a, 'probe.pid'), 10_000)
      await waitForPid(path.join(b, 'probe.pid'), 10_000)
      ac.abort()
      expect((await runA).outcomes.map((o) => o.status)).toEqual(['aborted'])
      expect((await runB).outcomes.map((o) => o.status)).toEqual(['success'])
    } finally {
      await rm(otherRoot, { recursive: true, force: true })
    }
  }, 30_000)

  // C-46: a stopped run's servers are already being torn down, so a
  // `holdPersistent` caller (the watch loop) is handed none: it would own
  // a stop() for a server that is going anyway.
  it('a stopped holdPersistent run hands back no server', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            srv: { exec: { command: 'echo $$ > pid.txt; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } } },
            e2e: { dependsOn: ['srv'], exec: { command: 'echo up > e2e.up; exec sleep 30' } },
          },
        }
      `,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['srv', 'e2e'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      handoff: { holdPersistent: true },
      signal: ac.signal,
    })
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const up = Bun.file(path.join(dir, 'e2e.up'))
    const deadline = Date.now() + 10_000
    while (!((await up.exists()) && (await up.text()) === 'up\n') && Date.now() < deadline)
      await Bun.sleep(20)
    ac.abort()
    const r = await running
    expect([r.ok, r.persistent]).toEqual([false, undefined])
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)

  // A ready server sits in the live set and the persistent registry at
  // once; the stop signalled its group twice, and a server that reads a
  // second Ctrl-C as "force quit" skipped its cleanup.
  it('a stop signals each group once, a ready server included', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            srv: { exec: { command: 'echo $$ > pid.txt; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } } },
            e2e: { dependsOn: ['srv'], exec: { command: 'echo $$ > e2e.pid; exec sleep 30' } },
          },
        }
      `,
    )
    const ac = new AbortController()
    const running = run({
      cwd: root,
      tasks: ['e2e'],
      projects: ['app'],
      log: silent,
      handleSignals: false,
      signal: ac.signal,
    })
    const srv = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const e2e = await waitForPid(path.join(dir, 'e2e.pid'), 10_000)
    const kill = spyOn(process, 'kill')
    try {
      ac.abort('SIGINT')
      await running
      const sent = kill.mock.calls.filter((c) => c[1] === 'SIGINT').map((c) => c[0])
      expect(sent.sort((a, b) => a - b)).toEqual([-srv, -e2e].sort((a, b) => a - b))
      // Nor a SIGTERM after it: the end-of-graph teardown of the servers
      // signalled the server again mid-cleanup (conformance
      // failure/stop-cleanup-of-a-ready-server-not-cut-short).
      const term = kill.mock.calls.filter((c) => c[1] === 'SIGTERM').map((c) => c[0])
      expect(term).toEqual([])
    } finally {
      kill.mockRestore()
    }
  }, 30_000)

  it('a stop lets a ready server finish its cleanup: no second signal cuts it short', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            srv: { exec: { command: "trap 'trap - INT TERM; sleep 0.5; echo done > clean.txt; exit 0' INT TERM; echo READY; while :; do sleep 0.05; done", persistent: { readyWhen: 'READY' } } },
            e2e: { dependsOn: ['srv'], exec: { command: 'echo $$ > e2e.pid; exec sleep 30' } },
          },
        }
      `,
    )
    const ac = new AbortController()
    // The cleanup is the subject: a long grace keeps the SIGKILL off it.
    process.env['VX_RUN_KILL_GRACE'] = '5000ms'
    try {
      const running = run({
        cwd: root,
        tasks: ['e2e'],
        projects: ['app'],
        log: silent,
        handleSignals: false,
        signal: ac.signal,
      })
      await waitForPid(path.join(dir, 'e2e.pid'), 10_000)
      ac.abort('SIGINT')
      await running
    } finally {
      process.env['VX_RUN_KILL_GRACE'] = '200ms'
    }
    expect(await Bun.file(path.join(dir, 'clean.txt')).exists()).toBe(true)
  }, 30_000)
})
