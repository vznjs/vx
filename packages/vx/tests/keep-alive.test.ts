// The real CLI foreground keeps the persistent tasks the user REQUESTED
// alive after the summary. That session ends when ONE of them exits: the
// others are torn down (SIGTERM, grace, SIGKILL) and a non-zero exit makes
// the run exit 1, so `vx run dev` in a script fails when the server it
// started fell over. Until 2026-09-10 the wait was for every server, so a
// crash left the rest running under a run that never returned.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { runLockPath } from '../src/orchestrator/run-lock.js'
import { isAlive, waitForDead } from './helpers/alive.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource, writeEdges } from './helpers/plugin.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

// Every vx a row spawns, SIGKILLed after the row if it still runs: a row
// that fails before its own kill left a vx holding its servers in the
// foreground for good (item 883).
const spawnedVx: Array<ReturnType<typeof Bun.spawn>> = []
function track<T extends ReturnType<typeof Bun.spawn>>(proc: T): T {
  spawnedVx.push(proc)
  return proc
}
afterEach(() => {
  for (const p of spawnedVx.splice(0))
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL')
})

/** `vx last --format json`: what the run history recorded. */
async function lastRun(root: string): Promise<{
  invocation: { exitOk: boolean }
  tasks: Array<{ project: string; task: string; status: string; exitCode: number | null }>
}> {
  const proc = Bun.spawn([process.execPath, BIN, 'last', '--format', 'json'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return JSON.parse(out)
}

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

/**
 * Reads on until vx has seen both servers ready (the summary follows
 * readiness); the answer reads the rest. `go` written on dev's pid alone let
 * other exit before vx matched its READY, and the run held dev for its 30 s.
 */
async function untilSummary(stream: ReadableStream<Uint8Array>): Promise<() => Promise<string>> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  let ended = false
  const read = async (): Promise<void> => {
    const { done, value } = await reader.read()
    if (done) ended = true
    else out += decoder.decode(value, { stream: true })
  }
  while (!ended && !out.includes('Summary')) await read()
  expect(out).toContain('Summary')
  return async () => {
    while (!ended) await read()
    return out
  }
}

function config(exitCode: number): string {
  return `
    export default {
      tasks: {
        dev: {
          exec: {
            command: 'echo $$ > pid.txt; echo READY; exec sleep 30',
            persistent: { readyWhen: 'READY' },
          },
        },
        other: {
          exec: {
            // Exits once the row has seen dev alive: a fixed 0.3 s let a
            // loaded macOS runner read dev after its teardown (M-9).
            command: 'echo READY; while [ ! -f go ]; do sleep 0.02; done; exit ${exitCode}',
            persistent: { readyWhen: 'READY' },
          },
        },
      },
    }
  `
}

describe('foreground keep-alive ends when one requested server fails', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-keepalive-' })
  })
  afterEach(async () => {
    // A vx this file SIGKILLs leaves its run lock in the temp dir, keyed by the root.
    await rm(runLockPath(root), { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  })

  it('a server exiting 1 tears the other down and vx exits 1', async () => {
    const dir = await addProject(root, 'app', config(1))
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', 'other', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    expect(isAlive(pid)).toBe(true)
    const rest = await untilSummary(proc.stdout)
    writeFileSync(path.join(dir, 'go'), '')
    const [out, err, code] = await Promise.all([
      rest(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(1)
    expect(await waitForDead(pid, 1_000)).toBe(true)
    // The line that explains the exit code: which server ended the
    // session, with what, and that the other was stopped for it.
    expect(out + err).toContain(
      'vx: app#other exited with code 1; stopping 1 other persistent task',
    )
    // X-23, C-53: the history, written before the wait, said `ok` over
    // it and named no failure, and flaky detection reads the history.
    const last = await lastRun(root)
    const recorded = last.tasks.find((t) => t.task === 'other')!
    expect([last.invocation.exitOk, recorded.status, recorded.exitCode]).toEqual([
      false,
      'failed',
      1,
    ])
  }, 30_000)

  // Another vx version ran on this cache during the session and reset the
  // index to its schema: the late history is this run's to write, and a
  // schema mismatch resets silently. A reading handle refused it and
  // printed "run history not recorded: ... another vx version".
  it('records the history after another vx version reset the index mid-session', async () => {
    const dir = await addProject(root, 'app', config(1))
    const env = { ...process.env, VX_CACHE_DIR: '.vx/cache', VX_RUN_KILL_GRACE: '200ms' }
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', 'other', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env,
      }),
    )
    await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const rest = await untilSummary(proc.stdout)
    const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
    // The held run may be writing its index right now; wait for its lock.
    db.query('PRAGMA busy_timeout = 5000').get()
    db.query("UPDATE schema_meta SET value = 'v0-other' WHERE key = 'version'").run()
    db.close()
    writeFileSync(path.join(dir, 'go'), '')
    const [out, err, code] = await Promise.all([
      rest(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(1)
    expect((out + err).split('\n').filter((l) => /history|schema|version/.test(l))).toEqual([])
    const last = Bun.spawn([process.execPath, BIN, 'last', '--format', 'json'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env,
    })
    const json = await new Response(last.stdout).text()
    expect(await last.exited).toBe(0)
    const tasks = (JSON.parse(json) as { tasks: Array<{ task: string; status: string }> }).tasks
    expect(tasks.map((t) => `${t.task}:${t.status}`).sort()).toEqual([
      'dev:success',
      'other:failed',
    ])
  }, 30_000)

  // C-19: the teardown's default signal. No one pressed Ctrl-C here, so
  // the others get SIGTERM; a SIGINT in its place survived the suite.
  it('a server that exits stops the other with SIGTERM', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
        dev: { exec: {
          command: "trap 'echo SIGINT > got.txt; exit 0' INT; trap 'echo SIGTERM > got.txt; exit 0' TERM; echo $$ > pid.txt; echo READY; while :; do sleep 0.05; done",
          persistent: { readyWhen: 'READY' },
        } },
        other: { exec: { command: 'echo READY; sleep 0.3; exit 3', persistent: { readyWhen: 'READY' } } },
      } }`,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', 'other', '--all'], {
        cwd: root,
        stdout: 'ignore',
        stderr: 'ignore',
        env: { ...process.env, VX_RUN_KILL_GRACE: '5000ms' },
      }),
    )
    await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    expect(await proc.exited).toBe(1)
    expect(readFileSync(path.join(dir, 'got.txt'), 'utf8')).toBe('SIGTERM\n')
  }, 30_000)

  // turborepo#12920: Ctrl-C during the foreground wait after the summary
  // did not end the run.
  it('SIGINT after the summary exits 130 and takes the server down', async () => {
    const dir = await addProject(root, 'app', config(0))
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'app#dev'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    let out = ''
    const reading = (async () => {
      for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk)
    })()
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const deadline = Date.now() + 10_000
    while (!out.includes('\n  Summary ') && Date.now() < deadline) await Bun.sleep(20)
    expect(out).toContain('\n  Summary ')
    expect(isAlive(pid)).toBe(true)

    proc.kill('SIGINT')
    const code = await proc.exited
    await reading
    expect(code).toBe(130)
    expect(await waitForDead(pid, 1_000)).toBe(true)
    // The user stopped it: no failure (C-53's guard), and the usual end of
    // a dev session still leaves its record.
    const last = await lastRun(root)
    expect(last.tasks.map((t) => t.status)).toEqual(['success'])
    // The server's 130 was the stop's, not a crash: the record read FAILED
    // with no failure in it, over the previous real run (item 854).
    expect(last.invocation.exitOk).toBe(true)
  }, 30_000)
  // WD-16: a stop after the summary signalled once by the abort, then again
  // by the wait's own teardown once another kept server went: a server that
  // reads a second signal as "quit now" lost its graceful shutdown.
  // The sleep forks before the traps: a child forked after them holds the
  // trap until it resets or execs, and on macOS CI the row read two lines
  // where vx sends one signal (X-117). Every later fork is exposed only to
  // a second signal, which the leader records anyway.
  for (const [signal, sent, code] of [
    ['SIGTERM', 'T', 143],
    ['SIGINT', 'I', 130],
    ['SIGHUP', 'T', 129],
  ] as const) {
    it(`a ${signal} after the summary signals a kept server once`, async () => {
      const dir = await addProject(
        root,
        'app',
        `export default { tasks: {
          fast: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } } },
          slow: {
            exec: {
              command: "sleep 30 & trap 'echo T >> sigs' TERM; trap 'echo I >> sigs' INT; echo $$ > pid.txt; echo READY; while true; do wait; sleep 30 & done",
              persistent: { readyWhen: 'READY' },
            },
          },
        } }`,
      )
      const proc = track(
        Bun.spawn([process.execPath, BIN, 'run', 'app#fast', 'app#slow'], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '500ms' },
        }),
      )
      let out = ''
      const reading = (async () => {
        for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk)
      })()
      const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
      const deadline = Date.now() + 10_000
      while (!out.includes('\n  Summary ') && Date.now() < deadline) await Bun.sleep(20)
      expect(out).toContain('\n  Summary ')
      proc.kill(signal)
      expect(await proc.exited).toBe(code)
      await reading
      expect(await waitForDead(pid, 1_000)).toBe(true)
      expect(readFileSync(path.join(dir, 'sigs'), 'utf8')).toBe(`${sent}\n`)
    }, 30_000)
  }

  // C-66: a plugin's subscriptions were released only after the keep-alive
  // wait, so through a dev session it heard the server after its teardown.
  it('a plugin hears nothing after its teardown while vx holds a server', async () => {
    const heard = path.join(root, 'heard.txt')
    mkdirSync(path.join(root, '.vx'), { recursive: true })
    writeFileSync(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/ear',
            `{
              setup(ctx) {
                ctx.on('onTaskStdout', (_n, c) => appendFileSync(${JSON.stringify(heard)}, (globalThis.__torn ? 'torn:' : 'live:') + c))
              },
              teardown() { globalThis.__torn = true },
            }`,
          ),
        ],
        "import { appendFileSync } from 'node:fs'\n",
      ),
    )
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { dev: { exec: {
        command: 'echo $$ > pid.txt; echo READY; while [ ! -f go ]; do sleep 0.02; done; echo AF""TER; exec sleep 30',
        persistent: { readyWhen: 'READY' },
      } } } }`,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'app#dev'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    let out = ''
    const reading = (async () => {
      for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk)
    })()
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const deadline = Date.now() + 10_000
    while (!out.includes('\n  Summary ') && Date.now() < deadline) await Bun.sleep(20)
    writeFileSync(path.join(dir, 'go'), '')
    while (!out.includes('AFTER') && Date.now() < deadline) await Bun.sleep(20)
    expect(out).toContain('AFTER')
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
    await reading
    expect(await waitForDead(pid, 1_000)).toBe(true)
    // It heard the server while the run was its; nothing after its teardown.
    expect(readFileSync(heard, 'utf8')).toBe('live:READY\n')
  }, 30_000)

  // The telemetry summary went out before the wait, so a requested server
  // that crashed in it left every sink (vx-ci's job summary: `✅ 1/1
  // passed`) reading a pass under the run's exit 1 and `vx last`'s FAILED.
  // Its task.end went out at ready, so a trace read the crash as a
  // success, and the summary's end was the summary's, not the session's.
  /** A workspace whose sink writes each task.end and each summary to `out`. */
  function writeRecorder(out: string): void {
    mkdirSync(path.join(root, '.vx'), { recursive: true })
    writeFileSync(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/sum',
            `{
              telemetry: () => ({
                name: 'sum',
                wants: ['task.start', 'task.end'],
                onRecord(r) {
                  if (r.kind === 'task.start') return void (globalThis.startedAt = r.ts)
                  appendFileSync(${JSON.stringify(out)}, JSON.stringify({ end: r.task + ':' + r.status + ':' + r.exitCode, spanMs: r.ts - globalThis.startedAt }) + '\\n')
                },
                onRunSummary(s) {
                  appendFileSync(${JSON.stringify(out)}, JSON.stringify({ exitOk: s.exitOk, aborted: s.abortedCount, tasks: s.tasks.map((t) => t.task + ':' + t.status), heldMs: s.endedAt - s.startedAt }) + '\\n')
                },
              }),
            }`,
          ),
        ],
        "import { appendFileSync } from 'node:fs'\n",
      ),
    )
  }
  const recorded = (out: string): Array<Record<string, unknown>> =>
    readFileSync(out, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
  for (const exitCode of [1, 0]) {
    it(`a telemetry sink reads a requested server exiting ${exitCode}`, async () => {
      const out = path.join(root, 'records.jsonl')
      writeRecorder(out)
      await addProject(
        root,
        'app',
        `export default { tasks: { dev: { exec: {
          command: 'echo READY; sleep 0.5; exit ${exitCode}',
          persistent: { readyWhen: 'READY' },
        } } } }`,
      )
      const proc = track(
        Bun.spawn([process.execPath, BIN, 'run', 'app#dev'], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '200ms' },
        }),
      )
      expect(await proc.exited).toBe(exitCode)
      const [end, summary, ...rest] = recorded(out)
      // One task.end, with the final status; one summary, the run's last word.
      expect(rest).toEqual([])
      const { spanMs, ...ended } = end!
      expect(ended).toEqual({ end: exitCode === 0 ? 'dev:success:0' : `dev:failed:${exitCode}` })
      // A crash's span runs to the crash: it ended at ready, 0.5 s short.
      if (exitCode !== 0) expect(spanMs as number).toBeGreaterThanOrEqual(500)
      const { heldMs, ...verdict } = summary!
      expect(verdict).toEqual(
        exitCode === 0
          ? { exitOk: true, aborted: 0, tasks: ['dev:success'] }
          : { exitOk: false, aborted: 0, tasks: ['dev:failed'] },
      )
      // The run's end is the session's: the server held it 0.5 s after ready.
      expect(heldMs as number).toBeGreaterThanOrEqual(500)
    }, 30_000)
  }

  // A Ctrl-C in the wait exits 130, yet the summary read a pass (vx-ci's
  // `✅`) where a Ctrl-C anywhere else reads stopped (`⏹️`).
  it('a telemetry sink reads a Ctrl-C in the wait as a stop', async () => {
    const out = path.join(root, 'records.jsonl')
    writeRecorder(out)
    const dir = await addProject(root, 'app', config(0))
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'app#dev'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    let text = ''
    const reading = (async () => {
      for await (const chunk of proc.stdout) text += new TextDecoder().decode(chunk)
    })()
    await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const deadline = Date.now() + 10_000
    while (!text.includes('  Summary ') && Date.now() < deadline) await Bun.sleep(20)
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
    await reading
    const [end, summary, ...rest] = recorded(out)
    expect(rest).toEqual([])
    expect(end?.end).toBe('dev:aborted:130')
    const { heldMs: _, ...verdict } = summary!
    expect(verdict).toEqual({ exitOk: false, aborted: 1, tasks: ['dev:aborted'] })
  }, 30_000)

  // C-46: a kept server keeps the persistent tasks it depends on. Under
  // `--filter app` only app#dev was kept, and the api#dev it was started
  // against was stopped at the end of the graph.
  it('--filter keeps the persistent task a kept one depends on', async () => {
    const server = (deps: string[]) => `export default { tasks: { dev: {
      dependsOn: ${JSON.stringify(deps)},
      exec: { command: 'echo $$ > pid.txt; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } },
    } } }`
    const api = await addProject(root, 'api', server([]))
    const app = await addProject(root, 'app', server(['^dev']))
    await writeEdges(root, { app: ['api'] })
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', '--filter', 'app'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    let out = ''
    const reading = (async () => {
      for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk)
    })()
    const pids = [
      await waitForPid(path.join(api, 'pid.txt'), 10_000),
      await waitForPid(path.join(app, 'pid.txt'), 10_000),
    ]
    const deadline = Date.now() + 10_000
    while (!out.includes('\n  Summary ') && Date.now() < deadline) await Bun.sleep(20)
    const pinned = out.split('\n').filter((l) => l.trim().startsWith('▸'))
    expect(pinned.map((l) => l.trim())).toEqual(['▸ api#dev running', '▸ app#dev running'])
    expect(pids.map(isAlive)).toEqual([true, true])
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
    await reading
    expect(await Promise.all(pids.map((p) => waitForDead(p, 1_000)))).toEqual([true, true])
  }, 30_000)

  // WD-3: a kept dependency that exits 0 is a daemon that forked and
  // returned; it ended the wait and the dev server with it. Requested too
  // (`vx run dev --all`), it still did.
  it.each([
    ['dependency', ['app#dev']],
    ['requested', ['app#dev', 'app#db']],
  ])(
    'a %s daemon that exits 0 leaves the other server held',
    async (_, tasks) => {
      const dir = await addProject(
        root,
        'app',
        `export default { tasks: {
        db: { exec: { command: 'echo up', persistent: {} } },
        dev: {
          dependsOn: ['db'],
          exec: { command: 'echo $$ > pid.txt; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } },
        },
      } }`,
      )
      const proc = track(
        Bun.spawn([process.execPath, BIN, 'run', ...tasks], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, CI: '', GITHUB_ACTIONS: '', VX_RUN_KILL_GRACE: '200ms' },
        }),
      )
      let out = ''
      const reading = (async () => {
        for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk)
      })()
      const err = new Response(proc.stderr).text()
      const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
      const deadline = Date.now() + 10_000
      while (!out.includes('\n  Summary ') && Date.now() < deadline) await Bun.sleep(20)
      // db was gone before the summary; the old wait ended at once.
      const exitedEarly = await Promise.race([proc.exited.then(() => true), Bun.sleep(500)])
      expect([exitedEarly ?? false, isAlive(pid)]).toEqual([false, true])
      proc.kill('SIGINT')
      expect(await proc.exited).toBe(130)
      await reading
      const said = (out + (await err)).split('\n').filter((l) => l.startsWith('vx: '))
      expect(said).toEqual([])
      expect(await waitForDead(pid, 1_000)).toBe(true)
    },
    30_000,
  )

  it('the last requested server ends the wait, exit 0 too', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: {
        api: { exec: { command: 'echo $$ > pid.txt; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } } },
        dev: { dependsOn: ['api'], exec: { command: 'echo READY; sleep 0.5', persistent: { readyWhen: 'READY' } } },
      } }`,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'app#dev'], {
        cwd: root,
        stdout: 'ignore',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toContain(
      'vx: app#dev exited with code 0; stopping 1 other persistent task',
    )
    expect(isAlive(pid)).toBe(false)
  }, 30_000)

  // A failure skips only its dependants (M 2026-11-22), and a server is none:
  // `vx run dev --all` stopped every healthy server the moment an unrelated
  // task failed (C-60 had made it so, against a script that hung; that script
  // passes `--fail-fast`). Nx keeps it. The run still exits 1 once the kept
  // server ends.
  const failing = (bad: string) => `export default { tasks: {
    dev: { exec: { command: 'echo $$ > pid.txt; echo READY; exec sleep 5', persistent: { readyWhen: 'READY' } } },
    ${bad}
  } }`
  const cases = [
    [
      'a server that never became ready',
      `bad: { exec: { command: 'exit 3', persistent: { readyWhen: 'READY' } } },`,
      ['dev', 'bad'],
    ],
    [
      // Its crash surfaces at the end of the graph, after e2e passed.
      'a dependency-only server that crashed',
      `mock: { exec: { command: 'echo READY; sleep 0.2; exit 5', persistent: { readyWhen: 'READY' } } },
       e2e: { dependsOn: ['mock'], exec: { command: 'sleep 0.6' } },`,
      ['dev', 'e2e'],
    ],
    [
      'an unrelated task that failed',
      `lint: { exec: { command: 'sleep 0.3; exit 1' } },`,
      ['dev', 'lint'],
    ],
  ] as const
  const start = (tasks: readonly string[], flags: string[] = []) =>
    track(
      Bun.spawn([process.execPath, BIN, 'run', ...tasks, '--all', ...flags], {
        cwd: root,
        stdout: 'ignore',
        stderr: 'ignore',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
  for (const [title, bad, tasks] of cases) {
    it(`${title} leaves the healthy server up, and vx exits 1 when it ends`, async () => {
      const dir = await addProject(root, 'app', failing(bad))
      const proc = start(tasks)
      const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
      const first = await Promise.race([proc.exited, Bun.sleep(1_200).then(() => 'up' as const)])
      expect(first).toBe('up')
      expect(await waitForDead(pid, 0)).toBe(false)
      expect(await proc.exited).toBe(1)
    }, 30_000)
  }
  it('--fail-fast stops the healthy server at the failure and exits 1', async () => {
    const [, bad, tasks] = cases[2]
    const dir = await addProject(root, 'app', failing(bad))
    const proc = start(tasks, ['--fail-fast'])
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const t0 = performance.now()
    expect(await proc.exited).toBe(1)
    expect(performance.now() - t0).toBeLessThan(3_500)
    expect(await waitForDead(pid, 1_000)).toBe(true)
  }, 30_000)
})

// Item 892: a persistent server that became ready and then died on its own
// while its dependants ran. Dependency-only, the run was green and said
// nothing of it; requested, the pin after the summary still listed it as
// running. The dependant waits for the server's own exit marker, so the
// crash has landed before the graph ends.
describe('a persistent server that dies before the run stops it', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-srvcrash-' })
  })
  afterEach(async () => {
    await rm(runLockPath(root), { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  })

  // `dies`: the server exits on its own, and e2e holds until vx has reaped
  // it (a zombie still answers kill -0), so its exit lands while e2e runs
  // however loaded the host: a fixed 0.2 s lost the race on CI. The server
  // exits only once e2e has started (`go`), so vx has read READY: 0.1 s
  // after it, the exit landed first under load, and the server failed as
  // never ready with e2e skipped (2026-11-23).
  const crashing = (srv: string, dies = true) => `
    export default {
      tasks: {
        srv: {
          exec: { command: ${JSON.stringify(dies ? `echo $$ > srv.pid; ${srv}` : srv)}, persistent: { readyWhen: 'READY' } },
        },
        e2e: {
          dependsOn: ['srv'],
          exec: { command: ${JSON.stringify(
            'touch go; while [ ! -f gone ]; do sleep 0.02; done; ' +
              (dies
                ? 'while kill -0 $(cat srv.pid) 2>/dev/null; do sleep 0.02; done; sleep 0.3'
                : 'sleep 0.2'),
          )} },
        },
      },
    }
  `
  const run = async (dir: string, tasks: string[]) => {
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', ...tasks, '--all', '--output-logs=none'], {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const lines = (out + err).split('\n')
    return {
      code,
      said: lines.filter((l) => l.startsWith('vx: ')),
      pinned: lines.filter((l) => l.trim().startsWith('▸')),
      // The footer's task tally: it counted a crashed server a success
      // over a red exit (item 1071).
      tally: lines
        .find((l) => l.endsWith(' total') && /success|failed/.test(l))
        ?.replace(/^\s*tasks\s+/, '')
        .trim(),
    }
  }

  it('a dependency-only server that exits non-zero fails the run and says so', async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; exit 3'),
    )
    expect(await run(root, ['e2e'])).toEqual({
      code: 1,
      // C-69: said when it happens, while the dependant still runs.
      said: [
        'vx: app#srv exited with code 3 while the run went on',
        'vx: app#srv exited with code 3 before the run stopped it',
      ],
      pinned: [],
      tally: '1 failed · 1 success · 2 total',
    })
  }, 30_000)

  // A crash after ready was timed to ready: a server up 1.5 s read `17ms`
  // in the footer's table and `vx last`.
  it("a crashed server's time runs to its crash, not to ready", async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; sleep 1.5; touch gone; exit 3'),
    )
    const proc = track(
      Bun.spawn(
        [process.execPath, BIN, 'run', 'e2e', '--all', '--output-logs=none', '--verbosity', '1'],
        {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
        },
      ),
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(await proc.exited).toBe(1)
    const row = (out + err).split('\n').find((l) => l.startsWith('app#srv '))
    expect(Number(/(\d+)ms$/.exec(row!)?.[1])).toBeGreaterThanOrEqual(1_500)
    const last = Bun.spawn([process.execPath, BIN, 'last', '--format', 'json'], {
      cwd: root,
      stdout: 'pipe',
    })
    const rows = JSON.parse(await new Response(last.stdout).text()).tasks as Array<{
      task: string
      durationMs: number
      startedAt: number
      endedAt: number
      wallclockStartNs: string
      wallclockEndNs: string
    }>
    const srv = rows.find((t) => t.task === 'srv')!
    expect(srv.durationMs).toBeGreaterThanOrEqual(1_500)
    // Its span too: the row's end and the profile's bar stopped at ready.
    expect(srv.endedAt - srv.startedAt).toBeGreaterThanOrEqual(1_500)
    expect(
      Number(BigInt(srv.wallclockEndNs) - BigInt(srv.wallclockStartNs)),
    ).toBeGreaterThanOrEqual(1_500e6)
  }, 30_000)

  // Dead within a few ms of its spawn, the server was not yet reaped when
  // the graph ended: nothing gave Bun a turn, so `exitCode` still read
  // null, the footer said `1 success` with the server `running`, over a
  // red exit (20 of 20 runs). Requested with a dependant that ends only
  // once the server's pid is gone, so the crash has landed before the
  // graph ends: alone, a slow runner's shell had not yet exited when vx
  // read READY, and the footer was right to say it ran (CI, 2026-11-01).
  // The server exits only once its dependant has started: dead at once,
  // the exit could land before vx read READY, and the server failed as
  // never ready with its dependant skipped (CI, 2026-11-04).
  it('a requested server that died before the graph ended fails the footer', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: {
        srv: {
          exec: {
            command: 'echo $$ > pid; echo READY; until [ -f go ]; do sleep 0.02; done; exit 3',
            persistent: { readyWhen: 'READY' },
          },
        },
        e2e: {
          dependsOn: ['srv'],
          exec: { command: 'touch go; while kill -0 $(cat pid) 2>/dev/null; do sleep 0.02; done' },
        },
      } }`,
    )
    const r = await run(root, ['srv', 'e2e'])
    expect([r.code, r.pinned, r.tally]).toEqual([1, [], '1 failed · 1 success · 2 total'])
  }, 30_000)

  // WD-10: its output block closed `running` under the line naming its exit.
  it("a crashed dependency-only server's output block closes failed", async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; echo dying; touch gone; exit 3'),
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'e2e', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          CI: '',
          GITHUB_ACTIONS: '',
          VX_RUN_KILL_GRACE: '200ms',
          NO_COLOR: '1',
        },
      }),
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const closes = (out + err)
      .split('\n')
      .filter((l) => l.startsWith('└─') && l.includes('app#srv'))
      .map((l) => l.replace(/\(\d+(\.\d+)?m?s\)/, '(T)'))
    // The first block is its ready frame (a broad run shows what a server
    // wrote before ready); the one its exit closes says failed.
    expect([code, closes]).toEqual([
      1,
      ['└─ ▸ app#srv ── (T) running', '└─ ▸ app#srv ── (T) failed (exit 3)'],
    ])
  }, 30_000)

  // 2026-11-23: a dependency-only server vx stopped once its dependant
  // ended printed its shutdown output in a block closing `running`
  // (focused flow: the block prints at the graph's end).
  it('a dependency-only server vx stopped closes its output block stopped', async () => {
    await addProject(
      root,
      'app',
      crashing(
        "trap 'echo bye' TERM; echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; while :; do sleep 0.02; done",
        false,
      ),
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'app#e2e'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          CI: '',
          GITHUB_ACTIONS: '',
          // The full grace: its `bye` is read long before the SIGKILL.
          NO_COLOR: '1',
        },
      }),
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const closes = (out + err)
      .split('\n')
      .filter((l) => l.startsWith('└─') && l.includes('app#srv'))
      .map((l) => l.replace(/\(\d+(\.\d+)?m?s\)/, '(T)'))
    expect([code, closes, out.includes('bye')]).toEqual([0, ['└─ ▸ app#srv ── (T) stopped'], true])
  }, 30_000)

  // WD-11: the count of servers it stopped took in one already dead. Each
  // server exits only once its dependant has started, and e2e ends only
  // once vx has reaped both, however loaded the host (2026-11-23).
  it('the server that ends the wait counts only the others still up', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: {
        srv: { exec: { command: 'echo $$ > srv.pid; echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; exit 3', persistent: { readyWhen: 'READY' } } },
        srv2: {
          dependsOn: ['srv'],
          exec: { command: 'echo $$ > srv2.pid; touch go; echo READY; until [ -f go2 ]; do sleep 0.02; done; while [ ! -f gone ]; do sleep 0.02; done; sleep 0.05; touch gone2; exit 4', persistent: { readyWhen: 'READY' } },
        },
        e2e: { dependsOn: ['srv2'], exec: { command: 'touch go2; while [ ! -f gone2 ]; do sleep 0.02; done; while kill -0 $(cat srv.pid) 2>/dev/null || kill -0 $(cat srv2.pid) 2>/dev/null; do sleep 0.02; done; sleep 0.2' } },
      } }`,
    )
    expect((await run(root, ['srv', 'srv2', 'e2e'])).said).toEqual([
      'vx: app#srv exited with code 3 while the run went on',
      'vx: app#srv2 exited with code 4 while the run went on',
      'vx: app#srv exited with code 3',
    ])
  }, 30_000)

  // Item 1102: a signal death printed the signal's name as its code.
  it('a dependency-only server killed by a signal is named by its exit code', async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; kill -TERM $$'),
    )
    expect((await run(root, ['e2e'])).said).toEqual([
      'vx: app#srv exited with code 143 while the run went on',
      'vx: app#srv exited with code 143 before the run stopped it',
    ])
  }, 30_000)

  it('CONTROL: one that exits 0 on its own, and one the run stops, leave the run green', async () => {
    // The stopped server's own exit is the SIGTERM's (143): read after the
    // stop, it would fail every run that used a server.
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; exit 0'),
    )
    const green = { code: 0, said: [], pinned: [], tally: '2 success · 2 total' }
    expect(await run(root, ['e2e'])).toEqual(green)
    await rm(path.join(root, 'packages', 'app', 'gone'), { force: true })
    await addProject(root, 'app', crashing('touch gone; echo READY; exec sleep 30', false))
    expect(await run(root, ['e2e'])).toEqual(green)
  }, 30_000)

  // Fail-fast's kill takes the servers too: each read as a crash (`exited
  // with code 143`, counted failed) and the shell's note blamed "something
  // outside vx".
  it('a server fail-fast stopped is no crash', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: {
        srv: { exec: { command: 'echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } } },
        bad: { dependsOn: ['srv'], exec: { command: 'exit 4' } },
      } }`,
    )
    expect(await run(root, ['srv', 'bad', '--fail-fast'])).toEqual({
      code: 1,
      said: [],
      pinned: [],
      tally: '1 failed · 1 success · 2 total',
    })
  }, 30_000)

  // Item 1061: a Ctrl-C tears the servers down before the graph ends, so
  // each one the stop killed had ended by the time the end of the run asked,
  // and was named as a crash. The dependant holds on in its INT trap, so the
  // server is reaped before that question: the report was 4 in 6 without
  // the hold. The control: a server that died BEFORE the stop is named.
  // A server that writes srv.pid holds the dependant until vx has reaped it
  // (`kill -0` answers for a zombie): `gone` alone raced the Ctrl-C
  // against the reap, and CI signalled first (`said: []`).
  const interrupted = async (
    srv: string,
    tasks = ['e2e'],
    seen?: string,
  ): Promise<{ code: number; said: string[]; tally: string | undefined }> => {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: {
        srv: { exec: { command: ${JSON.stringify(srv)}, persistent: { readyWhen: 'READY' } } },
        e2e: {
          dependsOn: ['srv'],
          exec: { command: "touch go; while [ ! -f gone ]; do sleep 0.02; done; if [ -f srv.pid ]; then while kill -0 $(cat srv.pid) 2>/dev/null; do sleep 0.02; done; fi; trap 'sleep 0.3; exit 1' INT; echo up > e2e.up; while :; do sleep 0.02; done" },
        },
      } }`,
    })
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', ...tasks, '--all', '--output-logs=none'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '400ms' },
      }),
    )
    let said = ''
    const drain = async (s: ReadableStream<Uint8Array>): Promise<void> => {
      const d = new TextDecoder()
      for await (const c of s) said += d.decode(c, { stream: true })
    }
    const text = Promise.all([drain(proc.stdout), drain(proc.stderr)])
    const up = path.join(dir, 'e2e.up')
    const deadline = Date.now() + 10_000
    // `seen`: vx learns of a server's exit on its own turn, which a loaded
    // runner can push past the Ctrl-C (CI 2026-11-25).
    while (
      !(existsSync(up) && readFileSync(up, 'utf8') === 'up\n') ||
      (seen !== undefined && !said.includes(seen))
    ) {
      if (Date.now() > deadline) throw new Error('the dependant never started')
      await Bun.sleep(20)
    }
    proc.kill('SIGINT')
    const code = await proc.exited
    await text
    const lines = said.split('\n')
    return {
      code,
      said: lines.filter((l) => l.startsWith('vx: ')),
      tally: lines
        .find((l) => / \d+ total( ·|$)/.test(l) && /success|failed/.test(l))
        ?.replace(/^\s*tasks\s+/, '')
        .trim(),
    }
  }

  it('a Ctrl-C does not name the servers it stopped as crashed', async () => {
    expect(await interrupted('touch gone; echo READY; exec sleep 30')).toEqual({
      code: 130,
      said: [],
      tally: '1 success · 1 aborted · 2 total',
    })
  }, 30_000)

  it('CONTROL: a server that died before the Ctrl-C is still named', async () => {
    expect(
      await interrupted(
        'echo $$ > srv.pid; echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; sleep 0.3; exit 3',
        ['e2e'],
        'while the run went on',
      ),
    ).toEqual({
      code: 130,
      said: [
        'vx: app#srv exited with code 3 while the run went on',
        'vx: app#srv exited with code 3 before the run stopped it',
      ],
      tally: '1 failed · 1 aborted · 2 total',
    })
  }, 30_000)

  it('a requested server that died while its dependant ran is not pinned as running', async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; exit 3'),
    )
    expect(await run(root, ['srv', 'e2e'])).toEqual({
      code: 1,
      said: [
        'vx: app#srv exited with code 3 while the run went on',
        'vx: app#srv exited with code 3',
      ],
      pinned: [],
      tally: '1 failed · 1 success · 2 total',
    })
  }, 30_000)

  // A server dead after ready said only "exited with code 127": the shell's
  // verdict went to one that died before it, so `persistent: {}` (ready at
  // spawn) never had it.
  const verdicts = async (tasks: string[]) => {
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', ...tasks, '--all', '--output-logs=none'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const lines = (out + err).split('\n')
    return { code, said: lines.filter((l) => l.startsWith('vx: ') || l.startsWith('[vx] exit')) }
  }

  it('a server not found after ready is told the shell verdict', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { dev: { exec: { command: 'vitee --port 3', persistent: {} } } } }`,
    )
    const r = await verdicts(['dev'])
    expect(r.code).toBe(1)
    expect(r.said[0]).toBe('vx: app#dev exited with code 127')
    expect(r.said[1]).toStartWith(
      `[vx] exit 127 is the shell's "command not found": vitee is not on this task's PATH — vx puts `,
    )
    expect(r.said).toHaveLength(2)
  }, 30_000)

  // A server's last words before it dies are its crash message: the exit
  // line went out and the run returned while the pipe still held them, and
  // the user read "exited with code 1" with no reason (4 of 5 runs).
  it('a requested server that dies after ready has its last output shown first', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { dev: { exec: { command: 'echo READY; sleep 0.2; echo boom-last-words >&2; exit 1', persistent: { readyWhen: 'READY' } } } } }`,
    )
    // Lost in 4 of 5 runs: three in a row all keep it.
    for (let i = 0; i < 3; i++) {
      const proc = track(
        Bun.spawn([process.execPath, BIN, 'run', 'dev', '--all'], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
        }),
      )
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      const lines = (out + err).split('\n')
      expect({
        code,
        said: lines.filter((l) => l.startsWith('vx: ')),
        last: lines.filter((l) => l.endsWith('boom-last-words')).length,
      }).toEqual({ code: 1, said: ['vx: app#dev exited with code 1'], last: 1 })
    }
  }, 30_000)

  // CI's default view: what a kept server wrote after the summary went to a
  // tail nothing printed when it died, and the log said only its exit code
  // (cli.md: errors-only shows it "with what it wrote since").
  it('errors-only shows what a kept server wrote before it died', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { dev: { exec: { command: 'echo READY; sleep 0.2; echo boom-last-words >&2; exit 1', persistent: { readyWhen: 'READY' } } } } }`,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', '--all', '--output-logs=errors-only'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms', NO_COLOR: '1' },
      }),
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const lines = (out + err).split('\n')
    expect({
      code,
      said: lines.filter((l) => l.startsWith('vx: ')),
      last: lines.filter((l) => l.endsWith('boom-last-words')).length,
      close: lines
        .filter((l) => l.startsWith('└─') && l.includes('app#dev'))
        .map((l) => l.replace(/\(\d+(\.\d+)?m?s\)/, '(T)')),
    }).toEqual({
      code: 1,
      said: ['vx: app#dev exited with code 1'],
      last: 1,
      close: ['└─ ▸ app#dev ── (T) failed (exit 1)'],
    })
  }, 30_000)

  it('a dependency-only server that crashes after ready is told the verdict once', async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; kill -SEGV $$'),
    )
    expect(await verdicts(['e2e'])).toEqual({
      code: 1,
      said: [
        'vx: app#srv exited with code 139 while the run went on',
        '[vx] exit 139 is how the shell reports a death by SIGSEGV (11): the program crashed in native code (a native module, or the runtime itself) — re-run the command by hand to reproduce',
        'vx: app#srv exited with code 139 before the run stopped it',
      ],
    })
  }, 30_000)

  // C-46: a kept server that ended cleanly before the end is no crash.
  it('a requested server that exited 0 while its dependant ran leaves the run green', async () => {
    await addProject(
      root,
      'app',
      crashing('echo READY; until [ -f go ]; do sleep 0.02; done; touch gone; exit 0'),
    )
    expect(await run(root, ['srv', 'e2e'])).toEqual({
      code: 0,
      said: ['vx: app#srv exited with code 0'],
      pinned: [],
      tally: '2 success · 2 total',
    })
  }, 30_000)

  // C-46: a KEPT server the Ctrl-C stopped is not failed by its own exit
  // either; the rows above ask only of a dependency-only one.
  it('a Ctrl-C does not fail the requested server it stopped', async () => {
    expect(await interrupted('touch gone; echo READY; exec sleep 30', ['srv', 'e2e'])).toEqual({
      code: 130,
      said: [],
      tally: '1 success · 1 aborted · 2 total',
    })
  }, 30_000)
})

describe('a persistent task keeps an open stdin', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-keepalive-stdin-' })
  })
  afterEach(async () => {
    // A vx this file SIGKILLs leaves its run lock in the temp dir, keyed by the root.
    await rm(runLockPath(root), { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  })

  it('a server that exits on stdin EOF stays up while vx runs', async () => {
    // esbuild --watch (Vite's case in turborepo#8915) exits 0 when its
    // stdin ends. Spawned with `stdin: 'ignore'`, it became ready and
    // exited at once, and `vx run dev` ended green. `cat` is that server.
    // The marker is spelled apart in the command: a CI frame echoes it.
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            dev: {
              exec: {
                command: "echo $$ > pid.txt; echo READY; cat; printf 'STDIN-%s\\n' ENDED",
                persistent: { readyWhen: 'READY' },
              },
            },
          },
        }
      `,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    const out = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    // Under 'ignore' the shell saw EOF and vx exited within 50 ms of this.
    const early = await Promise.race([proc.exited, Bun.sleep(500).then(() => 'running' as const)])
    expect(early).toBe('running')
    expect(isAlive(pid)).toBe(true)
    process.kill(proc.pid, 'SIGTERM')
    expect(await proc.exited).toBe(143)
    expect((await out).join('')).not.toContain('STDIN-ENDED')
  }, 30_000)

  // The write end was closed once the server's OUTPUT ended, not the
  // server: one that sends its output to a log (`exec >log 2>&1`, a
  // daemon closing 1 and 2) saw stdin EOF at once and exited.
  it('a server that sends its output elsewhere keeps its stdin', async () => {
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            dev: {
              exec: {
                command: "echo $$ > pid.txt; exec >server.log 2>&1; cat; printf 'STDIN-%s\\n' ENDED > ended.txt",
                persistent: {},
              },
            },
          },
        }
      `,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_KILL_GRACE: '200ms' },
      }),
    )
    const out = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    const early = await Promise.race([proc.exited, Bun.sleep(500).then(() => 'running' as const)])
    expect(early).toBe('running')
    expect(isAlive(pid)).toBe(true)
    expect(await Bun.file(path.join(dir, 'ended.txt')).exists()).toBe(false)
    process.kill(proc.pid, 'SIGTERM')
    expect(await proc.exited).toBe(143)
    await out
  }, 30_000)

  it('the stdin ends when vx is SIGKILLed, so a server that watches it goes too', async () => {
    // A `kill -9` of vx runs no teardown, and a persistent task survives
    // it (kill-tree.md, the known limit). The one exception is this pipe:
    // vx holds its write end, the kernel closes it with vx, and a server
    // that exits on stdin EOF — esbuild --watch — goes too. `exec cat` is
    // that server, and its pid is the task's.
    const dir = await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            dev: {
              exec: {
                command: 'echo $$ > pid.txt; echo READY; exec cat',
                persistent: { readyWhen: 'READY' },
              },
            },
          },
        }
      `,
    )
    const proc = track(
      Bun.spawn([process.execPath, BIN, 'run', 'dev', '--all'], {
        cwd: root,
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    )
    const pid = await waitForPid(path.join(dir, 'pid.txt'), 10_000)
    expect(isAlive(pid)).toBe(true)
    process.kill(proc.pid, 'SIGKILL')
    expect(await proc.exited).toBe(137)
    expect(await waitForDead(pid, 2_000)).toBe(true)
  }, 30_000)
})
