// The process umask, read once a run.
import { readFileSync } from 'node:fs'

let umask: number | undefined

/**
 * The umask as it is now. Bun's `process.umask()` reads it by setting 0 and
 * putting it back: a directory a parallel restore made on a pool thread in
 * that window landed 0777. Linux states it in /proc without touching it.
 */
export function peekUmask(): number {
  if (process.platform === 'linux') {
    let status = ''
    try {
      status = readFileSync('/proc/self/status', 'latin1')
    } catch {
      // Out of descriptors (EMFILE): the restore's own first open names it.
    }
    const m = /^Umask:\s*([0-7]+)$/m.exec(status)
    if (m !== null) return parseInt(m[1]!, 8)
  }
  return process.umask()
}

/**
 * Forget the umask: the next mode asked of reads it again. Once a run, not once a
 * restore: /proc/self/status took up to 0.2 ms each, 5 % of a run that restored 600 tasks.
 */
export function forgetUmask(): void {
  umask = undefined
}

/**
 * The permission bits a restore gives a stored `mode`: minus the umask, as
 * tar gives a non-root user and Turbo does. A hit under `umask 077` gave
 * back 0644 / 0755 where the build left 0600 / 0700, readable by every
 * user on the machine.
 */
export function restoredMode(mode: number): number {
  return mode & 0o777 & ~(umask ??= peekUmask())
}

/** A file on disk holds the stored `mode`: as saved, or as a restore here leaves it. */
export function modeMatches(disk: number, stored: number): boolean {
  const d = disk & 0o777
  return d === (stored & 0o777) || d === restoredMode(stored)
}
