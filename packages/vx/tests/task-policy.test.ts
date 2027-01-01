import { describe, expect, it } from 'bun:test'
import type { TaskConfig } from '../src/config.js'
import type { CacheLayer } from '../src/cache/index.js'
import type { TaskNode, TaskOutcome } from '../src/graph/index.js'
import type { ExecuteArgs, RunContext } from '../src/orchestrator/execute-task.js'
import { withSaveFacts } from '../src/orchestrator/miss-save.js'
import { inputStabilityOf, taskPolicy } from '../src/orchestrator/task-policy.js'

type ArgsOver = Partial<Omit<ExecuteArgs, 'run'>> & { run?: Partial<RunContext> }

const cached: TaskConfig = {
  exec: { command: 'build' },
  cache: true,
  inputs: { files: ['src/**'] },
  outputs: { files: ['dist/**'] },
}

function node(config: TaskConfig = cached, id = 'p#build'): TaskNode {
  return {
    id,
    projectName: id.split('#')[0]!,
    projectDir: '/ws/p',
    taskName: id.split('#')[1]!,
    config,
    deps: [],
    requested: true,
  } as TaskNode
}

function args(over: ArgsOver = {}, n = node()): ExecuteArgs {
  return {
    node: n,
    upstream: [],
    log: {} as ExecuteArgs['log'],
    executor: {} as ExecuteArgs['executor'],
    nestedProjectDirs: [],
    ...over,
    run: {
      workspaceRoot: '/ws',
      cache: { hasRemote: false } as unknown as CacheLayer,
      runStartHrTimeNs: 0n,
      runStartedAtMs: Date.now(),
      keyedProjects: () => new Set(),
      ...over.run,
    },
  }
}

const KEYLESS: TaskConfig = {
  exec: { command: 'build' },
  cache: true,
  outputs: { files: ['dist/**'] },
}

const ALL_ON = { localRead: true, localWrite: true, remoteRead: true, remoteWrite: true }

describe('taskPolicy: what a cached task may read, write and plan to save', () => {
  it('a cached task reads, writes and plans a save', () => {
    const p = taskPolicy(args())
    expect([p.read, p.write, p.save]).toEqual([true, true, true])
  })

  it('a task with no cache block neither reads, writes nor saves', () => {
    const p = taskPolicy(args({}, node({ exec: { command: 'x' } })))
    expect([p.cacheable, p.read, p.write, p.save]).toEqual([false, false, false, false])
  })

  it('--no-cache turns every axis off: no read, no write, no save', () => {
    const off = { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false }
    const p = taskPolicy(args({ run: { cachePolicy: off } }))
    expect([p.read, p.write, p.save]).toEqual([false, false, false])
  })

  it('--force reads nothing but still writes and saves', () => {
    const force = { ...ALL_ON, localRead: false, remoteRead: false }
    const p = taskPolicy(args({ run: { cachePolicy: force } }))
    expect([p.read, p.write, p.save]).toEqual([false, true, true])
  })

  it('remote-only touches no local cache', () => {
    const p = taskPolicy(args({ remoteOnly: true }))
    expect([p.remoteOnly, p.read, p.write, p.save]).toEqual([true, false, false, false])
  })

  it('a tainted upstream, a no-op below it, or a keyless key withholds the save but not the clean', () => {
    for (const over of [{ taintedUpstream: true }, { belowNoop: true }]) {
      const p = taskPolicy(args(over))
      expect([p.write, p.save]).toEqual([true, false])
    }
    const keyless = taskPolicy(args({}, node(KEYLESS)))
    expect([keyless.keylessBy, keyless.read, keyless.write, keyless.save]).toEqual([
      'p#build',
      false,
      true,
      false,
    ])
  })

  it('a folded upstream that is keyless or unkeyed withholds the save', () => {
    const up = (u: Partial<TaskOutcome>): TaskOutcome =>
      ({
        node: node(cached, 'q#build'),
        status: 'success',
        exitCode: 0,
        hash: 'h',
        ...u,
      }) as TaskOutcome
    const n = { ...node(), deps: ['q#build'] }
    const viaKeyless = taskPolicy(args({ upstream: [up({ cache: { keylessBy: 'r#gen' } })] }, n))
    expect([viaKeyless.keylessBy, viaKeyless.save]).toEqual(['r#gen', false])
    const unkeyed = up({ cache: { unkeyed: true } })
    const viaUnkeyed = taskPolicy(args({ upstream: [unkeyed] }, n))
    expect([viaUnkeyed.unkeyedUpstream, viaUnkeyed.read, viaUnkeyed.save]).toEqual([
      unkeyed,
      true,
      false,
    ])
  })

  it('an upstream read only by content (`tasks: []`) does not withhold the save', () => {
    const unkeyed = {
      node: node(cached, 'q#build'),
      status: 'success',
      exitCode: 0,
      hash: 'h',
      durationMs: 0,
      cache: { unkeyed: true },
    } as TaskOutcome
    const n = {
      ...node({ ...cached, inputs: { files: ['src/**'], tasks: [] } }),
      deps: ['q#build'],
    }
    const p = taskPolicy(args({ upstream: [unkeyed] }, n))
    expect([p.unkeyedUpstream, p.save]).toEqual([undefined, true])
  })

  it('deferral, shared outputs and clean: false', () => {
    expect(taskPolicy(args({ download: 'deferred' })).deferred).toBe(true)
    const keep = taskPolicy(args({ run: { cleanOutputs: false } }))
    expect(keep.keepOutputs).toBe(true)
    // The task's own `outputs.clean` beats the workspace's.
    const own = node({ ...cached, outputs: { files: ['dist/**'], clean: true } })
    expect(taskPolicy(args({ run: { cleanOutputs: false } }, own)).keepOutputs).toBe(false)
    // What a kept output is remembered by is for a task that has it alone.
    const shared = taskPolicy(
      args({ run: { cleanOutputs: false } }, { ...node(), sharesOutputs: 'after' }),
    )
    expect([keep.remembers, shared.remembers]).toEqual([true, false])
  })

  it('retries: the task beats the run, an explicit 0 included; a known flake may get one', () => {
    expect(taskPolicy(args({ run: { retries: 2 } })).maxAttempts).toBe(3)
    const zero = node({ ...cached, exec: { command: 'b', retries: 0 } })
    const p = taskPolicy(args({ run: { retries: 2 } }, zero))
    expect([p.maxAttempts, p.retriesSet, p.retryCanFollow]).toEqual([1, true, false])
    const flaky = taskPolicy(args({ run: { knownFlaky: () => true } }))
    expect([flaky.maxAttempts, flaky.retriesSet, flaky.retryCanFollow]).toEqual([1, false, true])
    expect(taskPolicy(args()).retryCanFollow).toBe(false)
  })

  it('timeout: exec.timeout beats the run', () => {
    expect(taskPolicy(args({ run: { timeout: 5000 } })).timeout).toBe(5000)
    const own = node({ ...cached, exec: { command: 'b', timeout: '1s' } })
    expect(taskPolicy(args({ run: { timeout: 5000 } }, own)).timeout).toBe(1000)
  })

  it("an executor's own record: unsaved when no save is planned or the remote write is off", () => {
    expect(taskPolicy(args()).unsaved).toBe(false)
    expect(taskPolicy(args({ taintedUpstream: true })).unsaved).toBe(true)
    const remote = { hasRemote: true } as unknown as CacheLayer
    const noRemoteWrite = { ...ALL_ON, remoteWrite: false }
    expect(taskPolicy(args({ run: { cache: remote, cachePolicy: noRemoteWrite } })).unsaved).toBe(
      true,
    )
    // Without a remote layer the remote axes say nothing about the record.
    expect(taskPolicy(args({ run: { cachePolicy: noRemoteWrite } })).unsaved).toBe(false)
  })

  it('refresh: no read axis, or the remote read off with a remote', () => {
    expect(taskPolicy(args()).refresh).toBe(false)
    const force = { ...ALL_ON, localRead: false, remoteRead: false }
    expect(taskPolicy(args({ run: { cachePolicy: force } })).refresh).toBe(true)
    const remote = { hasRemote: true } as unknown as CacheLayer
    const noRemoteRead = { ...ALL_ON, remoteRead: false }
    expect(taskPolicy(args({ run: { cache: remote, cachePolicy: noRemoteRead } })).refresh).toBe(
      true,
    )
    expect(taskPolicy(args({ run: { cachePolicy: noRemoteRead } })).refresh).toBe(false)
  })

  it('forward args reach only a requested task', () => {
    expect(taskPolicy(args({ run: { forwardArgs: ['--x'] } })).forwardArgs).toEqual(['--x'])
    const dep = { ...node(), requested: false }
    expect(taskPolicy(args({ run: { forwardArgs: ['--x'] } }, dep)).forwardArgs).toEqual([])
  })
})

describe('inputStabilityOf: the run, then the task, then the workspace', () => {
  it('defaults to immutable and error, and to warn in watch or with no inputs', () => {
    const files = { files: [] }
    expect(inputStabilityOf(files, {})).toEqual({ strategy: 'immutable', severity: 'error' })
    expect(inputStabilityOf(files, { watch: true }).severity).toBe('warn')
    expect(inputStabilityOf(undefined, {}).severity).toBe('warn')
  })

  it('each field from the highest layer that sets it', () => {
    const layers = {
      run: { severity: 'error' as const },
      workspace: { strategy: 'unchecked' as const, severity: 'warn' as const },
    }
    expect(
      inputStabilityOf(
        { files: [], stability: { strategy: 'mutable' } },
        { inputStability: layers },
      ),
    ).toEqual({
      strategy: 'mutable',
      severity: 'error',
    })
    expect(inputStabilityOf({ files: [] }, { inputStability: layers })).toEqual({
      strategy: 'unchecked',
      severity: 'error',
    })
  })
})

describe('groups below a task', () => {
  const task = (over: Partial<TaskOutcome> = {}, id = 'p#gen'): TaskOutcome =>
    ({
      node: node(cached, id),
      exitCode: 0,
      durationMs: 0,
      status: 'success',
      hash: 'h',
      ...over,
    }) as TaskOutcome
  /** `n` groups on top of each other over `under`, counting the looks into them. */
  const groups = (n: number, under: TaskOutcome): { top: TaskOutcome; looks: () => number } => {
    let looks = 0
    let top = under
    for (let i = 0; i < n; i++) {
      const members = [top]
      top = task({}, `p#g${i}`)
      Object.defineProperty(top, 'groupUpstream', {
        get: () => (looks++, members),
        enumerable: true,
      })
    }
    return { top, looks: () => looks }
  }
  const policyOver = (top: TaskOutcome) => {
    const n = node({ ...cached, dependsOn: [top.node.id] } as TaskConfig)
    return taskPolicy(args({ upstream: [top] }, { ...n, deps: [top.node.id] }))
  }

  // Each build walked every group below it: packages times packages.
  it('are looked through once a run, not once per task on them', () => {
    const { top, looks } = groups(1_000, task())
    // Most callers ask of the outputs: those look at no task below.
    expect(policyOver(top).outputs).toEqual(['dist/**'])
    expect(looks()).toBe(0)
    expect(policyOver(top).save).toBe(true)
    const first = looks()
    expect(first).toBeGreaterThan(0)
    for (let i = 0; i < 100; i++) expect(policyOver(top).save).toBe(true)
    expect(looks() - first).toBeLessThan(1_000)
  })

  it('are looked through anew after a save below them failed late', () => {
    const gen = task()
    const { top } = groups(3, gen)
    expect(policyOver(top).unkeyedUpstream).toBeUndefined()
    withSaveFacts(gen, { unkeyed: true })
    expect(policyOver(top).unkeyedUpstream?.node.id).toBe('p#gen')
  })
})
