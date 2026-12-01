// Unit tests for the restore-tier stability gate. `dependsOnSiblingOutputs`
// decides whether a task's cache key is provably independent of any upstream's
// OUTPUTS — a wrong "stable" verdict is a stale-hit vector, because execute-task
// reuses a preProbed hash WITHOUT recomputing. `deriveStableKeys` feeds it the
// TRANSITIVE-upstream output producers (a producer reached through a no-output
// intermediate still poisons the key); these cases hand the gate that set
// directly, so they pin the GATE, never the fold that builds it. The fold is
// pinned over a real graph by `local-shortcircuit.test.ts` — "a producer
// reached THROUGH a stable intermediate" and "the workspace-output flag
// crosses a GROUP intermediate" (item 426; the header used to claim these
// cases covered it, and both accumulators survived the whole suite).

import { describe, expect, it } from 'bun:test'
import {
  dependsOnSiblingOutputs,
  gatedOutputs,
  workspaceInputsReach,
} from '../src/orchestrator/stable-keys.js'
import type { TaskNode } from '../src/graph/index.js'

const node = (
  project: string,
  cache: { files?: string[]; workspaceFiles?: string[] } | undefined,
): TaskNode =>
  ({
    projectName: project,
    config:
      cache === undefined
        ? {}
        : {
            inputs: { files: cache.files ?? ['**'], workspaceFiles: cache.workspaceFiles ?? [] },
            outputs: { files: [] },
            cache: true,
          },
  }) as unknown as TaskNode

describe('dependsOnSiblingOutputs — restore-tier stability gate', () => {
  it('a cache-disabled task is never gated here (caller filters on cacheEnabled)', () => {
    expect(dependsOnSiblingOutputs(node('B', undefined), new Set(['B']), true)).toBe(false)
  })

  it('a project-relative reader with a same-project outputs.files producer upstream → unstable', () => {
    // Direct or TRANSITIVE: `outputProjects ∋ own project` is all that matters.
    expect(dependsOnSiblingOutputs(node('B', { files: ['**'] }), new Set(['B']), false)).toBe(true)
  })

  describe('a same-project producer whose writes are all declared (A-20)', () => {
    const declared = (outputs: string[], wide: string[] = []) => ({
      wide: new Set(wide),
      outputsOf: new Map([['B', outputs]]),
    })
    const gate = (inputs: string[], same: ReturnType<typeof declared>) =>
      dependsOnSiblingOutputs(
        {
          projectName: 'B',
          config: {
            inputs: { files: inputs },
            outputs: { files: [] },
            cache: true,
          },
        } as unknown as TaskNode,
        new Set(['B']),
        false,
        undefined,
        same,
      )

    it('reaches a reader only where the globs meet', () => {
      expect(gate(['src/**'], declared(['dist/**']))).toBe(false)
      expect(gate(['src/**', 'package.json'], declared(['dist', 'build/**']))).toBe(false)
      expect(gate(['dist/**'], declared(['dist/**']))).toBe(true)
      expect(gate(['src/**'], declared(['src/gen/**']))).toBe(true)
      expect(gate(['src/gen/a.ts'], declared(['src/**']))).toBe(true)
      expect(gate(['**/*.ts'], declared(['dist/**']))).toBe(true)
      expect(gate(['src/**'], declared(['**/*.js']))).toBe(true)
    })

    // `outputsOf` holds the reader's own outputs too: a reader writing
    // inside a producer's tree restored ahead of it, beside its clean and
    // extract, and either lost the producer's temp file (a hit read
    // `failed`) or had its own file cleaned from a green run (M-5;
    // invariant 2 of docs/design/overlapping-outputs-2026-09.md).
    it('stays unstable when its own outputs meet another task’s', () => {
      const writing = (outputs: string[], project: string[]) =>
        dependsOnSiblingOutputs(
          {
            projectName: 'B',
            config: { inputs: { files: ['src/**'] }, outputs: { files: outputs }, cache: true },
          } as unknown as TaskNode,
          new Set(['B']),
          false,
          undefined,
          declared(project),
        )
      expect(writing(['app/[id]/page.js'], ['app/**', 'app/[id]/page.js'])).toBe(true)
      expect(writing(['dist/types/**'], ['dist/**', 'dist/types/**'])).toBe(true)
      // CONTROL: its own outputs alone, or beside a tree they do not meet.
      expect(writing(['types/**'], ['types/**'])).toBe(false)
      expect(writing(['types/**'], ['dist/**', 'types/**'])).toBe(false)
    })

    it('an output its own `!` inputs take back whole does not reach it (X-54)', () => {
      expect(gate(['**/*', '!dist/**'], declared(['dist/**']))).toBe(false)
      expect(gate(['**/*', '!dist'], declared(['dist/**', 'dist']))).toBe(false)
      expect(gate(['**/*', '!coverage/**'], declared(['coverage/lcov.info']))).toBe(false)
      // CONTROL: a partial take-back, or one over another tree, still reaches.
      expect(gate(['**/*', '!dist/*.js'], declared(['dist/**']))).toBe(true)
      expect(gate(['**/*', '!dist/**'], declared(['dist/**', 'out/**']))).toBe(true)
      expect(gate(['**/*'], declared(['dist/**']))).toBe(true)
    })

    it('stays project-wide for undeclared writes or no declared outputs', () => {
      expect(gate(['src/**'], declared(['dist/**'], ['B']))).toBe(true)
      expect(gate(['src/**'], declared([]))).toBe(true)
    })

    // A server keyed on `files: []` behind another server in its project.
    it('does not reach a task reading and writing no file of the project', () => {
      expect(gate([], declared(['dist/**'], ['B']))).toBe(false)
      expect(gate([], declared([]))).toBe(false)
      expect(
        dependsOnSiblingOutputs(
          {
            projectName: 'B',
            config: { inputs: { files: [] }, outputs: { files: [] }, cache: true },
          } as unknown as TaskNode,
          new Set(['B']),
          false,
        ),
      ).toBe(false)
      // CONTROL: one file read, or one written, stays in reach.
      expect(gate(['package.json'], declared([], ['B']))).toBe(true)
      expect(
        dependsOnSiblingOutputs(
          {
            projectName: 'B',
            config: { inputs: { files: [] }, outputs: { files: ['out/**'] }, cache: true },
          } as unknown as TaskNode,
          new Set(['B']),
          false,
          undefined,
          declared([], ['B']),
        ),
      ).toBe(true)
    })
  })

  it('a project-relative reader whose only upstream producer is ANOTHER project → STABLE', () => {
    // Project boundaries are hard: pkg-A's outputs.files land in pkg-A's dir,
    // which pkg-B's project-relative `**` cannot read. Must NOT over-mark — this
    // is the common-case optimization (cross-project build → test).
    expect(dependsOnSiblingOutputs(node('B', { files: ['**'] }), new Set(['A']), false)).toBe(false)
  })

  it('a workspaceFiles reader with ANY cross-project outputs.files producer upstream → unstable', () => {
    // A boundary-free ws-glob can reach into any project's dir.
    expect(
      dependsOnSiblingOutputs(
        node('B', { files: [], workspaceFiles: ['packages/a/**'] }),
        new Set(['A']),
        false,
      ),
    ).toBe(true)
  })

  it('a workspaceFiles reader with only an outputs.workspaceFiles producer upstream → unstable', () => {
    // Root-anchored outputs (no outputs.files anywhere) are carried by the
    // separate hasWsOutputUpstream boolean.
    expect(
      dependsOnSiblingOutputs(
        node('B', { files: [], workspaceFiles: ['shared/**'] }),
        new Set<string>(),
        true,
      ),
    ).toBe(true)
  })

  it('a PROJECT-RELATIVE reader with an outputs.workspaceFiles producer upstream → unstable', () => {
    // The asymmetry that produced a real stale hit. A root-anchored output is
    // boundary-IGNORING by design, so it can land inside THIS task's own
    // project dir — where an ordinary project-relative `**` reads it. Neither
    // of the other two clauses sees that: `upstreamOutputProjects` holds the
    // PRODUCER's project, not this one, and the workspace-reader clause needs
    // this task to read workspace-anchored inputs, which it does not.
    //
    // So `hasWsOutputUpstream` alone has to make the key preliminary,
    // regardless of how this task reads. That is the conservative direction
    // the gate's own contract demands ("when in doubt, unstable"), and it
    // matches the graph-wide restore-tier disable that already exists for
    // exactly this escape hatch.
    expect(dependsOnSiblingOutputs(node('B', { files: ['**'] }), new Set(['A']), true)).toBe(true)
    // Even with NO outputs.files producer anywhere upstream.
    expect(dependsOnSiblingOutputs(node('B', { files: ['**'] }), new Set<string>(), true)).toBe(
      true,
    )
  })

  it('a task with no output producers upstream at all → STABLE', () => {
    expect(dependsOnSiblingOutputs(node('B', { files: ['**'] }), new Set<string>(), false)).toBe(
      false,
    )
    expect(
      dependsOnSiblingOutputs(
        node('B', { files: ['**'], workspaceFiles: ['x/**'] }),
        new Set<string>(),
        false,
      ),
    ).toBe(false)
  })
})

describe('workspaceInputsReach — a workspace reader against its producers', () => {
  it('a root literal reaches no package; a package-tree glob reaches that package', () => {
    expect(workspaceInputsReach(['turbo.json'], ['packages/a', 'packages/b'])).toBe(false)
    expect(workspaceInputsReach(['tsconfig.base.json', '!README.md'], ['packages/a'])).toBe(false)
    expect(workspaceInputsReach(['packages/a/src/**'], ['packages/a'])).toBe(true)
    expect(workspaceInputsReach(['packages/a/src/**'], ['packages/b'])).toBe(false)
    // An ancestor literal reaches everything under it; a bare glob everything.
    expect(workspaceInputsReach(['packages'], ['packages/a'])).toBe(true)
    expect(workspaceInputsReach(['packages/**'], ['packages/a'])).toBe(true)
    expect(workspaceInputsReach(['**/*.md'], ['packages/a'])).toBe(true)
    expect(workspaceInputsReach(['{packages,apps}/**'], ['packages/a'])).toBe(true)
    // A producer at the workspace root is reachable by anything.
    expect(workspaceInputsReach(['turbo.json'], ['.'])).toBe(true)
    // Negations never reach.
    expect(workspaceInputsReach(['!packages/a/**'], ['packages/a'])).toBe(false)
    expect(workspaceInputsReach(['!**/*.md'], ['packages/a'])).toBe(false)
    // The prefix stops at the first wildcard segment: `packages`, not `packages/src`.
    expect(workspaceInputsReach(['packages/*/src/**'], ['packages/a'])).toBe(true)
  })

  it('the gate uses the reach when it knows the dirs, and stays conservative when it does not', () => {
    const dirs = new Map([
      ['A', 'packages/a'],
      ['B', 'packages/b'],
    ])
    const reader = node('A', { workspaceFiles: ['turbo.json'] })
    // Old answer without dirs: any producer upstream → preliminary.
    expect(dependsOnSiblingOutputs(reader, new Set(['B']), false)).toBe(true)
    // With dirs: a root literal cannot see packages/b → stable.
    expect(dependsOnSiblingOutputs(reader, new Set(['B']), false, dirs)).toBe(false)
    // A glob into the producer's tree is still preliminary.
    const treeReader = node('A', { workspaceFiles: ['packages/b/dist/**'] })
    expect(dependsOnSiblingOutputs(treeReader, new Set(['B']), false, dirs)).toBe(true)
    // A producer whose dir is unknown keeps the conservative answer.
    expect(dependsOnSiblingOutputs(reader, new Set(['C']), false, dirs)).toBe(true)
    // The other clauses are untouched: same-project producer, workspace-output producer.
    expect(dependsOnSiblingOutputs(reader, new Set(['A']), false, dirs)).toBe(true)
    expect(dependsOnSiblingOutputs(reader, new Set(['B']), true, dirs)).toBe(true)
  })

  it('a workspace reader of another project keys late only over the outputs it can see', () => {
    const dirs = new Map([
      ['A', 'packages/a'],
      ['B', 'packages/b'],
    ])
    const outputsOf = new Map([['B', ['dist/**']]])
    const listed = { wide: undefined, outputsOf, readableOf: outputsOf }
    const ignored = { wide: undefined, outputsOf, readableOf: new Map([['B', []]]) }
    const reads = (ws: string[]) => node('A', { workspaceFiles: ws })
    // B's sources are not where B writes.
    expect(
      dependsOnSiblingOutputs(reads(['packages/b/src/**']), new Set(['B']), false, dirs, listed),
    ).toBe(false)
    expect(
      dependsOnSiblingOutputs(reads(['packages/b/**']), new Set(['B']), false, dirs, listed),
    ).toBe(true)
    // An output git ignores whole is in no key that does not name it...
    expect(
      dependsOnSiblingOutputs(reads(['packages/b/**']), new Set(['B']), false, dirs, ignored),
    ).toBe(false)
    // ...and in one that does (`ignoredReach`).
    expect(
      dependsOnSiblingOutputs(
        reads(['packages/b/dist/x.js']),
        new Set(['B']),
        false,
        dirs,
        ignored,
      ),
    ).toBe(true)
    // Undeclared writes may land anywhere in B.
    const wide = { ...ignored, wide: new Set(['B']) }
    expect(
      dependsOnSiblingOutputs(reads(['packages/b/src/**']), new Set(['B']), false, dirs, wide),
    ).toBe(true)
  })
})

describe('gatedOutputs — the outputs a same-project reader reaches', () => {
  const task = (id: string, inputs: string[], outputs: string[]): [string, TaskNode] => [
    id,
    {
      id,
      projectName: 'p',
      projectDir: '/w/p',
      config: {
        exec: { command: 'true' },
        inputs: { files: inputs },
        outputs: { files: outputs },
        cache: true,
      },
    } as unknown as TaskNode,
  ]

  it('finds what testing every output against every reader finds', () => {
    let seed = 7
    const r = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const seg = ['a', 'b', 'a-b', 'a.b', '*', '**', 'c']
    const glob = () =>
      [['a', 'b', 'c', 'd'][r(4)], ...Array.from({ length: r(3) }, () => seg[r(seg.length)])].join(
        '/',
      )
    const nodes = new Map([
      ...Array.from({ length: 50 }, (_, i) => task(`p#o${i}`, [], [glob()])),
      ...Array.from({ length: 3 }, (_, i) =>
        task(`p#r${i}`, r(2) === 0 ? [glob(), glob()] : [glob()], []),
      ),
    ])
    const all = [...nodes.values()].flatMap((n) => n.config.outputs!.files)
    const want = new Set<string>()
    for (const n of nodes.values())
      for (const o of n.config.inputs!.files!.length === 0 ? [] : all) {
        const head = o
          .split('/')
          .filter((s, i, a) => a.slice(0, i + 1).every((x) => !/[*?[{]/.test(x)))
          .join('/')
        if (workspaceInputsReach(n.config.inputs!.files!, [head])) want.add(o)
      }
    const got = new Set([...gatedOutputs(nodes, '/w').values()].map((o) => o.glob))
    expect([...got].toSorted()).toEqual([...want].toSorted())
    expect(want.size).toBeLessThan(new Set(all).size)
  })

  it("asks about another project's outputs a workspace reader reaches", () => {
    const nodes = new Map<string, TaskNode>([
      task('p#gen', [], ['gen.json', 'dist/**']),
      [
        'q#build',
        {
          id: 'q#build',
          projectName: 'q',
          projectDir: '/w/q',
          config: {
            exec: { command: 'true' },
            inputs: { files: ['src/**'], workspaceFiles: ['p/gen.json', 'other/**'] },
            outputs: { files: [] },
            cache: true,
          },
        } as unknown as TaskNode,
      ],
    ])
    expect([...gatedOutputs(nodes, '/w')]).toEqual([
      ['p/gen.json', { projectDir: '/w/p', glob: 'gen.json' }],
    ])
  })

  it('reads 6000 readers in one project in well under a second of CPU', () => {
    const nodes = new Map(
      Array.from({ length: 6000 }, (_, i) => task(`p#t${i}`, ['src/**'], [`out/d${i}/**`])),
    )
    const t = process.cpuUsage()
    expect(gatedOutputs(nodes, '/w').size).toBe(0)
    const { user, system } = process.cpuUsage(t)
    // Testing each output against each reader: 36 million pairs, ~2.7 s
    // (2026-10-25: 9000 tasks in one project spent 6 s here).
    expect((user + system) / 1000).toBeLessThan(1000)
  })
})
