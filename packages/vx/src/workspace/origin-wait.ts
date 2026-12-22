// A git command that asks origin, waited for: origin may be behind a VPN that
// is off, and its packets dropped. git then waits two minutes, or for ever.

/** How long a wait goes unsaid, and how long origin may say nothing. */
const LIMITS = { sayAfterMs: 1_000, silentMs: 30_000 }

/**
 * `proc`'s stderr and exit code. Says what vx waits for once it takes a while,
 * and stops a command that has printed nothing for `silentMs` (`git fetch
 * --progress` prints as it goes).
 */
export async function askOrigin(
  proc: { stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill: () => void },
  what: string,
  limits: { sayAfterMs: number; silentMs: number } = LIMITS,
): Promise<{ err: string; exit: number }> {
  let silent = false
  const stop = (): void => {
    silent = true
    proc.kill()
  }
  const say = setTimeout(() => process.stderr.write(`vx: ${what}…\n`), limits.sayAfterMs)
  let watch = setTimeout(stop, limits.silentMs)
  const decoder = new TextDecoder()
  let err = ''
  const read = async (): Promise<void> => {
    for await (const chunk of proc.stderr) {
      err += decoder.decode(chunk, { stream: true })
      clearTimeout(watch)
      if (!silent) watch = setTimeout(stop, limits.silentMs)
    }
  }
  try {
    // A helper git started (ssh, git-remote-https) may hold stderr past its death.
    const reading = read()
    const exit = await proc.exited
    if (!silent) await reading
    return silent
      ? { err: `fatal: origin said nothing for ${limits.silentMs / 1000} s`, exit: exit || 1 }
      : { err, exit }
  } finally {
    clearTimeout(say)
    clearTimeout(watch)
  }
}
