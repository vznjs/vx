// The estimator behind the plugin's `schedule` and `admit` hooks: what a task should
// reserve, from what its executions used. Pure over the history table the
// scheduler already reads; the pins here are the rounding, the headroom,
// the thresholds, the packing rule and the one rule that matters most — a
// declared reservation is never overridden.
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { Cache, type HistoryTable, type TaskHistory, type TaskNode } from '@vzn/vx'
import { admits, resourceEstimates, vxHistory, withDeclared } from '../src/index.js'

const MB = 1024 * 1024

const made: string[] = []
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

/** A local cache whose history read fails: closed, so the read throws. */
function noHistory(): Cache {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-history-'))
  made.push(dir)
  const cache = new Cache(path.join(dir, 'cache'))
  cache.close()
  return cache
}

function node(id: string, exec: TaskNode['config']['exec'] | null = { command: 'echo' }): TaskNode {
  const [projectName, taskName] = id.split('#') as [string, string]
  return {
    id,
    projectName,
    projectDir: '/ws/' + projectName,
    taskName,
    config: (exec === null ? {} : { exec }) as TaskNode['config'],
    deps: [],
    requested: false,
  }
}

function hist(extra: Partial<TaskHistory>): TaskHistory {
  return {
    runs: 3,
    p50DurationMs: 1000,
    p99DurationMs: 2000,
    successRate: 1,
    hitRate: 0,
    failureMode: 'stable',
    ...extra,
  }
}

function table(entries: Record<string, TaskHistory>): HistoryTable {
  return new Map(Object.entries(entries))
}

describe('resourceEstimates', () => {
  it('memory is the largest peak RSS times the headroom, rounded UP to 64 MB', () => {
    // 300 MB × 1.25 = 375 MB → 384 MB. Rounding up, never down: the
    // reservation is a floor under the OOM killer, and a step keeps a
    // jittery RSS from re-keying the packing every run.
    const nodes = new Map([['a#build', node('a#build')]])
    const est = resourceEstimates(nodes, table({ 'a#build': hist({ maxPeakRssBytes: 300 * MB }) }))
    expect(est.get('a#build')).toEqual({ memory: 384 })
  })

  it('the headroom is the caller’s', () => {
    const nodes = new Map([['a#build', node('a#build')]])
    const est = resourceEstimates(
      nodes,
      table({ 'a#build': hist({ maxPeakRssBytes: 300 * MB }) }),
      2,
    )
    expect(est.get('a#build')).toEqual({ memory: 640 })
  })

  it('cores are never learned, whatever parallelism the executions showed', () => {
    // The reading is a function of contention — the same builds read 1.0×
    // beside three others and 2.0× alone — and reserving the solo reading
    // packed 92 real builds two wide on four cores for a 21% longer run
    // (2026-09-15). A declared `cpus` still packs (withDeclared, admits).
    const nodes = new Map([
      ['two#build', node('two#build')],
      ['four#build', node('four#build')],
      ['big#build', node('big#build')],
    ])
    const est = resourceEstimates(
      nodes,
      table({
        'two#build': hist({ maxCpuParallelism: 1.6 }),
        'four#build': hist({ maxCpuParallelism: 3.7 }),
        'big#build': hist({ maxCpuParallelism: 3.7, maxPeakRssBytes: 500 * MB }),
      }),
    )
    expect(est.has('two#build')).toBe(false)
    expect(est.has('four#build')).toBe(false)
    expect(est.get('big#build')).toEqual({ memory: 640 })
  })

  it('a task with no execution in the window, or usage under a step, gets nothing', () => {
    // Nothing to pack: the task is admitted freely, exactly as with no
    // plugin. An entry with an empty estimate would still flip the
    // scheduler into its resource path for no reason.
    const nodes = new Map([
      ['cold#build', node('cold#build')],
      ['tiny#build', node('tiny#build')],
    ])
    const est = resourceEstimates(
      nodes,
      table({ 'tiny#build': hist({ maxPeakRssBytes: 20 * MB }) }),
    )
    expect(est.size).toBe(0)
  })
})

describe('admits — the packing rule the admit hook applies', () => {
  const budgets = { cpus: 4, memory: 1024 }
  const res = (entries: Record<string, { cpus?: number; memory?: number }>) =>
    new Map(Object.entries(entries))

  it('a task reserving nothing is admitted whatever runs', () => {
    expect(admits('free#build', ['a#build'], res({ 'a#build': { memory: 1024 } }), budgets)).toBe(
      true,
    )
  })

  it('a task within the budget needs the headroom left by what runs', () => {
    const r = res({
      'a#build': { memory: 640 },
      'b#build': { memory: 384 },
      'c#build': { memory: 385 },
    })
    expect(admits('b#build', ['a#build'], r, budgets)).toBe(true)
    expect(admits('c#build', ['a#build'], r, budgets)).toBe(false)
  })

  it('a task over the whole budget runs alone, from idle', () => {
    const r = res({ 'big#build': { memory: 4096 }, 'a#build': { memory: 64 } })
    expect(admits('big#build', [], r, budgets)).toBe(true)
    expect(admits('big#build', ['a#build'], r, budgets)).toBe(false)
  })

  it('cpus pack the same way against the worker count', () => {
    const r = res({ 'a#build': { cpus: 3 }, 'b#build': { cpus: 2 }, 'c#build': { cpus: 1 } })
    expect(admits('b#build', ['a#build'], r, budgets)).toBe(false)
    expect(admits('c#build', ['a#build'], r, budgets)).toBe(true)
  })

  // What the Nx guide's `parallelism: false` row promises: only a reservation
  // ABOVE the worker count waits for an idle machine (J-91).
  it('a cpus reservation at the worker count shares the machine; one above it runs alone', () => {
    const r = res({ 'at#build': { cpus: 4 }, 'over#build': { cpus: 5 } })
    expect(admits('at#build', ['unknown#build'], r, budgets)).toBe(true)
    expect(admits('over#build', ['unknown#build'], r, budgets)).toBe(false)
    expect(admits('over#build', [], r, budgets)).toBe(true)
  })

  it('a running task with no reservation holds nothing', () => {
    const r = res({ 'b#build': { memory: 1024 } })
    expect(admits('b#build', ['unknown#build'], r, budgets)).toBe(true)
  })
})

describe('withDeclared', () => {
  it('a declared reservation wins over a learned one, even a smaller one', () => {
    // The developer said 128; history says 2 GB. The declaration is the
    // contract, and the mismatch is theirs to see and fix.
    const merged = withDeclared(new Map([['a#build', { memory: 2048 }]]), {
      'a#build': { memory: 128 },
    })
    expect(merged.get('a#build')).toEqual({ memory: 128 })
  })

  // Cores are never learned, only declared: declaring a task's cores
  // dropped the memory its history learned, and it packed beside tasks
  // its peak did not fit with.
  it('a declared axis wins over the learned one; an axis it leaves out keeps it', () => {
    const merged = withDeclared(new Map([['a#build', { memory: 2048 }]]), {
      'a#build': { cpus: 2 },
      'b#build': { cpus: 1 },
    })
    expect(merged.get('a#build')).toEqual({ memory: 2048, cpus: 2 })
    expect(merged.get('b#build')).toEqual({ cpus: 1 })
    expect(admits('a#build', ['c#build'], merged, { cpus: 4, memory: 3000 })).toBe(true)
    const beside = new Map([...merged, ['c#build', { memory: 1024 }]])
    expect(admits('a#build', ['c#build'], beside, { cpus: 4, memory: 3000 })).toBe(false)
  })

  it('declared reservations reach tasks the history never saw', () => {
    const merged = withDeclared(new Map(), { 'cold#build': { cpus: 2 } })
    expect(merged.get('cold#build')).toEqual({ cpus: 2 })
  })
})

// Item 805's sweep: each row fails with one line of index.ts undone.
describe('the reservation rules the sweep found unheld', () => {
  it('a peak whose reservation is exactly one step reserves it', () => {
    // 51.2 MB × 1.25 = 64 MB exactly: one step, reserved, not dropped.
    const nodes = new Map([['a#build', node('a#build')]])
    const peak = (64 * MB) / 1.25
    const est = resourceEstimates(nodes, table({ 'a#build': hist({ maxPeakRssBytes: peak }) }))
    expect(est.get('a#build')).toEqual({ memory: 64 })
  })

  it('a task that reserves nothing on an axis runs beside one over that axis’s budget', () => {
    // The hog reserves 200 MB of a 100 MB budget and runs alone on memory;
    // a cores-only task costs memory nothing, so memory never holds it.
    const reservations = new Map([
      ['hog#t', { memory: 200 }],
      ['cpu#t', { cpus: 1 }],
    ])
    expect(admits('cpu#t', ['hog#t'], reservations, { cpus: 4, memory: 100 })).toBe(true)
  })

  it('declared reservations install the admit hook with learning off; nothing else does', () => {
    const declared = vxHistory({
      resources: false,
      reservations: { 'a#build': { memory: 100 } },
    })
    expect(typeof declared.admit).toBe('function')
    expect(vxHistory({ resources: false }).admit).toBeUndefined()
  })

  // Every config evaluation runs the factory (`vx info`, `vx show`, a plan):
  // the machine's memory, cgroup reads on Linux, is paid only by a run.
  it('the memory budget is read on the first admit, once; not by the factory', () => {
    const totalmem = spyOn(os, 'totalmem')
    try {
      const plugin = vxHistory()
      const declared = totalmem.mock.calls.length
      const admitCtx = { running: [{ id: 'b#build' }], concurrency: 4 }
      plugin.admit!(node('a#build') as never, admitCtx as never)
      plugin.admit!(node('a#build') as never, admitCtx as never)
      expect([declared, totalmem.mock.calls.length]).toEqual([0, 1])
    } finally {
      totalmem.mockRestore()
    }
  })

  // A NaN budget fits no reservation: every task that reserved memory
  // waited for an idle machine and the run went serial, unannounced.
  it('a `memory` that is no number above 0 packs against the default; one warning names it', async () => {
    const warned: string[] = []
    const ctx = {
      localCache: noHistory(),
      warn: (m: string) => warned.push(m),
    }
    for (const memory of [Number(undefined), 0, -1]) {
      warned.length = 0
      const plugin = vxHistory({
        memory,
        resources: { headroom: Number(undefined) },
        window: 2.5,
        reservations: { 'a#build': { memory: 64 }, 'b#build': { memory: 64 } },
      })
      const admitCtx = { running: [{ id: 'b#build' }], concurrency: 4 }
      expect(plugin.admit!(node('a#build') as never, admitCtx as never)).toBe(true)
      await plugin.schedule!(new Map([['a#build', node('a#build')]]), ctx as never)
      expect(warned[0]).toBe(
        `[vx] vx-history: ignores window 2.5 (using 20), memory ${memory} (using what this process may use), resources.headroom NaN (using 1.25) — each must be a finite number above 0`,
      )
    }
  })

  // A declared NaN held its task alone and summed into what runs, so every
  // reserving task beside it waited: the run went serial, unannounced.
  it('a declared reservation axis that is no number above 0 is not declared; one warning names it', async () => {
    const warned: string[] = []
    const ctx = {
      localCache: noHistory(),
      warn: (m: string) => warned.push(m),
    }
    const plugin = vxHistory({
      memory: 8192,
      reservations: {
        'a#build': { memory: Number(undefined) },
        'b#build': { memory: 512, cpus: -1 },
        'c#build': { memory: 0 },
        'd#build': { memory: 512, cpus: Number('x') },
        // A config typo, not a type: no crash, no reservation, but a word —
        // `vx history` showed each declared with nothing reserved.
        'e#build': null as never,
        'f#build': 2048 as never,
      },
    })
    const beside = (id: string, running: string) =>
      plugin.admit!(node(id) as never, { running: [{ id: running }], concurrency: 4 } as never)
    expect([
      beside('b#build', 'a#build'),
      beside('a#build', 'b#build'),
      beside('d#build', 'b#build'),
      beside('e#build', 'd#build'),
      beside('f#build', 'b#build'),
    ]).toEqual([true, true, true, true, true])
    await plugin.schedule!(new Map([['a#build', node('a#build')]]), ctx as never)
    expect(warned[0]).toBe(
      '[vx] vx-history: ignores reservations["a#build"].memory NaN (using what history learned), reservations["b#build"].cpus -1 (using what history learned), reservations["d#build"].cpus NaN (using what history learned), reservations["e#build"] null (using what history learned; must be { cpus?, memory? }), reservations["f#build"] 2048 (using what history learned; must be { cpus?, memory? }) — each must be a finite number above 0',
    )
  })

  it('a history read that fails costs the ordering, never the run: no weights, one warning', async () => {
    const plugin = vxHistory()
    const warned: string[] = []
    const ctx = {
      localCache: noHistory(),
      warn: (m: string) => warned.push(m),
    }
    const weights = await plugin.schedule!(new Map([['a#build', node('a#build')]]), ctx as never)
    expect(weights).toBeUndefined()
    expect(warned).toEqual([
      '[vx] vx-history: ordering falls back to the baseline: Cannot use a closed database',
    ])
  })
})
