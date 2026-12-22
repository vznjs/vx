// `--cache-download` phase 1: the deferral eligibility gate, the plan-time mode
// decision, and the deferred/materialise/converge lifecycle end to end
// through a real `run()` with a fake remote executor.
//
// See docs/design/download-policy-cas-cache-2026-08.md §14.

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { commandWindows, planRun, run } from './helpers/orchestrator.js'
import { formatPlanJson, formatPlanText } from '../src/cli/plan-format.js'
import { deferralEligibility, resolveDownloadModes } from '../src/orchestrator/download-policy.js'
import { DeferredOutputs } from '../src/orchestrator/deferred-outputs.js'
import type { TaskNode } from '../src/graph/index.js'
import { edgesSource, pluginSource } from './helpers/plugin.js'

// ── unit: the eligibility gate ──────────────────────────────────────

/** `spec` is a cached task's `inputs` and `cache` fields in one object. */
function node(
  id: string,
  spec?: { inputs?: unknown } & Record<string, unknown>,
  deps: string[] = [],
): TaskNode {
  const [projectName, taskName] = id.split('#') as [string, string]
  const { inputs, ...outputs } = spec ?? {}
  return {
    id,
    projectName,
    taskName,
    projectDir: `/ws/${projectName}`,
    deps,
    config: {
      exec: { command: 'true' },
      ...(inputs === undefined ? {} : { inputs }),
      ...(Object.keys(outputs).length === 0 ? {} : { ...outputs, cache: true }),
    },
  } as unknown as TaskNode
}

const graph = (...ns: TaskNode[]): Map<string, TaskNode> => new Map(ns.map((n) => [n.id, n]))

describe('deferralEligibility', () => {
  it('a disjoint-prefix sibling does NOT force the producer eager', () => {
    // The shape every real workspace has: `test` reads src/**, `build`
    // writes dist/**. The coarse "same project" rule would mark build
    // ineligible and leave --cache-download=none with nothing to defer.
    const nodes = graph(
      node('a#build', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
      node('a#test', { inputs: { files: ['src/**'] }, outputs: { files: [] } }),
    )
    expect(deferralEligibility(nodes).has('a#build')).toBe(false)
  })

  it('an uncached task a cached one folds is a reader on its inputs', () => {
    // Its key folds its inputs, and `report` folds that key: deferring
    // `gen` moved both keys with the transfer flag.
    const nodes = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
      node('a#check', { inputs: { files: ['out/**'] } }, ['a#gen']),
      node('b#report', { inputs: { files: ['src/**'] }, outputs: { files: [] } }, ['a#check']),
    )
    expect(deferralEligibility(nodes).get('a#gen')).toBe('a#check reads out with inputs.files')
    // CONTROL: one no cached task folds keys nothing, and defers nothing less.
    const alone = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
      node('a#check', { inputs: { files: ['out/**'] } }, ['a#gen']),
    )
    expect(deferralEligibility(alone).has('a#gen')).toBe(false)
    // CONTROL: with no inputs it has no key to read; `report` never hits.
    const keyless = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
      node('a#check', undefined, ['a#gen']),
      node('b#report', { inputs: { files: ['src/**'] }, outputs: { files: [] } }, ['a#check']),
    )
    expect(deferralEligibility(keyless).has('a#gen')).toBe(false)
  })

  it('an OVERLAPPING same-project reader forces the producer eager', () => {
    // The false-positive control's twin: here the consumer really can read
    // the producer's outputs, so the key could move with deferral.
    const nodes = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] } }),
      node('a#build', { inputs: { files: ['gen/**'] }, outputs: { files: ['dist/**'] } }),
    )
    const out = deferralEligibility(nodes)
    expect(out.get('a#gen')).toContain('a#build reads gen')
    expect(out.has('a#build')).toBe(false)
  })

  it('the OVERLAP is a path question, not a spelling one', () => {
    // `./gen/**` and `gen/**` name one tree to the input resolver, the
    // sandbox and the watcher — and, before item 441, two different static
    // prefixes to this gate, which then deferred a producer its reader can
    // see. Every spelling `normalizeGlob` exists for, on either side, plus
    // the literal directory entry `asTrees` expands to a whole tree.
    const spellings: [string, string][] = [
      ['./gen/**', 'gen/**'],
      ['gen/**', './gen/**'],
      ['gen//**', 'gen/sub/**'],
      ['gen/./sub/**', 'gen/sub/**'],
      ['gen/*/', 'gen/x/**'],
      ['gen/**', 'gen/'],
    ]
    for (const [out, read] of spellings) {
      const nodes = graph(
        node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: [out] } }),
        node('a#build', { inputs: { files: [read] }, outputs: { files: ['dist/**'] } }),
      )
      expect([out, read, deferralEligibility(nodes).has('a#gen')]).toEqual([out, read, true])
    }
  })

  it('CONTROL: the folding does not make disjoint prefixes overlap', () => {
    // The same spellings on trees that really are disjoint stay eligible —
    // otherwise the row above would pass by refusing everything.
    for (const [out, read] of [
      ['./gen/**', 'src/**'],
      ['gen//**', './src/**'],
      ['gen/', 'src/'],
    ] as [string, string][]) {
      const nodes = graph(
        node('a#gen', { inputs: { files: ['src2/**'] }, outputs: { files: [out] } }),
        node('a#build', { inputs: { files: [read] }, outputs: { files: ['dist/**'] } }),
      )
      expect([out, read, deferralEligibility(nodes).has('a#gen')]).toEqual([out, read, false])
    }
  })

  it('a leading wildcard reads everything, so it forces eager', () => {
    const nodes = graph(
      node('a#build', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
      node('a#lint', { inputs: { files: ['**/*.ts'] }, outputs: { files: [] } }),
    )
    expect(deferralEligibility(nodes).get('a#build')).toContain('the whole project')
  })

  it('workspaceFiles on either side forces eager', () => {
    const wsOut = graph(
      node('a#gen', {
        inputs: { files: ['src/**'] },
        outputs: { files: [], workspaceFiles: ['g/**'] },
      }),
    )
    expect(deferralEligibility(wsOut).get('a#gen')).toContain('outputs.workspaceFiles')
    const wsIn = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
      node('b#use', {
        inputs: { files: ['src/**'], workspaceFiles: ['a/dist/**'] },
        outputs: { files: [] },
      }),
    )
    expect(deferralEligibility(wsIn).get('a#gen')).toContain('inputs.workspaceFiles')
  })

  it('a runtime-command reader forces eager — its reads cannot be bounded', () => {
    // The hole the first cut had: the gate compared GLOBS, but a
    // `inputs.runtime` command is a shell command that can `cat` the
    // producer's outputs, and its stdout is folded into the key. Deferral
    // sharpens it further by skipping the output clean, so a stale prior
    // build is exactly what such a command would sample.
    const nodes = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
      node('a#use', {
        inputs: { files: ['src/**'], runtime: [{ command: 'cat out/gen.txt' }] },
        outputs: { files: ['dist/**'] },
      }),
    )
    expect(deferralEligibility(nodes).get('a#gen')).toContain('inputs.runtime')
  })

  it('a workspaceRuntime reader does the same, across projects', () => {
    const nodes = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
      node('b#use', {
        inputs: { files: ['src/**'], workspaceRuntime: [{ command: 'cat a/out/gen.txt' }] },
        outputs: { files: ['dist/**'] },
      }),
    )
    expect(deferralEligibility(nodes).has('a#gen')).toBe(true)
  })

  it('CONTROL: a run with no runtime inputs still defers', () => {
    // Without this the fix above could degenerate into "refuse everything".
    const nodes = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
      node('a#use', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
    )
    expect(deferralEligibility(nodes).has('a#gen')).toBe(false)
  })

  // Held since item 765's sweep, which found each of the next five open.
  it('an output INSIDE a sibling’s read prefix forces eager: test reads src, build writes src/gen', () => {
    // The overlap runs both ways: a reader under the output (the row
    // above) and an output under the reader. Checking only the first let
    // src/gen defer while test's key read src/** — a key that moved with
    // whether the bytes were fetched.
    const nodes = graph(
      node('a#build', { inputs: { files: ['schema/**'] }, outputs: { files: ['src/gen/**'] } }),
      node('a#test', { inputs: { files: ['src/**'] }, outputs: { files: [] } }),
    )
    expect(deferralEligibility(nodes).get('a#build')).toBe('a#test reads src with inputs.files')
  })

  it('a task’s own outputs never make it ineligible: its key excludes them', () => {
    const nodes = graph(
      node('a#codegen', { inputs: { files: ['src/**'] }, outputs: { files: ['src/gen/**'] } }),
    )
    expect(deferralEligibility(nodes).size).toBe(0)
  })

  it('a prefix that only shares characters is disjoint: dist2 is not under dist', () => {
    const nodes = graph(
      node('a#build', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
      node('a#pack', { inputs: { files: ['dist2/**'] }, outputs: { files: ['pkg/**'] } }),
    )
    expect(deferralEligibility(nodes).has('a#build')).toBe(false)
  })

  it('a task with no outputs is never named: there is nothing of it to keep home', () => {
    const nodes = graph(
      node('a#build', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
      node('a#probe', {
        inputs: { files: ['src/**'], runtime: ['node -v'] },
        outputs: { files: [] },
      }),
    )
    expect([...deferralEligibility(nodes).keys()]).toEqual(['a#build'])
  })

  it('project boundaries hold: a different project cannot force it eager', () => {
    const nodes = graph(
      node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] } }),
      node('b#build', { inputs: { files: ['gen/**'] }, outputs: { files: ['dist/**'] } }),
    )
    expect(deferralEligibility(nodes).has('a#gen')).toBe(false)
  })
})

describe('resolveDownloadModes', () => {
  const nodes = graph(
    node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
    node('a#local', { inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] } }),
  )

  it('policy `all` keeps every task eager — the byte-identical default', () => {
    const r = resolveDownloadModes({
      nodes,
      policy: 'all',
      localPlaced: () => false,
      remoteOnly: new Set(),
    })
    expect([...r.modeOf.values()]).toEqual(['eager', 'eager'])
    expect(r.downgrades.size).toBe(0)
  })

  it('policy `none` defers remote-placed eligible tasks only', () => {
    const r = resolveDownloadModes({
      nodes,
      policy: 'none',
      localPlaced: (id) => id === 'a#local',
      remoteOnly: new Set(),
    })
    expect(r.modeOf.get('a#gen')).toBe('deferred')
    expect(r.modeOf.get('a#local')).toBe('eager')
  })

  it('policy `toplevel` keeps the REQUESTED tasks eager and defers the rest', () => {
    const requested = graph(
      {
        ...node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }),
        requested: false,
      } as TaskNode,
      {
        ...node('a#ship', { inputs: { files: ['src/**'] }, outputs: { files: ['pkg/**'] } }),
        requested: true,
      } as TaskNode,
    )
    const r = resolveDownloadModes({
      nodes: requested,
      policy: 'toplevel',
      localPlaced: () => false,
      remoteOnly: new Set(),
    })
    expect(r.modeOf.get('a#ship')).toBe('eager')
    expect(r.modeOf.get('a#gen')).toBe('deferred')
  })

  it('`toplevel` brings home the tasks a requested group stands for', () => {
    const cached = (id: string, deps: string[] = []) =>
      node(id, { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }, deps)
    const group = (id: string, dependsOn: string[], deps: string[], requested = false) =>
      ({ ...node(id, undefined, deps), config: { dependsOn }, requested }) as unknown as TaskNode
    const r = resolveDownloadModes({
      nodes: graph(
        group('a#ci', ['build', 'c#pack'], ['a#build', 'c#pack'], true),
        group('a#build', ['compile', '^build'], ['a#compile', 'b#build']),
        cached('a#compile', ['b#build']),
        cached('b#build'),
        cached('c#pack'),
      ),
      policy: 'toplevel',
      localPlaced: () => false,
      remoteOnly: new Set(),
    })
    expect(Object.fromEntries(r.modeOf)).toEqual({
      'a#compile': 'eager',
      'b#build': 'deferred',
      'c#pack': 'eager',
    })
  })

  it('a task one on another remote executor builds on comes home, at any depth', () => {
    const cached = (id: string, deps: string[] = []) =>
      node(id, { inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }, deps)
    const nodes = graph(
      cached('a#x'),
      cached('b#x', ['a#x']),
      cached('c#x', ['b#x']),
      cached('d#x'),
    )
    const [pool, other] = [{}, {}]
    const modes = (c: object) =>
      Object.fromEntries(
        resolveDownloadModes({
          nodes,
          policy: 'none',
          localPlaced: () => false,
          remoteOnly: new Set(),
          executors: new Map([
            ['a#x', pool],
            ['b#x', pool],
            ['c#x', c],
            ['d#x', pool],
          ]),
        }).modeOf,
      )
    expect(modes(other)).toEqual({
      'a#x': 'eager',
      'b#x': 'eager',
      'c#x': 'deferred',
      'd#x': 'deferred',
    })
    expect(new Set(Object.values(modes(pool)))).toEqual(new Set(['deferred']))
  })

  it('`toplevel` still honours the eligibility gate for the rest', () => {
    // A requested task is eager because it was asked for; an intermediate
    // whose outputs another key can read is eager because it MUST be.
    const nodes2 = graph(
      {
        ...node('a#gen', { inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] } }),
        requested: false,
      } as TaskNode,
      {
        ...node('a#build', { inputs: { files: ['gen/**'] }, outputs: { files: ['dist/**'] } }),
        requested: true,
      } as TaskNode,
    )
    const r = resolveDownloadModes({
      nodes: nodes2,
      policy: 'toplevel',
      localPlaced: () => false,
      remoteOnly: new Set(),
    })
    expect(r.modeOf.get('a#gen')).toBe('eager')
    expect(r.downgrades.get('a#gen')).toContain('a#build reads gen')
  })

  it('a group task gets no mode: it has no outputs to place', () => {
    const group = {
      id: 'a#ci',
      projectName: 'a',
      taskName: 'ci',
      projectDir: '/ws/a',
      deps: ['a#gen'],
      config: {},
    } as unknown as TaskNode
    const r = resolveDownloadModes({
      nodes: graph(...nodes.values(), group),
      policy: 'none',
      localPlaced: () => false,
      remoteOnly: new Set(),
    })
    expect([...r.modeOf.keys()].sort()).toEqual(['a#gen', 'a#local'])
  })

  it("`remote: 'only'` stays never — --cache-download cannot override it", () => {
    const r = resolveDownloadModes({
      nodes,
      policy: 'none',
      localPlaced: () => false,
      remoteOnly: new Set(['a#gen']),
    })
    expect(r.modeOf.get('a#gen')).toBe('never')
  })
})

// ── e2e: a real run() with a fake remote executor ───────────────────

const silent = (): NonNullable<Parameters<typeof run>[0]['log']> =>
  ({ status: () => undefined, error: () => undefined }) as unknown as NonNullable<
    Parameters<typeof run>[0]['log']
  >

interface Fake {
  executed: string[]
  materialized: string[]
  failMaterialize?: boolean
  failProducer?: boolean
  deferAlways?: boolean
  /** It answers from its own store: nothing ran. */
  replayed?: { ranMs?: number }
  /** A pause before the fetch writes: no window of the producer's own command can cover it. */
  materializeDelayMs?: number
}

/**
 * pkg-a#gen runs on a fake REMOTE executor and writes `out/gen.txt`;
 * pkg-b#use runs LOCALLY and cats that file. Cross-project, so the
 * eligibility gate leaves `gen` deferrable.
 */
async function fixture(
  opts: {
    consumers?: number
    failMaterialize?: boolean
    failProducer?: boolean
    chain?: boolean
    deferAlways?: boolean
  } = {},
): Promise<{
  root: string
  cleanup: () => void
}> {
  const root = mkdtempSync(path.join(tmpdir(), 'vx-download-'))
  await Bun.write(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true }))
  await Bun.write(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await mkdir(path.join(root, 'packages', 'pkg-a', 'src'), { recursive: true })
  await Bun.write(
    path.join(root, 'packages', 'pkg-a', 'package.json'),
    JSON.stringify({ name: 'pkg-a', version: '0.0.0' }),
  )
  await Bun.write(path.join(root, 'packages', 'pkg-a', 'src', 'in.txt'), 'seed\n')
  await Bun.write(
    path.join(root, 'packages', 'pkg-a', 'vx.config.mjs'),
    `export default { tasks: {
       gen: {
         exec: { command: 'true' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true,
       },
     } }`,
  )
  // `chain`: an intermediate between the deferred producer and the local
  // consumer, so the producer is TWO hops away and only the transitive walk
  // can find it. It must be a GROUP: an ordinary task here runs locally, and
  // its OWN direct-dep materialisation would fetch the producer whatever the
  // walk does — measured, and it made the first version of this fixture prove
  // nothing. A group never executes, so it can never materialise.
  if (opts.chain === true) {
    await mkdir(path.join(root, 'packages', 'pkg-c', 'src'), { recursive: true })
    await Bun.write(
      path.join(root, 'packages', 'pkg-c', 'package.json'),
      JSON.stringify({ name: 'pkg-c', version: '0.0.0' }),
    )
    await Bun.write(path.join(root, 'packages', 'pkg-c', 'src', 'm.txt'), 'm\n')
    await Bun.write(
      path.join(root, 'packages', 'pkg-c', 'vx.config.mjs'),
      `export default { tasks: {
         mid: { dependsOn: ['^gen'] },
       } }`,
    )
  }
  const consumers = opts.consumers ?? 1
  const edges: Record<string, string[]> = opts.chain === true ? { 'pkg-c': ['pkg-a'] } : {}
  for (let i = 0; i < consumers; i++) {
    const name = `pkg-b${i === 0 ? '' : i}`
    edges[name] = [opts.chain === true ? 'pkg-c' : 'pkg-a']
    await mkdir(path.join(root, 'packages', name, 'src'), { recursive: true })
    await Bun.write(
      path.join(root, 'packages', name, 'package.json'),
      JSON.stringify({ name, version: '0.0.0' }),
    )
    await Bun.write(path.join(root, 'packages', name, 'src', 'x.txt'), 'x\n')
    await Bun.write(
      path.join(root, 'packages', name, 'vx.config.mjs'),
      `export default { tasks: {
         use: {
           exec: { command: 'cat ../pkg-a/out/gen.txt > used.txt' },
           dependsOn: ['${opts.chain === true ? '^mid' : '^gen'}'],
           inputs: { files: ['src/**'] }, outputs: { files: ['used.txt'] }, cache: true,
         },
       } }`,
    )
  }
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource([
      pluginSource(
        'org/fake-remote',
        `{ executor() {
           return {
             name: 'fake-remote',
             capabilities: { remote: true },
             accepts: (t) => t.taskId.endsWith('#gen'),
             async execute(req) {
               const fake = (globalThis.__vxDownload ??= { executed: [], materialized: [] })
               fake.executed.push(req.taskId)
               const write = async () => {
                 const { mkdir } = await import('node:fs/promises')
                 const p = await import('node:path')
                 await mkdir(p.join(req.cwd, 'out'), { recursive: true })
                 await Bun.write(p.join(req.cwd, 'out', 'gen.txt'), 'GENERATED')
               }
               if (fake.failProducer === true) {
                 return { exitCode: 7, durationMs: 1, stdout: '', stderr: 'boom', violations: [] }
               }
               const base = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [], ...(fake.replayed && { replayed: fake.replayed }) }
               if (req.download === 'deferred' || fake.deferAlways === true) {
                 return { ...base, outputs: { kind: 'deferred', materialize: async () => {
                   fake.materialized.push(req.taskId)
                   if (fake.failMaterialize === true) throw new Error('blob evicted from CAS')
                   if (fake.materializeDelayMs !== undefined) await Bun.sleep(fake.materializeDelayMs)
                   await write()
                 } } }
               }
               await write()
               return base
             },
           }
         },
       }`,
      ),
      edgesSource(edges),
    ]),
  )
  await Bun.spawn(['git', 'init', '-q'], { cwd: root }).exited
  const g = globalThis as unknown as { __vxDownload?: Fake }
  g.__vxDownload = {
    executed: [],
    materialized: [],
    ...(opts.failMaterialize === true ? { failMaterialize: true } : {}),
    ...(opts.failProducer === true ? { failProducer: true } : {}),
    ...(opts.deferAlways === true ? { deferAlways: true } : {}),
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const fake = (): Fake => (globalThis as unknown as { __vxDownload: Fake }).__vxDownload

describe('--cache-download end to end', () => {
  it('key identity: all and none derive byte-identical keys', async () => {
    const a = await fixture()
    try {
      const eager = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        log: silent(),
        handleSignals: false,
      })
      const deferred = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        download: 'none',
        cache: { localRead: false, localWrite: true, remoteRead: false, remoteWrite: true },
        log: silent(),
        handleSignals: false,
      })
      expect(eager.outcomes[0]!.hash).toBe(deferred.outcomes[0]!.hash)
      expect(deferred.outcomes[0]!.cache?.deferred).toBe(true)
    } finally {
      a.cleanup()
    }
  })

  it('a deferred task writes NO local entry, and clears the last build', async () => {
    const a = await fixture()
    try {
      const stale = path.join(a.root, 'packages', 'pkg-a', 'out', 'gen.txt')
      await mkdir(path.dirname(stale), { recursive: true })
      await writeFile(stale, 'STALE')
      const r = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(fake().materialized).toEqual([])
      // Left there, the next step outside vx took the old build after a green run.
      expect(existsSync(stale)).toBe(false)
      // A second run must MISS (no entry was written), not hit.
      const again = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(again.outcomes[0]!.status).toBe('success')
      expect(fake().executed.length).toBe(2)
    } finally {
      a.cleanup()
    }
  })

  // Counted as a run of 1 ms, its usual time became 1 ms, and `vx why` said
  // the save had failed.
  it('a task an executor answers from its own store is a remote hit', async () => {
    const a = await fixture()
    try {
      const gen = async () => {
        const r = await run({
          cwd: a.root,
          tasks: ['gen'],
          projects: ['pkg-a'],
          download: 'none',
          log: silent(),
          handleSignals: false,
        })
        return r.outcomes[0]!
      }
      expect((await gen()).status).toBe('success')
      fake().replayed = { ranMs: 3000 }
      const again = await gen()
      expect([again.status, again.cache?.stored, again.cache?.deferred]).toEqual([
        'cache-hit-remote',
        { durationMs: 3000 },
        true,
      ])
      expect(fake().materialized).toEqual([])

      // Its files brought here and saved, it is a hit still, counted once: as
      // a save too it left the footer -1 misses, and the bar threw.
      const status: string[] = []
      const here = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        log: { ...silent(), status: (l: string) => status.push(l) } as never,
        handleSignals: false,
      })
      expect(here.outcomes[0]!.status).toBe('cache-hit-remote')
      expect(status.join('\n')).toContain('remote 1↓')
    } finally {
      a.cleanup()
    }
  })

  it('a local consumer materialises its producer lazily, then converges to a local entry', async () => {
    const a = await fixture()
    try {
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(fake().materialized).toEqual(['pkg-a#gen'])
      // The consumer's command actually read the bytes.
      expect(await readFile(path.join(a.root, 'packages', 'pkg-b', 'used.txt'), 'utf8')).toBe(
        'GENERATED',
      )
      // Convergence: the producer now has an ordinary entry, so a fresh
      // run hits locally and never reaches the executor again.
      const before = fake().executed.length
      const second = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(second.outcomes[0]!.status).toBe('cache-hit')
      expect(fake().executed.length).toBe(before)
    } finally {
      a.cleanup()
    }
  })

  it('a local consumer of a fetched producer is saved', async () => {
    const a = await fixture()
    try {
      const said: string[] = []
      const log = {
        status: (m: string) => said.push(m),
        error: (m: string) => said.push(m),
      } as unknown as ReturnType<typeof silent>
      const use = async (extra: Partial<Parameters<typeof run>[0]>): Promise<string> => {
        const r = await run({
          cwd: a.root,
          tasks: ['use'],
          projects: ['pkg-b'],
          log,
          handleSignals: false,
          ...extra,
        })
        return r.outcomes.find((x) => x.node.id === 'pkg-b#use')!.status
      }
      expect(await use({ download: 'none' })).toBe('success')
      expect(await use({ download: 'none' })).toBe('cache-hit')
      expect(said.filter((m) => m.includes('changed while it ran'))).toEqual([])
    } finally {
      a.cleanup()
    }
  })

  it('materialisation wipes the declared outputs first: a straggler in out/ is gone', async () => {
    // `restoreHit` cleans before it writes; the deferred path mirrors it so
    // a file the producer no longer emits cannot survive under a fresh
    // materialisation. The straggler sits beside the real output, in the
    // declared tree, and only the wipe removes it.
    const a = await fixture()
    try {
      const straggler = path.join(a.root, 'packages', 'pkg-a', 'out', 'stale.txt')
      await mkdir(path.dirname(straggler), { recursive: true })
      await writeFile(straggler, 'STALE')
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(fake().materialized).toEqual(['pkg-a#gen'])
      expect([
        existsSync(straggler),
        await readFile(path.join(a.root, 'packages', 'pkg-a', 'out', 'gen.txt'), 'utf8'),
      ]).toEqual([false, 'GENERATED'])
    } finally {
      a.cleanup()
    }
  })

  // A fetch writes the producer's outputs as a restore does, and `vx watch`
  // takes a write in a cycle no command window covers for the user's edit
  // (`sawEvent`): with none, a deferred fetch started one more cycle.
  it("a fetch is a writer of the run's command windows", async () => {
    const a = await fixture()
    try {
      fake().materializeDelayMs = 100
      const windows = commandWindows()
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        handoff: { commandWindows: windows },
        log: silent(),
        handleSignals: false,
      })
      const out = path.join(a.root, 'packages', 'pkg-a', 'out', 'gen.txt')
      const t = (await stat(out)).ctimeMs
      expect([r.ok, fake().materialized, windows.writerDuring('', out, t, t)]).toEqual([
        true,
        ['pkg-a#gen'],
        'pkg-a#gen',
      ])
    } finally {
      a.cleanup()
    }
  })

  it('two consumers share ONE materialisation', async () => {
    const a = await fixture({ consumers: 2 })
    try {
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b', 'pkg-b1'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(fake().materialized).toEqual(['pkg-a#gen'])
    } finally {
      a.cleanup()
    }
  })

  it('a failed materialisation fails the CONSUMER, naming the producer', async () => {
    const a = await fixture({ failMaterialize: true })
    try {
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(false)
      const producer = r.outcomes.find((o) => o.node.id === 'pkg-a#gen')!
      const consumer = r.outcomes.find((o) => o.node.id === 'pkg-b#use')!
      expect(producer.status).toBe('success')
      expect(consumer.status).toBe('failed')
    } finally {
      a.cleanup()
    }
  })

  it('--dry SHOWS what would stay remote and why anything was kept eager', async () => {
    // The gate downgrades silently, so without this surface a user who asks
    // for --cache-download=none and gets no deferral has nothing to read. Phase 1
    // claimed the --dry surface and shipped without it; this is the pin that
    // would have caught that.
    const a = await fixture()
    try {
      const plan = await planRun({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      const gen = plan.tasks.find((t) => t.node.id === 'pkg-a#gen')
      expect(gen?.download).toBe('deferred')
      const text = formatPlanText(plan)
      expect(text).toContain('would keep outputs remote')

      // …and the downgrade path names the reason rather than staying silent.
      await Bun.write(
        path.join(a.root, 'packages', 'pkg-a', 'vx.config.mjs'),
        `export default { tasks: {
           gen: {
             exec: { command: 'true' },
             inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true,
           },
           reader: {
             dependsOn: ['gen'],
             exec: { command: 'true' },
             inputs: { files: ['out/**'], tasks: [] }, outputs: { files: ['d/**'] }, cache: true,
           },
         } }`,
      )
      // BOTH tasks must be in the run graph: the gate asks whether any key
      // IN THIS RUN could observe the producer, and a task nobody requested
      // computes no key here (the design's cross-run residual — an
      // undeclared reader is outside the contract either way).
      const plan2 = await planRun({
        cwd: a.root,
        tasks: ['gen', 'reader'],
        projects: ['pkg-a'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(plan2.downloadDowngrades?.some((d) => d.taskId === 'pkg-a#gen')).toBe(true)
      expect(formatPlanText(plan2)).toContain('kept eager')
    } finally {
      a.cleanup()
    }
  })

  it('the JSON plan carries the download decision and the refusals', async () => {
    // The scripting surface. `formatPlanJson` enumerates its fields, so a
    // new PlannedTask field does NOT appear there for free — the text plan
    // and the JSON plan are separate promises and both have to be kept.
    const a = await fixture()
    try {
      await Bun.write(
        path.join(a.root, 'packages', 'pkg-a', 'vx.config.mjs'),
        `export default { tasks: {
           gen: {
             exec: { command: 'true' },
             inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true,
           },
           reader: {
             dependsOn: ['gen'],
             exec: { command: 'true' },
             inputs: { files: ['out/**'], tasks: [] }, outputs: { files: ['d/**'] }, cache: true,
           },
         } }`,
      )
      const withDowngrade = JSON.parse(
        formatPlanJson(
          await planRun({
            cwd: a.root,
            tasks: ['gen', 'reader'],
            projects: ['pkg-a'],
            download: 'none',
            log: silent(),
            handleSignals: false,
          }),
        ),
      ) as { downloadDowngrades?: Array<{ taskId: string; reason: string }> }
      expect(withDowngrade.downloadDowngrades?.some((d) => d.taskId === 'pkg-a#gen')).toBe(true)

      // …and a deferring task carries the per-task field. `gen` is the one
      // the fake REMOTE executor accepts — `reader` falls to the local
      // executor and is eager by placement, which is correct and would make
      // this assertion prove nothing.
      const deferring = JSON.parse(
        formatPlanJson(
          await planRun({
            cwd: a.root,
            tasks: ['gen'],
            projects: ['pkg-a'],
            download: 'none',
            log: silent(),
            handleSignals: false,
          }),
        ),
      ) as { tasks: Array<{ id: string; download?: string }> }
      expect(deferring.tasks.find((t) => t.id === 'pkg-a#gen')?.download).toBe('deferred')
    } finally {
      a.cleanup()
    }
  })

  it('a failed materialisation still reports the producer as left-remote', async () => {
    // The entry is cleared only on SUCCESS, so a failed fetch must still
    // appear in the run's "left outputs remote" line — that is exactly when
    // the user needs telling that the tree is not current.
    const a = await fixture({ failMaterialize: true })
    try {
      const lines: string[] = []
      const stderr: string[] = []
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        log: {
          status: (l: string) => lines.push(l),
          error: () => undefined,
          taskStderr: (_n: unknown, chunk: string) => stderr.push(chunk),
        } as unknown as NonNullable<Parameters<typeof run>[0]['log']>,
        handleSignals: false,
      })
      expect(r.ok).toBe(false)
      expect(lines.some((l) => l.includes('left outputs remote') && l.includes('pkg-a#gen'))).toBe(
        true,
      )
      // `r.ok === false` alone does not test this module: with the fetch
      // failure SWALLOWED the run still fails, because the consumer's `cat`
      // then hits a missing file. The whole repo stayed green that way. What
      // separates the two is the diagnostic — a materialisation failure is
      // the CONSUMER's failure, raised here, naming the producer and the
      // remedy, instead of a bare `No such file` from a shell.
      const diag = stderr.find((c) => c.includes('could not fetch deferred outputs'))
      expect(diag).toBeDefined()
      expect(diag).toContain('pkg-a#gen')
      expect(diag).toContain('blob evicted from CAS')
      expect(diag).toContain('--cache-download=all')
    } finally {
      a.cleanup()
    }
  })

  it('a materialised producer is no longer left-remote', async () => {
    // The row above holds the failure half; this one holds the success
    // half. An entry leaves the pending set only when its fetch landed,
    // so a producer a consumer materialised must be missing from the
    // "left outputs remote" line — deleting that removal survived the
    // whole core suite (item 643) because nothing read the line on the
    // success path.
    const a = await fixture()
    try {
      const lines: string[] = []
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        log: {
          status: (l: string) => lines.push(l),
          error: () => undefined,
        } as unknown as NonNullable<Parameters<typeof run>[0]['log']>,
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(fake().materialized).toEqual(['pkg-a#gen'])
      expect(lines.filter((l) => l.includes('left outputs remote'))).toEqual([])
    } finally {
      a.cleanup()
    }
  })

  it('materialises a producer TWO hops away — the walk is the whole closure', async () => {
    // `materializeFor` takes the transitive dependency closure, because which
    // upstream bytes a command reads is unknowable and `dependsOn` is what
    // declares the reach. Every other row here puts the deferred producer one
    // hop from the consumer, where a direct-deps-only walk finds it anyway —
    // so cutting the walk to direct deps left the whole repo green.
    //
    // pkg-b#use -> pkg-c#mid -> pkg-a#gen. Only pkg-a#gen is deferred, and
    // pkg-c#mid reads nothing, so the middle edge carries no bytes: if the
    // walk stops at direct deps, nothing fetches gen and the consumer's `cat`
    // fails on a file that was never brought home.
    const a = await fixture({ chain: true })
    try {
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        download: 'none',
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(fake().materialized).toEqual(['pkg-a#gen'])
      expect(await readFile(path.join(a.root, 'packages', 'pkg-b', 'used.txt'), 'utf8')).toBe(
        'GENERATED',
      )
    } finally {
      a.cleanup()
    }
  })

  it('a materialisation failure trips --fail-fast like any other failure', async () => {
    const a = await fixture({ consumers: 2, failMaterialize: true })
    try {
      const r = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b', 'pkg-b1'],
        download: 'none',
        failFast: true,
        // Strict ordering, as the scheduler's own fail-fast pins use: with
        // both consumers in flight at once they would BOTH legitimately
        // fail (fail-fast stops queued dispatch, in-flight work finishes),
        // which proves nothing about the trip.
        concurrency: 1,
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(false)
      expect(r.outcomes.find((o) => o.node.id === 'pkg-a#gen')!.status).toBe('success')
      const consumerStatuses = r.outcomes
        .filter((o) => o.node.taskName === 'use')
        .map((o) => o.status)
      // One consumer failed on the fetch; the queued one never dispatched.
      expect(consumerStatuses.filter((st) => st === 'failed').length).toBe(1)
      expect(consumerStatuses.filter((st) => st === 'skipped').length).toBe(1)
    } finally {
      a.cleanup()
    }
  })

  it('--cache-download=all is unchanged: outputs land eagerly, entry saved, no deferral', async () => {
    const a = await fixture()
    try {
      const r = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        log: silent(),
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(r.outcomes[0]!.cache?.deferred).toBeUndefined()
      expect(fake().materialized).toEqual([])
      expect(await readFile(path.join(a.root, 'packages', 'pkg-a', 'out', 'gen.txt'), 'utf8')).toBe(
        'GENERATED',
      )
    } finally {
      a.cleanup()
    }
  })

  // A distributed run's worker whose upload no remote took holds the files
  // alone: saved from this disk, the entry held whatever stale files lay
  // here (2026-10-25).
  it('an executor that cannot bring the files here answers deferred to an eager request: nothing saved', async () => {
    const a = await fixture({ deferAlways: true, failMaterialize: true })
    try {
      const stale = path.join(a.root, 'packages', 'pkg-a', 'out', 'gen.txt')
      await mkdir(path.dirname(stale), { recursive: true })
      await writeFile(stale, 'STALE')
      const lines: string[] = []
      const r = await run({
        cwd: a.root,
        tasks: ['gen'],
        projects: ['pkg-a'],
        log: {
          status: (l: string) => lines.push(l),
          error: () => undefined,
        } as unknown as NonNullable<Parameters<typeof run>[0]['log']>,
        handleSignals: false,
      })
      expect(r.ok).toBe(true)
      expect(r.outcomes[0]!.cache?.deferred).toBe(true)
      expect(lines.filter((l) => l.includes('left outputs remote'))).toEqual([
        '  Deferred: left outputs remote: pkg-a#gen',
      ])
      const again = await run({
        cwd: a.root,
        tasks: ['use'],
        projects: ['pkg-b'],
        log: silent(),
        handleSignals: false,
      })
      expect(fake().executed).toEqual(['pkg-a#gen', 'pkg-a#gen'])
      expect(again.outcomes.find((o) => o.node.id === 'pkg-b#use')!.status).toBe('failed')
    } finally {
      a.cleanup()
    }
  })
})

// ── the gate's own failure mode, end to end ─────────────────────────

/**
 * A SAME-project reader of the producer's outputs: `gen` runs on the fake
 * remote executor, `use` runs locally and reads what it wrote. The gate is
 * the only thing keeping `use`'s key from moving with `--cache-download`, because
 * a local consumer materialises its deferred producers only after missing —
 * `execute-task` computes the key first, over whatever is on disk then.
 */
async function sameProjectFixture(
  readGlob: string,
): Promise<{ root: string; cleanup: () => void }> {
  const root = mkdtempSync(path.join(tmpdir(), 'vx-download-same-'))
  await Bun.write(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true }))
  await Bun.write(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
  await mkdir(path.join(root, 'packages', 'pkg-a', 'src'), { recursive: true })
  await Bun.write(
    path.join(root, 'packages', 'pkg-a', 'package.json'),
    JSON.stringify({ name: 'pkg-a', version: '0.0.0' }),
  )
  await Bun.write(path.join(root, 'packages', 'pkg-a', 'src', 'in.txt'), 'seed\n')
  await Bun.write(
    path.join(root, 'packages', 'pkg-a', 'vx.config.mjs'),
    `export default { tasks: {
       gen: {
         exec: { command: 'true' },
         inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true,
       },
       use: {
         exec: { command: 'cat out/gen.txt > used.txt' },
         dependsOn: ['gen'],
         inputs: { files: ${JSON.stringify([readGlob])}, tasks: [] },
         outputs: { files: ['used.txt'] },
         cache: true,
       },
     } }`,
  )
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource([
      pluginSource(
        'org/fake-remote',
        `{ executor() {
           return {
             name: 'fake-remote',
             capabilities: { remote: true },
             accepts: (t) => t.taskId.endsWith('#gen'),
             async execute(req) {
               const write = async () => {
                 const { mkdir } = await import('node:fs/promises')
                 const p = await import('node:path')
                 await mkdir(p.join(req.cwd, 'out'), { recursive: true })
                 await Bun.write(p.join(req.cwd, 'out', 'gen.txt'), 'GENERATED')
               }
               const base = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
               if (req.download === 'deferred') {
                 return { ...base, outputs: { kind: 'deferred', materialize: write } }
               }
               await write()
               return base
             },
           }
         },
       }`,
      ),
    ]),
  )
  await Bun.spawn(['git', 'init', '-q'], { cwd: root }).exited
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

async function consumerKey(readGlob: string, download?: 'none'): Promise<string> {
  const f = await sameProjectFixture(readGlob)
  try {
    const r = await run({
      cwd: f.root,
      tasks: ['use'],
      log: silent(),
      handleSignals: false,
      ...(download === undefined ? {} : { download }),
    })
    const use = r.outcomes.find((o) => o.node.taskName === 'use')!
    expect(use.status).toBe('success')
    return use.hash!
  } finally {
    f.cleanup()
  }
}

describe('a reader that can see the producer keeps its key under --cache-download', () => {
  it('holds however the read glob is spelled', async () => {
    // `--cache-download` is transfer tuning and is never folded into a key, so
    // the ONLY way it can move one is through what is on disk when the key
    // is derived — the channel `deferralEligibility` closes. Before item
    // 441 the plain spelling held and `./out/**` did not: the same tree,
    // two keys, decided by a flag.
    for (const glob of ['out/**', './out/**', 'out//**', 'out/']) {
      expect([glob, await consumerKey(glob, 'none')]).toEqual([glob, await consumerKey(glob)])
    }
  }, 60_000)
})

// `materializeFor` walks the consumer's whole dependency closure, and did so
// by recursion: a producer 50,000 tasks down threw `RangeError` into the
// consumer (item 737's builder takes that depth).
describe('materializeFor on a 50,000-deep closure', () => {
  it('fetches the producer at the bottom, once', async () => {
    const DEPTH = 50_000
    const nodes = new Map<string, TaskNode>()
    for (let i = 0; i < DEPTH; i++) {
      const n = node(
        `app#t${i}`,
        { outputs: { files: [] } },
        i + 1 < DEPTH ? [`app#t${i + 1}`] : [],
      )
      nodes.set(n.id, n)
    }
    const deferred = new DeferredOutputs({
      nodes,
      cache: {} as never,
      workspaceRoot: '/ws',
      nestedDirsByProject: new Map(),
      localWrite: false,
      log: { status() {} } as never,
    })
    const fetched: string[] = []
    const bottom = `app#t${DEPTH - 1}`
    deferred.register(bottom, {
      materialize: async () => void fetched.push(bottom),
      hash: 'h',
      entry: { taskId: bottom, command: 'true', durationMs: 0, stdout: '' },
    })
    await deferred.materializeFor(nodes.get('app#t0')!)
    expect([fetched, deferred.pending()]).toEqual([[bottom], []])
  })
})

// The registry alone, without a run: each row holds a rule of
// `deferred-outputs.ts` the end-to-end fixture above cannot see (C-37).
describe('DeferredOutputs', () => {
  const registry = (
    nodes: Map<string, TaskNode>,
    extra: Partial<ConstructorParameters<typeof DeferredOutputs>[0]> = {},
  ): DeferredOutputs =>
    new DeferredOutputs({
      nodes,
      cache: {} as never,
      workspaceRoot: '/ws',
      nestedDirsByProject: new Map(),
      localWrite: false,
      log: { status() {} } as never,
      ...extra,
    })
  const entry = (taskId: string, materialize: () => Promise<void>) => ({
    materialize,
    hash: `h-${taskId}`,
    entry: { taskId, command: 'true', durationMs: 0, stdout: '' },
  })

  it('pending() names the left-remote tasks in sorted order, not registration order', () => {
    const deferred = registry(graph(node('app#z'), node('app#a')))
    deferred.register(
      'app#z',
      entry('app#z', async () => {}),
    )
    deferred.register(
      'app#a',
      entry('app#a', async () => {}),
    )
    expect(deferred.pending()).toEqual(['app#a', 'app#z'])
  })

  it('producers of one consumer are fetched concurrently: each starts before any ends', async () => {
    const nodes = graph(
      node('app#p', { outputs: { files: [] } }),
      node('app#q', { outputs: { files: [] } }),
      node('app#use', undefined, ['app#p', 'app#q']),
    )
    const deferred = registry(nodes)
    const events: string[] = []
    for (const id of ['app#p', 'app#q']) {
      deferred.register(
        id,
        entry(id, async () => {
          events.push(`start ${id}`)
          await Promise.resolve()
          events.push(`end ${id}`)
        }),
      )
    }
    await deferred.materializeFor(nodes.get('app#use')!)
    expect(events).toEqual(['start app#p', 'start app#q', 'end app#p', 'end app#q'])
  })

  it('a diamond closure visits each task once: 2^n paths are not 2^n walks', async () => {
    // Ladder of 20 diamonds: every rung reaches the next through two tasks.
    const nodes = new Map<string, TaskNode>()
    const RUNGS = 20
    for (let i = 0; i < RUNGS; i++) {
      const next = i + 1 < RUNGS ? [`app#l${i + 1}`, `app#r${i + 1}`] : []
      for (const side of ['l', 'r']) {
        const n = node(`app#${side}${i}`, { outputs: { files: [] } }, next)
        nodes.set(n.id, n)
      }
    }
    const root = node('app#use', undefined, ['app#l0', 'app#r0'])
    nodes.set(root.id, root)
    let lookups = 0
    const counted = new Map(nodes)
    const get = counted.get.bind(counted)
    counted.get = (id: string) => {
      if (id !== root.id) lookups++
      return get(id)
    }
    const deferred = registry(counted)
    // One deferred task outside the closure, so there is something to look for.
    deferred.register(
      'other#x',
      entry('other#x', async () => {}),
    )
    await deferred.materializeFor(root)
    expect(lookups).toBe(2 * RUNGS)
  })

  it('with nothing deferred, a closure is not walked at all', async () => {
    // Every miss of every run asks; the walk is the size of the graph (Q-1).
    const nodes = graph(node('app#a'), node('app#use', undefined, ['app#a']))
    let lookups = 0
    const counted = new Map(nodes)
    const get = counted.get.bind(counted)
    counted.get = (id: string) => {
      lookups++
      return get(id)
    }
    await registry(counted).materializeFor(nodes.get('app#use')!)
    expect(lookups).toBe(0)
  })

  it('a fetch stays inside its project: a nested project is neither wiped nor saved', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'vx-deferred-'))
    try {
      const appDir = path.join(root, 'app')
      const nested = path.join(appDir, 'sub')
      await mkdir(path.join(appDir, 'stale'), { recursive: true })
      await mkdir(nested, { recursive: true })
      await writeFile(path.join(appDir, 'stale', 'old.txt'), 'old')
      await writeFile(path.join(nested, 'keep.txt'), 'nested')
      const producer = { ...node('app#gen', { outputs: { files: ['**'] } }), projectDir: appDir }
      const consumer = node('other#use', undefined, ['app#gen'])
      const saved: unknown[] = []
      const deferred = registry(graph(producer, consumer), {
        workspaceRoot: root,
        nestedDirsByProject: new Map([['app', [nested]]]),
        localWrite: true,
        cache: {
          memo: {},
          save: async (a: { hash: string; outputFiles: string[] }) =>
            void saved.push({ hash: a.hash, outputFiles: a.outputFiles }),
        } as never,
      })
      deferred.register(
        'app#gen',
        entry('app#gen', async () => {
          await mkdir(path.join(appDir, 'out'), { recursive: true })
          await writeFile(path.join(appDir, 'out', 'gen.txt'), 'GENERATED')
        }),
      )
      await deferred.materializeFor(consumer)
      expect({
        straggler: existsSync(path.join(appDir, 'stale', 'old.txt')),
        nested: await readFile(path.join(nested, 'keep.txt'), 'utf8'),
        saved,
        pending: deferred.pending(),
      }).toEqual({
        straggler: false,
        nested: 'nested',
        saved: [{ hash: 'h-app#gen', outputFiles: [path.join(appDir, 'out', 'gen.txt')] }],
        pending: [],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('an entry with no key is fetched for its consumer but saves nothing (X-123)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'vx-deferred-'))
    try {
      const appDir = path.join(root, 'app')
      await mkdir(appDir, { recursive: true })
      const producer = {
        ...node('app#gen', { outputs: { files: ['out/**'] } }),
        projectDir: appDir,
      }
      const consumer = node('other#use', undefined, ['app#gen'])
      const saved: string[] = []
      const deferred = registry(graph(producer, consumer), {
        workspaceRoot: root,
        localWrite: true,
        cache: {
          memo: {},
          save: async (a: { hash?: string }) => void saved.push(`${a.hash}`),
        } as never,
      })
      const { hash: _, ...unkeyed } = entry('app#gen', async () => {
        await mkdir(path.join(appDir, 'out'), { recursive: true })
        await writeFile(path.join(appDir, 'out', 'gen.txt'), 'GENERATED')
      })
      deferred.register('app#gen', unkeyed)
      await deferred.materializeFor(consumer)
      expect({
        fetched: await readFile(path.join(appDir, 'out', 'gen.txt'), 'utf8'),
        saved,
        pending: deferred.pending(),
      }).toEqual({ fetched: 'GENERATED', saved: [], pending: [] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
