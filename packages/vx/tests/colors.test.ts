import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { detectColors, paint } from '../src/ui/index.js'
import { restoreEnv } from './helpers/env.js'

describe('paint', () => {
  it('returns the bare text when colors are disabled', () => {
    expect(paint('error', 'hello', { enabled: false })).toBe('hello')
  })

  it('wraps a hue in a truecolor escape + reset when enabled', () => {
    const out = paint('error', 'hello', { enabled: true })
    expect(out.startsWith('\x1b[')).toBe(true)
    expect(out.endsWith('\x1b[0m')).toBe(true)
    expect(out).toContain('hello')
    expect(out).toMatch(/\[38;2;\d+;\d+;\d+m/)
  })

  it('layers bold with a hue', () => {
    const out = paint('ok', 'x', { enabled: true }, true)
    expect(out).toContain('\x1b[1m')
    expect(out).toMatch(/\[38;2;\d+;\d+;\d+m/)
  })

  it('strong is bold alone, muted dim alone', () => {
    expect(paint('strong', 'x', { enabled: true })).toBe('\x1b[1mx\x1b[0m')
    expect(paint('muted', 'x', { enabled: true })).toBe('\x1b[2mx\x1b[0m')
  })

  it('plain stays plain even when enabled', () => {
    expect(paint('plain', 'plain', { enabled: true })).toBe('plain')
  })

  // The footer's projects bar painted its empty dim remainder when every
  // project was in the run: an escape pair around no cell.
  it('paints no escape pair around empty text', () => {
    expect(paint('ok', '', { enabled: true }, true)).toBe('')
  })
})

// GitLab's job log and macOS's Terminal read `38;2;234;179;8` as five codes,
// 8 being "hidden": every word vx wrote in yellow was gone.
describe('24-bit colour', () => {
  const module = path.resolve(import.meta.dir, '..', 'src', 'ui', 'index.ts')
  const script = `
    const { paint } = await import(${JSON.stringify(module)})
    const { underlined } = await import(${JSON.stringify(path.join(path.dirname(module), 'theme.ts'))})
    const c = { enabled: true }
    console.log(paint('warn', 'x', c) + underlined(paint('ok', 'y', c), c))
  `
  const painted = (env: Record<string, string>): string => {
    const { COLORTERM: _, GITHUB_ACTIONS: __, FORCE_COLOR: ___, ...rest } = process.env
    return Bun.spawnSync([process.execPath, '-e', script], {
      env: { ...rest, ...env },
    }).stdout.toString()
  }

  it('goes only where the reader says it knows it; elsewhere 256 colours', () => {
    for (const env of [{}, { GITLAB_CI: 'true' }, { FORCE_COLOR: '1' }, { COLORTERM: 'yes' }]) {
      const out = painted(env as Record<string, string>)
      expect(out).not.toMatch(/[345]8;2;/)
      expect(out).toMatch(/\[38;5;\d+mx/)
    }
    for (const env of [
      { COLORTERM: 'truecolor' },
      { COLORTERM: '24bit' },
      { GITHUB_ACTIONS: 'true' },
      { FORCE_COLOR: '3' },
    ])
      expect(painted(env as Record<string, string>)).toContain('[38;2;234;179;8mx')
  })
})

describe('detectColors', () => {
  const orig = { ...process.env }

  const CI_VARS = [
    'CI',
    'GITHUB_ACTIONS',
    'GITLAB_CI',
    'BUILDKITE',
    'CIRCLECI',
    'TF_BUILD',
    'JENKINS_URL',
    'TEAMCITY_VERSION',
    'CODEBUILD_BUILD_ID',
    'BUILDER_OUTPUT',
  ]
  beforeEach(() => {
    delete process.env['NO_COLOR']
    delete process.env['FORCE_COLOR']
    delete process.env['CLICOLOR_FORCE']
    for (const v of CI_VARS) delete process.env[v]
  })

  afterEach(() => {
    restoreEnv(orig)
  })

  it('NO_COLOR forces off, even with FORCE_COLOR also set', () => {
    process.env['NO_COLOR'] = '1'
    process.env['FORCE_COLOR'] = '1'
    expect(detectColors({ isTTY: true } as NodeJS.WriteStream).enabled).toBe(false)
  })

  it('FORCE_COLOR forces on for non-TTY streams', () => {
    process.env['FORCE_COLOR'] = '1'
    expect(detectColors({ isTTY: false } as NodeJS.WriteStream).enabled).toBe(true)
  })

  // A CI log looks like the terminal: every CI paints its piped log, the
  // generic `CI` and the CIs that set none too (only four vendors did).
  it('paints a piped log on every CI, unless NO_COLOR or FORCE_COLOR=0', () => {
    const piped = { isTTY: false } as NodeJS.WriteStream
    process.env['TERM'] = 'xterm'
    const on = { TF_BUILD: 'True', JENKINS_URL: 'https://ci.example/', TEAMCITY_VERSION: '2025.1' }
    expect(
      CI_VARS.map((v) => {
        for (const c of CI_VARS) delete process.env[c]
        process.env[v] = on[v as keyof typeof on] ?? 'true'
        return detectColors(piped).enabled
      }),
    ).toEqual(CI_VARS.map(() => true))
    for (const c of CI_VARS) delete process.env[c]
    process.env['CI'] = 'false'
    expect(detectColors(piped).enabled).toBe(false)
    process.env['CI'] = 'true'
    process.env['FORCE_COLOR'] = '0'
    expect(detectColors(piped).enabled).toBe(false)
    delete process.env['FORCE_COLOR']
    process.env['NO_COLOR'] = '1'
    expect(detectColors(piped).enabled).toBe(false)
  })

  // Jenkins prints a colour code as text unless its AnsiColor plugin is on,
  // which sets TERM: every line of vx's log was full of `[38;2;…m`.
  it('is plain on Jenkins unless TERM says the log paints', () => {
    const piped = { isTTY: false } as NodeJS.WriteStream
    process.env['JENKINS_URL'] = 'https://ci.example/'
    const enabled = (term: string | undefined): boolean => {
      if (term === undefined) delete process.env['TERM']
      else process.env['TERM'] = term
      return detectColors(piped).enabled
    }
    expect([undefined, '', 'dumb', 'xterm'].map(enabled)).toEqual([false, false, false, true])
    process.env['FORCE_COLOR'] = '1'
    expect(enabled(undefined)).toBe(true)
  })

  // `CLICOLOR_FORCE=1` (bixense.com/clicolors, read by ls, CMake, Ninja)
  // left a piped log plain. Set and not `0`, it paints, below NO_COLOR and
  // FORCE_COLOR.
  it('CLICOLOR_FORCE paints a pipe unless it is 0, NO_COLOR or FORCE_COLOR=0 says off', () => {
    const piped = { isTTY: false } as NodeJS.WriteStream
    const decide = (v: string, env: Record<string, string> = {}): boolean => {
      process.env['CLICOLOR_FORCE'] = v
      for (const [k, x] of Object.entries(env)) process.env[k] = x
      const on = detectColors(piped).enabled
      delete process.env['NO_COLOR']
      delete process.env['FORCE_COLOR']
      return on
    }
    expect([
      decide('1'),
      decide('yes'),
      decide('0'),
      decide(''),
      decide('1', { NO_COLOR: '1' }),
      decide('1', { FORCE_COLOR: '0' }),
    ]).toEqual([true, true, false, false, false, false])
  })

  // A pty that reports no size (0x0: `script` with no terminal, some
  // `docker exec -t`) wrapped every line at one column: a refusal printed
  // one character a line. No size is no width, as a pipe's.
  it('a TTY of 0 columns has no width', () => {
    const tty = (columns: number | undefined) =>
      detectColors({ isTTY: true, columns } as NodeJS.WriteStream).columns
    expect([tty(0), tty(undefined), tty(100)]).toEqual([undefined, undefined, 100])
  })

  it('falls through to stream.isTTY when neither env var is set', () => {
    expect(detectColors({ isTTY: true } as NodeJS.WriteStream).enabled).toBe(true)
    expect(detectColors({ isTTY: false } as NodeJS.WriteStream).enabled).toBe(false)
  })

  // nx#35292: any non-empty FORCE_COLOR turned colour ON, so `FORCE_COLOR=0`
  // — the convention's "off" (supports-color, chalk, Node) — wrote escapes
  // into a piped CI log. `0` and `false` are off, even on a TTY; any other
  // value, the empty string included, is on; unset leaves it to the TTY.
  it('FORCE_COLOR: 0 and false are off, any other value is on, unset is the TTY', () => {
    const decide = (value: string | undefined, isTTY: boolean): boolean => {
      if (value === undefined) delete process.env['FORCE_COLOR']
      else process.env['FORCE_COLOR'] = value
      return detectColors({ isTTY } as NodeJS.WriteStream).enabled
    }
    const values = ['0', 'false', '1', 'true', '', undefined] as const
    const table = values.map((v) => [v ?? '(unset)', decide(v, true), decide(v, false)])
    expect(table).toEqual([
      // FORCE_COLOR, on a TTY, piped
      ['0', false, false],
      ['false', false, false],
      ['1', true, true],
      ['true', true, true],
      ['', true, true],
      ['(unset)', true, false],
    ])
  })

  it('a non-empty NO_COLOR wins over every FORCE_COLOR; an empty one is no opinion', () => {
    const decide = (noColor: string, force: string | undefined, isTTY: boolean): boolean => {
      process.env['NO_COLOR'] = noColor
      if (force === undefined) delete process.env['FORCE_COLOR']
      else process.env['FORCE_COLOR'] = force
      return detectColors({ isTTY } as NodeJS.WriteStream).enabled
    }
    const forces = ['0', '1', '', undefined] as const
    expect(
      forces.map((f) => [f ?? '(unset)', decide('1', f, true), decide('1', f, false)]),
    ).toEqual([
      ['0', false, false],
      ['1', false, false],
      ['', false, false],
      ['(unset)', false, false],
    ])
    expect(forces.map((f) => [f ?? '(unset)', decide('', f, true), decide('', f, false)])).toEqual([
      ['0', false, false],
      ['1', true, true],
      ['', true, true],
      ['(unset)', true, false],
    ])
  })
})
