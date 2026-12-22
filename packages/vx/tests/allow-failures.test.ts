// `exec.allowFailures`: a task whose exit code its list allows still fails
// (marked `allowed`, never cached, its dependants skipped), but the run's
// verdict and `--fail-fast` do not count it. `allowFailures: false` on the
// run turns every list off.

import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'bun:test'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { type Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { allowsExit, markAllowed } from '../src/orchestrator/allowed-failure.js'
import { validateProjectConfig } from '../src/workspace/config-schema.js'
import type { TaskNode, TaskOutcome } from '../src/graph/index.js'

const silent: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('allowsExit', () => {
  it("'*' allows any code, a code only itself, '!code' leaves one out", () => {
    expect(allowsExit(['*'], 1)).toBe(true)
    expect(allowsExit(['*'], 137)).toBe(true)
    expect(allowsExit(['2', '4'], 4)).toBe(true)
    expect(allowsExit(['2', '4'], 3)).toBe(false)
    expect(allowsExit(['*', '!1'], 1)).toBe(false)
    expect(allowsExit(['*', '!1'], 2)).toBe(true)
    expect(allowsExit([], 1)).toBe(false)
  })
})

describe('markAllowed', () => {
  const node = (allowFailures?: readonly string[]): TaskNode =>
    ({
      id: 'a#t',
      config: { exec: { command: 'x', ...(allowFailures ? { allowFailures } : {}) } },
    }) as unknown as TaskNode
  const failed = (n: TaskNode, extra: object = {}): TaskOutcome =>
    ({ node: n, status: 'failed', exitCode: 3, durationMs: 1, ...extra }) as TaskOutcome

  it('marks a failure on an allowed code', () => {
    expect(markAllowed(failed(node(['3']))).allowed).toBe(true)
  })
  it('leaves a code the list does not allow, and a task with no list', () => {
    expect(markAllowed(failed(node(['2']))).allowed).toBeUndefined()
    expect(markAllowed(failed(node())).allowed).toBeUndefined()
  })
  it('never marks a timeout or a failure vx made', () => {
    for (const extra of [
      { timedOut: true },
      { notReady: 'exited' },
      { inputMoved: 'a' },
      { outputsMissing: ['dist'] },
      { sandboxFailed: true },
      { executorFailed: true },
      { restoreFailed: true },
      { fetchFailed: true },
      { sandbox: { violations: 1 } },
    ])
      expect(markAllowed(failed(node(['*']), extra)).allowed).toBeUndefined()
  })
  it('never marks a pass', () => {
    const o = { node: node(['*']), status: 'success', exitCode: 0, durationMs: 1 } as TaskOutcome
    expect(markAllowed(o).allowed).toBeUndefined()
  })
})

describe('exec.allowFailures in vx lock', () => {
  const refusal = (allowFailures: unknown, extra: object = {}): string | undefined => {
    try {
      validateProjectConfig(
        { tasks: { t: { exec: { command: 'x', allowFailures, ...extra } } } } as never,
        'vx.config.ts',
      )
      return undefined
    } catch (err) {
      return (err as Error).message
    }
  }
  it('takes codes, * and ! exclusions', () => {
    expect(refusal(['*'])).toBeUndefined()
    expect(refusal(['2', '255'])).toBeUndefined()
    expect(refusal(['*', '!1'])).toBeUndefined()
  })
  it('refuses what is no exit code', () => {
    expect(refusal('*')).toContain('must be an array of exit codes')
    expect(refusal([2])).toContain('must be an array of exit codes')
    expect(refusal(['0'])).toContain('must be an array of exit codes')
    expect(refusal(['256'])).toContain('256 is no exit code, which runs 1 to 255')
    expect(refusal(['!*'])).toContain(": '!*' leaves out every code; drop the list")
  })
  it('refuses a list that only leaves codes out, naming the * it needs', () => {
    expect(refusal(['!1'])).toContain(
      " only leaves codes out, so it allows nothing: add '*' to allow the rest (['*', '!1'])",
    )
  })
  it('refuses it on a persistent task', () => {
    expect(refusal(['*'], { persistent: {} })).toContain('not allowed on a persistent task')
  })
})

describe('a run with an allowed failure', () => {
  const workspace = async (allow: string): Promise<string> => {
    const dir = await makeWorkspace({ prefix: 'vx-allow-failures-' })
    await addProject(
      dir,
      'app',
      `export default { tasks: {
        deploy: { exec: { command: 'exit 3', allowFailures: ${allow} } },
        slow: { exec: { command: 'sleep 1' } },
        after: { dependsOn: ['deploy'], exec: { command: 'true' } },
        ship: { dependsOn: ['deploy'] },
        'ship.then': { dependsOn: ['ship'], exec: { command: 'true' } },
      } }`,
    )
    gitInitCommit(dir, 'init')
    return dir
  }
  const runIn = (dir: string, tasks: string[], more: object = {}) =>
    run({ cwd: dir, tasks, concurrency: 2, log: silent, handleSignals: false, ...more })
  const statusOf = (r: Awaited<ReturnType<typeof run>>) =>
    Object.fromEntries(r.outcomes.map((o) => [o.node.id, [o.status, o.allowed ?? false]]))

  it('passes, the task still failed and marked allowed', async () => {
    root = await workspace(`['*']`)
    const r = await runIn(root, ['app#deploy', 'app#slow'])
    expect(r.ok).toBe(true)
    expect(statusOf(r)).toEqual({ 'app#deploy': ['failed', true], 'app#slow': ['success', false] })
  }, 60_000)

  it('CONTROL: fails on a code the list leaves out', async () => {
    root = await workspace(`['*', '!3']`)
    const r = await runIn(root, ['app#deploy'])
    expect(r.ok).toBe(false)
    expect(statusOf(r)['app#deploy']).toEqual(['failed', false])
  }, 60_000)

  it('fails with allowFailures: false on the run', async () => {
    root = await workspace(`['*']`)
    const r = await runIn(root, ['app#deploy'], { allowFailures: false })
    expect(r.ok).toBe(false)
    expect(statusOf(r)['app#deploy']).toEqual(['failed', false])
  }, 60_000)

  it('fails when a dependant in the run is skipped behind it', async () => {
    root = await workspace(`['*']`)
    const r = await runIn(root, ['app#after'])
    expect(r.ok).toBe(false)
    expect(statusOf(r)).toEqual({ 'app#deploy': ['failed', true], 'app#after': ['skipped', false] })
  }, 60_000)

  it('passes when only a group is skipped behind it', async () => {
    // `vx run e2e` over an allowed `e2e.*` task: the group runs nothing.
    root = await workspace(`['*']`)
    const r = await runIn(root, ['app#ship'])
    expect(r.ok).toBe(true)
    expect(statusOf(r)).toEqual({ 'app#deploy': ['failed', true], 'app#ship': ['skipped', false] })
  }, 60_000)

  it('CONTROL: fails when a task behind that group is skipped', async () => {
    root = await workspace(`['*']`)
    const r = await runIn(root, ['app#ship.then'])
    expect(r.ok).toBe(false)
    expect(statusOf(r)['app#ship.then']).toEqual(['skipped', false])
  }, 60_000)

  it('does not trip --fail-fast: the sibling finishes', async () => {
    root = await workspace(`['*']`)
    const r = await runIn(root, ['app#deploy', 'app#slow'], { failFast: true })
    expect(r.ok).toBe(true)
    expect(statusOf(r)['app#slow']).toEqual(['success', false])
  }, 60_000)
})
