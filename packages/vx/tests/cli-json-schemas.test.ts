// Each read verb's `--format json` is a contract: `packages/vx/schemas/
// <verb>.json`, checked in and shipped, what CI and agents parse instead
// of scraping the pretty view. Held three ways: every output this suite
// provokes conforms (no undeclared key, none missing, each type); every
// field a schema declares is carried by some output here, so a schema
// cannot promise a field nothing prints; and each object's key list is
// the source type's, checked by the compiler (`keys<T>` below takes
// exactly the keys of T), so a field added to `InfoFacts` or
// `RunSummaryRow` fails here until its schema says it.

import { Database } from 'bun:sqlite'
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'bun:test'
import { applyMigration, type killedRun } from '../src/orchestrator/index.js'
import { runLockPath } from '../src/orchestrator/run-lock.js'
import type {
  InputsConfig,
  TaskOutputs,
  InputStability,
  ExecConfig,
  ExecEnv,
  PersistentConfig,
  ProjectConfig,
  TaskConfig,
} from '../src/config.js'
import type {
  InfoFacts,
  TaskFailure,
  TaskLog,
  PlanPrediction,
  RunPlan,
} from '../src/orchestrator/index.js'
import type {
  RunStep,
  CacheKeyDiff,
  CacheKeyExplanation,
  FlakyTask,
  InputDiffEntry,
  InvocationDetail,
  RunSummaryRow,
  WhyDidThisRerun,
} from '../src/history/index.js'
import type { PruneResult } from '../src/cache/layer.js'
import type { ClearResult } from '../src/cli/cache.js'
import type { TaskNode } from '../src/graph/index.js'
import type { Measure, OutcomeView, TaskView, WireEvent } from '../src/report/index.js'
import { formatPlanJson, type PlanTaskJson } from '../src/cli/plan-format.js'
import type { TaskStats } from '../src/cli/last.js'
import { docsIn } from './helpers/docs-pages.js'
import { declaredPaths, validate } from './helpers/json-schema.js'
import { CORE_INDEX } from './helpers/core-index.js'
import { edgesSource, PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const SCHEMAS = path.resolve(import.meta.dir, '..', 'schemas')
const TIMEOUT = 60_000

type Schema = Record<string, unknown>
const schema = (verb: string): Schema =>
  JSON.parse(readFileSync(path.join(SCHEMAS, `${verb}.json`), 'utf8')) as Schema

/** The keys of T, all of them and no others: the compiler holds the literal. */
function keys<T>(k: Record<keyof T, true>): string[] {
  return Object.keys(k).sort()
}

const CONFIG = (dep: boolean) => `export default {
  tasks: {
    build: {
      exec: { command: 'mkdir -p dist && cat src/a.txt > dist/o.txt' },
      ${dep ? "dependsOn: ['^build']," : ''}
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    },
    fail: { exec: { command: 'exit 3' } },
    // Rewrites an input build reads, so \`vx why\` names a writer.
    stamp: { exec: { command: 'printf changed > src/a.txt' } },
    flaky: {
      // A failure names a file, so vx last prints its locations.
      exec: { command: 'test -f ../../flag || { echo src/a.txt:1:2; exit 1; }' },
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
    },
    // Waits for a file: a run in progress, for vx last --live.
    // Writes once let go, so a follower reads its output as events.
    hold: { exec: { command: 'while [ ! -f ../../go ]; do sleep 0.05; done; echo held; echo held >&2' } },
    // Inputs that match nothing: a warning, which vx last keeps.
    lost: { exec: { command: 'true' }, inputs: { files: ['nowhere/**'] }, outputs: { files: [] }, cache: true },
  },
}`

// Every field a task config may carry, so \`vx show\` prints each once.
const KITCHEN = `export default {
  name: 'kitchen',
  tags: ['ui'],
  tasks: {
    all: {
      description: 'every field',
      dependsOn: ['build'],
      exec: {
        command: 'echo all',
        platforms: ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'],
        worker: 'ubuntu',
        remote: 'only',
        timeout: '5s',
        retries: 1,
        allowFailures: ['*', '!1'],
        env: { passThrough: ['HOME'], define: { MODE: 'x' }, secret: ['TOKEN'] },
        sandbox: {},
      },
      inputs: {
        files: ['src/**'],
        workspaceFiles: ['tsconfig.json'],
        env: ['NODE_ENV'],
        tasks: ['*'],
        runtime: ['echo r'],
        workspaceRuntime: ['echo w'],
        external: ['x'],
        stability: { strategy: 'mutable', severity: 'error' },
      },
      outputs: { files: ['dist/**'], workspaceFiles: ['out.txt'], clean: false },
      cache: true,
    },
    dev: { exec: { command: 'echo dev', persistent: { readyWhen: 'ready' } } },
    build: {
      exec: { command: 'true', platforms: ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] },
    },
    ask: { exec: { command: 'true', interactive: true } },
  },
}`

// A claim keying dependencies by name, so the kitchen's `inputs.external` is printed.
const EXTERNAL_CLAIM = `import { lockfileClaim } from ${JSON.stringify(CORE_INDEX)}
const names = (text) => new Map(text.split('\\n').filter((l) => l !== '').map((l) => {
  const [dir, ...pairs] = l.split(' ')
  return [dir, new Map(pairs.map((p) => p.split('=')))]
}))
const claim = lockfileClaim({
  file: 'deps.lock',
  version: 1,
  digest: (text) => new Map([...names(text)].map(([dir, m]) => [dir, JSON.stringify([...m])])),
  external: (text) => new Map([...names(text)].map(([dir, m]) => [dir, { install: '', names: m }])),
})
`

const TASK_VIEW: Required<TaskView> = {
  id: 'lib#build',
  project: 'lib',
  task: 'build',
  isGroup: false,
  requested: true,
  surfaced: true,
  persistent: false,
  command: 'tsc',
}
// Groups never reach a follower, so `isGroup` never prints on an outcome.
const OUTCOME_VIEW: Required<Omit<OutcomeView, 'isGroup'>> = {
  taskId: 'lib#build',
  status: 'cache-hit-remote',
  exitCode: 0,
  durationMs: 1.5,
  noCache: true,
  restoreFailed: true,
  outputsMissing: ['dist/**'],
  sandboxFailed: true,
  executorFailed: true,
  allowed: true,
  storedDurationMs: 2,
  storedCpuMs: 3,
  storedPeakRssBytes: 4,
  hash: 'abc',
  cpuMs: 1.25,
  peakRssBytes: 5,
  timedOut: true,
  notReady: 'timeout',
  inputMoved: 'src/a.txt',
  blockedBy: 'lib#fail',
  otherPlatform: { needs: ['darwin-arm64'], host: 'linux-x64' },
  admissionHeldMs: 6,
  queuedMs: 7,
  inputFiles: 8,
  inputChanges: { count: 1, first: [{ kind: 'file', name: 'src/a.txt', change: 'changed' }] },
  artifactBytes: 9,
  fetchMs: 10,
  saveMs: 11,
  restored: true,
  sandboxViolations: 1,
  sandboxViolationLines: ['denied /x'],
  wallclockStartNs: '1',
  wallclockEndNs: '2',
}
const MEASURE: Required<Measure> = { id: 'p#warm', def: 'd', durationMs: 3, cores: 1.5 }
const FOLLOW_UNSEEN: WireEvent[] = [
  { kind: 'run:start', info: { total: 2, concurrency: 4, requestedCount: 1, startedAtMs: 1 } },
  { kind: 'task:start', task: TASK_VIEW },
  { kind: 'task:complete', outcome: OUTCOME_VIEW },
  { kind: 'task:measure', measure: MEASURE },
  { kind: 'run:status', line: 'w', warn: true },
  { kind: 'step:start', id: 'vx:prefetch' },
  { kind: 'step:end', id: 'vx:prefetch', durationMs: 3, ok: true },
  { kind: 'run:stop' },
]

let root: string
const outputs: Record<string, unknown[]> = {
  init: [],
  docs: [],
  lock: [],
  show: [],
  info: [],
  why: [],
  last: [],
  cache: [],
  plan: [],
  error: [],
}

const vx = (args: string[], env: Record<string, string> = {}) => vxSync(root, args, { env })

// Every document as printed: a script reads one line per document.
const printed: { what: string; out: string }[] = []

function json(verb: string, args: string[], env: Record<string, string> = {}): void {
  const r = vx([verb, ...args, '--format', 'json'], env)
  if (r.code !== 0) throw new Error(`vx ${verb} ${args.join(' ')}: ${r.code}\n${r.err}`)
  printed.push({ what: `vx ${verb} ${args.join(' ')}`, out: r.out })
  outputs[verb]!.push(JSON.parse(r.out))
}

beforeAll(async () => {
  root = await makeWorkspace({ prefix: 'vx-json-schemas-' })
  await addProject(root, 'lib', { config: CONFIG(false), files: { 'src/a.txt': 'a' } })
  await addProject(root, 'app', {
    config: CONFIG(true),
    files: { 'src/a.txt': 'b' },
  })
  await addProject(root, 'kitchen', { config: KITCHEN })
  await addProject(root, 'bare')
  // A plugin, so \`vx info\` lists one; its config hook sets a setting,
  // so a setting's source reads \`plugin\` (the schema refused it).
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    `${PLUGIN_IMPORT}${EXTERNAL_CLAIM}export default { plugins: [${pluginSource('noop', "{ setup() {}, config(ws) { ws.run = { ...ws.run, timeout: '9m' } } }")}, ${edgesSource({ app: ['lib'] })}, ${pluginSource('claim', '{ fingerprint: claim.fingerprint, key: claim.key }')}], pipelines: { ci: { tasks: ['build'], filter: ['app...'] } } }\n`,
  )
  await writeFile(path.join(root, 'deps.lock'), 'packages/kitchen x=1\n')
  expect(vx(['run', 'build', '--filter', 'app...']).code).toBe(0)
  expect(vx(['run', 'lib#stamp']).code).toBe(0)
  expect(vx(['run', 'build', '--filter', 'app...']).code).toBe(0)
  expect(vx(['run', 'fail', '--filter', 'app...']).code).toBe(1)
  // One key that failed, passed and failed: a flaky task for \`vx info\`.
  expect(vx(['run', 'lib#flaky']).code).toBe(1)
  await writeFile(path.join(root, 'flag'), '')
  expect(vx(['run', 'lib#flaky']).code).toBe(0)
  await unlink(path.join(root, 'flag'))
  expect(vx(['run', 'lib#flaky', '--force']).code).toBe(1)

  // A task no selected project declares lists none: `[]`, which both the
  // list and the task-list branch held, so it matched two `oneOf` branches.
  for (const a of [
    [],
    ['kitchen'],
    ['bare'],
    ['kitchen#all'],
    ['build'],
    ['build', '--filter', 'bare'],
  ])
    json('show', a)
  json('info', [])
  // A variable a run refuses: `vx info` reports it, and why.
  json('info', [], { VX_RUN_TIMEOUT: 'abc' })
  json('why', ['app#build'])
  json('why', ['app#fail'])
  json('last', [])
  json('last', ['--list'])
  json('last', ['--failed'])
  json('last', ['--log', 'app#fail'])
  json('last', ['--stats'])
  expect(vx(['run', 'lib#lost']).code).toBe(0)
  json('last', [])
  // The entry a killed run leaves in the lock: `killedAfter`.
  const dead = path.join(runLockPath(realpathSync(root)), 'h-99999999-1-1')
  mkdirSync(path.dirname(dead), { recursive: true })
  writeFileSync(dead, '')
  json('last', [])
  await unlink(dead)
  const held = Bun.spawn({
    cmd: [process.execPath, BIN, 'run', 'lib#hold'],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  })
  for (let i = 0; i < 400 && vx(['last', '--live']).code !== 0; i++) await Bun.sleep(50)
  json('last', ['--live'])
  const follow = Bun.spawn({
    cmd: [process.execPath, BIN, 'last', '--live', '--follow', '--format', 'json'],
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
    stdout: 'pipe',
  })
  // Let go once the follower holds the snapshot, so it sees the output.
  const reader = follow.stdout.getReader()
  let followed = ''
  while (!followed.includes('\n')) {
    const { value, done } = await reader.read()
    if (done) break
    followed += new TextDecoder().decode(value)
  }
  await writeFile(path.join(root, 'go'), '')
  for (let r = await reader.read(); !r.done; r = await reader.read())
    followed += new TextDecoder().decode(r.value)
  expect(await follow.exited).toBe(0)
  expect(await held.exited).toBe(0)
  const lines = followed.trimEnd().split('\n')
  expect(lines.map((l) => (JSON.parse(l) as { kind?: string }).kind)).toEqual([
    undefined,
    'task:stdout',
    'task:stderr',
    'task:complete',
    'run:end',
    'run:done',
  ])
  for (const l of lines) outputs['last']!.push(JSON.parse(l))
  // The events a short follow does not reach, each field once.
  outputs['last']!.push(...FOLLOW_UNSEEN)
  json('last', ['--sql', 'SELECT project, task, cpu_ms, remote_error FROM runs'])
  // The flaky task passes again: the replayed failure names that run (`fixedIn`).
  await writeFile(path.join(root, 'flag'), '')
  expect(vx(['run', 'lib#flaky', '--force']).code).toBe(0)
  json('last', ['--failed'])
  // What only a sandbox, a moved input or a remote prefetch writes, kept
  // beside the failed run as a run that had them keeps it.
  const failedRun = (outputs['last']!.at(-1) as { invocation: { runId: string } }).invocation.runId
  const cacheDir = path.join(root, '.vx', 'cache')
  const kept = new Database(path.join(cacheDir, 'cache.db'))
  try {
    kept.run('UPDATE failures SET input_moved = ?, sandbox_fix = ? WHERE run_id = ?', [
      'src/a.txt',
      JSON.stringify({
        read: ['/r'],
        write: ['/w'],
        network: ['h'],
        systemInfo: ['s'],
        machLookup: ['m'],
        machRegister: ['r'],
        unixSockets: ['/u'],
        localBinding: true,
        withheld: ['/c'],
      }),
      failedRun,
    ])
    kept.run('INSERT INTO steps(run_id, seq, step, duration_ms, ok) VALUES (?, 0, ?, 3, 1)', [
      failedRun,
      'vx:prefetch',
    ])
  } finally {
    kept.close()
  }
  json('last', ['--failed'])
  const dry = vx(['run', 'build', '--filter', 'app...', '--dry', '--format', 'json'])
  expect(dry.code).toBe(0)
  printed.push({ what: 'vx run --dry --format json', out: dry.out })
  outputs['plan']!.push(JSON.parse(dry.out))
  const piped = vx(['pipeline', 'ci', '--dry', '--format', 'json'])
  expect(piped.code).toBe(0)
  printed.push({ what: 'vx pipeline --dry --format json', out: piped.out })
  outputs['plan']!.push(JSON.parse(piped.out))
  // What a workspace with two executors and a remote shows, built by hand:
  // the fields only those plugins provoke.
  const node = (id: string, description?: string) =>
    ({
      id,
      projectName: id.split('#')[0],
      taskName: id.split('#')[1],
      config: description === undefined ? {} : { description },
    }) as unknown as TaskNode
  outputs['plan']!.push(
    JSON.parse(
      formatPlanJson(
        {
          tasks: [
            {
              node: node('a#build', 'compile'),
              hash: 'k1',
              cacheStatus: 'hit-remote',
              deps: [],
              executor: 'remote',
              download: 'deferred',
              affected: {
                kind: 'input',
                file: 'packages/b/src/a.ts',
                project: 'b',
                via: ['b#build'],
              },
            },
            { node: node('a#ci'), hash: 'k2', cacheStatus: 'group', deps: ['a#build'] },
            {
              node: node('a#mac'),
              hash: 'k3',
              cacheStatus: 'skipped',
              deps: [],
              otherPlatform: { needs: ['darwin-arm64'], host: 'linux-x64' },
            },
            {
              node: node('a#app'),
              hash: 'k4',
              cacheStatus: 'skipped',
              deps: ['a#mac'],
              blockedBy: 'a#mac',
            },
          ],
          downloadDowngrades: [{ taskId: 'a#build', reason: 'a dependant reads its outputs' }],
        },
        'origin/main',
      ),
    ),
  )
  expect(vx(['run', 'build', '--filter', 'app...']).code).toBe(0)
  // History older than run ids: `vx why` falls back to the cache entry.
  const db = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  // The run's hits, kept packed (`run_hits`), are rows such a history never had.
  db.run('DELETE FROM run_hits')
  db.run("UPDATE runs SET run = NULL WHERE project = 'lib' AND task = 'build'")
  db.close()
  json('why', ['lib#build'])
  // A config that does not load: \`vx info\` names it.
  await addProject(root, 'broken', { config: 'export default { tasks: 1 }' })
  json('info', [])
  // A workspace file that does not load: \`vx info\` prints its facts and the error, exit 1.
  const wsFile = path.join(root, '.vx', 'workspace.mjs')
  const wsSource = readFileSync(wsFile, 'utf8')
  await writeFile(wsFile, 'export default {\n')
  const unloaded = vx(['info', '--format', 'json'])
  await writeFile(wsFile, wsSource)
  if (unloaded.code !== 1)
    throw new Error(`vx info under a broken workspace: ${unloaded.code}\n${unloaded.err}`)
  printed.push({ what: 'vx info (workspace file does not load)', out: unloaded.out })
  outputs['info']!.push(JSON.parse(unloaded.out))
  json('cache', ['clean', '--max-size', '1K', '--dry'])
  // Runs past the history's retention: the real prune names the rows it drops.
  const aged = new Database(path.join(root, '.vx', 'cache', 'cache.db'))
  const old = Date.now() - 40 * 86_400_000
  aged.query('UPDATE runs SET started_at = ?, ended_at = ?').run(old, old)
  aged.close()
  json('cache', ['clean', '--max-size', '1K'])
  json('cache', ['clean', '--dry'])
  // A refusal: exit 1, and the error document on stdout.
  const refused = vx(['show', 'nope', '--format', 'json'])
  if (refused.code !== 1) throw new Error(`vx show nope: ${refused.code}\n${refused.err}`)
  outputs['error']!.push(JSON.parse(refused.out))
  // The lock audit: no lock is a problem; a fresh one is up to date.
  await rm(path.join(root, 'packages', 'broken'), { recursive: true })
  const noLock = vx(['lock', '--check', '--format', 'json'])
  if (noLock.code !== 1) throw new Error(`vx lock --check: ${noLock.code}\n${noLock.err}`)
  outputs['lock']!.push(JSON.parse(noLock.out))
  expect(vx(['lock']).code).toBe(0)
  json('lock', ['--check'])
  // The init plan core writes itself: a directory with no Turbo or Nx
  // config (a repo with one is @vzn/vx-migrate's plan).
  const fresh = await mkdtemp(path.join(tmpdir(), 'vx-init-json-'))
  try {
    const p = Bun.spawnSync({
      cmd: [process.execPath, BIN, 'init', '--dry', '--format', 'json'],
      cwd: fresh,
      env: { ...process.env, NO_COLOR: '1' },
    })
    if (p.exitCode !== 0) throw new Error(`vx init: ${p.exitCode}\n${p.stderr.toString()}`)
    outputs['init']!.push(JSON.parse(p.stdout.toString()))
    // A mapper's plan, as @vzn/vx-migrate hands it to the seam: a task with a TODO.
    await mkdir(path.join(fresh, 'a'))
    let printed = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed += String(chunk)
      return true
    })
    try {
      await applyMigration({
        root: fresh,
        metas: [],
        plan: {
          headerNotes: [],
          projects: [
            {
              name: 'a',
              dir: path.join(fresh, 'a'),
              importLines: [],
              tasks: [
                { name: 'build', todos: ['add a cache block'], task: { exec: { command: 'tsc' } } },
              ],
            },
          ],
          extraFiles: [],
          notes: [],
        },
        source: 'package.json scripts',
        verb: 'vx-migrate',
        dry: true,
        force: false,
        init: true,
        json: true,
      })
    } finally {
      vi.restoreAllMocks()
    }
    outputs['init']!.push(JSON.parse(printed))
  } finally {
    await rm(fresh, { recursive: true, force: true })
  }
  const d = await docsIn(['cache', 'inputs', '--limit', '2', '--format', 'json'])
  if (d.code !== 0) throw new Error(`vx docs: ${d.code}\n${d.err}`)
  outputs['docs']!.push(JSON.parse(d.out))
}, TIMEOUT)

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const VERBS = ['show', 'info', 'why', 'last', 'cache', 'lock', 'init', 'docs', 'plan', 'error']

describe('read verbs hold their --format json to a checked-in schema', () => {
  it('print each document on one line', () => {
    expect(printed.length).toBeGreaterThan(0)
    const multi = printed.filter(({ out }) => out.trimEnd().includes('\n')).map((p) => p.what)
    expect(multi).toEqual([])
  })

  it('ships one schema per read verb, and nothing else', () => {
    expect(readdirSync(SCHEMAS).sort()).toEqual(VERBS.map((v) => `${v}.json`).sort())
  })

  for (const verb of VERBS) {
    it(`vx ${verb}: every output conforms and every declared field is printed`, () => {
      const s = schema(verb)
      const seen = new Set<string>()
      for (const out of outputs[verb]!) expect(validate(s, out, seen)).toEqual([])
      expect([...declaredPaths(s)].filter((p) => !seen.has(p))).toEqual([])
    })
  }

  it('a schema refuses what it does not declare, and what it requires missing', () => {
    const s = schema('info')
    const facts = outputs['info']![0] as Record<string, unknown>
    expect(validate(s, { ...facts, extra: 1 })).toEqual(['$: undeclared extra'])
    const { vx: _, ...missing } = facts
    expect(validate(s, missing)).toEqual(['$: missing vx'])
    expect(validate(s, { ...facts, projects: 1.5 })).toEqual(['$.projects: number is not integer'])
  })

  // `VX_RUN_CONCURRENCY` set, the workers' source is `env`: the schema
  // refused what `vx info --json` printed.
  it('info: the workers count from the variable conforms', () => {
    const facts = outputs['info']![0] as { workers: Record<string, unknown> }
    expect(
      validate(schema('info'), { ...facts, workers: { ...facts.workers, source: 'env' } }),
    ).toEqual([])
  })

  // A tool author reads a field's meaning from its schema: one with only a
  // type left them to guess what `keys` or `declared` counts.
  it('every field a schema declares says what it holds', () => {
    const bare: string[] = []
    const walk = (node: unknown, at: string): void => {
      if (node === null || typeof node !== 'object') return
      const o = node as Schema
      for (const [k, v] of Object.entries((o['properties'] ?? {}) as Record<string, Schema>))
        if (typeof v['description'] !== 'string' || v['description'] === '') bare.push(`${at}/${k}`)
      for (const [k, v] of Object.entries(o)) walk(v, `${at}/${k}`)
    }
    for (const verb of VERBS) walk(schema(verb), verb)
    expect(bare).toEqual([])
  })

  it('every object a schema declares closes its key set', () => {
    const open: string[] = []
    const walk = (node: unknown, at: string): void => {
      if (node === null || typeof node !== 'object') return
      const o = node as Schema
      if (o['properties'] !== undefined && o['additionalProperties'] !== false) open.push(at)
      for (const [k, v] of Object.entries(o)) walk(v, `${at}/${k}`)
    }
    for (const verb of VERBS) walk(schema(verb), verb)
    expect(open).toEqual([])
  })
})

describe('each schema object is its source type', () => {
  const props = (verb: string, ...route: string[]): string[] => {
    let node = schema(verb) as Schema
    for (const step of route) node = node[step] as Schema
    return Object.keys(node['properties'] as Schema).sort()
  }

  it('last --live --follow: each event', () => {
    const branches = (schema('last')['$defs'] as Schema)['event'] as { oneOf: Schema[] }
    const branch = (kind: string): Schema => {
      const b = branches.oneOf.find((o) => {
        const k = (o['properties'] as Record<string, Schema>)['kind']!
        return k['const'] === kind || (k['enum'] as string[] | undefined)?.includes(kind)
      })
      if (b === undefined) throw new Error(`no event ${kind}`)
      return b
    }
    const of = (kind: string, field: string): string[] =>
      Object.keys(
        ((branch(kind)['properties'] as Record<string, Schema>)[field]!['properties'] ??
          {}) as Schema,
      ).sort()
    const kinds: Record<WireEvent['kind'], true> = {
      'run:start': true,
      'task:start': true,
      'task:stdout': true,
      'task:stderr': true,
      'task:complete': true,
      'task:measure': true,
      'run:status': true,
      'step:start': true,
      'step:end': true,
      'run:end': true,
      'run:stop': true,
      'run:done': true,
    }
    for (const k of Object.keys(kinds)) branch(k)
    expect(of('task:start', 'task')).toEqual(Object.keys(TASK_VIEW).sort())
    expect(of('task:complete', 'outcome')).toEqual(Object.keys(OUTCOME_VIEW).sort())
    expect(of('task:measure', 'measure')).toEqual(Object.keys(MEASURE).sort())
  })
  const def = (verb: string, name: string, ...route: string[]) =>
    props(verb, '$defs', name, ...route)

  it('info', () => {
    expect(props('info')).toEqual(
      keys<InfoFacts>({
        vx: true,
        vxPath: true,
        handedOffFrom: true,
        bun: true,
        bunSupported: true,
        git: true,
        gitStatusCache: true,
        workspaceRoot: true,
        projects: true,
        tasks: true,
        defaultBuilds: true,
        plugins: true,
        workers: true,
        memory: true,
        cacheDir: true,
        cacheDirBytes: true,
        cacheStore: true,
        cacheStoreBytes: true,
        cacheVersion: true,
        schemaVersion: true,
        cacheEntries: true,
        cacheBytes: true,
        cacheIndexError: true,
        settings: true,
        orphans: true,
        runs24h: true,
        hits24h: true,
        restored24h: true,
        flakyTasks: true,
        lockfile: true,
        lockError: true,
        workspaceError: true,
        sandbox: true,
      }),
    )
    expect(props('info', 'properties', 'flakyTasks', 'items')).toEqual(
      keys<FlakyTask>({
        taskId: true,
        project: true,
        task: true,
        keys: true,
        passes: true,
        failures: true,
      }),
    )
  })

  it('last', () => {
    expect(def('last', 'invocation')).toEqual(
      keys<InvocationDetail>({
        runId: true,
        command: true,
        requestedTasks: true,
        cachePolicy: true,
        concurrency: true,
        flow: true,
        startedAt: true,
        endedAt: true,
        totalDurationMs: true,
        taskCount: true,
        failedCount: true,
        hitCount: true,
        hitLocalCount: true,
        hitRemoteCount: true,
        upToDateCount: true,
        restoredLocalCount: true,
        restoredRemoteCount: true,
        abortedCount: true,
        exitOk: true,
        commitSha: true,
        branch: true,
        dirty: true,
        ci: true,
        ciProvider: true,
        host: true,
        os: true,
        arch: true,
        vxVersion: true,
      }),
    )
    expect(def('last', 'stats')).toEqual(['branch', 'stats', 'window'])
    expect(def('last', 'taskStats')).toEqual(
      keys<TaskStats>({
        taskId: true,
        runs: true,
        p50DurationMs: true,
        p99DurationMs: true,
        successRate: true,
        hitRate: true,
        failureMode: true,
        maxPeakRssBytes: true,
        maxCpuParallelism: true,
      }),
    )
    expect(def('last', 'log')).toEqual(
      keys<TaskLog>({ runId: true, taskId: true, status: true, source: true, output: true }),
    )
    expect(def('last', 'task')).toEqual(
      keys<
        RunSummaryRow &
          Pick<
            TaskFailure,
            'dir' | 'inputMoved' | 'output' | 'locations' | 'sandboxFix' | 'fixedIn'
          >
      >({
        dir: true,
        runId: true,
        project: true,
        task: true,
        status: true,
        exitCode: true,
        durationMs: true,
        startedAt: true,
        endedAt: true,
        cacheHit: true,
        restored: true,
        cached: true,
        hash: true,
        cpuMs: true,
        peakRssBytes: true,
        peakCores: true,
        avgRssBytes: true,
        placement: true,
        outputBytes: true,
        blocks: true,
        wallclockStartNs: true,
        wallclockEndNs: true,
        blockedBy: true,
        timedOut: true,
        allowed: true,
        sandboxViolations: true,
        notReady: true,
        remoteError: true,
        forwarded: true,
        inputMoved: true,
        attempts: true,
        queuedMs: true,
        output: true,
        locations: true,
        sandboxFix: true,
        fixedIn: true,
      }),
    )
    expect(def('last', 'task', 'properties', 'sandboxFix')).toEqual(
      keys<NonNullable<TaskFailure['sandboxFix']>>({
        read: true,
        write: true,
        network: true,
        systemInfo: true,
        machLookup: true,
        machRegister: true,
        unixSockets: true,
        localBinding: true,
        withheld: true,
      }),
    )
    expect(props('last', 'oneOf', '0', 'properties', 'steps', 'items')).toEqual(
      keys<RunStep>({ id: true, durationMs: true, ok: true }),
    )
    expect(props('last', 'oneOf', '0', 'properties', 'killedAfter')).toEqual(
      keys<NonNullable<Awaited<ReturnType<typeof killedRun>>>>({ pid: true, startedAt: true }),
    )
  })

  it('why', () => {
    expect(def('why', 'why')).toEqual(
      keys<WhyDidThisRerun>({
        runId: true,
        taskId: true,
        found: true,
        thisRun: true,
        previousRun: true,
        hashChanged: true,
        note: true,
      }),
    )
    expect(def('why', 'why', 'properties', 'thisRun')).toEqual(
      keys<NonNullable<WhyDidThisRerun['thisRun']>>({
        hash: true,
        status: true,
        cacheHit: true,
        restored: true,
        cached: true,
        startedAt: true,
      }),
    )
    expect(def('why', 'why', 'properties', 'previousRun')).toEqual(
      keys<NonNullable<WhyDidThisRerun['previousRun']>>({
        hash: true,
        status: true,
        cacheHit: true,
        restored: true,
        startedAt: true,
      }),
    )
    expect(def('why', 'diff')).toEqual(
      keys<CacheKeyDiff>({
        runId: true,
        taskId: true,
        found: true,
        previousRunId: true,
        entries: true,
        unchangedCount: true,
        note: true,
      }),
    )
    expect(def('why', 'diff', 'properties', 'entries', 'items')).toEqual(
      keys<InputDiffEntry>({ kind: true, name: true, change: true, before: true, after: true }),
    )
    expect(def('why', 'explanation')).toEqual(
      keys<CacheKeyExplanation>({
        taskId: true,
        project: true,
        task: true,
        latestEntry: true,
        note: true,
      }),
    )
    expect(def('why', 'explanation', 'properties', 'latestEntry')).toEqual(
      keys<NonNullable<CacheKeyExplanation['latestEntry']>>({
        hash: true,
        command: true,
        exitCode: true,
        durationMs: true,
        sizeBytes: true,
        createdAt: true,
      }),
    )
  })

  it('cache', () => {
    expect(def('cache', 'prune')).toEqual(
      keys<Omit<PruneResult, 'unremovable'> & { dry: boolean }>({
        dry: true,
        evicted: true,
        bytesFreed: true,
        orphans: true,
        orphanBytes: true,
        historyRows: true,
        historyBytes: true,
      }),
    )
    expect(def('cache', 'clear')).toEqual(
      keys<ClearResult>({ dry: true, cleared: true, bytesFreed: true }),
    )
  })

  it('plan', () => {
    expect(props('plan', 'properties', 'tasks', 'items')).toEqual(
      keys<PlanTaskJson>({
        id: true,
        project: true,
        task: true,
        hash: true,
        cacheStatus: true,
        deps: true,
        command: true,
        p50Ms: true,
        executor: true,
        download: true,
        description: true,
        affected: true,
        otherPlatform: true,
        blockedBy: true,
      }),
    )
    expect(props('plan', 'properties', 'predicted')).toEqual(
      keys<PlanPrediction>({ wallMs: true, workMs: true, unknownCount: true, criticalPath: true }),
    )
    expect(props('plan', 'properties', 'downloadDowngrades', 'items')).toEqual(
      keys<NonNullable<RunPlan['downloadDowngrades']>[number]>({ taskId: true, reason: true }),
    )
  })

  it('show', () => {
    expect(def('show', 'project', 'properties', 'config')).toEqual(
      keys<ProjectConfig>({ name: true, tags: true, tasks: true }),
    )
    expect(def('show', 'taskConfig')).toEqual(
      keys<TaskConfig>({
        description: true,
        exec: true,
        dependsOn: true,
        inputs: true,
        outputs: true,
        cache: true,
      }),
    )
    const exec = ['taskConfig', 'properties', 'exec'] as const
    expect(def('show', ...exec)).toEqual(
      keys<ExecConfig>({
        command: true,
        remote: true,
        env: true,
        timeout: true,
        retries: true,
        allowFailures: true,
        persistent: true,
        interactive: true,
        sandbox: true,
        platforms: true,
        worker: true,
      }),
    )
    expect(def('show', ...exec, 'properties', 'env')).toEqual(
      keys<ExecEnv>({ passThrough: true, define: true, secret: true }),
    )
    expect(def('show', ...exec, 'properties', 'persistent')).toEqual(
      keys<PersistentConfig>({ readyWhen: true }),
    )
    expect(def('show', 'taskConfig', 'properties', 'inputs')).toEqual(
      keys<InputsConfig>({
        files: true,
        workspaceFiles: true,
        env: true,
        tasks: true,
        runtime: true,
        workspaceRuntime: true,
        stability: true,
        external: true,
      }),
    )
    expect(def('show', 'taskConfig', 'properties', 'outputs')).toEqual(
      keys<TaskOutputs>({
        files: true,
        workspaceFiles: true,
        clean: true,
      }),
    )
    expect(def('show', 'taskConfig', 'properties', 'inputs', 'properties', 'stability')).toEqual(
      keys<InputStability>({ strategy: true, severity: true }),
    )
  })
})
