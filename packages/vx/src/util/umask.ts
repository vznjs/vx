// The process umask, read when a restore starts.
import { readFileSync } from 'node:fs'

let umask = 0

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

/** Read the umask again: a restore's modes follow the process's as it is now. */
export function readUmask(): void {
  umask = peekUmask()
}
readUmask()

/**
 * The date (seconds) of a file vx puts back for a command to start from: older
 * than any source, so `make` and `[ out -nt in ]` build an input edited before
 * the run, and the oldest a zip can hold in every time zone.
 */
export const LAID_DATE_S = Date.UTC(1980, 0, 2) / 1000

/**
 * The permission bits a restore gives a stored `mode`: minus the umask, as
 * tar gives a non-root user and Turbo does. A hit under `umask 077` gave
 * back 0644 / 0755 where the build left 0600 / 0700, readable by every
 * user on the machine.
 */
export function restoredMode(mode: number): number {
  return mode & 0o777 & ~umask
}

/** A file on disk holds the stored `mode`: as saved, or as a restore here leaves it. */
export function modeMatches(disk: number, stored: number): boolean {
  const d = disk & 0o777
  return d === (stored & 0o777) || d === restoredMode(stored)
}
