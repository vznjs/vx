// `--affected=mian` with the VPN off: git waited two minutes for origin and
// vx said nothing, or waited for ever behind an origin that never answers.
import { expect, it } from 'bun:test'
import { waitForDead } from './helpers/alive.js'
import { onNotice } from '../src/util/index.js'
import { askOrigin, whileLocked } from '../src/workspace/origin-wait.js'

const sh = (script: string) =>
  Bun.spawn({ cmd: ['sh', '-c', script], stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })

it('says what it waits for, and gives up on an origin that says nothing', async () => {
  const said: string[] = []
  const back = onNotice((n) => said.push(n.text))
  try {
    const limits = { sayAfterMs: 20, silentMs: 300 }
    // The background sleep holds stderr, as git's transport helper does.
    expect(await askOrigin(sh('sleep 30 & sleep 30'), 'fetching mian from origin', limits)).toEqual(
      {
        err: 'fatal: origin said nothing for 0.3 s',
        exit: expect.any(Number),
      },
    )
    expect(said).toEqual(['fetching mian from origin…'])
  } finally {
    back()
  }
})

// git's transport helper outlived the git vx gave up on, waiting on origin.
it('leaves no program running that the silent command started', async () => {
  const proc = Bun.spawn({
    cmd: ['sh', '-c', '(sleep 31 & echo $! >&3; wait) & echo $! >&3; wait'],
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
  })
  await askOrigin(proc, 'x', { sayAfterMs: 60_000, silentMs: 500 })
  const pids = (await Bun.file(proc.stdio[3] as number).text()).trim().split('\n').map(Number)
  expect(pids).toHaveLength(2)
  for (const pid of pids) expect(await waitForDead(pid, 5_000)).toBe(true)
})

it('CONTROL: waits on while origin still answers, and says nothing of a quick one', async () => {
  const said: string[] = []
  const back = onNotice((n) => said.push(n.text))
  try {
    const slow = sh('for i in 1 2 3 4 5; do echo $i >&2; sleep 0.2; done; exit 3')
    expect(await askOrigin(slow, 'x', { sayAfterMs: 60_000, silentMs: 800 })).toEqual({
      err: '1\n2\n3\n4\n5\n',
      exit: 3,
    })
    expect(await askOrigin(sh('exit 0'), 'x')).toEqual({ err: '', exit: 0 })
    expect(said).toEqual([])
  } finally {
    back()
  }
})

it('fetches again while another git holds its lock, less and less often, and says so', async () => {
  const said: string[] = []
  const back = onNotice((n) => said.push(n.text))
  const tries = async (why: string, limits?: { sayAfterMs: number; stopAfterMs: number }) => {
    let n = 0
    const done = await whileLocked(
      async () => ++n > 3,
      () => why,
      limits,
    )
    return [done, n]
  }
  try {
    const now = { sayAfterMs: 0, stopAfterMs: 60_000 }
    for (const why of [
      "fatal: Unable to create '/r/.git/shallow.lock': File exists.",
      "error: cannot lock ref 'refs/remotes/origin/a': is at 1a but expected 2b",
      'fatal: shallow file has changed since we read it',
    ])
      expect(await tries(why, now)).toEqual([true, 4])
    expect(said[0]).toBe('waiting for another git that fetches into this clone…')
    expect(
      await tries("Unable to create 'x.lock': File exists.", { ...now, stopAfterMs: 0 }),
    ).toEqual([false, 1])
    // Nothing another git ends: 30 s of fetches gave the same refusal.
    for (const why of [
      "error: cannot lock ref 'refs/remotes/origin/a': Unable to create '/r/.git/a.lock': Permission denied",
      "error: cannot lock ref 'refs/remotes/origin/a/b': 'refs/remotes/origin/a' exists",
    ])
      expect(await tries(why)).toEqual([false, 1])
  } finally {
    back()
  }
})
