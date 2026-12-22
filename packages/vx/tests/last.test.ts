// `vx last` — replay a recorded run's summary from the local history.
// E2e via bin.ts subprocesses (the why.test.ts pattern), plus parser units.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { gitIn, makeWorkspace as makeWorkspaceRoot } from './helpers/workspace.js'
import { parseLastArgs } from '../src/cli/last.js'
import { formatRunList, formatTaskRows } from '../src/cli/last.js'
import type { RunSummaryRow } from '../src/history/index.js'
import { noticed } from './helpers/notice.js'
import * as ui from '../src/ui/index.js'
import { vx } from './helpers/vx.js'

/** A block's lines, as plain text unless `c` paints. */
const L = (b: ui.Block | readonly ui.Block[], c: ui.ColorSupport = { enabled: false }): string[] =>
  [b].flat().flatMap((x) => x.lines(c))

const TIMEOUT = 30_000

const APP_CONFIG = `
  export default {
    tasks: {
      build: {
        // Holds 150 MB so its peak rises above vx's own footprint — the
        // runner reports a peak only above that (see ownRssHighWater).
        exec: {
          command:
            'bun -e "const fs = require(\\'fs\\'); const b = Buffer.alloc(150 * 1024 * 1024, 1); fs.writeFileSync(\\'out.txt\\', fs.readFileSync(\\'src/input.txt\\')); console.log(b.length)"',
        },
        inputs: { files: ['src/**'] },
        outputs: { files: ['out.txt'] },
        cache: true,
      },
      boom: {
        exec: { command: 'exit 3' },
      },
      killed: {
        exec: { command: 'kill -9 $$' },
      },
      slow: {
        exec: { command: 'sleep 5', timeout: '300ms' },
      },
      dev: {
        exec: { command: 'echo nope; exit 2', persistent: { readyWhen: 'Listening' } },
      },
      after: {
        dependsOn: ['boom'],
        exec: { command: 'echo never' },
      },
      "it's boom": {
        exec: { command: 'exit 4' },
      },
    },
  }
`

async function makeWorkspace(): Promise<string> {
  const root = await makeWorkspaceRoot({ prefix: 'vx-last-', git: false })
  const appDir = path.join(root, 'packages', 'app')
  await mkdir(path.join(appDir, 'src'), { recursive: true })
  await writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }))
  await writeFile(path.join(appDir, 'vx.config.mjs'), APP_CONFIG)
  await writeFile(path.join(appDir, 'src', 'input.txt'), 'v1\n')
  const git = gitIn(root)
  git('init', '-q')
  git('add', '-A')
  return root
}

describe('vx last (e2e)', () => {
  let root: string
  beforeAll(async () => {
    root = await makeWorkspace()
    await vx(root, ['run', 'build', '--all'])
    await vx(root, ['run', 'build', '--all']) // second run: a cache hit
  }, TIMEOUT)
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'a run id may be typed as a unique prefix; a shared one lists its runs (E-42)',
    async () => {
      const list = await vx(root, ['last', '--list', '--format', 'json'])
      const ids = (JSON.parse(list.out) as Array<{ runId: string }>).map((r) => r.runId)
      expect(ids).toHaveLength(2)
      let common = 0
      while (ids[0]![common] === ids[1]![common]) common++
      // One character past what the two share names the newer one alone.
      const unique = await vx(root, ['last', ids[0]!.slice(0, common + 1)])
      expect({ code: unique.code, head: unique.out.split('\n')[0] }).toEqual({
        code: 0,
        head: `  Run ${ids[0]}`,
      })
      const why = await vx(root, ['why', 'app#build', '--run', ids[1]!.slice(0, common + 1)])
      expect(why.out.split('\n').slice(0, 2)).toEqual(['  Why app#build', `  run       ${ids[1]}`])
      const shared = await vx(root, ['last', ids[0]!.slice(0, common)])
      expect({ code: shared.code, err: shared.err }).toEqual({
        code: 1,
        err: noticed(
          `vx last: run id ${ids[0]!.slice(0, common)} is the start of 2 runs — type more of it:\n  ${ids[0]}\n  ${ids[1]}\n`,
        ),
      })
    },
    TIMEOUT,
  )

  it(
    "an executed row's ±usual reads the task's usual time history holds now",
    async () => {
      const list = await vx(root, ['last', '--list', '--format', 'json'])
      const first = (JSON.parse(list.out) as Array<{ runId: string }>).at(-1)!.runId
      const r = await vx(root, ['last', first])
      // One timed run, this one: no usual to compare with, as its live row said.
      expect(r.out).toMatch(/^ {12}success miss +— +\d\S* .* app#build$/m)
    },
    TIMEOUT,
  )

  it(
    'replays the latest run: header + per-task line, no re-execution',
    async () => {
      const r = await vx(root, ['last'])
      expect(r.code).toBe(0)
      expect(r.out).toMatch(/^ {2}Run \S+\n  status +ok\n  command +vx run build --all\n/)
      // The second run found the output in place: a hit that restored nothing.
      expect(r.out).toContain('1 task · 1 hit (1 up-to-date, 0 restored)')
      expect(r.out).toMatch(/success fresh .* app#build$/m)
      // CONTROL: an ok run has nothing to re-run.
      expect(r.out).not.toMatch(/^  next /m)
    },
    TIMEOUT,
  )

  it(
    'an executed task shows what it used; a hit shows nothing (it spent nothing)',
    async () => {
      const list = await vx(root, ['last', '--list', '--format', 'json'])
      const runs = JSON.parse(list.out) as { runId: string }[]
      const [hitRun, missRun] = [runs[0]!.runId, runs[1]!.runId]
      const miss = await vx(root, ['last', missRun])
      expect(miss.code).toBe(0)
      // The unit is proven by the bound, not the label: a task holding
      // 150 MB peaks between that and a few times it — kilobytes read as
      // a process that used nothing, bytes×1024 as one that used
      // gigabytes (the Linux defect of 2026-09-12).
      expect(miss.out).toMatch(/success miss +\S+ +\d\S* +\d+% +\d+MB .* app#build$/m)
      const missJson = JSON.parse((await vx(root, ['last', missRun, '--format', 'json'])).out) as {
        tasks: { peakRssBytes: number | null; cpuMs: number | null }[]
      }
      expect(missJson.tasks[0]!.peakRssBytes).toBeGreaterThan(150 * 1024 * 1024)
      expect(missJson.tasks[0]!.peakRssBytes).toBeLessThan(1024 * 1024 * 1024)
      expect(missJson.tasks[0]!.cpuMs).toBeGreaterThan(0)
      const hit = await vx(root, ['last', hitRun])
      // A hit's cpu and mem do not apply: `—`, not a number.
      expect(hit.out).toMatch(/success fresh +— +\d\S* +— +— +\d+B +\d+ local +app#build$/m)
    },
    TIMEOUT,
  )

  it(
    '--list shows both runs, newest first, with run ids that replay',
    async () => {
      const r = await vx(root, ['last', '--list'])
      expect(r.code).toBe(0)
      // The Runs rule, a header, then a row per run.
      const lines = r.out.trimEnd().split('\n')
      expect(lines.length).toBe(4)
      expect(lines[2]!.trim()).toStartWith('ok')
      // The newest line's run id replays that exact run.
      const runId = lines[2]!.trim().split(/\s+/)[2]!
      const detail = await vx(root, ['last', runId])
      expect(detail.code).toBe(0)
      expect(detail.out).toStartWith(`  Run ${runId}`)
    },
    TIMEOUT,
  )

  it(
    '--cache-dir reads the history a run with the same flag wrote, and nothing else',
    async () => {
      // A run that wrote elsewhere is invisible to a bare `vx last` and
      // visible to `vx last --cache-dir` — the same resolution as the run's.
      const other = await makeWorkspace()
      try {
        const r1 = await vx(other, ['run', 'build', '--all', '--cache-dir', 'elsewhere'])
        expect(r1.code).toBe(0)
        const there = await vx(other, ['last', '--list', '--cache-dir', 'elsewhere'])
        expect(there.code).toBe(0)
        expect(there.out.trimEnd().split('\n').length).toBe(3)
        expect(there.out).toContain('ok')
        const here = await vx(other, ['last', '--list'])
        expect(here.out.trim()).toBe('› vx last  no runs yet')
        // The same directory, spelled with `=` and read by `vx info`.
        const info = await vx(other, ['info', '--format=json', '--cache-dir=elsewhere'])
        expect(info.code).toBe(0)
        // macOS realpaths /var → /private/var inside the child; pin the
        // unique tail, not the absolute prefix.
        expect(
          JSON.parse(info.out).cacheDir.endsWith(path.join(path.basename(other), 'elsewhere')),
        ).toBe(true)
        expect(JSON.parse(info.out).runs24h).toBe(1)
      } finally {
        await rm(other, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a failed run replays FAILED with the failure first',
    async () => {
      const r1 = await vx(root, ['run', 'boom', '--all'])
      expect(r1.code).not.toBe(0)
      const r = await vx(root, ['last'])
      expect(r.code).toBe(0)
      expect(r.out).toMatch(/^  status +FAILED$/m)
      expect(r.out).toContain('1 failed')
      // The row reads as the frame did: the exit code, and no signal part
      // for a plain exit (item 260).
      expect(r.out).toMatch(/failed .* app#boom  exit 3$/m)
      expect(r.out).not.toContain('128 +')
      // The last line is the command that re-runs what failed, with the
      // arguments the run forwarded.
      expect(r.out.trimEnd().split('\n').at(-1)).toBe('  next      vx run app#boom')
      await vx(root, ['run', 'boom', '--all', '--', 'x', 'y'])
      const fwd = await vx(root, ['last'])
      expect(fwd.out.trimEnd().split('\n').at(-1)).toBe('  next      vx run app#boom -- x y')
      // A dependency never got the args (X-140): pasted with them, the line
      // ran another command under another key than the one that failed.
      await vx(root, ['run', 'app#after', '--', 'x', 'y'])
      const dep = await vx(root, ['last'])
      expect(dep.out.trimEnd().split('\n').at(-1)).toBe('  next      vx run app#boom')
    },
    TIMEOUT,
  )

  it(
    'the replayed command and its re-run line keep the args shell-quoted (X-45)',
    async () => {
      // Joined bare, `a b` read back as two args and `c;echo X` as a second
      // command for whoever pasted the line.
      await vx(root, ['run', 'boom', '--all', '--', 'a b', 'c;echo X'])
      const lines = (await vx(root, ['last'])).out.trimEnd().split('\n')
      expect([lines[2], lines.at(-1)]).toEqual([
        `  command   vx run boom --all -- 'a b' 'c;echo X'`,
        `  next      vx run app#boom -- 'a b' 'c;echo X'`,
      ])
    },
    TIMEOUT,
  )

  it(
    'the re-run line quotes a task id a shell would split',
    async () => {
      // Joined bare, `app#it's boom` pasted as an unclosed quote.
      await vx(root, ['run', "it's boom", '--all'])
      const lines = (await vx(root, ['last'])).out.trimEnd().split('\n')
      expect(lines.at(-1)).toBe(`  next      vx run 'app#it'\\''s boom'`)
    },
    TIMEOUT,
  )

  it(
    'a task killed by a signal replays with the exit code and the signal it stands for',
    async () => {
      const r1 = await vx(root, ['run', 'killed', '--all'])
      expect(r1.code).not.toBe(0)
      const r = await vx(root, ['last'])
      expect(r.code).toBe(0)
      expect(r.out).toMatch(/failed  no-cache .* app#killed  exit 137  128 \+ SIGKILL$/m)
    },
    TIMEOUT,
  )

  it(
    'the reasons the footer gave ride the rows: a timeout, a never-ready server, a skip',
    async () => {
      const r1 = await vx(root, ['run', 'slow', 'dev', 'after', '--all'])
      expect(r1.code).not.toBe(0)
      const r = await vx(root, ['last'])
      expect(r.code).toBe(0)
      // A timeout reads as the reason, not as the SIGTERM its 143 is.
      expect(r.out).toMatch(/failed .* app#slow  exit 143  timed out$/m)
      expect(r.out).not.toContain('128 + SIGTERM')
      // A never-ready server keeps the child's own exit and names why.
      expect(r.out).toMatch(/failed .* app#dev  exit 2  never ready: exited$/m)
      // A skip names the failure that blocked it.
      expect(r.out).toMatch(/skipped .* app#after  after app#boom failed$/m)
      // Only the failures are re-run; the skip follows them.
      const rerun = r.out.trimEnd().split('\n').at(-1)!
      expect(rerun.startsWith('  next      vx run ')).toBe(true)
      expect(rerun.split(' vx run ')[1]!.split(' ').sort()).toEqual([
        'app#boom',
        'app#dev',
        'app#slow',
      ])
    },
    TIMEOUT,
  )

  it(
    '--format json emits the invocation + tasks',
    async () => {
      const r = await vx(root, ['last', '--format', 'json'])
      expect(r.code).toBe(0)
      const parsed = JSON.parse(r.out) as { invocation: { runId: string }; tasks: unknown[] }
      expect(parsed.invocation.runId.length).toBeGreaterThan(0)
      expect(parsed.tasks.length).toBeGreaterThan(0)
      // `--list --format json` is an array of that same invocation object,
      // newest first: the replay's invocation is the list's first row,
      // field for field (docs/cli.md says so).
      const list = JSON.parse((await vx(root, ['last', '--list', '--format', 'json'])).out) as {
        runId: string
      }[]
      expect(list[0]).toEqual(parsed.invocation)
    },
    TIMEOUT,
  )

  it(
    'an unknown run id fails loud and points at --list',
    async () => {
      const r = await vx(root, ['last', 'no-such-run'])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('no recorded run no-such-run')
      expect(r.err).toContain('--list')
      // `bin.ts` names the verb once, and a message that already named the
      // tool used to get it twice: `vx: vx last: …` (2026-09-04).
      expect(r.err).toStartWith('✗ vx last  no recorded run')
    },
    TIMEOUT,
  )

  it(
    '--failed replays the latest failed run past a green one, and narrows --list',
    async () => {
      const failed = await vx(root, ['run', 'boom', '--all'])
      expect(failed.code).not.toBe(0)
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      // CONTROL: the plain replay is the green run.
      expect((await vx(root, ['last'])).out.split('\n')[1]).toMatch(/^  status +ok$/)
      const r = await vx(root, ['last', '--failed'])
      expect(r.out.split('\n')[2]).toBe('  command   vx run boom --all')
      expect({ code: r.code, head: r.out.split('\n').slice(0, 2) }).toEqual({
        code: 0,
        head: [expect.stringMatching(/^ {2}Run \S+$/), '  status    FAILED'],
      })
      const rows = async (args: string[]): Promise<string[]> =>
        (await vx(root, ['last', '--list', '20', ...args])).out
          .trimEnd()
          .split('\n')
          .slice(2)
          .map((l) => l.trim())
      const all = await rows([])
      const only = await rows(['--failed'])
      expect(all.some((l) => l.startsWith('ok'))).toBe(true)
      // Column widths are the listed rows' own, so compare past the padding.
      const cells = (l: string): string => l.replace(/ {2,}/g, '  ')
      expect(only.map(cells)).toEqual(all.filter((l) => l.startsWith('FAILED')).map(cells))
    },
    TIMEOUT,
  )

  it(
    '--failed where nothing failed says so',
    async () => {
      const clean = await makeWorkspace()
      try {
        await vx(clean, ['run', 'build', '--all'])
        const r = await vx(clean, ['last', '--failed'])
        expect({ code: r.code, err: r.err.trim() }).toEqual({
          code: 1,
          err: '› vx last  no failed runs\n\n  fix  vx last',
        })
      } finally {
        await rm(clean, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// A hit that wrote its outputs back reads apart from one that found them in
// place: in the header's counts, by layer, and on the task's own row.
describe('vx last tells a restored hit from an up-to-date one (e2e)', () => {
  let root: string
  beforeAll(async () => {
    root = await makeWorkspace()
    await vx(root, ['run', 'build', '--all'])
    await rm(path.join(root, 'packages', 'app', 'out.txt'))
    await vx(root, ['run', 'build', '--all']) // the output is gone: restored
  }, TIMEOUT)
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'counts and names the hit that restored its output',
    async () => {
      const r = await vx(root, ['last'])
      expect(r.out).toContain('1 task · 1 hit (0 up-to-date, 1 restored: 1 local, 0 remote)')
      expect(r.out).toMatch(/success local .* app#build$/m)
      const json = JSON.parse((await vx(root, ['last', '--format', 'json'])).out) as {
        invocation: {
          upToDateCount: number
          restoredLocalCount: number
          restoredRemoteCount: number
        }
        tasks: { restored: boolean | null }[]
      }
      expect({
        counts: [
          json.invocation.upToDateCount,
          json.invocation.restoredLocalCount,
          json.invocation.restoredRemoteCount,
        ],
        restored: json.tasks.map((t) => t.restored),
      }).toEqual({ counts: [0, 1, 0], restored: [true] })
    },
    TIMEOUT,
  )
})

// The run's row said `no-cache`; the replay read the task's config alone
// and called it a miss, a lookup the run never made.
describe('vx last of a --no-cache run (e2e)', () => {
  it(
    'says no-cache, as the run did',
    async () => {
      const root = await makeWorkspace()
      try {
        expect((await vx(root, ['run', 'app#build', '--no-cache'])).code).toBe(0)
        const r = await vx(root, ['last'])
        expect(r.out).toMatch(/success no-cache .* app#build$/m)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// The run printed its rows as they finished; the replay read the history
// newest first and listed a dependency below the task that waited on it.
describe('vx last lists rows in the order the run recorded them (e2e)', () => {
  it(
    'a dependency before its dependant, in the pretty rows and the JSON alike',
    async () => {
      const root = await makeWorkspace()
      try {
        await writeFile(
          path.join(root, 'packages', 'app', 'vx.config.mjs'),
          `export default { tasks: {
            one: { exec: { command: 'true' } },
            two: { dependsOn: ['one'], exec: { command: 'true' } },
            three: { dependsOn: ['two'], exec: { command: 'true' } },
          } }`,
        )
        await vx(root, ['run', 'app#three'])
        const rows = (await vx(root, ['last'])).out
          .split('\n')
          .filter((l) => / success /.test(l))
          .map((l) => l.trim().split(/\s+/).at(-1))
        const json = JSON.parse((await vx(root, ['last', '--format', 'json'])).out) as {
          tasks: { task: string }[]
        }
        expect([rows, json.tasks.map((t) => t.task)]).toEqual([
          ['app#one', 'app#two', 'app#three'],
          ['one', 'two', 'three'],
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

describe('parseLastArgs', () => {
  it('parses runId, --list in both forms, --format; rejects garbage', () => {
    expect(parseLastArgs([]).format).toBe('pretty')
    expect(parseLastArgs(['abc']).runId).toBe('abc')
    expect(parseLastArgs(['--list']).list).toBe(10)
    expect(parseLastArgs(['--list=25']).list).toBe(25)
    expect(parseLastArgs(['--failed', '--list']).failed).toBe(true)
    expect(parseLastArgs(['01a0', '--failed']).error).toBe(
      'a run id and --failed do not combine: replay 01a0 (see `vx last --help`)',
    )
    expect(parseLastArgs(['--list=0']).error).toMatch(/from 1 to 500/)
    // An empty `=` value said "(got )", naming nothing.
    expect(parseLastArgs(['--list=']).error).toBe(
      '--list= requires a count from 1 to 500; bare --list shows 10 (see `vx last --help`)',
    )
    // The ceiling: 500 is taken, 501 is refused.
    expect([parseLastArgs(['--list=500']).list, parseLastArgs(['--list=501']).error]).toEqual([
      500,
      '--list must be a whole number from 1 to 500 (got 501) (see `vx last --help`)',
    ])
    // `Number()` read these as 100, 16, 5 and 5; an empty `=` said "(got )".
    expect(
      ['1e2', '0x10', '5.0', ' 5', ''].map((v) => parseLastArgs([`--list=${v}`]).error),
    ).toEqual([
      '--list must be a whole number from 1 to 500 (got 1e2) (see `vx last --help`)',
      '--list must be a whole number from 1 to 500 (got 0x10) (see `vx last --help`)',
      '--list must be a whole number from 1 to 500 (got 5.0) (see `vx last --help`)',
      '--list must be a whole number from 1 to 500 (got  5) (see `vx last --help`)',
      '--list= requires a count from 1 to 500; bare --list shows 10 (see `vx last --help`)',
    ])
    expect(parseLastArgs(['--format', 'json']).format).toBe('json')
    expect(parseLastArgs(['--format=pretty']).format).toBe('pretty')
    expect(parseLastArgs(['--format', 'yaml']).error).toBe(
      '--format must be pretty or json (got yaml) (see `vx last --help`)',
    )
    expect([parseLastArgs(['--format']).error, parseLastArgs(['--format=']).error]).toEqual([
      '--format requires a value: pretty or json (see `vx last --help`)',
      '--format requires a value: pretty or json (see `vx last --help`)',
    ])
    expect(parseLastArgs(['--cache-dir', 'x']).cacheDir).toBe('x')
    expect(parseLastArgs(['--cache-dir=y/z', '--list']).list).toBe(10)
    expect(parseLastArgs(['--cache-dir']).error).toMatch(/requires a path/)
    expect(parseLastArgs(['--cache-dir', '--list']).error).toMatch(/got flag/)
    expect(parseLastArgs(['--nope']).error).toMatch(/unknown flag/)
    expect(parseLastArgs(['a', 'b']).error).toBe('unexpected argument: b (see `vx last --help`)')
  })

  it('--list N takes its count in the space form, and a run id beside --list is refused (item 899)', () => {
    // `--list 1` read the 1 as a run id that --list then dropped, and ten
    // runs came back.
    const pick = (args: string[]) => {
      const p = parseLastArgs(args)
      return { list: p.list, runId: p.runId, error: p.error }
    }
    expect([
      pick(['--list', '1']),
      pick(['--list', '1', '--format', 'json']),
      pick(['--list', '--format', 'json']),
      pick(['--list', '0']),
    ]).toEqual([
      { list: 1, runId: undefined, error: undefined },
      { list: 1, runId: undefined, error: undefined },
      { list: 10, runId: undefined, error: undefined },
      {
        list: undefined,
        runId: undefined,
        error: '--list must be a whole number from 1 to 500 (got 0) (see `vx last --help`)',
      },
    ])
    expect(pick(['01a0dee9-run', '--list']).error).toBe(
      'a run id and --list do not combine: replay 01a0dee9-run, or list runs (see `vx last --help`)',
    )
    expect(pick(['--list=3', '0199b2c4-5e6f']).error).toBe(
      'a run id and --list do not combine: replay 0199b2c4-5e6f, or list runs (see `vx last --help`)',
    )
  })

  it('--list takes a bad count as its count, and an extra word is unexpected (X-29)', () => {
    // Each read as a run id beside --list: "a run id and --list do not combine".
    const error = (args: string[]) => parseLastArgs(args).error
    expect([
      error(['--list', '1.5']),
      error(['--list', 'abc']),
      error(['--list', '-3']),
      error(['--list', '2', 'extra']),
      error(['extra', '--list']),
    ]).toEqual([
      '--list must be a whole number from 1 to 500 (got 1.5) (see `vx last --help`)',
      '--list must be a whole number from 1 to 500 (got abc) (see `vx last --help`)',
      '--list must be a whole number from 1 to 500 (got -3) (see `vx last --help`)',
      'unexpected argument: extra (see `vx last --help`)',
      'unexpected argument: extra (see `vx last --help`)',
    ])
    // CONTROL: a run id, whole or as `--list` prints it, still names the clash.
    expect([
      error(['--list', '0199b2c4-5e6f']),
      error(['--list', '0199b2c4-5e6f-7a1b-8c2d-3e4f5a6b7c8d']),
      error(['--list', '--failed']),
    ]).toEqual([
      'a run id and --list do not combine: replay 0199b2c4-5e6f, or list runs (see `vx last --help`)',
      'a run id and --list do not combine: replay 0199b2c4-5e6f-7a1b-8c2d-3e4f5a6b7c8d, or list runs (see `vx last --help`)',
      undefined,
    ])
  })

  it('a run id beside --stats is refused as beside --list, not read as a task', () => {
    // It read as the task and said "no recorded run of 0199b2c4-5e6f".
    const error = (args: string[]) => parseLastArgs(args).error
    expect([
      error(['0199b2c4-5e6f', '--stats']),
      error(['--stats', '0199b2c4']),
      error(['--stats', '0199b2c4-5e6f-7a1b-8c2d-3e4f5a6b7c8d']),
    ]).toEqual([
      'a run id and --stats do not combine: replay 0199b2c4-5e6f, or --stats [<task>] (see `vx last --help`)',
      'a run id and --stats do not combine: replay 0199b2c4, or --stats [<task>] (see `vx last --help`)',
      'a run id and --stats do not combine: replay 0199b2c4-5e6f-7a1b-8c2d-3e4f5a6b7c8d, or --stats [<task>] (see `vx last --help`)',
    ])
    // CONTROL: a task, named or by id, is still --stats' task.
    expect(parseLastArgs(['--stats', 'test']).task).toBe('test')
    expect(parseLastArgs(['app#build', '--stats']).task).toBe('app#build')
  })

  it('an empty word is no run id, task or log, as vx why reads one', () => {
    // '' is the start of every run id: it replayed the only run, or said
    // it is the start of all of them.
    expect(parseLastArgs([''])).toEqual({ format: 'pretty' })
    expect(parseLastArgs(['--stats', ''])).toEqual({ format: 'pretty', stats: true })
    // `--log=` was refused while `--log ''` read every task's log as ''.
    expect(parseLastArgs(['--log', '']).error).toBe(parseLastArgs(['--log=']).error)
  })

  it('refuses a task id with an empty half, as vx why and vx run do', () => {
    // `a#` matched no recorded task and was offered every task of a.
    expect([
      parseLastArgs(['--log', 'a#']).error,
      parseLastArgs(['--stats', '#x']).error,
      parseLastArgs(['--log=#x']).error,
    ]).toEqual([
      `missing task name after '#' in "a#" (vx show a lists the tasks)`,
      `missing project name before '#' in "#x" (vx last --stats x finds the project that ran it)`,
      `missing project name before '#' in "#x" (vx last --log x finds the project that ran it)`,
    ])
  })
})

// A thousand-task warm run replayed as a thousand rows put the one failure
// a screen's height above the prompt (item 280): hits fold past sixteen.
describe('formatTaskRows', () => {
  const row = (task: string, over: Partial<RunSummaryRow> = {}): RunSummaryRow =>
    ({
      id: 0,
      runId: 'r',
      project: 'p',
      task,
      status: 'success',
      exitCode: 0,
      durationMs: 5,
      startedAt: 0,
      endedAt: 5,
      cacheHit: false,
      restored: null,
      cached: true,
      hash: 'h',
      cpuMs: null,
      peakRssBytes: null,
      wallclockStartNs: null,
      wallclockEndNs: null,
      blockedBy: null,
      timedOut: null,
      sandboxViolations: null,
      notReady: null,
      forwarded: false,
      remoteError: null,
      placement: null,
      ...over,
    }) as RunSummaryRow
  const hit = (n: number, ms: number) =>
    row(`hit${n}`, { status: 'cache-hit', cacheHit: true, restored: true, durationMs: ms })

  // Item 510, by the age rule: this file's newest dated comment was
  // 2026-08-23. `vx last` exists to REPORT a run accurately, so its
  // formatting boundaries are its contract, and five of them were
  // unasserted — `<` → `<=` at both duration cuts, the divide-by-zero
  // guard, the violation count's `> 0`, and its plural. All five passed
  // the whole suite together.
  // The run's own time cell: seconds to 999.99s, then minutes.
  const noteOf = (line: string, id = 'p#t'): string =>
    line.slice(line.indexOf(`${id}`) + id.length).trim()
  it.each([
    [999, '999ms'],
    [1000, '1.00s'], // AT the cut, not around it (item 503)
    [59_994, '59.99s'],
    [119_600, '119.60s'],
    [1_000_000, '16m 40s'],
  ])('formats %dms as %s', (ms, want) => {
    expect(L(formatTaskRows([row('t', { durationMs: ms })]))[0]).toContain(want)
  })

  it('±usual reads the usual time history holds now; never timed is —, a hit too', () => {
    const usual = new Map([['p#slow', 1000]])
    const [slow, fresh, hitRow] = L(
      formatTaskRows(
        [
          row('slow', { durationMs: 3000 }),
          row('fresh', { durationMs: 5 }),
          row('h', { status: 'cache-hit', cacheHit: true, restored: true }),
        ],
        new Map(),
        usual,
      ),
    )
    expect(slow).toMatch(/^ {12}success miss +\+2\.00s +3\.00s /)
    expect(fresh).toMatch(/^ {12}success miss +— +5ms /)
    expect(hitRow).toMatch(/^ {12}success local +— +5ms /)
    // CONTROL: with no history read, the cell holds no difference: `—`.
    expect(L(formatTaskRows([row('slow', { durationMs: 3000 })]))[0]).toMatch(
      /^ {12}success miss +— +3\.00s /,
    )
  })

  it('a zero-duration task reports no cpu ratio rather than NaN', () => {
    // cpuMs / durationMs with both zero is NaN, and the guard that stops
    // it fails nothing else in the suite. A replay showing `NaN× cpu` is
    // a report that lies about what the run did.
    const line = L(formatTaskRows([row('t', { durationMs: 0, cpuMs: 0 })]))[0]!
    expect(line).not.toContain('NaN')
    expect(line).not.toContain('Infinity')
    expect(line).not.toContain('%')
  })

  it.each([
    [0, ''],
    [1, '1 sandbox violation'],
    [2, '2 sandbox violations'],
  ])('reports %d sandbox violations as "%s"', (n, want) => {
    const line = L(
      formatTaskRows([row('t', { status: 'failed', exitCode: 1, sandboxViolations: n })]),
    )[0]!
    // The SUFFIX, exactly — not `toContain`. `'1 sandbox violations'`
    // contains `'1 sandbox violation'`, so a containment assertion passes
    // on the wrong plural and the mutation survived this row the first
    // time it was written (item 510). Zero says nothing at all: a failed
    // task that violated nothing must not read as though the sandbox were
    // involved.
    expect(noteOf(line)).toBe(`exit 1${want === '' ? '' : `  ${want}`}`)
    // The command exited 0 and the refusals alone failed it, as the run said it.
    if (n > 0)
      expect(
        noteOf(
          L(
            formatTaskRows([row('t', { status: 'failed', exitCode: 0, sandboxViolations: n })]),
          )[0]!,
        ),
      ).toBe(`exited 0, ${want}`)
    // CONTROL: the row is otherwise intact, so none of the above can pass
    // on a formatter that dropped the line.
    expect(line).toContain('failed  miss')
  })

  it('names what a remote read or write of the key met (the footer counts it ✗)', () => {
    const line = L(
      formatTaskRows([row('t', { remoteError: 'download: connection refused; upload: 503' })]),
    )[0]!
    expect(noteOf(line)).toBe('remote ✗ download: connection refused; upload: 503')
    expect(L(formatTaskRows([row('t')]))[0]).not.toContain('remote')
  })

  // A platform skip and what it blocked are no failure (the run exits 0),
  // and the replay read `after p#mac failed` under an `ok` header.
  it('a skip behind another platform says so, not that its blocker failed', () => {
    const lines = L(
      formatTaskRows([
        row('mac', { status: 'skipped', exitCode: 0, cached: false, hash: '' }),
        row('macdep', { status: 'skipped', exitCode: 1, blockedBy: 'p#mac', hash: '' }),
        row('boom', { status: 'failed', exitCode: 3 }),
        row('after', { status: 'skipped', exitCode: 1, blockedBy: 'p#boom', hash: '' }),
        row('fast', { status: 'skipped', exitCode: 1, hash: '' }),
      ]),
    )
    const reason = (task: string): string =>
      noteOf(
        lines.find((l) => l.endsWith(`p#${task}`) || l.includes(`p#${task} `))!,
        `p#${task}`,
      )
    expect([reason('mac'), reason('macdep'), reason('after'), reason('fast')]).toEqual([
      'needs another platform',
      'after p#mac skipped: needs another platform',
      'after p#boom failed',
      '',
    ])
  })

  // --fail-fast aborts what was running, and history keeps no row for an
  // aborted task: its dependants read `after p#slow failed` for a task that
  // never failed.
  it('a skip behind a task --fail-fast stopped does not say it failed', () => {
    const lines = L(
      formatTaskRows([
        row('boom', { status: 'failed', exitCode: 1 }),
        row('after', { status: 'skipped', exitCode: 1, blockedBy: 'p#slow', hash: '' }),
        row('next', { status: 'skipped', exitCode: 1, blockedBy: 'p#boom', hash: '' }),
      ]),
    )
    const reason = (task: string): string =>
      noteOf(
        lines.find((l) => l.includes(`p#${task}`))!,
        `p#${task}`,
      )
    expect([reason('after'), reason('next')]).toEqual([
      'after p#slow did not pass',
      'after p#boom failed',
    ])
  })

  it('names where an executor ran a task, and nothing for one run here', () => {
    expect(L(formatTaskRows([row('t', { placement: 'small#1' })]))[0]).toMatch(/ small#1 +p#t$/)
    expect(L(formatTaskRows([row('t')]))[0]).toMatch(/ local +p#t$/)
  })

  it('orders failed, then executed and skipped, then hits, and folds the hits past sixteen', () => {
    const hits = Array.from({ length: 30 }, (_, i) => hit(i, 100 - i))
    const lines = L(
      formatTaskRows([
        ...hits.slice(0, 10),
        row('ran'),
        row('boom', { status: 'failed', exitCode: 3 }),
        ...hits.slice(10),
        row('after', { status: 'skipped', blockedBy: 'p#boom' }),
      ]),
    )
    const words = lines.map((l) =>
      /(?:failed|success|skipped) +(?:miss|local|—)/.exec(l)?.[0].replace(/ +/, ' '),
    )
    expect(words.slice(0, 3)).toEqual(['failed miss', 'success miss', 'skipped —'])
    expect(words.slice(3, 19).every((w) => w === 'success local')).toBe(true)
    expect(lines.length).toBe(3 + 16 + 1)
    // The sixteen shown are the slowest restores, in that order.
    const shown = lines.slice(3, 19).map((l) => /hit(\d+)/.exec(l)![1])
    expect(shown).toEqual(Array.from({ length: 16 }, (_, i) => String(i)))
    expect(lines.at(-1)).toBe(
      '  … +14 more cache hits (the 16 slowest restores shown): `vx last --format json` lists every row',
    )
  })

  it('one hit past sixteen folds as a hit, not hits', () => {
    const lines = L(formatTaskRows(Array.from({ length: 17 }, (_, i) => hit(i, i))))
    expect(lines.at(-1)).toBe(
      '  … +1 more cache hit (the 16 slowest restores shown): `vx last --format json` lists every row',
    )
  })

  it('sixteen hits list in full, no fold (control)', () => {
    const lines = L(formatTaskRows(Array.from({ length: 16 }, (_, i) => hit(i, i))))
    expect(lines.length).toBe(16)
    expect(lines.some((l) => l.includes('more cache hits'))).toBe(false)
  })

  it('a run with nothing recorded renders no rows', () => {
    expect(L(formatTaskRows([]))).toEqual([])
  })
})

describe('vx last --list rows', () => {
  const inv = (o: Partial<Parameters<typeof formatRunList>[0][number]['inv']>) => ({
    exitOk: true,
    startedAt: Date.UTC(2026, 9, 7, 22, 9, 6, 700),
    taskCount: 4,
    failedCount: 0,
    totalDurationMs: 20,
    command: 'vx run build --all',
    hitCount: 0,
    upToDateCount: 0,
    restoredLocalCount: 0,
    restoredRemoteCount: 0,
    ...o,
  })

  // The replay's header paints its failed count red; the list dimmed it
  // with the hits, so a failed run's count read as noise.
  it('paints the failed count as the replay header does', () => {
    const c = { enabled: true }
    const [row] = L(
      formatRunList([{ inv: inv({ exitOk: false, failedCount: 2 }), id: 'r' }]),
      c,
    ).slice(1)
    expect(row).toContain(ui.paint('error', ' · 2 failed', c))
  })

  // A red run with a real and an allowed failure printed both as "2 failed".
  it('splits real failures from allowed ones', () => {
    const c = { enabled: true }
    const [row] = L(
      formatRunList([{ inv: inv({ exitOk: false, failedCount: 2 }), id: 'r', allowed: 1 }]),
      c,
    ).slice(1)
    expect(row).toContain(ui.paint('error', ' · 1 failed', c))
    expect(row).toContain(ui.paint('warn', ' · 1 failed (allowed)', c))
  })

  // `vx run t -- $'a\nb'` recorded a command holding a newline, and its row
  // broke the table in two.
  it('keeps a forwarded arg holding a newline on its row', () => {
    const lines = L(
      formatRunList([{ inv: inv({ command: "vx run a#t -- 'line1\nline2'" }), id: 'r' }]),
    )
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain("vx run a#t -- 'line1\\x0aline2'")
  })

  it('aligns the counts, duration and command across runs whose counts differ', () => {
    expect(
      L(
        formatRunList([
          {
            inv: inv({
              exitOk: false,
              taskCount: 6,
              hitCount: 1,
              upToDateCount: 1,
              failedCount: 2,
              totalDurationMs: 336,
            }),
            id: '01a1186a-4231',
          },
          { inv: inv({ hitCount: 4, upToDateCount: 4 }), id: '01a11869-c28c' },
          { inv: inv({ taskCount: 1, totalDurationMs: 1500 }), id: '01a11869-c1e8a' },
        ]),
      ),
    ).toEqual([
      '          when                      run             tasks                                                   time  command',
      '  FAILED  2026-10-07T22:09:06.700Z  01a1186a-4231   6 tasks · 1 hit (1 up-to-date, 0 restored) · 2 failed  336ms  vx run build --all',
      '  ok      2026-10-07T22:09:06.700Z  01a11869-c28c   4 tasks · 4 hits (4 up-to-date, 0 restored)             20ms  vx run build --all',
      '  ok      2026-10-07T22:09:06.700Z  01a11869-c1e8a  1 task · 0 hits                                        1.50s  vx run build --all',
    ])
  })
})
