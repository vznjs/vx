// Task-level retries — `exec.retries` + the `--retries <n>` run-level
// default. A failed attempt re-executes up to `retries` more times; the
// final outcome (and the cached artifact) is the last attempt's. The
// CLI default never touches cache keys.

import * as fs from 'node:fs'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { addProject, gitIn, makeWorkspace as makeWorkspaceRoot } from './helpers/workspace.js'
import { type OutputStamp, siblingTemp, stampFound } from '../src/cache/index.js'
import { FoundOutputs } from '../src/orchestrator/found-outputs.js'
import type { RunSummaryRecord, TelemetrySink } from '../src/orchestrator/index.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { parseRunArgs } from '../src/cli/run.js'
import { loadProjectConfig } from '../src/workspace/project-loader.js'
import { vx } from './helpers/vx.js'

const TIMEOUT = 30_000

interface Fixture {
  root: string
  out: string[]
  err: string[]
}

let fixture: Fixture

const capturingLogger = (f: Fixture): Logger => ({
  status() {},
  taskStdout(_node, chunk) {
    f.out.push(chunk)
  },
  taskStderr(_node, chunk) {
    f.err.push(chunk)
  },
  taskComplete() {},
})

async function makeWorkspace(): Promise<Fixture> {
  const root = await makeWorkspaceRoot({ prefix: 'vx-retries-' })
  return { root, out: [], err: [] }
}

function lineCount(file: string): number {
  return readFileSync(file, 'utf8').trim().split('\n').length
}

describe('exec.retries — e2e', () => {
  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  // A page was laid back through the link, over the source it leads to.
  it.each([
    ['', 'ln -s ../src/assets dist/assets'],
    ['a folder higher', 'mv dist old; ln -s src dist'],
  ])(
    'a retry lays no page through a link the failed attempt made %s',
    async (_, link) => {
      const { root } = fixture
      const dir = await addProject(root, 'p', {
        config: `export default { tasks: { build: {
          exec: { command: 'if [ -e tried ]; then cat dist/assets/a.css > seen; exit 0; fi; touch tried; rm -rf dist/assets; ${link}; exit 1', retries: 1 },
          outputs: { files: ['dist/**'] } } } }`,
        files: { 'src/assets/a.css': 'source\n', 'dist/assets/a.css': 'page\n' },
      })
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'fixture')
      expect((await run({ cwd: root, tasks: ['build'], log: capturingLogger(fixture) })).ok).toBe(
        true,
      )
      expect(readFileSync(path.join(dir, 'src/assets/a.css'), 'utf8')).toBe('source\n')
      expect(readFileSync(path.join(dir, 'seen'), 'utf8')).toBe('page\n')
      expect(readFileSync(path.join(dir, 'dist/assets/a.css'), 'utf8')).toBe('page\n')
    },
    TIMEOUT,
  )

  it('a retry finds the folders its files lie in as they were, links and all', async () => {
    const at = (...p: string[]): string => path.join(fixture.root, ...p)
    const page = (f: string): string => readFileSync(at(f), 'utf8')
    mkdirSync(at('dist'))
    mkdirSync(at('real'))
    symlinkSync('real', at('linked'))
    const files = ['dist/a', 'dist/b', 'linked/c'].map((f) => at(f))
    for (const f of files) writeFileSync(f, 'page')
    const found = new FoundOutputs(fixture.root)
    try {
      found.keep(files)
      let before: ReadonlyMap<string, OutputStamp> = new Map(files.map((f) => [f, stampFound(f)!]))
      // Moved away and linked to: `b` is not written, but no longer lies there.
      renameSync(at('dist'), at('old'))
      symlinkSync('old', at('dist'))
      writeFileSync(at('dist/a'), 'other')
      // Repointed.
      mkdirSync(at('src'))
      writeFileSync(at('src/c'), 'source')
      rmSync(at('linked'))
      symlinkSync('src', at('linked'))
      before = found.putBack(before)
      expect(lstatSync(at('dist')).isDirectory()).toBe(true)
      expect(['dist/a', 'dist/b', 'linked/c'].map(page)).toEqual(['page', 'page', 'page'])
      expect(readlinkSync(at('linked'))).toBe('real')
      expect([page('old/a'), page('src/c')]).toEqual(['other', 'source'])
      // The link stands, the folder behind it is gone.
      rmSync(at('real'), { recursive: true })
      found.putBack(before)
      expect(page('real/c')).toBe('page')
    } finally {
      found.drop()
    }
  })

  it.each([
    ['is moved away', 'renameSync'],
    ['is laid again', 'linkSync'],
  ] as const)('a line saved as a committed page %s for a retry is kept', (_, step) => {
    const page = path.join(fixture.root, 'page')
    writeFileSync(page, 'page')
    const found = new FoundOutputs(fixture.root)
    found.keep([page])
    const before = new Map([[page, stampFound(page)!]])
    writeFileSync(page, 'written')
    const editor = fs.openSync(page, 'a')
    const real = fs[step]
    const spy = spyOn(fs, step).mockImplementation((from, to) => {
      if (step === 'linkSync') writeFileSync(page, 'by hand')
      real(from, to)
      if (step === 'renameSync') fs.writeSync(editor, ' by hand')
    })
    const kept: string[] = []
    try {
      found.putBack(
        before,
        () => true,
        (_f, copy) => kept.push(readFileSync(copy, 'utf8')),
      )
      expect(spy).toHaveBeenCalledTimes(1)
      const late = step === 'linkSync'
      expect(kept).toEqual([late ? 'written' : 'written by hand'])
      expect(readFileSync(page, 'utf8')).toBe(late ? 'by hand' : 'page')
      // One saved there is not to be undone by the older one moved aside.
      expect(found.undone().length).toBe(late ? 0 : 1)
      expect(found.savedSince()).toBe(late ? page : undefined)
      expect(fs.readdirSync(fixture.root).filter((f) => f.startsWith('.vx-tmp'))).toEqual([])
    } finally {
      spy.mockRestore()
      fs.closeSync(editor)
      found.drop()
    }
  })

  it('a committed page is laid again over a closed one, a folder and a killed run’s temp', () => {
    const page = path.join(fixture.root, 'page')
    writeFileSync(page, 'page')
    const found = new FoundOutputs(fixture.root)
    found.keep([page])
    const before = new Map([[page, stampFound(page)!]])
    writeFileSync(page, 'written')
    fs.chmodSync(page, 0)
    // The next name: a run with this process id was killed with it there.
    const n = Number.parseInt(siblingTemp(page).split('-').at(-1)!, 36) + 1
    writeFileSync(
      path.join(fixture.root, `.vx-tmp-${process.pid.toString(36)}-${n.toString(36)}`),
      'half',
    )
    const real = fs.linkSync
    let folder = true
    const spy = spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (folder) mkdirSync(page)
      folder = false
      real(from, to)
    })
    const kept: string[] = []
    try {
      found.putBack(
        before,
        () => true,
        (_f, copy) => kept.push(readFileSync(copy, 'utf8')),
      )
      expect(kept).toEqual(['written'])
      expect(readFileSync(page, 'utf8')).toBe('page')
    } finally {
      spy.mockRestore()
      found.drop()
    }
  })

  // Item 1101: the outcome carried the last attempt's duration alone, so a
  // retried task read shorter than the run spent on it.
  it(
    "a retried task's duration is every attempt's, not the last one's",
    async () => {
      await addProject(
        fixture.root,
        'slowflaky',
        `export default {
          tasks: {
            build: {
              exec: {
                command: 'sleep 0.3; if test -f flag.txt; then exit 0; else touch flag.txt; exit 1; fi',
                retries: 1,
              },
            },
          },
        }
        `,
      )
      const r = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['slowflaky'],
        log: capturingLogger(fixture),
      })
      expect(r.outcomes[0]!.attempts?.count).toBe(2)
      // Two attempts of 300 ms each; the last alone is ~300.
      expect(r.outcomes[0]!.durationMs).toBeGreaterThanOrEqual(580)
    },
    TIMEOUT,
  )

  // An attempt that exited 0 but never wrote a declared output fails as
  // exit 1; its retry line said `after exit 1`, a code the shell never gave.
  it(
    'a retry after outputs the attempt never wrote names that, not exit 1',
    async () => {
      await addProject(
        fixture.root,
        'unwritten',
        `export default {
          tasks: {
            build: {
              exec: {
                command: 'mkdir -p out; if test -f flag.txt; then echo ok > out/x; else touch flag.txt; fi',
                retries: 1,
              },
              inputs: { files: ['package.json'] }, outputs: { files: ['out/x'] }, cache: true,
            },
          },
        }
        `,
      )
      const r = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['unwritten'],
        log: capturingLogger(fixture),
      })
      expect(r.outcomes[0]!.status).toBe('success')
      expect(fixture.err.join('')).toContain(
        'vx: retrying unwritten#build (attempt 2/2) after exit 0 with outputs it never wrote\n',
      )
    },
    TIMEOUT,
  )

  it(
    'fails once, succeeds on the retry; the winning attempt is cached',
    async () => {
      await addProject(
        fixture.root,
        'flaky',
        `export default {
          tasks: {
            build: {
              exec: {
                command: 'if test -f flag.txt; then echo winning-run; else touch flag.txt; echo losing-run; exit 1; fi',
                retries: 1,
              },
              inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
            },
          },
        }
        `,
      )
      const r1 = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['flaky'],
        log: capturingLogger(fixture),
      })
      expect(r1.ok).toBe(true)
      expect(r1.outcomes[0]!.status).toBe('success')
      expect(r1.outcomes[0]!.attempts?.count).toBe(2)
      expect(fixture.err.join('')).toContain('vx: retrying flaky#build (attempt 2/2) after exit 1')

      // Second run is a cache hit; the replayed stdout carries ONLY the
      // winning attempt's output, never the failed attempt's.
      const f2: Fixture = { root: fixture.root, out: [], err: [] }
      const r2 = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['flaky'],
        log: capturingLogger(f2),
      })
      expect(r2.ok).toBe(true)
      expect(r2.outcomes[0]!.status).toBe('cache-hit')
      const replayed = f2.out.join('')
      expect(replayed).toContain('winning-run')
      expect(replayed).not.toContain('losing-run')
    },
    TIMEOUT,
  )

  it(
    'all attempts fail: last exit code surfaces, command ran exactly 1 + retries times',
    async () => {
      const dir = await addProject(
        fixture.root,
        'stubborn',
        `export default {
          tasks: {
            build: {
              exec: { command: 'echo x >> attempts.txt; exit 3', retries: 2 },
            },
          },
        }
        `,
      )
      const r = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['stubborn'],
        log: capturingLogger(fixture),
      })
      expect(r.ok).toBe(false)
      expect(r.outcomes[0]!.status).toBe('failed')
      expect(r.outcomes[0]!.exitCode).toBe(3)
      expect(r.outcomes[0]!.attempts?.count).toBe(3)
      expect(lineCount(path.join(dir, 'attempts.txt'))).toBe(3)
    },
    TIMEOUT,
  )

  // X-68: the retry loop asked only the run's stop, so a task in flight
  // when fail-fast tripped ran every retry it had left.
  it(
    '--fail-fast: a task in flight when another fails is not retried',
    async () => {
      const dir = await addProject(
        fixture.root,
        'p',
        `export default {
          tasks: {
            r: {
              exec: {
                command: 'echo x >> attempts.txt; touch r-started; until test -f go; do sleep 0.01; done; exit 1',
                retries: 3,
              },
            },
            f: { exec: { command: 'until test -f r-started; do sleep 0.01; done; exit 1' } },
          },
        }
        `,
      )
      const r = await run({
        cwd: fixture.root,
        tasks: ['r', 'f'],
        projects: ['p'],
        concurrency: 2,
        failFast: true,
        log: {
          ...capturingLogger(fixture),
          // The scheduler trips fail-fast before it reports the outcome, so
          // r's attempt ends after the trip.
          taskComplete(node) {
            if (node.id === 'p#f') writeFileSync(path.join(dir, 'go'), '')
          },
        },
      })
      expect(r.ok).toBe(false)
      const status = Object.fromEntries(r.outcomes.map((o) => [o.node.id, o.status]))
      expect(status).toEqual({ 'p#r': 'aborted', 'p#f': 'failed' })
      expect(lineCount(path.join(dir, 'attempts.txt'))).toBe(1)
      expect(fixture.err.join('')).not.toContain('vx: retrying')
    },
    TIMEOUT,
  )

  it(
    'the retry line starts its own line after an attempt that ended mid-line',
    async () => {
      await addProject(
        fixture.root,
        'mid',
        `export default {
          tasks: {
            build: { exec: { command: 'printf partial; exit 1', retries: 1 } },
          },
        }
        `,
      )
      const seq: string[] = []
      await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['mid'],
        log: {
          ...capturingLogger(fixture),
          taskStdout: (_n, c) => void seq.push(c),
          taskStderr: (_n, c) => void seq.push(c),
        },
      })
      // A frame reads both streams as one: glued, it read `partialvx: retrying`.
      expect(seq.join('')).toBe(
        'partial\nvx: retrying mid#build (attempt 2/2) after exit 1\npartial',
      )
    },
    TIMEOUT,
  )

  it(
    'single successful attempt carries no `attempts` field',
    async () => {
      await addProject(
        fixture.root,
        'plain',
        `export default {
          tasks: {
            build: { exec: { command: 'echo ok', retries: 3 } },
          },
        }
        `,
      )
      const r = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['plain'],
        log: capturingLogger(fixture),
      })
      expect(r.ok).toBe(true)
      expect(r.outcomes[0]!.attempts).toBeUndefined()
    },
    TIMEOUT,
  )

  // A retry's clean removed the failed attempt's `out/a.txt` and pruned the
  // emptied `out/`, which a sibling running beside it had just made and
  // was about to write into: the sibling failed "Directory nonexistent".
  // The same held for a workspace output.
  for (const [where, dir, outputs] of [
    ['project', 'out', (f: string) => `{ files: ['out/${f}'] }`],
    ['workspace', '../../out', (f: string) => `{ files: [], workspaceFiles: ['out/${f}'] }`],
  ] as const) {
    it(
      `a retry's clean leaves a sibling's ${where} output directory standing`,
      async () => {
        await addProject(
          fixture.root,
          'p',
          `export default {
            tasks: {
              flaky: {
                exec: {
                  command: 'while [ ! -e ready ]; do sleep 0.01; done; if [ -e tried ]; then touch go; exit 1; fi; touch tried; echo a > ${dir}/a.txt; exit 1',
                  retries: 1,
                },
                inputs: { files: ['package.json'] }, outputs: ${outputs('a.txt')}, cache: true,
              },
              other: {
                exec: { command: 'mkdir -p ${dir} && touch ready && while [ ! -e go ]; do sleep 0.01; done; echo b > ${dir}/b.txt' },
                inputs: { files: ['package.json'] }, outputs: ${outputs('b.txt')}, cache: true,
              },
            },
          }
          `,
        )
        const r = await run({
          cwd: fixture.root,
          tasks: ['flaky', 'other'],
          projects: ['p'],
          log: capturingLogger(fixture),
          // Two slots: the tasks wait on each other's markers, and a
          // one-core runner's default of one slot ran one forever.
          concurrency: 2,
        })
        const status = Object.fromEntries(r.outcomes.map((o) => [o.node.id, o.status]))
        expect(status).toEqual({ 'p#flaky': 'failed', 'p#other': 'success' })
        const b = path.join(fixture.root, 'packages/p', dir, 'b.txt')
        expect(readFileSync(b, 'utf8')).toBe('b\n')
      },
      TIMEOUT,
    )
  }

  it(
    'the retried attempt count reaches the telemetry summary (flaky signal)',
    async () => {
      await addProject(
        fixture.root,
        'flaky',
        `export default {
          tasks: {
            build: {
              exec: {
                command: 'if test -f flag.txt; then echo win; else touch flag.txt; exit 1; fi',
                retries: 1,
              },
              inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
            },
          },
        }
        `,
      )
      let captured: RunSummaryRecord | undefined
      const sink: TelemetrySink = {
        onRunSummary(summary) {
          captured = summary
        },
      }
      const r = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['flaky'],
        log: capturingLogger(fixture),
        telemetrySinks: [sink],
      })
      expect(r.ok).toBe(true)
      const task = captured?.tasks.find((t) => t.taskId === 'flaky#build')
      expect(task?.status).toBe('success')
      expect(task?.attempts).toBe(2)
      // The attempt that failed, when it ended: inside the run, before its end.
      const [first] = task?.failedAttempts ?? []
      expect(task?.failedAttempts?.length).toBe(1)
      expect(first!.exitCode).toBe(1)
      expect(first!.endedAt).toBeGreaterThanOrEqual(captured!.startedAt)
      expect(first!.endedAt).toBeLessThanOrEqual(captured!.endedAt)
    },
    TIMEOUT,
  )
})

describe('--retries — run-level default (real CLI)', () => {
  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  it(
    'applies to a task without config retries',
    async () => {
      const dir = await addProject(
        fixture.root,
        'flaky',
        `export default {
          tasks: {
            build: {
              exec: {
                command: 'echo x >> count.txt; if test -f flag.txt; then echo ok; else touch flag.txt; exit 1; fi',
              },
            },
          },
        }
        `,
      )
      const r = await vx(fixture.root, ['run', 'flaky#build', '--retries', '1'])
      expect(r.code).toBe(0)
      expect(lineCount(path.join(dir, 'count.txt'))).toBe(2)
    },
    TIMEOUT,
  )

  it(
    'explicit `retries: 0` in config wins over --retries 5 (fails immediately)',
    async () => {
      const dir = await addProject(
        fixture.root,
        'pinned',
        `export default {
          tasks: {
            build: {
              exec: { command: 'echo x >> count.txt; exit 7', retries: 0 },
            },
          },
        }
        `,
      )
      const r = await vx(fixture.root, ['run', 'pinned#build', '--retries', '5'])
      expect(r.code).toBe(1)
      expect(lineCount(path.join(dir, 'count.txt'))).toBe(1)
    },
    TIMEOUT,
  )

  it(
    'never affects cache keys: a --retries run hits the entry a plain run saved',
    async () => {
      const dir = await addProject(
        fixture.root,
        'stable',
        `export default {
          tasks: {
            build: {
              exec: { command: 'echo x >> count.txt && echo built' },
              inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
            },
          },
        }
        `,
      )
      const r1 = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['stable'],
        log: capturingLogger(fixture),
      })
      expect(r1.ok).toBe(true)
      expect(r1.outcomes[0]!.status).toBe('success')

      const r2 = await run({
        cwd: fixture.root,
        tasks: ['build'],
        projects: ['stable'],
        retries: 3,
        log: capturingLogger(fixture),
      })
      expect(r2.ok).toBe(true)
      expect(r2.outcomes[0]!.status).toBe('cache-hit')
      expect(lineCount(path.join(dir, 'count.txt'))).toBe(1)
    },
    TIMEOUT,
  )
})

describe('exec.retries — loader validation', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-retries-loader-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const load = async (exec: string) => {
    const file = path.join(dir, 'vx.config.mjs')
    await writeFile(file, `export default { tasks: { t: { exec: ${exec} } } }`)
    return loadProjectConfig(file)
  }

  it('rejects negative / non-integer / non-number retries', async () => {
    await expect(load(`{ command: 'x', retries: -1 }`)).rejects.toThrow(/non-negative integer/)
    await expect(load(`{ command: 'x', retries: 1.5 }`)).rejects.toThrow(/non-negative integer/)
    await expect(load(`{ command: 'x', retries: '2' }`)).rejects.toThrow(/non-negative integer/)
  })

  it('accepts 0 and positive integers', async () => {
    expect((await load(`{ command: 'x', retries: 0 }`)).tasks?.t?.exec?.retries).toBe(0)
    expect((await load(`{ command: 'x', retries: 2 }`)).tasks?.t?.exec?.retries).toBe(2)
  })

  it('rejects retries on a persistent task', async () => {
    await expect(load(`{ command: 'x', retries: 1, persistent: {} }`)).rejects.toThrow(
      /not allowed on a persistent task/,
    )
  })
})

describe('--retries — CLI parser', () => {
  it('parses --retries <n> and --retries=<n>', () => {
    expect(parseRunArgs(['build', '--retries', '2']).settings['run.retries']).toBe(2)
    expect(parseRunArgs(['build', '--retries=2']).settings['run.retries']).toBe(2)
    expect(parseRunArgs(['build', '--retries', '0']).settings['run.retries']).toBe(0)
    expect(parseRunArgs(['build']).settings['run.retries']).toBeUndefined()
  })

  it('rejects garbage values', () => {
    expect(parseRunArgs(['build', '--retries', '-1']).error).toMatch(/--retries/)
    expect(parseRunArgs(['build', '--retries', 'abc']).error).toMatch(/--retries/)
    expect(parseRunArgs(['build', '--retries', '1.5']).error).toMatch(/--retries/)
    expect(parseRunArgs(['build', '--retries=']).error).toMatch(/--retries/)
    expect(parseRunArgs(['build', '--retries']).error).toMatch(/--retries requires a value/)
  })
})

describe('retries — wire mapping', () => {})
