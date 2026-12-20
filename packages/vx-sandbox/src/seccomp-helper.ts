// The Linux helpers a task execs: SRT's seccomp helper (`apply-seccomp`)
// and vx's own observer (`observe/`). Both are files on disk beside the
// plugin and SRT; `embeddedBinaryPath` hands back one this user can exec
// (an install that dropped its mode gets a copy). SRT's helper loads from
// srt-seccomp.ts, only when a sandboxed run asks.

import type { EmbeddedBinary } from '@vzn/vx'
import { sandboxHost } from '@vzn/vx'

const { embeddedBinaryPath } = sandboxHost

/** vx's own observer (`observe/vx-observe.c`), built by `scripts/build-observe.ts`. */
const OBSERVE: EmbeddedBinary = {
  x64: `${import.meta.dir}/observe/vx-observe-x64`,
  arm64: `${import.meta.dir}/observe/vx-observe-arm64`,
}

let seccomp: Promise<string | undefined> | undefined
let observe: Promise<string | undefined> | undefined

/**
 * The helper's path for this machine, or undefined where SRT's own lookup
 * must do (another platform or architecture, no home to copy into).
 */
export function applySeccompPath(): Promise<string | undefined> {
  seccomp ??= import('./srt-seccomp.js').then((m) => embeddedBinaryPath(m.SECCOMP))
  return seccomp
}

/** The observer's path for this machine, or undefined where there is none to run. */
export function observePath(): Promise<string | undefined> {
  observe ??= embeddedBinaryPath(OBSERVE)
  return observe
}
