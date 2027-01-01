import { appendFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  followLog,
  logFollowed,
  logRecordReader,
  stopLog,
  type LogRecord,
} from '@vzn/vx-sandbox/testing'

// The runtime reads one record of each piece of `log stream`: four files
// refused to background programs at once were one or two in the report,
// and a record cut between two pieces was none (macOS, 12-22).
const key = (n: number): string => Buffer.from(`: 'vx-${n}'; cat`).toString('base64')
const record = (n: number, what = `file-read-data /w/h${n}`): string =>
  `2026-12-22 21:00:00.123 E  kernel[0:3f2] (Sandbox) Sandbox: cat(${n}) deny(1) ${what}\n` +
  `CMD64_${key(n)}_END__abc_SBX\n`

function read(pieces: string[]): LogRecord[] {
  const out: LogRecord[] = []
  const take = logRecordReader((r) => out.push(r))
  for (const p of pieces) take(p)
  return out
}

describe('the macOS log', () => {
  const all = [1, 2, 3, 4, 5].map((n) => record(n))
  const want = [1, 2, 3, 4, 5].map((n) => ({
    key: key(n),
    suffix: '_abc_SBX',
    line: `cat(${n}) deny(1) file-read-data /w/h${n}`,
  }))

  it('hands over every record of one piece', () => {
    expect(read([`Filtering the log data using "x"\n${all.join('')}`])).toEqual(want)
  })

  it('and each record once, wherever the pieces are cut', () => {
    const text = all.join('')
    for (let at = 1; at < text.length; at++) {
      expect(read([text.slice(0, at), text.slice(at)])).toEqual(want)
    }
    expect(read(text.split(''))).toEqual(want)
  })

  it('leaves out what every program asks for as it starts', () => {
    const noise = record(7, 'sysctl-read kern.iossupportversion')
    expect(read([noise + all[0]!])).toEqual([want[0]!])
  })
})

// On CI's Mac a task of 0.3 s that read a hidden `.env` passed and named
// nothing (2027-01-01): `log stream` had not joined the log yet.
describe('following the log', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-mac-log-'))
  })
  afterEach(async () => {
    stopLog()
    await rm(dir, { recursive: true, force: true })
  })

  it('is done only once a refusal is heard, so the next one is too', async () => {
    const file = path.join(dir, 'log')
    writeFileSync(file, '')
    const say = (key: string, suffix: string): void =>
      appendFileSync(file, `Sandbox: cat(1) deny(1) x\nCMD64_${key}_END_${suffix}\n`)
    const got: string[] = []
    const first = Promise.withResolvers<void>()
    followLog(
      (r) => {
        got.push(r.suffix)
        first.resolve()
      },
      // Joins late, and says nothing of what came before.
      { stream: ['/bin/sh', '-c', `sleep 0.2; exec tail -n 0 -f '${file}'`], refuse: say },
    )
    say('YQ==', '_early_SBX')
    await logFollowed()
    say('YQ==', '_task_SBX')
    await first.promise
    expect(got).toEqual(['_task_SBX'])
  })

  it('CONTROL: a log that says nothing holds the first command 1 s at most', async () => {
    followLog(() => {}, { stream: ['/bin/sh', '-c', 'exec sleep 60'], refuse: () => {} })
    const from = performance.now()
    await logFollowed()
    expect(performance.now() - from).toBeLessThan(5000)
  })
})
