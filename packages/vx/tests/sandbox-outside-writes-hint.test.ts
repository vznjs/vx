// A sandboxed `go build` on a fresh home was refused its telemetry file,
// then `mkdir ~/.cache`, and failed on the second. The hint granted only
// the first one's directory, which left the build failing (2026-11-11).
import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import {
  othersOutputsAt,
  refusedWritesOutside,
  resolveSandboxConfig,
} from '@vzn/vx-sandbox/testing'
import { outsideWritesHint } from '@vzn/vx-sandbox/testing'

describe('the refused outside writes hint', () => {
  // Not under the host temp root (a write there is told to use $TMPDIR),
  // and never made: the test checkout is read-only in a sandboxed run.
  const base = `/vx-outside-writes-hint-${process.pid}`
  const home = path.join(base, 'home')
  beforeEach(() => {
    spyOn(os, 'homedir').mockReturnValue(home)
  })
  afterEach(() => {
    mock.restore()
  })
  const hint = (paths: string[], made: string[]): string =>
    outsideWritesHint(paths, new Set(made), [path.join(base, 'ws')], path.join(base, 'ws', 'app'))
      .line

  it('grants every refused write, a refused mkdir as the directory itself', () => {
    const telemetry = `${home}/.config/go/telemetry/local/go@1.24-2026-11-11.v1.count`
    const cache = `${home}/.cache`
    expect(hint([telemetry, cache], [cache])).toEndWith(
      'If the task needs them, grant their directories, e.g. ' +
        "`allow: { write: ['~/.config/go/telemetry/local/', '~/.cache/'] }`.",
    )
  })

  // Compared pair by pair, 20,000 refused writes froze the run for seconds.
  it('names the deepest of nested refusals alone, of any number', () => {
    const at = (p: string) => `${home}/out/${p}`
    const files = Array.from({ length: 20_000 }, (_, i) => at(`d${i % 50}/f${i}`))
    const started = performance.now()
    const got = refusedWritesOutside(
      [`${home}/out`, at('d0'), at('d'), ...files].map((p) => ({
        line: `mkdir(${p}) = a write no grant covers  [${p}]`,
        timestamp: new Date(),
        path: p,
        ignorable: ['write'],
      })),
      { within: path.join(base, 'ws', 'app'), config: resolveSandboxConfig({}, base), skip: [] },
    )
    expect(got).toEqual([at('d'), ...files])
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('never grants home itself, and folds a grant under another', () => {
    // A file right in home is its own grant, never `~/` and never a directory.
    expect(
      hint([`${home}/.toolrc`, `${home}/.cache/a/f`, `${home}/.cache`], [`${home}/.cache`]),
    ).toEndWith(
      'If the task needs them, grant them, e.g. ' +
        "`allow: { write: ['~/.toolrc', '~/.cache/'] }`.",
    )
  })

  // Docker sets `HOME=/` for a user with no passwd entry: every path was
  // "in home", and `/opt/x` was granted as `~opt/`.
  it('spells no path from a home at the root', () => {
    spyOn(os, 'homedir').mockReturnValue('/')
    expect(hint(['/opt/vx-probe/x.txt'], [])).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['/opt/vx-probe/'] }`.",
    )
    // And a fixed temp path is still told to use $TMPDIR, not granted the host's temp.
    expect(hint([path.join(realpathSync(os.tmpdir()), 'vx-probe.txt')], [])).toContain(
      'write under $TMPDIR',
    )
  })

  // As for a hidden read: `echo >> ~/.netrc` (denied, so under a wall that
  // holds no project) was told to grant `'../../../../../tmp/h/.netrc'`,
  // and `~/.npmrc` by name.
  it('suggests no grant for a credential store or a walled path', () => {
    const netrc = `${home}/.netrc`
    const line = outsideWritesHint(
      [`${home}/.npmrc`, netrc, `${home}/.toolrc`],
      new Set(),
      [path.join(base, 'ws'), netrc],
      path.join(base, 'ws', 'app'),
    ).line
    expect(line).toEndWith(
      "If the task needs one, grant it, e.g. `allow: { write: ['~/.toolrc'] }`. " +
        `${home}/.npmrc, ${netrc} are walled on purpose, so vx suggests no grant for them.`,
    )
  })

  // vx's helpers are never writable (laid back read-only under a grant
  // above them): a write there was told to grant `~/.cache/vx/`, and the
  // next run was refused again.
  it("suggests no grant for vx's helper programs", () => {
    const saved = process.env['XDG_CACHE_HOME']
    process.env['XDG_CACHE_HOME'] = `${home}/.cache`
    try {
      const helper = `${home}/.cache/vx/helpers/deep/x`
      expect(hint([helper], [])).toEndWith(
        `${helper} is walled on purpose, so vx suggests no grant for it.`,
      )
    } finally {
      if (saved === undefined) delete process.env['XDG_CACHE_HOME']
      else process.env['XDG_CACHE_HOME'] = saved
    }
  })

  // Core holds no rule for a tool's folder layout: the grant is the folder written.
  it('grants the folder written, whatever tool owns it', () => {
    expect(hint([`${home}/.cache/tool/ab/abcd-d`], [])).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['~/.cache/tool/ab/'] }`.",
    )
    expect(hint([`${home}/.tool/store/d6/b8/abcd`], [])).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['~/.tool/store/d6/b8/'] }`.",
    )
    expect(hint([`${home}/.tool/last-checked`], [])).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['~/.tool/'] }`.",
    )
    // A home file is its own grant.
    expect(hint([`${home}/.toolrc`], [])).toEndWith(
      "If the task needs one, grant it, e.g. `allow: { write: ['~/.toolrc'] }`.",
    )
    expect(hint([`${home}/work/out/a/b.txt`], [])).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['~/work/out/a/'] }`.",
    )
  })

  // A home under the host temp root (a CI container's, an agent's) is
  // still home: a write there was told to go under $TMPDIR, and no grant
  // was named.
  it('a home under the host temp root names the grant, not $TMPDIR', () => {
    // Canonical, as a refused path arrives: macOS's temp root is a link
    // (`/tmp`, `/var/folders` under `/private`).
    const tmpHome = path.join(realpathSync(os.tmpdir()), `vx-home-${process.pid}`)
    spyOn(os, 'homedir').mockReturnValue(tmpHome)
    const line = hint([`${tmpHome}/.cache/tool/ab/abcd-d`], [])
    expect(line).not.toContain('$TMPDIR')
    expect(line).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['~/.cache/tool/ab/'] }`.",
    )
  })

  // A task writing a file at the workspace root was told to grant the
  // root's directory: every project's sources made writable (2026-11-23).
  it('a file in a directory holding the project is its own grant', () => {
    const ws = path.join(base, 'ws')
    const line = outsideWritesHint(
      [`${ws}/apps/shared.txt`, `${ws}/dist/.stamp`],
      new Set(),
      [ws],
      `${ws}/apps/web`,
    ).line
    expect(line).toEndWith(
      'If the task needs them, grant them, e.g. ' +
        `\`allow: { write: ['../shared.txt', '../../dist/'] }\`.`,
    )
  })

  // On Linux a file grant binds its directory, and a bind holding the
  // workspace's .git or .vx is refused: `../root.tsbuildinfo`, followed,
  // failed the next run on the grant (2026-12-09).
  it.if(process.platform === 'linux')('names no grant vx would refuse at the root', () => {
    const ws = path.join(base, 'ws')
    const line = hint([`${ws}/root.tsbuildinfo`, `${ws}/dist/.stamp`], [])
    expect(line).not.toContain("'../root.tsbuildinfo'")
    expect(line).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['../dist/'] }`. " +
        `No grant can cover ${ws}/root.tsbuildinfo: a file grant binds its directory, which ` +
        "holds the workspace's .git or vx's own files. Have the command write inside the " +
        'project instead.',
    )
    expect(hint([`${ws}/root.tsbuildinfo`], [])).toEndWith(
      `${ws}/root.tsbuildinfo. No grant can cover it: a file grant binds its directory, which ` +
        "holds the workspace's .git or vx's own files. Have the command write inside the " +
        'project instead.',
    )
  })

  it('CONTROL: one refused write names one grant', () => {
    expect(hint([`${home}/.cache/tool/f`], [])).toEndWith(
      "If the task needs one, grant its directory, e.g. `allow: { write: ['~/.cache/tool/'] }`.",
    )
  })
})

// hono middleware: otel's tsc wrote `dist/packages/oidc-auth/` (oidc-auth's
// declared output) and `dist/packages/tsbuildinfo` beside it. A grant of
// `dist/packages/` for the second would reach oidc-auth's output again.
describe('the refused outside writes hint beside other tasks outputs', () => {
  const ws = `/vx-outside-writes-others-${process.pid}`
  const project = path.join(ws, 'packages', 'otel')
  const others = othersOutputsAt(
    [
      { id: 'oidc-auth#check', files: ['dist/packages/oidc-auth/**'] },
      { id: 'lib#build', files: ['out/lib/**'], dependency: true },
    ],
    project,
    ws,
  )

  it('knows the owner of a path, and whether the writer depends on it', () => {
    expect(others.of(`${ws}/dist/packages/oidc-auth/src/x.d.ts`)).toEqual({
      id: 'oidc-auth#check',
      dependency: false,
    })
    expect(others.of(`${ws}/out/lib/x.js`)).toEqual({ id: 'lib#build', dependency: true })
    expect(others.of(`${ws}/dist/packages/otel/x.d.ts`)).toBeUndefined()
  })

  it('grants no folder holding another task output', () => {
    const line = outsideWritesHint(
      [`${ws}/dist/packages/tsbuildinfo`, `${ws}/dist/packages/otel`],
      new Set([`${ws}/dist/packages/otel`]),
      [ws],
      project,
      others.reached,
    ).line
    // On Linux a file grant binds its folder: the file is no narrower.
    const granted =
      process.platform === 'linux'
        ? "'../../dist/packages/otel/'"
        : "'../../dist/packages/tsbuildinfo', '../../dist/packages/otel/'"
    expect(line).toContain(`e.g. \`allow: { write: [${granted}] }\`.`)
    if (process.platform === 'linux')
      expect(line).toContain(
        `No grant can cover ${ws}/dist/packages/tsbuildinfo: it is in, or its folder holds, ` +
          "another task's declared output.",
      )
  })

  it("names a dependency's output and grants it nothing", () => {
    const line = outsideWritesHint(
      [`${ws}/out/lib/x.js`],
      new Set(),
      [ws],
      project,
      others.reached,
    ).line
    expect(line).not.toContain('allow:')
    expect(line).toContain(`No grant can cover ${ws}/out/lib/x.js`)
  })

  it('reads a root-wide glob by its matches, not as every folder', () => {
    const wide = othersOutputsAt([{ id: 'root#tsc', files: ['**/*.tsbuildinfo'] }], project, ws)
    expect(wide.reached(`${ws}/tmp-out`)).toBe(false)
    expect(wide.reached(`${ws}/tmp-out/a.tsbuildinfo`)).toBe(true)
  })

  it('CONTROL: with no other outputs there, the folder is the grant', () => {
    const line = outsideWritesHint(
      [`${ws}/dist/packages/tsbuildinfo`],
      new Set(),
      [ws],
      project,
    ).line
    expect(line).toEndWith("e.g. `allow: { write: ['../../dist/packages/'] }`.")
  })
})
