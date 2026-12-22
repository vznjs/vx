// Terminal writes that never wait for the reader. A terminal nobody reads (a
// remote editor's closed tab, a stalled ssh link) takes ~64 KiB, then holds
// its writer inside write(2): the live region filled it in seconds, and the
// run stood still there, its timers and its stop signal with it. Here a
// refused write queues and `write` says `false`, as a pipe's does, so the
// logger's own pacing (`out-pace.ts`) holds the rest.

import { EventEmitter } from 'node:events'
import { closeSync, constants, openSync, writeSync } from 'node:fs'
import type { StatusStream } from './live-region.js'

/** How often a refused write is tried again. */
const RETRY_MS = 50

/** `stream` written without blocking, where it is a terminal that can be opened again; else itself. */
export function unblocked(stream: NodeJS.WriteStream): StatusStream {
  // One per stream: the live table and `vx watch`'s own lines keep their order.
  let own = opened.get(stream)
  if (own === undefined) opened.set(stream, (own = open(stream)))
  return own
}

const opened = new WeakMap<object, StatusStream>()

function open(stream: NodeJS.WriteStream): StatusStream {
  if (stream.isTTY !== true) return stream
  let fd: number
  try {
    // A description of its own: O_NONBLOCK on the shared one would reach the shell and every task.
    const at =
      process.platform === 'linux'
        ? `/proc/self/fd/${(stream as { fd?: number }).fd ?? 1}`
        : '/dev/tty'
    fd = openSync(at, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY)
  } catch {
    return stream
  }
  const queue: Uint8Array[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  const events = new EventEmitter()
  const fail = (err: unknown): void => {
    queue.length = 0
    events.emit('close')
    stream.emit('error', err)
  }
  const pump = (): void => {
    timer = null
    while (queue.length > 0) {
      const head = queue[0]!
      try {
        const n = writeSync(fd, head)
        if (n === head.length) queue.shift()
        else queue[0] = head.subarray(n)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') return fail(err)
        timer = setTimeout(pump, RETRY_MS)
        return
      }
    }
    events.emit('drain')
  }
  // Every task has ended by now: the rest of the log may wait for its reader,
  // unless a signal ended the run.
  process.once('exit', (code) => {
    closeSync(fd)
    if (code >= 128) return
    try {
      for (const chunk of queue) for (let at = 0; at < chunk.length;) at += writeSync(1, chunk, at)
    } catch {
      // The terminal went away with its reader.
    }
  })
  const own = {
    isTTY: true,
    get full() {
      return queue.length > 0
    },
    get columns() {
      return stream.columns
    },
    get rows() {
      return stream.rows
    },
    once: events.once.bind(events),
    off: events.off.bind(events),
    write(chunk: string | Uint8Array): boolean {
      queue.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      if (timer === null) pump()
      return queue.length === 0
    },
  }
  return own
}
