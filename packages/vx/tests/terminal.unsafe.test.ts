// A vx on a real pseudo-terminal. Unsafe: macOS's sandbox (seatbelt)
// refuses to open a pty ("Failed to open PTY", darwin CI 2026-09-24), so
// a sandboxed shard cannot host these rows; Linux's bwrap allows it.
import { realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
/** termios `c_lflag` ECHO: the same bit on Linux and macOS. */
const ECHO = 0o10

// turborepo#12502: a task that touched the terminal hung the run when the
// runner itself sat on one (stopped by SIGTTIN/SIGTTOU, or blocked reading
// keys nobody typed). vx starts each task in its own session with no
// controlling terminal, so /dev/tty cannot be opened at all. The run here
// sits on a real pseudo-terminal: without that, "no terminal" is true of
// any CI box and proves nothing.
describe('a task under a vx that runs on a terminal', () => {
  it('cannot open /dev/tty, fails that open at once, and the run completes', async () => {
    const root = await makeWorkspace({ prefix: 'vx-runner-tty-' })
    try {
      await addProject(root, 'app', {
        config: `
          export default {
            tasks: {
              probe: {
                exec: {
                  // One pipe: dash writes its refusal in three writes and the
                  // newline last, so on two pipes NO-TTY could land before
                  // that newline and glue onto the refusal's line (CI, PR #4867).
                  command: 'exec 2>&1; if stty -echo < /dev/tty; then echo HAD-TTY; else echo NO-TTY; fi; head -c1 < /dev/tty; echo AFTER-READ',
                },
              },
            },
          }
        `,
      })
      let screen = ''
      const proc = Bun.spawn([process.execPath, BIN, 'run', 'app#probe', '--output-logs=full'], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: {
          data: (_term, data) => {
            screen += new TextDecoder().decode(data)
          },
        },
      })
      const code = await proc.exited
      proc.terminal?.close()
      // The echoed command line (`<dir> $ …`) holds every marker, so the task's own
      // output is read as whole lines.
      const lines = screen.split(/\r?\n/)
      expect({
        code,
        answers: lines.filter((l) => ['HAD-TTY', 'NO-TTY', 'AFTER-READ'].includes(l)),
        refusals: lines.filter((l) => l.includes('/dev/tty') && !/^(\S+ )?\$ /.test(l)).length,
      }).toEqual({ code: 0, answers: ['NO-TTY', 'AFTER-READ'], refusals: 2 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// `exec.interactive` (Turbo #1235, Nx #8269): on a terminal the task gets
// vx's own stdin, stdout and stderr, and a typed line reaches it.
describe('an interactive task under a vx on a terminal', () => {
  const PROBE =
    '[ -t 0 ] && echo IN-TTY; [ -t 1 ] && echo OUT-TTY; echo ASKING; read line; echo "got:[$line]"'

  const onTerminal = async (config: string, task: string) => {
    const root = await makeWorkspace({ prefix: 'vx-interactive-tty-' })
    try {
      await addProject(root, 'app', { config })
      let screen = ''
      let typed = false
      const proc = Bun.spawn([process.execPath, BIN, 'run', task, '--output-logs=full'], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: {
          data: (term, data) => {
            screen += new TextDecoder().decode(data)
            // Typed once the task asks: a line typed earlier would sit in
            // the terminal's queue and prove nothing about the hand-over.
            if (!typed && /^ASKING\r?$/m.test(screen)) {
              typed = true
              term.write('hello\r')
            }
          },
        },
      })
      // No echo: the kernel echoes the typed line into vx's output wherever
      // its write has reached: the control row's `got:[]` read `gothello:[]`
      // (2026-10-08). A reader still gets the line.
      proc.terminal!.localFlags &= ~ECHO
      // A vx that never hands the line over waits on it for good: stopped,
      // so a failing row fails in seconds and leaves no server behind.
      const stop = setTimeout(() => proc.kill('SIGTERM'), 8_000)
      const code = await proc.exited
      clearTimeout(stop)
      proc.terminal?.close()
      const lines = screen.split(/\r?\n/)
      return {
        code,
        answers: lines.filter((l) => /^(IN-TTY|OUT-TTY|got:\[.*\])$/.test(l)),
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  it('reads what is typed, on the terminal itself', async () => {
    const config = `export default { tasks: { ask: { exec: { command: ${JSON.stringify(PROBE)}, interactive: true } } } }`
    expect(await onTerminal(config, 'app#ask')).toEqual({
      code: 0,
      answers: ['IN-TTY', 'OUT-TTY', 'got:[hello]'],
    })
  }, 30_000)

  it('a server holds it too, and the run ends when it exits', async () => {
    const config = `export default { tasks: { dev: { exec: { command: ${JSON.stringify(PROBE)}, interactive: true, persistent: {} } } } }`
    expect(await onTerminal(config, 'app#dev')).toEqual({
      code: 0,
      answers: ['IN-TTY', 'OUT-TTY', 'got:[hello]'],
    })
  }, 30_000)

  // CONTROL: the same command undeclared reads end of input at once.
  // Asked again on each save, the question took the lines typed for the server.
  it('under vx watch a prompt a server waits for asks once, and the server keeps the lines', async () => {
    const root = await makeWorkspace({ prefix: 'vx-interactive-watch-' })
    try {
      const dir = await addProject(root, 'app', {
        config: `export default { tasks: {
          ask: { exec: { command: 'echo ASKING; read a; echo "ask:[$a]"', interactive: true } },
          dev: { dependsOn: ['ask'], exec: { command: 'echo UP; while read l; do echo "dev:[$l]"; done', interactive: true, persistent: {} } },
          build: { exec: { command: 'cat src/a > out' }, inputs: { files: ['src/**'] }, outputs: { files: ['out'] }, cache: true },
        } }`,
        files: { 'src/a': '1\n', '.gitignore': 'out\n' },
      })
      let screen = ''
      const proc = Bun.spawn([process.execPath, BIN, 'watch', 'build', 'dev', '--all'], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: { data: (_t, data) => void (screen += new TextDecoder().decode(data)) },
      })
      proc.terminal!.localFlags &= ~ECHO
      const shows = async (text: RegExp, times = 1): Promise<void> => {
        for (let i = 0; i < 400; i++) {
          if ((screen.match(text) ?? []).length >= times) return
          await Bun.sleep(25)
        }
        proc.kill('SIGTERM')
        throw new Error(`never shown ${times} times: ${text}\n${screen}`)
      }
      await shows(/^ASKING\r?$/gm)
      proc.terminal!.write('one\r')
      await shows(/^UP\r?$/gm)
      for (const [i, line] of ['two', 'three'].entries()) {
        await Bun.write(path.join(dir, 'src/a'), `${line}\n`)
        await shows(/changed app/g, i + 1)
        await Bun.sleep(500)
        proc.terminal!.write(`${line}\r`)
        await shows(new RegExp(`^dev:\\[${line}\\]\\r?$`, 'gm'))
      }
      proc.kill('SIGTERM')
      await proc.exited
      proc.terminal?.close()
      expect(screen.match(/^ASKING\r?$/gm)).toHaveLength(1)
      // Nor does its frame say again that it ran.
      expect(screen.match(/^└─ app#ask .*success/gm)).toHaveLength(1)
      expect(screen).toMatch(/^└─ app#ask .*kept/m)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 40_000)

  it('without the field the task reads no terminal', async () => {
    const config = `export default { tasks: { ask: { exec: { command: ${JSON.stringify(PROBE)} } } } }`
    expect(await onTerminal(config, 'app#ask')).toEqual({ code: 0, answers: ['got:[]'] })
  }, 30_000)

  // vx dies of a stopping signal (signals.ts) so a shell script running it
  // stops too, but dying skips Bun's exit, which puts back the terminal it
  // started with. A run that handed the terminal over exits instead: a
  // Ctrl-C'd task that had turned echo off left the shell typing blind.
  it('a Ctrl-C after the task turned echo off gives the terminal back with echo on', async () => {
    const root = await makeWorkspace({ prefix: 'vx-interactive-echo-' })
    try {
      await addProject(root, 'app', {
        config: `export default { tasks: { t: { exec: { command: 'echo "PTS=$(tty)"; stty -echo; echo ARMED; sleep 30', interactive: true } } } }`,
      })
      const echoOf = (pts: string): string =>
        // `stty -a` reads its stdin on Linux and macOS alike; `-F` is GNU's.
        Bun.spawnSync(['stty', '-a'], { stdin: Bun.file(pts) })
          .stdout.toString()
          .includes('-echo ')
          ? 'off'
          : 'on'
      let screen = ''
      let pts = ''
      let armed = ''
      const proc = Bun.spawn([process.execPath, BIN, 'run', 'app#t', '--output-logs=full'], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: {
          data: (term, data) => {
            screen += new TextDecoder().decode(data)
            if (pts === '' && /^ARMED\r?$/m.test(screen)) {
              pts = /^PTS=(\/dev\/\S+)/m.exec(screen)![1]!
              armed = echoOf(pts)
              term.write('\x03')
            }
          },
        },
      })
      const stop = setTimeout(() => proc.kill('SIGKILL'), 8_000)
      const code = await proc.exited
      clearTimeout(stop)
      const after = echoOf(pts)
      proc.terminal?.close()
      expect({ code, armed, after }).toEqual({ code: 130, armed: 'off', after: 'on' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// A task that holds the terminal and sets it raw, then dies without putting
// it back: vx left the user's terminal raw, with no echo and no Ctrl-C
// (2026-10-08). vx's stdout goes to a file: Bun puts the modes back at exit
// when stdout is the terminal, and only then. The modes are read with
// `stty -a` by a shell on the same pty before and after vx: Bun's
// `localFlags` did not see the task's change.
describe('a task that leaves the terminal raw', () => {
  const modesAround = async (command: string, interrupt: boolean | 2, persistent = false) => {
    const root = await makeWorkspace({ prefix: 'vx-tty-modes-' })
    try {
      const marker = path.join(root, 'raw.txt')
      const config = `export default { tasks: { ask: { exec: { command: ${JSON.stringify(command.replace('MARKER', marker))}, interactive: true${persistent ? ', persistent: {}' : ''} } } } }`
      await addProject(root, 'app', { config })
      const vx = `sh -c 'echo $$ > vx.pid; exec "$0" "$1" run app#ask > vx.out' "${process.execPath}" "${BIN}"`
      const proc = Bun.spawn(['sh', '-c', `stty -a > before.txt; ${vx}; stty -a > after.txt`], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: { data: () => {} },
      })
      if (interrupt) {
        const raw = () =>
          Bun.file(marker)
            .text()
            .catch(() => '')
        while ((await raw()) !== 'raw\n') await Bun.sleep(10)
        const pid = Number(await Bun.file(path.join(root, 'vx.pid')).text())
        process.kill(pid, 'SIGINT')
        if (interrupt === 2) {
          await Bun.sleep(100)
          process.kill(pid, 'SIGINT')
        }
      }
      const stop = setTimeout(() => proc.kill('SIGKILL'), 15_000)
      const code = await proc.exited
      clearTimeout(stop)
      proc.terminal?.close()
      // `pendin` aside: a BSD kernel (xnu's TIOCSETA) sets PENDIN whenever
      // canonical mode is switched back on, and it stays until a read.
      // Darwin CI read every row unrestored under a `stty -g` compare; this
      // cause is from the kernel's source, not a probe on a mac.
      const modes = async (name: string) =>
        (await Bun.file(path.join(root, name)).text())
          .split(/[\s;]+/)
          .filter((w) => w !== '' && w !== 'pendin' && w !== '-pendin')
          .join(' ')
      const before = await modes('before.txt')
      return {
        code,
        before: before.split(' ').includes('icanon'),
        restored: (await modes('after.txt')) === before,
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  it('gets its modes back when vx is interrupted', async () => {
    expect(await modesAround('stty raw -echo; echo raw > MARKER; sleep 30', true)).toEqual({
      code: 0,
      before: true,
      restored: true,
    })
  }, 30_000)

  it('a server gets its modes back when vx is interrupted', async () => {
    expect(await modesAround('stty raw -echo; echo raw > MARKER; sleep 30', true, true)).toEqual({
      code: 0,
      before: true,
      restored: true,
    })
  }, 30_000)

  // A second signal is "now": SIGKILL and exit, past the runner's own
  // restore, which runs when the task exits. Bun restores the modes it
  // started with only when vx's stdout is the terminal, so `> log` left
  // the user's shell with no echo.
  it('gets its modes back when vx is interrupted twice', async () => {
    expect(
      await modesAround(`trap '' INT; stty raw -echo; echo raw > MARKER; sleep 30`, 2),
    ).toEqual({ code: 0, before: true, restored: true })
  }, 30_000)

  it('gets its modes back when the task exits', async () => {
    expect(await modesAround('stty raw -echo', false)).toEqual({
      code: 0,
      before: true,
      restored: true,
    })
  }, 30_000)
})

// Every run needs git, so a workspace git does not track is refused before
// the picker asks: the menu came first and the refusal followed the choice.
describe('the picker outside a git work tree', () => {
  it('is never shown: the refusal comes first', async () => {
    // Canonical: vx names its cwd, and macOS's temp dir is a symlink.
    const root = await realpath(await makeWorkspace({ prefix: 'vx-picker-nogit-', git: false }))
    try {
      await addProject(root, 'app', {
        config: `export default { tasks: { build: { exec: { command: 'true' } } } }`,
      })
      let screen = ''
      const proc = Bun.spawn([process.execPath, BIN, 'run'], {
        cwd: root,
        // A ceiling at the fixture's parent: a temp dir inside some repo
        // must not lend the fixture its git.
        env: {
          ...process.env,
          CI: '',
          GITHUB_ACTIONS: '',
          NO_COLOR: '1',
          GIT_CEILING_DIRECTORIES: path.dirname(root),
        },
        // Wide enough for the temp path: a narrow terminal wraps the line.
        terminal: {
          cols: 300,
          data: (_term, data) => {
            screen += new TextDecoder().decode(data)
          },
        },
      })
      const stop = setTimeout(() => proc.kill('SIGTERM'), 8_000)
      const code = await proc.exited
      clearTimeout(stop)
      proc.terminal?.close()
      expect({ code, lines: screen.split(/\r?\n/).filter((l) => l !== '') }).toEqual({
        code: 1,
        lines: [
          `✗ vx run  vx requires git — ${root} is not inside a git work tree`,
          "  Run 'git init' in your workspace root",
          '  (git: fatal: not a git repository (or any of the parent directories): .git)',
        ],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// `vx last` prints the run's command as a line to paste: a run whose task
// came from the picker recorded `vx run -- x`, which opens the picker again
// and drops the choice.
describe('a task picked on a terminal', () => {
  it('is named in the command `vx last` replays', async () => {
    const root = await makeWorkspace({ prefix: 'vx-picker-tty-' })
    try {
      await addProject(root, 'app', {
        config: `export default { tasks: { build: { exec: { command: 'true' } } } }`,
      })
      let screen = ''
      let typed = false
      const proc = Bun.spawn([process.execPath, BIN, 'run', '--', 'x'], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: {
          data: (term, data) => {
            screen += new TextDecoder().decode(data)
            if (!typed && screen.includes('Pick a task [1-1]: ')) {
              typed = true
              term.write('1\r')
            }
          },
        },
      })
      const stop = setTimeout(() => proc.kill('SIGTERM'), 8_000)
      const code = await proc.exited
      clearTimeout(stop)
      proc.terminal?.close()
      const last = Bun.spawnSync([process.execPath, BIN, 'last'], {
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      expect({
        code,
        command: last.stdout
          .toString()
          .split('\n')
          .find((l) => l.startsWith('  command ')),
      }).toEqual({
        code: 0,
        command: expect.stringMatching(/^ {2}command +vx run app#build -- x$/),
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// `vx run > out.txt` on a terminal: the menu and prompt went to stdout, so
// they landed in the file and the terminal sat blank, waiting on a number.
describe('the picker with stdout redirected', () => {
  it('asks on the terminal, and only the run reaches the file', async () => {
    const root = await makeWorkspace({ prefix: 'vx-picker-redirect-' })
    try {
      await addProject(root, 'app', {
        config: `export default { tasks: { build: { exec: { command: 'echo BUILT' } } } }`,
      })
      let screen = ''
      let typed = false
      const proc = Bun.spawn(['sh', '-c', `"${process.execPath}" "${BIN}" run > out.txt`], {
        cwd: root,
        env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
        terminal: {
          data: (term, data) => {
            screen += new TextDecoder().decode(data)
            if (!typed && screen.includes('Pick a task [1-1]: ')) {
              typed = true
              term.write('1\r')
            }
          },
        },
      })
      const stop = setTimeout(() => proc.kill('SIGTERM'), 8_000)
      const code = await proc.exited
      clearTimeout(stop)
      proc.terminal?.close()
      const file = await Bun.file(path.join(root, 'out.txt')).text()
      expect({
        code,
        asked: screen.includes('1. app#build'),
        built: file.includes('BUILT'),
        menuInFile: file.includes('Pick a task'),
      }).toEqual({ code: 0, asked: true, built: true, menuInFile: false })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

// `--filter` scopes the menu as it scopes a bare task: the picker listed
// every project, and an anchored pick ran outside the filter.
describe('the picker under --filter', () => {
  it('lists only the selected projects and runs the pick', async () => {
    const root = await makeWorkspace({ prefix: 'vx-picker-filter-' })
    try {
      for (const name of ['alpha', 'beta']) {
        await addProject(root, name, {
          config: `export default { tasks: { build: { exec: { command: 'echo BUILT-${name}' } } } }`,
        })
      }
      let screen = ''
      let typed = false
      const proc = Bun.spawn(
        [process.execPath, BIN, 'run', '--filter', 'beta', '--output-logs=full'],
        {
          cwd: root,
          env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
          terminal: {
            data: (term, data) => {
              screen += new TextDecoder().decode(data)
              if (!typed && screen.includes('Pick a task [')) {
                typed = true
                term.write('1\r')
              }
            },
          },
        },
      )
      const stop = setTimeout(() => proc.kill('SIGTERM'), 8_000)
      const code = await proc.exited
      clearTimeout(stop)
      proc.terminal?.close()
      const lines = screen.split(/\r?\n/)
      expect({
        code,
        menu: lines.filter((l) => /^\s+\d+\. /.test(l)).map((l) => l.trim()),
        ran: lines.filter((l) => l.startsWith('BUILT-')),
      }).toEqual({ code: 0, menu: ['1. beta#build'], ran: ['BUILT-beta'] })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('a vx that paints its own output on a terminal', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-terminal-' })
    await addProject(root, 'app', {
      config: `
        export default {
          tasks: {
            fc: { exec: { command: 'echo "FC=[$FORCE_COLOR]"' } },
          },
        }
      `,
    })
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // A task's stdout is a pipe, so vx forces colour (2026-10-03,
  // reversing the nx#23259 stance) and strips it where it prints plain. A
  // task that writes its own output to a file sets FORCE_COLOR=0 itself.
  it('vx on a terminal sets FORCE_COLOR=1 for a task, and NO_COLOR keeps it unset', async () => {
    const env: Record<string, string> = { CI: '', GITHUB_ACTIONS: '' }
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== 'NO_COLOR' && k !== 'FORCE_COLOR' && k !== 'CI') env[k] = v
    }
    const onTerminal = async (extra: Record<string, string>) => {
      let screen = ''
      const proc = Bun.spawn([process.execPath, BIN, 'run', 'fc', '--all', '--output-logs=full'], {
        cwd: root,
        env: { ...env, ...extra },
        terminal: {
          data: (_term, data) => {
            screen += new TextDecoder().decode(data)
          },
        },
      })
      const code = await proc.exited
      proc.terminal?.close()
      return {
        code,
        painted: screen.includes('\x1b[38;2;'),
        task: /^FC=\[[^\]\r\n]*\]/m.exec(screen)?.[0],
      }
    }
    expect([await onTerminal({}), await onTerminal({ NO_COLOR: '1' })]).toEqual([
      { code: 0, painted: true, task: 'FC=[1]' },
      { code: 0, painted: false, task: 'FC=[]' },
    ])
  })
})
