// The connections executions run on, and what a proxy between does to them.
import { afterAll, beforeAll, beforeEach, expect, it } from 'bun:test'
import * as grpc from '@grpc/grpc-js'
import { ReapiClient } from '../src/wire.js'
import { type FakeReapi, startFakeReapi } from './helpers/fake-reapi.js'

let fake: FakeReapi
beforeAll(async () => {
  fake = await startFakeReapi({ server: { 'grpc.max_concurrent_streams': 100 } })
})
afterAll(() => fake.stop())
beforeEach(() => {
  fake.onExecute = () => ({ response: { result: { exit_code: 0 } } })
})
const digest = (c: ReapiClient, s: string) => c.digestOf(new TextEncoder().encode(s))

// grpc-js queues a call past the server's bound without a word: with 100
// actions running, every cache read waited for one of them to end.
it('100 running actions leave room for the 101st and for a cache read', async () => {
  let release!: () => void
  const hold = new Promise<void>((r) => (release = r))
  fake.onExecute = () => ({ stages: ['EXECUTING'], hold, response: { result: { exit_code: 0 } } })
  const c = new ReapiClient({ endpoint: fake.endpoint })
  let started = 0
  let all!: () => void
  const running = new Promise<void>((r) => (all = r))
  try {
    const ops = Array.from({ length: 101 }, (_, i) =>
      c.execute(digest(c, `a${i}`), { onStage: () => void (++started === 101 && all()) }),
    )
    const read = c.findMissingBlobs([digest(c, 'x')]).then(() => 'read')
    const late = Bun.sleep(10_000).then(() => `${started} started`)
    expect(await Promise.race([Promise.all([running, read]).then(() => 'all'), late])).toBe('all')
    release()
    expect((await Promise.all(ops)).every((o) => o.done)).toBe(true)
  } finally {
    release()
    c.close()
  }
}, 30_000)

// HAProxy ends a quiet stream with CANCELLED. The operation lives on.
it('a stream a proxy cancelled re-attaches, and the action is not cancelled', async () => {
  fake.onExecute = (_r, method) =>
    method === 'Execute'
      ? { stages: ['EXECUTING'], error: { code: grpc.status.CANCELLED, details: 'cut' } }
      : { response: { result: { exit_code: 0 } } }
  const mark = fake.calls.length
  const c = new ReapiClient({ endpoint: fake.endpoint })
  try {
    expect((await c.execute(digest(c, 'cut'))).done).toBe(true)
  } finally {
    c.close()
  }
  expect(fake.calls.slice(mark).map((x) => x.method)).toEqual(['Execute', 'WaitExecution'])
})
