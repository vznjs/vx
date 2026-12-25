import { EventEmitter } from 'node:events'
import { existsSync, fstatSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as spawnOffModule from '../src/exec/spawn-off.js'
import { isAlive, waitForDead } from './helpers/alive.js'
import {
  armTimeout,
  drainOrAbort,
  POST_EXIT_CUT_LINE,
  execWord,
  execWrap,
  ownRssHighWater,
  peakRssBytes,
  resourceUsageToCpuRss,
  runCommand,
  runPersistent,
  PersistentReadyError,
  shellQuote,
  signalExitCode,
  streamToString,
  CAPTURE_HEAD_CHARS,
  CAPTURE_TAIL_CHARS,
  withForwardArgs,
  RSS_FLOOR_SLACK_BYTES,
  lineEnds,
  OPEN_LINE_HOLD_CHARS,
  OPEN_LINE_WAIT_MS,
} from '../src/exec/runner.js'
import { killTree } from '../src/exec/kill-tree.js'
import { markStopped } from '../src/util/index.js'
import { noteWrite } from '../src/util/out-pace.js'
import { watchedTrees } from '../src/exec/proc-sample.js'
import { sparesSettled } from '../src/exec/warm-shell.js'
import { TaskPipes } from '../src/exec/pipes.js'

/**
 * A deadline a fresh shell's first command (an `echo`, a `trap`) meets on
 * a loaded runner: 100-150 ms ones passed before it ran (M-23).
 */
const START_WINDOW_MS = 1_000

/**
 * A shell's peak, far under this process's mark: its own on Linux (it runs
 * as a fork of `vx-measure`), none elsewhere, where a peak at the parent's
 * mark is the parent's.
 */
function lightPeak(peak: number | undefined): void {
  if (process.platform !== 'linux') return expect(peak).toBeUndefined()
  expect(peak).toBeGreaterThan(0)
  expect(peak!).toBeLessThan(Math.min(ownRssHighWater(), 32 * 1024 * 1024))
}

describe('runCommand', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-runner-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('returns exit code 0 for a successful command and captures stdout', async () => {
    const result = await runCommand({
      command: 'echo hello',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('hello')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('returns non-zero exit code for a failing command and captures stderr', async () => {
    const result = await runCommand({
      command: 'sh -c "echo bad >&2; exit 3"',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(3)
    expect(result.stderr).toContain('bad')
  })

  it('streams chunks via onStdout / onStderr callbacks', async () => {
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    await runCommand({
      command: 'sh -c "echo out; echo err >&2"',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
    })
    expect(stdoutChunks.join('')).toContain('out')
    expect(stderrChunks.join('')).toContain('err')
  })

  it('returns promptly when a backgrounded grandchild holds the pipe open (no hang)', async () => {
    // sh backgrounds a loop (inheriting fd 1/2), prints `up`, and exits. The
    // loop keeps the stdout pipe's write-end open until the test releases it,
    // so EOF never arrives on its own: without the post-exit drain bound the
    // reader waits forever (the test's timeout), with it runCommand returns
    // just after the child exits + the short grace. No clock is read.
    const release = path.join(cwd, 'release')
    try {
      const result = await runCommand({
        command: `(until [ -e ${JSON.stringify(release)} ] || [ ! -d ${JSON.stringify(cwd)} ]; do sleep 0.05; done) & echo up`,
        cwd,
        env: { PATH: process.env.PATH ?? '' },
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('up')
    } finally {
      await writeFile(release, '')
    }
  }, 30_000)

  it('output a backgrounded child writes after the drain bound is cut, and the frame says so', async () => {
    // The bound stays (the row above), but the cut was silent: `late-line`
    // vanished from the frame and the cached replay with no word
    // (nx#35302 reproduced on vx, 2026-09-24). One line on stderr, live
    // and on the result; the control, which leaves nothing running, gets
    // none.
    const live: string[] = []
    const result = await runCommand({
      command: '(sleep 1; echo late-line) & echo early-line',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStderr: (chunk) => live.push(chunk),
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('early-line\n')
    expect(result.stderr).toBe(POST_EXIT_CUT_LINE)
    expect(live).toEqual([POST_EXIT_CUT_LINE])

    const control: string[] = []
    const clean = await runCommand({
      command: 'echo early-line',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStderr: (chunk) => control.push(chunk),
    })
    expect(clean.stdout).toBe('early-line\n')
    expect(clean.stderr).toBe('')
    expect(control).toEqual([])
  }, 30_000)

  // vx stopped the task: a leftover holding the pipe after vx's own kill
  // is not the task's doing, and the line blamed the user for it.
  it('a task the run stopped gets no cut line', async () => {
    const stop = new AbortController()
    const live = new Set<ReturnType<typeof Bun.spawn>>()
    const lines: string[] = []
    const pids: number[] = []
    const run = runCommand({
      // sh runs a background job with SIGINT ignored: it outlives the stop.
      command: 'sleep 7 & echo $! > bg.pid; exec sleep 9',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      liveChildren: live as never,
      signal: stop.signal,
      onSpawn: (pid) => pids.push(pid),
      onStderr: (chunk) => lines.push(chunk),
    })
    await Bun.sleep(300)
    stop.abort('SIGINT')
    for (const child of live) killTree(child, 'SIGINT')
    const r = await run
    try {
      expect([r.signal, r.stderr, lines]).toEqual(['SIGINT', '', []])
    } finally {
      const bg = Number((await Bun.file(path.join(cwd, 'bg.pid')).text()).trim())
      try {
        process.kill(bg, 'SIGKILL')
      } catch {
        // gone
      }
    }
  }, 30_000)

  // Ctrl-Z stops vx and its tasks: time stopped is not time the task ran,
  // and it fed history's forecasts and critical path.
  it('time vx spent stopped is not in the duration', async () => {
    // Bounded by the test's own reads of vx's clock, not a threshold: the
    // run sits inside [t0, t1] and its stop holds at least [s0, s1].
    const t0 = performance.now()
    const run = runCommand({ command: 'sleep 1', cwd, env: { PATH: process.env.PATH ?? '' } })
    let s0 = 0
    let s1 = 0
    try {
      await Bun.sleep(100)
      markStopped(true)
      s0 = performance.now()
      await Bun.sleep(600)
      s1 = performance.now()
    } finally {
      markStopped(false)
    }
    const r = await run
    const t1 = performance.now()
    // +1: durationMs is rounded.
    expect(r.durationMs).toBeLessThanOrEqual(t1 - t0 - (s1 - s0) + 1)
  }, 30_000)

  // The cut line opens a line of its own, and only that: its leading
  // newline printed a blank line under the task's last line, and none
  // would glue it to a line the task left open.
  // The child holds the pipe until the test lets it go: a `sleep 1` ended
  // inside the drain when vx saw the exit late under load, and no cut came
  // (2026-11-23).
  it('the cut line breaks a line only when the output ends mid-line', async () => {
    const run = async (rest: string, release: string): Promise<string[]> => {
      const live: string[] = []
      try {
        await runCommand({
          command: `(until [ -e ${release} ]; do sleep 0.05; done; echo late) & ${rest}`,
          cwd,
          env: { PATH: process.env.PATH ?? '' },
          onStdout: () => {},
          onStderr: (chunk) => live.push(chunk),
        })
      } finally {
        writeFileSync(path.join(cwd, release), '')
      }
      return live
    }
    expect([await run('echo whole', 'cut-whole'), await run('printf half', 'cut-half')]).toEqual([
      [POST_EXIT_CUT_LINE],
      [`\n${POST_EXIT_CUT_LINE}`],
    ])
    expect(POST_EXIT_CUT_LINE).toStartWith('[vx] ')
  }, 30_000)

  // nx#36863, nx#35302: output a task's background child printed just
  // after the task exited was missing from the log and the replay. Within
  // the post-exit drain it is kept: live, and in what the cache stores.
  // A process of its own releases the grandchild: it holds the only reader
  // of `gone`, whose one writer is the shell (the exit is its EOF), and 50
  // ms after that EOF writes `go`, which the grandchild waits on to print.
  // Nothing after the exit forks. The drain is lengthened past the test's
  // timeout: it still ends at the grandchild's EOF, and a run that did not
  // wait for it loses TAIL. Every wall-clock budget under the real 250 ms
  // flaked: a grandchild `sleep`, a test-side release on vx's own event
  // loop, and this helper on a stalled Mac worker (TAIL lost, job
  // 134436718345, 2026-11-17).
  it('a grandchild that prints within the post-exit drain reaches the live stream and the result', async () => {
    const gone = path.join(cwd, 'gone')
    const go = path.join(cwd, 'go')
    expect(Bun.spawnSync(['mkfifo', gone, go]).exitCode).toBe(0)
    const release = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const fs = require('node:fs'); fs.readFileSync(${JSON.stringify(gone)}); ` +
          `Bun.sleepSync(50); fs.writeFileSync(${JSON.stringify(go)}, '\\n')`,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    )
    let live = ''
    process.env['VX_TEST_POST_EXIT_DRAIN'] = '600000ms'
    const result = await runCommand({
      command: '(read _ < go; echo TAIL) & exec 3> gone; echo HEAD',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStdout: (chunk) => {
        live += chunk
      },
    }).finally(() => delete process.env['VX_TEST_POST_EXIT_DRAIN'])
    expect(await release.exited).toBe(0)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('HEAD\nTAIL\n')
    expect(live).toBe('HEAD\nTAIL\n')
  })

  // Turbo pins `nonpersistent_task_sees_eof_on_stdin`: a task that reads
  // stdin must see EOF, never block on a terminal vx will not hand it. The
  // spawn passes `stdin: 'ignore'` — one word ('inherit') from a permanent
  // CI hang, so it is pinned.
  it('a task that reads stdin sees EOF at once, never a hang', async () => {
    const result = await runCommand({
      command: 'n=$(wc -c < /dev/stdin | tr -d " "); echo "stdin bytes=$n"',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('stdin bytes=0')
  })

  it('surfaces command-not-found as a non-zero exit (shell reports 127)', async () => {
    const result = await runCommand({
      command: 'this-binary-does-not-exist-12345',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).not.toBe(0)
  })

  it('appends forwardArgs to the command, shell-quoted', async () => {
    const result = await runCommand({
      command: 'echo prefix:',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      forwardArgs: ['hello', 'world with space', `it's`],
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe(`prefix: hello world with space it's`)
  })

  it('a task writes into a pipe and reads no terminal, so it sends no terminal queries to replay', async () => {
    const result = await runCommand({
      command:
        'if [ -t 1 ]; then echo out-tty; else echo out-pipe; fi; if [ -t 0 ]; then echo in-tty; else echo in-none; fi',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.stdout).toBe('out-pipe\nin-none\n')
  })

  it('a forwarded arg reaches the command as one word, the shell expanding nothing in it', async () => {
    const args = [
      '--name=a b',
      '$HOME',
      ';echo PWNED',
      '`id`',
      '$(id)',
      '*',
      '',
      '--foo=0x1',
      "it's",
    ]
    const result = await runCommand({
      command: `printf '[%s]\\n'`,
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: '/nowhere' },
      forwardArgs: args,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(args.map((a) => `[${a}]\n`).join(''))
  })

  it('forwards each arg as one literal word: globs, $, quotes, backticks, empty, digits', async () => {
    const args = [
      '*',
      '$HOME',
      '`id`',
      `"q"`,
      `'s'`,
      '',
      '--x=1 2',
      '007',
      '81919e4',
      '--grep=@a\\|@b',
    ]
    const result = await runCommand({
      command: `printf '[%s]'`,
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: '/nowhere' },
      forwardArgs: args,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(args.map((a) => `[${a}]`).join(''))
  })

  it('keeps a last line with no newline, on the live stream and in the result', async () => {
    let live = ''
    const result = await runCommand({
      command: `printf 'line1\\nlast-no-newline'`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStdout: (chunk) => {
        live += chunk
      },
    })
    expect([result.stdout, live]).toEqual(['line1\nlast-no-newline', 'line1\nlast-no-newline'])
  })

  it('streams every line of a large output, the last one included', async () => {
    let lines = 0
    let tail = ''
    const result = await runCommand({
      command: 'seq 1 200000',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      capture: { stdout: false, stderr: false },
      onStdout: (chunk) => {
        for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) lines++
        tail = (tail + chunk).slice(-16)
      },
    })
    expect([result.exitCode, lines, tail.endsWith('\n200000\n')]).toEqual([0, 200_000, true])
  })

  it('reports cpuMs from rusage; a task lighter than this process has its own peak on record', async () => {
    // Burn a tiny bit of CPU so cpuMs is observably > 0. The shell loop
    // peaks at ~2 MB, under this process's own mark. Linux hands the
    // parent's mark back as a vforked child's, so the shell runs as a fork
    // of `vx-measure`, whose wait reads its own; elsewhere the peak at the
    // parent's mark is unknown.
    const result = await runCommand({
      command: 'i=0; while [ $i -lt 5000 ]; do i=$((i+1)); done; echo done',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(0)
    expect(result.cpuMs).toBeDefined()
    expect(result.cpuMs!).toBeGreaterThanOrEqual(0)
    lightPeak(result.peakRssBytes)
  })

  // The wait's peak of a task lighter than vx is vx's own, so it was left
  // blank; the tree looked at while the task runs has the task's own.
  it.if(process.platform === 'linux')(
    'a light task that outlives a look reports the peak the look saw',
    async () => {
      const result = await runCommand({
        command: 'sleep 0.6',
        cwd,
        env: { PATH: process.env.PATH ?? '' },
      })
      expect(result.exitCode).toBe(0)
      expect(result.peakRssBytes!).toBeGreaterThan(0)
      // A shell and a sleep: far under this process's own mark.
      expect(result.peakRssBytes!).toBeLessThan(ownRssHighWater())
    },
  )

  it('captures rusage even when the command exits non-zero', async () => {
    const result = await runCommand({
      command: 'exit 7',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(7)
    expect(result.cpuMs).toBeDefined()
    lightPeak(result.peakRssBytes)
  })

  it('reports 128+signo for a SIGKILL-killed child (137)', async () => {
    const result = await runCommand({
      command: 'kill -KILL $$',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(137)
  })

  it('reports 128+signo for a SIGTERM-killed child (143)', async () => {
    const result = await runCommand({
      command: 'kill -TERM $$',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.exitCode).toBe(143)
  })

  // Linux numbers real-time signals past the named table (34 is SIGRTMIN),
  // and Bun reports such a death by number alone.
  it.if(process.platform === 'linux')(
    'reports a signal that has no name by its number',
    async () => {
      const result = await runCommand({
        command: 'kill -34 $$',
        cwd,
        env: { PATH: process.env.PATH ?? '' },
      })
      expect([result.exitCode, result.signal]).toEqual([162, 34])
    },
  )
})

// Retaining a stream costs its full byte size in heap for the whole task, so
// a caller that will not read one opts down. The contract that makes this
// safe: opting down drops the RETAINED COPY ONLY — the stream is still fully
// drained and every chunk still reaches the live callback.
describe('runCommand capture', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-capture-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  const BOTH = 'sh -c "echo OUT; echo ERR >&2"'

  it('retains both streams when capture is omitted (the default contract)', async () => {
    const result = await runCommand({ command: BOTH, cwd, env: { PATH: process.env.PATH ?? '' } })
    expect(result.stdout).toContain('OUT')
    expect(result.stderr).toContain('ERR')
  })

  it('capture.stderr=false empties RunResult.stderr but still streams every chunk', async () => {
    const chunks: string[] = []
    const result = await runCommand({
      command: BOTH,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStderr: (c) => chunks.push(c),
      capture: { stderr: false },
    })
    expect(result.stderr).toBe('')
    // The bytes were read, not skipped — the live view is unaffected.
    expect(chunks.join('')).toContain('ERR')
    // …and the other axis is independent.
    expect(result.stdout).toContain('OUT')
  })

  it('capture.stdout=false empties RunResult.stdout but still streams every chunk', async () => {
    const chunks: string[] = []
    const result = await runCommand({
      command: BOTH,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStdout: (c) => chunks.push(c),
      capture: { stdout: false },
    })
    expect(result.stdout).toBe('')
    expect(chunks.join('')).toContain('OUT')
    expect(result.stderr).toContain('ERR')
  })

  it('an un-retained stream is still fully drained (the child is not blocked)', async () => {
    // A reader that stopped reading would wedge the child on a full pipe
    // buffer once it wrote past ~64 KiB. Write far past it and require a
    // clean exit plus every byte delivered live.
    let bytes = 0
    const result = await runCommand({
      command: `sh -c 'head -c 2000000 /dev/zero | tr "\\0" "z"; echo DONE'`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStdout: (c) => {
        bytes += c.length
      },
      capture: { stdout: false },
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('')
    expect(bytes).toBeGreaterThan(2_000_000)
  }, 30_000)
})

describe('signalExitCode', () => {
  it('maps common signals via the platform signal table', () => {
    expect(signalExitCode('SIGKILL')).toBe(137)
    expect(signalExitCode('SIGTERM')).toBe(143)
    expect(signalExitCode('SIGINT')).toBe(130)
  })

  it('falls back to 130 for unknown signal names', () => {
    expect(signalExitCode('SIGNOTREAL')).toBe(130)
  })

  it('takes the number Bun 1.4.4 gives for a signal with no name', () => {
    expect(signalExitCode(34)).toBe(162)
  })
})

// The trailing sleeper is `exec`'d in every fixture below: without it the
// tracked child is `sh`, and killing `sh` leaves the sleeper orphaned at
// PPID 1 for its full duration, stealing the next suite's machine. `exec`
// replaces the shell so the pid we kill IS the sleeper. Output printed
// before the exec still reaches the pipe (the fd survives exec).
describe('runPersistent', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-persistent-runner-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('resolves ready when the marker arrives without a trailing newline', async () => {
    // Prompt-style banner: no newline after the marker, child stays
    // alive. Line-by-line-only matching would hang here forever.
    const live: string[] = []
    const spawn = runPersistent({
      command: `printf 'Listening on :3000'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Listening on',
      onStdout: (c) => live.push(c),
    })
    try {
      const settled = await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(3_000).then(() => 'timed out'),
      ])
      expect(settled).toBe('ready')
      // The banner reaches the caller through the live callback — the only
      // route a persistent task's text has (the spawn retains nothing).
      expect(live.join('')).toContain('Listening on :3000')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  it('keeps streaming to the live callbacks after ready has resolved', async () => {
    // A kept-alive dev server streams for hours. `ready` resolving is not the
    // end of its output: everything it writes afterwards must keep reaching
    // the callbacks, which are the caller's ONLY route to it.
    const live: string[] = []
    const spawn = runPersistent({
      command: `printf 'server ready\\n'; sleep 0.2; printf 'later chatter\\n'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'server ready',
      onStdout: (c) => live.push(c),
    })
    try {
      await spawn.ready
      const deadline = Date.now() + 3_000
      while (!live.join('').includes('later chatter') && Date.now() < deadline) {
        await Bun.sleep(25)
      }
      expect(live.join('')).toContain('server ready')
      expect(live.join('')).toContain('later chatter')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  // The caller tells pre-ready text (the frame) from what follows by
  // `onReady`: a chunk holding the ready line and more was handed over
  // whole first, so its later lines read as pre-ready.
  it.each([
    [
      'lines after the ready line',
      `printf 'boot\\nready\\r\\nAFTER\\nPART'`,
      'boot\nready\r\n',
      'AFTER\nPART',
    ],
    ['a prompt-style marker', `printf 'Listening on :3000'`, 'Listening on :3000', ''],
  ])(
    'onReady splits the chunk at the end of the ready line: %s',
    async (_n, printf, pre, post) => {
      const seen: string[] = []
      const spawn = runPersistent({
        command: `${printf}; exec sleep 30`,
        cwd,
        env: { PATH: process.env.PATH ?? '' },
        readyWhen: '^(ready|Listening)',
        onStdout: (c) => seen.push(c),
        onReady: () => seen.push('<READY>'),
      })
      try {
        await spawn.ready
        await Bun.sleep(50)
        expect(seen.join('').split('<READY>')).toEqual([pre, post])
      } finally {
        spawn.child!.kill('SIGKILL')
        await spawn.child!.exited
      }
    },
    30_000,
  )

  it('onReady fires before any output with no readyWhen', async () => {
    const seen: string[] = []
    const spawn = runPersistent({
      command: `printf 'hello\\n'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      onStdout: (c) => seen.push(c),
      onReady: () => seen.push('<READY>'),
    })
    try {
      await spawn.ready
      const deadline = Date.now() + 3_000
      while (!seen.join('').includes('hello') && Date.now() < deadline) await Bun.sleep(20)
      expect(seen.join('')).toBe('<READY>hello\n')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  it('matches a marker split across chunks within one line', async () => {
    const spawn = runPersistent({
      command: `printf 'Listen'; sleep 0.15; printf 'ing on :3000'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Listening on',
    })
    try {
      const settled = await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(3_000).then(() => 'timed out'),
      ])
      expect(settled).toBe('ready')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  it('still matches a marker on a complete newline-terminated line', async () => {
    const spawn = runPersistent({
      command: `echo 'Local: http://localhost:5173'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Local:',
    })
    try {
      const settled = await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(3_000).then(() => 'timed out'),
      ])
      expect(settled).toBe('ready')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  // The pattern is tested per line, without the break and without terminal
  // escapes (item 1059). Each command writes its lines in ONE printf, so they
  // reach the matcher as one chunk: the whole-fragment test failed every
  // anchored row, and `Local:` never matched Vite's bold `Local` under
  // FORCE_COLOR. The last two rows are the controls: a line that only
  // CONTAINS the anchored word, and an escape that splits the word.
  const settleWithin = async (printf: string, readyWhen: string): Promise<string> => {
    const spawn = runPersistent({
      command: `printf '${printf}'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen,
    })
    try {
      return await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(1_500).then(() => 'timed out'),
      ])
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }
  it.each([
    ['^ on a later line of one chunk', 'booting\\nready\\n', '^ready', 'ready'],
    ['$ before a newline', 'ready\\n', 'ready$', 'ready'],
    ['^…$ on a CRLF line', 'booting\\r\\nready\\r\\n', '^ready$', 'ready'],
    ['^ after a progress frame', '50%%\\rready', '^ready', 'ready'],
    ['an SGR-bolded word', '\\033[1mLocal\\033[22m: http://localhost:5173\\n', 'Local:', 'ready'],
    ['^ past an OSC title', '\\033]0;vite\\007Local: http://x\\n', '^Local:', 'ready'],
    [
      "past tput sgr0's charset reset",
      '\\033[1mListening\\033(B\\033[m on :3000\\n',
      '^Listening on',
      'ready',
    ],
    ['control: ^ mid-line', 'not ready\\n', '^ready', 'timed out'],
    ['control: $ mid-line', 'ready now\\n', 'ready$', 'timed out'],
  ])(
    'readyWhen per line: %s',
    async (_name, printf, readyWhen, expected) => {
      expect(await settleWithin(printf, readyWhen)).toBe(expected)
    },
    30_000,
  )

  // The open line was tested again on every chunk: a server's 48 KB line
  // written in 120 pieces cost `.*up` the whole growing line 120 times, and
  // a longer one froze vx (a 600 KB line held it past a SIGTERM for minutes).
  it('tests a long open line once, when its break arrives', async () => {
    // Counted, not timed: a timed arm flaked on loaded CI, and writes that
    // coalesce under a slow pattern hid the bug. Each test of the pattern is
    // tallied by the characters it scans; tested whole on each write, an open
    // line of L scans ~L/2 per write.
    const source = '^ready-mark'
    const real = RegExp.prototype.test
    let scanned = 0
    let tests = 0
    RegExp.prototype.test = function (this: RegExp, str: string): boolean {
      if (this.source === source) {
        tests++
        scanned += str.length - (this.global ? this.lastIndex : 0)
      }
      return real.call(this, str)
    }
    const chunks: number[] = []
    const spawn = runPersistent({
      command: `i=0; while [ $i -lt 80 ]; do printf '%0400d' 0; sleep 0.01; i=$((i+1)); done; printf '\\nready-mark\\n'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: source,
      onStdout: (text) => chunks.push(text.length),
    })
    try {
      await spawn.ready
    } finally {
      RegExp.prototype.test = real
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
    const line = 80 * 400
    // Fewer tests and the writes coalesced: the whole-line bug would scan
    // little more than the line and pass unseen.
    expect(tests).toBeGreaterThanOrEqual(8)
    // Each test scans its chunk and the 1 KB before it, plus the line once
    // at its break and the marker's own line.
    expect(scanned).toBeLessThanOrEqual(
      tests * 1024 + chunks.reduce((n, c) => n + c, 0) + line + 64,
    )
  }, 60_000)

  it('does not read a long open line searched from a write as starting there', async () => {
    // Searched from 1 KB before the last write, a slice of the line would
    // have begun at `Listening` and `^` matched it mid-line.
    const spawn = runPersistent({
      command: `printf '%05000dListening on%01012d'; sleep 0.2; printf 'more'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: '^Listening on',
    })
    try {
      const settled = await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(1_500).then(() => 'waiting'),
      ])
      expect(settled).toBe('waiting')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited.catch(() => {})
    }
  }, 30_000)

  it('matches a marker at the start of a long open line written at once', async () => {
    const spawn = runPersistent({
      command: `printf 'Listening on :3000 %06000d' 0; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: '^Listening on',
    })
    try {
      const settled = await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(1_500).then(() => 'timed out'),
      ])
      expect(settled).toBe('ready')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  it('readyWhen matches a character split across two writes', async () => {
    // `€` is three bytes; the child writes two, pauses, then the third.
    const spawn = runPersistent({
      command: `printf '\\342\\202'; sleep 0.2; printf '\\254 up\\n'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: '€ up',
    })
    try {
      const settled = await Promise.race([
        spawn.ready.then(() => 'ready'),
        Bun.sleep(1_500).then(() => 'timed out'),
      ])
      expect(settled).toBe('ready')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  }, 30_000)

  it('rejects ready when the child exits before the marker appears', async () => {
    const spawn = runPersistent({
      command: 'echo nope; exit 1',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Listening',
    })
    await expect(spawn.ready).rejects.toThrow(/exited \(exit/)
  })

  // The exit can land before the readers take the marker the task printed:
  // `echo READY; exit` read as never ready under CI load. A grandchild that
  // prints just after the shell exits opens the same gap on an idle box.
  // A clean exit is ready either way; the row below is the non-zero one.
  it('a marker read after the shell exited, inside the drain bound, is ready', async () => {
    const spawn = runPersistent({
      command: '(sleep 0.05; echo READY) & exit 0',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'READY',
    })
    await spawn.ready
    await spawn.child!.exited
  })

  // A non-zero exit before the match wins: a leftover child printing the
  // marker inside the drain made a server that exited 3 ready, its
  // dependant skipped as blocked and no failure frame shown.
  it('a marker read after a non-zero exit is no readiness', async () => {
    const spawn = runPersistent({
      command: '(sleep 0.05; echo READY; sleep 5) & exit 3',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'READY',
    })
    try {
      await expect(spawn.ready).rejects.toThrow(
        'exited (exit 3) before a line matched readyWhen /READY/',
      )
    } finally {
      killTree(spawn.child!, 'SIGKILL')
    }
  })
})

// The runner's exit bookkeeping, each line deleted in turn against the
// runner-adjacent suite (item 636). What survived guards a process the
// runner no longer owns: a timer or a set entry that outlives the child
// signals whatever holds that pid next.
describe('armTimeout — what settle() disarms and what it reaps', () => {
  it('a child that exits in time is never signalled: settle() before the deadline', async () => {
    // Detached like the runner's own spawns: killTree signals the group.
    const proc = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore', detached: true })
    try {
      const handle = armTimeout(proc, 60)
      await handle.settle()
      await Bun.sleep(150)
      // Deleting the timer's clear reddens this: the stale deadline fires on
      // a pid the runner has moved on from.
      expect(handle.timedOut()).toBe(false)
      expect(isAlive(proc.pid)).toBe(true)
      // Control, past the same gate: an armed deadline that is not cleared
      // does fire.
      const armed = armTimeout(proc, 60)
      await Bun.sleep(150)
      expect(armed.timedOut()).toBe(true)
      expect(await waitForDead(proc.pid, 1_000)).toBe(true)
    } finally {
      proc.kill('SIGKILL')
      await proc.exited
    }
  })

  it('a timed-out shell that dies on the SIGTERM: settle() SIGKILLs the grandchild that ignored it', async () => {
    // The shell exits on the SIGTERM; what it backgrounded ignores it. The
    // escalation timer was cleared with the shell's exit, so the grandchild
    // outlived the run under init (nx#11782's sibling, reproduced on vx
    // 2026-09-24). settle() waits out the grace for the GROUP and SIGKILLs
    // whoever is left.
    const prev = process.env['VX_RUN_KILL_GRACE']
    process.env['VX_RUN_KILL_GRACE'] = '200ms'
    const proc = Bun.spawn(
      ['sh', '-c', `sh -c 'trap "" TERM; echo $$; exec sleep 30' & sleep 30`],
      { stdout: 'pipe', stderr: 'ignore', detached: true },
    )
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    const gc = Number(new TextDecoder().decode((await reader.read()).value).trim())
    try {
      expect(isAlive(gc)).toBe(true)
      const handle = armTimeout(proc, 50)
      await proc.exited
      expect(handle.timedOut()).toBe(true)
      expect(isAlive(gc)).toBe(true)
      await handle.settle()
      // Unsettled, it sleeps 30 s. Settled, it is a zombie until init reaps
      // it, and under the sandbox's foreign procfs (util/procfs.ts) a zombie
      // reads as alive: CI's reaper took past 500 ms.
      expect(await waitForDead(gc, 3_000)).toBe(true)
    } finally {
      if (prev === undefined) delete process.env['VX_RUN_KILL_GRACE']
      else process.env['VX_RUN_KILL_GRACE'] = prev
      reader.releaseLock()
      try {
        process.kill(gc, 'SIGKILL')
      } catch {}
    }
  })
  it('settle() lets a grandchild that traps the SIGTERM finish inside the grace', async () => {
    // The grace is the time a TERM handler is promised; settle() SIGKILLs
    // only what is left when it runs out, never at once.
    const prev = process.env['VX_RUN_KILL_GRACE']
    process.env['VX_RUN_KILL_GRACE'] = '600ms'
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-grace-'))
    const marker = path.join(dir, 'done')
    const proc = Bun.spawn(
      [
        'sh',
        '-c',
        `sh -c 'trap "sleep 0.15; echo ok > ${marker}; exit 0" TERM; echo $$; sleep 30 & wait' & sleep 30`,
      ],
      { stdout: 'pipe', stderr: 'ignore', detached: true },
    )
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    const gc = Number(new TextDecoder().decode((await reader.read()).value).trim())
    try {
      const handle = armTimeout(proc, 50)
      await proc.exited
      await handle.settle()
      expect(await Bun.file(marker).exists()).toBe(true)
    } finally {
      if (prev === undefined) delete process.env['VX_RUN_KILL_GRACE']
      else process.env['VX_RUN_KILL_GRACE'] = prev
      reader.releaseLock()
      try {
        process.kill(gc, 'SIGKILL')
      } catch {}
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('runPersistent — what its exit bookkeeping keeps', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-persistent-exit-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('a server ready before the deadline outlives it', async () => {
    // Two guards hold this and mask each other: markReady clears the
    // readiness timer, and the timer's body re-checks readyAt. Deleting
    // either alone stays green; deleting both kills a ready server at the
    // deadline.
    // The window must outlast the child's first line under load: a 150 ms
    // one passed on CI before `echo` printed, and the row failed on its
    // premise (M-23). The wait runs from the spawn to past the deadline.
    const start = Date.now()
    const spawn = runPersistent({
      command: `printf 'Listening\n'; exec sleep 30`,
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Listening',
      timeoutMs: START_WINDOW_MS,
    })
    try {
      await spawn.ready
      await Bun.sleep(start + START_WINDOW_MS + 250 - Date.now())
      expect(isAlive(spawn.child!.pid)).toBe(true)
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  })

  it('a child that exits 0 before the marker is ready: a setup step that did its work', async () => {
    const spawn = runPersistent({
      command: 'echo migrated; exit 0',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Listening',
    })
    await spawn.ready
    expect(await spawn.child!.exited).toBe(0)
  })

  it('a child that exits before ready leaves the live set', async () => {
    const liveChildren = new Set<ReturnType<typeof Bun.spawn>>()
    const spawn = runPersistent({
      command: 'echo nope; exit 1',
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      readyWhen: 'Listening',
      liveChildren,
    })
    await expect(spawn.ready).rejects.toThrow(/exited \(exit/)
    // The exit handler is what removes it; the rejection is its second half.
    expect(liveChildren.size).toBe(0)
  })
})

describe('shellQuote', () => {
  it('leaves simple identifiers untouched', () => {
    expect(shellQuote('hello')).toBe('hello')
    expect(shellQuote('--watch')).toBe('--watch')
    expect(shellQuote('a/b.c=1')).toBe('a/b.c=1')
  })

  it('leaves a `#` past the first character bare; a leading one opens a comment (X-45)', () => {
    expect([shellQuote('app#build'), shellQuote('#c')]).toEqual(['app#build', `'#c'`])
  })

  it('wraps strings with spaces in single quotes', () => {
    expect(shellQuote('hello world')).toBe(`'hello world'`)
  })

  it('escapes embedded single quotes', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`)
  })

  it('handles empty string', () => {
    expect(shellQuote('')).toBe(`''`)
  })

  // Adversarial inputs — verify quoting survives a literal pass
  // through `sh -c`. These would be catastrophic without proper
  // single-quoting; we want command injection to be impossible
  // through the forwardArgs path.
  it('quotes shell-injection attempts so they reach the child as literal text', async () => {
    const { runCommand } = await import('../src/exec/runner.js')
    const cwd = (await import('node:fs/promises')).mkdtemp(
      (await import('node:path')).join((await import('node:os')).tmpdir(), 'vx-runner-quote-'),
    )
    const dir = await cwd
    try {
      const payloads = [
        `; touch /tmp/vx-pwned-${process.pid}`, // statement injection
        `$(echo evaluated)`, // command substitution
        `"hello" world`, // mixed quoting
        `a 'b' c`, // single quotes inside
        `a\\b`, // backslash literal
        `a#b`, // mid-word hash
        `#c`, // leading hash
        `multi
line`, // embedded newline
      ]
      const r = await runCommand({
        command: 'printf "%s\\n"',
        cwd: dir,
        env: { PATH: process.env.PATH ?? '' },
        forwardArgs: payloads,
      })
      expect(r.exitCode).toBe(0)
      // Each payload survives byte-for-byte (sans the literal newline
      // payload which prints across two lines — the joined output still
      // contains the originals).
      for (const p of payloads) {
        expect(r.stdout).toContain(p)
      }
      // Side effect that injection would have caused: the file MUST
      // not exist.
      const { existsSync } = await import('node:fs')
      expect(existsSync(`/tmp/vx-pwned-${process.pid}`)).toBe(false)
    } finally {
      await (await import('node:fs/promises')).rm(dir, { recursive: true, force: true })
    }
  })
})

// The args after `--` go before a comment still open at the command's end,
// and nowhere else moves (item 1060): each row runs the joined line through
// sh, the way the runner does, and reads what the command printed.
describe('withForwardArgs', () => {
  const shOut = (command: string): string =>
    Bun.spawnSync(['sh', '-c', command], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString()
  it.each([
    ['a trailing comment', 'echo args: # print them', 'args: --fix a b\n'],
    ['a comment on its own last line', 'echo args:\n# print them', 'args: --fix a b\n'],
    ['control: a comment on an earlier line', 'echo one # c\necho two', 'one\ntwo --fix a b\n'],
    ['control: a quoted #', `echo '#' "# x"`, '# # x --fix a b\n'],
    ['control: # inside a word', 'echo a#b', 'a#b --fix a b\n'],
    ['control: $# and an escaped #', 'echo $# \\#', '0 # --fix a b\n'],
    ['control: # after an escaped space', 'echo a\\ #b', 'a #b --fix a b\n'],
    ['a comment line after a commented line', 'echo one # c\n# two', 'one --fix a b\n'],
    ['a trailing comment after a single-quoted word', `echo 'a' # c`, 'a --fix a b\n'],
    ['a trailing comment after a double-quoted word', 'echo "a" # c', 'a --fix a b\n'],
    ['control: # right after a closing quote', `echo 'a'#b`, 'a#b --fix a b\n'],
    ['a trailing newline', '\n  echo args:\n', 'args: --fix a b\n'],
    ['trailing blank lines', 'echo args: \n\t\n', 'args: --fix a b\n'],
    ['control: a line continuation', 'echo args: \\\n', 'args: --fix a b\n'],
    ['a line continuation then a blank line', 'echo args: \\\n\n', 'args: --fix a b\n'],
    ['a line continuation then a spaces-only line', '\n  echo args: \\\n  \n', 'args: --fix a b\n'],
    ['an escaped trailing space then a blank line', 'echo a\\ \n\n', 'a  --fix a b\n'],
    ['control: an escaped trailing space', 'echo a\\ ', 'a  --fix a b\n'],
    ['an escaped trailing space then a comment', 'echo a\\  # c', 'a  --fix a b\n'],
    ['an escaped trailing space then ;', 'echo a\\  ;', 'a  --fix a b\n'],
    ['control: an escaped backslash before the newline', 'echo a\\\\\n', 'a\\ --fix a b\n'],
  ])('%s', (_name, command, printed) => {
    expect(shOut(withForwardArgs(command, ['--fix', 'a b']))).toBe(printed)
  })

  // X-12: appended to the terminator, the heredoc never closed. Compared as
  // text: a shell writes a heredoc to a temp file, which macOS's sandboxed
  // shard refuses, so running these printed nothing there.
  it.each([
    ['a command ending in a heredoc', 'xargs echo <<X\nhi\nX', "xargs echo <<X --fix 'a b'\nhi\nX"],
    [
      'a quoted, tab-stripped heredoc',
      "xargs echo <<-'X'\n\thi\n\tX\n",
      "xargs echo <<-'X' --fix 'a b'\n\thi\n\tX",
    ],
    [
      'control: a command after a heredoc',
      'xargs echo <<X\nhi\nX\necho done',
      "xargs echo <<X\nhi\nX\necho done --fix 'a b'",
    ],
  ])('%s', (_name, command, forwarded) => {
    expect(withForwardArgs(command, ['--fix', 'a b'])).toBe(forwarded)
  })

  // X-110: a `<<word` the shell never reads as a heredoc (in a comment, in
  // quotes) made every later line a "body", so the args went on that line:
  // ` --fix … # …` ran `--fix` as a command. A quote in a real body left
  // the scan inside it, and a template literal's closing newline closed
  // the comment it was scanned for: either way the comment took the args.
  it.each([
    ['a trailing comment before a closing newline', 'echo args: # c\n', 'args: --fix a b\n'],
    ['a << in a comment line', '# then << check\necho args:', 'args: --fix a b\n'],
    ['a << in double quotes', 'echo "1<<x" >/dev/null\necho args:', 'args: --fix a b\n'],
    ['a << in single quotes', "echo '<<EOF' >/dev/null\necho args:", 'args: --fix a b\n'],
  ])('%s', (_name, command, printed) => {
    expect(shOut(withForwardArgs(command, ['--fix', 'a b']))).toBe(printed)
  })

  it('a quote in a heredoc body does not hide a trailing comment', () => {
    expect(withForwardArgs("cat <<X\nit's\nX\necho done # note", ['--fix'])).toBe(
      "cat <<X\nit's\nX\necho done --fix # note",
    )
  })

  it('a comment line after a heredoc leaves its terminator alone', () => {
    expect(withForwardArgs('xargs echo <<X\nhi\nX\n# done', ['--fix'])).toBe(
      'xargs echo <<X --fix\nhi\nX\n# done',
    )
  })

  it('a backslash-quoted heredoc', () => {
    expect(withForwardArgs('xargs echo <<\\X\nhi\nX', ['--fix'])).toBe(
      'xargs echo <<\\X --fix\nhi\nX',
    )
  })

  // A delimiter scanned as `[A-Za-z_]\w*` ended `<<END-OF` at `END`, so no
  // line closed it and the args went on the `cat` line; a quoted one with
  // a blank or a dash opened no heredoc, and a quote in its body hid the rest.
  it.each([
    ['a delimiter with a dash', 'cat <<END-OF\nhi\nEND-OF\necho done'],
    ['a delimiter with a dot', 'cat <<E.1\nhi\nE.1\necho done'],
    ['a partly quoted delimiter', 'cat <<E"N-D"\nit\'s\nEN-D\necho done'],
  ])('%s', (_name, command) => {
    expect(withForwardArgs(command, ['--fix'])).toBe(`${command} --fix`)
  })

  it('a quoted delimiter with a blank', () => {
    expect(withForwardArgs("cat <<'END OF'\nit's\nEND OF\necho done # c", ['--fix'])).toBe(
      "cat <<'END OF'\nit's\nEND OF\necho done --fix # c",
    )
  })

  it('control: a shift by a digit opens no heredoc', () => {
    expect(withForwardArgs('echo $((1<<2))\necho done', ['--fix'])).toBe(
      'echo $((1<<2))\necho done --fix',
    )
  })

  it('control: a here-string opens no heredoc', () => {
    expect(withForwardArgs('cat <<<word\necho done', ['--fix'])).toBe(
      'cat <<<word\necho done --fix',
    )
  })

  it('a # after a separator opens a comment', () => {
    expect(withForwardArgs('echo a;# c', ['x'])).toBe('echo a x; # c')
  })

  // Appended after a trailing `;` or `&`, the args ran as a command of
  // their own (`x: not found`), as after a trailing newline.
  it.each([
    ['a trailing ;', 'echo args:;', 'args: --fix a b\n'],
    ['a trailing ; and a blank', 'echo args: ; ', 'args: --fix a b\n'],
    ['a trailing ; before a comment', 'echo args: ; # c', 'args: --fix a b\n'],
    ['a trailing &', 'echo args: &', 'args: --fix a b\n'],
    ['control: an escaped ;', 'echo args:\\;', 'args:; --fix a b\n'],
    ['control: a quoted ;', "echo 'args:;'", 'args:; --fix a b\n'],
    ['an escaped backslash before ;', 'echo a\\\\;', 'a\\ --fix a b\n'],
    ['an escaped ; before ;', 'echo args:\\;;', 'args:; --fix a b\n'],
  ])('%s', (_name, command, printed) => {
    expect(shOut(withForwardArgs(command, ['--fix', 'a b']))).toBe(printed)
  })

  // Appended after a compound command's closer, the args were a syntax
  // error: `(echo a) --fix` and `if …; fi --fix` ran nothing. They go to
  // the last command inside it, as before a trailing `;`.
  it.each([
    ['a subshell', '(echo args:)', 'args: --fix a b\n'],
    ['a subshell after a command', 'cd . && (echo args: )', 'args: --fix a b\n'],
    ['a brace group', '{ echo args:; }', 'args: --fix a b\n'],
    ['an if', 'if true; then echo args:; fi', 'args: --fix a b\n'],
    ['an if over lines', 'if true\nthen echo args:\nfi\n', 'args: --fix a b\n'],
    ['a for loop', 'for x in args:; do echo $x; done', 'args: --fix a b\n'],
    ['a loop ending in an escaped ;', 'for x in args:; do echo $x\\;; done', 'args:; --fix a b\n'],
    [
      'a loop fed by a heredoc',
      'while read x; do echo $x; done <<E\nargs:\nE',
      'args: --fix a b\n',
    ],
    [
      'a loop fed by a tab-stripped heredoc',
      'while read x; do echo $x; done <<-E\n\targs:\n\tE',
      'args: --fix a b\n',
    ],
    ['a case', 'case a in a) echo args:;; esac', 'args: --fix a b\n'],
    ['a case over lines', 'case a in\na) echo args:\nesac', 'args: --fix a b\n'],
    ['control: a command substitution', 'echo $(echo args:)', 'args: --fix a b\n'],
    ['control: an arithmetic expansion', 'echo $((1+1))', '2 --fix a b\n'],
    ['control: a closer word as an argument', 'echo done', 'done --fix a b\n'],
    ['control: a parameter expansion', 'x=args:; echo ${x}', 'args: --fix a b\n'],
    // `;}` and `&}` read as a brace group's closer: the args went inside.
    ['control: an expansion ending in ;', 'x=args:; echo ${x%;}', 'args: --fix a b\n'],
    ['control: an expansion ending in &', 'x=1; echo ${x:+args:&}', 'args:& --fix a b\n'],
    ['a brace group echoing a quoted ${', "{ echo '${' args:; }", '${ args: --fix a b\n'],
    ['control: a quoted paren', "echo '(a)'", '(a) --fix a b\n'],
    ['control: an escaped paren', 'echo \\(a\\)', '(a) --fix a b\n'],
    // A case pattern's `)` closed the subshell's paren in the scan, and an
    // inner quote in a quoted `$(…)` ended the quote: the closer went unseen.
    ['a case in a subshell', '(case a in a) echo args:;; esac)', 'args: --fix a b\n'],
    [
      'control: a parenthesized pattern',
      '(case a in (a) echo args:;; esac) 2>&1',
      'args: --fix a b\n',
    ],
    [
      'a quoted substitution holding a quoted paren',
      '(echo "$(echo "a)")" args:)',
      'a) args: --fix a b\n',
    ],
    [
      'a case in a case in a subshell',
      '(case a in a) case b in b) echo args:;; esac;; esac)',
      'args: --fix a b\n',
    ],
    ['a negated case in a subshell', '(! case a in a) echo args:;; esac)', 'args: --fix a b\n'],
    [
      'control: case and in as arguments',
      '(echo case in >/dev/null; echo args:)',
      'args: --fix a b\n',
    ],
  ])('%s', (_name, command, printed) => {
    expect(shOut(withForwardArgs(command, ['--fix', 'a b']))).toBe(printed)
  })

  // A redirection after the closer hid it: `(cmd) 2>&1 --fix` was a
  // syntax error. The args go inside, the redirections stay after.
  it.each([
    ['a subshell then 2>&1', '(echo args:) 2>&1', 'args: --fix a b\n'],
    ['a subshell then a glued redirect', '(echo args:)2>/dev/null', 'args: --fix a b\n'],
    [
      'a for loop reading a file',
      'for x in args:; do echo $x; done < /dev/null',
      'args: --fix a b\n',
    ],
    ['an if then a redirect', 'if true; then echo args:; fi >&1', 'args: --fix a b\n'],
    ['a brace group then 2>/dev/null', '{ echo args:; } 2>/dev/null', 'args: --fix a b\n'],
    ['two redirects', '(echo args:) </dev/null 2>&1', 'args: --fix a b\n'],
    ['a quoted target', `(echo args:) 2>'/dev/null'`, 'args: --fix a b\n'],
    ['a redirect then ;', '(echo args:) 2>&1;', 'args: --fix a b\n'],
    ['a redirect then a comment', '(echo args:) 2>&1 # c', 'args: --fix a b\n'],
    ['control: a simple command', 'echo args: 2>/dev/null', 'args: --fix a b\n'],
    ['control: a redirect in quotes', `echo '(a) 2>&1'`, '(a) 2>&1 --fix a b\n'],
  ])('%s', (_name, command, printed) => {
    expect(shOut(withForwardArgs(command, ['--fix', 'a b']))).toBe(printed)
  })

  // Compared as text: these name files a shell would create, or need bash.
  it.each([
    ['a ) in a quoted target', `(echo a) >"b)"`, `(echo a --fix) >"b)"`],
    ['control: a ) in a quoted target of a command', `echo a >"(b)"`, `echo a >"(b)" --fix`],
    [
      'a process substitution',
      'while read x; do echo $x; done < <(ls)',
      'while read x; do echo $x --fix; done < <(ls)',
    ],
    ['control: a redirect inside an open quote', `echo "a; fi >""`, `echo "a; fi >"" --fix`],
  ])('%s', (_name, command, forwarded) => {
    expect(withForwardArgs(command, ['--fix'])).toBe(forwarded)
  })

  it('leaves the command alone with no args', () => {
    expect(withForwardArgs('echo hi # c', [])).toBe('echo hi # c')
    expect(withForwardArgs('echo hi # c', undefined)).toBe('echo hi # c')
  })
})

describe('execWord', () => {
  it.each([
    ['a plain program', 'tool x', 'tool'],
    ['leading blanks', '  tool x', 'tool'],
    ['empty', '', undefined],
    ['blank', '   ', undefined],
    ['a tilde path', '~/bin/tool x', undefined],
    ['a negation', '! tool', undefined],
    ['an escaped blank', 'tool a\\ b', undefined],
    ['cd', 'cd dist', undefined],
    ['.', '. ./env.sh', undefined],
    ['kill', 'kill 1', undefined],
    ['ulimit', 'ulimit -n 64', undefined],
    ['command', 'command -v tool', undefined],
  ])('%s', (_name, command, word) => {
    expect(execWord(command)).toBe(word)
  })
})

describe('streamToString', () => {
  const bytes = (...chunks: number[][]): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(c) {
        for (const b of chunks) c.enqueue(new Uint8Array(b))
        c.close()
      },
    })

  it('joins a character split across chunks', async () => {
    expect(await streamToString(bytes([0xe2, 0x82], [0xac]))).toBe('€')
  })

  it('flushes a truncated last character, its byte kept, to the text and to onChunk', async () => {
    const seen: string[] = []
    expect(await streamToString(bytes([0x61, 0xe2]), (s) => seen.push(s))).toBe('a\udce2')
    expect(seen.join('')).toBe('a\udce2')
  })

  it('keeps every character across the head/tail seam', async () => {
    const text = 'a'.repeat(CAPTURE_HEAD_CHARS) + 'bcd'
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text))
        c.close()
      },
    })
    const got = await streamToString(stream)
    expect([got.length, got.slice(-4)]).toEqual([text.length, 'abcd'])
  })

  // The bounds count UTF-16 units, and a cut between the two halves of a
  // character above U+FFFF left a lone surrogate on each side of the
  // dropped-output line: the replay read U+FFFD where the emoji was.
  it('never cuts a character in two at either bound', async () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const read = (text: string) =>
      streamToString(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(text))
            c.close()
          },
        }),
      )
    // The head's bound falls inside the emoji; the tail's falls inside it.
    const atHead = await read(
      'a'.repeat(CAPTURE_HEAD_CHARS - 1) + '😀' + 'b'.repeat(CAPTURE_TAIL_CHARS + 10),
    )
    const atTail = await read(
      'a'.repeat(CAPTURE_HEAD_CHARS) + '😀' + 'b'.repeat(CAPTURE_TAIL_CHARS - 1),
    )
    expect([atHead, atTail].map((t) => [lone.test(t), t.includes('of output not kept')])).toEqual([
      [false, true],
      [false, true],
    ])
  })

  // The head stops one unit short when its bound falls inside an emoji, and
  // the chunk went to the tail; a later one-character chunk still fit the
  // head and was retained BEFORE it: `…a😀bc` read `…ac😀b`.
  it('keeps chunk order once the head stopped short of an emoji', async () => {
    const chunks = ['a'.repeat(CAPTURE_HEAD_CHARS - 1), '😀b', 'c']
    const got = await streamToString(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk))
          c.close()
        },
      }),
    )
    expect(got.slice(-4)).toBe('😀bc')
  })

  it('reads nothing from an inherited fd or no stream', async () => {
    expect([await streamToString(1), await streamToString(undefined)]).toEqual(['', ''])
  })

  it('stops at once on a signal already aborted', async () => {
    const endless = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) })
    expect(await streamToString(endless, undefined, AbortSignal.abort())).toBe('')
  })
})

describe('resourceUsageToCpuRss — peak RSS is bytes', () => {
  it('reports nothing without a usage', () => {
    expect(resourceUsageToCpuRss(undefined)).toEqual({})
  })

  it("passes Bun's maxRSS through and converts cpu microseconds to ms", () => {
    // Only the fields the converter reads; cast through unknown for the rest.
    const usage = {
      cpuTime: { total: 1_500_000n },
      // Above the floor's slack (a bare floor of 0 still has it), so it passes through.
      maxRSS: 480 * 1024 * 1024,
    } as unknown as Parameters<typeof resourceUsageToCpuRss>[0]
    // 480 MB is far above the kilobyte threshold, so the unit rule is a
    // no-op here and this row is about the pass-through and the cpu
    // conversion (`peakRssBytes` has its own).
    const r = resourceUsageToCpuRss(usage)
    expect(r.peakRssBytes).toBe(480 * 1024 * 1024)
    expect(r.cpuMs).toBe(1500)
  })

  it('a peak within the slack above the parent’s own mark is not the child’s and is not reported', () => {
    // A light child reads ON the floor by construction, and the kernel's
    // RSS counters jitter by pages either way; an exact `>` flipped on CI.
    const MB = 1024 * 1024
    const at = (maxRSS: number) =>
      ({ cpuTime: { total: 1_500_000n }, maxRSS }) as unknown as Parameters<
        typeof resourceUsageToCpuRss
      >[0]
    const floor = 480 * MB
    // Every value here is hundreds of megabytes, so the unit rule is a no-op
    // and the floor is this row's subject.
    const conv = (maxRSS: number) => resourceUsageToCpuRss(at(maxRSS), floor)
    expect(conv(floor)).toEqual({ cpuMs: 1500 })
    expect(conv(floor - 1)).toEqual({ cpuMs: 1500 })
    expect(conv(floor + RSS_FLOOR_SLACK_BYTES)).toEqual({ cpuMs: 1500 })
    expect(conv(floor + RSS_FLOOR_SLACK_BYTES + 1)).toEqual({
      cpuMs: 1500,
      peakRssBytes: floor + RSS_FLOOR_SLACK_BYTES + 1,
    })
  })

  it('a floor given as a function is asked with the peak, and decides as a number would', () => {
    const MB = 1024 * 1024
    const at = (maxRSS: number) =>
      ({ cpuTime: { total: 1_500_000n }, maxRSS }) as unknown as Parameters<
        typeof resourceUsageToCpuRss
      >[0]
    const asked: number[] = []
    const floorFor = (peak: number): number => {
      asked.push(peak)
      return 480 * MB
    }
    expect(resourceUsageToCpuRss(at(480 * MB), floorFor)).toEqual({ cpuMs: 1500 })
    const over = 480 * MB + RSS_FLOOR_SLACK_BYTES + 1
    expect(resourceUsageToCpuRss(at(over), floorFor)).toEqual({ cpuMs: 1500, peakRssBytes: over })
    expect(asked).toEqual([480 * MB, over])
  })

  it('the unit is decided by the number, not by the platform', () => {
    // Both directions of this file's history are here: the unconditional
    // ×1024 that made a 64 MB suite read as 64 GB, and the "bytes on every
    // platform" that made a 200 MB child read as 235 KB and vanish under the
    // floor (item 418). No process peaks under a megabyte, so a reading below
    // that is the kernel's kilobytes; a real byte figure is never near the
    // threshold and neither is a real kilobyte one.
    const MB = 1024 * 1024
    expect(peakRssBytes(300 * MB)).toBe(300 * MB)
    expect(peakRssBytes(235_324)).toBe(235_324 * 1024)
    // A bare `true` costs a couple of megabytes, and reads correctly either way.
    expect(peakRssBytes(2 * MB)).toBe(2 * MB)
    expect(peakRssBytes(2_048)).toBe(2_048 * 1024)
    // Exactly at the threshold is bytes: the rule is strict, so a value that
    // IS a megabyte is never multiplied into a gigabyte.
    expect(peakRssBytes(MB)).toBe(MB)
    // Nothing to decide.
    expect(peakRssBytes(0)).toBe(0)
  })

  // These rows allocate hundreds of MB and spawn a bun that burns or
  // allocates more; alone the heaviest takes about 0.6 s. Under the gate's
  // twelve shards it ran past bun's 5 s default twice (2026-09-26, item
  // 875), its neighbour 30 times its own time, the slowdown's cause
  // unproven. They make no claim about time, so their budget is the
  // work's under load, not the default.
  const HEAVY_ROW_MS = 30_000

  it(
    'reads a known allocation back as bytes, on THIS platform',
    async () => {
      // The unit is Bun's to normalize and ours to trust only once measured:
      // a pure-function pin enshrined "kilobytes on Linux" for a year of
      // Linux peaks recorded 1024× too big. A child that allocates and
      // touches N MB must report a peak between that and a few times it
      // (the runtime's own footprint on top) — a kilobyte value read as
      // bytes would land at ~N KB, a byte value multiplied by 1024 at
      // ~N GB, and either fails. N sits 200 MB ABOVE this process's own
      // mark, not at a fixed 200 MB: the floor withholds a peak under the
      // parent's, and `bun test` runs a shard's files in one process whose
      // mark is whatever the files before this one left — a re-dealt shard
      // put a heavier file first and the fixed 200 MB read as no peak at
      // all (CI, 2026-09-16).
      const MB = 1024 * 1024
      const mb = Math.ceil(ownRssHighWater() / MB) + 200
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-runner-rss-'))
      try {
        const result = await runCommand({
          command: `bun -e "const b = Buffer.alloc(${mb} * 1024 * 1024, 1); console.log(b.length)"`,
          cwd,
          env: { PATH: process.env.PATH ?? '' },
        })
        expect(result.exitCode).toBe(0)
        expect(result.peakRssBytes!).toBeGreaterThanOrEqual(mb * MB)
        expect(result.peakRssBytes!).toBeLessThan(mb * MB * 4)
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    },
    HEAVY_ROW_MS,
  )

  it(
    'the peak is the child’s own, never the parent’s footprint handed back',
    async () => {
      // Linux folds the forking parent's RSS high-water mark into a child's
      // ru_maxrss at exec, so a `true` spawned from a 300 MB parent read
      // 328 MB (2026-09-12). Hold 300 MB here, then: a trivial task reports
      // no peak (it would read ≥ 300 MB without the floor), and a task that
      // outweighs this process reports its own. The mark is monotonic, so
      // this hold stays after the allocation pin above (which sizes itself
      // from the mark either way).
      const MB = 1024 * 1024
      const hold = Buffer.alloc(300 * MB, 1)
      // Only Linux's floor is a high-water mark (`VmHWM`). macOS's is the
      // current RSS, which a crowded Mac worker pages down: this hold read
      // 296 MB, then 149 MB, of random bytes (Bun 1.4.4). The rows below
      // size themselves from the floor either way.
      if (process.platform === 'linux') expect(ownRssHighWater()).toBeGreaterThanOrEqual(300 * MB)
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-runner-floor-'))
      try {
        const env = { PATH: process.env.PATH ?? '' }
        const light = await runCommand({ command: 'true', cwd, env })
        expect(light.exitCode).toBe(0)
        expect(light.cpuMs).toBeDefined()
        lightPeak(light.peakRssBytes)
        // Sized from the floor, as the row above is: the shard's files
        // before this one set it, and a fixed 600 MB read as no peak on a
        // macOS shard (M-2).
        // The claim is that its own peak is reported, above the parent's
        // mark: the full allocation read 690 of 713 MB on macOS (M-6), and
        // the unit is the row above's to pin.
        const floor = ownRssHighWater()
        const mb = Math.ceil(floor / MB) + 300
        const heavy = await runCommand({
          command: `bun -e "const b = Buffer.alloc(${mb} * 1024 * 1024, 1); console.log(b.length)"`,
          cwd,
          env,
        })
        expect(heavy.exitCode).toBe(0)
        expect(heavy.peakRssBytes!).toBeGreaterThan(floor + RSS_FLOOR_SLACK_BYTES)
        expect(heavy.peakRssBytes!).toBeLessThan(mb * MB * 4)
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
      expect(hold.length).toBe(300 * MB)
    },
    HEAVY_ROW_MS,
  )

  it(
    'reads a known CPU burn back as milliseconds, on THIS platform',
    async () => {
      // Same rule for the other unit: Bun's `cpuTime` is typed as
      // microseconds and the converter divides by 1000. A child that spins
      // for 500 ms of wall time reports up to 500 ms of CPU — less by
      // however much a loaded runner deschedules it (a macOS CI runner gave
      // 357 ms, 2026-09-12), so the floor is generous: the pin is on the
      // UNIT, which is off by a thousand either way. A value in
      // milliseconds divided by 1000 would read as 0.5, one in nanoseconds
      // as 500,000; neither is inside [50, 2000].
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-runner-cpu-'))
      try {
        const result = await runCommand({
          command: `bun -e "const t = Date.now(); while (Date.now() - t < 500) {}"`,
          cwd,
          env: { PATH: process.env.PATH ?? '' },
        })
        expect(result.exitCode).toBe(0)
        expect(result.cpuMs!).toBeGreaterThanOrEqual(50)
        expect(result.cpuMs!).toBeLessThan(2000)
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    },
    HEAVY_ROW_MS,
  )
})

describe('execWrap — grandchild-orphan mitigation', () => {
  it('exec-wraps a single external program', () => {
    expect(execWrap('astro dev')).toBe('exec astro dev')
    expect(execWrap('vite')).toBe('exec vite')
    expect(execWrap('next dev --port 3000')).toBe('exec next dev --port 3000')
  })

  it('leaves shell builtins alone (exec would break them)', () => {
    expect(execWrap('exit 7')).toBe('exit 7')
    expect(execWrap('true')).toBe('true')
    expect(execWrap('echo hi')).toBe('echo hi')
    expect(execWrap(':')).toBe(':')
  })

  // macOS's `sh` is bash, where `[[` and `time` are reserved words, not
  // programs: `exec [[ -f x ]]` is "exec: [[: not found", exit 127, where
  // the bare command ran. Run under bash, as the guarantee.
  it("leaves bash's reserved words alone (exec cannot run them)", () => {
    for (const command of ['[[ -f /etc/passwd ]]', 'time /bin/sh -c true']) {
      const r = Bun.spawnSync(['bash', '-c', execWrap(command)], { stderr: 'pipe' })
      expect([command, r.exitCode]).toEqual([command, 0])
    }
  })

  // A one-line `if`/`while`/`for` with its `;` forgotten is a syntax error.
  // Exec-wrapped, the shell looked `if` up as a program: "exec: if: not
  // found", exit 127, and the verdict said to install `if`.
  it('leaves POSIX reserved words alone, so a syntax error is the shell’s', () => {
    for (const command of [
      'if [ -f x ] then echo y fi',
      'while true do echo y done',
      'for f in a b do echo y done',
      'until true do echo y done',
      'case x in',
    ]) {
      const r = Bun.spawnSync(['sh', '-c', execWrap(command)], { stderr: 'pipe' })
      expect([command, r.exitCode, r.stderr.toString().includes('not found')]).toEqual([
        command,
        2,
        false,
      ])
    }
  })

  // Every builtin bash itself lists, read from bash: `exec pushd x` is
  // "exec: pushd: not found" there, where the bare command ran.
  it('leaves every bash builtin alone', () => {
    const listed = Bun.spawnSync(['bash', '-c', 'compgen -b']).stdout.toString().trim().split('\n')
    expect(listed.length).toBeGreaterThan(40)
    expect(listed.filter((b) => execWrap(`${b} x`) !== `${b} x`)).toEqual([])
  })

  it('leaves compound commands and env-assignments to the shell', () => {
    expect(execWrap('a && b')).toBe('a && b')
    expect(execWrap('cmd | grep x')).toBe('cmd | grep x')
    expect(execWrap('mkdir -p dist && touch dist/x')).toBe('mkdir -p dist && touch dist/x')
    expect(execWrap('rm -rf dist/*')).toBe('rm -rf dist/*')
    expect(execWrap('PORT=3000 vite')).toBe('PORT=3000 vite')
    expect(execWrap('vite --port $PORT')).toBe('vite --port $PORT')
  })

  it('a NEWLINE-separated command keeps the shell, and every line runs', async () => {
    // The separator `&&` and `|` do not stand in for. `exec` REPLACES sh,
    // so an exec-wrapped `a\nb` runs `a` and drops `b` — silently, exit 0:
    // a task reporting success having run half its command. Asserted as the
    // guarantee (both lines ran) and not only as a property of the regex.
    //
    // `/bin/echo`, not `echo`: a builtin would keep the shell for a SECOND
    // reason, and then the newline guard could rot without this row noticing.
    const two = '/bin/echo one\n/bin/echo two'

    // The guarantee first, so it is what a regression reddens.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-runner-nl-'))
    try {
      const result = await runCommand({
        command: two,
        cwd: dir,
        env: { PATH: process.env.PATH ?? '' },
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout.split('\n').filter(Boolean)).toEqual(['one', 'two'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    // …and the mechanism that carries it.
    expect(execWrap(two)).toBe(two)
  })

  it('an exec-wrapped process is the direct child — no orphaned shell', async () => {
    // `exec sleep` replaces sh, so the tracked child IS sleep. Killing
    // it reaps the real process; there is no surviving grandchild.
    const child = Bun.spawn(['sh', '-c', execWrap('sleep 30')], { stdout: 'pipe' })
    // The pid vx tracks runs sleep directly (verified via /proc comm on
    // Linux). sh's exec into sleep lands when the scheduler lets it: a fixed
    // 50 ms read "sh" on a loaded CI runner, and Bun.spawn may return before
    // its own exec, while comm is still "bun", so poll until it is sleep. A
    // wrapper that never execs stays "sh" through the deadline and fails.
    let comm = ''
    for (const end = Date.now() + 5000; comm !== 'sleep' && Date.now() < end;) {
      await Bun.sleep(10)
      comm = (
        await Bun.file(`/proc/${child.pid}/comm`)
          .text()
          .catch(() => 'sleep\n')
      ).trim()
    }
    expect(comm).toBe('sleep')
    child.kill('SIGTERM')
    await child.exited
  })
})

describe('runPersistent — the rows its sweep asked for', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-persist-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? '' })
  const stop = async (spawn: ReturnType<typeof runPersistent>): Promise<void> => {
    spawn.child!.kill('SIGKILL')
    await spawn.child!.exited
  }
  const within = (p: Promise<unknown>, ms: number): Promise<string> =>
    Promise.race([p.then(() => 'ready'), Bun.sleep(ms).then(() => 'timed out')])

  it('routes each stream to its own callback, and never an empty chunk', async () => {
    const out: string[] = []
    const err: string[] = []
    const spawn = runPersistent({
      command: `printf 'o\\n'; printf 'e\\342' >&2`,
      cwd: dir,
      env: env(),
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    })
    await spawn.child!.exited
    await Bun.sleep(50)
    // The stderr stream ends on a truncated character: the flush reports
    // its byte, kept as its escape (raw-utf8.ts).
    expect([out.join(''), err.join(''), [...out, ...err].includes('')]).toEqual([
      'o\n',
      'e\udce2',
      false,
    ])
  })

  it('a readyWhen line on stderr alone makes the server ready', async () => {
    const spawn = runPersistent({
      command: `echo booting; echo 'listening on 3000' >&2; exec sleep 30`,
      cwd: dir,
      env: env(),
      readyWhen: 'listening on',
    })
    try {
      expect(await within(spawn.ready, 1_500)).toBe('ready')
    } finally {
      await stop(spawn)
    }
  })

  it('is ready at once without readyWhen, and readyMs stays where it landed', async () => {
    const spawn = runPersistent({ command: 'exec sleep 30', cwd: dir, env: env() })
    try {
      expect(await within(spawn.ready, 1_000)).toBe('ready')
      const first = spawn.readyMs()
      await Bun.sleep(120)
      expect(spawn.readyMs()).toBe(first)
    } finally {
      await stop(spawn)
    }
  })

  it('lists the child as live until it exits', async () => {
    const live = new Set<ReturnType<typeof Bun.spawn>>()
    const spawn = runPersistent({
      command: 'exec sleep 0.2',
      cwd: dir,
      env: env(),
      liveChildren: live,
    })
    expect(live.has(spawn.child!)).toBe(true)
    await spawn.child!.exited
    await Bun.sleep(20)
    expect(live.has(spawn.child!)).toBe(false)
  })

  it('matches readyWhen across a chunk seam past a long unbroken line', async () => {
    // One write (cat's buffer) of 70 KiB with no newline ending in `rea`,
    // and later `dy`: the window keeps the recent tail, so a marker split
    // by the seam still matches.
    const long = path.join(dir, 'long')
    await writeFile(long, 'x'.repeat(70 * 1024) + 'rea')
    const spawn = runPersistent({
      command: `cat ${long}; sleep 0.2; printf dy; exec sleep 30`,
      cwd: dir,
      env: env(),
      readyWhen: 'ready',
    })
    try {
      expect(await within(spawn.ready, 2_000)).toBe('ready')
    } finally {
      await stop(spawn)
    }
  }, 30_000)

  it('says the pattern never matched when the child exits first', async () => {
    const why = async (readyWhen?: string): Promise<string> => {
      const spawn = runPersistent({
        command: 'exit 3',
        cwd: dir,
        env: env(),
        ...(readyWhen === undefined ? {} : { readyWhen }),
      })
      return spawn.ready.then(
        () => 'ready',
        (e: Error) => e.message,
      )
    }
    expect(await why('up')).toBe('exited (exit 3) before a line matched readyWhen /up/')
  })

  it('keeps a ready server alive past its readyWhen timeout', async () => {
    // A window the first line meets under load, waited out from the spawn
    // (M-23; the row above).
    const start = Date.now()
    const spawn = runPersistent({
      command: `echo up; exec sleep 30`,
      cwd: dir,
      env: env(),
      readyWhen: 'up',
      timeoutMs: START_WINDOW_MS,
    })
    try {
      expect(await within(spawn.ready, START_WINDOW_MS)).toBe('ready')
      await Bun.sleep(start + START_WINDOW_MS + 250 - Date.now())
      expect(isAlive(spawn.child!.pid)).toBe(true)
    } finally {
      await stop(spawn)
    }
  })

  it('a readyWhen timeout sends SIGTERM first, and SIGKILL to what ignores it', async () => {
    const prev = process.env['VX_RUN_KILL_GRACE']
    process.env['VX_RUN_KILL_GRACE'] = '300ms'
    const heard = path.join(dir, 'heard')
    // Each shell sets its trap before the deadline only if the window
    // outlasts its start: a SIGTERM that came first killed the polite one
    // untrapped, and passed the deaf one by TERM (M-23).
    const polite = runPersistent({
      command: `trap 'echo t > ${heard}; exit 0' TERM; sleep 30 & wait`,
      cwd: dir,
      env: env(),
      readyWhen: 'never',
      timeoutMs: START_WINDOW_MS,
    })
    const deaf = runPersistent({
      command: `trap '' TERM; exec sleep 30`,
      cwd: dir,
      env: env(),
      readyWhen: 'never',
      timeoutMs: START_WINDOW_MS,
    })
    try {
      await Promise.allSettled([polite.ready, deaf.ready])
      await polite.child!.exited
      expect(await Bun.file(heard).exists()).toBe(true)
      // `signalCode` is set when Bun reaps the child, after the kernel says
      // dead: read right after `waitForDead` it was null 4 times in 50 (M-32).
      const died = await Promise.race([
        deaf.child!.exited.then(() => deaf.child!.signalCode),
        Bun.sleep(3_000).then(() => 'still running'),
      ])
      expect(died).toBe('SIGKILL')
    } finally {
      if (prev === undefined) delete process.env['VX_RUN_KILL_GRACE']
      else process.env['VX_RUN_KILL_GRACE'] = prev
      polite.child!.kill('SIGKILL')
      deaf.child!.kill('SIGKILL')
    }
  })
})

describe('runCommand — the rows its sweep asked for', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-runcmd-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('a missing working directory is a spawn failure, not a missing sh', async () => {
    const r = await runCommand({
      command: 'true',
      cwd: path.join(dir, 'gone'),
      env: { PATH: process.env.PATH ?? '' },
    })
    expect([r.exitCode, r.spawnFailed, r.stderr.includes('failed to spawn task')]).toEqual([
      127,
      true,
      true,
    ])
    expect(r.stderr).not.toContain('Install a POSIX sh')
    // Bun's own text blames `sh` (`posix_spawn 'sh'`): the line names the
    // directory that is missing instead, as the frame's first line.
    expect(r.stderr).toBe(
      `[vx] failed to spawn task: its working directory ${path.join(dir, 'gone')} does not exist\n`,
    )
  })

  // A command (its forwarded args folded in) is ONE argument to `sh -c`,
  // capped at 128 KiB on Linux, far below the argv total: the frame said
  // only E2BIG, which reads as "too many files" and names no fix.
  it('a command too long to spawn says what the limit is and how to get under it', async () => {
    const r = await runCommand({
      command: `true ${'x'.repeat(3_000_000)}`,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect([r.exitCode, r.spawnFailed]).toEqual([127, true])
    expect(r.stderr).toContain('E2BIG')
    expect(r.stderr).toContain('the command, with the args after --, is 2930 KiB')
  })

  // Over 128 KiB but under the argv total, the spawn succeeds and the exec
  // in the child fails: Linux's measuring helper said only "cannot exec the
  // task's shell", and the frame blamed a command missing from PATH.
  it("a command over one argument's limit, under the total, says the limit too", async () => {
    // As a run asks: it keeps no stderr of its own.
    const r = await runCommand({
      command: `true ${'x'.repeat(150_000)}`,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      capture: { stdout: false, stderr: false },
    })
    // macOS has no per-argument cap (MAX_ARG_STRLEN is Linux's), only the
    // 1 MiB total: there the same command runs.
    if (process.platform !== 'linux') {
      expect([r.exitCode, r.spawnFailed]).toEqual([0, undefined])
      return
    }
    expect([r.exitCode, r.spawnFailed]).toEqual([127, true])
    expect(r.stderr).toContain('E2BIG')
    expect(r.stderr).toContain('the command, with the args after --, is 147 KiB')
    // CONTROL: one just under the limit runs.
    const ok = await runCommand({
      command: `true ${'x'.repeat(120_000)}`,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
    })
    expect([ok.exitCode, ok.spawnFailed]).toEqual([0, undefined])
  })

  // The limit counts the environment too: a task's `define` of 4.4 MB
  // failed with a line blaming its 1 KiB command.
  it('an environment too large to spawn is named, not the command', async () => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '' }
    for (let i = 0; i < 20_000; i++) env[`V${i}`] = 'x'.repeat(200)
    env['HUGE_ONE'] = 'y'.repeat(32_000) // past a CI runner's PATH (1 KiB), under Linux's 128 KiB per entry
    const r = await runCommand({ command: 'true', cwd: dir, env })
    expect([r.exitCode, r.spawnFailed]).toEqual([127, true])
    expect(r.stderr).toContain('E2BIG')
    // 20,000 entries of ~207 bytes, HUGE_ONE's 31 KiB, and PATH.
    expect(r.stderr).toMatch(/the task environment is 40[5-9]\d KiB in 20002 variables/)
    expect(r.stderr).toContain('largest HUGE_ONE')
    expect(r.stderr).not.toContain('the command,')
  })

  it('one environment entry too large to spawn is named, for a server too', async () => {
    const spawn = runPersistent({
      command: `true ${'x'.repeat(1000)}`,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', BLOB: 'z'.repeat(3_000_000) },
    })
    const err = await spawn.ready.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect((err as Error).message).toContain('E2BIG')
    expect((err as Error).message).toContain('largest BLOB at 2930 KiB')
    expect((err as Error).message).not.toContain('the command,')
  })

  // A server's command is one argument too; its refusal said only E2BIG.
  it('a server command too long to spawn says what the limit is', async () => {
    const spawn = runPersistent({
      command: `true ${'x'.repeat(3_000_000)}`,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
    })
    const err = await spawn.ready.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(PersistentReadyError)
    expect((err as PersistentReadyError).reason).toBe('spawn')
    expect((err as Error).message).toContain('E2BIG')
    expect((err as Error).message).toContain('the command, with the args after --, is 2930 KiB')
  })

  it('a timed-out command returns only once its group is gone', async () => {
    // The shell dies on the timeout's TERM; its child ignores it. runCommand
    // waits out the grace for the group, then SIGKILLs what is left. The
    // child inherits the ignore at fork: a trap set inside a new sh raced
    // the 100 ms timeout on a slow macOS runner and the group died at 142.
    // The outer shell's own trap raced it too (a 300 ms start: 106 ms,
    // M-23), so the deadline is one a shell's start meets.
    const prev = process.env['VX_RUN_KILL_GRACE']
    process.env['VX_RUN_KILL_GRACE'] = '400ms'
    try {
      const r = await runCommand({
        command: `trap "" TERM; sleep 30 & trap - TERM; wait`,
        cwd: dir,
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: START_WINDOW_MS,
      })
      expect(r.timedOut).toBe(true)
      expect(r.durationMs).toBeGreaterThanOrEqual(START_WINDOW_MS + 400)
    } finally {
      if (prev === undefined) delete process.env['VX_RUN_KILL_GRACE']
      else process.env['VX_RUN_KILL_GRACE'] = prev
    }
  }, 30_000)

  it('a timed-out command that traps the TERM and exits 0 exits non-zero', async () => {
    // A DTE worker read the 0 as a pass and said so (2026-10-25): a
    // timeout is a failure for every executor built on the runner.
    const r = await runCommand({
      command: `trap 'exit 0' TERM; echo up; sleep 30 & wait`,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs: START_WINDOW_MS,
      onStdout: () => {},
    })
    expect([r.timedOut, r.exitCode]).toEqual([true, signalExitCode('SIGTERM')])
  }, 30_000)

  it('a finished command is struck from the guard: what it left runs past a vx kill -9', async () => {
    const runner = path.resolve(import.meta.dir, '..', 'src', 'exec', 'runner.ts')
    const script = `
        const { runCommand } = await import(${JSON.stringify(runner)})
        await runCommand({
          command: '(sleep 1; echo late > late.txt) >/dev/null 2>&1 & echo up > up.txt',
          cwd: ${JSON.stringify(dir)},
          env: { PATH: process.env.PATH ?? '' },
        })
        // Strikes go to the guard once per turn, beside the turn's others.
        await new Promise((r) => setImmediate(r))
        process.kill(process.pid, 'SIGKILL')
      `
    const proc = Bun.spawn([process.execPath, '-e', script], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    expect(await proc.exited).toBe(137)
    expect(await Bun.file(path.join(dir, 'up.txt')).exists()).toBe(true)
    await Bun.sleep(2_000)
    expect(await Bun.file(path.join(dir, 'late.txt')).exists()).toBe(true)
  }, 30_000)
})

// Bun's `'pipe'` is a socketpair, and Linux opens `/dev/stdout` through
// `/proc/self/fd/1`, which a socket refuses: `echo x > /dev/stdout` failed
// "No such device or address" in every task (X-113). macOS dups the
// descriptor instead, so the rows hold there with or without the fix.
describe("a task's stdout and stderr are pipes it can open by path", () => {
  const env = { PATH: process.env.PATH ?? '' }
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-runner-pipes-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('runCommand: a write to /dev/stdout and a tee to /dev/stderr succeed', async () => {
    const r = await runCommand({
      command: 'echo x > /dev/stdout; echo y | tee /dev/stderr',
      cwd,
      env,
    })
    expect({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({
      exitCode: 0,
      stdout: 'x\ny\n',
      stderr: 'y\n',
    })
  })

  it('runPersistent: a server announcing itself on /dev/stdout becomes ready', async () => {
    const live: string[] = []
    const spawn = runPersistent({
      command: 'echo Listening > /dev/stdout && exec sleep 30',
      cwd,
      env,
      readyWhen: 'Listening',
      onStdout: (c) => live.push(c),
    })
    try {
      await spawn.ready
      expect(live.join('')).toBe('Listening\n')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  })

  // stdin too: a server's is a pipe vx holds open (schema.md), and Bun's
  // socketpair refused `/dev/stdin` by path, so a server that read it
  // failed at once instead of blocking until vx ends.
  // No `timeout(1)`: macOS has none. A background job's stdin is /dev/null
  // unless redirected, hence fd 3; still blocked after a second, it ends
  // by the kill (143), where a refused open exits 1.
  it('runPersistent: a server reading /dev/stdin by path blocks on it', async () => {
    const live: string[] = []
    const spawn = runPersistent({
      command:
        'echo up; exec 3<&0; cat /dev/stdin <&3 & c=$!; sleep 1; kill $c; wait $c 2>/dev/null; echo rc=$?; exec sleep 30',
      cwd,
      env,
      readyWhen: 'rc=',
      onStdout: (c) => live.push(c),
      onStderr: (c) => live.push(c),
    })
    try {
      await spawn.ready
      expect(live.join('')).toBe('up\nrc=143\n')
    } finally {
      spawn.child!.kill('SIGKILL')
      await spawn.child!.exited
    }
  })

  // The guard (kill-tree.ts) is spawned between a first task's pipes and
  // its own spawn, and lives as long as vx: a write end it inherited held
  // that task's stdout open, and its reader waited out the drain bound.
  it("the first task's output ends at its exit: no long-lived spawn holds its write end", async () => {
    const runner = path.resolve(import.meta.dir, '..', 'src', 'exec', 'runner.ts')
    const script = `
      const { runCommand } = await import(${JSON.stringify(runner)})
      const r = await runCommand({ command: 'echo hi', cwd: ${JSON.stringify(cwd)}, env: { PATH: process.env.PATH ?? '' } })
      process.stdout.write(JSON.stringify({ stdout: r.stdout, stderr: r.stderr }))
    `
    const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit' })
    const out = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    expect(JSON.parse(out)).toEqual({ stdout: 'hi\n', stderr: '' })
  })

  // Found by fstat, not /proc/self/fd: under vx's sandbox /proc is
  // another pid namespace's. A set, not a count: a descriptor an earlier
  // row left closing closed inside the window and hid nothing but read as
  // two fewer (macOS CI).
  const openFds = (): Set<number> => {
    const open = new Set<number>()
    for (let fd = 0; fd < 1024; fd++) {
      try {
        fstatSync(fd)
        open.add(fd)
      } catch {
        // not open
      }
    }
    return open
  }

  // The spare's `cd` into a missing directory returned before the watch
  // was stopped: its timer then read all of /proc every 250 ms for the
  // rest of the run, each read a descriptor open for a moment, and the
  // count below read one off when a look landed on it (CI, 2026-11-13).
  it('a task whose directory is gone leaves no tree watched', async () => {
    // The first call starts the spares the second runs on.
    await runCommand({ command: 'true', cwd, env })
    const failed = await runCommand({ command: 'true', cwd: path.join(cwd, 'missing'), env })
    expect(failed.spawnFailed).toBe(true)
    expect(watchedTrees()).toBe(0)
  })

  it('every descriptor a task took is closed after it: plain, cut, spawn-failed, persistent', async () => {
    await runCommand({ command: 'true', cwd, env })
    // The spare shells that call started hold their pipes once spawned:
    // awaited, not slept for, since the spawn is on a thread of its own.
    await sparesSettled()
    await Bun.sleep(50)
    const before = openFds()
    for (let i = 0; i < 20; i++) await runCommand({ command: 'echo a; echo b >&2', cwd, env })
    // The drain bound cancels the readers while a backgrounded child holds the pipe.
    const cut = await runCommand({ command: 'sleep 2 & echo up', cwd, env })
    expect(cut.stderr).toContain(POST_EXIT_CUT_LINE)
    const failed = await runCommand({ command: 'true', cwd: path.join(cwd, 'missing'), env })
    expect(failed.spawnFailed).toBe(true)
    const spawn = runPersistent({ command: 'echo up; exec sleep 30', cwd, env, readyWhen: 'up' })
    await spawn.ready
    spawn.child!.kill('SIGKILL')
    await spawn.child!.exited
    await sparesSettled()
    await Bun.sleep(50)
    // By count: a spare taken is replaced by one on other descriptors.
    expect(openFds().size).toBe(before.size)
  }, 30_000)
})

// A task's stdout and stderr are two pipes, merged in the order vx reads
// them. dash writes `sh: 1: cannot open /dev/tty: …` in several writes,
// the newline last, and a stdout write between them landed inside the
// line: `sh: /dev/ttyNO-TTY\n\n` (CI, 2026-10-29). A stream's output waits
// while the other's line is open, so no line holds bytes of both.
describe('lineEnds — one stream never writes into the other’s open line', () => {
  const merged = () => {
    const got: [string, string][] = []
    const ends = lineEnds(
      (t) => got.push(['out', t]),
      (t) => got.push(['err', t]),
    )
    return { got, ends }
  }

  it('holds stdout while a stderr line is open and lets it go when that line ends', () => {
    const { got, ends } = merged()
    ends.onStderr!('sh: 1: ')
    ends.onStdout!('NO-TTY\n')
    ends.onStderr!('cannot open /dev/tty')
    ends.onStderr!(': No such device\n')
    ends.end()
    expect(got).toEqual([
      ['err', 'sh: 1: '],
      ['err', 'cannot open /dev/tty'],
      ['err', ': No such device\n'],
      ['out', 'NO-TTY\n'],
    ])
  })

  it('lets the held stream go at the open line’s last newline, the rest of its chunk after', () => {
    const { got, ends } = merged()
    ends.onStdout!('build ')
    ends.onStderr!('warn\n')
    ends.onStdout!('done\nnext ')
    ends.onStderr!('again\n')
    ends.onStdout!('line\n')
    ends.end()
    expect(got).toEqual([
      ['out', 'build '],
      ['out', 'done\n'],
      ['err', 'warn\n'],
      ['out', 'next '],
      ['out', 'line\n'],
      ['err', 'again\n'],
    ])
  })

  // A newline added here was the held stream's own text: a hit replays
  // each stream to its own descriptor, and `2> log` read one the task
  // never wrote (secret-mask.test.ts, CI 2026-10-29).
  it('a line still open at the end lets the held stream go as written', () => {
    const { got, ends } = merged()
    ends.onStderr!('prompt? ')
    ends.onStdout!('out\n')
    ends.end()
    expect(got).toEqual([
      ['err', 'prompt? '],
      ['out', 'out\n'],
    ])
    // Nothing held: the end adds nothing.
    const control = merged()
    control.ends.onStdout!('half')
    control.ends.end()
    expect(control.got).toEqual([['out', 'half']])
  })

  it('a stream alone is never held', () => {
    const { got, ends } = merged()
    ends.onStdout!('a')
    ends.onStdout!('b\nc')
    expect(got).toEqual([
      ['out', 'a'],
      ['out', 'b\nc'],
    ])
  })

  it('what waits is bounded: past OPEN_LINE_HOLD_CHARS it goes as written', () => {
    const { got, ends } = merged()
    ends.onStderr!('waiting')
    const big = 'x'.repeat(OPEN_LINE_HOLD_CHARS)
    ends.onStdout!(big)
    expect(got).toEqual([['err', 'waiting']])
    ends.onStdout!('y')
    expect(got).toEqual([
      ['err', 'waiting'],
      ['out', `${big}y`],
    ])
    ends.end()
  })

  it('and in time: held OPEN_LINE_WAIT_MS, it goes as written', async () => {
    const { got, ends } = merged()
    ends.onStderr!('compiling…')
    ends.onStdout!('progress\n')
    expect(got).toEqual([['err', 'compiling…']])
    await Bun.sleep(OPEN_LINE_WAIT_MS * 4)
    expect(got).toEqual([
      ['err', 'compiling…'],
      ['out', 'progress\n'],
    ])
    ends.end()
  })

  it('what waits at the exit goes before runCommand returns', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-lines-'))
    try {
      const got: string[] = []
      await runCommand({
        command: "printf 'prompt? ' >&2; sleep 0.01; echo out",
        cwd,
        env: { PATH: process.env.PATH ?? '' },
        onStdout: (t) => got.push(t),
        onStderr: (t) => got.push(t),
      })
      // Read at once: the wait's timer would bring it after the capture was stored.
      expect(got.join('')).toBe('prompt? out\n')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('a task writing a stderr line in pieces, stdout between them, shows each line whole', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-lines-'))
    try {
      const got: [string, string][] = []
      // `sleep` orders the writes across the two pipes, as dash's
      // back-to-back writes landed on CI. The bound is lengthened so the
      // hold, not its bound, is what is driven: on a loaded macOS runner
      // the two sleeps outlasted 50 ms and the line went unbroken.
      process.env['VX_TEST_OPEN_LINE_WAIT'] = '5s'
      const result = await runCommand({
        command:
          "printf 'sh: 1: ' >&2; sleep 0.01; printf 'NO-TTY\\n'; sleep 0.01; " +
          "printf 'cannot open /dev/tty\\n' >&2; printf 'after\\n'",
        cwd,
        env: { PATH: process.env.PATH ?? '' },
        onStdout: (t) => got.push(['out', t]),
        onStderr: (t) => got.push(['err', t]),
      })
      delete process.env['VX_TEST_OPEN_LINE_WAIT']
      expect(result.exitCode).toBe(0)
      // Each line and the streams that wrote into it.
      const lines: { text: string; from: Set<string> }[] = [{ text: '', from: new Set() }]
      for (const [from, text] of got)
        for (const [i, piece] of text.split('\n').entries()) {
          if (i > 0) lines.push({ text: '', from: new Set() })
          if (piece.length === 0) continue
          lines.at(-1)!.text += piece
          lines.at(-1)!.from.add(from)
        }
      expect(lines.filter((l) => l.from.size > 1).map((l) => l.text)).toEqual([])
      expect(lines.map((l) => l.text).filter((t) => t !== '')).toContain('NO-TTY')
      expect(
        got
          .filter(([from]) => from === 'err')
          .map(([, t]) => t)
          .join('')
          .replaceAll('\n', ''),
      ).toBe('sh: 1: cannot open /dev/tty')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

// The spawn is awaited off the thread, so a stop can land between the
// child's start and its entry in the live set: the stop swept a set
// without it, and the command ran out its full length, the run waiting on
// it with the flush and every teardown (plugin-teardown, CI 2026-11-04).
describe('a stop that lands while the spawn is awaited', () => {
  it('still stops the command', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-late-stop-'))
    try {
      const stop = new AbortController()
      stop.abort('SIGINT')
      const t0 = Date.now()
      const r = await runCommand({
        command: 'sleep 30',
        cwd,
        env: { PATH: process.env.PATH ?? '' },
        liveChildren: new Set(),
        signal: stop.signal,
      })
      expect([r.signal, Date.now() - t0 < 10_000]).toEqual(['SIGINT', true])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }, 30_000)

  // The shell died of the late stop while a trap in its group still ran its
  // cleanup; the run took the shell's exit as the task's end and exited, and
  // the cleanup was cut short (conformance, group-sigterm-leaves-task-its-cleanup,
  // 2 runs in 12 under load).
  // Linux only: elsewhere the task's pipes are Bun's, so its spawn stays on
  // this thread and no stop can land while it is awaited.
  it.skipIf(process.platform !== 'linux')(
    "waits for the task's group, as a stop that found it live does",
    async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-late-stop-'))
      const stop = new AbortController()
      // The cleanup outlasts a 200 ms grace, which another file in the same
      // process may have set (cache-hygiene.test.ts): CI ran it first.
      const grace = process.env['VX_RUN_KILL_GRACE']
      process.env['VX_RUN_KILL_GRACE'] = '5s'
      const spawnOff = spawnOffModule.spawnOff
      // The stop lands once the task runs, before its spawn's answer.
      const spy = spyOn(spawnOffModule, 'spawnOff').mockImplementation(async (o) => {
        const child = await spawnOff(o)
        while (!existsSync(path.join(cwd, 'ready'))) await Bun.sleep(5)
        stop.abort('SIGTERM')
        return child
      })
      try {
        await runCommand({
          command:
            "(trap 'sleep 0.3; echo cleaned > cleaned.txt; exit 0' TERM; touch ready; while :; do sleep 0.05; done); true",
          cwd,
          // A name sh sets itself: a fresh spawn, not a spare (warm-shell.ts).
          env: { PATH: process.env.PATH ?? '', SHLVL: '1' },
          liveChildren: new Set(),
          signal: stop.signal,
        })
        expect(existsSync(path.join(cwd, 'cleaned.txt'))).toBe(true)
      } finally {
        if (grace === undefined) delete process.env['VX_RUN_KILL_GRACE']
        else process.env['VX_RUN_KILL_GRACE'] = grace
        spy.mockRestore()
        await rm(cwd, { recursive: true, force: true })
      }
    },
    30_000,
  )
})

// A busy scheduler read what a heavy task left buffered 30 ms past the bound
// and cut it as a leftover: 11-14 of 16 tasks printing 0.3-5 MB went unsaved
// on a cold run once the reader thread queued chunks (#5466).
describe('drainOrAbort', () => {
  const withBound = async <T>(f: () => Promise<T>): Promise<T> => {
    process.env['VX_TEST_POST_EXIT_DRAIN'] = '40ms'
    try {
      return await f()
    } finally {
      delete process.env['VX_TEST_POST_EXIT_DRAIN']
    }
  }
  it('does not judge a bound the scheduler spent blocked', () =>
    withBound(async () => {
      const streams = (async () => {
        await Bun.sleep(5)
        const t = performance.now()
        while (performance.now() - t < 120);
        await Bun.sleep(10)
      })()
      expect(await drainOrAbort(streams, new AbortController(), { chars: 0 })).toBe(false)
    }))
  // Under load (load 17 on 4 cores) timers fired seconds late five times
  // in a row: the old count of five re-arms ran out and a heavy task's
  // last chunks were cut, unsaved, 1 run in 10.
  it('does not judge eight blocked bounds in a row', () =>
    withBound(async () => {
      const streams = (async () => {
        for (let i = 0; i < 8; i++) {
          await Bun.sleep(5)
          const t = performance.now()
          while (performance.now() - t < 120);
        }
        await Bun.sleep(10)
      })()
      expect(await drainOrAbort(streams, new AbortController(), { chars: 0 })).toBe(false)
    }))
  // Under strace on CI the reader thread took the EOF of `true` past the
  // bound: no process held the pipe, yet the task was cut as a leftover's
  // and went unsaved (2026-11-22, read-once.unsafe.test.ts).
  it('waits on a reader that is only behind: no writer is left', () =>
    withBound(async () => {
      const ac = new AbortController()
      const left = async () => false
      expect(await drainOrAbort(Bun.sleep(400), ac, { chars: 0 }, undefined, left)).toBe(false)
      expect(ac.signal.aborted).toBe(false)
    }))
  // A loaded Mac fired each 40 ms timer over 60 ms late, every one judged
  // a blocked bound, and a reader that ended at 400 ms won the race (CI,
  // 2026-12-02). Blocked here on purpose, the streams end only at the cut.
  it('cuts all the same while a writer is left', () =>
    withBound(async () => {
      const ac = new AbortController()
      const left = async () => true
      const streams = (async () => {
        for (let i = 0; i < 3; i++) {
          await Bun.sleep(5)
          const t = performance.now()
          while (performance.now() - t < 120);
        }
        await new Promise<void>((resolve) => ac.signal.addEventListener('abort', () => resolve()))
      })()
      expect(await drainOrAbort(streams, ac, { chars: 0 }, undefined, left)).toBe(true)
    }))
  it.skipIf(process.platform !== 'linux')(
    "a task's pipes say whether a writer is left",
    async () => {
      const at = async (command: string): Promise<boolean> => {
        const pipes = new TaskPipes()
        const proc = Bun.spawn(['sh', '-c', command], {
          stdio: ['ignore', ...(pipes.stdio as [number, number])],
        })
        pipes.spawned()
        const streams = pipes.streams(proc) as ReadableStream<Uint8Array>[]
        await proc.exited
        const left = await pipes.writersLeft()
        await Promise.all(streams.map((s) => s.cancel()))
        return left
      }
      expect(await at('sleep 2 & exit 0')).toBe(true)
      expect(await at('exec >&- 2>&-; exit 0')).toBe(false)
    },
  )
  it('cuts readers still open a whole free bound later', () =>
    withBound(async () => {
      const ac = new AbortController()
      expect(await drainOrAbort(Bun.sleep(400), ac, { chars: 0 })).toBe(true)
      expect(ac.signal.aborted).toBe(true)
    }))
  // A first fix waited while text kept coming, and a leftover that logs
  // every 50 ms held the run until vx was killed.
  it.skipIf(process.platform !== 'linux')(
    'a leftover that keeps printing is cut at the bound all the same',
    () =>
      withBound(async () => {
        const t = performance.now()
        const r = await runCommand({
          command: '(for i in $(seq 1 100); do echo tick; sleep 0.02; done) & echo up',
          cwd: os.tmpdir(),
          env: { PATH: process.env['PATH'] ?? '' },
        })
        expect([r.exitCode, r.leftRunning, r.stderr.includes(POST_EXIT_CUT_LINE.trim())]).toEqual([
          0,
          true,
          true,
        ])
        expect(performance.now() - t).toBeLessThan(1500)
      }),
  )
  // `vx run … | slow-tool`: vx's own stdout held the readers (out-pace.ts)
  // past the bound, and an exited task lost its last lines and its save.
  it.skipIf(process.platform !== 'linux')(
    'a reader held back by a slow stdout of vx is no leftover',
    () =>
      withBound(async () => {
        const stdout = new EventEmitter()
        let held = false
        const r = await runCommand({
          command: 'seq 1 30000; echo END',
          cwd: os.tmpdir(),
          env: { PATH: process.env['PATH'] ?? '' },
          onStdout: () => {
            if (held) return
            held = true
            noteWrite(stdout, false)
            setTimeout(() => stdout.emit('drain'), 600)
          },
        })
        expect([
          r.exitCode,
          r.leftRunning === true,
          r.stdout.trimEnd().endsWith('30000\nEND'),
        ]).toEqual([0, false, true])
      }),
  )
  // Ctrl-C with vx's own reader stopped (`vx run … | less`, paused): the
  // stopped task's readers waited on the paced stdout, and the run with them.
  it.skipIf(process.platform !== 'linux')('a stopped task does not wait on a paced stdout', () =>
    withBound(async () => {
      const stdout = new EventEmitter()
      const stop = new AbortController()
      const t = performance.now()
      let pid = 0
      const r = await runCommand({
        command: 'seq 1 300000; sleep 10',
        cwd: os.tmpdir(),
        env: { PATH: process.env['PATH'] ?? '' },
        signal: stop.signal,
        onSpawn: (p) => (pid = p),
        onStdout: () => {
          noteWrite(stdout, false)
          // As the run's stop does: abort, then signal the task's group.
          setTimeout(() => {
            stop.abort()
            process.kill(-pid, 'SIGINT')
          }, 100)
        },
      })
      stdout.emit('close')
      expect(r.exitCode).not.toBe(0)
      expect(performance.now() - t).toBeLessThan(3000)
    }),
  )
})
