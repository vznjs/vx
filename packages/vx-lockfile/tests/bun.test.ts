// Per-workspace digests over a bun.lock, and the plugin around them: a
// lockfile change re-keys exactly the projects whose reachable packages
// changed (through Bun's hoisted layout), and `--affected` names them.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type Logger } from '@vzn/vx'
import { planRun, run } from '@vzn/vx/testing'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { affectedIds, commitAll, moved } from './helpers/affected.js'
import { bun } from '../src/index.js'
import { importerDigests, importerLinks, parseLockfile, patchFiles } from '../src/bun.js'
import { lowHalfGlobals } from './helpers/low-half.js'

const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')
const CORE_BIN = path.resolve(import.meta.dir, '../node_modules/@vzn/vx/tests/helpers/vx-locked.ts')

function silent(): Logger {
  return {
    runStart() {},
    taskStart() {},
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
    runStatus() {},
    runEnd() {},
    status() {},
  } as never
}

/**
 * A lockfile in Bun's text shape: `a` → foo → bar (hoisted); `b` → baz and
 * its own nested `b/bar` at another version; `c` → the workspace package
 * `b`. `bar` at the root is the knob the tests turn.
 */
function lock(
  opts: {
    bar?: string
    baz?: string
    nestedBar?: string
    override?: string
    ts?: string
    top?: string
  } = {},
): string {
  const bar = opts.bar ?? '2.0.0'
  const ts = opts.ts ?? '5.0.0'
  const baz = opts.baz ?? '3.0.0'
  const nested = opts.nestedBar ?? '1.0.0'
  return `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "ws",
      "devDependencies": {
        "typescript": "^5",
      },
    },
    "packages/a": {
      "name": "a",
      "dependencies": {
        "foo": "^1",
      },
    },
    "packages/b": {
      "name": "b",
      "dependencies": {
        "baz": "^3",
        "bar": "^1",
      },
    },
    "packages/c": {
      "name": "c",
      "dependencies": {
        "b": "workspace:*",
      },
    },
  },
${opts.override === undefined ? '' : `  "overrides": { "zod": "${opts.override}" },\n`}${opts.top === undefined ? '' : `  ${opts.top}\n`}  "packages": {
    "a": ["a@workspace:packages/a"],
    "b": ["b@workspace:packages/b"],
    "c": ["c@workspace:packages/c"],
    "bar": ["bar@${bar}", "", {}, "sha512-bar${bar}"],
    "b/bar": ["bar@${nested}", "", {}, "sha512-bar${nested}"],
    "baz": ["baz@${baz}", "", {}, "sha512-baz${baz}"],
    "foo": ["foo@1.0.0", "", { "dependencies": { "bar": "^2" } }, "sha512-foo"],
    "typescript": ["typescript@${ts}", "", { "bin": "bin/tsc" }, "sha512-ts${ts}"],
  }
}
`
}

/**
 * A Bun catalog, in the shape a real `bun install` writes: `a` depends
 * on `is-number: catalog:`, the root's `catalog` is copied into the
 * lockfile, and the hoisted `is-number` is what the catalog resolved;
 * `b` → is-odd → is-number ^6 (nested under is-odd once the catalog
 * hoists 7).
 */
function catalogLock(range: string, hoisted: string): string {
  const nested = hoisted.startsWith('6')
    ? ''
    : `
    "is-odd/is-number": ["is-number@6.0.0", "", {}, "sha512-6.0.0"],
`
  return `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "root",
    },
    "packages/a": {
      "name": "a",
      "version": "0.0.0",
      "dependencies": {
        "is-number": "catalog:",
      },
    },
    "packages/b": {
      "name": "b",
      "version": "0.0.0",
      "dependencies": {
        "is-odd": "^3.0.1",
      },
    },
  },
  "catalog": {
    "is-number": "${range}",
  },
  "packages": {
    "a": ["a@workspace:packages/a"],

    "b": ["b@workspace:packages/b"],

    "is-number": ["is-number@${hoisted}", "", {}, "sha512-${hoisted}"],

    "is-odd": ["is-odd@3.0.1", "", { "dependencies": { "is-number": "^6.0.0" } }, "sha512-odd"],
${nested}  }
}
`
}

const digests = (text: string) => importerDigests(parseLockfile(text))

describe('workspace digests', () => {
  it('two lockfile globals whose digests share a low half still part the digests (item 682)', () => {
    // Folded as a seed, Bun's xxHash3 would read only the low half of the
    // global's digest and the two would agree.
    const parsed = parseLockfile(lock())
    const [g1, g2] = lowHalfGlobals()
    const a = importerDigests({ ...parsed, global: g1 })
    const b = importerDigests({ ...parsed, global: g2 })
    expect(a.get('packages/a')).not.toBe(b.get('packages/a'))
  })

  it('a hoisted bump moves the workspaces that reach it and no other', () => {
    const before = digests(lock())
    const after = digests(lock({ bar: '2.0.1' }))
    expect([...before.keys()]).toEqual(['.', 'packages/a', 'packages/b', 'packages/c'])
    expect(after.get('packages/a')).not.toBe(before.get('packages/a'))
    // `b` resolves its own nested `b/bar`, not the root's.
    expect(after.get('packages/b')).toBe(before.get('packages/b'))
    expect(after.get('packages/c')).toBe(before.get('packages/c'))
    expect(after.get('.')).toBe(before.get('.'))
  })

  it('a scoped package nested under another resolves past its own scope, to the root (item 901)', () => {
    // `foo/@s/y` depends on `bar`. Its parent level is `foo`, then the root;
    // stepping to `foo/@s` found `foo/@s/bar`, another package, and the
    // root `bar` it installs was never folded.
    const scoped = (bar: string, sibling = true) =>
      JSON.stringify({
        lockfileVersion: 1,
        workspaces: { '': { name: 'root', dependencies: { foo: '1.0.0' } } },
        packages: {
          foo: ['foo@1.0.0', '', { dependencies: { '@s/y': '1.0.0', '@s/bar': '2.0.0' } }, 'h-foo'],
          'foo/@s/y': ['@s/y@1.0.0', '', { dependencies: { bar: '*' } }, 'h-y'],
          ...(sibling ? { 'foo/@s/bar': ['@s/bar@2.0.0', '', {}, 'h-sbar'] } : {}),
          bar: [`bar@${bar}`, '', {}, `h-bar-${bar}`],
        },
      })
    const root = (text: string) => importerDigests(parseLockfile(text)).get('.')
    expect(root(scoped('2.0.0'))).not.toBe(root(scoped('1.0.0')))
    // CONTROL: with no scoped sibling to mistake, the bump moved it before too.
    expect(root(scoped('2.0.0', false))).not.toBe(root(scoped('1.0.0', false)))
  })

  it('a nested package moves only the workspace it is nested under', () => {
    const before = digests(lock())
    const after = digests(lock({ nestedBar: '1.0.1' }))
    expect(after.get('packages/b')).not.toBe(before.get('packages/b'))
    expect(after.get('packages/a')).toBe(before.get('packages/a'))
  })

  it('a catalog bump moves the workspace that names `catalog:` (turborepo#12635, D-141)', () => {
    const moved = (before: string, after: string) => {
      const b = digests(before)
      const a = digests(after)
      return [...a.keys()].filter((k) => a.get(k) !== b.get(k))
    }
    // `b`'s is-odd still installs is-number 6.0.0, now nested: the same
    // bytes, so `b` stays put (D-140), and the catalog text reaches no one.
    expect(moved(catalogLock('^6.0.0', '6.0.0'), catalogLock('^7.0.0', '7.0.0'))).toEqual([
      'packages/a',
    ])
    // Inside the range, the catalog unchanged: the hoisted entry moves
    // the workspace that names `catalog:` and no other.
    expect(moved(catalogLock('^7.0.0', '7.0.0'), catalogLock('^7.0.0', '7.0.1'))).toEqual([
      'packages/a',
    ])
  })

  it("a workspace dependency folds the linked workspace's reach", () => {
    const before = digests(lock())
    const after = digests(lock({ baz: '3.0.1' }))
    expect(after.get('packages/b')).not.toBe(before.get('packages/b'))
    expect(after.get('packages/c')).not.toBe(before.get('packages/c'))
    expect(after.get('packages/a')).toBe(before.get('packages/a'))
  })

  it('overrides alone move no workspace: what they force is the entry (D-142)', () => {
    const before = digests(lock())
    const after = digests(lock({ override: '4.0.0' }))
    for (const dir of before.keys()) expect(after.get(dir)).toBe(before.get(dir))
  })

  // bun.lock names a patch by path only: the patch file's CONTENT arrives
  // as `files` from the claim (item 1014), and an edit to it moves the
  // workspaces reaching the patched entry: bar@2.0.0 is `a`'s, through foo
  // (D-143). No patch, no change to the digest.
  it("a patch file's content moves the workspaces reaching it; no patch keys as before", () => {
    const top = '"patchedDependencies": { "bar@2.0.0": "patches/bar@2.0.0.patch" },'
    const text = lock({ top })
    expect(patchFiles(text)).toEqual(['patches/bar@2.0.0.patch'])
    const one = importerDigests(parseLockfile(text), new Map([['patches/bar@2.0.0.patch', 'h1']]))
    const two = importerDigests(parseLockfile(text), new Map([['patches/bar@2.0.0.patch', 'h2']]))
    expect([...one.keys()].filter((dir) => two.get(dir) !== one.get(dir))).toEqual(['packages/a'])
    expect(patchFiles(lock())).toEqual([])
    expect(importerDigests(parseLockfile(lock()), new Map())).toEqual(digests(lock()))
  })

  // Item 933: the install-wide fields were an allow-list, and it left out
  // `trustedDependencies`, which decides whose install scripts run.
  it.each([
    ['trustedDependencies', '"trustedDependencies": ["bar"],'],
    ['a field no parser knows', '"someFutureField": 1,'],
  ])('the install-wide `%s` alone moves every workspace', (_field, top) => {
    const before = digests(lock())
    const after = digests(lock({ top }))
    expect(before.size).toBe(4)
    for (const dir of before.keys()) expect(after.get(dir)).not.toBe(before.get(dir))
  })

  // vercel/turborepo#10729 (test_global_change_version_mismatch): Bun
  // rewrites the whole layout across lockfile versions, so a version bump
  // with no other edit is install-wide.
  it('a lockfileVersion bump alone moves every workspace', () => {
    const before = digests(lock())
    const after = digests(lock().replace('"lockfileVersion": 1,', '"lockfileVersion": 2,'))
    expect(before.size).toBe(4)
    for (const dir of before.keys()) expect(after.get(dir)).not.toBe(before.get(dir))
  })

  it("a workspace's own manifest entry moves that workspace and what links it, no other", () => {
    const before = lock()
    // b gains a dependency on foo, which a already reaches.
    const after = before.replace('"bar": "^1",', '"bar": "^1",\n        "foo": "^1",')
    expect(after).not.toBe(before)
    const b = digests(before)
    const a = digests(after)
    expect([...a.keys()].filter((dir) => a.get(dir) !== b.get(dir)).sort()).toEqual([
      'packages/b',
      'packages/c',
    ])
  })

  it("a workspace's own version moves it and what links it; the root's moves none", () => {
    // `bun pm pack` and `bun publish` write b's version in place of c's
    // `workspace:*`: unkeyed, c's packed tarball replayed the old version
    // after b's bump. The root's is in every key and packs into none.
    const versioned = (b: string, root: string): string =>
      lock()
        .replace('"name": "b",', `"name": "b",\n      "version": "${b}",`)
        .replace('"name": "ws",', `"name": "ws",\n      "version": "${root}",`)
    const before = digests(versioned('1.0.0', '1.0.0'))
    const after = digests(versioned('2.0.0', '1.0.0'))
    expect([...after.keys()].filter((dir) => after.get(dir) !== before.get(dir)).sort()).toEqual([
      'packages/b',
      'packages/c',
    ])
    expect(digests(versioned('1.0.0', '2.0.0'))).toEqual(before)
  })

  it('reads a scoped nested path level by level', () => {
    const text = (v: string) => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "ws", "dependencies": { "@s/x": "^1" } } },
  "packages": {
    "@s/x": ["@s/x@1.0.0", "", { "dependencies": { "@s/y": "^1" } }, "sha512-x"],
    "@s/x/@s/y": ["@s/y@${v}", "", {}, "sha512-y${v}"],
    "@s/y": ["@s/y@9.0.0", "", {}, "sha512-y9"],
  }
}
`
    expect(digests(text('1.0.0')).get('.')).not.toBe(digests(text('1.0.1')).get('.'))
  })

  it('refuses what is not a Bun lockfile', () => {
    expect(() => parseLockfile('{"a": 1}')).toThrow(/no lockfileVersion/)
    expect(() => parseLockfile('nope')).toThrow(/bun.lock:/)
  })
})

// What moves a digest, one input at a time. Each row changes exactly the
// thing it names and asserts the workspaces whose key must move: an input
// the digest does not read is a stale hit on every run that changes it.
describe('every input the digest must read', () => {
  const movedDirs = (before: string, after: string): string[] => {
    const b = digests(before)
    const a = digests(after)
    return [...a.keys()].filter((k) => a.get(k) !== b.get(k))
  }
  const doc = (workspaces: string, packages: string, extra = '') => `{
  "lockfileVersion": 1,${extra}
  "workspaces": { ${workspaces} },
  "packages": { ${packages} }
}
`

  it('an optional and a peer dependency are followed like any other', () => {
    for (const field of ['optionalDependencies', 'peerDependencies']) {
      const text = (v: string) =>
        doc(
          `"": { "name": "ws" }, "packages/a": { "name": "a", "${field}": { "opt": "^1" } }`,
          `"a": ["a@workspace:packages/a"], "opt": ["opt@${v}", "", {}, "sha512-${v}"]`,
        )
      expect(movedDirs(text('1.0.0'), text('1.0.1'))).toEqual(['packages/a'])
    }
  })

  it('the integrity alone moves the package, past a non-empty registry field', () => {
    // Same id, same version: a republish or a git dependency's new commit.
    const text = (sha: string) =>
      doc(
        `"": { "name": "ws", "dependencies": { "x": "^1" } }`,
        `"x": ["x@1.0.0", "https://registry.example/", {}, "sha512-${sha}"]`,
      )
    expect(movedDirs(text('one'), text('two'))).toEqual(['.'])
  })

  it.each([
    ['configVersion', '"configVersion": 1,', '"configVersion": 2,'],
    [
      'patchedDependencies',
      '"patchedDependencies": { "x@1.0.0": "p/a.patch" },',
      '"patchedDependencies": { "x@1.0.0": "p/b.patch" },',
    ],
  ])('the install-wide %s moves every workspace', (_, one, two) => {
    const text = (extra: string) =>
      doc(
        `"": { "name": "ws" }, "packages/a": { "name": "a" }`,
        `"a": ["a@workspace:packages/a"]`,
        `\n  ${extra}`,
      )
    expect(movedDirs(text(one), text(two))).toEqual(['.', 'packages/a'])
  })

  it('a dependency resolves at the nearest ancestor that holds it, level by level', () => {
    // x → y (nested under x) → z; `x/z` sits between `x/y/z` (absent) and
    // the root's `z`, and is the one y reaches.
    const text = (v: string) =>
      doc(
        `"": { "name": "ws", "dependencies": { "x": "^1" } }`,
        `"x": ["x@1.0.0", "", { "dependencies": { "y": "^1" } }, "sha512-x"],
    "x/y": ["y@1.0.0", "", { "dependencies": { "z": "^1" } }, "sha512-y"],
    "x/z": ["z@${v}", "", {}, "sha512-z${v}"],
    "z": ["z@9.0.0", "", {}, "sha512-z9"]`,
      )
    expect(movedDirs(text('1.0.0'), text('1.0.1'))).toEqual(['.'])
  })

  it("an unscoped dependency of a scoped package is not the scope's package of that name", () => {
    // From `@s/x`, dependency `y` is `@s/x/y`, else the root's `y` — never
    // `@s/y`, which only shares the scope.
    const text = (v: string) =>
      doc(
        `"": { "name": "ws", "dependencies": { "@s/x": "^1" } }`,
        `"@s/x": ["@s/x@1.0.0", "", { "dependencies": { "y": "^1" } }, "sha512-x"],
    "@s/y": ["@s/y@1.0.0", "", {}, "sha512-sy"],
    "y": ["y@${v}", "", {}, "sha512-y${v}"]`,
      )
    expect(movedDirs(text('1.0.0'), text('1.0.1'))).toEqual(['.'])
  })

  it('an unresolved dependency still folds its specifier, from a workspace and from a package', () => {
    const ws = (spec: string) =>
      doc(`"": { "name": "ws", "dependencies": { "ghost": "${spec}" } }`, ``)
    expect(movedDirs(ws('^1'), ws('^2'))).toEqual(['.'])
    const pkg = (spec: string) =>
      doc(
        `"": { "name": "ws", "dependencies": { "x": "^1" } }`,
        `"x": ["x@1.0.0", "", { "dependencies": { "ghost": "${spec}" } }, "sha512-x"]`,
      )
    expect(movedDirs(pkg('^1'), pkg('^2'))).toEqual(['.'])
  })

  it("a workspace that depends on the root package folds the root's reach", () => {
    const text = (v: string) =>
      doc(
        `"": { "name": "ws", "dependencies": { "t": "^1" } }, "packages/a": { "name": "a", "dependencies": { "ws": "workspace:*" } }`,
        `"ws": ["ws@workspace:"], "a": ["a@workspace:packages/a"], "t": ["t@${v}", "", {}, "sha512-t${v}"]`,
      )
    expect(movedDirs(text('1.0.0'), text('1.0.1'))).toEqual(['.', 'packages/a'])
  })

  it('a workspace whose name a root package holds resolves under `./<name>`, where Bun nests its own', () => {
    // Bun 1.4.4 for a workspace named `ms` beside a root `ms@2.0.0`: no
    // root entry for the workspace, and what it nests sits under `./ms`.
    // Resolved from `ms`, its is-number was the root's, so a bump of its
    // own moved no key, here or in `a`, which links it.
    const text = (v: string) =>
      doc(
        `"": { "name": "ws", "dependencies": { "ms": "2.0.0" } },
    "packages/a": { "name": "a", "dependencies": { "ms": "workspace:*" } },
    "packages/c": { "name": "ms", "dependencies": { "is-number": "${v}" } }`,
        `"a": ["a@workspace:packages/a"],
    "is-number": ["is-number@6.0.0", "", {}, "sha512-n6"],
    "ms": ["ms@2.0.0", "", {}, "sha512-ms"],
    "./ms/is-number": ["is-number@${v}", "", {}, "sha512-n${v}"],
    "a/ms": ["ms@workspace:packages/c"],
    "a/ms/is-number": ["is-number@${v}", "", {}, "sha512-n${v}"]`,
      )
    expect(movedDirs(text('5.0.0'), text('7.0.0'))).toEqual(['packages/a', 'packages/c'])
  })

  it('a workspace dependency on the root package links the root (`root@root:`)', () => {
    // Bun 1.4.4 writes the root package as `name@root:`, not
    // `name@workspace:`, so the edge to it was dropped and a `^build`
    // ran before the root's.
    const text = doc(
      `"": { "name": "root", "dependencies": { "ms": "2.0.0" } },
    "packages/a": { "name": "a", "dependencies": { "root": "workspace:*" } }`,
      `"a": ["a@workspace:packages/a"],
    "ms": ["ms@2.0.0", "", {}, "sha512-ms"],
    "root": ["root@root:", {}]`,
    )
    expect(importerLinks(parseLockfile(text)).get('packages/a')).toEqual({
      deps: { root: '.' },
      peers: {},
    })
  })

  it("a package's optional dependency with no entry (another platform's) is no error, and its siblings still key (vercel/turborepo#10909)", () => {
    const text = (v: string) =>
      doc(
        `"": { "name": "ws" }, "packages/a": { "name": "a", "dependencies": { "x": "^1" } }`,
        `"a": ["a@workspace:packages/a"],
    "x": ["x@1.0.0", "", { "dependencies": { "y": "^1" }, "optionalDependencies": { "x-linux-arm64": "1.0.0" } }, "sha512-x"],
    "y": ["y@${v}", "", {}, "sha512-y${v}"]`,
      )
    expect(movedDirs(text('1.0.0'), text('1.0.1'))).toEqual(['packages/a'])
  })

  it('a bundled dependency nested under its package is the one it reaches, not the root one (vercel/turborepo#10915)', () => {
    // `oxide/@emnapi/core` is bundled inside oxide; a root `@emnapi/core`
    // at another version is a different package.
    const text = (nested: string, top: string) =>
      doc(
        `"": { "name": "ws" }, "packages/a": { "name": "a", "dependencies": { "oxide": "1.0.0" } },
    "packages/b": { "name": "b", "dependencies": { "@emnapi/core": "2.0.0" } }`,
        `"a": ["a@workspace:packages/a"], "b": ["b@workspace:packages/b"],
    "oxide": ["oxide@1.0.0", "", { "dependencies": { "@emnapi/core": "1.0.0" }, "bundled": true }, "sha512-ox"],
    "oxide/@emnapi/core": ["@emnapi/core@1.0.0", "", { "bundled": true }, "sha512-${nested}"],
    "@emnapi/core": ["@emnapi/core@2.0.0", "", {}, "sha512-${top}"]`,
      )
    expect(movedDirs(text('n1', 't1'), text('n2', 't1'))).toEqual(['packages/a'])
    expect(movedDirs(text('n1', 't1'), text('n1', 't2'))).toEqual(['packages/b'])
  })

  it("a GitHub dependency's 3-tuple is read: its commit and its dependencies key the workspace (vercel/turborepo#11268)", () => {
    // `[id, info, ref]`: no registry slot, the info object second.
    const text = (ref: string, store: string) =>
      doc(
        `"": { "name": "ws" }, "packages/a": { "name": "a", "dependencies": { "@t/react-store": "github:t/store#${ref}" } },
    "packages/b": { "name": "b" }`,
        `"a": ["a@workspace:packages/a"], "b": ["b@workspace:packages/b"],
    "@t/react-store": ["@t/react-store@github:t/store#${ref}", { "dependencies": { "@t/store": "0.7.0" } }, "t-store-${ref}"],
    "@t/store": ["@t/store@0.7.0", "", {}, "sha512-${store}"]`,
      )
    expect(movedDirs(text('24a971c', 's1'), text('9f00d1e', 's1'))).toEqual(['packages/a'])
    expect(movedDirs(text('24a971c', 's1'), text('24a971c', 's2'))).toEqual(['packages/a'])
  })

  it('a workspace named like a package another package nests: the nested one moves only who reaches it (vercel/turborepo#14871)', () => {
    // Turbo's bun-v2-workspace-name-shadow fixture: workspace `ms`, and
    // `debug/ms` from npm under debug. web links the workspace `ms`.
    const text = (v: string) =>
      doc(
        `"": { "name": "root" },
    "apps/web": { "name": "web", "dependencies": { "debug": "4.4.3", "ms": "workspace:*" } },
    "packages/ms": { "name": "ms", "version": "0.0.0-local" }`,
        `"debug": ["debug@4.4.3", "", { "dependencies": { "ms": "^2.1.3" } }, "sha512-debug"],
    "ms": ["ms@workspace:packages/ms"],
    "web": ["web@workspace:apps/web"],
    "debug/ms": ["ms@${v}", "", {}, "sha512-ms${v}"]`,
        `\n  "configVersion": 1,`,
      )
    expect(importerLinks(parseLockfile(text('2.1.3'))).get('apps/web')).toEqual({
      deps: { ms: 'packages/ms' },
      peers: {},
    })
    expect(movedDirs(text('2.1.3'), text('2.1.4'))).toEqual(['apps/web'])
  })

  it('a dependency named again as `workspace:` links the workspace, not the npm copy', () => {
    // Bun 1.4.5 links packages/ms for web (isolated linker): read by the
    // published range, web had no edge to it and built before it.
    const text = (section: string) =>
      doc(
        `"": { "name": "root" },
    "apps/web": { "name": "web", "dependencies": { "ms": "^2.0.0" }, "${section}": { "ms": "workspace:*" } },
    "packages/ms": { "name": "ms", "version": "3.0.0" }`,
        `"ms": ["ms@workspace:packages/ms"],
    "web": ["web@workspace:apps/web"],
    "web/ms": ["ms@2.1.3", "", {}, "sha512-ms"]`,
        `\n  "configVersion": 1,`,
      )
    for (const section of ['devDependencies', 'optionalDependencies'])
      expect(importerLinks(parseLockfile(text(section))).get('apps/web')?.deps).toEqual({
        ms: 'packages/ms',
      })
    // CONTROL: two ranges on the registry are no link.
    const npm = text('devDependencies').replaceAll('workspace:*', '^2.1.0')
    expect(importerLinks(parseLockfile(npm)).get('apps/web')?.deps).toEqual({})
  })

  it("a git dependency's short tuple: its commit and its own dependencies move what reaches it", () => {
    // Bun 1.4 writes a git package as `[id, { deps }, commit]`: no registry
    // field, so the metadata is the second slot, not the third.
    const text = (commit: string, ms: string) =>
      doc(
        `"": { "name": "ws" }, "packages/a": { "name": "a", "dependencies": { "debug": "github:debug-js/debug#4.3.4" } }`,
        `"a": ["a@workspace:packages/a"],
    "debug": ["debug@github:debug-js/debug#${commit}", { "dependencies": { "ms": "2.1.2" } }, "debug-js-debug-${commit}"],
    "ms": ["ms@${ms}", "", {}, "sha512-ms${ms}"]`,
      )
    expect(movedDirs(text('6add244', '2.1.2'), text('7bbe001', '2.1.2'))).toEqual(['packages/a'])
    expect(movedDirs(text('6add244', '2.1.2'), text('6add244', '2.1.3'))).toEqual(['packages/a'])
  })

  it('an npm alias resolves by the name it is installed under', () => {
    // `"alias-dev": "npm:typescript@5.0.4"` installs at `alias-dev`; the
    // entry's id names the real package.
    const text = (v: string) =>
      doc(
        `"": { "name": "ws" }, "packages/a": { "name": "a", "dependencies": { "alias-dev": "npm:typescript@${v}" } }`,
        `"a": ["a@workspace:packages/a"],
    "alias-dev": ["typescript@${v}", "", {}, "sha512-ts${v}"]`,
      )
    expect(movedDirs(text('5.0.4'), text('5.0.5'))).toEqual(['packages/a'])
  })

  it('an entry that is not a package tuple is passed over, not a crash', () => {
    const text = doc(`"": { "name": "ws" }`, `"odd": 5, "also": [7]`)
    expect([...digests(text).keys()]).toEqual(['.'])
  })
})

describe('bun()', () => {
  it('refuses an unknown scope', () => {
    expect(() => bun({ scope: 'file' as never })).toThrow(
      /bun\(\) option "scope" must be 'project' or 'workspace', got/,
    )
  })

  it('a lockfile it cannot read names the file ONCE and says what fixes it', () => {
    // The parsers name their own file, and the plugin prefixed it again:
    // "bun.lock: bun.lock: Failed to parse JSONC" reached the user twice
    // over, with no remedy (2026-09-20). Refusing is right — the
    // alternative to reading the lockfile is a WRONG key — so the message
    // is the whole of what the adopter gets.
    expect(bun().fingerprint?.files).toEqual(['bun.lock', 'bunfig.toml', '.npmrc'])
    let message = ''
    try {
      ;(
        bun() as unknown as { fingerprint: { affected: (c: unknown, x: unknown) => unknown } }
      ).fingerprint.affected(
        {
          file: 'bun.lock',
          before: new TextEncoder().encode('{ not a lockfile'),
          after: new TextEncoder().encode('{ not a lockfile'),
        },
        { workspaceRoot: '/w', cacheDir: '/c', warn() {}, projects: [] },
      )
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('bun.lock: ')
    expect(message.match(/bun\.lock:/g)?.length).toBe(1)
    expect(message).toContain('regenerate it with `bun install`')
  })
})

describe('vx run with bun() declared', () => {
  let root: string
  const BUILD =
    "export default { tasks: { build: { exec: { command: 'echo built' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n"

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-bun-'))
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'] }),
    )
    for (const name of ['a', 'b', 'c']) {
      const dir = path.join(root, 'packages', name)
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
      await writeFile(path.join(dir, 'src', 'index.js'), `// ${name}\n`)
      await writeFile(path.join(dir, 'vx.config.mjs'), BUILD)
    }
    await writeFile(path.join(root, 'bun.lock'), lock())
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const hashes = async (): Promise<Record<string, string>> => {
    const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
    return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.hash]))
  }

  it('a hoisted bump re-keys only the projects that reach it', async () => {
    const before = await hashes()
    const first = await run({ cwd: root, tasks: ['build'], log: silent(), handleSignals: false })
    expect(first.ok).toBe(true)
    await writeFile(path.join(root, 'bun.lock'), lock({ bar: '2.0.1' }))
    const after = await hashes()
    expect(after['a#build']).not.toBe(before['a#build'])
    expect(after['b#build']).toBe(before['b#build'])
    expect(after['c#build']).toBe(before['c#build'])
    const second = await run({ cwd: root, tasks: ['build'], log: silent(), handleSignals: false })
    expect(Object.fromEntries(second.outcomes.map((o) => [o.node.id, o.status]))).toEqual({
      'a#build': 'success',
      'b#build': 'cache-hit',
      'c#build': 'cache-hit',
    })
  })

  it('a root devDependency bump re-keys and selects every project: the root `.bin` is on every PATH', async () => {
    // The root package's tools run from the root `node_modules/.bin`,
    // which core puts on every task's PATH, and Node resolution walks up
    // to the root `node_modules`: a bump that moved no project's key
    // replayed the old tool's output (nx#36415 class, 2026-09-24).
    const plan = async () => {
      const p = await planRun({ cwd: root, tasks: ['build'], log: silent() })
      return Object.fromEntries(p.tasks.map((t) => [t.node.id, t.hash]))
    }
    commitAll(root)
    const before = await plan()
    // CONTROL: a package only `a` reaches still moves only a's key.
    await writeFile(path.join(root, 'bun.lock'), lock({ bar: '2.0.1' }))
    expect(moved(before, await plan())).toEqual(['a#build'])
    expect(affectedIds(root, 'build')).toEqual(['a#build'])
    await writeFile(path.join(root, 'bun.lock'), lock({ ts: '5.1.0' }))
    expect(moved(before, await plan())).toEqual(['a#build', 'b#build', 'c#build'])
    expect(affectedIds(root, 'build')).toEqual(['a#build', 'b#build', 'c#build'])
  })

  // Item 1014 through the plugin: the parser's rows hand `files` in by
  // hand, and dropping the wiring that asks the claim for them (a sweep
  // mutant of index.ts) kept every key when the patch was edited.
  it('an edit to a patch file bun.lock names re-keys the project reaching it', async () => {
    await mkdir(path.join(root, 'patches'), { recursive: true })
    await writeFile(path.join(root, 'patches', 'bar.patch'), 'v1\n')
    await writeFile(
      path.join(root, 'bun.lock'),
      lock({ top: '"patchedDependencies": { "bar@2.0.0": "patches/bar.patch" },' }),
    )
    const before = await hashes()
    await writeFile(path.join(root, 'patches', 'bar.patch'), 'v2\n')
    expect(moved(before, await hashes())).toEqual(['a#build'])
  })

  // The same edit selected every project: core saw a patch bun.lock names
  // change and could not ask bun() about it, while only `a`'s key moved
  // (Growth, bun-patch-affected-all.sh).
  it('`--affected` after a patch edit selects only the project reaching it', async () => {
    await mkdir(path.join(root, 'patches'), { recursive: true })
    await writeFile(path.join(root, 'patches', 'bar.patch'), 'v1\n')
    await writeFile(
      path.join(root, 'bun.lock'),
      lock({ top: '"patchedDependencies": { "bar@2.0.0": "patches/bar.patch" },' }),
    )
    const before = await hashes()
    commitAll(root)
    await writeFile(path.join(root, 'patches', 'bar.patch'), 'v2\n')
    expect(moved(before, await hashes())).toEqual(['a#build'])
    expect(affectedIds(root, 'build')).toEqual(['a#build'])
  })

  it('`--affected` selects the projects the bump reaches', async () => {
    commitAll(root)
    await writeFile(path.join(root, 'bun.lock'), lock({ baz: '3.0.1' }))
    const r = Bun.spawnSync({
      cmd: [process.execPath, CORE_BIN, 'run', 'build', '--affected=HEAD'],
      cwd: root,
      env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
    })
    const out = new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr)
    expect(r.exitCode).toBe(0)
    expect(out).toContain('2 in run · 3 total')
    expect(out).not.toContain('a#build')
  })
})

describe('bun.lock top-level field order', () => {
  // The install-wide fields were folded as written, so the same lockfile
  // with `trustedDependencies` before `configVersion` (a Bun writer that
  // orders them anew) re-keyed every project with nothing changed.
  it('does not move a digest', () => {
    const body = (fields: string) => `{
  "lockfileVersion": 1,
  ${fields}
  "workspaces": { "": { "name": "r", "dependencies": { "ms": "2.1.3" } } },
  "packages": { "ms": ["ms@2.1.3", "", {}, "sha512-ms"] }
}`
    const a = importerDigests(
      parseLockfile(body('"configVersion": 1, "trustedDependencies": ["ms"],')),
    )
    const b = importerDigests(
      parseLockfile(body('"trustedDependencies": ["ms"], "configVersion": 1,')),
    )
    expect(b.get('.')).toBe(a.get('.'))
    // CONTROL: a changed value moves it.
    const c = importerDigests(
      parseLockfile(body('"configVersion": 2, "trustedDependencies": ["ms"],')),
    )
    expect(c.get('.')).not.toBe(a.get('.'))
  })
})
