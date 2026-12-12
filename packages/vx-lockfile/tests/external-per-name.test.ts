// `inputs.external` across the four parsers: each declared name keys what
// it alone reaches, so a bump moves only the names whose closure holds it,
// and what every name shares (`install`) moves with none of them. `c`
// declares the workspace `b` (which reaches y) and x. Shapes as in
// closure-per-project.test.ts.
import { expect, it } from 'bun:test'
import * as bun from '../src/bun.js'
import * as npm from '../src/npm.js'
import * as pnpm from '../src/pnpm.js'
import * as yarn from '../src/yarn.js'

/** `cx`: the range c declares for x (default `^1.0.0`, a's too). */
type V = { x: string; y: string; cx?: string }

const pnpmLock = ({ x, y, cx = '^1.0.0' }: V) => `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .: {}
  packages/a:
    dependencies:
      x:
        specifier: ^1.0.0
        version: ${x}
  packages/b:
    dependencies:
      y:
        specifier: ^1.0.0
        version: ${y}
  packages/c:
    dependencies:
      b:
        specifier: workspace:*
        version: link:../b
      x:
        specifier: ${cx}
        version: ${x}
packages:
  x@${x}:
    resolution: {integrity: sha512-x${x}}
  y@${y}:
    resolution: {integrity: sha512-y${y}}
snapshots:
  x@${x}: {}
  y@${y}: {}
`

const bunLock = ({ x, y, cx = '^1.0.0' }: V) => `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root" },
    "packages/a": { "name": "a", "dependencies": { "x": "^1.0.0" } },
    "packages/b": { "name": "b", "dependencies": { "y": "^1.0.0" } },
    "packages/c": { "name": "c", "dependencies": { "b": "workspace:*", "x": "${cx}" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "b": ["b@workspace:packages/b"],
    "c": ["c@workspace:packages/c"],
    "x": ["x@${x}", "", {}, "sha512-x${x}"],
    "y": ["y@${y}", "", {}, "sha512-y${y}"],
  }
}`

const npmLock = ({ x, y, cx = '^1.0.0' }: V) =>
  JSON.stringify({
    name: 'root',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'root', workspaces: ['packages/*'] },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/b': { resolved: 'packages/b', link: true },
      'node_modules/c': { resolved: 'packages/c', link: true },
      'node_modules/x': { version: x, resolved: `https://r/x-${x}.tgz`, integrity: `sha512-x${x}` },
      'node_modules/y': { version: y, resolved: `https://r/y-${y}.tgz`, integrity: `sha512-y${y}` },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { x: '^1.0.0' } },
      'packages/b': { name: 'b', version: '1.0.0', dependencies: { y: '^1.0.0' } },
      'packages/c': { name: 'c', version: '1.0.0', dependencies: { b: '*', x: cx } },
    },
  })

const yarnLock = ({ x, y, cx = '^1.0.0' }: V) => `__metadata:
  version: 8
  cacheKey: 10c0

"a@workspace:packages/a":
  version: 0.0.0-use.local
  resolution: "a@workspace:packages/a"
  dependencies:
    x: "npm:^1.0.0"
  languageName: unknown
  linkType: soft

"b@workspace:*, b@workspace:packages/b":
  version: 0.0.0-use.local
  resolution: "b@workspace:packages/b"
  dependencies:
    y: "npm:^1.0.0"
  languageName: unknown
  linkType: soft

"c@workspace:packages/c":
  version: 0.0.0-use.local
  resolution: "c@workspace:packages/c"
  dependencies:
    b: "workspace:*"
    x: "npm:${cx}"
  languageName: unknown
  linkType: soft

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
  languageName: unknown
  linkType: soft

"x@npm:^1.0.0${cx === '^1.0.0' ? '' : `, x@npm:${cx}`}":
  version: ${x}
  resolution: "x@npm:${x}"
  checksum: 10c0/x${x}
  languageName: node
  linkType: hard

"y@npm:^1.0.0":
  version: ${y}
  resolution: "y@npm:${y}"
  checksum: 10c0/y${y}
  languageName: node
  linkType: hard
`

type External = ReadonlyMap<string, { install: string; names: ReadonlyMap<string, string> }>

const PARSERS: [string, (v: V) => External | undefined][] = [
  ['pnpm', (v) => pnpm.importerExternal(pnpm.parseLockfile(pnpmLock(v)))],
  ['bun', (v) => bun.importerExternal(bun.parseLockfile(bunLock(v)))],
  ['npm', (v) => npm.importerExternal(npm.parseLockfile(npmLock(v)))],
  ['yarn', (v) => yarn.importerExternal(yarn.parseLockfile(yarnLock(v)))],
]

const BASE: V = { x: '1.0.0', y: '1.0.0' }

/** c's parts that moved under `bump`: its names, and '' for install. */
const moved = (external: (v: V) => External | undefined, bump: Partial<V>) => {
  const a = external(BASE)!.get('packages/c')!
  const b = external({ ...BASE, ...bump })!.get('packages/c')!
  expect([...a.names.keys()].sort()).toEqual(['b', 'x'])
  return [
    ...(a.install === b.install ? [] : ['']),
    ...[...a.names.keys()].filter((n) => a.names.get(n) !== b.names.get(n)),
  ].sort()
}

it.each(PARSERS)('%s: a bump moves only the names whose closure holds it', (_, external) => {
  expect(moved(external, { y: '1.0.1' })).toEqual(['b'])
  expect(moved(external, { x: '1.0.1' })).toEqual(['x'])
})

// Yarn's workspace entry lists its dependencies' ranges: read whole into
// what every name shares, a range edit re-keyed `external: []` and every
// other name of the workspace (2026-12-12).
it.each(PARSERS)('%s: a range edit moves no other name, nor what they share', (_, external) => {
  // What a name resolves to is keyed, not its range's text: changesets
  // rewriting a range bumped nothing installed (2026-12-12, yarn keyed it).
  expect(moved(external, { cx: '~1.0.0' })).toEqual([])
})

it.each(PARSERS)('%s: CONTROL: no bump moves nothing', (_, external) => {
  expect(moved(external, {})).toEqual([])
})

it.each(PARSERS)('%s: every importer is listed with its declared names', (_, external) => {
  const e = external(BASE)!
  expect([...e.keys()].sort()).toEqual(['.', 'packages/a', 'packages/b', 'packages/c'])
  expect([...e.get('packages/a')!.names.keys()]).toEqual(['x'])
  expect([...e.get('.')!.names.keys()]).toEqual([])
})

it("yarn 1 records no workspace's dependencies: no names", () => {
  const classic = `# yarn lockfile v1


x@^1.0.0:
  version "1.0.0"
  resolved "https://r/x-1.0.0.tgz#abc"
  integrity sha512-x
`
  expect(yarn.importerExternal(yarn.parseLockfile(classic))).toBeUndefined()
})

it("bun: a third workspace adding a file: dependency moves no other's name", () => {
  const lock = (bDeps: string, bEntry: string) => `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root" },
    "packages/a": { "name": "a", "version": "0.0.0", "dependencies": { "x": "file:../../vendor/x" } },
    "packages/b": { "name": "b", "version": "0.0.0"${bDeps} },
    "packages/c": { "name": "c", "version": "0.0.0", "dependencies": { "x": "file:../../vendor/x" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "b": ["b@workspace:packages/b"],
    "c": ["c@workspace:packages/c"],
    "a/x": ["x@file:vendor/x", {}],${bEntry}
    "c/x": ["x@file:vendor/x", {}],
  }
}`
  const parts = (text: string) => {
    const l = bun.parseLockfile(text)
    const files = new Map(bun.fileDeps(l).map((dir) => [dir, 'h']))
    return bun.importerExternal(l, files)!
  }
  const before = parts(lock('', ''))
  const after = parts(
    lock(
      ', "dependencies": { "x": "file:../../vendor/x" }',
      '\n    "b/x": ["x@file:vendor/x", {}],',
    ),
  )
  for (const dir of ['packages/a', 'packages/c'])
    expect(after.get(dir)!.names.get('x')).toBe(before.get(dir)!.names.get('x'))
})

// With the lists out of what names share, each name keys its own lists: the
// merged ranges keep one per name, so a peer beside a dependency hid the
// dependency's range, and a move between lists changed no part.
it('yarn: a name keys which lists hold it, and the dependency a peer sits beside', () => {
  const c = (lists: string) =>
    yarnLock(BASE)
      .replace('    b: "workspace:*"\n    x: "npm:^1.0.0"\n', `    b: "workspace:*"\n${lists}`)
      .replace(
        '"y@npm:^1.0.0":',
        '"x@npm:^2.0.0":\n  version: 2.0.0\n  resolution: "x@npm:2.0.0"\n  checksum: 10c0/x2\n  languageName: node\n  linkType: hard\n\n"y@npm:^1.0.0":',
      )
  const x = (text: string) =>
    yarn.importerExternal(yarn.parseLockfile(text))!.get('packages/c')!.names.get('x')
  const both = (dep: string) => c(`    x: "${dep}"\n  peerDependencies:\n    x: "^1.0.0"\n`)
  // Yarn installs the dependency's 2.0.0; the peer's range resolved 1.0.0.
  expect(x(both('npm:^1.0.0'))).not.toBe(x(both('npm:^2.0.0')))
  expect(x(c('    x: "npm:^1.0.0"\n'))).not.toBe(x(c('  peerDependencies:\n    x: "npm:^1.0.0"\n')))
  expect(x(both('npm:^1.0.0'))).toBe(x(both('npm:^1.0.0')))
})

// The same for the project's whole digest (no `inputs.external`): a range
// that lands where it did moves no project, as with pnpm, bun and npm.
it('yarn: a range edit that resolves the same moves no workspace digest', () => {
  const digests = (v: V) => yarn.importerDigests(yarn.parseLockfile(yarnLock(v)))
  const before = digests(BASE)
  const after = digests({ ...BASE, cx: '~1.0.0' })
  expect(yarnLock({ ...BASE, cx: '~1.0.0' })).toContain('x: "npm:~1.0.0"')
  for (const [dir, d] of before) expect([dir, after.get(dir)]).toEqual([dir, d])
  // CONTROL: a bump of what it lands on moves it.
  expect(digests({ ...BASE, x: '1.0.1' }).get('packages/c')).not.toBe(before.get('packages/c'))
})

// A range the file keys no descriptor for (a root `resolutions` override)
// reaches every entry of its name: there the range is what tells one
// install from another, so it is keyed.
it('yarn: an unkeyed range still keys its text', () => {
  const unkeyed = (range: string) =>
    yarnLock(BASE).replace(
      '    b: "workspace:*"\n    x: "npm:^1.0.0"\n',
      `    b: "workspace:*"\n    x: "${range}"\n`,
    )
  const parts = (range: string) => {
    const l = yarn.parseLockfile(unkeyed(range))
    return [
      yarn.importerDigests(l).get('packages/c'),
      yarn.importerExternal(l)!.get('packages/c')!.names.get('x'),
    ]
  }
  const [d3, x3] = parts('npm:^3.0.0')
  const [d4, x4] = parts('npm:^4.0.0')
  expect(d3).not.toBe(d4)
  expect(x3).not.toBe(x4)
  expect(parts('npm:^3.0.0')).toEqual([d3, x3])
})

// A name in both lists at two ranges: Yarn installs the dependency's, and
// the peer's still reaches what it names.
it('yarn: a peer beside a dependency at another range keys both', () => {
  const lock = (x: string) =>
    yarnLock({ ...BASE, x })
      .replace(
        '    b: "workspace:*"\n    x: "npm:^1.0.0"\n',
        '    b: "workspace:*"\n    x: "npm:^2.0.0"\n  peerDependencies:\n    x: "^1.0.0"\n',
      )
      .replace(
        '"y@npm:^1.0.0":',
        '"x@npm:^2.0.0":\n  version: 2.0.0\n  resolution: "x@npm:2.0.0"\n  checksum: 10c0/x2\n  languageName: node\n  linkType: hard\n\n"y@npm:^1.0.0":',
      )
  const c = (x: string) => yarn.importerDigests(yarn.parseLockfile(lock(x))).get('packages/c')
  expect(c('1.0.0')).not.toBe(c('1.0.1'))
})
