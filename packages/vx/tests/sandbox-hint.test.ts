// The sandbox-unavailable message tells the user which config field fixes
// it. That field has to be one the loader accepts: the hint once named the
// runtime's own option (`enableWeakerNestedSandbox`), and a user who put it
// in `exec.sandbox` met an unknown-field refusal instead of a fix.

import { describe, expect, it } from 'bun:test'
import { socketPathRefusal, unavailableReason } from '@vzn/vx-sandbox/testing'
import { helperDirs } from '../src/util/index.js'
import { validateProjectConfig } from '../src/workspace/index.js'

type Config = Parameters<typeof validateProjectConfig>[0]

// Built as `unknown`: this is the boundary the loader validates, and the
// point is what IT accepts, not what TypeScript does.
const withSandbox = (sandbox: Record<string, unknown>): Config =>
  ({ tasks: { t: { exec: { command: 'true', sandbox } } } }) as unknown as Config

describe('the sandbox-unavailable hint names a field the loader accepts', () => {
  const nested = unavailableReason(
    1,
    'apply-seccomp: write /proc/self/uid_map: Operation not permitted',
  )

  it('names the nested-namespace remedy as a config field', () => {
    expect(nested).toContain('sandbox.weakerWhenNested: true')
    expect(nested).not.toContain('enableWeakerNestedSandbox')
  })

  it('every `sandbox.<field>` the hint names validates on a task', () => {
    const named = [...nested.matchAll(/`sandbox\.([A-Za-z]+): true`/g)].map((m) => m[1]!)
    expect(named.length).toBeGreaterThan(0)
    for (const field of named) {
      expect(() => validateProjectConfig(withSandbox({ [field]: true }), 'hint')).not.toThrow()
    }
    // Control: the runtime option's own name is exactly what the loader refuses.
    expect(() =>
      validateProjectConfig(withSandbox({ enableWeakerNestedSandbox: true }), 'hint'),
    ).toThrow(/unknown field "enableWeakerNestedSandbox"/)
  })

  // Ubuntu 26 runners failed every sandboxed task this way (2026-10-23).
  it('names the AppArmor profile to replace when it strips the nested namespace', () => {
    const restricted = unavailableReason(
      1,
      'apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied',
    )
    expect(restricted).toContain(
      'bwrap-userns-restrict profile strips the capabilities of the seccomp helper',
    )
    expect(restricted).toContain('a profile for /usr/bin/bwrap that grants `userns,`')
    expect(restricted).not.toContain('weakerWhenNested')
  })

  // An unprivileged container, or an agent's sandbox around vx.
  it('names the same field when the container refuses a fresh /proc', () => {
    const proc = unavailableReason(
      1,
      "bwrap: Can't mount proc on /newroot/proc: Operation not permitted",
    )
    expect(proc).toContain('set `sandbox.weakerWhenNested: true` on every sandboxed task')
  })

  // A bwrap outside /usr/bin on Ubuntu 23.10+, or a kernel with user
  // namespaces off: the bare line named neither (2026-11-23).
  it("names the user-namespace remedy when bwrap's own is refused", () => {
    for (const err of [
      'bwrap: setting up uid map: Permission denied',
      'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted',
    ]) {
      const why = unavailableReason(1, err)
      expect(why).toContain('allows one only to its own /usr/bin/bwrap')
      expect(why).toContain('kernel.apparmor_restrict_unprivileged_userns=0')
      expect(why).not.toContain('weakerWhenNested')
    }
  })

  // Root in a Docker container on its default profiles: weakerWhenNested
  // does not help, and the line named no way out (2026-12-14).
  it("names the container flags when bwrap's namespace is refused", () => {
    const why = unavailableReason(
      1,
      'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.',
    )
    expect(why).toContain('--security-opt seccomp=unconfined --security-opt apparmor=unconfined')
    expect(why).not.toContain('weakerWhenNested')
  })

  // HOME unwritable and TMPDIR mounted noexec: the copied-out helper could
  // not run, and the line named neither the folder nor the fix (2026-12-14).
  it('names the helper folder when nothing may run from it', () => {
    const dir = helperDirs().at(-1)!
    const why = unavailableReason(
      126,
      `/usr/bin/bash: line 21: ${dir}/apply-seccomp-bd4kztrj: Permission denied`,
    )
    expect(why).toContain(`vx copies its sandbox helpers to ${dir}`)
    expect(why).toContain('set XDG_CACHE_HOME')
    expect(
      unavailableReason(126, '/usr/bin/bash: /x/apply-seccomp: Permission denied'),
    ).not.toContain('XDG_CACHE_HOME')
  })

  it('a failure that is not the nested namespace carries no remedy', () => {
    const other = unavailableReason(127, 'bwrap: No such file or directory')
    expect(other).toBe('a sandboxed `true` failed (exit 127): bwrap: No such file or directory')
  })

  // Item 652: every stderr above is short, so the cap could go with the
  // suite green — and a helper that dumps a page of diagnostics would put
  // all of it into a one-line verdict.
  it("carries the first 200 characters of the runtime's stderr, no more", () => {
    expect(unavailableReason(1, 'x'.repeat(300))).toBe(
      `a sandboxed \`true\` failed (exit 1): ${'x'.repeat(200)}`,
    )
  })
})

// Item 652: the socket-length refusal was driven only well past the limit,
// so `<=` could become `<` — refusing a temp directory whose socket path
// fits exactly — with the suite green. The limit is the OS's `sun_path`
// less its NUL; the row sits on it and one byte past.
describe('the socket-length refusal sits exactly on the limit', () => {
  const limit = process.platform === 'darwin' ? 103 : 107
  // Linux's longest is the network bridge's socket, `claude-http-<16 hex>.sock`.
  const tail =
    process.platform === 'linux'
      ? `/claude-http-${'0'.repeat(16)}.sock`
      : `/srt-mux-${process.pid}-zzz.sock`
  const dirOf = (length: number): string => '/' + 'd'.repeat(length - tail.length - 1)
  it('a socket path of exactly the limit is accepted; one byte more is refused', () => {
    expect(socketPathRefusal(dirOf(limit))).toBeUndefined()
    expect(socketPathRefusal(dirOf(limit + 1))).toContain(
      `is ${limit + 1} bytes where the OS allows ${limit}`,
    )
  })

  // A temp dir whose mux socket fit but whose bridge socket did not passed
  // the check, and every sandboxed task failed "Failed to create bridge
  // sockets after 5 attempts", naming no directory.
  it.skipIf(process.platform !== 'linux')('Linux counts the network bridge socket', () => {
    const dir = '/' + 'd'.repeat(80)
    expect(Buffer.byteLength(`${dir}/srt-mux-${process.pid}-zzz.sock`)).toBeLessThanOrEqual(limit)
    expect(socketPathRefusal(dir)).toContain(`${dir}/claude-http-`)
  })
})

// The runtime writes its bridge socket's path, under the temp directory,
// unquoted into a shell script inside the sandbox and into socat
// addresses on the host. A `;` there hung the run, a space cost every
// task ~7 s and broke its network proxy unsaid, a `,` or `:` failed
// "Failed to create bridge sockets after 5 attempts", and a relative path
// left a stray directory and failed "a mount went away" (2026-11-10). vx's
// own task temp directories, under CLAUDE_CODE_TMPDIR, carry its sockets
// the same way: a space there failed every networked task.
describe('a temp directory the runtime cannot carry unquoted is refused, naming it', () => {
  const tail = 'at an absolute path of ASCII letters, digits and . _ - / + @'
  // `ü`: the runtime quotes it in the command it hands back, and a
  // networked task failed "the runtime gave this networked task no proxy
  // to replace".
  it.each(Array.from(' \t\n;\'"`$(),:\\|&<>*?!{}[]#~=%\x01üΩ'))('TMPDIR holding %p', (c) => {
    const dir = `/tmp/a${c}b`
    expect(socketPathRefusal(dir, '/tmp/claude')).toBe(
      `the sandbox runtime writes socket paths under TMPDIR unquoted into shell and socat commands, and ${JSON.stringify(dir)} holds a character they cannot carry — point TMPDIR ${tail}`,
    )
  })

  it('a relative TMPDIR', () => {
    expect(socketPathRefusal('relx', '/tmp/claude')).toBe(
      `the sandbox runtime writes socket paths under TMPDIR unquoted into shell and socat commands, and "relx" is not absolute — point TMPDIR ${tail}`,
    )
  })

  it('CLAUDE_CODE_TMPDIR, the parent of every task temp directory', () => {
    expect(socketPathRefusal('/tmp', '/tmp/a b')).toContain(
      'under CLAUDE_CODE_TMPDIR unquoted into shell and socat commands, and "/tmp/a b" holds',
    )
    expect(socketPathRefusal('/tmp', 'rel')).toContain('"rel" is not absolute')
  })

  // Each run as TMPDIR, and as CLAUDE_CODE_TMPDIR, under a sandboxed task
  // that lists a network: ~50 ms, as a plain `/tmp/x` runs.
  it('ASCII letters and digits, and . _ - / + @, are accepted', () => {
    expect(socketPathRefusal('/tmp/hv.a_b-c+d@eZ9', '/tmp/claude/x.y_z-1+2@Q')).toBeUndefined()
  })
})
