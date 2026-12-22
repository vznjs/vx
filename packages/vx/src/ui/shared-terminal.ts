// While a live region is up, every other write to the terminal goes through
// its owner: a plugin's `console.log` or a line `ui.say` writes landed on the
// region's last row, and the next redraw erased it and came one row short.

export type TerminalStream = NodeJS.WriteStream
type Write = TerminalStream['write']

/** Told of another writer's chunk; `put` writes it as it came, `endsLine` says it ends a row. */
export type TakeWrite = (put: () => void, endsLine: boolean) => void

/** The region that owns the terminal; the last one created wins. */
let owner: TakeWrite | undefined
/** The streams' own writes, once taken. */
const real = new Map<unknown, Write>()

/** `stream`'s write past the region's owner: the owner's own output. */
export function rawWrite(
  stream: { write(chunk: string | Uint8Array): unknown },
  chunk: string | Uint8Array,
): unknown {
  const own = real.get(stream)
  return own === undefined ? stream.write(chunk) : own.call(stream as TerminalStream, chunk)
}

/** Colours, cursor moves and OSC messages alone: a title or a progress mark, no row. */
const onlyEscapes = (text: string): boolean => text.startsWith('\x1b') && Bun.stripANSI(text) === ''

function take(stream: TerminalStream): void {
  if (real.has(stream)) return
  const own = stream.write
  real.set(stream, own)
  stream.write = Object.assign(
    (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
      const text = typeof chunk === 'string' ? chunk : undefined
      if (owner === undefined || text === '' || (text !== undefined && onlyEscapes(text)))
        return (own as (...a: unknown[]) => boolean).call(stream, chunk, ...rest)
      // Its own bytes: decoded, a letter two chunks share came out as two marks.
      let ok = true
      owner(
        () => {
          ok = (own as (...a: unknown[]) => boolean).call(stream, chunk, ...rest)
        },
        text === undefined ? (chunk as Uint8Array).at(-1) === 10 : text.endsWith('\n'),
      )
      return ok
    },
    // What another redirect left on it (`REAL_STDOUT_WRITE`).
    own,
  ) as Write
}

/**
 * Bun's console writes to the descriptor, past `process.stdout`: its methods
 * go through the streams instead, by a console built on the first call.
 */
let consoleTaken = false
function takeConsole(): void {
  if (consoleTaken) return
  consoleTaken = true
  const bun = globalThis.console as unknown as Record<string, unknown> & {
    Console: new (out: unknown, err: unknown) => Record<string, (...a: unknown[]) => unknown>
  }
  let through: Record<string, (...a: unknown[]) => unknown> | undefined
  for (const name of ['log', 'info', 'debug', 'warn', 'error', 'dir', 'table', 'trace']) {
    const own = bun[name] as (...a: unknown[]) => unknown
    bun[name] = (...args: unknown[]): unknown => {
      if (owner === undefined) return own.apply(bun, args)
      through ??= new bun.Console(process.stdout, process.stderr)
      return through[name]!(...args)
    }
  }
}

/** Routes both streams' foreign writes to `to`; the return gives them back. */
export function ownTerminal(to: TakeWrite): () => void {
  take(process.stdout)
  if (process.stderr.isTTY === true) take(process.stderr)
  takeConsole()
  owner = to
  return () => {
    if (owner === to) owner = undefined
  }
}
