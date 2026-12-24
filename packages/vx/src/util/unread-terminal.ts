// Terminal writes that never wait for the reader. A terminal nobody reads (a
// remote editor's closed tab, a stalled ssh link) takes ~64 KiB, then holds
// its writer inside write(2): the live region filled it in seconds, and the
// run stood still there, its timers and its stop signal with it. Here a
// refused write queues, and a slow reader is waited on as a pipe's is
// (`out-pace.ts`); one that takes nothing for `STALL_MS` holds nobody back.

import { REAL_STDOUT_WRITE } from './errors.js'
import { closeSync, constants, fstatSync, openSync, statSync, writeSync } from 'node:fs'

type Stream = NodeJS.WriteStream & { fd?: number }
type AnyWrite = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean

/**
 * How soon a refused write is tried again: a reader empties a terminal within
 * a millisecond, so waits begin short, and double up to `RETRY_MS`.
 */
const FIRST_RETRY_MS = 1
const RETRY_MS = 50
/** A terminal that took nothing this long has no reader. */
const STALL_MS = 5_000
/** What waits for a reader that left; past it the oldest goes, so a watch left alone keeps its size. */
const KEEP_BYTES = 8 * 1024 * 1024

/** The queue of each terminal, by its device: stdout and stderr on one keep their order. */
const queues = new Map<number, Queue>()
const byStream = new WeakMap<object, Queue>()

/** Whether `stream` holds a write its terminal refused: a redraw is left out. */
export const terminalFull = (stream: object): boolean => byStream.get(stream)?.full === true

/** Makes writes to `stream` return at once, where it is a terminal that can be opened again. */
export function neverBlock(stream: Stream): void {
  if (stream.isTTY !== true || byStream.has(stream) || REAL_STDOUT_WRITE in stream.write) return
  const fd = stream.fd
  if (fd === undefined) return
  let queue: Queue | undefined
  try {
    const device = fstatSync(fd).rdev
    queue = queues.get(device)
    if (queue === undefined) queues.set(device, (queue = new Queue(reopen(fd, device), fd)))
  } catch {
    // quiet: it cannot be opened again (another user's terminal): written as before
    return
  }
  queue.streams.push(stream)
  byStream.set(stream, queue)
  const to = queue
  stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined
    const taken = to.write(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
    const done = rest.find((r) => typeof r === 'function') as (() => void) | undefined
    if (done !== undefined) queueMicrotask(done)
    return taken
  }) as AnyWrite as Stream['write']
}

/** A stop came: vx ends without a reader that left, and gives a slow one a moment. */
let stopped = false
export function stopForNoReader(): void {
  stopped = true
}

/** Resolves once every queue is written, however long its reader stays away. */
export async function terminalsWritten(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.written()))
}

/** The terminal on a description of its own: O_NONBLOCK on the shared one would reach the shell and every task. */
function reopen(fd: number, device: number): number {
  // macOS's /dev/fd/N shares the description; its terminals are named by number.
  const at =
    process.platform === 'linux'
      ? `/proc/self/fd/${fd}`
      : `/dev/ttys${String(device & 0xffffff).padStart(3, '0')}`
  if (statSync(at).rdev !== device) throw new Error(`${at} is another terminal`)
  return openSync(at, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY)
}

class Queue {
  readonly streams: Stream[] = []
  private readonly waiting: Uint8Array[] = []
  private bytes = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  /** When the terminal first refused what heads the queue. */
  private since = 0
  private unread = false
  private retryMs = FIRST_RETRY_MS
  private dropped = false
  private readonly idle: (() => void)[] = []

  constructor(
    private readonly fd: number,
    shared: number,
  ) {
    process.once('exit', (code) => {
      const stop = stopped || code >= 128
      // Ended by a signal, with a line or two a reader is still taking.
      const until = performance.now() + 500
      while (stop && this.full && !this.unread && performance.now() < until) {
        this.pump()
        Bun.sleepSync(10)
      }
      closeSync(fd)
      if (stop || this.unread) return
      try {
        for (const c of this.waiting)
          for (let at = 0; at < c.length;) at += writeSync(shared, c, at)
      } catch {
        // quiet: the terminal went away with its reader
      }
    })
  }

  get full(): boolean {
    return this.waiting.length > 0
  }

  written(): Promise<void> {
    if (!this.full || stopped) return Promise.resolve()
    return new Promise((resolve) => this.idle.push(resolve))
  }

  /** False while the reader is behind; true for one that left, so nothing waits for it. */
  write(chunk: Uint8Array): boolean {
    if (chunk.length === 0) return !this.full
    this.waiting.push(chunk)
    this.bytes += chunk.length
    if (this.timer === null) this.pump()
    while (this.unread && this.bytes > KEEP_BYTES && this.waiting.length > 1) {
      this.bytes -= this.waiting.shift()!.length
      this.dropped = true
    }
    return !this.full || this.unread
  }

  private pump(): void {
    this.timer = null
    if (this.dropped) {
      this.dropped = false
      const note = Buffer.from('\r\n… older output left out: nothing read this terminal\r\n')
      this.waiting.unshift(note)
      this.bytes += note.length
    }
    while (this.waiting.length > 0) {
      const head = this.waiting[0]!
      let n: number
      try {
        n = writeSync(this.fd, head)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') return this.fail(err)
        return this.wait()
      }
      this.bytes -= n
      this.since = 0
      this.unread = false
      this.retryMs = FIRST_RETRY_MS
      if (n === head.length) this.waiting.shift()
      else this.waiting[0] = head.subarray(n)
    }
    this.released()
  }

  private wait(): void {
    const now = performance.now()
    if (this.since === 0) this.since = now
    if (!this.unread && now - this.since >= STALL_MS) {
      this.unread = true
      this.released()
    }
    // Holds the process open at its end, so the rest of the log reaches a reader that comes back.
    this.timer = setTimeout(() => this.pump(), this.retryMs)
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MS)
  }

  private released(): void {
    for (const s of this.streams) s.emit('drain')
    if (!this.full) for (const resolve of this.idle.splice(0)) resolve()
  }

  private fail(err: unknown): void {
    this.waiting.length = 0
    this.bytes = 0
    this.released()
    for (const s of this.streams) if (s.listenerCount('error') > 0) s.emit('error', err)
  }
}
