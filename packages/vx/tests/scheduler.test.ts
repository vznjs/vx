import { describe, expect, it, spyOn } from 'bun:test'
import {
  computeReverseDepCount,
  mergePriorities,
  tieredReverseDepCount,
} from '../src/graph/priorities.js'
import { runGraph } from '../src/graph/scheduler.js'
import { RestoreDemoted, type TaskOutcome } from '../src/graph/outcome.js'
import { machineParallelism } from '../src/util/index.js'
import type { TaskNode } from '../src/graph/task-graph.js'
import { cpuClock } from './helpers/cpu-clock.js'
// ui draws the notices the modules under test say (util/notice.ts), as in vx.
import '../src/ui/index.js'

function node(id: string, deps: string[] = []): TaskNode {
  return {
    id,
    projectName: id.split('#')[0]!,
    projectDir: '/tmp',
    taskName: id.split('#')[1]!,
    config: { exec: { command: 'noop' } },
    deps,
    requested: true,
  }
}

function nodes(...ns: TaskNode[]): Map<string, TaskNode> {
  return new Map(ns.map((n) => [n.id, n]))
}

const success = (n: TaskNode): TaskOutcome => ({
  node: n,
  status: 'success',
  exitCode: 0,
  durationMs: 0,
  hash: `h-${n.id}`,
})

const failed = (n: TaskNode): TaskOutcome => ({
  node: n,
  status: 'failed',
  exitCode: 1,
  durationMs: 0,
  hash: `h-${n.id}`,
})

const aborted = (n: TaskNode): TaskOutcome => ({
  node: n,
  status: 'aborted',
  exitCode: 143,
  durationMs: 0,
  hash: `h-${n.id}`,
})

describe('runGraph', () => {
  it('returns immediately on an empty graph', async () => {
    const out = await runGraph({
      nodes: nodes(),
      concurrency: 4,
      execute: async () => {
        throw new Error('should not be called')
      },
    })
    expect(out.size).toBe(0)
  })

  it('runs tasks in dependency order', async () => {
    const order: string[] = []
    const out = await runGraph({
      nodes: nodes(node('a#build'), node('b#build', ['a#build'])),
      concurrency: 4,
      execute: async (n) => {
        order.push(`start-${n.id}`)
        await new Promise((r) => setTimeout(r, 10))
        order.push(`end-${n.id}`)
        return success(n)
      },
    })
    expect(out.get('a#build')?.status).toBe('success')
    expect(out.get('b#build')?.status).toBe('success')
    expect(order.indexOf('end-a#build')).toBeLessThan(order.indexOf('start-b#build'))
  })

  // vercel/turborepo#5770: two roots over one shared leaf, one branch
  // held until the other finishes. Go's walker could not walk it. The
  // held branch is inserted first, so a walk that waits on it hangs.
  it('walks a graph with two roots over a shared leaf, a branch held behind the other', async () => {
    const order: string[] = []
    let releaseE!: () => void
    const eHeld = new Promise<void>((r) => (releaseE = r))
    const out = await runGraph({
      nodes: nodes(
        node('c#t'),
        node('e#t', ['c#t']),
        node('b#t', ['c#t']),
        node('d#t', ['e#t']),
        node('a#t', ['b#t']),
      ),
      concurrency: 4,
      execute: async (n) => {
        if (n.id === 'e#t') await eHeld
        order.push(n.id)
        if (n.id === 'b#t') releaseE()
        return success(n)
      },
    })
    expect([...out.values()].map((o) => o.status)).toEqual(Array(5).fill('success'))
    expect(order[0]).toBe('c#t')
    expect(order.indexOf('b#t')).toBeLessThan(order.indexOf('e#t'))
    expect(order.indexOf('b#t')).toBeLessThan(order.indexOf('a#t'))
    expect(order.indexOf('e#t')).toBeLessThan(order.indexOf('d#t'))
  })

  it('respects the concurrency cap', async () => {
    let active = 0
    let peak = 0
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) => `${s}#run`)
    const out = await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 2,
      execute: async (n) => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 20))
        active--
        return success(n)
      },
    })
    expect(out.size).toBe(ids.length)
    expect(peak).toBe(2)
  })

  // turborepo#2887: after failures the limit was lost and every remaining
  // task started at once.
  it('failing tasks keep the concurrency cap', async () => {
    let active = 0
    let peak = 0
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) => `${s}#run`)
    const out = await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 2,
      execute: async (n) => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 20))
        active--
        return failed(n)
      },
    })
    expect({ statuses: [...out.values()].map((o) => o.status), peak }).toEqual({
      statuses: ids.map(() => 'failed'),
      peak: 2,
    })
  })

  // turborepo#12251: a run deadlocked on a 96-core machine. The worker count
  // is the one pool sized from the core count.
  it('a worker count far above the task count, the default on 96 cores included, completes', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'hardwareConcurrency')
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 96, configurable: true })
    let fromCores: number
    try {
      const none = '/nonexistent-vx-cgroup'
      fromCores = machineParallelism({ root: none, procSelfCgroup: `${none}/cgroup` })
    } finally {
      if (descriptor === undefined)
        delete (navigator as { hardwareConcurrency?: number }).hardwareConcurrency
      else Object.defineProperty(navigator, 'hardwareConcurrency', descriptor)
    }
    expect(fromCores).toBe(96)
    for (const concurrency of [96, fromCores, 1024]) {
      const graph = nodes(
        node('a#build'),
        node('b#build', ['a#build']),
        node('c#build', ['a#build']),
        node('d#build', ['b#build', 'c#build']),
      )
      const out = await runGraph({ nodes: graph, concurrency, execute: async (n) => success(n) })
      expect([...out.values()].map((o) => o.status)).toEqual([
        'success',
        'success',
        'success',
        'success',
      ])
    }
  })

  it('serializes execution with concurrency = 1', async () => {
    let active = 0
    let peak = 0
    const ids = ['a', 'b', 'c'].map((s) => `${s}#run`)
    await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 1,
      execute: async (n) => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 10))
        active--
        return success(n)
      },
    })
    expect(peak).toBe(1)
  })

  it('skips dependents of a failed task', async () => {
    const out = await runGraph({
      nodes: nodes(node('a#build'), node('b#build', ['a#build'])),
      concurrency: 4,
      execute: async (n) => (n.id === 'a#build' ? failed(n) : success(n)),
    })
    expect(out.get('a#build')?.status).toBe('failed')
    expect(out.get('b#build')?.status).toBe('skipped')
    // The skipped outcome names the failure at the root of its block.
    expect(out.get('b#build')?.blockedBy).toBe('a#build')
  })

  it('a skip behind a skip names the failure at the root, not the skip', async () => {
    const out = await runGraph({
      nodes: nodes(node('a#build'), node('b#build', ['a#build']), node('c#build', ['b#build'])),
      concurrency: 4,
      execute: async (n) => (n.id === 'a#build' ? failed(n) : success(n)),
    })
    expect(out.get('c#build')?.status).toBe('skipped')
    expect(out.get('c#build')?.blockedBy).toBe('a#build')
    expect(out.get('a#build')?.blockedBy).toBeUndefined()
  })

  it('skips dependents of an aborted task', async () => {
    // An aborted child was killed mid-write, so its declared outputs are
    // partial. A dependent that ran anyway would cache what it built from
    // them under the key a healthy run derives — a stale hit next run.
    const out = await runGraph({
      nodes: nodes(node('a#build'), node('b#build', ['a#build'])),
      concurrency: 4,
      execute: async (n) => (n.id === 'a#build' ? aborted(n) : success(n)),
    })
    expect(out.get('a#build')?.status).toBe('aborted')
    expect(out.get('b#build')?.status).toBe('skipped')
  })

  it('an ABORTED dep names itself as the blocker', async () => {
    // The row above pins the status but never reads `blockedBy`, so the
    // blocker search could look for `failed` alone — and an aborted
    // upstream would leave the dependent with no root at all, which is
    // the one field the footer's aborted section renders.
    const out = await runGraph({
      nodes: nodes(node('a#build'), node('b#build', ['a#build'])),
      concurrency: 4,
      execute: async (n) => (n.id === 'a#build' ? aborted(n) : success(n)),
    })
    expect(out.get('b#build')?.blockedBy).toBe('a#build')
  })

  it('a FAILED dep outranks a skipped one when a task has both', async () => {
    // "a failed or aborted upstream names itself; a skipped one hands
    // down its own root" — in that order. Every existing fixture gives a
    // task one bad dep, where either order answers the same. Here the
    // skipped dep's OWN root is a different task, so the precedence is
    // visible: t#tail must name the failure it sits directly on, not the
    // one inherited through a sibling chain.
    const out = await runGraph({
      nodes: nodes(
        node('a#fail'),
        node('b#skip', ['a#fail']),
        node('c#fail'),
        node('t#tail', ['c#fail', 'b#skip']),
      ),
      concurrency: 4,
      execute: async (n) => (n.id.endsWith('#fail') ? failed(n) : success(n)),
    })
    expect(out.get('b#skip')?.blockedBy).toBe('a#fail')
    expect(out.get('t#tail')?.status).toBe('skipped')
    expect(out.get('t#tail')?.blockedBy).toBe('c#fail')
  })

  it('an aborted RUN reports its undispatched tasks aborted, not skipped', async () => {
    // `signal` is a separate arm of `willSkip` from fail-fast, and the
    // status it produces is the difference between "your run was
    // cancelled" and "something upstream of this failed". Nothing drove
    // the signal path at all.
    const controller = new AbortController()
    const started: string[] = []
    const out = await runGraph({
      nodes: nodes(node('a#run'), node('b#run'), node('c#run')),
      concurrency: 1,
      signal: controller.signal,
      execute: async (n) => {
        started.push(n.id)
        controller.abort()
        return success(n)
      },
    })
    expect(started).toEqual(['a#run'])
    expect(out.get('b#run')?.status).toBe('aborted')
    expect(out.get('c#run')?.status).toBe('aborted')
  })

  it('an aborted task does not skip independent siblings', async () => {
    const out = await runGraph({
      nodes: nodes(node('a#run'), node('b#run')),
      concurrency: 4,
      execute: async (n) => (n.id === 'a#run' ? aborted(n) : success(n)),
    })
    expect(out.get('a#run')?.status).toBe('aborted')
    expect(out.get('b#run')?.status).toBe('success')
  })

  it('continues independent siblings after one fails', async () => {
    const ran: string[] = []
    const out = await runGraph({
      nodes: nodes(node('a#run'), node('b#run'), node('c#run')),
      concurrency: 4,
      execute: async (n) => {
        ran.push(n.id)
        await new Promise((r) => setTimeout(r, 5))
        return n.id === 'a#run' ? failed(n) : success(n)
      },
    })
    expect(out.get('a#run')?.status).toBe('failed')
    expect(out.get('b#run')?.status).toBe('success')
    expect(out.get('c#run')?.status).toBe('success')
    expect(ran).toContain('b#run')
    expect(ran).toContain('c#run')
  })

  it('cascades skips through a chain when an upstream fails', async () => {
    // a -> b -> c. Failing a should skip both b and c.
    const out = await runGraph({
      nodes: nodes(node('a'), node('b', ['a']), node('c', ['b'])),
      concurrency: 4,
      execute: async (n) => (n.id === 'a' ? failed(n) : success(n)),
    })
    expect(out.get('a')?.status).toBe('failed')
    expect(out.get('b')?.status).toBe('skipped')
    expect(out.get('c')?.status).toBe('skipped')
  })

  it('marks a node failed when its execute() throws and keeps the graph progressing', async () => {
    // Suppress the [vx] internal-error stderr write from the catch handler
    // so test output stays clean.
    const stderr = process.stderr.write
    process.stderr.write = ((..._args: unknown[]) => true) as typeof stderr
    try {
      const out = await runGraph({
        nodes: nodes(node('a#run'), node('b#run')),
        concurrency: 4,
        execute: async (n) => {
          if (n.id === 'a#run') throw new Error('boom')
          return success(n)
        },
      })
      expect(out.get('a#run')?.status).toBe('failed')
      expect(out.get('a#run')?.exitCode).toBe(1)
      expect(out.get('b#run')?.status).toBe('success')
    } finally {
      process.stderr.write = stderr
    }
  })

  it('passes upstream outcomes to dependent execute()', async () => {
    let received: TaskOutcome[] = []
    await runGraph({
      nodes: nodes(node('a'), node('b', ['a'])),
      concurrency: 4,
      execute: async (n, upstream) => {
        if (n.id === 'b') received = upstream
        return success(n)
      },
    })
    expect(received.map((o) => o.node.id)).toEqual(['a'])
  })

  describe('reverse-dependency scheduling priority', () => {
    it('prefers the task that blocks the most downstream work', async () => {
      // Graph:
      //   root ── ready, blocks 4 transitive descendants (a, b, c, d)
      //   leaf ── ready, blocks nothing
      //
      //   root → a → b → c → d
      //   leaf (isolated)
      //
      // With concurrency=1 only one task can start at a time. The
      // scheduler must pick `root` first (highest reverse-dep count)
      // so its 4 dependents can fan out, instead of `leaf` first
      // which would leave `root` blocking everything until leaf finishes.
      const root = node('p#root')
      const a = node('p#a', ['p#root'])
      const b = node('p#b', ['p#a'])
      const c = node('p#c', ['p#b'])
      const d = node('p#d', ['p#c'])
      const leaf = node('p#leaf')

      // Order the Map so `leaf` comes BEFORE `root` — the pre-sort
      // patch must override insertion order on the strength of the
      // reverse-dep count.
      const m = new Map<string, TaskNode>([
        ['p#leaf', leaf],
        ['p#root', root],
        ['p#a', a],
        ['p#b', b],
        ['p#c', c],
        ['p#d', d],
      ])

      const started: string[] = []
      await runGraph({
        nodes: m,
        concurrency: 1,
        execute: async (n) => {
          started.push(n.id)
          return success(n)
        },
      })
      // `root` runs before `leaf` despite being inserted later.
      const rootIdx = started.indexOf('p#root')
      const leafIdx = started.indexOf('p#leaf')
      expect(rootIdx).toBeLessThan(leafIdx)
    })

    it('ties break in graph-insertion order (topo from buildTaskGraph)', async () => {
      // Two roots with identical reverse-dep count: both block exactly
      // one downstream task. The scheduler should fall back to
      // insertion order (i.e., the order the graph builder produced).
      const r1 = node('p#r1')
      const r2 = node('p#r2')
      const c1 = node('p#c1', ['p#r1'])
      const c2 = node('p#c2', ['p#r2'])

      const m = new Map<string, TaskNode>([
        ['p#r1', r1],
        ['p#r2', r2],
        ['p#c1', c1],
        ['p#c2', c2],
      ])

      const started: string[] = []
      await runGraph({
        nodes: m,
        concurrency: 1,
        execute: async (n) => {
          started.push(n.id)
          return success(n)
        },
      })
      // r1 (inserted first) wins the tie over r2.
      expect(started.indexOf('p#r1')).toBeLessThan(started.indexOf('p#r2'))
    })

    it('counts TRANSITIVE dependents, deduplicated across a diamond', () => {
      // Item 493. The counts themselves had no behavioural assertion: the
      // only direct row on `computeReverseDepCount` TIMES it, and the
      // ordering rows above use chains, where the direct and transitive
      // counts rank identically. Dropping the closure fold — turning the
      // function into a direct-dependent count — passed the whole suite.
      //
      //   root → {a, b} → c → d → e
      //
      // Three answers are distinguishable here and only one is right:
      // 2 is root's DIRECT count, 8 is what naive summing gives (a and b
      // each report c, d and e), and 5 is the closure.
      const m = nodes(
        node('p#root'),
        node('p#a', ['p#root']),
        node('p#b', ['p#root']),
        node('p#c', ['p#a', 'p#b']),
        node('p#d', ['p#c']),
        node('p#e', ['p#d']),
      )
      expect(Object.fromEntries(computeReverseDepCount(m))).toEqual({
        'p#root': 5,
        'p#a': 3,
        'p#b': 3,
        'p#c': 2,
        'p#d': 1,
        'p#e': 0,
      })
    })

    it('counts past the first 32-bit word of the closure', () => {
      // The closure is a bitset of 32-bit words per node. Every other row
      // has fewer than 32 nodes, so the word count, the word index and the
      // popcount's upper bytes could all be wrong with the suite green.
      // 65 nodes is three words, the last holding one bit.
      const leaves = Array.from({ length: 63 }, (_, i) => node(`p#l${i}`, ['p#mid']))
      const m = nodes(node('p#root'), node('p#mid', ['p#root']), ...leaves)
      const counts = computeReverseDepCount(m)
      expect(counts.get('p#root')).toBe(64)
      expect(counts.get('p#mid')).toBe(63)
      expect(leaves.map((l) => counts.get(l.id))).toEqual(leaves.map(() => 0))
    })

    it('counts the same whatever order the graph was inserted in', () => {
      // The diamond above, dependents first: a sweep in insertion order
      // folds each closure before it is complete.
      const m = nodes(
        node('p#e', ['p#d']),
        node('p#d', ['p#c']),
        node('p#c', ['p#a', 'p#b']),
        node('p#b', ['p#root']),
        node('p#a', ['p#root']),
        node('p#root'),
      )
      expect(Object.fromEntries(computeReverseDepCount(m))).toEqual({
        'p#root': 5,
        'p#a': 3,
        'p#b': 3,
        'p#c': 2,
        'p#d': 1,
        'p#e': 0,
      })
    })

    it('counts exactly across the closure in column blocks', () => {
      // The closure sweeps a few hundred 32-bit words at a time so they
      // stay in cache: 3,000 nodes span several blocks, so a dependent in
      // a later block, an edge whose bit falls before the block, and a
      // count summed over blocks are each checked against a plain walk,
      // over every task and over a counted subset.
      let seed = 7
      const rand = (n: number): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648
        return seed % n
      }
      const ids = Array.from({ length: 3000 }, (_, i) => `p#t${i}`)
      const deps = ids.map((_, i) =>
        i === 0 ? [] : [...new Set(Array.from({ length: 1 + rand(4) }, () => ids[rand(i)]!))],
      )
      const order = ids.map((_, i) => i).sort(() => rand(3) - 1)
      // A third are groups: they run nothing, so only what they gate counts.
      const groups = new Set(ids.filter(() => rand(3) === 0))
      const m = nodes(
        ...order.map((i) => {
          const n = node(ids[i]!, deps[i])
          return groups.has(n.id) ? { ...n, config: {} } : n
        }),
      )
      const dependents = new Map<string, string[]>(ids.map((id) => [id, []]))
      ids.forEach((id, i) => deps[i]!.forEach((d) => dependents.get(d)!.push(id)))
      const walk = (id: string): number => {
        const seen = new Set<string>()
        const stack = [...dependents.get(id)!]
        while (stack.length > 0) {
          const d = stack.pop()!
          if (seen.has(d)) continue
          seen.add(d)
          stack.push(...dependents.get(d)!)
        }
        return [...seen].filter((d) => !groups.has(d)).length
      }
      const all = computeReverseDepCount(m)
      expect(ids.filter((id) => all.get(id) !== walk(id))).toEqual([])
    })

    it('prefers a DEEP chain over a wider shallow fan-out', async () => {
      // The consequence of the row above, end to end, on the one graph
      // shape where direct and transitive counts disagree about the
      // ORDER — which is the whole reason the closure is computed:
      //
      //   wide → {w1, w2, w3}   direct 3, transitive 3
      //   deep → d1 → … → d5    direct 1, transitive 5
      //
      // A direct count runs `wide` first and leaves the five-deep chain
      // to unwind at the end of the run; that is exactly the idle tail
      // the heuristic exists to avoid, and it costs wall time without
      // failing anything.
      const m = new Map<string, TaskNode>(
        [
          node('p#wide'),
          node('p#w1', ['p#wide']),
          node('p#w2', ['p#wide']),
          node('p#w3', ['p#wide']),
          node('p#deep'),
          node('p#d1', ['p#deep']),
          node('p#d2', ['p#d1']),
          node('p#d3', ['p#d2']),
          node('p#d4', ['p#d3']),
          node('p#d5', ['p#d4']),
        ].map((n) => [n.id, n]),
      )
      const started: string[] = []
      await runGraph({
        nodes: m,
        concurrency: 1,
        execute: async (n) => {
          started.push(n.id)
          return success(n)
        },
      })
      // `wide` is inserted first and has the larger DIRECT count, so this
      // ordering can only come from the transitive one.
      expect(started.indexOf('p#deep')).toBeLessThan(started.indexOf('p#wide'))
    })
  })

  // A caller-supplied priority map (the seam a scheduling plugin feeds) must
  // drive the schedule order, not just the structural reverse-dep count.
  describe('caller-supplied priorities drive order', () => {
    it('runs the head of the HIGHER-priority chain first, breaking a reverse-dep tie', async () => {
      // Two independent chains, IDENTICAL structure (each head blocks exactly
      // one task → same reverse-dep count → a structural tie). By PRIORITY,
      // chain A is the critical path and chain B is trivial.
      const a1 = node('p#a1')
      const a2 = node('p#a2', ['p#a1'])
      const b1 = node('p#b1')
      const b2 = node('p#b2', ['p#b1'])
      // Insert chain B FIRST, so insertion order (the structural tie-break)
      // would otherwise pick b1 before a1.
      const m = new Map<string, TaskNode>([
        ['p#b1', b1],
        ['p#b2', b2],
        ['p#a1', a1],
        ['p#a2', a2],
      ])
      const priorities = new Map([
        ['p#a1', 2000],
        ['p#a2', 1000],
        ['p#b1', 20],
        ['p#b2', 10],
      ])

      const started: string[] = []
      await runGraph({
        nodes: m,
        concurrency: 1,
        priorities,
        execute: async (n) => {
          started.push(n.id)
          return success(n)
        },
      })
      // a1 runs before b1 despite being inserted later and having the same
      // reverse-dep count — the supplied priority won.
      expect(started.indexOf('p#a1')).toBeLessThan(started.indexOf('p#b1'))
    })
  })
})

describe('priority computation scale', () => {
  it('dense 100-layer graph schedules in linear-ish time, not closure time', async () => {
    // 100 layers x 30 nodes, every node depending on the whole
    // previous layer: 3000 nodes, ~87k edges, transitive closures
    // averaging ~half the graph. The Set-based closure walk this
    // guards against took tens of seconds here (8.5s of a 10s warm
    // run on the 1090-package report repo); the bitset reverse-topo
    // version is single-digit milliseconds.
    const LAYERS = 100
    const WIDTH = 30
    const all: TaskNode[] = []
    const layers: string[][] = []
    for (let l = 0; l < LAYERS; l++) {
      const cur: string[] = []
      // Mirror dependsOn's transitive ^task expansion: edges reach
      // SEVERAL layers down, not just the adjacent one.
      const deps = layers.slice(Math.max(0, l - 5), l).flat()
      for (let w = 0; w < WIDTH; w++) {
        const id = `l${l}-${w}#build`
        all.push(node(id, deps))
        cur.push(id)
      }
      layers.push(cur)
    }
    // Functional pin: the dense graph still schedules correctly.
    const outcomes = await runGraph({
      nodes: nodes(...all),
      concurrency: 8,
      execute: async (n) => success(n),
    })
    expect(outcomes.size).toBe(LAYERS * WIDTH)
    expect([...outcomes.values()].every((o) => o.status === 'success')).toBe(true)

    // Perf pin: time ONLY the priority closure. What is measured is a FLOOR —
    // noise can only ADD time, so the fastest sample is the estimate, and a
    // quadratic implementation cannot produce a fast sample however lucky the
    // machine gets. That is what makes the bound meaningful rather than a
    // wall-clock guess.
    //
    // It samples until one lands under the bound, capped. Min-of-3 was not
    // enough: measured here, five identical calls in one process ran 862, 1655,
    // 869, 186, 1681 ms — a 9x spread from GC alone, so three samples can
    // plausibly miss the fast one, and this guard redded at 1577 ms during a
    // full-suite run with `src/` untouched. Stopping early keeps the healthy
    // case at one or two iterations and only pays the full cost when something
    // actually looks slow.
    //
    // Calibration, measured on THIS machine rather than carried over: floor
    // ~186 ms for the bitset reverse-topo version; the quadratic Set-DFS it
    // replaced took ~7 s for this same call. 1500 ms sits between them with
    // room on both sides, and is deliberately unchanged — the fix here is the
    // robustness of the floor ESTIMATE, not a looser bound.
    const graph = nodes(...all)
    let best = Infinity
    for (let i = 0; i < 8 && best >= 1500; i++) {
      const cpu = cpuClock()
      computeReverseDepCount(graph)
      best = Math.min(best, cpu())
    }
    expect(best).toBeLessThan(1500)
  }, 120_000)
})

// A restore-tier task never waits on its deps, so it blocks only the
// exec-tier tasks that depend on it (item 754): an exec task's count is
// over the exec tier alone, and a restore's is the sum over its direct
// exec dependents of one plus theirs.
describe('tieredReverseDepCount', () => {
  it('counts what each task actually blocks when restores wait on nothing', () => {
    const m = nodes(
      node('r1#b'),
      node('e1#b', ['r1#b']),
      node('e2#b', ['e1#b']),
      node('r2#b'),
      node('r3#b', ['r2#b']),
      node('e3#b'),
      node('e5#b'),
      node('r4#b', ['e5#b']),
    )
    const tier = new Set(['r1#b', 'r2#b', 'r3#b', 'r4#b'])
    expect(Object.fromEntries(tieredReverseDepCount(m, tier))).toEqual({
      'e1#b': 1,
      'e2#b': 0,
      'e3#b': 0,
      'e5#b': 0,
      'r1#b': 2,
      'r2#b': 0,
      'r3#b': 0,
      'r4#b': 0,
    })
    // CONTROL: the whole-graph count ranks by edges a restore never waits on.
    expect(computeReverseDepCount(m).get('e5#b')).toBe(1)
    expect(computeReverseDepCount(m).get('r2#b')).toBe(1)
  })

  it('a restore feeding several exec tasks counts every one of them, not the last one seen', () => {
    // r1 feeds e1 (which feeds e2) and e3: 1 + 1 for e1's line, 1 for e3.
    const m = nodes(
      node('r1#b'),
      node('e1#b', ['r1#b']),
      node('e2#b', ['e1#b']),
      node('e3#b', ['r1#b']),
    )
    expect(Object.fromEntries(tieredReverseDepCount(m, new Set(['r1#b'])))).toEqual({
      'e1#b': 1,
      'e2#b': 0,
      'e3#b': 0,
      'r1#b': 3,
    })
  })

  it('a restore under another restore carries the weight of what that one blocks (C-51)', () => {
    // r2 is released to e1 only once r1 has restored (item 963), so r1
    // blocks e1 and e2 too. r5 feeds a restore that feeds nothing.
    const m = nodes(
      node('r1#b'),
      node('r2#b', ['r1#b']),
      node('e1#b', ['r2#b']),
      node('e2#b', ['e1#b']),
      node('r5#b'),
      node('r6#b', ['r5#b']),
    )
    const tier = new Set(['r1#b', 'r2#b', 'r5#b', 'r6#b'])
    expect(Object.fromEntries(tieredReverseDepCount(m, tier))).toEqual({
      'e1#b': 1,
      'e2#b': 0,
      'r1#b': 2,
      'r2#b': 2,
      'r5#b': 0,
      'r6#b': 0,
    })
  })

  it('an exec task under a restore blocks what that restore feeds (item 963)', async () => {
    // r restores at once but releases e2 only once e1 has run, so e1 blocks
    // e2 as surely as an edge would. Counted over the exec tier alone, e1
    // ranked 0 and the idle x ran first, holding e2 behind both.
    const m = nodes(node('x#b'), node('e1#b'), node('r#b', ['e1#b']), node('e2#b', ['r#b']))
    const tier = new Set(['r#b'])
    expect(Object.fromEntries(tieredReverseDepCount(m, tier))).toEqual({
      'x#b': 0,
      'e1#b': 1,
      'e2#b': 0,
      'r#b': 1,
    })
    const order: string[] = []
    await runGraph({
      nodes: m,
      concurrency: 1,
      restoreTier: tier,
      execute: async (n) => {
        order.push(n.id)
        return n.id === 'r#b'
          ? { node: n, status: 'cache-hit', exitCode: 0, durationMs: 0, hash: `h-${n.id}` }
          : success(n)
      },
    })
    expect(order.indexOf('e1#b')).toBeLessThan(order.indexOf('x#b'))
  })

  it('the exec task behind a chain of restores starts before the idle restores (C-51)', async () => {
    const order: string[] = []
    await runGraph({
      nodes: nodes(
        node('x1#b'),
        node('x2#b'),
        node('x3#b'),
        node('r1#b'),
        node('r2#b', ['r1#b']),
        node('e#b', ['r2#b']),
      ),
      concurrency: 1,
      restoreTier: new Set(['x1#b', 'x2#b', 'x3#b', 'r1#b', 'r2#b']),
      execute: async (n) => {
        order.push(n.id)
        return n.id === 'e#b'
          ? success(n)
          : { node: n, status: 'cache-hit', exitCode: 0, durationMs: 0, hash: `h-${n.id}` }
      },
    })
    expect(order).toEqual(['r1#b', 'r2#b', 'e#b', 'x1#b', 'x2#b', 'x3#b'])
  })

  it('an exec task whose only dependent is a restore blocks nothing, and yields to one that does', async () => {
    // Whole-graph counts tie e1 and e2 at one dependent each and the
    // insertion order started e1 first; e1's dependent is a restore that
    // never waits for it.
    const order: string[] = []
    await runGraph({
      nodes: nodes(node('e1#b'), node('e2#b'), node('r9#b', ['e1#b']), node('e3#b', ['e2#b'])),
      concurrency: 1,
      restoreTier: new Set(['r9#b']),
      execute: async (n) => {
        order.push(n.id)
        return n.id === 'r9#b'
          ? { node: n, status: 'cache-hit', exitCode: 0, durationMs: 0, hash: `h-${n.id}` }
          : success(n)
      },
    })
    expect(order.indexOf('e2#b')).toBeLessThan(order.indexOf('e1#b'))
  })

  it('an exec task under a restore blocks what that restore holds back', () => {
    // r1's dependents are released only once e1 has settled (item 963), so
    // e1 blocks e2 and e3 through it; through a chain of restores too.
    const m = nodes(
      node('e1#b'),
      node('r1#b', ['e1#b']),
      node('e2#b', ['r1#b']),
      node('e3#b', ['e2#b']),
      node('e4#b'),
      node('r2#b', ['e4#b']),
      node('r3#b', ['r2#b']),
      node('e5#b', ['r3#b']),
    )
    const tier = new Set(['r1#b', 'r2#b', 'r3#b'])
    expect(Object.fromEntries(tieredReverseDepCount(m, tier))).toEqual({
      'e1#b': 2,
      'e2#b': 1,
      'e3#b': 0,
      'e4#b': 1,
      'e5#b': 0,
      'r1#b': 2,
      'r2#b': 1,
      'r3#b': 1,
    })
  })

  it('the exec task a restore waits on starts before an idle one', async () => {
    const order: string[] = []
    await runGraph({
      nodes: nodes(node('x#b'), node('e1#b'), node('r#b', ['e1#b']), node('e2#b', ['r#b'])),
      concurrency: 1,
      restoreTier: new Set(['r#b']),
      execute: async (n) => {
        order.push(n.id)
        return n.id === 'r#b'
          ? { node: n, status: 'cache-hit', exitCode: 0, durationMs: 0, hash: `h-${n.id}` }
          : success(n)
      },
    })
    expect(order.indexOf('e1#b')).toBeLessThan(order.indexOf('x#b'))
  })

  it('CONTROL: a restore that feeds pending work restores before one that feeds none', async () => {
    const order: string[] = []
    await runGraph({
      nodes: nodes(node('rA#b'), node('rB#b'), node('eX#b', ['rB#b'])),
      concurrency: 1,
      restoreTier: new Set(['rA#b', 'rB#b']),
      execute: async (n) => {
        order.push(n.id)
        return n.id === 'eX#b'
          ? success(n)
          : { node: n, status: 'cache-hit', exitCode: 0, durationMs: 0, hash: `h-${n.id}` }
      },
    })
    expect(order.indexOf('rB#b')).toBeLessThan(order.indexOf('rA#b'))
  })
})

describe('runGraph restore-tier (local short-circuit)', () => {
  const hit = (n: TaskNode): TaskOutcome => ({
    node: n,
    status: 'cache-hit',
    exitCode: 0,
    durationMs: 0,
    hash: `h-${n.id}`,
  })

  // Item 1103: each lane held one slot at `--concurrency 1`, so a restore
  // ran inside another task's execution; the flags table says 1 serializes
  // both.
  it('at concurrency 1 an execution and a restore never overlap', async () => {
    const peak = async (concurrency: number): Promise<number> => {
      let inFlight = 0
      let max = 0
      await runGraph({
        nodes: nodes(node('x#run'), node('r#hit')),
        concurrency,
        restoreTier: new Set(['r#hit']),
        execute: async (n) => {
          max = Math.max(max, ++inFlight)
          await new Promise((r) => setTimeout(r, 20))
          inFlight--
          return n.id === 'r#hit' ? hit(n) : success(n)
        },
      })
      return max
    }
    expect(await peak(1)).toBe(1)
    // CONTROL: above 1 the lanes are independent, and the two overlap.
    expect(await peak(2)).toBe(2)
  })

  it.each([
    [undefined, 4],
    [3, 3],
    [8, 8],
  ])('restoreConcurrency %p runs %p restores at once beside concurrency 2', async (cap, at) => {
    let inFlight = 0
    let max = 0
    const ids = Array.from({ length: 12 }, (_, i) => `r${i}#hit`)
    await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 2,
      ...(cap !== undefined ? { restoreConcurrency: cap } : {}),
      restoreTier: new Set(ids),
      execute: async (n) => {
        max = Math.max(max, ++inFlight)
        await new Promise((r) => setTimeout(r, 10))
        inFlight--
        return hit(n)
      },
    })
    expect(max).toBe(at)
  })

  it('a restore placed on a pooled executor stays on the restore lane', async () => {
    // It took the pool's arm: every restore ran at once, past the lane's
    // cap and `--concurrency 1`, and pushed the pool over its capacity.
    let inFlight = 0
    let max = 0
    const ids = Array.from({ length: 6 }, (_, i) => `r${i}#hit`)
    await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 1,
      restoreTier: new Set(ids),
      poolOf: () => ({ name: 'pool', capacity: 4 }),
      execute: async (n) => {
        max = Math.max(max, ++inFlight)
        await new Promise((r) => setTimeout(r, 10))
        inFlight--
        return hit(n)
      },
    })
    expect(max).toBe(1)
  })

  it('runs a restore-tier task BEFORE its (unfinished) deps', async () => {
    // up#prep is a slow exec; down#build is its dep but a confirmed
    // local hit (restore-tier). The restore must start without waiting
    // for up#prep to finish — its dep edge is ordering-only.
    const order: string[] = []
    const out = await runGraph({
      nodes: nodes(node('up#prep'), node('down#build', ['up#prep'])),
      concurrency: 4,
      restoreTier: new Set(['down#build']),
      execute: async (n) => {
        order.push(`start-${n.id}`)
        if (n.id === 'up#prep') await new Promise((r) => setTimeout(r, 30))
        order.push(`end-${n.id}`)
        return n.id === 'down#build' ? hit(n) : success(n)
      },
    })
    expect(out.get('down#build')?.status).toBe('cache-hit')
    // The restore started before the slow dep finished — the win.
    expect(order.indexOf('start-down#build')).toBeLessThan(order.indexOf('end-up#prep'))
  })

  it("a restore-tier task's dependents wait for its own deps (item 963)", async () => {
    // q#check (slow exec) → p#build (restore hit) → p#deploy (exec). The hit
    // restores early, but deploy keeps the order dependsOn states: it ran
    // beside check whenever build was a hit.
    const order: string[] = []
    await runGraph({
      nodes: nodes(node('q#check'), node('p#build', ['q#check']), node('p#deploy', ['p#build'])),
      concurrency: 4,
      restoreTier: new Set(['p#build']),
      execute: async (n) => {
        order.push(`start-${n.id}`)
        if (n.id === 'q#check') await new Promise((r) => setTimeout(r, 30))
        order.push(`end-${n.id}`)
        return n.id === 'p#build' ? hit(n) : success(n)
      },
    })
    expect(order.indexOf('start-p#build')).toBeLessThan(order.indexOf('end-q#check'))
    expect(order.indexOf('start-p#deploy')).toBeGreaterThan(order.indexOf('end-q#check'))
  })

  // The item-963 block reaches past one hop (C-1's sweep: each held by no
  // row, and each let `deploy` run green beside a failed transitive dep):
  // through a skipped exec task, through a second hit, and from a dep a
  // signal the run did not send left `aborted`.
  for (const [shape, edges, tier, statusOf] of [
    [
      'a skipped task between the failure and the hit',
      [['q#check'], ['q#mid', 'q#check'], ['p#build', 'q#mid'], ['p#deploy', 'p#build']],
      ['p#build'],
      (id: string) => (id === 'q#check' ? 'failed' : id === 'p#build' ? 'cache-hit' : 'success'),
    ],
    [
      'two hits in a row after the failure',
      [['q#check'], ['p#b1', 'q#check'], ['p#b2', 'p#b1'], ['p#deploy', 'p#b2']],
      ['p#b1', 'p#b2'],
      (id: string) =>
        id === 'q#check' ? 'failed' : id.startsWith('p#b') ? 'cache-hit' : 'success',
    ],
    [
      'an aborted dep of the hit',
      [['q#check'], ['p#build', 'q#check'], ['p#deploy', 'p#build']],
      ['p#build'],
      (id: string) => (id === 'q#check' ? 'aborted' : id === 'p#build' ? 'cache-hit' : 'success'),
    ],
  ] as const) {
    it(`the block passes a restore-tier hit down: ${shape}`, async () => {
      const ran: string[] = []
      const out = await runGraph({
        nodes: nodes(...edges.map(([id, ...deps]) => node(id!, [...deps]))),
        concurrency: 4,
        restoreTier: new Set(tier),
        execute: async (n) => {
          ran.push(n.id)
          if (n.id === 'q#check') await new Promise((r) => setTimeout(r, 30))
          const status = statusOf(n.id) as TaskOutcome['status']
          return {
            node: n,
            status,
            exitCode: status === 'failed' ? 1 : 0,
            durationMs: 0,
          } as TaskOutcome
        },
      })
      expect({
        status: out.get('p#deploy')?.status,
        blockedBy: out.get('p#deploy')?.blockedBy,
        ran: ran.includes('p#deploy'),
      }).toEqual({ status: 'skipped', blockedBy: 'q#check', ran: false })
    })
  }

  it('a 50,000-deep chain of hits held behind its root is released without a stack overflow', async () => {
    // Every hit restores before the root's exec ends, so each is held
    // (item 963) and the root's finish releases the whole chain at once.
    // Released by recursion, the walk threw RangeError at 30,000 hits and the
    // run never resolved. The builder takes a 50,000-deep chain (item 737).
    const DEPTH = 50_000
    const chain = [node('p#t0')]
    for (let i = 1; i < DEPTH; i++) chain.push(node(`p#t${i}`, [`p#t${i - 1}`]))
    let restores = 0
    let releaseRoot!: () => void
    const rootHeld = new Promise<void>((r) => (releaseRoot = r))
    const out = await runGraph({
      nodes: nodes(...chain),
      concurrency: 4,
      restoreTier: new Set(chain.slice(1).map((n) => n.id)),
      execute: async (n) => {
        if (n.id === 'p#t0') {
          await rootHeld
          return success(n)
        }
        if (++restores === DEPTH - 1) releaseRoot()
        return hit(n)
      },
    })
    expect([out.size, out.get(`p#t${DEPTH - 1}`)?.status]).toEqual([DEPTH, 'cache-hit'])
  })

  it("a failed dep of a restore-tier task skips the task's dependents, naming the root (item 963)", async () => {
    // The hit stays a hit (its key is its deps' inputs, not their outcome);
    // deploy ran green after check failed.
    const ran: string[] = []
    const out = await runGraph({
      nodes: nodes(node('q#check'), node('p#build', ['q#check']), node('p#deploy', ['p#build'])),
      concurrency: 4,
      restoreTier: new Set(['p#build']),
      execute: async (n) => {
        ran.push(n.id)
        if (n.id === 'q#check') {
          await new Promise((r) => setTimeout(r, 30))
          return { node: n, status: 'failed', exitCode: 1, durationMs: 0 }
        }
        return n.id === 'p#build' ? hit(n) : success(n)
      },
    })
    expect(out.get('p#build')?.status).toBe('cache-hit')
    expect(out.get('p#deploy')?.status).toBe('skipped')
    expect(out.get('p#deploy')?.blockedBy).toBe('q#check')
    expect(ran).not.toContain('p#deploy')
  })

  it('exec-tier (misses) own the pool; restores backfill only idle slots', async () => {
    // 2 workers. Two exec misses + two restore hits, all independent.
    // With exec drained first, both misses start before any restore
    // when the pool is saturated.
    const starts: string[] = []
    const execIds = new Set(['e1#run', 'e2#run'])
    await runGraph({
      nodes: nodes(node('e1#run'), node('e2#run'), node('r1#run'), node('r2#run')),
      concurrency: 2,
      restoreTier: new Set(['r1#run', 'r2#run']),
      execute: async (n) => {
        starts.push(n.id)
        await new Promise((r) => setTimeout(r, 10))
        return execIds.has(n.id) ? success(n) : hit(n)
      },
    })
    // Both misses were picked before either restore (exec-tier first).
    expect(starts.indexOf('e1#run')).toBeLessThan(starts.indexOf('r1#run'))
    expect(starts.indexOf('e2#run')).toBeLessThan(starts.indexOf('r1#run'))
  })

  it('restores run on their own lane: up to 2× the cap, while exec-tier stays capped', async () => {
    // 2 workers. Six exec misses and six restore hits, all independent and
    // all slow: the misses may never exceed 2 in flight, the restores may
    // reach 4, and the two lanes overlap (a restore starts while both
    // exec slots are busy — the win).
    let activeExec = 0
    let activeRestore = 0
    let peakExec = 0
    let peakRestore = 0
    let overlapped = false
    const execIds = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((s) => `${s}#run`)
    const restoreIds = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((s) => `${s}#run`)
    await runGraph({
      nodes: nodes(...[...execIds, ...restoreIds].map((id) => node(id))),
      concurrency: 2,
      restoreTier: new Set(restoreIds),
      execute: async (n) => {
        const isExec = execIds.includes(n.id)
        if (isExec) peakExec = Math.max(peakExec, ++activeExec)
        else peakRestore = Math.max(peakRestore, ++activeRestore)
        if (activeExec === 2 && activeRestore > 0) overlapped = true
        await new Promise((r) => setTimeout(r, 15))
        if (isExec) activeExec--
        else activeRestore--
        return isExec ? success(n) : hit(n)
      },
    })
    expect(peakExec).toBe(2)
    expect(peakRestore).toBe(4)
    expect(overlapped).toBe(true)
  })

  it('--concurrency 1 serializes restores too', async () => {
    let active = 0
    let peak = 0
    const ids = ['r1', 'r2', 'r3'].map((s) => `${s}#run`)
    await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 1,
      restoreTier: new Set(ids),
      execute: async (n) => {
        peak = Math.max(peak, ++active)
        await new Promise((r) => setTimeout(r, 10))
        active--
        return hit(n)
      },
    })
    expect(peak).toBe(1)
  })

  it('a dependent waits for what its upstream still owes, while the freed slot admits other work', async () => {
    // One slot. `up` resolves at once but owes a settle (a save landing,
    // 30 ms later); `other` is independent; `down` depends on `up`. The
    // slot must go to `other` right away, and `down` must start only
    // after the settle.
    const order: string[] = []
    let settleAt = 0
    const settles = new Map<string, Promise<void>>()
    const out = await runGraph({
      nodes: nodes(node('up#run'), node('other#run'), node('down#run', ['up#run'])),
      concurrency: 1,
      settledOf: (o) => settles.get(o.node.id),
      execute: async (n) => {
        order.push(n.id)
        if (n.id === 'up#run') {
          settles.set(
            n.id,
            new Promise((r) =>
              setTimeout(() => {
                settleAt = performance.now()
                r()
              }, 30),
            ),
          )
        }
        if (n.id === 'down#run') expect(performance.now()).toBeGreaterThanOrEqual(settleAt)
        return success(n)
      },
    })
    expect(out.size).toBe(3)
    expect(order).toEqual(['up#run', 'other#run', 'down#run'])
    expect(settleAt).toBeGreaterThan(0)
  })

  it('a dependent of an outcome that trails starts before it settles, and the run ends after', async () => {
    let settled = false
    let downBefore: boolean | undefined
    const finished: string[] = []
    const settles = new Map<string, Promise<void>>()
    const out = await runGraph({
      nodes: nodes(node('up#run'), node('down#run', ['up#run'])),
      concurrency: 1,
      settledOf: (o) => settles.get(o.node.id),
      trails: (o) => o.node.id === 'up#run',
      onFinish: (o) => finished.push(o.node.id),
      execute: async (n) => {
        if (n.id === 'up#run')
          settles.set(
            n.id,
            new Promise((r) =>
              setTimeout(() => {
                settled = true
                r()
              }, 30),
            ),
          )
        else downBefore = !settled
        return success(n)
      },
    })
    expect([downBefore, settled, out.size, finished]).toEqual([
      true,
      true,
      2,
      ['down#run', 'up#run'],
    ])
  })

  it('restore-tier task reports cache-hit even when a dep FAILED', async () => {
    // up#prep fails; down#build depends on it but is restore-tier.
    // It must NOT be skipped — its key is dep-success-independent.
    for (let i = 0; i < 5; i++) {
      const out = await runGraph({
        nodes: nodes(node('up#prep'), node('down#build', ['up#prep'])),
        concurrency: 4,
        restoreTier: new Set(['down#build']),
        execute: async (n) => (n.id === 'up#prep' ? failed(n) : hit(n)),
      })
      expect(out.get('up#prep')?.status).toBe('failed')
      // Deterministic across runs: restore-tier bypasses failedDep.
      expect(out.get('down#build')?.status).toBe('cache-hit')
    }
  })

  it('bypasses the dep check even when the failure lands FIRST', async () => {
    // The row above is dep-INDEPENDENT by construction: a restore is
    // enqueued at startup and dispatched in the first tick, before
    // anything can fail — so `willSkip` never reaches the dep check and
    // the bypass it is named for has no witness. Holding the restore lane
    // (concurrency 1 ⇒ one restore at a time) lets the dep fail first, so
    // the second restore is dispatched with a failed dep already recorded.
    let releaseFirst: (() => void) | undefined
    const firstHeld = new Promise<void>((r) => {
      releaseFirst = r
    })
    const failedSeen = Promise.withResolvers<void>()
    const out = await runGraph({
      nodes: nodes(node('r#first'), node('up#prep'), node('r#second', ['up#prep'])),
      concurrency: 1,
      restoreTier: new Set(['r#first', 'r#second']),
      execute: async (n) => {
        if (n.id === 'r#first') {
          await firstHeld
          return hit(n)
        }
        if (n.id === 'up#prep') {
          queueMicrotask(() => failedSeen.resolve())
          return failed(n)
        }
        return hit(n)
      },
      onFinish: (o) => {
        if (o.node.id === 'up#prep') void failedSeen.promise.then(() => releaseFirst?.())
      },
    })
    expect(out.get('up#prep')?.status).toBe('failed')
    expect(out.get('r#second')?.status).toBe('cache-hit')
  })

  it('a restore-tier task is dispatched ONCE, even when a dep completes', async () => {
    // Restore-tier tasks are enqueued at startup on their own lane; the
    // `pending` decrement in finishOne must not ALSO push them onto the
    // exec queue, or a restore with a dep runs twice.
    const calls: string[] = []
    const out = await runGraph({
      nodes: nodes(node('up#prep'), node('down#build', ['up#prep'])),
      concurrency: 4,
      restoreTier: new Set(['down#build']),
      execute: async (n) => {
        calls.push(n.id)
        return n.id === 'up#prep' ? success(n) : hit(n)
      },
    })
    expect(calls.filter((c) => c === 'down#build')).toEqual(['down#build'])
    expect(out.size).toBe(2)
  })

  it('an EXEC-tier dependent of a failed dep is still skipped', async () => {
    // Sanity: the failedDep→skipped path is intact for non-restore deps.
    const out = await runGraph({
      nodes: nodes(node('up#prep'), node('down#build', ['up#prep'])),
      concurrency: 4,
      restoreTier: new Set(), // down#build is exec-tier
      execute: async (n) => (n.id === 'up#prep' ? failed(n) : success(n)),
    })
    expect(out.get('down#build')?.status).toBe('skipped')
  })

  // A server pulled in only for cached dependants booted on every warm run
  // and held it until ready (X-59).
  describe('a persistent task only restore-tier hits depend on', () => {
    const server = (id: string, deps: string[], requested = false): TaskNode => ({
      ...node(id, deps),
      config: { exec: { command: 'serve', persistent: {} } },
      requested,
    })
    const graph = (requested = false) =>
      nodes(
        node('db#migrate'),
        server('api#dev', ['db#migrate'], requested),
        { ...node('web#e2e', ['api#dev']), requested: false },
        { ...node('web#smoke', ['api#dev']), requested: false },
        node('web#ci', ['web#e2e', 'web#smoke']),
      )
    const tier = new Set(['web#e2e', 'web#smoke'])

    it('is never started, has no outcome, and what follows still waits for its deps', async () => {
      const calls: string[] = []
      const done: string[] = []
      const out = await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => {
          calls.push(n.id)
          if (n.id === 'db#migrate') await new Promise((r) => setTimeout(r, 30))
          if (n.id === 'web#smoke') await new Promise((r) => setTimeout(r, 10))
          done.push(n.id)
          return tier.has(n.id) ? hit(n) : success(n)
        },
      })
      expect(calls.sort()).toEqual(['db#migrate', 'web#ci', 'web#e2e', 'web#smoke'])
      expect([...out.keys()].sort()).toEqual(['db#migrate', 'web#ci', 'web#e2e', 'web#smoke'])
      expect(done.indexOf('web#ci')).toBeGreaterThan(done.indexOf('db#migrate'))
    })

    it('settles once its last dependant finishes after it was due', async () => {
      const calls: string[] = []
      const out = await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => {
          calls.push(n.id)
          if (n.id === 'web#smoke') await new Promise((r) => setTimeout(r, 30))
          return tier.has(n.id) ? hit(n) : success(n)
        },
      })
      expect(calls).not.toContain('api#dev')
      expect(out.get('web#ci')?.status).toBe('success')
    })

    it('takes no slot: the admission policy is never asked about it', async () => {
      const asked: string[] = []
      await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: tier,
        admit: (id) => {
          asked.push(id)
          return true
        },
        execute: async (n) => (tier.has(n.id) ? hit(n) : success(n)),
      })
      expect(asked.sort()).toEqual(['db#migrate', 'web#ci'])
    })

    it('starts when the user asked for it', async () => {
      const calls: string[] = []
      await runGraph({
        nodes: graph(true),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => {
          calls.push(n.id)
          return tier.has(n.id) ? hit(n) : success(n)
        },
      })
      expect(calls).toContain('api#dev')
    })

    it('starts when one dependant is not in the tier', async () => {
      const calls: string[] = []
      await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: new Set(['web#e2e']),
        execute: async (n) => {
          calls.push(n.id)
          return n.id === 'web#e2e' ? hit(n) : success(n)
        },
      })
      expect(calls.indexOf('api#dev')).toBeLessThan(calls.indexOf('web#smoke'))
    })

    it('starts when a dependant is demoted, and the demoted one runs once it is up', async () => {
      const calls: string[] = []
      const finished: string[] = []
      let demote = true
      const out = await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => {
          calls.push(n.id)
          if (n.id === 'db#migrate') await new Promise((r) => setTimeout(r, 10))
          if (n.id === 'web#e2e' && demote) {
            // After the server was due and its sibling had finished: the
            // server is still owed.
            await new Promise((r) => setTimeout(r, 30))
            demote = false
            throw new RestoreDemoted(n.id)
          }
          finished.push(n.id)
          return n.id === 'web#smoke' ? hit(n) : success(n)
        },
      })
      expect(out.get('api#dev')?.status).toBe('success')
      expect(out.get('web#e2e')?.status).toBe('success')
      expect(calls.filter((c) => c === 'web#e2e')).toHaveLength(2)
      expect(finished.indexOf('web#e2e')).toBeGreaterThan(finished.indexOf('api#dev'))
    })

    // A group between the server and its hits (`env: { dependsOn: ['dev'] }`)
    // was a dependant outside the tier: a warm `vx run e2e` booted the server.
    const grouped = () =>
      nodes(
        node('db#migrate'),
        server('api#dev', ['db#migrate']),
        { ...node('web#env', ['api#dev']), config: {}, requested: false },
        { ...node('web#e2e', ['web#env']), requested: false },
        { ...node('web#smoke', ['web#env']), requested: false },
        node('web#ci', ['web#e2e', 'web#smoke']),
      )

    it('is never started behind a group only hits depend on', async () => {
      const calls: string[] = []
      const done: string[] = []
      const out = await runGraph({
        nodes: grouped(),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => {
          calls.push(n.id)
          if (n.id === 'db#migrate') await new Promise((r) => setTimeout(r, 30))
          done.push(n.id)
          return tier.has(n.id) ? hit(n) : success(n)
        },
      })
      expect(calls.sort()).toEqual(['db#migrate', 'web#ci', 'web#e2e', 'web#smoke'])
      expect([...out.keys()].sort()).toEqual(['db#migrate', 'web#ci', 'web#e2e', 'web#smoke'])
      expect(done.indexOf('web#ci')).toBeGreaterThan(done.indexOf('db#migrate'))
    })

    it('starts behind a group when a hit above it is demoted', async () => {
      const calls: string[] = []
      const finished: string[] = []
      let demote = true
      const out = await runGraph({
        nodes: grouped(),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => {
          calls.push(n.id)
          if (n.id === 'web#e2e' && demote) {
            await new Promise((r) => setTimeout(r, 20))
            demote = false
            throw new RestoreDemoted(n.id)
          }
          finished.push(n.id)
          return n.id === 'web#smoke' ? hit(n) : success(n)
        },
      })
      expect(out.get('api#dev')?.status).toBe('success')
      expect(out.get('web#env')?.status).toBe('success')
      expect(out.get('web#e2e')?.status).toBe('success')
      expect(finished.indexOf('web#e2e')).toBeGreaterThan(finished.indexOf('api#dev'))
    })

    it('starts behind a group a task outside the tier depends on (control)', async () => {
      const calls: string[] = []
      await runGraph({
        nodes: grouped(),
        concurrency: 4,
        restoreTier: new Set(['web#e2e']),
        execute: async (n) => {
          calls.push(n.id)
          return n.id === 'web#e2e' ? hit(n) : success(n)
        },
      })
      expect(calls).toContain('api#dev')
    })

    // Fail-fast and a stop finished it `skipped` / `aborted`: an outcome for
    // a server the run was never going to start.
    it('has no outcome when fail-fast stops the run before it is due', async () => {
      const out = await runGraph({
        nodes: new Map([...graph(), ['x#fail', node('x#fail')]]),
        concurrency: 4,
        restoreTier: tier,
        failFast: true,
        execute: async (n) => {
          if (n.id === 'x#fail') return failed(n)
          if (n.id === 'db#migrate') await new Promise((r) => setTimeout(r, 20))
          return tier.has(n.id) ? hit(n) : success(n)
        },
      })
      expect(out.get('x#fail')?.status).toBe('failed')
      expect(out.has('api#dev')).toBe(false)
      expect(out.get('web#ci')?.status).toBe('skipped')
    })

    it('has no outcome when the run is stopped before it is due', async () => {
      const controller = new AbortController()
      const out = await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: tier,
        signal: controller.signal,
        execute: async (n) => {
          if (n.id === 'db#migrate') {
            controller.abort()
            await new Promise((r) => setTimeout(r, 20))
          }
          return tier.has(n.id) ? hit(n) : success(n)
        },
      })
      expect(out.has('api#dev')).toBe(false)
      expect(out.get('web#ci')?.status).toBe('aborted')
    })

    it('is skipped as before when its own dependency failed', async () => {
      const out = await runGraph({
        nodes: graph(),
        concurrency: 4,
        restoreTier: tier,
        execute: async (n) => (n.id === 'db#migrate' ? failed(n) : hit(n)),
      })
      expect(out.get('api#dev')?.status).toBe('skipped')
      expect(out.get('web#ci')?.status).toBe('skipped')
    })

    it('a dependant already queued when its held server answers is dispatched once', async () => {
      const restoreTier = new Set<string>()
      let answer!: (ids: readonly string[]) => void
      const held = new Promise<readonly string[]>((r) => (answer = r))
      const calls: string[] = []
      const finished: string[] = []
      await runGraph({
        nodes: nodes(
          node('db#migrate'),
          server('api#dev', ['db#migrate']),
          { ...node('web#e2e', ['api#dev']), requested: false },
          node('x#slow'),
        ),
        concurrency: 1,
        restoreTier,
        heldServers: new Map([['api#dev', held]]),
        onFinish: (o) => finished.push(o.node.id),
        execute: async (n) => {
          calls.push(n.id)
          if (n.id === 'x#slow') {
            // The remote answers while web#e2e waits on the full exec lane.
            restoreTier.add('web#e2e')
            answer(['web#e2e'])
            await Bun.sleep(5)
          }
          if (n.id === 'db#migrate') return failed(n)
          return n.id === 'web#e2e' ? hit(n) : success(n)
        },
      })
      expect(calls.filter((c) => c === 'web#e2e')).toEqual(['web#e2e'])
      expect(finished.filter((c) => c === 'web#e2e')).toEqual(['web#e2e'])
    })
  })

  // A held server skipped before the remote answered released its
  // dependant to the exec queue; the answer then queued it on the restore
  // lane as well, and it ran twice.
  it('a held server skipped before its answer runs its dependant once', async () => {
    const live = new Set<string>()
    let answer!: (ids: readonly string[]) => void
    const held = new Map([['api#dev', new Promise<readonly string[]>((r) => (answer = r))]])
    const calls: string[] = []
    let releaseBusy!: () => void
    const busy = new Promise<void>((r) => (releaseBusy = r))
    const out = await runGraph({
      nodes: nodes(
        node('db#migrate'),
        {
          ...node('api#dev', ['db#migrate']),
          config: { exec: { command: 'serve', persistent: {} } },
          requested: false,
        },
        { ...node('web#e2e', ['api#dev']), requested: false },
        node('a#busy'),
        node('b#busy'),
      ),
      concurrency: 2,
      restoreTier: live,
      heldServers: held,
      execute: async (n) => {
        calls.push(n.id)
        if (n.id === 'db#migrate') return failed(n)
        if (n.id.endsWith('#busy')) await busy
        return live.has(n.id) ? hit(n) : success(n)
      },
      onStart: (n) => {
        // The exec lane is full and web#e2e waits on it: the remote answers.
        if (n.id === 'b#busy')
          queueMicrotask(() => {
            live.add('web#e2e')
            answer(['web#e2e'])
            setTimeout(releaseBusy, 10)
          })
      },
    })
    expect(calls.filter((c) => c === 'web#e2e')).toHaveLength(1)
    expect(out.get('web#e2e')).toBeDefined()
  })

  // The answer moved the dependant to the restore tier after the stop had
  // given the server up: released by no one, the run waited for it for good.
  it('a remote that answers a held server after a stop holds no run', async () => {
    const live = new Set<string>()
    let answer!: (ids: readonly string[]) => void
    const held = new Map([['api#dev', new Promise<readonly string[]>((r) => (answer = r))]])
    const stop = new AbortController()
    const out = await runGraph({
      nodes: nodes(
        node('a#build'),
        {
          ...node('api#dev', ['a#build']),
          config: { exec: { command: 'serve', persistent: {} } },
          requested: false,
        },
        node('web#e2e', ['api#dev']),
      ),
      concurrency: 2,
      restoreTier: live,
      heldServers: held,
      signal: stop.signal,
      execute: async (n) => {
        // The build takes a moment to die; the remote answers meanwhile.
        stop.abort('SIGTERM')
        live.add('web#e2e')
        answer(['web#e2e'])
        await Bun.sleep(5)
        return failed(n)
      },
    })
    expect(out.get('web#e2e')).toBeDefined()
  })

  // The stop reached the scheduler only through a task's completion, and a
  // held server waiting on the remote has none: Ctrl-C waited for the
  // remote's answer, however long its timeout.
  it('a stop while a held server waits on the remote ends the run at once', async () => {
    const controller = new AbortController()
    const out = await runGraph({
      nodes: nodes(
        {
          ...node('api#dev'),
          config: { exec: { command: 'serve', persistent: {} } },
          requested: false,
        },
        { ...node('web#e2e', ['api#dev']), requested: false },
      ),
      concurrency: 2,
      restoreTier: new Set(),
      heldServers: new Map([['api#dev', new Promise<readonly string[]>(() => {})]]),
      signal: controller.signal,
      execute: async (n) => success(n),
      reprioritize: () => queueMicrotask(() => controller.abort()),
    })
    expect(out.get('api#dev')?.status).toBe('aborted')
    expect(out.get('web#e2e')?.status).toBe('aborted')
  })
})

describe('runGraph — priorities override', () => {
  it('a priorities map overrides the default order; unscored nodes fall back to baseline', async () => {
    // Four independent nodes: the default schedule is pure insertion
    // order a, b, c, d (all baseline reverse-dep counts are 0). A
    // priorities map lifts c above a; b and d are unscored and fall back
    // to baseline (0), keeping their insertion order behind the scored pair.
    const m = new Map<string, TaskNode>([
      ['p#a', node('p#a')],
      ['p#b', node('p#b')],
      ['p#c', node('p#c')],
      ['p#d', node('p#d')],
    ])
    const started: string[] = []
    await runGraph({
      nodes: m,
      concurrency: 1,
      priorities: new Map([
        ['p#c', 5],
        ['p#a', 1],
      ]),
      execute: async (n) => {
        started.push(n.id)
        return success(n)
      },
    })
    // Scored highest-first: c (5) then a (1); then the two unscored nodes
    // by baseline + insertion order: b then d. Inverts the default a,b,c,d.
    expect(started).toEqual(['p#c', 'p#a', 'p#b', 'p#d'])
  })

  it('a task behind a group starts as one without it, under every rule', async () => {
    const group = { ...node('p#g', ['p#first']), config: { dependsOn: ['first'] } } as TaskNode
    const tasks = (via: string): Map<string, TaskNode> => {
      const nodes = [node('p#first')]
      for (const x of ['a', 'b', 'c'])
        nodes.push(node(`p#long-${x}`, ['p#first']), node(`p#end-${x}`, [`p#long-${x}`]))
      nodes.push(node('p#lib', [via]))
      for (const x of ['a', 'b', 'c', 'd']) nodes.push(node(`p#app-${x}`, ['p#lib']))
      nodes.push(group)
      return new Map(nodes.map((n) => [n.id, n]))
    }
    const order = async (
      nodes: Map<string, TaskNode>,
      strategy: 'most-work' | 'ready-order' | 'direct-dependents',
    ) => {
      const started: string[] = []
      await runGraph({
        nodes,
        concurrency: 1,
        strategy,
        execute: async (n) => {
          if (n.config.exec !== undefined) started.push(n.id)
          return success(n)
        },
      })
      return started
    }
    for (const strategy of ['ready-order', 'direct-dependents', 'most-work'] as const)
      expect(await order(tasks('p#g'), strategy)).toEqual(await order(tasks('p#first'), strategy))
  })

  it('a group settles before scored tasks, whatever its own weight', async () => {
    // `next` waits for `first` through the group `g`, which the plugin scored
    // lowest, or not at all: `idle` went before it.
    const group = { ...node('p#g', ['p#first']), config: { dependsOn: ['first'] } } as TaskNode
    const m = new Map<string, TaskNode>(
      [node('p#first'), group, node('p#next', ['p#g']), node('p#idle')].map((n) => [n.id, n]),
    )
    const weights: [string, number][] = [
      ['p#first', 5],
      ['p#next', 4],
      ['p#idle', 1],
    ]
    for (const priorities of [new Map(weights), new Map([...weights, ['p#g', 0] as const])]) {
      const started: string[] = []
      await runGraph({
        nodes: m,
        concurrency: 1,
        priorities,
        execute: async (n) => {
          if (n.config.exec !== undefined) started.push(n.id)
          return success(n)
        },
      })
      expect(started).toEqual(['p#first', 'p#next', 'p#idle'])
    }
  })

  it('the SMALLEST override still outranks the largest baseline', async () => {
    // Item 493. `mergePriorities` multiplies an override by 1<<20 before
    // adding the baseline as a tie-break, so a scored node sorts above
    // every unscored one whatever their reverse-dep counts. Nothing
    // asserted that: the row above scores nodes whose baseline is 0, where
    // `w * SCALE + b` and a plain `w + b` rank identically — so dropping
    // the scale passed the whole suite, and a plugin's weights would
    // quietly stop deciding on any graph with real fan-out.
    //
    // Here the unscored node blocks five others (baseline 5) and the
    // scored one blocks nothing and carries the smallest weight a caller
    // can express (1). Unscaled, 1 loses to 5.
    const m = new Map<string, TaskNode>(
      [
        node('p#hub'),
        node('p#h1', ['p#hub']),
        node('p#h2', ['p#h1']),
        node('p#h3', ['p#h2']),
        node('p#h4', ['p#h3']),
        node('p#h5', ['p#h4']),
        node('p#scored'),
      ].map((n) => [n.id, n]),
    )
    const started: string[] = []
    await runGraph({
      nodes: m,
      concurrency: 1,
      priorities: new Map([['p#scored', 1]]),
      execute: async (n) => {
        started.push(n.id)
        return success(n)
      },
    })
    expect(started[0]).toBe('p#scored')
  })

  it('an UNSCORED node still orders by its baseline', async () => {
    // "Falls back to the reverse-deps-count heuristic for nodes the
    // caller didn't score, so partial coverage works" — the row above
    // says so in its title, but its unscored nodes all have baseline 0,
    // so dropping the baseline copy entirely left it green. Here the hub
    // blocks five others and the leaf blocks nothing, and the leaf is
    // FIRST in insertion order so a lost baseline shows as the leaf
    // winning the tie.
    const m = new Map<string, TaskNode>(
      [
        node('p#leaf'),
        node('p#hub'),
        node('p#h1', ['p#hub']),
        node('p#h2', ['p#h1']),
        node('p#h3', ['p#h2']),
        node('p#h4', ['p#h3']),
        node('p#h5', ['p#h4']),
        node('p#scored'),
      ].map((n) => [n.id, n]),
    )
    const started: string[] = []
    await runGraph({
      nodes: m,
      concurrency: 1,
      priorities: new Map([['p#scored', 1]]),
      execute: async (n) => {
        started.push(n.id)
        return success(n)
      },
    })
    // The scored node first, then the HUB — which `p#leaf` precedes in
    // insertion order and loses to only on its baseline (5 vs 0). Without
    // the baseline copy every unscored node ranks 0 and the leaf takes
    // second on insertion order alone.
    expect(started.slice(0, 2)).toEqual(['p#scored', 'p#hub'])
    expect(started.indexOf('p#leaf')).toBeGreaterThan(started.indexOf('p#hub'))
  })

  it('an override of 1 outranks a baseline of 2^20 - 1', () => {
    // A baseline count is below the node count, and the scale is what
    // keeps every override above it. The rows above use baselines of 5,
    // which a scale of 1 << 3 already clears.
    const out = mergePriorities(
      new Map([
        ['p#hub', 2 ** 20 - 1],
        ['p#scored', 0],
      ]),
      new Map([['p#scored', 1]]),
    )
    expect(out('p#scored')).toBeGreaterThan(out('p#hub'))
  })

  // A weight of 0 (a task whose recorded p50 rounds to 0 ms) scaled to 0
  // and tied every unscored node, so one that blocks others ran first;
  // a negative one sank below them. Every scored node sorts above.
  it('an override of 0 or below still outranks the baseline, in its order', () => {
    const out = mergePriorities(
      new Map([
        ['p#hub', 5],
        ['p#zero', 0],
        ['p#neg', 0],
        ['p#one', 0],
      ]),
      new Map([
        ['p#zero', 0],
        ['p#neg', -3],
        ['p#one', 1],
      ]),
    )
    const rank = ['p#one', 'p#zero', 'p#neg', 'p#hub'].map(out)
    expect(rank).toEqual([...rank].sort((a, b) => b - a))
    expect(new Set(rank).size).toBe(4)
  })

  it('EQUAL overrides break on the baseline', async () => {
    // The `+ b` in `w * SCALE + b` exists "for parity within the override
    // set". Every fixture scores nodes with distinct weights, where the
    // scale alone decides and the tie-break is dead weight — so it could
    // go, and two tasks a plugin scored the same would fall back to
    // insertion order instead of to what they block.
    const m = new Map<string, TaskNode>(
      [node('p#flat'), node('p#deep'), node('p#d1', ['p#deep']), node('p#d2', ['p#d1'])].map(
        (n) => [n.id, n],
      ),
    )
    const started: string[] = []
    await runGraph({
      nodes: m,
      concurrency: 1,
      // Same weight for both; only the baseline (2 vs 0) separates them,
      // and `p#flat` is first in insertion order.
      priorities: new Map([
        ['p#flat', 7],
        ['p#deep', 7],
      ]),
      execute: async (n) => {
        started.push(n.id)
        return success(n)
      },
    })
    expect(started[0]).toBe('p#deep')
  })
})

describe('runGraph — failFast', () => {
  it('off (default): a failure skips dependents, siblings run', async () => {
    const a = node('p#a')
    const b = node('p#b', ['p#a'])
    const c = node('p#c')
    const out = await runGraph({
      nodes: nodes(a, b, c),
      concurrency: 1,
      execute: async (n) => (n.id === 'p#a' ? failed(n) : success(n)),
    })
    expect(out.get('p#a')!.status).toBe('failed')
    expect(out.get('p#b')!.status).toBe('skipped')
    expect(out.get('p#c')!.status).toBe('success')
  })

  it('on: the first failure stops dispatch and calls onFailFast once', async () => {
    // concurrency 1 forces strict ordering: a (fails) → everything else
    // dequeues after the trip and must skip, including the dep-free c.
    const a = node('p#a')
    const b = node('p#b', ['p#a'])
    const c = node('p#c')
    const d = node('p#d')
    const started: string[] = []
    let tripped = 0
    const out = await runGraph({
      nodes: nodes(a, b, c, d),
      concurrency: 1,
      failFast: true,
      onFailFast: () => tripped++,
      onStart: (n) => started.push(n.id),
      execute: async (n) => (n.id === 'p#a' || n.id === 'p#c' ? failed(n) : success(n)),
    })
    expect(out.get('p#a')!.status).toBe('failed')
    expect(out.get('p#b')!.status).toBe('skipped')
    expect(out.get('p#c')!.status).toBe('skipped')
    expect(out.get('p#d')!.status).toBe('skipped')
    expect(started).toEqual(['p#a'])
    expect(tripped).toBe(1)
  })

  it('off: onFailFast is never called', async () => {
    let tripped = 0
    await runGraph({
      nodes: nodes(node('p#a'), node('p#b')),
      concurrency: 2,
      onFailFast: () => tripped++,
      execute: async (n) => failed(n),
    })
    expect(tripped).toBe(0)
  })
})

describe('runGraph — an admission policy over the count limit (`admit`)', () => {
  // Manual completion gates: execute() records the start and blocks on
  // the task's gate, so tests control exactly when a slot frees.
  function gates(ids: string[]) {
    const release = new Map<string, () => void>()
    const held = new Map<string, Promise<void>>()
    for (const id of ids) {
      held.set(
        id,
        new Promise<void>((r) => {
          release.set(id, r)
        }),
      )
    }
    return { held, release }
  }
  // A packing policy in the shape a plugin writes: each task costs `cost`
  // units of a `budget`; a task that fits beside what runs is admitted, a
  // task over the whole budget runs alone (from idle, so it never starves).
  const packing = (costs: Record<string, number>, budget: number) => {
    const cost = (id: string): number => costs[id] ?? 0
    return (id: string, running: ReadonlySet<string>): boolean => {
      const c = cost(id)
      if (c === 0) return true
      let reserved = 0
      for (const r of running) reserved += cost(r)
      return c <= budget ? reserved + c <= budget : running.size === 0
    }
  }
  const peakOf = async (opts: {
    ids: string[]
    concurrency: number
    admit: (id: string, running: ReadonlySet<string>) => boolean
  }): Promise<number> => {
    let active = 0
    let peak = 0
    const out = await runGraph({
      nodes: nodes(...opts.ids.map((id) => node(id))),
      concurrency: opts.concurrency,
      admit: opts.admit,
      execute: async (n) => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 20))
        active--
        return success(n)
      },
    })
    expect(out.size).toBe(opts.ids.length)
    return peak
  }

  // The memory kept for the builds of four waiting downloads let no other start.
  it('a task waiting for its download reserves nothing; one without its files is admitted again', async () => {
    let lend!: (id: string, download: Promise<unknown>) => Promise<void>
    const ran: string[] = []
    let active = 0
    let peak = 0
    const command = async (id: string): Promise<void> => {
      peak = Math.max(peak, ++active)
      ran.push(id)
      await Bun.sleep(20)
      active--
    }
    const own = Promise.withResolvers<void>()
    const out = await runGraph({
      nodes: nodes(...['hit', 'gone', 'own1', 'own2'].map((id) => node(id))),
      concurrency: 4,
      admit: packing({ hit: 10, gone: 10, own1: 10, own2: 10 }, 10),
      lends: (fn) => (lend = fn),
      execute: async (n) => {
        if (n.id === 'hit' || n.id === 'gone') {
          await lend(
            n.id,
            Promise.race([own.promise, Bun.sleep(2_000)]).then(() => n.id === 'hit'),
          )
          if (n.id === 'hit')
            return { node: n, exitCode: 0, durationMs: 0, status: 'cache-hit-remote' as const }
        }
        await command(n.id)
        if (n.id === 'own1') own.resolve()
        return success(n)
      },
    })
    expect([...out.values()].map((o) => o.status).toSorted()).toEqual([
      'cache-hit-remote',
      'success',
      'success',
      'success',
    ])
    expect(ran[0]).toBe('own1')
    expect(ran.toSorted()).toEqual(['gone', 'own1', 'own2'])
    expect(peak).toBe(1)
  })

  it('counts the wait for a free place after a download as queue time', async () => {
    let lend!: (id: string, download: Promise<unknown>) => Promise<void>
    const out = await runGraph({
      nodes: nodes(...['a', 'b', 'c'].map((id) => node(id))),
      concurrency: 1,
      lends: (fn) => (lend = fn),
      execute: async (n) => {
        await lend(n.id, Bun.sleep(10))
        await Bun.sleep(100)
        return success(n)
      },
    })
    const waits = [...out.values()].map((o) => o.timing?.queuedMs ?? 0).toSorted((x, y) => x - y)
    expect(waits[2]).toBeGreaterThanOrEqual(180)
  })

  it('a full exec lane is not scanned under a policy: each ready task is looked at O(1) times', async () => {
    // Every pop asks `exclusive.has`, so its call count is the scan's
    // cost. Scanning past a full lane re-popped the whole frontier per
    // completion: R²/2 looks, 10 s on the bench's cold run.
    const ids = Array.from({ length: 200 }, (_, i) => `p${i}#run`)
    let looks = 0
    const exclusive = new (class extends Set<string> {
      override has(id: string): boolean {
        looks++
        return super.has(id)
      }
    })()
    const out = await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 2,
      admit: () => true,
      exclusive,
      execute: async (n) => success(n),
    })
    expect(out.size).toBe(ids.length)
    expect(looks).toBeLessThan(ids.length * 3)
  })

  it('a full pool is not scanned either: each ready task is looked at O(1) times', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `p${i}#run`)
    let looks = 0
    const exclusive = new (class extends Set<string> {
      override has(id: string): boolean {
        looks++
        return super.has(id)
      }
    })()
    const out = await runGraph({
      nodes: nodes(...ids.map((id) => node(id))),
      concurrency: 2,
      poolOf: () => ({ name: 'remote', capacity: 2 }),
      exclusive,
      execute: async (n) => success(n),
    })
    expect(out.size).toBe(ids.length)
    expect(looks).toBeLessThan(ids.length * 3)
  })

  it('two tasks the policy fits together run concurrently', async () => {
    const peak = await peakOf({
      ids: ['a#run', 'b#run'],
      concurrency: 8,
      admit: packing({ 'a#run': 4, 'b#run': 4 }, 8),
    })
    expect(peak).toBe(2)
  })

  it('two tasks the policy cannot fit together serialize', async () => {
    const peak = await peakOf({
      ids: ['a#run', 'b#run'],
      concurrency: 8,
      admit: packing({ 'a#run': 5, 'b#run': 5 }, 8),
    })
    expect(peak).toBe(1)
  })

  it('the held task carries the wait on its outcome; the admitted one and a policy-less run carry none', async () => {
    // Two tasks that cannot share the budget: the second is refused
    // while a worker is free, and its outcome says for how long. The
    // control has no policy, so no outcome may carry the field — the
    // claim that a policy-less run reads no clock.
    const held = async (admit?: (id: string, running: ReadonlySet<string>) => boolean) =>
      runGraph({
        nodes: nodes(node('a#run'), node('b#run')),
        concurrency: 8,
        ...(admit !== undefined ? { admit } : {}),
        execute: async (n) => {
          await new Promise((r) => setTimeout(r, 20))
          return success(n)
        },
      })
    const out = await held(packing({ 'a#run': 5, 'b#run': 5 }, 8))
    const waits = [...out.values()]
      .map((o) => o.timing?.admissionHeldMs)
      .filter((w) => w !== undefined)
    expect(waits.length).toBe(1)
    expect(waits[0]!).toBeGreaterThanOrEqual(1)
    expect(out.get('a#run')!.timing?.admissionHeldMs).toBeUndefined()
    const plain = await held()
    for (const o of plain.values()) expect(o.timing?.admissionHeldMs).toBeUndefined()
  })

  it('a task carries how long it waited ready for a worker, not for its deps', async () => {
    const run = (concurrency: number) =>
      runGraph({
        nodes: nodes(node('a#run'), node('b#run'), node('c#run', ['a#run'])),
        concurrency,
        execute: async (n) => {
          await new Promise((r) => setTimeout(r, 30))
          return success(n)
        },
      })
    // One worker: b waits out a, and c (ready when a ends) waits out b.
    const serial = await run(1)
    const waited = (id: string) => serial.get(id)!.timing?.queuedMs ?? 0
    expect([waited('a#run') < 10, waited('b#run') >= 25, waited('c#run') >= 25]).toEqual([
      true,
      true,
      true,
    ])
    // Workers to spare: c started 30 ms in, all of it its dep's, none queued.
    const wide = await run(8)
    expect((wide.get('c#run')!.timing?.queuedMs ?? 0) < 10).toBe(true)
  })

  it('the policy sees a task dispatched earlier in the SAME tick', async () => {
    // Two ready tasks, one tick: the second ask must list the first as
    // running, or two tasks that must not share a machine would start
    // together. Recorded per ask, asserted by content.
    const seen: string[][] = []
    await peakOf({
      ids: ['a#run', 'b#run'],
      concurrency: 8,
      admit: (_id, running) => {
        seen.push([...running].sort())
        return true
      },
    })
    expect(seen[0]).toEqual([])
    expect(seen[1]).toEqual(['a#run'])
  })

  it('backfill: a refused head lets a smaller lower-priority task through', async () => {
    const { held, release } = gates(['p#a', 'p#b', 'p#c'])
    const started: string[] = []
    const done = runGraph({
      nodes: nodes(node('p#a'), node('p#b'), node('p#c')),
      concurrency: 8,
      priorities: new Map([
        ['p#a', 100],
        ['p#b', 50],
        ['p#c', 10],
      ]),
      // a takes the whole budget; b and c each half.
      admit: packing({ 'p#a': 8, 'p#b': 4, 'p#c': 4 }, 8),
      onStart: (n) => started.push(n.id),
      execute: async (n) => {
        await held.get(n.id)
        return success(n)
      },
    })
    await Bun.sleep(0)
    // a fills the budget; b and c park.
    expect(started).toEqual(['p#a'])
    release.get('p#a')!()
    await Bun.sleep(0)
    expect(started).toEqual(['p#a', 'p#b', 'p#c'])
    release.get('p#b')!()
    release.get('p#c')!()
    await done
  })

  it('solo: a task over the whole budget runs alone from idle; an all-over graph serializes', async () => {
    const peak = await peakOf({
      ids: ['a#run', 'b#run', 'c#run'],
      concurrency: 8,
      admit: packing({ 'a#run': 16, 'b#run': 16, 'c#run': 16 }, 8),
    })
    expect(peak).toBe(1)
  })

  it('a task the policy never charges runs beside a solo giant while a charged one waits', async () => {
    const { held, release } = gates(['p#big', 'p#small', 'p#free'])
    const started: string[] = []
    const done = runGraph({
      nodes: nodes(node('p#big'), node('p#small'), node('p#free')),
      concurrency: 8,
      priorities: new Map([
        ['p#big', 100],
        ['p#small', 50],
        ['p#free', 10],
      ]),
      // free has no cost: the policy admits it whatever runs.
      admit: packing({ 'p#big': 16, 'p#small': 1 }, 8),
      onStart: (n) => started.push(n.id),
      execute: async (n) => {
        await held.get(n.id)
        return success(n)
      },
    })
    await Bun.sleep(0)
    expect(started).toEqual(['p#big', 'p#free'])
    release.get('p#big')!()
    await Bun.sleep(0)
    expect(started).toEqual(['p#big', 'p#free', 'p#small'])
    release.get('p#small')!()
    release.get('p#free')!()
    await done
  })

  it('skip-safety: a refused task with a failed dep skips instead of parking', async () => {
    const { held, release } = gates(['p#long'])
    let bigSkippedWhileLongActive = false
    const done = runGraph({
      nodes: nodes(node('p#dep'), node('p#long'), node('p#big', ['p#dep'])),
      concurrency: 8,
      admit: packing({ 'p#long': 4, 'p#big': 16 }, 8),
      onFinish: (o) => {
        // The doomed giant must resolve as skipped WHILE long still runs —
        // if the parker asked the policy about would-skip tasks, it would
        // park here (16 > 8, long running) instead of finishing.
        if (o.node.id === 'p#big' && o.status === 'skipped') bigSkippedWhileLongActive = true
      },
      execute: async (n) => {
        if (n.id === 'p#dep') return failed(n)
        await held.get(n.id)
        return success(n)
      },
    })
    await Bun.sleep(0)
    expect(bigSkippedWhileLongActive).toBe(true)
    release.get('p#long')!()
    const out = await done
    expect(out.get('p#big')!.status).toBe('skipped')
    expect(out.get('p#long')!.status).toBe('success')
  })

  it('a restore-tier task is never asked and never listed as running', async () => {
    // A restore is a tar extract, not the task's real work: it holds no
    // local resources. The policy would refuse `b` if asked (its cost is
    // the whole budget) and would refuse `a` if `b` were listed.
    const asked: string[] = []
    const peak = await (async () => {
      let active = 0
      let peak = 0
      await runGraph({
        nodes: nodes(node('a#run'), node('b#run')),
        concurrency: 8,
        restoreTier: new Set(['b#run']),
        admit: (id, running) => {
          asked.push(id)
          return running.size === 0
        },
        execute: async (n) => {
          active++
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 20))
          active--
          return success(n)
        },
      })
      return peak
    })()
    expect(peak).toBe(2)
    expect(asked).toEqual(['a#run'])
  })

  it('FIFO-among-equals survives park + repush', async () => {
    const { held, release } = gates(['p#a', 'p#b', 'p#c', 'p#d'])
    const started: string[] = []
    // All equal priority (independent roots, default baseline 0), so the
    // contract is enqueue order: a, b, c, d. b/c/d park behind a's 6;
    // after a completes, b and c admit IN ORDER and d parks again.
    //
    // This pins the ORDER, which is the contract. It does not pin the
    // explicit-seq repush that the title used to name: dropping it (so a
    // parked task takes a fresh seq) passes this row and the whole suite,
    // because it changes no order anywhere — see `ReadyHeap.push`, item
    // 493.
    const done = runGraph({
      nodes: nodes(node('p#a'), node('p#b'), node('p#c'), node('p#d')),
      concurrency: 8,
      admit: packing({ 'p#a': 6, 'p#b': 4, 'p#c': 4, 'p#d': 4 }, 8),
      onStart: (n) => started.push(n.id),
      execute: async (n) => {
        await held.get(n.id)
        return success(n)
      },
    })
    await Bun.sleep(0)
    expect(started).toEqual(['p#a'])
    release.get('p#a')!()
    await Bun.sleep(0)
    expect(started).toEqual(['p#a', 'p#b', 'p#c'])
    release.get('p#b')!()
    await Bun.sleep(0)
    expect(started).toEqual(['p#a', 'p#b', 'p#c', 'p#d'])
    release.get('p#c')!()
    release.get('p#d')!()
    await done
  })

  it('no policy takes the legacy path (count limit only)', async () => {
    let active = 0
    let peak = 0
    await runGraph({
      nodes: nodes(node('a#run'), node('b#run'), node('c#run')),
      concurrency: 2,
      execute: async (n) => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 10))
        active--
        return success(n)
      },
    })
    expect(peak).toBe(2)
  })

  it('a throwing onFinish does not unlist twice into a wedged policy', async () => {
    // `.then(onFulfilled, onRejected)` — a throw from the fulfillment arm
    // (onFinish) must NOT also run the rejection arm, or the slot releases
    // twice. The first task's onFinish throws; the later task that needs an
    // idle machine must still run.
    let threw = false
    const ran = new Set<string>()
    const out = await runGraph({
      nodes: nodes(node('a#run'), node('big#run', ['a#run'])),
      concurrency: 4,
      admit: (id, running) => id !== 'big#run' || running.size === 0,
      onFinish: (o) => {
        if (o.node.id === 'a#run' && !threw) {
          threw = true
          throw new Error('boom from onFinish')
        }
      },
      execute: async (n) => {
        ran.add(n.id)
        await new Promise((r) => setTimeout(r, 5))
        return success(n)
      },
    })
    expect(out.size).toBe(2)
    expect(ran.has('big#run')).toBe(true)
    expect(out.get('big#run')!.status).toBe('success')
  })

  it("a pooled task is admitted against ITS pool's capacity", async () => {
    // The existing pool row uses a single pooled task, so the capacity
    // check never has a second one to refuse — `hasRoom` could return a
    // flat `true` for every pooled task and the pool would be oversold,
    // which is the one thing a pool is for.
    const pool = { name: 'remote', capacity: 1 }
    let inFlight = 0
    let peak = 0
    await runGraph({
      nodes: nodes(node('p#one'), node('p#two'), node('p#three')),
      concurrency: 8,
      poolOf: () => pool,
      execute: async (n) => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 10))
        inFlight--
        return success(n)
      },
    })
    expect(peak).toBe(1)
  })

  it('a held task always reports the wait, even a sub-millisecond one', async () => {
    // `Math.max(1, …)` is a FLOOR, not a rounding: a task the policy
    // refused and then admitted within the same millisecond would
    // otherwise compute 0 and drop `admissionHeldMs` entirely, so the
    // outcome would say the policy never held it. performance.now is pinned
    // so the elapsed time is exactly 0 and the floor is the only thing that
    // can produce the field.
    const clock = spyOn(performance, 'now').mockReturnValue(1_000)
    try {
      let refusals = 0
      const out = await runGraph({
        nodes: nodes(node('a#run'), node('b#run')),
        concurrency: 4,
        // Refuse b once, then admit it — the whole hold inside one
        // frozen millisecond.
        admit: (id) => {
          if (id !== 'b#run') return true
          refusals++
          return refusals > 1
        },
        execute: async (n) => success(n),
      })
      expect(refusals).toBeGreaterThan(1)
      expect(out.get('b#run')?.timing?.admissionHeldMs).toBe(1)
      // CONTROL: the task that was never refused carries no wait at all.
      expect(out.get('a#run')?.timing?.admissionHeldMs).toBeUndefined()
    } finally {
      clock.mockRestore()
    }
  })

  it('a pooled task is never asked and never listed: it runs on the pool, not here', async () => {
    // The discriminating shape: if the pooled task were listed as running,
    // the policy (which admits `l#*` only from idle) could never have p#big
    // and a local task in flight together. So the pin asserts the overlap.
    const inFlight = new Set<string>()
    let overlapped = false
    const asked: string[] = []
    const pool = { name: 'remote', capacity: 1 }
    const out = await runGraph({
      nodes: nodes(node('p#big'), node('l#a'), node('l#b')),
      concurrency: 2,
      poolOf: (id) => (id.startsWith('p#') ? pool : undefined),
      admit: (id, running) => {
        asked.push(id)
        return running.size === 0 || id === 'l#b'
      },
      execute: async (n) => {
        inFlight.add(n.id)
        if (inFlight.has('p#big') && (inFlight.has('l#a') || inFlight.has('l#b'))) {
          overlapped = true
        }
        await new Promise((r) => setTimeout(r, 40))
        inFlight.delete(n.id)
        return success(n)
      },
    })
    expect(out.size).toBe(3)
    expect([...out.values()].every((o) => o.status === 'success')).toBe(true)
    expect(overlapped).toBe(true)
    expect(asked).not.toContain('p#big')
  })
})

// A UserError thrown by an executor from ANOTHER COPY of core (a plugin's
// `@vzn/vx` inside a compiled vx) is still a user error: reported as
// `[vx] <id>: <message>`, never as an "internal error" with the class name
// prefixed. `instanceof` cannot see across the copy boundary; the name can.
describe('runGraph reports a foreign-copy UserError plainly', () => {
  class ForeignUserError extends Error {
    constructor(message: string) {
      super(message)
      this.name = 'UserError'
    }
  }
  async function stderrOf(err: Error): Promise<string> {
    let out = ''
    const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
      out += String(chunk)
      return true
    }) as never)
    try {
      const result = await runGraph({
        nodes: nodes(node('a#build')),
        concurrency: 1,
        execute: async () => {
          throw err
        },
      })
      expect(result.get('a#build')?.status).toBe('failed')
    } finally {
      spy.mockRestore()
    }
    return out
  }
  it('a foreign-copy UserError prints the message only', async () => {
    const out = await stderrOf(new ForeignUserError('remote blob evicted; re-run with --force'))
    expect(out).toContain('[vx] a#build: remote blob evicted; re-run with --force')
    expect(out).not.toContain('internal error')
  })
  it('CONTROL: a plain Error is still an internal error', async () => {
    const out = await stderrOf(new Error('kaboom'))
    expect(out).toContain('[vx] internal error in a#build: kaboom')
    expect(out).not.toContain('(cause:')
  })
  it('a wrapped error prints its cause: the code and message the reader needs', async () => {
    // A CorruptArtifactError over an ENOENT is a race, not a bad archive;
    // the stack is not printed here, so the cause is.
    const cause = Object.assign(new Error('ENOENT: no such file or directory, stat x.vx-tmp-1'), {
      code: 'ENOENT',
    })
    const out = await stderrOf(new Error('cache: corrupt artifact for h', { cause }))
    expect(out).toContain(
      '[vx] internal error in a#build: cache: corrupt artifact for h (cause: ENOENT: ENOENT: no such file or directory, stat x.vx-tmp-1)',
    )
  })
})

// An observer is someone else's code — a reporter, an embedder's
// progress bar, a plugin. The scheduler holds the worker slot
// across the hook, so a throw that escaped would strand the tick with
// the slot held and the run would never finish. The catch keeps the run
// alive; the notice is the only thing that says the observer is broken,
// because a swallowed throw looks exactly like an observer that chose
// not to report. Item 458 established that nothing asserted the notice.
describe('a throwing observer never breaks the run, and never does it silently', () => {
  const capture = async (fn: () => Promise<unknown>): Promise<string[]> => {
    const written: string[] = []
    const real = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown): boolean => {
      written.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      await fn()
    } finally {
      process.stderr.write = real
    }
    return written
  }

  it('onStart: the graph still completes, and the notice names the task', async () => {
    const a = node('p#a')
    const b = node('p#b', ['p#a'])
    let out: Awaited<ReturnType<typeof runGraph>> | undefined
    const said = await capture(async () => {
      out = await runGraph({
        nodes: nodes(a, b),
        concurrency: 1,
        onStart: (n) => {
          throw new Error(`OBSERVER-BOOM ${n.id}`)
        },
        execute: async (n) => success(n),
      })
    })
    // Both tasks ran: the slot was released despite the throw.
    expect(out!.get('p#a')!.status).toBe('success')
    expect(out!.get('p#b')!.status).toBe('success')
    const notices = said.filter((w) => w.includes('onStart observer threw'))
    expect(notices).toHaveLength(2)
    // Naming the task is what makes it actionable in a 1,000-task run.
    expect(notices.join('')).toContain('p#a')
    expect(notices.join('')).toContain('OBSERVER-BOOM')
  })

  it('onFinish: same contract on the completion side', async () => {
    const a = node('p#a')
    let out: Awaited<ReturnType<typeof runGraph>> | undefined
    const said = await capture(async () => {
      out = await runGraph({
        nodes: nodes(a),
        concurrency: 1,
        onFinish: () => {
          throw new Error('FINISH-BOOM')
        },
        execute: async (n) => success(n),
      })
    })
    expect(out!.get('p#a')!.status).toBe('success')
    const notices = said.filter((w) => w.includes('onFinish observer threw'))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('p#a')
  })
})

// A mutation sweep of scheduler.ts (C-7) found these held by no row.
describe('runGraph — lanes, settles and refusals the sweep found unheld', () => {
  const peak = async (opts: Partial<Parameters<typeof runGraph>[0]>): Promise<number> => {
    let cur = 0
    let max = 0
    await runGraph({
      nodes: nodes(node('a#x'), node('b#x'), node('c#x')),
      concurrency: 1,
      execute: async (n) => {
        cur++
        max = Math.max(max, cur)
        await new Promise((r) => setTimeout(r, 20))
        cur--
        return success(n)
      },
      ...opts,
    })
    return max
  }

  it('an admit policy never lets the local lane past its concurrency', async () => {
    // Two slots and four tasks: at one slot the serial lane answers first.
    expect(
      await peak({
        nodes: nodes(node('a#x'), node('b#x'), node('c#x'), node('d#x')),
        concurrency: 2,
        admit: () => true,
      }),
    ).toBe(2)
    expect(await peak({ admit: () => true })).toBe(1)
  })

  it('a pooled task runs beside a full local lane, which still holds its one slot', async () => {
    expect(
      await peak({ poolOf: (id) => (id === 'c#x' ? { name: 'r', capacity: 4 } : undefined) }),
    ).toBe(2)
  })

  it("an admit policy's running set holds only local exec-tier tasks", async () => {
    const seen: string[][] = []
    await runGraph({
      nodes: nodes(node('r#x'), node('p#x'), node('l#x'), node('l#y')),
      concurrency: 1,
      restoreTier: new Set(['r#x']),
      poolOf: (id) => (id === 'p#x' ? { name: 'q', capacity: 2 } : undefined),
      admit: (_id, running) => {
        seen.push([...running])
        return true
      },
      execute: async (n) => {
        await new Promise((r) => setTimeout(r, 20))
        return n.id === 'r#x' ? ({ ...success(n), status: 'cache-hit' } as TaskOutcome) : success(n)
      },
    })
    expect(seen.flat().filter((id) => id !== 'l#x' && id !== 'l#y')).toEqual([])
  })

  it('a group is never asked by an admit policy and never listed as running', async () => {
    const group: TaskNode = { ...node('g#all'), config: {} }
    const asked: string[] = []
    const listed = new Set<string>()
    await runGraph({
      nodes: nodes(group, node('l#x'), node('l#y')),
      concurrency: 3,
      admit: (id, running) => {
        asked.push(id)
        for (const r of running) listed.add(r)
        return true
      },
      execute: async (n) => {
        await new Promise((r) => setTimeout(r, 20))
        return success(n)
      },
    })
    expect(asked.sort()).toEqual(['l#x', 'l#y'])
    expect([...listed].sort()).toEqual(['l#x'])
  })

  it('a settle promise that rejects still ends the run with every outcome', async () => {
    const out = await Promise.race([
      runGraph({
        nodes: nodes(node('a#x'), node('b#x', ['a#x'])),
        concurrency: 2,
        settledOf: () => Promise.reject(new Error('save lane lost')),
        execute: async (n) => success(n),
      }).then((m) => [...m.keys()].sort()),
      new Promise((r) => setTimeout(() => r('hung'), 2_000)),
    ])
    expect(out).toEqual(['a#x', 'b#x'])
  })

  it('a file-system refusal thrown by execute names the path and the fix, not an internal error', async () => {
    const err = Object.assign(new Error('EACCES: permission denied, open /x'), {
      code: 'EACCES',
      path: '/x',
      syscall: 'open',
    })
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const out = await runGraph({
        nodes: nodes(node('a#x')),
        concurrency: 1,
        execute: async () => {
          throw err
        },
      })
      expect(out.get('a#x')?.status).toBe('failed')
      const said = write.mock.calls.map((c) => String(c[0])).join('')
      expect(said).toBe(
        '[vx] a#x: EACCES: permission denied, open /x — a path vx must write is not writable by this user\n',
      )
    } finally {
      write.mockRestore()
    }
  })
  it.each(['EMFILE', 'ENFILE'])(
    'an %s thrown by execute says to raise the descriptor limit, not an internal error',
    async (code) => {
      const err = Object.assign(new Error(`${code}: too many open files, open '/x'`), {
        code,
        path: '/x',
        syscall: 'open',
      })
      const write = spyOn(process.stderr, 'write').mockImplementation(() => true)
      try {
        const out = await runGraph({
          nodes: nodes(node('a#x')),
          concurrency: 1,
          execute: async () => {
            throw err
          },
        })
        expect(out.get('a#x')?.status).toBe('failed')
        expect(write.mock.calls.map((c) => String(c[0])).join('')).toBe(
          `[vx] a#x: ${code}: too many open files, open '/x' — the process is out of file descriptors; raise the limit (ulimit -n 4096) and re-run\n`,
        )
      } finally {
        write.mockRestore()
      }
    },
  )
  it('a refusal every task meets is said once, and each repeat names the first', async () => {
    // A corrupt cache index reaches every lookup as one UserError: a
    // 40-task run printed its line 40 times (A-8's lead).
    const refusal = Object.assign(new Error('the cache index /c is unreadable'), {
      name: 'UserError',
    })
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const out = await runGraph({
        nodes: nodes(node('a#x'), node('b#x'), node('c#x')),
        concurrency: 1,
        execute: async (n) => {
          if (n.id === 'c#x') throw new Error('other')
          throw refusal
        },
      })
      expect([...out.values()].map((o) => o.status)).toEqual(['failed', 'failed', 'failed'])
      expect(write.mock.calls.map((c) => String(c[0])).join('')).toBe(
        '[vx] a#x: the cache index /c is unreadable\n' +
          '[vx] b#x: as a#x above\n' +
          '[vx] internal error in c#x: other\n',
      )
    } finally {
      write.mockRestore()
    }
  })
})

// C-65: once the run has stopped, an `execute` that rejects (a runtime
// probe the stop killed) is the stop's doing: aborted, as any task it
// kills, with no error line. Before the stop it is a failure, said.
describe('a rejected execute after the stop', () => {
  for (const stopFirst of [true, false]) {
    it(
      stopFirst ? 'is aborted and unsaid' : 'CONTROL: before the stop, is failed and said',
      async () => {
        const ac = new AbortController()
        const said: string[] = []
        const out = await runGraph({
          nodes: nodes(node('p#t')),
          concurrency: 1,
          signal: ac.signal,
          onError: (_n, line) => void said.push(line),
          execute: async () => {
            if (stopFirst) ac.abort()
            throw new Error('probe killed')
          },
        })
        expect([out.get('p#t')!.status, said]).toEqual(
          stopFirst ? ['aborted', []] : ['failed', ['[vx] internal error in p#t: probe killed\n']],
        )
      },
    )
  }
})

describe('a hit restored again before its dependants start', () => {
  const ran = async (thrown: Error) => {
    const order: string[] = []
    const out = await runGraph({
      nodes: nodes(node('a#clean'), node('b#build', ['a#clean']), node('c#test', ['b#build'])),
      concurrency: 2,
      restoreTier: new Set(['b#build']),
      onError: () => {},
      beforeRelease: () => Promise.reject(thrown),
      execute: async (n) => {
        order.push(n.id)
        if (n.id === 'a#clean') await Bun.sleep(20)
        return success(n)
      },
    })
    return { order, status: [...out.values()].map((o) => `${o.node.id} ${o.status}`).sort() }
  }

  it('runs when its entry is gone', async () => {
    const { order, status } = await ran(new RestoreDemoted('b#build'))
    expect(order.filter((id) => id !== 'a#clean')).toEqual(['b#build', 'b#build', 'c#test'])
    expect(status).toEqual(['a#clean success', 'b#build success', 'c#test success'])
  })

  it('fails when it cannot be restored, its dependants skipped', async () => {
    const { order, status } = await ran(new Error('EIO'))
    expect(order).not.toContain('c#test')
    expect(status).toEqual(['a#clean success', 'b#build failed', 'c#test skipped'])
  })
})

describe('runGraph: a task that waits for `clears` before it is ready', () => {
  it('holds no slot, starts by priority, and is skipped over what died meanwhile', async () => {
    const order: string[] = []
    const free: boolean[] = []
    let clear = (): void => {}
    let dead = false
    const out = await runGraph({
      nodes: nodes(
        {
          ...node('a#web'),
          config: { exec: { command: 'noop', persistent: { readyWhen: 'up' } } },
        },
        node('a#deploy', ['a#web']),
        node('b#build'),
        node('b#pack', ['b#build']),
      ),
      concurrency: 1,
      priorities: new Map([['a#web', 9]]),
      serverDied: (id) => dead && id === 'a#web',
      clears: (n, slotFree) => {
        if (n.id !== 'a#deploy') return undefined
        setTimeout(() => free.push(slotFree()), 5)
        return new Promise<void>((resolve) => (clear = resolve))
      },
      execute: async (n) => {
        order.push(n.id)
        if (n.id === 'b#build') {
          await Bun.sleep(20)
          dead = true
          clear()
        }
        return success(n)
      },
    })
    expect(order).toEqual(['a#web', 'b#build', 'b#pack'])
    expect(free).toEqual([false])
    expect(out.get('a#deploy')!.status).toBe('skipped')
  })
})
