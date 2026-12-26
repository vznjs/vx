import { closeSync, fstatSync, writeSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { heldPipe } from '../src/exec/pipes.js'
import { readOff } from '../src/exec/read-off.js'
import { runCommand } from '../src/exec/runner.js'

const linux = process.platform === 'linux'

describe("a task's output is read off the scheduler thread", () => {
  let cwd: string
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'vx-read-off-'))
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  // Bun's pipe reader takes ~256 KiB a stream: on the scheduler's thread a
  // cold run's 19,000 streams drove full GCs that paused it.
  it.skipIf(!linux)(
    'runCommand opens no pipe reader on this thread, and streams live',
    async () => {
      const real = Bun.file
      let here = 0
      ;(Bun as { file: typeof Bun.file }).file = ((...a: Parameters<typeof Bun.file>) => {
        if (typeof a[0] === 'number') here++
        return real(...a)
      }) as typeof Bun.file
      const seen: string[] = []
      let firstAt = 0
      try {
        const r = await runCommand({
          command: 'echo one; sleep 0.4; echo two >&2',
          cwd,
          env: { PATH: process.env['PATH'] ?? '' },
          onStdout: (c) => {
            firstAt ||= performance.now()
            seen.push(c)
          },
        })
        const end = performance.now()
        expect([r.exitCode, r.stdout, r.stderr, here]).toEqual([0, 'one\n', 'two\n', 0])
        // Live: the first line arrived while the command slept.
        expect(end - firstAt).toBeGreaterThan(200)
      } finally {
        ;(Bun as { file: typeof Bun.file }).file = real
      }
      expect(seen.join('')).toBe('one\n')
    },
  )

  // Four messages a task, each waking the thread: 3 % of a cold run's main thread.
  it.skipIf(!linux)("a task's two streams are handed over in one message", async () => {
    // The thread runs already.
    const [r0, w0] = heldPipe()!
    closeSync(w0!)
    await new Response(readOff(r0!)).text()
    const pipes = [heldPipe()!, heldPipe()!]
    const posts = spyOn(Worker.prototype, 'postMessage')
    try {
      const texts = pipes.map(([r]) => new Response(readOff(r!)).text())
      await Promise.resolve()
      await Bun.sleep(0)
      expect(posts).toHaveBeenCalledTimes(1)
      pipes.forEach(([, w], i) => {
        writeSync(w!, `out ${i}`)
        closeSync(w!)
      })
      expect(await Promise.all(texts)).toEqual(['out 0', 'out 1'])
    } finally {
      posts.mockRestore()
    }
  })

  // A read end closed before the thread's first pull is reused by the next
  // pipe and read as this one: a cancel settles only once the thread let go.
  it.skipIf(!linux)('a cancel settles once the thread closed the descriptor', async () => {
    const [r, w] = heldPipe()!
    const reader = readOff(r!).getReader()
    await reader.cancel()
    expect(() => fstatSync(r!)).toThrow(/EBADF|bad file/i)
    fstatSync(w!)
    // An ended stream closes its descriptor too.
    const [r2, w2] = heldPipe()!
    const s = readOff(r2!)
    writeSync(w2!, 'x')
    closeSync(w2!)
    expect(await new Response(s).text()).toBe('x')
    expect(() => fstatSync(r2!)).toThrow(/EBADF|bad file/i)
    closeSync(w!)
  })

  // Out of descriptors, the thread's close of a number already gone threw
  // EBADF before it said the stream ended: the task's output never ended and
  // the run hung on it.
  it.skipIf(!linux)('a stream ends though its descriptor was closed under it', async () => {
    const [r, w] = heldPipe()!
    const reader = readOff(r!).getReader()
    writeSync(w!, 'x')
    expect((await reader.read()).done).toBe(false)
    closeSync(r!)
    closeSync(w!)
    const end = await Promise.race([reader.read(), Bun.sleep(2000).then(() => 'hung')])
    expect(end).toEqual({ done: true, value: undefined })
  })

  // Out of descriptors, Bun's dup of a read end threw on the thread and ended
  // it: every task's output stopped, and the run hung ("can never settle").
  it.skipIf(!linux)(
    'a full descriptor table fails that stream, not the others',
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-read-off-emfile-'))
      const src = path.join(import.meta.dir, '../src/exec')
      await Bun.write(
        path.join(dir, 'probe.ts'),
        `import { closeSync, openSync, writeSync } from 'node:fs'
import { heldPipe } from ${JSON.stringify(`${src}/pipes.ts`)}
import { readOff } from ${JSON.stringify(`${src}/read-off.ts`)}
const race = (p) => Promise.race([p, Bun.sleep(2000).then(() => 'hung')])
const [r0, w0] = heldPipe()
const first = readOff(r0).getReader()
writeSync(w0, 'a')
await first.read()
const [r, w] = heldPipe()
const held = []
try { for (;;) held.push(openSync('/dev/null', 'r')) } catch {}
const second = await race(readOff(r).getReader().read().then(() => 'read', (e) => e.code ?? e.message))
for (const fd of held) closeSync(fd)
closeSync(w0)
closeSync(w)
console.log(JSON.stringify([second, await race(first.read())]))
process.exit(0)
`,
      )
      try {
        const p = Bun.spawnSync({
          cmd: [
            'sh',
            '-c',
            'ulimit -n 64 && exec "$0" "$@"',
            process.execPath,
            path.join(dir, 'probe.ts'),
          ],
          stdout: 'pipe',
          stderr: 'pipe',
        })
        expect(JSON.parse(p.stdout.toString())).toEqual(['EMFILE', { done: true }])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    15_000,
  )

  // The reader failing while the task still ran rejected a promise nothing
  // awaited yet: "vx: unhandled rejection" printed beside the task's error.
  it.skipIf(!linux)(
    "a reader failing before the exit is the task's error alone",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-read-off-early-'))
      await Bun.write(
        path.join(dir, 'probe.ts'),
        `import { closeSync, openSync } from 'node:fs'
import { runCommand } from ${JSON.stringify(path.join(import.meta.dir, '../src/exec/runner.ts'))}
const unhandled = []
process.on('unhandledRejection', (e) => unhandled.push(String(e?.message ?? e)))
// IFS, a name sh sets itself, spawns it fresh: a spare's refill races the fill.
const env = { PATH: process.env.PATH ?? '', IFS: ' ' }
await runCommand({ command: 'true', cwd: '/', env })
await Bun.sleep(100)
const held = []
const live = new Set()
let result
try {
  await runCommand({
    command: 'sleep 0.8',
    liveChildren: live,
    cwd: '/',
    env,
    // Full before the thread's dup of the read end, free again before the exit.
    onSpawn: () => {
      try { for (;;) held.push(openSync('/dev/null', 'r')) } catch {}
      setTimeout(() => { for (const fd of held.splice(0)) closeSync(fd) }, 400)
    },
  })
  result = 'ran'
} catch (e) {
  result = e?.code ?? e?.message
}
await Bun.sleep(50)
console.log(JSON.stringify([result, unhandled, live.size]))
process.exit(0)
`,
      )
      try {
        const p = Bun.spawnSync({
          cmd: [
            'sh',
            '-c',
            'ulimit -n 64 && exec "$0" "$@"',
            process.execPath,
            path.join(dir, 'probe.ts'),
          ],
          stdout: 'pipe',
          stderr: 'pipe',
        })
        // Its cleanup ran before the throw: the task is no longer a live child.
        expect(JSON.parse(p.stdout.toString())).toEqual(['EMFILE', [], 0])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    15_000,
  )

  // Unpaced, the thread drained a pipe as fast as the task wrote it and held
  // every chunk the logger had not taken yet: 1.5 GB for a 3 GB stdout.
  it.skipIf(!linux)('a stream nobody reads stalls the writer', async () => {
    const [r, w] = heldPipe()!
    const mib = 64
    const child = Bun.spawn(['head', '-c', String(mib * 1024 * 1024), '/dev/zero'], {
      stdout: w!,
      stderr: 'ignore',
    })
    closeSync(w!)
    const s = readOff(r!)
    await Bun.sleep(1500)
    // Before: the thread had taken all 64 MiB and the writer was gone.
    expect(child.exitCode).toBeNull()
    let n = 0
    for await (const c of s) n += c.byteLength
    expect([n, await child.exited]).toEqual([mib * 1024 * 1024, 0])
  })
})
