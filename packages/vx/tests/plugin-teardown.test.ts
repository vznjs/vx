// The end-of-run plugin lifecycle, and what a broken plugin is TOLD about.
//
// `teardownPlugins` owns each plugin's last chance to release what it holds,
// so what it does when that chance is missed is the whole contract.
//
// The rule these pin: a dropped result must be REPORTED. `settleWithin`'s own
// docstring says it returns false "when the deadline won — the caller decides
// whether a lost result is worth reporting", and the telemetry host warns
// "buffered records lost" for a flush that never settles. A silent drop here
// would make two siblings disagree about the same failure.
//
// Several tests are deliberate CONTROLS that must pass both before and after
// any change to the reporting: the bound must stay real, telemetry must flush
// before any teardown, and a healthy plugin must never be penalised for a
// broken neighbour.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { gitInitCommit } from './helpers/workspace.js'
import { teardownPlugins } from '../src/orchestrator/plugin-host.js'
import { runLockPath } from '../src/orchestrator/run-lock.js'
import { type Logger } from '../src/index.js'
import { lock, planRun, run } from './helpers/orchestrator.js'
import { planRun as planFromLock, run as runFromLock } from '../src/orchestrator/index.js'
import { createEventBus } from '../src/report/index.js'
import { pluginSource, testPlugin } from './helpers/plugin.js'

/** Short enough that a hung plugin does not hold the suite for 3s. */
const BOUND_MS = 120

let prevBound: string | undefined

beforeEach(() => {
  prevBound = process.env['VX_RUN_PLUGIN_TIMEOUT']
  process.env['VX_RUN_PLUGIN_TIMEOUT'] = `${BOUND_MS}ms`
})

afterEach(() => {
  if (prevBound === undefined) delete process.env['VX_RUN_PLUGIN_TIMEOUT']
  else process.env['VX_RUN_PLUGIN_TIMEOUT'] = prevBound
})

const never = (): Promise<void> => new Promise<void>(() => {})

// Main 7bdbf01: turboCache() revoked its token in its teardown, and the
// schedule's timings, put in a later plugin's teardown, were refused.
it('tears a plugin that supplies a remote cache down after every other', async () => {
  const order: string[] = []
  const plugin = (name: string, cache: boolean) =>
    testPlugin(name, {
      ...(cache ? { cache: () => undefined } : {}),
      teardown: () => void order.push(name),
    })
  await teardownPlugins(
    [plugin('org/remote', true), plugin('org/a', false), plugin('org/b', false)],
    () => {},
  )
  expect(order).toEqual(['org/a', 'org/b', 'org/remote'])
})

describe('teardownPlugins — a dropped result is reported', () => {
  it('a teardown that never settles is named, not silently dropped', async () => {
    const warnings: string[] = []
    await teardownPlugins([testPlugin('org/hung-teardown', { teardown: never })], (m) =>
      warnings.push(m),
    )
    expect(warnings.join('\n')).toContain('org/hung-teardown')
    expect(warnings.join('\n')).toMatch(/timed out/i)
  })

  it('a teardown that rejects is reported (and always was)', async () => {
    const warnings: string[] = []
    await teardownPlugins(
      [
        testPlugin('org/bad-teardown', {
          teardown: () => {
            throw new Error('teardown boom')
          },
        }),
      ],
      (m) => warnings.push(m),
    )
    expect(warnings.join('\n')).toContain('org/bad-teardown')
    expect(warnings.join('\n')).toContain('teardown boom')
  })

  // CONTROL. The bound must stay REAL. Reporting a timeout is worthless if the
  // call that timed out still holds the run's exit: bin.ts is
  // `process.exit(await run(...))`, so an unbounded await drains the event loop
  // with no exit code pending and a failed run reports green.
  // The teardown never settles: an unbounded await is the test's timeout.
  it('the bound is real — a hung teardown returns, it does not hold the run', async () => {
    await teardownPlugins([testPlugin('org/hung', { teardown: never })], () => {})
  })

  // CONTROL: a broken neighbour must not cost a healthy plugin its teardown.
  it('a hung plugin does not stop the next plugin from tearing down', async () => {
    let healthyTornDown = false
    await teardownPlugins(
      [
        testPlugin('org/hung', { teardown: never }),
        testPlugin('org/healthy', { teardown: () => void (healthyTornDown = true) }),
      ],
      () => {},
    )
    expect(healthyTornDown).toBe(true)
  })

  it("the bound is PER PLUGIN: a hung neighbour does not spend a slow one's budget", async () => {
    // The row above proves the next plugin is still ASKED. This one proves
    // it is still given the whole deadline: the bound is read inside the
    // loop, so the worst case is plugins × bound (the docstring's
    // 3.0/6.0/9.0s), deliberately, rather than one budget the first hung
    // plugin drains. Sharing it would report a plugin that tore down
    // perfectly well as having timed out — a warning about the wrong
    // plugin, which is worse than no warning.
    const warnings: string[] = []
    await teardownPlugins(
      [
        testPlugin('org/hung', { teardown: never }),
        // Comfortably inside its own bound (120 ms) and far outside what a
        // shared budget would leave after the hung plugin drained it.
        testPlugin('org/slow', { teardown: () => Bun.sleep(20) }),
      ],
      (m) => warnings.push(m),
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('org/hung')
  })

  // CONTROL: the common shape — plugins that declare no teardown.
  it('plugins with no teardown are skipped silently', async () => {
    const warnings: string[] = []
    await teardownPlugins([{ name: 'org/plain' }], (m) => warnings.push(m))
    expect(warnings).toEqual([])
  })

  it('a teardown that throws is told by its message, and the next plugin, sync and returning nothing, still tears down in silence', async () => {
    const warnings: string[] = []
    let after = false
    await teardownPlugins(
      [
        testPlugin('org/bad', {
          teardown: () => {
            throw new Error('boom')
          },
        }),
        testPlugin('org/sync', { teardown: () => void (after = true) }),
      ],
      (m) => warnings.push(m),
    )
    expect({ after, warnings }).toEqual({
      after: true,
      warnings: ["[vx] plugin 'org/bad' failed in teardown: boom; the run's verdict stands"],
    })
  })
})

it('a teardown that returns a value is told, and the run goes on', async () => {
  // Core reads nothing a teardown returns: a disposer it returned was never
  // called, and no word of it.
  const warnings: string[] = []
  await teardownPlugins(
    [
      testPlugin('org/ret', { teardown: (() => () => {}) as never }),
      testPlugin('org/async', { teardown: (async () => true) as never }),
      // CONTROL: nothing returned.
      testPlugin('org/fine', { teardown: async () => {} }),
    ],
    (m) => warnings.push(m),
  )
  expect(warnings).toEqual([
    "[vx] plugin 'org/ret' failed in teardown: returned a function, which core ignores; the run's verdict stands",
    "[vx] plugin 'org/async' failed in teardown: returned a boolean, which core ignores; the run's verdict stands",
  ])
})

describe('the lifecycle is reached on a run that FAILED', () => {
  let root: string

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'vx-plugin-teardown-'))
    await Bun.write(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['a'] }),
    )
    await Bun.write(path.join(root, 'a/package.json'), JSON.stringify({ name: 'a' }))
    await Bun.write(
      path.join(root, 'a/vx.config.mjs'),
      `export default { tasks: { boom: { exec: { command: 'exit 7' } } } }`,
    )
    gitInitCommit(root, 'i')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // A failed run is precisely the one whose records you most want shipped, so
  // "flush only happens when everything went well" would be the worst possible
  // shape. It does not — pinned here so it stays that way.
  it('a failing task still flushes sinks and tears plugins down', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/probe',
            `{ telemetry() { return { onRecord(){}, async flush() { globalThis.__vxLifecycle.push('flush') } } },
         teardown() { globalThis.__vxLifecycle.push('teardown') },
       }`,
          ),
        ],
        `globalThis.__vxLifecycle = []
`,
      ),
    )
    const silent = {
      runStart: () => undefined,
      taskStart: () => undefined,
      taskStdout: () => undefined,
      taskStderr: () => undefined,
      taskComplete: () => undefined,
      runStatus: () => undefined,
      runEnd: () => undefined,
      status: () => undefined,
    }
    const summary = await run({
      cwd: root,
      projects: ['a'],
      tasks: ['boom'],
      log: silent,
      handleSignals: false,
    })
    expect(summary.ok).toBe(false)
    const seen = (globalThis as unknown as { __vxLifecycle: string[] }).__vxLifecycle
    expect(seen).toEqual(['flush', 'teardown'])
  })

  // Nothing prints below the footer (2026-10-06): a teardown's
  // warning lands above it, so the footer's result line is the last word.
  it("a teardown's warning prints above the footer", async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([pluginSource('org/bad', `{ teardown() { throw new Error('boom') } }`)]),
    )
    const lines: string[] = []
    const log = {
      runStart: () => undefined,
      taskStart: () => undefined,
      taskStdout: () => undefined,
      taskStderr: () => undefined,
      taskComplete: () => undefined,
      runStatus: () => undefined,
      runEnd: () => undefined,
      status: (line: string) => void lines.push(line),
    }
    await run({ cwd: root, projects: ['a'], tasks: ['boom'], log, handleSignals: false })
    const warned = lines.indexOf(
      "[vx] plugin 'org/bad' failed in teardown: boom; the run's verdict stands",
    )
    const result = lines.findIndex((l) => l.startsWith('  time '))
    expect({ warned: warned >= 0, last: result === lines.length - 1 }).toEqual({
      warned: true,
      last: true,
    })
    expect(warned).toBeLessThan(result)
  })
})

// A signal exit is `process.exit`, which runs no `finally`: a Ctrl-C skipped
// every sink's flush and every plugin's teardown, which plugin.md promises
// at the end of every run (item 849). The CLI in a child, since the exit is
// the subject.
describe('the lifecycle is reached on a run a signal stops', () => {
  const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
  let root: string

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'vx-plugin-signal-'))
    await Bun.write(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['a'] }),
    )
    await Bun.write(path.join(root, 'a/package.json'), JSON.stringify({ name: 'a' }))
    await Bun.write(
      path.join(root, 'a/vx.config.mjs'),
      `export default { tasks: { slow: { exec: { command: 'echo up > up.txt; sleep 30' } } } }`,
    )
    gitInitCommit(root, 'i')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** Each step appends its name to `lifecycle.txt`; `teardown` is the plugin's body. */
  const workspace = (teardown: string): Promise<number> => {
    const log = JSON.stringify(path.join(root, 'lifecycle.txt'))
    return Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/probe',
            `{ telemetry() { return { onRecord(){}, async flush() { appendFileSync(${log}, 'flush\\n') } } },
               ${teardown},
             }`,
          ),
        ],
        `import { appendFileSync } from 'node:fs'
`,
      ),
    )
  }

  // The suite's own 120 ms bound would end a hung teardown before any
  // second signal could: past the test's timeout here, so the second
  // signal is the only thing that ends it.
  const started = async (): Promise<ReturnType<typeof Bun.spawn>> => {
    const proc = Bun.spawn([process.execPath, BIN, 'run', 'slow', '--all'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, VX_RUN_KILL_GRACE: '200ms', VX_RUN_PLUGIN_TIMEOUT: '600000ms' },
    })
    const up = path.join(root, 'a', 'up.txt')
    const deadline = Date.now() + 10_000
    while (!(await Bun.file(up).exists()) && Date.now() < deadline) await Bun.sleep(20)
    return proc
  }
  const lifecycle = async (): Promise<string[]> => {
    const f = Bun.file(path.join(root, 'lifecycle.txt'))
    return (await f.exists()) ? (await f.text()).trim().split('\n') : []
  }

  it('SIGINT flushes the sinks and tears the plugins down before vx exits 130', async () => {
    await workspace(
      `teardown() { appendFileSync(${JSON.stringify(path.join(root, 'lifecycle.txt'))}, 'teardown\\n') }`,
    )
    const proc = await started()
    expect(await lifecycle()).toEqual([])
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
    expect(await lifecycle()).toEqual(['flush', 'teardown'])
  }, 30_000)

  it('a second signal exits without waiting for a teardown that hangs', async () => {
    await workspace(
      `teardown() { appendFileSync(${JSON.stringify(path.join(root, 'lifecycle.txt'))}, 'teardown\\n'); return new Promise(() => {}) }`,
    )
    const proc = await started()
    proc.kill('SIGINT')
    const deadline = Date.now() + 10_000
    while (!(await lifecycle()).includes('teardown') && Date.now() < deadline) await Bun.sleep(20)
    // Past the window a relayed copy of the first may come in (signal-relay.ts).
    await Bun.sleep(100)
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
    expect(await lifecycle()).toEqual(['flush', 'teardown'])
  }, 30_000)

  // The handlers went on with the run's stop, after every plugin's setup:
  // a signal between the run lock and there (a slow setup made it seconds)
  // killed vx by the default action, with no teardown and its lock entry
  // left in the temp dir. The setup waits on a file the test writes once
  // the signal is sent, never a clock.
  it('a signal during a plugin setup tears it down, leaves no lock, and exits 130', async () => {
    const file = (name: string): string => JSON.stringify(path.join(root, name))
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/probe',
            `{ async setup() {
                 appendFileSync(${file('lifecycle.txt')}, 'setup\\n')
                 while (!existsSync(${file('go')})) await new Promise((r) => setTimeout(r, 10))
               },
               teardown() { appendFileSync(${file('lifecycle.txt')}, 'teardown\\n') },
             }`,
          ),
        ],
        `import { appendFileSync, existsSync } from 'node:fs'
`,
      ),
    )
    const tmp = mkdtempSync(path.join(tmpdir(), 'vx-sig-tmp-'))
    try {
      const proc = Bun.spawn([process.execPath, BIN, 'run', 'slow', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, TMPDIR: tmp, VX_RUN_KILL_GRACE: '200ms' },
      })
      const deadline = Date.now() + 10_000
      while (!(await lifecycle()).includes('setup') && Date.now() < deadline) await Bun.sleep(20)
      expect(await lifecycle()).toEqual(['setup'])
      proc.kill('SIGINT')
      await Bun.write(path.join(root, 'go'), '')
      expect(await proc.exited).toBe(130)
      const uid = process.getuid?.()
      const lockRoot = uid === undefined ? tmp : path.join(tmp, `vx-runs-${uid}`)
      expect({
        lifecycle: await lifecycle(),
        // `<lock>-files` is holdLockFiles' SQLite file: it stays, as a lock file must.
        left: readdirSync(lockRoot).filter(
          (n) => n.startsWith('vx-run-') && !/-files(-journal)?$/.test(n),
        ),
      }).toEqual({ lifecycle: ['setup', 'teardown'], left: [] })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  // A setup, executor factory or schedule hook that never settles held the run: the
  // first signal was noted and waited on the hang, and the second (a CI's
  // KILL after its TERM) ended vx with no plugin torn down. The timer
  // keeps the loop alive, as a hung socket does.
  for (const [hook, body, signal, code] of [
    ['a setup', 'async setup()', 'SIGTERM', 143],
    ['an executor factory', 'executor()', 'SIGINT', 130],
    ['a schedule hook', 'schedule()', 'SIGINT', 130],
    ['a key hook', 'key()', 'SIGINT', 130],
    ['a cache factory', 'cache()', 'SIGTERM', 143],
  ] as const) {
    it(`one ${signal} during ${hook} that hangs tears every plugin down and exits ${code}`, async () => {
      const file = (name: string): string => JSON.stringify(path.join(root, name))
      const note = (line: string): string =>
        `appendFileSync(${file('lifecycle.txt')}, '${line}\\n')`
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        localWorkspaceSource(
          [
            pluginSource('org/first', `{ setup() {}, teardown() { ${note('first teardown')} } }`),
            pluginSource(
              'org/hang',
              `{ ${body} { ${note('hang')}; return new Promise(() => { setInterval(() => {}, 1000) }) },
                 teardown() { ${note('hang teardown')} },
               }`,
            ),
          ],
          `import { appendFileSync } from 'node:fs'
`,
        ),
      )
      const proc = Bun.spawn([process.execPath, BIN, 'run', 'slow', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, VX_RUN_PLUGIN_TIMEOUT: '10000ms' },
      })
      const deadline = Date.now() + 10_000
      while (!(await lifecycle()).includes('hang') && Date.now() < deadline) await Bun.sleep(20)
      proc.kill(signal)
      const exited = await Promise.race([proc.exited, Bun.sleep(10_000).then(() => 'hung')])
      if (exited === 'hung') proc.kill('SIGKILL')
      expect([exited, await lifecycle()]).toEqual([
        code,
        ['hang', 'first teardown', 'hang teardown'],
      ])
    }, 30_000)
  }

  // A run that leaves before its stop takes over (here a setup that
  // throws) still owes the signal its exit: it left with the refusal's 1.
  // The setup throws once its own listener heard the signal, which vx's,
  // added at the lock, heard first.
  it('a signal heard before a setup throws still exits 130', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/probe',
            `{ async setup() {
               let heard = false
               process.once('SIGINT', () => { heard = true })
               writeFileSync(${JSON.stringify(path.join(root, 'lifecycle.txt'))}, 'setup\\n')
               while (!heard) await new Promise((r) => setTimeout(r, 10))
               throw new Error('refused')
             },
           }`,
          ),
        ],
        `import { writeFileSync } from 'node:fs'
`,
      ),
    )
    const proc = Bun.spawn([process.execPath, BIN, 'run', 'slow', '--all'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const deadline = Date.now() + 10_000
    while (!(await lifecycle()).includes('setup') && Date.now() < deadline) await Bun.sleep(20)
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
  }, 30_000)

  // A signal ends the wait for another run's lock holding no lock, and the
  // run then leaves: going on would open the store (and set the plugins
  // up) beside a `vx cache clean` that holds the lock to delete it.
  it('a signal while waiting for the run lock leaves before any plugin setup', async () => {
    const marker = JSON.stringify(path.join(root, 'lifecycle.txt'))
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [pluginSource('org/probe', `{ setup() { appendFileSync(${marker}, 'setup\\n') } }`)],
        `import { appendFileSync } from 'node:fs'
`,
      ),
    )
    const tmp = mkdtempSync(path.join(tmpdir(), 'vx-sig-tmp-'))
    const holder = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      const uid = process.getuid?.()
      const lockRoot = uid === undefined ? tmp : path.join(tmp, `vx-runs-${uid}`)
      mkdirSync(lockRoot, { mode: 0o700, recursive: true })
      const lockDir = runLockPath(root, lockRoot)
      mkdirSync(lockDir)
      writeFileSync(path.join(lockDir, `h-${holder.pid}-x-1`), '')
      const proc = Bun.spawn([process.execPath, BIN, 'run', 'slow', '--all'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, TMPDIR: tmp },
      })
      // The wait says so after a second, a status line on stdout: the run
      // is in it. Read to the end, so no write of vx's meets a closed pipe.
      const { promise: waiting, resolve } = Promise.withResolvers<void>()
      void new Response(proc.stderr).text()
      void (async () => {
        let out = ''
        const decoder = new TextDecoder()
        for await (const chunk of proc.stdout) {
          out += decoder.decode(chunk)
          if (out.includes('waiting for another vx run')) resolve()
        }
        resolve()
      })()
      await waiting
      proc.kill('SIGINT')
      expect([await proc.exited, await lifecycle()]).toEqual([130, []])
    } finally {
      holder.kill()
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)
})

// `RunOptions.bus` is the surface seam: an embedder's bus outlives the run
// it is handed to. Everything run() subscribes on it — the terminal
// renderer, a plugin's setup subscription, the telemetry source — must
// leave with the run, or the next run on the same bus reports every event
// once per run so far. The finally-path disposers are that contract's
// second half; item 635 swept them.
describe('an injected bus outlives the run: what a run subscribed leaves with it', () => {
  let root: string
  const silent: Logger = {
    runStart: () => undefined,
    taskStart: () => undefined,
    taskStdout: () => undefined,
    taskStderr: () => undefined,
    taskComplete: () => undefined,
    runEnd: () => undefined,
    status: () => undefined,
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'vx-plugin-bus-'))
    await Bun.write(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['a'] }),
    )
    await Bun.write(path.join(root, 'a/package.json'), JSON.stringify({ name: 'a' }))
    await Bun.write(
      path.join(root, 'a/vx.config.mjs'),
      `export default { tasks: { hello: { exec: { command: 'echo hello' } } } }`,
    )
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/counting',
            `{ setup(ctx) { ctx.bus.subscribe(() => { globalThis.__vxBusSeen.plugin++ }) },
         telemetry() { return { onRecord() { globalThis.__vxBusSeen.telemetry++ }, async flush() {} } },
       }`,
          ),
        ],
        `globalThis.__vxBusSeen = { plugin: 0, telemetry: 0 }
`,
      ),
    )
    gitInitCommit(root, 'i')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const seen = (): { plugin: number; telemetry: number } =>
    (globalThis as unknown as { __vxBusSeen: { plugin: number; telemetry: number } }).__vxBusSeen

  it("a plugin's setup subscription and its telemetry sink hear one run each", async () => {
    const bus = createEventBus()
    const opts = {
      cwd: root,
      projects: ['a'],
      tasks: ['hello'],
      log: silent,
      handleSignals: false,
      bus,
    }
    expect((await run(opts)).ok).toBe(true)
    const first = { ...seen() }
    expect(first.plugin).toBeGreaterThan(0)
    expect(first.telemetry).toBeGreaterThan(0)

    seen().plugin = 0
    seen().telemetry = 0
    expect((await run(opts)).ok).toBe(true)
    // A subscription the first run left behind would hear this run too,
    // and the counts would read double.
    expect(seen()).toEqual(first)
  })

  it('the terminal renderer hears one run', async () => {
    const bus = createEventBus()
    let completes = 0
    const counting: Logger = {
      ...silent,
      taskComplete: () => {
        completes++
      },
    }
    const opts = {
      cwd: root,
      projects: ['a'],
      tasks: ['hello'],
      log: counting,
      handleSignals: false,
      bus,
    }
    expect((await run(opts)).ok).toBe(true)
    expect(completes).toBe(1)
    expect((await run(opts)).ok).toBe(true)
    expect(completes).toBe(2)
  })
})

// Item 1021: teardown ran on the normal end alone. A refused setup, a
// factory or `accepts` that threw, an unresolved name and a plan each left
// every plugin's capabilities opened and never released: once per cycle
// under `vx watch`.
describe('the lifecycle is reached on a run that never started', () => {
  let root: string
  const quiet = {
    runStart: () => undefined,
    taskStart: () => undefined,
    taskStdout: () => undefined,
    taskStderr: () => undefined,
    taskComplete: () => undefined,
    runStatus: () => undefined,
    runEnd: () => undefined,
    status: () => undefined,
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'vx-plugin-abort-'))
    await Bun.write(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['a'] }),
    )
    await Bun.write(path.join(root, 'a/package.json'), JSON.stringify({ name: 'a' }))
    await Bun.write(
      path.join(root, 'a/vx.config.mjs'),
      `export default { tasks: { t: { exec: { command: 'true' } } } }`,
    )
    gitInitCommit(root, 'i')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** Plugin `org/a` logs its setup and teardown; `org/b` gets `bHooks` and a teardown. */
  const withPlugins = async (bHooks: string): Promise<void> => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(
        [
          pluginSource(
            'org/a',
            `{ setup() { globalThis.__vxAbort.push('a-setup') },
               teardown() { globalThis.__vxAbort.push('a-teardown') } }`,
          ),
          pluginSource(
            'org/b',
            `{ ${bHooks} teardown() { globalThis.__vxAbort.push('b-teardown') } }`,
          ),
        ],
        `globalThis.__vxAbort = []
`,
      ),
    )
  }
  const seen = (): string[] => (globalThis as unknown as { __vxAbort: string[] }).__vxAbort
  const settle = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => 'resolved',
      (e: Error) => e.message,
    )
  const runT = (tasks = ['t']) =>
    run({ cwd: root, projects: ['a'], tasks, log: quiet, handleSignals: false })

  it('a setup that throws tears down every other plugin, not the one that threw', async () => {
    await withPlugins(`setup() { throw new Error('b boom') },`)
    expect(await settle(runT())).toBe("plugin 'org/b' failed in setup: b boom")
    expect(seen()).toEqual(['a-setup', 'a-teardown'])
  })

  it('an executor factory that throws tears every plugin down', async () => {
    await withPlugins(`executor() { throw new Error('factory boom') },`)
    expect(await settle(runT())).toContain('factory boom')
    expect(seen()).toEqual(['a-setup', 'a-teardown', 'b-teardown'])
  })

  // C-4: the cache factory runs inside prepareRun, before the span that
  // tears down on a throw, and its catch closed the local cache alone: a
  // client another plugin's factory had opened leaked, once per cycle
  // under `vx watch`.
  for (const [what, hook] of [
    ['throws', `cache() { throw new Error('cache boom') },`],
    ['returns something off-contract', `cache() { return 'not a layer' },`],
  ] as const) {
    it(`a cache factory that ${what} tears every plugin down`, async () => {
      await withPlugins(hook)
      expect(await settle(runT())).toContain("plugin 'org/b'")
      expect(seen()).toEqual(['a-teardown', 'b-teardown'])
    })
  }

  it('an executor whose accepts() throws tears every plugin down', async () => {
    await withPlugins(
      `executor() { return { name: 'x', accepts() { throw new Error('accepts boom') }, execute() {} } },`,
    )
    expect(await settle(runT())).toBe(
      "plugin 'org/b' (executor 'x') failed in accepts for a#t: accepts boom",
    )
    expect(seen()).toEqual(['a-setup', 'a-teardown', 'b-teardown'])
  })

  it('an executor whose demand() throws is named once, and the run goes on (item 1022)', async () => {
    await withPlugins(
      `executor() { return { name: 'x', execute: async () => ({ exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }),
         distribution: { demand() { globalThis.__vxAbort.push('demand'); throw new Error('demand boom') } } } },`,
    )
    const lines: string[] = []
    const summary = await run({
      cwd: root,
      projects: ['a'],
      tasks: ['t'],
      log: { ...quiet, status: (m: string) => void lines.push(m) },
      handleSignals: false,
    })
    expect({
      ok: summary.ok,
      said: lines.filter((l) => l.includes('demand')),
      seen: seen(),
    }).toEqual({
      ok: true,
      said: [
        "[vx] plugin 'org/b' (executor 'x') failed in demand: demand boom; not asked again this run",
      ],
      seen: ['a-setup', 'demand', 'a-teardown', 'b-teardown'],
    })
  })

  it('a task no project declares tears every plugin down', async () => {
    await withPlugins('')
    expect((await runT(['nope'])).ok).toBe(false)
    expect(seen()).toEqual(['a-teardown', 'b-teardown'])
  })

  it('a run refused as nested in its own workspace tears every plugin down', async () => {
    await withPlugins('')
    const prev = process.env['VX_RUN_WORKSPACE']
    process.env['VX_RUN_WORKSPACE'] = root
    try {
      expect(await settle(runT())).toContain('inside its own workspace')
    } finally {
      if (prev === undefined) delete process.env['VX_RUN_WORKSPACE']
      else process.env['VX_RUN_WORKSPACE'] = prev
    }
    expect(seen()).toEqual(['a-teardown', 'b-teardown'])
  })

  it('a stage that throws inside prepareRun tears every plugin down (item 1029)', async () => {
    // The factories ran and the cache was open; the throw left both.
    // `vx lock` runs the graph stage too, so the lock is written before
    // the stage throws, and the run and plan read it as is.
    await withPlugins('')
    await lock(root)
    await withPlugins(`graph() { throw new Error('graph boom') },`)
    const close = Cache.prototype.close
    const closes = spyOn(Cache.prototype, 'close').mockImplementation(function (this: Cache) {
      ;(globalThis as unknown as { __vxAbort: string[] }).__vxAbort.push('close')
      close.call(this)
    })
    try {
      expect(
        await settle(
          runFromLock({
            cwd: root,
            projects: ['a'],
            tasks: ['t'],
            log: quiet,
            handleSignals: false,
          }),
        ),
      ).toContain('graph boom')
      expect(
        await settle(planFromLock({ cwd: root, projects: ['a'], tasks: ['t'], log: quiet })),
      ).toContain('graph boom')
    } finally {
      closes.mockRestore()
    }
    expect(seen()).toEqual([
      'a-teardown',
      'b-teardown',
      'close',
      'a-teardown',
      'b-teardown',
      'close',
    ])
  })

  // `run()` and `planRun()` read the setting variables once prepareRun
  // has run the factories: an embedder's bad value threw past every
  // teardown and the cache close (the CLI refuses it before any run).
  for (const [name, value, plans] of [
    ['VX_RUN_CONCURRENCY', 'many', true],
    ['VX_INPUTS_STABILITY_STRATEGY', 'sometimes', false],
  ] as const) {
    it(`a refused ${name} tears every plugin down and closes the cache`, async () => {
      await withPlugins('')
      await lock(root)
      const prev = process.env[name]
      process.env[name] = value
      const close = Cache.prototype.close
      const closes = spyOn(Cache.prototype, 'close').mockImplementation(function (this: Cache) {
        ;(globalThis as unknown as { __vxAbort: string[] }).__vxAbort.push('close')
        close.call(this)
      })
      try {
        expect(
          await settle(
            runFromLock({
              cwd: root,
              projects: ['a'],
              tasks: ['t'],
              log: quiet,
              handleSignals: false,
            }),
          ),
        ).toContain(value)
        // Refused before any setup, so nothing set up runs first.
        expect(seen()).toEqual(['a-teardown', 'b-teardown', 'close'])
        seen().length = 0
        if (plans) {
          expect(
            await settle(planFromLock({ cwd: root, projects: ['a'], tasks: ['t'], log: quiet })),
          ).toContain(value)
          expect(seen()).toEqual(['a-teardown', 'b-teardown', 'close'])
        }
      } finally {
        closes.mockRestore()
        if (prev === undefined) delete process.env[name]
        else process.env[name] = prev
      }
    })
  }

  it('a plan tears every plugin down', async () => {
    await withPlugins('')
    await planRun({ cwd: root, projects: ['a'], tasks: ['t'], log: quiet })
    expect(seen()).toEqual(['a-teardown', 'b-teardown'])
  })
})
