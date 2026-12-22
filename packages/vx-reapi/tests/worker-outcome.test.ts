// What a worker's answer becomes: how it ended, how long it ran, where, and
// what it was told of this machine.
import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test'
import * as grpc from '@grpc/grpc-js'
import { executorRig, type Rig } from './helpers/executor-run.js'

let rig: Rig
beforeAll(async () => {
  rig = await executorRig()
})
afterAll(() => rig.stop())
afterEach(() => rig.reset())

const stamp = (ms: number) => ({ seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 })

it('a worker that went away is asked again, and the task passes', async () => {
  let n = 0
  rig.fake.onExecute = () =>
    ++n === 1
      ? { response: { status: { code: grpc.status.UNAVAILABLE, message: 'worker lost' } } }
      : { response: { result: { exit_code: 0 } } }
  expect([(await rig.run()).exitCode, n]).toEqual([0, 2])
})

it('asked again, it waits for a worker no longer than the first time', async () => {
  let release!: () => void
  const forever = new Promise<void>((r) => (release = r))
  let n = 0
  rig.fake.onExecute = () =>
    ++n === 1
      ? {
          stages: ['EXECUTING'],
          response: { status: { code: grpc.status.UNAVAILABLE, message: 'worker lost' } },
        }
      : { stages: ['QUEUED'], hold: forever, response: { result: { exit_code: 0 } } }
  try {
    const settled = await Promise.race([
      rig.run({}, { queueTimeoutMs: 300 }).then(
        () => 'ran',
        (e: Error) => e.message,
      ),
      Bun.sleep(4000).then(() => 'unbounded'),
    ])
    expect(settled).toContain('no worker started the action within queueTimeoutMs (300ms)')
  } finally {
    release()
  }
})

it('a command that failed is not run again', async () => {
  const before = rig.count('Execute')
  rig.fake.onExecute = () => ({ response: { result: { exit_code: 3 } } })
  expect([(await rig.run()).exitCode, rig.count('Execute') - before]).toEqual([3, 1])
})

it('a command a signal ended exits 137, and says where', async () => {
  rig.fake.onExecute = () => ({
    response: { result: { exit_code: -1, execution_metadata: { worker: 'w1' } } },
  })
  let said = ''
  const res = await rig.run({ onStderr: (s: string) => (said += s) })
  expect([res.exitCode, said]).toEqual([
    137,
    '[vx] vx-reapi: a signal ended the command on w1, most often its memory limit\n',
  ])
})

it("a worker's own timeout ends the task as timed out, with what it printed", async () => {
  rig.fake.onExecute = () => ({
    stages: ['EXECUTING'],
    response: {
      status: { code: grpc.status.DEADLINE_EXCEEDED, message: 'too slow' },
      result: {
        exit_code: 143,
        stdout_raw: Buffer.from('half way\n'),
        execution_metadata: { worker: 'w1' },
      },
    },
  })
  let said = ''
  const res = await rig.run({ timeoutMs: 1000, onStdout: (s: string) => (said += s) })
  expect([res.timedOut, res.where, said]).toEqual([true, 'w1', 'half way\n'])
})

it('the time is what the command took, and the wait is apart', async () => {
  // Queued until released: the stage comes with the second message.
  const at = Date.now()
  rig.fake.onExecute = (_r, method) =>
    method === 'Execute'
      ? { stages: ['QUEUED'], hold: Bun.sleep(400), endEarly: true }
      : {
          stages: ['EXECUTING'],
          response: {
            result: {
              exit_code: 0,
              execution_metadata: {
                execution_start_timestamp: stamp(at),
                execution_completed_timestamp: stamp(at + 7),
              },
            },
          },
        }
  const res = await rig.run()
  expect(res.durationMs).toBe(7)
  expect(res.queuedMs).toBeGreaterThanOrEqual(390)
})

it('a run answered from its record says nothing ran, and how long it took when it did', async () => {
  rig.fake.onExecute = () => ({
    response: {
      result: {
        exit_code: 0,
        execution_metadata: {
          execution_start_timestamp: stamp(1000),
          execution_completed_timestamp: stamp(4000),
        },
      },
    },
  })
  const task = { cacheKey: 'k-replayed', remoteOnly: true }
  expect((await rig.run(task)).replayed).toBeUndefined()
  const before = rig.count('Execute')
  expect([(await rig.run(task)).replayed, rig.count('Execute')]).toEqual([{ ranMs: 3000 }, before])
})

it('CI, FORCE_COLOR and NO_COLOR reach the worker as they reach a task here', async () => {
  await rig.run({ env: { CI: 'true', NO_COLOR: '1', HOME: '/home/me' } })
  const action = rig.fake.calls.filter((c) => c.method === 'Execute').at(-1)!.request[
    'action_digest'
  ] as { hash: string }
  const command = Buffer.from(rig.fake.blobs.get(action.hash)!)
    .toString('latin1')
    .match(/[0-9a-f]{64}/)![0]
  // EnvironmentVariable { name = 1, value = 2 }: a length byte before each.
  const bytes = Buffer.from(rig.fake.blobs.get(command)!)
  const has = (name: string, value: string): boolean =>
    bytes.includes(
      Buffer.concat([Buffer.from(name), Buffer.from([0x12, value.length]), Buffer.from(value)]),
    )
  expect([has('CI', 'true'), has('NO_COLOR', '1'), bytes.includes('HOME')]).toEqual([
    true,
    true,
    false,
  ])
})
