// SRT moves a bwrap line's mounts to a file bwrap reads through `--args`
// once the line would pass the kernel's cap on one argument (0.0.83). vx
// edits the line after the wrap: the links a punch handed over, the masks'
// read-only remount, staged outputs, the cwd, linked writes. Each looked
// for a line that starts with bwrap and for its mounts in it, so a long
// profile (a write grant inside `node_modules/.pnpm` punched its 1,500
// folders) ran none of them: the top `node_modules` lost every package
// link, and vitest died on `Cannot find module …/vitest.mjs` with no word
// from vx. The file's words are put back in the line for those edits and
// written to vx's own file before the spawn (`collapseArgsProfile`).
import { closeSync, fstatSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { SHELL_WORD, unquoted } from './binds.js'
import { sandboxHost } from '@vzn/vx'

const { shellQuote } = sandboxHost

/** SRT's `renderBwrapInvocation` when the mounts go through a file. */
const ARGS_FORM =
  /^\/bin\/sh -c 'exec 9<"\$1" && shift && exec "\$@"' srt-args (\/proc\/\d+\/fd\/(\d+)) /

/** Where the file's words stand in an expanded line: no bwrap option is spelled so. */
const BEGIN = '--vx-args-profile-begin'

/** The profile an expanded line came from. */
export type ArgsProfile = {
  /** What stood before the bwrap binary: SRT's shell, opening the file on fd 9. */
  readonly prefix: string
  /** The file's path, as the line opens it. */
  readonly path: string
  readonly bwrap: string
}

const idOf = (s: { dev: number; ino: number }): string => `${s.dev}:${s.ino}`

/**
 * `wrapped` with the words of SRT's `--args` file in the line, where the
 * file stood, behind a marker; a line with none is returned as it is.
 */
export function expandArgsProfile(wrapped: string): { wrapped: string; profile?: ArgsProfile } {
  const m = ARGS_FORM.exec(wrapped)
  // A shape this does not know would skip every edit again, unsaid.
  if (m === null) {
    if (/^\S+ -c \S.* srt-args /.test(wrapped))
      throw new Error(
        "vx: the sandbox's line reads its mounts in a way vx does not know, so the task is not run",
      )
    return { wrapped }
  }
  const rest = wrapped.slice(m[0].length)
  const bwrap = rest.slice(0, rest.indexOf(' '))
  const at = rest.indexOf(' --args 9 ')
  if (at === -1)
    throw new Error(
      `vx: the sandbox's line opens ${m[1]} and reads no mounts from it, so the task is not run`,
    )
  // SRT closes the descriptor on a reset, and its number can name another file.
  if (idOf(statSync(m[1]!)) !== idOf(fstatSync(Number(m[2]))))
    throw new Error(lost({ path: m[1]! }))
  const words = readFileSync(m[1]!, 'utf8').split('\0')
  words.pop()
  return {
    wrapped: `${rest.slice(0, at)} ${BEGIN} ${words.map(shellQuote).join(' ')}${rest.slice(at + ' --args 9'.length)}`,
    profile: { prefix: m[0], path: m[1]!, bwrap },
  }
}

/**
 * An expanded line put back: every word from the marker to the `--` that
 * ends bwrap's options (the file's and those vx laid after them) written
 * to `file`, and the line reading that. Not SRT's file, which the line
 * opens as `/proc/<vx's pid>/fd/<n>`: vx is not dumpable, so its /proc
 * entries are root's, and every such task of a user other than root failed
 * `Permission denied` before bwrap ran (2026-12-14).
 */
export function collapseArgsProfile(
  wrapped: string,
  profile: ArgsProfile | undefined,
  file: string,
): string {
  if (profile === undefined) {
    // vx's own edits can make a line long that was short when SRT looked
    // (a wall per project under `writeRoot`): one argument holds 128 KiB.
    const bwrap = /^(?:\w+=\S+ )*(?:exec )?(\S*bwrap) /.exec(wrapped)?.[1]
    if (bwrap === undefined || Buffer.byteLength(wrapped) < 100_000) return wrapped
    const at = '/proc/0/fd/0'
    return collapseArgsProfile(
      wrapped.replace(`${bwrap} `, () => `${bwrap} ${BEGIN} `),
      {
        prefix: `/bin/sh -c 'exec 9<"$1" && shift && exec "$@"' srt-args ${at} `,
        path: at,
        bwrap,
      },
      file,
    )
  }
  const begin = wrapped.indexOf(` ${BEGIN} `)
  const head = wrapped.indexOf(`${profile.bwrap} `)
  if (begin === -1 || head === -1 || head > begin) throw new Error(lost(profile))
  const words: string[] = []
  let end = -1
  for (const w of wrapped.slice(begin + BEGIN.length + 2).matchAll(SHELL_WORD)) {
    if (w[0] === '--') {
      end = begin + BEGIN.length + 2 + w.index
      break
    }
    words.push(unquoted(w[0]))
  }
  if (end === -1) throw new Error(lost(profile))
  const bytes = Buffer.from(words.map((w) => `${w}\0`).join(''))
  const fd = openSync(file, 'w', 0o600)
  try {
    if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
      throw new Error(`vx: the sandbox's mounts were not all written to ${file}`)
  } finally {
    closeSync(fd)
  }
  const at = ` srt-args ${profile.path} `
  // A function: a `$` in the temp root's path is no replacement pattern.
  const prefix = profile.prefix.replace(at, () => ` srt-args ${shellQuote(file)} `)
  if (prefix === profile.prefix) throw new Error(lost(profile))
  return (
    wrapped.slice(0, head) + prefix + wrapped.slice(head, begin) + ' --args 9 ' + wrapped.slice(end)
  )
}

const lost = (p: { path: string }): string =>
  `vx: the sandbox's line lost the mounts it read from ${p.path}, so the task is not run`
