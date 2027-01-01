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

/** What the Mac does for the reader; a test hands its own. */
export interface MacLog {
  stream: string[]
  /** One refusal the log tags with `key` and `suffix`. */
  refuse: (key: string, suffix: string) => void
}

const MAC: MacLog = {
  stream: [
    '/usr/bin/log',
    'stream',
    '--style',
    'compact',
    '--predicate',
    'eventMessage ENDSWITH "_SBX"',
  ],
  refuse: refuseOnce,
}

export function refuseOnce(key: string, suffix: string): void {
  const profile = `(version 1)(allow default)(deny file-read-data (literal "/private/etc/hosts") (with message "CMD64_${key}_END_${suffix}"))`
  Bun.spawn(['/usr/bin/sandbox-exec', '-p', profile, '/bin/cat', '/etc/hosts'], {
    stdio: ['ignore', 'ignore', 'ignore'],
  })
}

/** This process's refusals that ask whether the log is followed yet. */
const HEARD = `_vx${process.pid}_SBX`
const ASK_EVERY_MS = 25
const ASK_AT_MOST_MS = 1000

let stop: (() => void) | undefined
let follows: Promise<void> = Promise.resolve()

/** Follow the log until `stopLog`; one reader a session. */
export function followLog(onRecord: (record: LogRecord) => void, mac: MacLog = MAC): void {
  if (stop !== undefined) return
  const log = Bun.spawn(mac.stream, { stdio: ['ignore', 'pipe', 'ignore'] })
  const { promise, resolve } = Promise.withResolvers<void>()
  follows = promise
  const ask = (): void => mac.refuse(Buffer.from('vx-heard').toString('base64'), HEARD)
  const asking = setInterval(ask, ASK_EVERY_MS)
  const giveUp = setTimeout(() => heard(), ASK_AT_MOST_MS)
  const heard = (): void => {
    clearInterval(asking)
    clearTimeout(giveUp)
    resolve()
  }
  stop = () => {
    heard()
    log.kill()
  }
  const read = logRecordReader((record) => {
    if (record.suffix === HEARD) heard()
    else onRecord(record)
  })
  const text = new TextDecoder()
  void (async () => {
    for await (const piece of log.stdout) read(text.decode(piece, { stream: true }))
  })().catch(() => {})
  ask()
}

/**
 * The log says only what was refused after `log stream` joined it, ~115 ms
 * after its start: a command quicker than that lost its refusals and
 * passed. So vx has refusals of its own made until one is read, and no
 * command starts before (1 s at most).
 */
export function logFollowed(): Promise<void> {
  return follows
}

export function stopLog(): void {
  stop?.()
  stop = undefined
}
