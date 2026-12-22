// SRT moves a long profile's mounts to a file the line opens as
// `/proc/<vx's pid>/fd/<n>`. vx is not dumpable, so those entries are
// root's: every such task of another user failed `Permission denied`
// before bwrap ran (2026-12-14, the conformance run on GitHub's runner).
// The line now opens vx's own file.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { collapseArgsProfile, expandArgsProfile } from '@vzn/vx-sandbox/testing'

let dir: string
let fd: number
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vx-args-profile-'))
  fd = openSync(path.join(dir, 'srt'), 'w+')
  const words = Buffer.from('--ro-bind\0/a b\0/a b\0')
  writeSync(fd, words, 0, words.length, 0)
})
afterEach(() => {
  closeSync(fd)
  rmSync(dir, { recursive: true, force: true })
})

it.skipIf(process.platform !== 'linux')(
  'the line reads the mounts from vx’s own file, not SRT’s descriptor',
  () => {
    const srt = `/proc/${process.pid}/fd/${fd}`
    const line = `/bin/sh -c 'exec 9<"$1" && shift && exec "$@"' srt-args ${srt} /usr/bin/bwrap --die-with-parent --args 9 -- sh -c true`
    const { wrapped, profile } = expandArgsProfile(line)
    const file = path.join(dir, 'vx $& args')
    const out = collapseArgsProfile(wrapped.replace(' -- sh', ' --bind /x /x -- sh'), profile, file)
    expect(out).toBe(
      `/bin/sh -c 'exec 9<"$1" && shift && exec "$@"' srt-args '${file}' /usr/bin/bwrap --die-with-parent --args 9 -- sh -c true`,
    )
    expect(readFileSync(file, 'utf8')).toBe('--ro-bind\0/a b\0/a b\0--bind\0/x\0/x\0')
  },
)

it.skipIf(process.platform !== 'linux')(
  'a line vx made long goes to its file behind an empty variable too',
  () => {
    const file = path.join(dir, 'args')
    const line = `LC_ALL= exec /usr/bin/bwrap ${'--ro-bind /a /a '.repeat(8_000)}-- sh -c true`
    const out = collapseArgsProfile(line, undefined, file)
    expect(out.length).toBeLessThan(300)
    expect(out).toStartWith('LC_ALL= exec /bin/sh -c ')
  },
)
