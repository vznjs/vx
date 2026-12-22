// macOS says what it refused in its system log and nowhere else. The
// runtime reads that log too, but one record of each piece it is handed:
// several refused at once, or a record cut between two pieces, were lost,
// and the task passed. vx reads every record itself.

export interface LogRecord {
  /** The runtime's key for the command refused. */
  key: string
  /** The session's tag, which other runs on this machine do not share. */
  suffix: string
  line: string
}

/** What every program asks for as it starts, or a refusal no grant changes. */
const NOISE = [
  'mDNSResponder',
  'mach-lookup com.apple.diagnosticd',
  'mach-lookup com.apple.analyticsd',
  'kern.iossupportversion',
]

/** Takes `log stream`'s text in pieces cut anywhere, and hands over each refusal once it is whole. */
export function logRecordReader(onRecord: (record: LogRecord) => void): (piece: string) => void {
  let rest = ''
  let refused: string | undefined
  return (piece) => {
    const lines = (rest + piece).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      const said = /Sandbox:\s+(.*deny.*)$/.exec(line)?.[1]
      if (said !== undefined) {
        refused = said
        continue
      }
      const tag = /^CMD64_([A-Za-z0-9+/=]+)_END_(\w+_SBX)\s*$/.exec(line)
      if (tag === null || refused === undefined) continue
      const record = { key: tag[1]!, suffix: tag[2]!, line: refused }
      refused = undefined
      if (!NOISE.some((n) => record.line.includes(n))) onRecord(record)
    }
  }
}

let stop: (() => void) | undefined

/** Follow the log until `stopLog`; one reader a session. */
export function followLog(onRecord: (record: LogRecord) => void): void {
  if (stop !== undefined) return
  const log = Bun.spawn(
    ['/usr/bin/log', 'stream', '--style', 'compact', '--predicate', 'eventMessage ENDSWITH "_SBX"'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  stop = () => log.kill()
  const read = logRecordReader(onRecord)
  const text = new TextDecoder()
  void (async () => {
    for await (const piece of log.stdout) read(text.decode(piece, { stream: true }))
  })().catch(() => {})
}

export function stopLog(): void {
  stop?.()
  stop = undefined
}
