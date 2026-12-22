// A `git pull` that brings a lockfile change, run with no install: the key
// folds the new lockfile, the task builds against the old node_modules,
// and the output saved under the new key replays after the install. Each
// manager's run refuses until the install, judged as cheaply as pnpm judges
// it before `pnpm run`: its own install record against the lockfile, read
// only when the lockfile is newer. The files are what real installs wrote
// (bun 1.4.4, pnpm 10.9, npm 10, yarn 1.22 and 4.19), cut to `a` depending
// on is-number.
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { bun, npm, pnpm, yarn } from '../src/index.js'
import { lockedKey } from './helpers/key.js'

let root: string
let cacheDir: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-installed-'))
  cacheDir = path.join(root, '.vx', 'cache')
  await mkdir(path.join(root, 'packages', 'a'), { recursive: true })
  await mkdir(cacheDir, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function write(files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), text)
  }
}

/** Dates `files` a minute back: written before what a test writes next. */
async function aged(...files: string[]): Promise<void> {
  const past = new Date(Date.now() - 60_000)
  for (const f of files) await utimes(path.join(root, f), past, past)
}

/** The run's refusal for a task of `a`, or `ok`. */
async function run(plugin: ReturnType<typeof bun>): Promise<string> {
  try {
    await lockedKey(plugin, root, cacheDir, path.join(root, 'packages/a'))
    return 'ok'
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

const refused = (lockFile: string, mismatch: string, manager: string): string =>
  `node_modules was installed from a different ${lockFile} (${mismatch}) — run \`${manager} install\``

const MANIFESTS = {
  'package.json': '{ "name": "root", "private": true, "workspaces": ["packages/*"] }',
  'packages/a/package.json':
    '{ "name": "a", "version": "1.0.0", "dependencies": { "is-number": "7.0.0" } }',
}
const pkg = (v: string): string => `{ "name": "is-number", "version": "${v}" }`

const npmLock = (v: string): string => `{
  "name": "root",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": { "name": "root", "workspaces": ["packages/*"] },
    "node_modules/a": { "resolved": "packages/a", "link": true },
    "node_modules/is-number": { "version": "${v}", "resolved": "https://registry.npmjs.org/is-number/-/is-number-${v}.tgz", "integrity": "sha512-${v}" },
    "packages/a": { "version": "1.0.0", "dependencies": { "is-number": "${v}" } }
  }
}
`
/** npm's hidden lockfile: the lockfile's entries as installed, no root. */
const npmRecord = (v: string): string => {
  const lock = JSON.parse(npmLock(v))
  delete lock.packages['']
  return JSON.stringify(lock)
}

describe('npm(): node_modules/.package-lock.json', () => {
  it('reads nothing while the lockfile is no newer than the record', async () => {
    await write({ ...MANIFESTS, 'package-lock.json': npmLock('7.0.0') })
    await aged('package-lock.json')
    await write({ 'node_modules/.package-lock.json': 'not json' })
    expect(await run(npm())).toBe('ok')
    // CONTROL: a lockfile written after the record is compared with it.
    await write({ 'package-lock.json': npmLock('7.0.0') })
    expect(await run(npm())).toContain('node_modules/.package-lock.json: cannot be read')
  })

  it('refuses a pulled bump until the install', async () => {
    await write({ ...MANIFESTS, 'node_modules/.package-lock.json': npmRecord('7.0.0') })
    await aged('node_modules/.package-lock.json')
    await write({ 'package-lock.json': npmLock('7.0.1') })
    expect(await run(npm())).toBe(
      refused(
        'package-lock.json',
        'node_modules/is-number is 7.0.0, the lockfile names 7.0.1',
        'npm',
      ),
    )
    await write({ 'node_modules/.package-lock.json': npmRecord('7.0.1') })
    expect(await run(npm())).toBe('ok')
  })

  it('refuses a package the lockfile no longer lists, and takes a checkout of the same lockfile', async () => {
    const extra = JSON.parse(npmRecord('7.0.0'))
    extra.packages['node_modules/left'] = { version: '1.0.0' }
    await write({ ...MANIFESTS, 'node_modules/.package-lock.json': JSON.stringify(extra) })
    await aged('node_modules/.package-lock.json')
    await write({ 'package-lock.json': npmLock('7.0.0') })
    expect(await run(npm())).toBe(
      refused(
        'package-lock.json',
        'node_modules/left is installed, and the lockfile does not list it',
        'npm',
      ),
    )
    await write({ 'node_modules/.package-lock.json': npmRecord('7.0.0') })
    await aged('node_modules/.package-lock.json')
    // A checkout that rewrote the lockfile as it was: newer, the same entries.
    await write({ 'package-lock.json': npmLock('7.0.0') })
    expect(await run(npm())).toBe('ok')
  })

  // A changesets bump the lockfile missed: `npm ci` records the workspace's
  // own version, which no install of a package is.
  it("takes a workspace's own version the lockfile missed", async () => {
    const record = npmRecord('7.0.0').replace('"version":"1.0.0"', '"version":"1.0.1"')
    await write({ ...MANIFESTS, 'node_modules/.package-lock.json': record })
    await aged('node_modules/.package-lock.json')
    await write({ 'package-lock.json': npmLock('7.0.0') })
    expect(await run(npm())).toBe('ok')
  })

  // npm 12's install-strategy=linked records each package once under
  // node_modules/.store: there the install is its set of name@version.
  it('reads an install-strategy=linked record by name and version', async () => {
    const store = (v: string): string => `node_modules/.store/is-number@${v}-9C8BjRcRzDOrS4TE11sgJQ`
    const record = (v: string): string =>
      JSON.stringify({
        packages: {
          'packages/a': { version: '1.0.0', dependencies: { 'is-number': v } },
          'packages/a/node_modules/is-number': {
            resolved: `${store(v)}/node_modules/is-number`,
            link: true,
          },
          [`${store(v)}/node_modules/is-number`]: { version: v },
        },
      })
    await write({ ...MANIFESTS, 'node_modules/.package-lock.json': record('7.0.0') })
    await aged('node_modules/.package-lock.json')
    await write({ 'package-lock.json': npmLock('7.0.0') })
    expect(await run(npm())).toBe('ok')
    await write({ 'package-lock.json': npmLock('7.0.1') })
    expect(await run(npm())).toBe(
      refused(
        'package-lock.json',
        'is-number@7.0.0 is installed, and the lockfile does not list it',
        'npm',
      ),
    )
  })
})

const pnpmLock = (number: string, odd = '3.0.1'): string => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/a:
    dependencies:
      is-odd:
        specifier: ${odd}
        version: ${odd}

packages:

  is-number@${number}:
    resolution: {integrity: sha512-${number}}

  is-odd@${odd}:
    resolution: {integrity: sha512-odd${odd}}

snapshots:

  is-number@${number}: {}

  is-odd@${odd}:
    dependencies:
      is-number: ${number}
`
const PNPM = {
  ...MANIFESTS,
  'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  'packages/a/package.json': '{ "name": "a", "dependencies": { "is-odd": "3.0.1" } }',
}

describe('npm(): a run its own install starts', () => {
  const KEYS = ['npm_lifecycle_event', 'npm_command'] as const
  const saved = KEYS.map((k) => process.env[k])
  afterEach(() => {
    KEYS.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]
      else process.env[k] = saved[i]
    })
  })

  // npm writes its record after the workspaces' scripts: `prepare: vx run
  // build` was refused on every pulled bump, and npm rolled the install back.
  it('is not held to the record npm has yet to write', async () => {
    await write({ ...MANIFESTS, 'node_modules/.package-lock.json': npmRecord('7.0.0') })
    await aged('node_modules/.package-lock.json')
    await write({ 'package-lock.json': npmLock('7.0.1') })
    const from = async (event: string, command: string): Promise<string> => {
      process.env['npm_lifecycle_event'] = event
      process.env['npm_command'] = command
      return run(npm())
    }
    for (const event of ['prepare', 'postinstall']) expect(await from(event, 'install')).toBe('ok')
    // CONTROL: the same script run by hand, and any other script.
    for (const [event, command] of [
      ['prepare', 'run-script'],
      ['prepare', 'run'],
      ['build', 'run-script'],
      ['prepare', 'publish'],
    ] as const)
      expect(await from(event, command)).toContain('node_modules/is-number is 7.0.0')
  })
})

describe('pnpm(): node_modules/.pnpm/lock.yaml', () => {
  // The record names peer variants and a v13 lockfile does not: a variant
  // read otherwise refused every run, and no install rewrote the record.
  it('compares a v13 lockfile by version, not by peer variant', async () => {
    const v13 = (number: string): string => `{
  "lockfileVersion": "13.0",
  "projects": { ".": {}, "packages/a": { "dependencies": { "is-odd": "3.0.1" } } },
  "packages": {
    "is-number@${number}": { "integrity": "sha512-${number}" },
    "is-odd@3.0.1": { "integrity": "sha512-odd3.0.1", "dependencies": { "is-number": "${number}" } },
  },
}
`
    const record = pnpmLock('6.0.0')
      .replace('version: 3.0.1', 'version: 3.0.1(peer@1.0.0)')
      .replace('is-odd@3.0.1:\n    dependencies', 'is-odd@3.0.1(peer@1.0.0):\n    dependencies')
    await write({ ...PNPM, 'node_modules/.pnpm/lock.yaml': record })
    await aged('node_modules/.pnpm/lock.yaml')
    await write({ 'pnpm-lock.yaml': v13('6.0.0') })
    expect(await run(pnpm())).toBe('ok')
    // One more dependency under the same version (`packageExtensions`).
    await write({
      'pnpm-lock.yaml': v13('6.0.0').replace(
        '"is-number": "6.0.0" }',
        '"is-number": "6.0.0", "left": "1.0.0" }',
      ),
    })
    expect(await run(pnpm())).toContain("is-odd@3.0.1(peer@1.0.0)'s dependencies are not the ones")
    await write({ 'pnpm-lock.yaml': v13('6.0.1') })
    expect(await run(pnpm())).toContain('node_modules was installed from a different pnpm-lock')
  })

  it('refuses a pulled bump of a direct dependency until the install', async () => {
    await write({ ...PNPM, 'node_modules/.pnpm/lock.yaml': pnpmLock('6.0.0', '3.0.0') })
    await aged('node_modules/.pnpm/lock.yaml')
    await write({ 'pnpm-lock.yaml': pnpmLock('6.0.0') })
    expect(await run(pnpm())).toBe(
      refused('pnpm-lock.yaml', "packages/a's is-odd is 3.0.0, the lockfile names 3.0.1", 'pnpm'),
    )
    await write({ 'node_modules/.pnpm/lock.yaml': pnpmLock('6.0.0') })
    expect(await run(pnpm())).toBe('ok')
  })

  it('refuses a pulled bump of a transitive dependency', async () => {
    await write({ ...PNPM, 'node_modules/.pnpm/lock.yaml': pnpmLock('6.0.0') })
    await aged('node_modules/.pnpm/lock.yaml')
    await write({ 'pnpm-lock.yaml': pnpmLock('6.0.1') })
    expect(await run(pnpm())).toBe(
      refused(
        'pnpm-lock.yaml',
        "is-odd@3.0.1's dependencies are not the ones the lockfile names",
        'pnpm',
      ),
    )
  })

  // `pnpm add` keeps the package it replaced in the record until a plain
  // install: only what an importer reaches counts.
  it('takes a recorded package no importer reaches', async () => {
    const record = `${pnpmLock('6.0.0')}
  left@1.0.0: {}
`
    await write({ ...PNPM, 'node_modules/.pnpm/lock.yaml': record })
    await aged('node_modules/.pnpm/lock.yaml')
    await write({ 'pnpm-lock.yaml': pnpmLock('6.0.0') })
    expect(await run(pnpm())).toBe('ok')
  })
})

const yarnClassic = (v: string): string => `# yarn lockfile v1


is-number@${v}:
  version "${v}"
  resolved "https://registry.yarnpkg.com/is-number/-/is-number-${v}.tgz#${v}"
  integrity sha512-${v}
`
const integrity = (v: string, flags: string[] = []): string =>
  JSON.stringify({
    flags,
    topLevelPatterns: ['a@1.0.0', `is-number@${v}`],
    lockfileEntries: {
      [`is-number@${v}`]: `https://registry.yarnpkg.com/is-number/-/is-number-${v}.tgz#${v}`,
    },
  })

const yarnBerry = (v: string): string => `__metadata:
  version: 8
  cacheKey: 10c0

"a@workspace:packages/a":
  version: 0.0.0-use.local
  resolution: "a@workspace:packages/a"
  dependencies:
    is-number: "npm:${v}"
  languageName: unknown
  linkType: soft

"is-number@npm:${v}":
  version: ${v}
  resolution: "is-number@npm:${v}"
  checksum: 10c0/${v}
  languageName: node
  linkType: hard

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
  languageName: unknown
  linkType: soft
`
/** Yarn 4's install state as far as the check reads it: the lockfile's checksum, gzipped. */
const installState = (lock: string): Uint8Array => {
  const sum = new Bun.CryptoHasher('sha512').update('3').update(lock).digest('hex')
  return Bun.gzipSync(new TextEncoder().encode(`o"\x10lockFileChecksum"\x80${sum}`))
}

describe('yarn(): node_modules/.yarn-integrity (1), .yarn/install-state.gz (2+)', () => {
  it('refuses a Yarn 1 entry the lockfile resolves elsewhere, until the install', async () => {
    await write({ ...MANIFESTS, 'node_modules/.yarn-integrity': integrity('7.0.0') })
    await aged('node_modules/.yarn-integrity')
    await write({
      'yarn.lock': yarnClassic('7.0.0').replace(
        'is-number-7.0.0.tgz#7.0.0',
        'is-number-7.0.0.tgz#x',
      ),
    })
    expect(await run(yarn())).toContain(
      'is-number@7.0.0 is installed from https://registry.yarnpkg.com/is-number/-/is-number-7.0.0.tgz#7.0.0',
    )
    await write({ 'yarn.lock': yarnClassic('7.0.0') })
    expect(await run(yarn())).toBe('ok')
  })

  it('refuses an entry Yarn 1 did not install, but not under --production', async () => {
    await write({ ...MANIFESTS, 'node_modules/.yarn-integrity': integrity('7.0.0') })
    await aged('node_modules/.yarn-integrity')
    await write({ 'yarn.lock': yarnClassic('7.0.0') + yarnClassic('6.0.0').split('\n\n\n')[1] })
    expect(await run(yarn())).toBe(refused('yarn.lock', 'is-number@6.0.0 is not installed', 'yarn'))
    await write({ 'node_modules/.yarn-integrity': integrity('7.0.0', ['production']) })
    await aged('node_modules/.yarn-integrity')
    await write({ 'yarn.lock': yarnClassic('7.0.0') + yarnClassic('6.0.0').split('\n\n\n')[1] })
    expect(await run(yarn())).toBe('ok')
  })

  it('refuses Yarn 2+ while its install state names another yarn.lock', async () => {
    await write({ ...MANIFESTS, '.yarn/install-state.gz': installState(yarnBerry('7.0.0')) })
    await aged('.yarn/install-state.gz')
    await write({ 'yarn.lock': yarnBerry('7.0.1') })
    expect(await run(yarn())).toBe(
      refused('yarn.lock', 'its install state names another yarn.lock', 'yarn'),
    )
    await write({ '.yarn/install-state.gz': installState(yarnBerry('7.0.1')) })
    await aged('.yarn/install-state.gz')
    // A checkout that rewrote it as it was: newer, the same bytes.
    await write({ 'yarn.lock': yarnBerry('7.0.1') })
    expect(await run(yarn())).toBe('ok')
  })
})

const bunLock = (v: string, configVersion = ''): string => `{
  "lockfileVersion": 1,${configVersion}
  "workspaces": {
    "": { "name": "root" },
    "packages/a": { "name": "a", "dependencies": { "is-number": "${v}" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "is-number": ["is-number@${v}", "", {}, "sha512-${v}"],
  }
}
`

describe('bun(): no record, so the copies where its linker put them', () => {
  it('refuses a hoisted copy at another version, until the install', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('7.0.1'),
      'node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(bun())).toBe(
      refused('bun.lock', 'is-number is 7.0.0, the lockfile names 7.0.1', 'bun'),
    )
    await write({ 'node_modules/is-number/package.json': pkg('7.0.1') })
    expect(await run(bun())).toBe('ok')
  })

  // Bun never prunes its store: the old version stays beside the new one.
  it('refuses a version missing from the isolated store beside another of its name', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('7.0.1', '\n  "configVersion": 1,'),
      'node_modules/.bun/is-number@7.0.0/node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(bun())).toBe(refused('bun.lock', 'is-number@7.0.1 is not installed', 'bun'))
    await write({
      'node_modules/.bun/is-number@7.0.1/node_modules/is-number/package.json': pkg('7.0.1'),
    })
    expect(await run(bun())).toBe('ok')
  })

  // A name the store lacks altogether: another platform's optional package.
  it('takes a name the isolated store lacks altogether', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('7.0.1', '\n  "configVersion": 1,'),
      'node_modules/.bun/other@1.0.0/node_modules/other/package.json': '{}',
    })
    expect(await run(bun())).toBe('ok')
  })

  // A platform's package installs only there, though another version of
  // its name may sit in the store: oxfmt 0.74's musl binding on a glibc
  // host beside 0.68's, left from an earlier install.
  it("takes a copy's platform package missing beside another version of its name", async () => {
    const lock = `{
  "lockfileVersion": 1,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "root" },
    "packages/a": { "name": "a", "dependencies": { "fmt": "2.0.0" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "fmt": ["fmt@2.0.0", "", { "optionalDependencies": { "bin-musl": "2.0.0" } }, "sha512-f"],
    "bin-musl": ["bin-musl@2.0.0", "", { "os": "linux", "libc": "musl" }, "sha512-b"],
  }
}
`
    await write({
      ...MANIFESTS,
      'bun.lock': lock,
      'node_modules/.bun/fmt@2.0.0/node_modules/fmt/package.json': '{}',
      'node_modules/.bun/bin-musl@1.0.0/node_modules/bin-musl/package.json': '{}',
    })
    expect(await run(bun())).toBe('ok')
    // CONTROL: the same dependency with no platform is the stale install.
    await write({ 'bun.lock': lock.replace('{ "os": "linux", "libc": "musl" }', '{}') })
    expect(await run(bun())).toBe(
      refused('bun.lock', "fmt@2.0.0's bin-musl@2.0.0 is not installed", 'bun'),
    )
  })

  it('checks nothing with no node_modules', async () => {
    await write({ ...MANIFESTS, 'bun.lock': bunLock('7.0.1') })
    expect(await run(bun())).toBe('ok')
  })
})

describe('the install check parses no lockfile the key already parsed', () => {
  async function parses(manager: 'bun' | 'pnpm'): Promise<number> {
    const proc = Bun.spawn(
      [
        process.execPath,
        '-e',
        PARSES_PROBE,
        path.join(import.meta.dir, '..', 'src', 'index.ts'),
        path.join(import.meta.dir, 'helpers', 'key.ts'),
        manager,
        root,
      ],
      { env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' },
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect({ code, err: code === 0 ? '' : err }).toEqual({ code: 0, err: '' })
    return Number(
      out
        .split('\n')
        .find((l) => l.startsWith('PARSES '))
        ?.slice(7),
    )
  }

  // The match is kept: a warm run stats, and parses only for the key.
  it('bun(): one parse, then none past the key once the match is kept', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('7.0.0'),
      'node_modules/is-number/package.json': pkg('7.0.0'),
    })
    await aged('bun.lock')
    expect(await parses('bun')).toBe(1)
    expect(await parses('bun')).toBe(1)
  })

  // The record is another file, parsed once of its own, and only when the
  // lockfile is newer than it.
  it('pnpm(): the record parsed only when the lockfile is newer', async () => {
    await write({ ...PNPM, 'node_modules/.pnpm/lock.yaml': pnpmLock('6.0.0') })
    await aged('node_modules/.pnpm/lock.yaml')
    await write({ 'pnpm-lock.yaml': pnpmLock('6.0.0') })
    expect(await parses('pnpm')).toBe(2)
    await write({ 'node_modules/.pnpm/lock.yaml': pnpmLock('6.0.0') })
    expect(await parses('pnpm')).toBe(1)
  })
})

const PARSES_PROBE = `
const { readFileSync } = require('node:fs')
Bun.plugin({
  name: 'count',
  setup(b) {
    b.onLoad({ filter: /\\/vx-lockfile\\/src\\/(bun|pnpm)\\.ts$/ }, (a) => ({
      contents: readFileSync(a.path, 'utf8').replace(
        /export function parseLockfile\\(text: string\\): Lockfile \\{/,
        '$&\\nglobalThis.parses = (globalThis.parses ?? 0) + 1',
      ),
      loader: 'ts',
    }))
  },
})
const [src, helper, manager, root] = process.argv.slice(1)
const m = await import(src)
const { lockedKey } = await import(helper)
const cacheDir = require('node:path').join(root, '.vx', 'cache')
await lockedKey(m[manager](), root, cacheDir, require('node:path').join(root, 'packages', 'a'))
console.log('PARSES ' + globalThis.parses)
`
