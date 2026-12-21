// A `git pull` that brings a lockfile change, run with no install: the key
// folds the new lockfile, the task builds against the old node_modules,
// and the output saved under the new key replays after the install. Each
// manager's run refuses until the install. The files are what real
// installs wrote (bun 1.4.4, pnpm 10.9, npm 10, yarn 1.22), cut to `a`
// depending on is-number.
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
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

/** The run's refusal for a task of `project` (`a`'s by default), or `ok`. */
async function run(plugin: ReturnType<typeof bun>, project = 'packages/a'): Promise<string> {
  try {
    await lockedKey(plugin, root, cacheDir, path.join(root, project))
    return 'ok'
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

const MANIFESTS = {
  'package.json': '{ "name": "root", "private": true, "workspaces": ["packages/*"] }',
  'packages/a/package.json':
    '{ "name": "a", "version": "1.0.0", "dependencies": { "is-number": "7.0.0" } }',
}

const bunLock = (v: string): string => `{
  "lockfileVersion": 1,
  "configVersion": 1,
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
const pkg = (v: string): string => `{ "name": "is-number", "version": "${v}" }`

describe('bun(): no install record, so the workspaces’ dependencies as Node resolves them', () => {
  // Bun 1.4.5, linker = "hoisted" (walk seed 1001): packages/a once had
  // its own nested is-number; the lockfile now hoists 5.0.0 for it, and
  // Bun left the nested 7.0.0 in place. `bun install` (even `--force`)
  // said "no changes", so the refusal names the folder to remove.
  it('names a nested copy the hoisted linker left behind', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('5.0.0'),
      'node_modules/is-number/package.json': pkg('5.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(bun())).toBe(
      "node_modules was installed from a different bun.lock (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `rm -rf packages/a/node_modules/is-number` and `bun install`",
    )
    // CONTROL: under the isolated linker a link into the store is Bun's to relink.
    await write({
      'node_modules/.bun/is-number@5.0.0/node_modules/is-number/package.json': pkg('5.0.0'),
      'node_modules/.bun/is-number@7.0.0/node_modules/is-number/package.json': pkg('7.0.0'),
    })
    await rm(path.join(root, 'packages/a/node_modules/is-number'), { recursive: true })
    await symlink(
      '../../../node_modules/.bun/is-number@7.0.0/node_modules/is-number',
      path.join(root, 'packages/a/node_modules/is-number'),
    )
    expect(await run(bun())).toContain('5.0.0) — run `bun install`')
  })

  // Bun 1.4.5 hoisted (walk seed 4006): an override moved is-odd's
  // is-number to the hoisted 7.0.0, lockfile only. The nested 6.0.0 stays
  // where Node finds it first, and no workspace names is-odd's dependency.
  it('names a copy nested in a package where the lockfile places none', async () => {
    const lock = bunLock('7.0.0').replace(
      '"is-number": ["is-number@7.0.0"',
      '"is-odd": ["is-odd@3.0.1", "", { "dependencies": { "is-number": "^6.0.0" } }, "sha512-odd"],\n    "is-number": ["is-number@7.0.0"',
    )
    await write({
      ...MANIFESTS,
      'bun.lock': lock,
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'node_modules/is-odd/package.json': '{ "name": "is-odd", "version": "3.0.1" }',
      'node_modules/is-odd/node_modules/is-number/package.json': pkg('6.0.0'),
    })
    expect(await run(bun())).toBe(
      'node_modules was installed from a different bun.lock (is-odd/is-number 6.0.0 is installed, and the lockfile does not list it) — run `rm -rf node_modules/is-odd/node_modules/is-number` and `bun install`',
    )
    // CONTROL: the lockfile nests it there.
    await write({
      'bun.lock': lock.replace(
        '"is-number": ["is-number@7.0.0"',
        '"is-odd/is-number": ["is-number@6.0.0", "", {}, "sha512-6.0.0"],\n    "is-number": ["is-number@7.0.0"',
      ),
    })
    expect(await run(bun())).toBe('ok')
    // A filtered install that laid the hoisted 7.0.0 without the nested copy
    // (walk seed 4215): Node finds 7.0.0 for is-odd.
    await rm(path.join(root, 'node_modules/is-odd/node_modules'), { recursive: true })
    expect(await run(bun())).toBe(
      'node_modules was installed from a different bun.lock (is-odd/is-number 6.0.0 is not installed, and Node finds 7.0.0 above it) — run `bun install`',
    )
  })

  // Bun 1.4.5, isolated (walk seed 132): a teammate's `npm install` laid
  // folders where Bun links its store. `bun install`, even `--force`, said
  // "no changes" over them, so the refusal names the folder to remove.
  it('refuses a workspace whose dependency is another version than the lockfile names', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('5.0.0'),
      'node_modules/.bun/is-number@7.0.0/node_modules/is-number/package.json': pkg('7.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(bun())).toBe(
      "node_modules was installed from a different bun.lock (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `rm -rf packages/a/node_modules/is-number` and `bun install`",
    )
    // Bun's own link to another version: `bun install` relinks it.
    await rm(path.join(root, 'packages/a/node_modules/is-number'), { recursive: true })
    await symlink(
      '../../../node_modules/.bun/is-number@7.0.0/node_modules/is-number',
      path.join(root, 'packages/a/node_modules/is-number'),
    )
    expect(await run(bun())).toBe(
      "node_modules was installed from a different bun.lock (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `bun install`",
    )
    await rm(path.join(root, 'packages/a/node_modules/is-number'))
    // CONTROL: the install the lockfile names.
    await write({ 'packages/a/node_modules/is-number/package.json': pkg('5.0.0') })
    expect(await run(bun())).toBe('ok')
  })

  // Bun 1.4.5, isolated (walk seed 377): a teammate's `npm install`
  // followed a's link into Bun's store and nested is-odd's is-number 6.0.0
  // in is-odd's own folder there, past the override to 7.0.0. Bun's links
  // were all as the lockfile names, so the run built npm's tree.
  it("refuses another manager's install over the isolated store", async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('5.0.0'),
      'node_modules/.bun/is-number@5.0.0/node_modules/is-number/package.json': pkg('5.0.0'),
      'node_modules/.package-lock.json': '{}',
    })
    await mkdir(path.join(root, 'packages/a/node_modules'), { recursive: true })
    await symlink(
      '../../../node_modules/.bun/is-number@5.0.0/node_modules/is-number',
      path.join(root, 'packages/a/node_modules/is-number'),
    )
    const at = (f: string, s: number) => utimes(path.join(root, f), s, s)
    await at('node_modules/.bun', 1_000_000)
    await at('node_modules/.package-lock.json', 2_000_000)
    expect(await run(bun())).toBe(
      'node_modules was installed by npm after bun — run `rm -rf node_modules` and `bun install`',
    )
    // CONTROL: npm's record from before Bun's install.
    await at('node_modules/.bun', 3_000_000)
    expect(await run(bun())).toBe('ok')
  })

  // Hoisted: a workspace with no copy of its own loads the root's.
  it('reads the copy up the tree when the workspace has none', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('5.0.0'),
      'node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(bun())).toContain("packages/a's is-number is 7.0.0")
  })

  // The match is kept and a warm run only stats; an install that replaces
  // the package moves its directory, so the next run compares again.
  it('compares again once the install moved a workspace’s node_modules', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('5.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    const past = new Date(Date.now() - 60_000)
    await mkdir(path.join(root, 'node_modules'))
    for (const rel of ['bun.lock', 'node_modules', 'packages/a/node_modules']) {
      await utimes(path.join(root, rel), past, past)
    }
    expect(await run(bun())).toBe('ok')
    expect(
      readdirSync(cacheDir).filter((f) => f.startsWith('vx-lockfile-installed-')),
    ).toHaveLength(1)
    await rm(path.join(root, 'packages/a/node_modules/is-number'), { recursive: true })
    await write({ 'packages/a/node_modules/is-number/package.json': pkg('7.0.0') })
    expect(await run(bun())).toContain("packages/a's is-number is 7.0.0")
  })

  // A fresh clone: nothing installed can be wrong, and a task that needs
  // a package fails, which saves nothing.
  it('checks nothing where nothing is installed', async () => {
    await write({ ...MANIFESTS, 'bun.lock': bunLock('5.0.0') })
    expect(await run(bun())).toBe('ok')
    expect(readdirSync(cacheDir)).toEqual([])
  })

  // A pull that bumps only a transitive version, as Bun 1.4.4 lays it out.
  const transitiveLock = (v: string): string => `{
  "lockfileVersion": 1,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "root", "dependencies": { "is-number": "7.0.0" } },
    "packages/a": { "name": "a", "dependencies": { "is-odd": "3.0.1" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "is-number": ["is-number@7.0.0", "", {}, "sha512-7"],
    "is-odd": ["is-odd@3.0.1", "", { "dependencies": { "is-number": "^6.0.0" } }, "sha512-odd"],
    "is-odd/is-number": ["is-number@${v}", "", {}, "sha512-${v}"],
  }
}
`
  const odd = '{ "name": "is-odd", "version": "3.0.1" }'

  // Hoisted: each lockfile key at its path, nested under its parent's.
  it('refuses a transitive dependency at another version (hoisted)', async () => {
    await write({
      ...MANIFESTS,
      'packages/a/package.json': '{ "name": "a", "dependencies": { "is-odd": "3.0.1" } }',
      'bun.lock': transitiveLock('6.0.1'),
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'node_modules/is-odd/package.json': odd,
      'node_modules/is-odd/node_modules/is-number/package.json': pkg('6.0.0'),
    })
    expect(await run(bun())).toContain('(is-odd/is-number is 6.0.0, the lockfile names 6.0.1)')
    // CONTROL: the install the lockfile names.
    await write({ 'node_modules/is-odd/node_modules/is-number/package.json': pkg('6.0.1') })
    expect(await run(bun())).toBe('ok')
  })

  // typebot: @upstash/redis 1.35.3 ships `"version": "v1.35.3"`, which npm
  // cleans to 1.35.3 on publish and in every lockfile; the check read the
  // two as different installs and refused every run until an install that
  // changed nothing.
  // `install-strategy=linked` (npm 10.9) records the hoisted paths and puts
  // each package in node_modules/.store, linked only where a dependant is:
  // the root's `node_modules/is-number` path is not there, and every run
  // after a good install refused.
  it('reads an install-strategy=linked package from node_modules/.store', async () => {
    const stored = (v: string): Record<string, string> => ({
      'node_modules/.package-lock.json': npmTree(v),
      [`node_modules/.store/is-number@${v}-9C8BjRcRzDOrS4TE11sgJQ/node_modules/is-number/package.json`]:
        pkg(v),
    })
    await write({ ...MANIFESTS, 'package-lock.json': npmLock('5.0.0'), ...stored('5.0.0') })
    expect(await run(npm())).toBe('ok')
    // `npm install --dry-run` rewrites the record, never the store.
    await write({
      'package-lock.json': npmLock('7.0.0'),
      'node_modules/.package-lock.json': npmTree('7.0.0'),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/is-number is not installed, node_modules/.package-lock.json names 7.0.0) — run `npm install`',
    )
    // A prerelease of the version is not it.
    await write({
      'node_modules/.store/is-number@7.0.0-beta.1-9C8BjRcRzDOrS4TE11sgJQ/node_modules/is-number/package.json':
        pkg('7.0.0-beta.1'),
    })
    expect(await run(npm())).toContain('(node_modules/is-number is not installed')
    // The store holds the version, but the path links another: not installed as recorded.
    await write({
      'node_modules/.store/is-number@7.0.0-9C8BjRcRzDOrS4TE11sgJQ/node_modules/is-number/package.json':
        pkg('7.0.0'),
      'node_modules/is-number/package.json': pkg('5.0.0'),
    })
    expect(await run(npm())).toContain('(node_modules/is-number is 5.0.0,')
  })

  // npm 10.9 install-strategy=linked links each dependant's copy from the
  // store into its own node_modules, and the workspace to itself (`a ->
  // ..`): the scan for copies the record does not list refused every run
  // after a plain `npm install`, "packages/a/node_modules/is-number is
  // installed, and node_modules/.package-lock.json does not list it".
  it("takes an install-strategy=linked dependant's own links", async () => {
    const store = (v: string): string => `node_modules/.store/is-number@${v}-9C8BjRcRzDOrS4TE11sgJQ`
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('5.0.0'),
      'node_modules/.package-lock.json': npmTree('5.0.0'),
      [`${store('5.0.0')}/node_modules/is-number/package.json`]: pkg('5.0.0'),
      [`${store('7.0.0')}/node_modules/is-number/package.json`]: pkg('7.0.0'),
    })
    await mkdir(path.join(root, 'packages/a/node_modules'), { recursive: true })
    await symlink('..', path.join(root, 'packages/a/node_modules/a'))
    const linkTo = path.join(root, 'packages/a/node_modules/is-number')
    await symlink(`../../../${store('5.0.0')}/node_modules/is-number`, linkTo)
    expect(await run(npm())).toBe('ok')
    // CONTROL: a link to a version the lockfile does not resolve for a.
    await rm(linkTo)
    await symlink(`../../../${store('7.0.0')}/node_modules/is-number`, linkTo)
    // npm keeps that link through `npm install`: the line names it to remove.
    expect(await run(npm())).toContain(
      '(packages/a/node_modules/is-number is installed, and node_modules/.package-lock.json does not list it) — run `rm packages/a/node_modules/is-number` and `npm install`',
    )
  })

  it('reads a manifest version with a leading v as the version it cleans to', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('7.0.0'),
      'node_modules/.bun/is-number@7.0.0/node_modules/is-number/package.json': pkg('v7.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('v7.0.1'),
    })
    // CONTROL: another version still refuses.
    expect(await run(bun())).toContain("packages/a's is-number is 7.0.1, the lockfile names 7.0.0")
    await write({ 'packages/a/node_modules/is-number/package.json': pkg('v7.0.0') })
    expect(await run(bun())).toBe('ok')
  })

  // npm 11.21's tarball ships @sigstore/protobuf-specs 0.5.1 under a
  // bundled package, where bun.lock names 0.5.2 and Bun installs nothing.
  it('reads nothing under a package that bundles its dependencies', async () => {
    await write({
      ...MANIFESTS,
      'packages/a/package.json': '{ "name": "a", "dependencies": { "npm": "11.21.0" } }',
      'bun.lock': `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root" },
    "packages/a": { "name": "a", "dependencies": { "npm": "11.21.0" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "npm": ["npm@11.21.0", "", { "dependencies": { "sigstore": "^4.0.0" } }, "sha512-npm"],
    "npm/sigstore": ["sigstore@4.0.0", "", { "bundled": true }, "sha512-s"],
    "npm/@sigstore/protobuf-specs": ["@sigstore/protobuf-specs@0.5.2", "", {}, "sha512-p"],
  }
}
`,
      'node_modules/npm/package.json': '{ "name": "npm", "version": "11.21.0" }',
      'node_modules/npm/node_modules/sigstore/package.json': '{ "version": "4.0.0" }',
      'node_modules/npm/node_modules/@sigstore/protobuf-specs/package.json':
        '{ "version": "0.5.1" }',
    })
    expect(await run(bun())).toBe('ok')
  })

  // Isolated: each package's store copy links its dependencies' copies.
  // The store keeps every version it ever installed, so a branch switch
  // back finds the lockfile's version there, linked to nothing.
  it('refuses a store package linking another version (isolated)', async () => {
    const store = 'node_modules/.bun'
    await write({
      ...MANIFESTS,
      'packages/a/package.json': '{ "name": "a", "dependencies": { "is-odd": "3.0.1" } }',
      'bun.lock': transitiveLock('6.0.1'),
      [`${store}/is-odd@3.0.1/node_modules/is-odd/package.json`]: odd,
      [`${store}/is-number@6.0.0/node_modules/is-number/package.json`]: pkg('6.0.0'),
      [`${store}/is-number@6.0.1/node_modules/is-number/package.json`]: pkg('6.0.1'),
      [`${store}/is-number@7.0.0/node_modules/is-number/package.json`]: pkg('7.0.0'),
    })
    const link = async (at: string, to: string): Promise<void> => {
      await rm(path.join(root, at), { force: true })
      await mkdir(path.dirname(path.join(root, at)), { recursive: true })
      await symlink(to, path.join(root, at))
    }
    await link('node_modules/is-number', '.bun/is-number@7.0.0/node_modules/is-number')
    await link(
      'packages/a/node_modules/is-odd',
      `../../../${store}/is-odd@3.0.1/node_modules/is-odd`,
    )
    const dep = `${store}/is-odd@3.0.1/node_modules/is-number`
    await link(dep, '../../is-number@6.0.0/node_modules/is-number')
    // A peer variant no workspace reaches any more: never loaded.
    await link(
      `${store}/is-odd@3.0.1+0123456789abcdef/node_modules/is-number`,
      '../../is-number@6.0.0/node_modules/is-number',
    )
    expect(await run(bun())).toContain(
      "(is-odd@3.0.1's is-number is 6.0.0, the lockfile names 6.0.1)",
    )
    // CONTROL: the install the lockfile names.
    await link(dep, '../../is-number@6.0.1/node_modules/is-number')
    expect(await run(bun())).toBe('ok')
    // A link bun.lock gives the workspace no dependency for: a checkout of an
    // older bun.lock, no install. A build reading it was keyed without it.
    await link(
      'packages/a/node_modules/is-number',
      `../../../${store}/is-number@7.0.0/node_modules/is-number`,
    )
    // Bun keeps that link through every install: the fix clears the folder.
    expect(await run(bun())).toContain(
      "(packages/a's is-number is installed, and the lockfile does not list it) — " +
        'run `rm -rf packages/a/node_modules && bun install`',
    )
  })
})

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
// npm's hidden lockfile: the lockfile's entries as installed, no root.
/** npm's record and the tree it names: each recorded package's package.json. */
const npmInstall = (record: string): Record<string, string> => {
  const files: Record<string, string> = { 'node_modules/.package-lock.json': record }
  for (const [p, e] of Object.entries(
    JSON.parse(record).packages as Record<string, { version?: string }>,
  )) {
    if (p.includes('node_modules/') && e.version !== undefined) {
      files[`${p}/package.json`] = `{ "name": "x", "version": "${e.version}" }`
    }
  }
  return files
}
const npmTree = (v: string): string => {
  const lock = JSON.parse(npmLock(v))
  delete lock.packages['']
  return JSON.stringify(lock)
}

describe('npm(): node_modules/.package-lock.json', () => {
  // changesets bumps a workspace's version and leaves package-lock.json
  // behind (mobx 7.1.8, the lockfile 7.1.7); `npm ci` installs it as is and
  // records 7.1.8, so every run after it was refused.
  it("takes a workspace's own version the lockfile missed", async () => {
    const bumped = npmTree('7.0.0').replace('"version":"1.0.0"', '"version":"1.0.1"')
    await write({ ...MANIFESTS, 'package-lock.json': npmLock('7.0.0'), ...npmInstall(bumped) })
    expect(await run(npm())).toBe('ok')
    // CONTROL: a registry package's version still has to match.
    await write(npmInstall(npmTree('7.0.1').replace('"version":"1.0.0"', '"version":"1.0.1"')))
    expect(await run(npm())).toContain('node_modules/is-number is 7.0.1, the lockfile names 7.0.0')
  })

  // A teammate's `bun install` (hoisted) over npm's tree replaced
  // node_modules/ms and left npm's record as it was: the kept match passed
  // and the run built Bun's tree under package-lock.json's key.
  it("compares again once another tool replaced a package npm's record names", async () => {
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('7.0.0'),
      ...npmInstall(npmTree('7.0.0')),
    })
    const past = new Date(Date.now() - 60_000)
    for (const rel of ['package-lock.json', 'node_modules/.package-lock.json', 'node_modules']) {
      await utimes(path.join(root, rel), past, past)
    }
    expect(await run(npm())).toBe('ok')
    await rm(path.join(root, 'node_modules/is-number'), { recursive: true })
    await write({ 'node_modules/is-number/package.json': pkg('7.0.1') })
    expect(await run(npm())).toContain('node_modules/is-number is 7.0.1')
  })

  // npm 12 records the linked tree itself: each package once under
  // node_modules/.store, each dependant's path a link to it, none of them a
  // lockfile path. Every run after a good install refused.
  it('reads an npm 12 install-strategy=linked record by name and version', async () => {
    const store = (v: string): string => `node_modules/.store/is-number@${v}-9C8BjRcRzDOrS4TE11sgJQ`
    const record = (v: string): string =>
      JSON.stringify({
        name: 'root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          'packages/a': { version: '1.0.0', dependencies: { 'is-number': v } },
          'packages/a/node_modules/is-number': {
            resolved: `${store(v)}/node_modules/is-number`,
            link: true,
          },
          [store(v)]: {},
          [`${store(v)}/node_modules/is-number`]: { version: v },
        },
      })
    const installed = (v: string): Record<string, string> => ({
      'node_modules/.package-lock.json': record(v),
      [`${store(v)}/node_modules/is-number/package.json`]: pkg(v),
    })
    await write({ ...MANIFESTS, 'package-lock.json': npmLock('7.0.0'), ...installed('7.0.0') })
    expect(await run(npm())).toBe('ok')
    // A `git pull` that bumps the lockfile, with no install.
    await write({ 'package-lock.json': npmLock('7.0.1') })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (is-number@7.0.0 is installed, and the lockfile does not list it) — run `npm install`',
    )
  })

  // npm 12 reads no npm-shrinkwrap.json: a leftover one stays as it was
  // while `npm install` writes package-lock.json, so the plain hint looped.
  it('names a leftover npm-shrinkwrap.json that npm 12 no longer reads', async () => {
    await write({
      ...MANIFESTS,
      'npm-shrinkwrap.json': npmLock('7.0.0'),
      'package-lock.json': npmLock('7.0.1'),
      ...npmInstall(npmTree('7.0.1')),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different npm-shrinkwrap.json (node_modules/is-number is 7.0.1, the lockfile names 7.0.0; it matches package-lock.json, which npm 12 installs from in place of npm-shrinkwrap.json) — run `git rm npm-shrinkwrap.json` and `vx lock`',
    )
    // npm 11 and before install from the shrinkwrap: the plain hint.
    await write({ 'package-lock.json': npmLock('7.0.2') })
    expect(await run(npm())).toContain('— run `npm install`')
  })

  // A tarball or a git dependency keeps its package.json version across
  // a change of bytes: a checkout of the old lockfile, with no install,
  // kept the new tarball's tree under the old key and replayed its output.
  it('refuses one version of other bytes: a tarball or a git commit', async () => {
    const entry = (e: Record<string, string>): string => {
      const lock = JSON.parse(npmLock('7.0.0'))
      lock.packages['node_modules/is-number'] = { version: '7.0.0', ...e }
      return JSON.stringify(lock)
    }
    const tree = (e: Record<string, string>): string => {
      const lock = JSON.parse(entry(e))
      delete lock.packages['']
      return JSON.stringify(lock)
    }
    const tgz = { resolved: 'file:is-number.tgz' }
    await write({
      ...MANIFESTS,
      'package-lock.json': entry({ ...tgz, integrity: 'sha512-old' }),
      ...npmInstall(tree({ ...tgz, integrity: 'sha512-new' })),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/is-number is file:is-number.tgz of another integrity than the lockfile names) — run `npm install`',
    )
    const git = (sha: string): Record<string, string> => ({
      resolved: `git+ssh://git@github.com/x/is-number.git#${sha}`,
    })
    await write({ 'package-lock.json': entry(git('a1')), ...npmInstall(tree(git('b2'))) })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/is-number is git+ssh://git@github.com/x/is-number.git#b2, the lockfile names git+ssh://git@github.com/x/is-number.git#a1) — run `npm install`',
    )
    await write(npmInstall(tree(git('a1'))))
    expect(await run(npm())).toBe('ok')
    // A mirror rewrites a registry `resolved` alone: the same bytes.
    const reg = { integrity: 'sha512-7.0.0' }
    await write({
      'package-lock.json': entry({ ...reg, resolved: 'https://registry.npmjs.org/x.tgz' }),
      ...npmInstall(tree({ ...reg, resolved: 'https://mirror.example/x.tgz' })),
    })
    expect(await run(npm())).toBe('ok')
    // npm 12 patchedDependencies: a pulled patch edit, with no install.
    const patch = (integrity: string): Record<string, unknown> => ({
      ...reg,
      resolved: 'https://r/x.tgz',
      patched: { path: 'patches/x.patch', integrity },
    })
    await write({
      'package-lock.json': entry(patch('sha512-p2') as never),
      ...npmInstall(tree(patch('sha512-p1') as never)),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/is-number is 7.0.0 under another patch than the lockfile names) — run `npm install`',
    )
    await write(npmInstall(tree(patch('sha512-p2') as never)))
    expect(await run(npm())).toBe('ok')
    // An npm 6 lockfile's sha1 for the registry tarball npm records as sha512.
    await write({
      'package-lock.json': entry({ integrity: 'sha1-x', resolved: 'https://r/x.tgz' }),
      ...npmInstall(tree({ integrity: 'sha512-y', resolved: 'https://r/x.tgz' })),
    })
    expect(await run(npm())).toBe('ok')
  })

  it('refuses other bytes at one version in an install-strategy=linked store', async () => {
    const store = 'node_modules/.store/is-number@7.0.0-9C8BjRcRzDOrS4TE11sgJQ'
    const record = (integrity: string): string =>
      JSON.stringify({
        name: 'root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          'packages/a': { version: '1.0.0', dependencies: { 'is-number': 'file:x.tgz' } },
          'packages/a/node_modules/is-number': {
            resolved: `${store}/node_modules/is-number`,
            link: true,
          },
          [store]: {},
          [`${store}/node_modules/is-number`]: {
            version: '7.0.0',
            resolved: 'file:x.tgz',
            integrity,
          },
        },
      })
    const lock = JSON.parse(npmLock('7.0.0'))
    lock.packages['node_modules/is-number'] = {
      version: '7.0.0',
      resolved: 'file:x.tgz',
      integrity: 'sha512-old',
    }
    await write({
      ...MANIFESTS,
      'package-lock.json': JSON.stringify(lock),
      'node_modules/.package-lock.json': record('sha512-old'),
      [`${store}/node_modules/is-number/package.json`]: pkg('7.0.0'),
    })
    expect(await run(npm())).toBe('ok')
    await write({ 'node_modules/.package-lock.json': record('sha512-new') })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (is-number@7.0.0 is file:x.tgz of another integrity than the lockfile names) — run `npm install`',
    )
  })

  it('refuses a package installed at another version than the lockfile names', async () => {
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('5.0.0'),
      ...npmInstall(npmTree('7.0.0')),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/is-number is 7.0.0, the lockfile names 5.0.0) — run `npm install`',
    )
    await write(npmInstall(npmTree('5.0.0')))
    expect(await run(npm())).toBe('ok')
  })

  it('reads a manifest version with a leading v as the version it cleans to', async () => {
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('5.0.0'),
      ...npmInstall(npmTree('5.0.0')),
      'node_modules/is-number/package.json': '{ "name": "is-number", "version": "v5.0.0" }',
    })
    expect(await run(npm())).toBe('ok')
  })

  // Read as no record, a cut-off write would have let the old tree pass.
  it('refuses a record it cannot read, naming it', async () => {
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('5.0.0'),
      'node_modules/.package-lock.json': '{',
    })
    expect(await run(npm())).toStartWith('node_modules/.package-lock.json: cannot be read (')
  })

  // `npm ci --omit=dev` leaves dev packages out of the tree and its record.
  it('takes a dev package the install left out', async () => {
    const lock = JSON.parse(npmLock('5.0.0'))
    lock.packages['node_modules/is-even'] = { version: '1.0.0', dev: true }
    await write({
      ...MANIFESTS,
      'package-lock.json': JSON.stringify(lock),
      ...npmInstall(npmTree('5.0.0')),
    })
    expect(await run(npm())).toBe('ok')
  })

  // What npm 10.9 and 11.21 wrote for `npm install -w packages/a` (and
  // `npm ci -w packages/a`): a's closure and link, nothing of b's or the
  // root's own dependencies.
  const wsLock = (aDeps: Record<string, string>): Record<string, unknown> => ({
    name: 'root',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'root', workspaces: ['packages/*'], dependencies: { 'has-flag': '^4.0.0' } },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/b': { resolved: 'packages/b', link: true },
      'node_modules/has-flag': { version: '4.0.0', resolved: 'https://r/has-flag-4.0.0.tgz' },
      'node_modules/is-number': { version: '6.0.0', resolved: 'https://r/is-number-6.0.0.tgz' },
      'node_modules/ms': { version: '2.1.3', resolved: 'https://r/ms-2.1.3.tgz' },
      ...(aDeps['semver'] === undefined
        ? {}
        : { 'node_modules/semver': { version: '7.6.0', resolved: 'https://r/semver-7.6.0.tgz' } }),
      'packages/a': { version: '1.0.0', dependencies: aDeps },
      'packages/b': { version: '1.0.0', dependencies: { ms: '^2.1.3' } },
    },
  })
  const wsTree = (lock: Record<string, unknown>, paths: string[]): string => {
    const all = lock['packages'] as Record<string, unknown>
    return JSON.stringify({
      name: 'root',
      lockfileVersion: 3,
      requires: true,
      packages: Object.fromEntries(paths.map((p) => [p, all[p]])),
    })
  }
  const WS_MANIFESTS = {
    'package.json':
      '{ "name": "root", "private": true, "workspaces": ["packages/*"], "dependencies": { "has-flag": "^4.0.0" } }',
    'packages/a/package.json':
      '{ "name": "a", "version": "1.0.0", "dependencies": { "is-number": "^6.0.0" } }',
    'packages/b/package.json':
      '{ "name": "b", "version": "1.0.0", "dependencies": { "ms": "^2.1.3" } }',
  }
  const A_ONLY = ['node_modules/a', 'node_modules/is-number', 'packages/a']

  it('takes an install filtered to one workspace (`-w`)', async () => {
    const lock = wsLock({ 'is-number': '^6.0.0' })
    await write({
      ...WS_MANIFESTS,
      'package-lock.json': JSON.stringify(lock),
      ...npmInstall(wsTree(lock, A_ONLY)),
    })
    expect(await run(npm())).toBe('ok')
  })

  // A pull that adds a dependency to an installed workspace, run before
  // the install, still builds against the old tree.
  it('refuses a dependency the lockfile adds to a workspace the install has', async () => {
    const before = wsLock({ 'is-number': '^6.0.0' })
    const lock = wsLock({ 'is-number': '^6.0.0', semver: '7.6.0' })
    await write({
      ...WS_MANIFESTS,
      'packages/a/package.json':
        '{ "name": "a", "version": "1.0.0", "dependencies": { "is-number": "^6.0.0", "semver": "7.6.0" } }',
      'package-lock.json': JSON.stringify(lock),
      ...npmInstall(wsTree(before, A_ONLY)),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/semver is not installed) — run `npm install`',
    )
  })

  it('refuses a root dependency a full install lacks', async () => {
    const lock = wsLock({ 'is-number': '^6.0.0' })
    const full = [...A_ONLY, 'node_modules/b', 'node_modules/ms', 'packages/b']
    await write({
      ...WS_MANIFESTS,
      'package-lock.json': JSON.stringify(lock),
      ...npmInstall(wsTree(lock, full)),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/has-flag is not installed) — run `npm install`',
    )
    await write({
      ...npmInstall(wsTree(lock, [...full, 'node_modules/has-flag'])),
    })
    expect(await run(npm())).toBe('ok')
  })

  // A pull that adds a workspace, run before the install: the record lacks
  // it, as after `-w`, and Node finds the root's copy at another version,
  // which built and was saved under the new lockfile's key (npm 11).
  it('refuses a workspace a pull added where Node finds another version', async () => {
    const before = wsLock({ 'is-number': '^6.0.0' })
    const lock = structuredClone(before) as { packages: Record<string, unknown> }
    lock.packages['node_modules/c'] = { resolved: 'packages/c', link: true }
    lock.packages['packages/c'] = { version: '1.0.0', devDependencies: { ms: '2.1.2' } }
    lock.packages['packages/c/node_modules/ms'] = {
      version: '2.1.2',
      resolved: 'https://r/ms-2.1.2.tgz',
      dev: true,
    }
    const full = [
      ...A_ONLY,
      'node_modules/b',
      'node_modules/has-flag',
      'node_modules/ms',
      'packages/b',
    ]
    await write(npmInstall(wsTree(before, full)))
    const installed = new Date(Date.now() - 60_000)
    await utimes(path.join(root, 'node_modules/.package-lock.json'), installed, installed)
    await write({
      ...WS_MANIFESTS,
      'packages/c/package.json':
        '{ "name": "c", "version": "1.0.0", "devDependencies": { "ms": "2.1.2" } }',
      'package-lock.json': JSON.stringify(lock),
    })
    // c refuses its own tasks; a's, installed, run. A warm run keeps both.
    const old = new Date(Date.now() - 30_000)
    await utimes(path.join(root, 'package-lock.json'), old, old)
    await utimes(path.join(root, 'node_modules'), old, old)
    for (let i = 0; i < 2; i++) {
      expect(await run(npm(), 'packages/c')).toBe(
        "node_modules was installed from a different package-lock.json (packages/c's ms is 2.1.3, the lockfile names 2.1.2) — run `npm install`",
      )
      expect(await run(npm())).toBe('ok')
    }
    expect(readdirSync(cacheDir).some((f) => f.startsWith('vx-lockfile-installed-'))).toBe(true)
    // `-w packages/a` after the pull leaves c out the same.
    await utimes(path.join(root, 'node_modules/.package-lock.json'), new Date(), new Date())
    expect(await run(npm(), 'packages/c')).toBe(
      "node_modules was installed from a different package-lock.json (packages/c's ms is 2.1.3, the lockfile names 2.1.2) — run `npm install`",
    )
    // a, installed, depending on c: a's code loads c's wrong copy too.
    const dependant = structuredClone(lock)
    dependant.packages['packages/a'] = {
      version: '1.0.0',
      dependencies: { 'is-number': '^6.0.0', c: '1.0.0' },
    }
    await write({ 'package-lock.json': JSON.stringify(dependant) })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/c is not installed) — run `npm install`',
    )
    await write({ 'package-lock.json': JSON.stringify(lock) })
    // CONTROL: the install puts c's own copy beside it.
    await write(
      npmInstall(
        wsTree(lock, [...full, 'node_modules/c', 'packages/c', 'packages/c/node_modules/ms']),
      ),
    )
    expect(await run(npm())).toBe('ok')
  })

  it("refuses a left-out workspace's git dependency at another commit", async () => {
    const git = (sha: string) => ({ version: '2.1.3', resolved: `git+ssh://git@h/ms.git#${sha}` })
    const before = wsLock({ 'is-number': '^6.0.0' })
    const lock = structuredClone(before) as { packages: Record<string, unknown> }
    lock.packages['node_modules/ms'] = git('def')
    lock.packages['node_modules/c'] = { resolved: 'packages/c', link: true }
    lock.packages['packages/c'] = {
      version: '1.0.0',
      dependencies: { ms: 'git+ssh://git@h/ms.git' },
    }
    lock.packages['packages/c/node_modules/ms'] = git('abc')
    await write({
      ...WS_MANIFESTS,
      'package-lock.json': JSON.stringify(lock),
      ...npmInstall(wsTree(lock, [...A_ONLY, 'node_modules/ms'])),
    })
    expect(await run(npm(), 'packages/c')).toBe(
      "node_modules was installed from a different package-lock.json (packages/c's ms is git+ssh://git@h/ms.git#def, the lockfile names git+ssh://git@h/ms.git#abc) — run `npm install`",
    )
  })

  // `npm install --package-lock-only` (npm 9-10) writes every optional
  // platform package into the record, installed or not: each run after it
  // was refused until `npm install`.
  it("takes a record's package for another machine", async () => {
    const withPlatform = (text: string, os: string): string => {
      const lock = JSON.parse(text)
      lock.packages['node_modules/@x/native'] = {
        version: '1.0.0',
        dev: true,
        optional: true,
        os: [os],
      }
      return JSON.stringify(lock)
    }
    await write({
      ...MANIFESTS,
      'package-lock.json': withPlatform(npmLock('7.0.0'), 'aix'),
      ...npmInstall(npmTree('7.0.0')),
      'node_modules/.package-lock.json': withPlatform(npmTree('7.0.0'), 'aix'),
    })
    expect(await run(npm())).toBe('ok')
    // CONTROL: installed at another version, it still counts.
    await write({ 'node_modules/@x/native/package.json': pkg('1.0.1') })
    expect(await run(npm())).toContain(
      'node_modules/@x/native is 1.0.1, node_modules/.package-lock.json names 1.0.0',
    )
    // CONTROL: one for this machine the tree lacks still refuses.
    await rm(path.join(root, 'node_modules/@x'), { recursive: true })
    await write({
      'package-lock.json': withPlatform(npmLock('7.0.0'), process.platform),
      'node_modules/.package-lock.json': withPlatform(npmTree('7.0.0'), process.platform),
    })
    expect(await run(npm())).toContain(
      'node_modules/@x/native is not installed, node_modules/.package-lock.json names 1.0.0',
    )
  })

  // npm 10.9: `git rm -r packages/d` left d's gitignored node_modules, and
  // npm recorded d extraneous, laying ms there on every install without a
  // record entry. Every run was refused "run `npm install`", which never
  // cleared it (walk seed 135).
  it('takes the folder of a removed workspace npm records extraneous', async () => {
    const lock = JSON.parse(npmLock('7.0.0'))
    lock.packages['node_modules/ms'] = { version: '2.1.2' }
    lock.packages['packages/d'] = {
      version: '1.0.0',
      extraneous: true,
      dependencies: { ms: '2.1.3' },
    }
    const record = { ...lock, packages: { ...lock.packages } }
    delete record.packages['']
    await write({
      ...MANIFESTS,
      'package-lock.json': JSON.stringify(lock),
      ...npmInstall(JSON.stringify(record)),
      'packages/d/node_modules/ms/package.json': pkg('2.1.3'),
    })
    expect(await run(npm())).toBe('ok')
    // CONTROL: a folder npm does not record extraneous is still read.
    delete lock.packages['packages/d'].extraneous
    delete record.packages['packages/d'].extraneous
    await write({
      'package-lock.json': JSON.stringify(lock),
      'node_modules/.package-lock.json': JSON.stringify(record),
    })
    expect(await run(npm())).toContain('(packages/d/node_modules/ms is installed, and')
  })

  // `npm install --package-lock-only` (npm 10) rewrites the record too: a
  // nested copy the new lockfile dropped stayed on disk, unlisted, and Node
  // resolved it first. The old tree built and saved under the new key.
  it('refuses a package on disk the record does not list', async () => {
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('7.0.0'),
      ...npmInstall(npmTree('7.0.0')),
      'packages/a/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (packages/a/node_modules/is-number is installed, and node_modules/.package-lock.json does not list it) — run `npm install`',
    )
    // A dedupe can leave no record entry under a package's own folder.
    await rm(path.join(root, 'packages/a/node_modules/is-number'), { recursive: true })
    const deduped = JSON.parse(npmLock('7.0.0'))
    deduped.packages['node_modules/ms'] = { version: '2.1.3' }
    const dedupedRecord = { ...deduped, packages: { ...deduped.packages } }
    delete dedupedRecord.packages['']
    await write({
      'package-lock.json': JSON.stringify(deduped),
      ...npmInstall(JSON.stringify(dedupedRecord)),
      'node_modules/is-number/node_modules/ms/package.json': pkg('2.0.0'),
    })
    expect(await run(npm())).toContain(
      '(node_modules/is-number/node_modules/ms is installed, and node_modules/.package-lock.json does not list it)',
    )
    // CONTROL: the tree the record names, a workspace's nested package seen
    // through its link too; a dot folder, a tool's folder with no
    // package.json, a generator's package the lockfile never places and a
    // folder outside the workspace are no install.
    await rm(path.join(root, 'node_modules/is-number/node_modules'), { recursive: true })
    await symlink('../packages/a', path.join(root, 'node_modules/a'))
    const outside = `../${path.basename(root)}-shared`
    const lock = JSON.parse(npmLock('7.0.0'))
    lock.packages[outside] = { version: '1.0.0' }
    lock.packages['packages/a/node_modules/is-number'] = { version: '5.0.0' }
    const record = { ...lock, packages: { ...lock.packages } }
    delete record.packages['']
    await write({
      'packages/a/node_modules/.vite/x': '',
      'packages/a/node_modules/generated/x.js': '',
      'node_modules/@generated/client/package.json': pkg('1.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('5.0.0'),
      [`${outside}/node_modules/x/package.json`]: pkg('1.0.0'),
      'package-lock.json': JSON.stringify(lock),
      'node_modules/.package-lock.json': JSON.stringify(record),
    })
    try {
      expect(await run(npm())).toBe('ok')
    } finally {
      await rm(path.join(root, outside), { recursive: true, force: true })
    }
  })

  // `npm install --dry-run` (npm 10.9) rewrites the record to the new
  // lockfile and leaves the tree: the record matched and the old tree built.
  it('refuses a record the tree does not hold', async () => {
    await write({
      ...MANIFESTS,
      'package-lock.json': npmLock('5.0.0'),
      'node_modules/.package-lock.json': npmTree('5.0.0'),
      'node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(npm())).toBe(
      'node_modules was installed from a different package-lock.json (node_modules/is-number is 7.0.0, node_modules/.package-lock.json names 5.0.0) — run `npm install`',
    )
    await rm(path.join(root, 'node_modules/is-number'), { recursive: true })
    expect(await run(npm())).toContain(
      'node_modules/is-number is not installed, node_modules/.package-lock.json names 5.0.0',
    )
    // CONTROL: the tree the record names.
    await write({ 'node_modules/is-number/package.json': pkg('5.0.0') })
    expect(await run(npm())).toBe('ok')
  })
})

const pnpmLock = (v: string): string => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/a:
    dependencies:
      is-number:
        specifier: ${v}
        version: ${v}

packages:

  is-number@${v}:
    resolution: {integrity: sha512-${v}}

snapshots:

  is-number@${v}: {}
`

// A root project's own dependency: the message named it `.`, so it read
// "(.'s is-number is 7.0.0 …)" (probed: bun 1.4.4, pnpm 10.28).
describe('a root dependency is named the root’s', () => {
  const rootManifests = {
    ...MANIFESTS,
    'package.json':
      '{ "name": "root", "private": true, "workspaces": ["packages/*"], "dependencies": { "is-number": "5.0.0" } }',
    'packages/a/package.json': '{ "name": "a", "version": "1.0.0" }',
  }
  it('under bun()', async () => {
    await write({
      ...rootManifests,
      'bun.lock': bunLock('5.0.0')
        .replace(
          '"": { "name": "root" }',
          '"": { "name": "root", "dependencies": { "is-number": "5.0.0" } }',
        )
        .replace(
          '"packages/a": { "name": "a", "dependencies": { "is-number": "5.0.0" } }',
          '"packages/a": { "name": "a" }',
        ),
      'node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(bun())).toContain("(the root's is-number is 7.0.0, the lockfile names 5.0.0)")
  })
  it('under pnpm()', async () => {
    const lock = (v: string): string =>
      pnpmLock(v)
        .replace(
          '  .: {}\n',
          `  .:\n    dependencies:\n      is-number:\n        specifier: ${v}\n        version: ${v}\n`,
        )
        .replace(
          /  packages\/a:\n    dependencies:\n      is-number:\n        specifier: .*\n        version: .*\n/,
          '  packages/a: {}\n',
        )
    await write({
      ...rootManifests,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': lock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': lock('7.0.0'),
    })
    expect(await run(pnpm())).toContain("(the root's is-number is 7.0.0, the lockfile names 5.0.0)")
  })
})

/** is-number@5.0.0 → kind-of `child`; packages/a links kind-of 1.0.0 too. */
const kindOfLock = (child: string): string => `lockfileVersion: '9.0'

importers:

  .: {}

  packages/a:
    dependencies:
      is-number:
        specifier: 5.0.0
        version: 5.0.0
      kind-of:
        specifier: 1.0.0
        version: 1.0.0

packages:

  is-number@5.0.0:
    resolution: {integrity: sha512-5.0.0}

  kind-of@1.0.0:
    resolution: {integrity: sha512-k1}

  kind-of@2.0.0:
    resolution: {integrity: sha512-k2}

snapshots:

  is-number@5.0.0:
    dependencies:
      kind-of: ${child}

  kind-of@1.0.0: {}

  kind-of@2.0.0: {}
`

describe('pnpm(): node_modules/.pnpm/lock.yaml', () => {
  // A switch from npm (or a teammate's `npm install`) left npm's tree and
  // no pnpm record: the run built against it, saved under pnpm-lock.yaml's
  // key, and replayed the old build after `pnpm install`.
  // pnpm 12.18 then npm 11 in one checkout: npm rewrote the tree (a's ms
  // hoisted at another version) and left pnpm's record, and `pnpm install`
  // said "Already up to date". The run built npm's tree under the key.
  it("refuses another manager's install over this one's", async () => {
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.package-lock.json': '{}',
    })
    const at = (f: string, s: number) => utimes(path.join(root, f), s, s)
    await at('node_modules/.pnpm/lock.yaml', 1_000_000)
    await at('node_modules/.package-lock.json', 2_000_000)
    expect(await run(pnpm())).toBe(
      'node_modules was installed by npm after pnpm — run `rm -rf node_modules` and `pnpm install`',
    )
    // CONTROL: npm's record from before pnpm's install.
    await at('node_modules/.pnpm/lock.yaml', 3_000_000)
    expect(await run(pnpm())).toBe('ok')
  })

  it("refuses another manager's install it has no record of", async () => {
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.package-lock.json': '{}',
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'node_modules/.cache/x': '',
    })
    expect(await run(pnpm())).toBe(
      'node_modules was installed by npm, not pnpm — run `pnpm install`',
    )
    // CONTROL: a tool's cache, or an install no manager recorded, is not judged.
    await rm(path.join(root, 'node_modules', '.package-lock.json'))
    expect(await run(pnpm())).toBe('ok')
    // Bun's hoisted linker removed pnpm's record and wrote none (walk seed
    // 4203): its lockfile beside the tree names it.
    await write({ 'bun.lock': '{}' })
    expect(await run(pnpm())).toBe(
      'node_modules was installed by bun, not pnpm — run `pnpm install`',
    )
    // CONTROL: a fresh clone that holds bun.lock has nothing installed.
    await rm(path.join(root, 'node_modules'), { recursive: true })
    expect(await run(pnpm())).toBe('ok')
    await rm(path.join(root, 'bun.lock'))
    // CONTROL: pnpm's own file says pnpm installed it (`virtualStoreDir` moves the record).
    await write({ 'node_modules/.package-lock.json': '{}', 'node_modules/.modules.yaml': '{}' })
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 12 under `lockfile.format: v13` writes its record in the v9
  // shape with `lockfileVersion: '13.0'`. Read as v13, it had no importers,
  // and a node_modules older than the lockfile passed.
  it('reads a v9-shaped record that says lockfileVersion 13.0', async () => {
    const v13 = (v: string): string => `{
	"lockfileVersion": "13.0",
	"projects": {
		".": {},
		"packages/a": {"dependencies": {"is-number": "${v}"}},
	},
	"packages": {
		"is-number@${v}": {"integrity": "sha512-${v}"},
	},
}
`
    const record = (v: string): string => pnpmLock(v).replace("'9.0'", "'13.0'")
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': v13('5.0.0'),
      'node_modules/.pnpm/lock.yaml': record('7.0.0'),
    })
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `pnpm install`",
    )
    await write({ 'node_modules/.pnpm/lock.yaml': record('5.0.0') })
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 11.29 records a workspace a `--filter` install left out as
  // `packages/a: {}`: every run of a filtered CI install was refused, "a's
  // is-number 5.0.0 is not installed", over a workspace never installed.
  it('takes a workspace a filtered install left out', async () => {
    const filtered = pnpmLock('5.0.0').replace(
      /  packages\/a:\n    dependencies:\n      is-number:\n        specifier: .*\n        version: .*\n/,
      '  packages/a: {}\n',
    )
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': filtered,
    })
    expect(await run(pnpm())).toBe('ok')
    // CONTROL: a workspace the install laid out (its node_modules there)
    // that lacks a dependency the lockfile names is still refused.
    await mkdir(path.join(root, 'packages', 'a', 'node_modules'), { recursive: true })
    expect(await run(pnpm())).toContain("packages/a's is-number 5.0.0 is not installed")
  })

  // pnpm 12.18: a pull added a devDependency nobody installed. Node found
  // the root's other version, and the build was saved under the new
  // lockfile's key; after `pnpm install` every run kept that build.
  it('refuses a devDependency a full install would have laid', async () => {
    const withDev = pnpmLock('5.0.0')
      .replace(
        '        version: 5.0.0\n\npackages:\n',
        '        version: 5.0.0\n    devDependencies:\n      ms:\n        specifier: 2.1.3\n        version: 2.1.3\n\npackages:\n',
      )
      .replace(
        '\nsnapshots:\n',
        '\n  ms@2.1.3:\n    resolution: {integrity: sha512-ms}\n\nsnapshots:\n',
      )
      .concat('\n  ms@2.1.3: {}\n')
    const modules = (dev: boolean): string =>
      `{\n  "included": {\n    "dependencies": true,\n    "devDependencies": ${dev},\n    "optionalDependencies": true\n  },\n  "nodeLinker": "isolated"\n}\n`
    await write({
      ...MANIFESTS,
      'packages/a/package.json':
        '{ "name": "a", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" }, "devDependencies": { "ms": "2.1.3" } }',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': withDev,
      'node_modules/.pnpm/lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.modules.yaml': modules(true),
    })
    await mkdir(path.join(root, 'packages', 'a', 'node_modules'), { recursive: true })
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (packages/a's ms 2.1.3 is not installed) — run `pnpm install`",
    )
    // CONTROL: a `--prod` install leaves devDependencies out on purpose.
    await write({ 'node_modules/.modules.yaml': modules(false) })
    expect(await run(pnpm())).toBe('ok')
    // CONTROL: installed.
    await write({
      'node_modules/.pnpm/lock.yaml': withDev,
      'node_modules/.modules.yaml': modules(true),
    })
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 12.18: a checkout removed packages/b (its gitignored node_modules
  // stayed), and a filtered install kept b's record and what b reached:
  // "ms@2.1.3 is installed, and the lockfile does not list it", while pnpm
  // said "Already up to date".
  it('takes the record of a workspace the lockfile no longer has', async () => {
    const record = pnpmLock('5.0.0')
      .replace(
        '\npackages:\n',
        '\n  packages/b:\n    dependencies:\n      ms:\n        specifier: 2.1.3\n        version: 2.1.3\n\npackages:\n',
      )
      .replace(
        '\nsnapshots:\n',
        '\n  ms@2.1.3:\n    resolution: {integrity: sha512-ms}\n\nsnapshots:\n',
      )
      .concat('\n  ms@2.1.3: {}\n')
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': record,
    })
    await mkdir(path.join(root, 'packages', 'b', 'node_modules'), { recursive: true })
    expect(await run(pnpm())).toBe('ok')
    // CONTROL: the same package reached from a workspace the lockfile has.
    await write({
      'node_modules/.pnpm/lock.yaml': record
        .replace('  packages/b:\n', '  .:\n')
        .replace('  .: {}\n', ''),
    })
    expect(await run(pnpm())).toContain('is installed, and the lockfile does not list it')
    // CONTROL: the root counts even where the lockfile lists no `.`.
    await write({ 'pnpm-lock.yaml': pnpmLock('5.0.0').replace('  .: {}\n', '') })
    expect(await run(pnpm())).toContain('is installed, and the lockfile does not list it')
  })

  // pnpm 11.28 keeps what an earlier install recorded for a workspace a
  // `--filter` install left out: after a checkout, every run was refused
  // over a workspace never installed.
  it('takes a workspace an isolated filtered install left out with an old record', async () => {
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': pnpmLock('4.0.0'),
      'node_modules/.modules.yaml': '{\n  "nodeLinker": "isolated"\n}\n',
    })
    expect(await run(pnpm())).toBe('ok')
    // CONTROL: the hoisted linker may link a workspace from the root, so
    // the record still counts.
    await write({ 'node_modules/.modules.yaml': '{\n  "nodeLinker": "hoisted"\n}\n' })
    expect(await run(pnpm())).toContain('is-number is 4.0.0')
    // CONTROL: a workspace the install laid out still has to match.
    await write({ 'node_modules/.modules.yaml': '{\n  "nodeLinker": "isolated"\n}\n' })
    await mkdir(path.join(root, 'packages', 'a', 'node_modules'), { recursive: true })
    expect(await run(pnpm())).toContain('is-number is 4.0.0')
  })

  // pnpm 12.18 with `shamefullyHoist`: a pull added packages/d (is-number
  // 5.0.0) after the install. Its task found the root's hoisted 7.0.0,
  // built against it and was saved under the new lockfile's key; after
  // `pnpm install` every run replayed the 7.0.0 build.
  it('refuses a workspace a pull added where Node finds another version', async () => {
    const withD = pnpmLock('7.0.0')
      .replace(
        '\npackages:\n',
        '\n  packages/d:\n    dependencies:\n      is-number:\n        specifier: 5.0.0\n        version: 5.0.0\n\npackages:\n',
      )
      .replace(
        '\nsnapshots:\n',
        '\n  is-number@5.0.0:\n    resolution: {integrity: sha512-5.0.0}\n\nsnapshots:\n',
      )
      .concat('\n  is-number@5.0.0: {}\n')
    await write({
      ...MANIFESTS,
      'packages/d/package.json':
        '{ "name": "d", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': withD,
      'node_modules/.pnpm/lock.yaml': pnpmLock('7.0.0'),
      'node_modules/.modules.yaml': '{\n  "nodeLinker": "isolated"\n}\n',
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(pnpm(), 'packages/d')).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (packages/d's is-number is 7.0.0, the lockfile names 5.0.0) — run `pnpm install`",
    )
    // CONTROL: the record's own workspaces run.
    expect(await run(pnpm())).toBe('ok')
    // CONTROL: nothing hoisted to find, so the task fails on its own.
    await rm(path.join(root, 'node_modules', 'is-number'), { recursive: true })
    expect(await run(pnpm(), 'packages/d')).toBe('ok')
    // CONTROL: the version the lockfile names.
    await write({ 'node_modules/is-number/package.json': pkg('5.0.0') })
    expect(await run(pnpm(), 'packages/d')).toBe('ok')
  })

  // pnpm 12.18, isolated: a checkout removed packages/d and a later one
  // brought it back at another version, with no install between. d's
  // gitignored node_modules stayed, linking the old ms, which its task
  // built against and saved under the new lockfile's key.
  it('refuses a workspace back from a checkout with its old node_modules', async () => {
    const withD = pnpmLock('7.0.0')
      .replace(
        '\npackages:\n',
        '\n  packages/d:\n    dependencies:\n      is-number:\n        specifier: 5.0.0\n        version: 5.0.0\n\npackages:\n',
      )
      .replace(
        '\nsnapshots:\n',
        '\n  is-number@5.0.0:\n    resolution: {integrity: sha512-5.0.0}\n\nsnapshots:\n',
      )
      .concat('\n  is-number@5.0.0: {}\n')
    await write({
      ...MANIFESTS,
      'packages/d/package.json':
        '{ "name": "d", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': withD,
      'node_modules/.pnpm/lock.yaml': pnpmLock('7.0.0'),
      'node_modules/.modules.yaml': '{\n  "nodeLinker": "isolated"\n}\n',
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
      'packages/d/node_modules/is-number/package.json': pkg('4.0.0'),
    })
    expect(await run(pnpm(), 'packages/d')).toContain("packages/d's is-number is 4.0.0")
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 11.25/11.28 after a checkout and a filtered install: the record
  // keeps launch-editor@2.14.1 → shell-quote 1.12.0 while the store links
  // the lockfile's 1.10.0, so every run was refused until a full install.
  // A mixed-case or long name's store folder is cut and hashed (sha256).
  for (const [parent, dir] of [
    ['is-number', 'is-number@5.0.0'],
    ['Is-Number', 'Is-Number@5.0.0_495a5800f000cc9498768c0e6980ac8e'],
  ] as const) {
    it(`takes a dependency the store links as the lockfile names, whatever the record keeps (${dir})`, async () => {
      const lock = (child: string): string => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/a:
    dependencies:
      ${parent}:
        specifier: 5.0.0
        version: 5.0.0

packages:

  ${parent}@5.0.0:
    resolution: {integrity: sha512-5.0.0}

  kind-of@1.0.0:
    resolution: {integrity: sha512-k1}

  kind-of@2.0.0:
    resolution: {integrity: sha512-k2}

snapshots:

  ${parent}@5.0.0:
    dependencies:
      kind-of: ${child}

  kind-of@1.0.0: {}

  kind-of@2.0.0: {}
`
      const store = path.join(root, 'node_modules', '.pnpm')
      const link = path.join(store, dir, 'node_modules', 'kind-of')
      const linkTo = async (v: string): Promise<void> => {
        await rm(link, { force: true })
        await mkdir(path.join(store, `kind-of@${v}`, 'node_modules', 'kind-of'), {
          recursive: true,
        })
        await symlink(`../../kind-of@${v}/node_modules/kind-of`, link)
      }
      await write({
        ...MANIFESTS,
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'pnpm-lock.yaml': lock('2.0.0')
          .replace(/\n  kind-of@1\.0\.0:[^\n]*\n[^\n]*\n/, '\n')
          .replace('\n  kind-of@1.0.0: {}\n', ''),
        'node_modules/.pnpm/lock.yaml': lock('1.0.0'),
      })
      await mkdir(path.dirname(link), { recursive: true })
      await linkTo('2.0.0')
      expect(await run(pnpm())).toBe('ok')
      // CONTROL: the store still links the old one (a pull with no install).
      await linkTo('1.0.0')
      expect(await run(pnpm())).toContain('kind-of is 1.0.0, the lockfile names 2.0.0')
      // CONTROL: a record lacking the lockfile's version checks nothing past it.
      await linkTo('2.0.0')
      await write({
        'node_modules/.pnpm/lock.yaml': lock('1.0.0').replace('\n  kind-of@2.0.0: {}\n', ''),
      })
      expect(await run(pnpm())).toContain(
        'kind-of@1.0.0 is installed, and the lockfile does not list it',
      )
      await write({ 'node_modules/.pnpm/lock.yaml': lock('1.0.0') })
      // CONTROL: no link to read.
      await rm(link, { force: true })
      expect(await run(pnpm())).toContain(
        'kind-of@1.0.0 is installed, and the lockfile does not list it',
      )
    })
  }

  // pnpm 12.18: an override (`is-odd>is-number`) moving a dependency to a
  // version another package already installs, lockfile only: no package is
  // added, and the store still links the record's (walk seed 3308).
  it('refuses a package the store links to the dependency the record names', async () => {
    const lock = kindOfLock
    const store = path.join(root, 'node_modules', '.pnpm')
    const link = path.join(store, 'is-number@5.0.0', 'node_modules', 'kind-of')
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': lock('2.0.0'),
      'node_modules/.pnpm/lock.yaml': lock('1.0.0'),
      'node_modules/.modules.yaml': '{\n  "nodeLinker": "isolated"\n}\n',
      'packages/a/node_modules/is-number/package.json': pkg('5.0.0'),
      'packages/a/node_modules/kind-of/package.json': '{ "name": "kind-of", "version": "1.0.0" }',
    })
    for (const v of ['1.0.0', '2.0.0'])
      await mkdir(path.join(store, `kind-of@${v}`, 'node_modules', 'kind-of'), { recursive: true })
    await mkdir(path.dirname(link), { recursive: true })
    await symlink('../../kind-of@1.0.0/node_modules/kind-of', link)
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (is-number@5.0.0's kind-of is 1.0.0, the lockfile names 2.0.0) — run `pnpm install`",
    )
    // CONTROL: the install relinks it.
    await rm(link)
    await symlink('../../kind-of@2.0.0/node_modules/kind-of', link)
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 12.18 with `enableGlobalVirtualStore`: the store's folders are
  // named by a hash of each package's graph, so the links in
  // node_modules/.pnpm were never there to read (walk seed 2105).
  it('refuses a package the global virtual store links to the dependency the record names', async () => {
    const gvs = path.join(root, 'gvs')
    const at = (name: string, v: string) => path.join(gvs, name, v, `h-${v}`, 'node_modules', name)
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': kindOfLock('2.0.0'),
      'node_modules/.pnpm/lock.yaml': kindOfLock('1.0.0'),
      'node_modules/.modules.yaml':
        '{\n  "nodeLinker": "isolated",\n  "virtualStoreDir": "../gvs"\n}\n',
      'gvs/is-number/5.0.0/h-5.0.0/node_modules/is-number/package.json': pkg('5.0.0'),
      'gvs/kind-of/1.0.0/h-1.0.0/node_modules/kind-of/package.json':
        '{ "name": "kind-of", "version": "1.0.0" }',
      'gvs/kind-of/2.0.0/h-2.0.0/node_modules/kind-of/package.json':
        '{ "name": "kind-of", "version": "2.0.0" }',
    })
    await mkdir(path.join(root, 'packages/a/node_modules'), { recursive: true })
    await symlink(at('is-number', '5.0.0'), path.join(root, 'packages/a/node_modules/is-number'))
    await symlink(at('kind-of', '1.0.0'), path.join(root, 'packages/a/node_modules/kind-of'))
    const link = path.join(path.dirname(at('is-number', '5.0.0')), 'kind-of')
    await symlink(at('kind-of', '1.0.0'), link)
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (is-number@5.0.0's kind-of is 1.0.0, the lockfile names 2.0.0) — run `pnpm install`",
    )
    // CONTROL: the install relinks it.
    await rm(link)
    await symlink(at('kind-of', '2.0.0'), link)
    expect(await run(pnpm())).toBe('ok')
  })

  it('refuses a package the hoisted linker left beside the dependency the record names', async () => {
    const modules = (nested: boolean) =>
      JSON.stringify({
        nodeLinker: 'hoisted',
        hoistedLocations: {
          'is-number@5.0.0': ['node_modules/is-number'],
          'kind-of@1.0.0': ['node_modules/kind-of'],
          ...(nested ? { 'kind-of@2.0.0': ['node_modules/is-number/node_modules/kind-of'] } : {}),
        },
      })
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': kindOfLock('2.0.0'),
      'node_modules/.pnpm/lock.yaml': kindOfLock('1.0.0'),
      'node_modules/.modules.yaml': modules(false),
      'node_modules/is-number/package.json': pkg('5.0.0'),
      'node_modules/kind-of/package.json': '{ "name": "kind-of", "version": "1.0.0" }',
      'node_modules/is-number/node_modules/kind-of/package.json':
        '{ "name": "kind-of", "version": "2.0.0" }',
    })
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (is-number@5.0.0's kind-of is 1.0.0, the lockfile names 2.0.0) — run `pnpm install`",
    )
    // CONTROL: the install nests 2.0.0 where is-number finds it.
    await write({ 'node_modules/.modules.yaml': modules(true) })
    expect(await run(pnpm())).toBe('ok')
    // A filtered install emptied the nested folder it still records (walk
    // seed 4423): Node finds the hoisted 1.0.0.
    await rm(path.join(root, 'node_modules/is-number/node_modules/kind-of'), { recursive: true })
    expect(await run(pnpm())).toContain("is-number@5.0.0's kind-of is 1.0.0")
    await write({
      'node_modules/is-number/node_modules/kind-of/package.json':
        '{ "name": "kind-of", "version": "2.0.0" }',
    })
    // The record agreeing with the lockfile: a filtered install hoisted
    // over the nested copy it never laid (walk seed 3810).
    await write({
      'node_modules/.pnpm/lock.yaml': kindOfLock('2.0.0'),
      'node_modules/.modules.yaml': modules(false),
    })
    expect(await run(pnpm())).toContain("is-number@5.0.0's kind-of is 1.0.0")
    await write({
      'node_modules/.pnpm/lock.yaml': kindOfLock('1.0.0'),
      'node_modules/.modules.yaml': modules(true),
    })
    // A second copy of is-number still finds the old one.
    const two = JSON.parse(modules(true))
    two.hoistedLocations['is-number@5.0.0'].push('packages/a/node_modules/is-number')
    await write({ 'node_modules/.modules.yaml': JSON.stringify(two) })
    expect(await run(pnpm())).toContain("is-number@5.0.0's kind-of is 1.0.0")
  })

  // pnpm 12.18: a filtered install laid packages/a's is-number from another
  // lockfile and kept a's record, which agrees with the lockfile checked
  // out after it (walk seed 3628).
  it('refuses an importer whose hoisted dependency is another version than its record', async () => {
    const modules = (at: string) =>
      JSON.stringify({
        nodeLinker: 'hoisted',
        hoistedLocations: { [`is-number@${at}`]: ['packages/a/node_modules/is-number'] },
      })
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('7.0.0'),
      'node_modules/.pnpm/lock.yaml': pnpmLock('7.0.0'),
      'node_modules/.modules.yaml': modules('5.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (packages/a's is-number is 5.0.0, the lockfile names 7.0.0) — run `pnpm install`",
    )
    await write({ 'node_modules/.modules.yaml': modules('7.0.0') })
    expect(await run(pnpm())).toBe('ok')
    // pnpm 12.18 after a filtered install over another (walk seed 3638):
    // two versions recorded in one folder.
    const two = JSON.parse(modules('7.0.0'))
    two.hoistedLocations['is-number@5.0.0'] = ['packages/a/node_modules/is-number']
    await write({ 'node_modules/.modules.yaml': JSON.stringify(two) })
    expect(await run(pnpm())).toBe(
      'node_modules was installed from a different pnpm-lock.yaml (is-number@7.0.0 and is-number@5.0.0 are both recorded at packages/a/node_modules/is-number) — run `pnpm install`',
    )
  })

  // pnpm 12.18's hoisted linker lays one copy of a package two importers
  // want with other peers: the lockfile names b's `u@1.0.0(r@2.0.0)`, the
  // folder holds the root's `u@1.0.0(r@1.0.0)`, every install alike (walk
  // seed 6519). Refused, no install ever passed.
  it('takes a hoisted copy recorded with other peers', async () => {
    const lock = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      r:
        specifier: 1.0.0
        version: 1.0.0
      u:
        specifier: 1.0.0
        version: 1.0.0(r@1.0.0)

  packages/a:
    dependencies:
      r:
        specifier: 2.0.0
        version: 2.0.0
      u:
        specifier: 1.0.0
        version: 1.0.0(r@2.0.0)

packages:

  r@1.0.0:
    resolution: {integrity: sha512-r1}

  r@2.0.0:
    resolution: {integrity: sha512-r2}

  u@1.0.0:
    resolution: {integrity: sha512-u1}
    peerDependencies:
      r: '*'

snapshots:

  r@1.0.0: {}

  r@2.0.0: {}

  u@1.0.0(r@1.0.0):
    dependencies:
      r: 1.0.0

  u@1.0.0(r@2.0.0):
    dependencies:
      r: 2.0.0
`
    const modules = (u: string) =>
      JSON.stringify({
        nodeLinker: 'hoisted',
        hoistedLocations: {
          'r@1.0.0': ['node_modules/r'],
          'r@2.0.0': ['packages/a/node_modules/r'],
          [`u@${u}`]: ['node_modules/u'],
        },
      })
    await write({
      'package.json':
        '{ "name": "root", "private": true, "dependencies": { "r": "1.0.0", "u": "1.0.0" } }',
      'packages/a/package.json':
        '{ "name": "a", "version": "1.0.0", "dependencies": { "r": "2.0.0", "u": "1.0.0" } }',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': lock,
      'node_modules/.pnpm/lock.yaml': lock,
      'node_modules/.modules.yaml': modules('1.0.0(r@1.0.0)'),
      'node_modules/r/package.json': '{ "name": "r", "version": "1.0.0" }',
      'node_modules/u/package.json': '{ "name": "u", "version": "1.0.0" }',
      'packages/a/node_modules/r/package.json': '{ "name": "r", "version": "2.0.0" }',
    })
    expect(await run(pnpm())).toBe('ok')
    // CONTROL: a patch is the copy's own bytes, not a peer.
    await write({ 'node_modules/.modules.yaml': modules('1.0.0(patch_hash=p1)(r@1.0.0)') })
    expect(await run(pnpm())).toContain(
      "the root's u is 1.0.0(patch_hash=p1)(r@1.0.0), the lockfile names 1.0.0(r@1.0.0)",
    )
    // CONTROL: another version of it still refuses.
    await write({ 'node_modules/.modules.yaml': modules('0.9.0(r@1.0.0)') })
    expect(await run(pnpm())).toContain(
      "the root's u is 0.9.0(r@1.0.0), the lockfile names 1.0.0(r@1.0.0)",
    )
  })

  it('refuses an importer linking another version than the lockfile names', async () => {
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': pnpmLock('7.0.0'),
    })
    expect(await run(pnpm())).toBe(
      "node_modules was installed from a different pnpm-lock.yaml (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `pnpm install`",
    )
    await write({ 'node_modules/.pnpm/lock.yaml': pnpmLock('5.0.0') })
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 12 registry revisions (`pnpm update --patches`) and a rebuilt
  // local tarball keep the key and move the integrity: a pulled lockfile
  // with no install built against the old bytes under the new key.
  it('refuses one package key installed from other bytes', async () => {
    const revised = pnpmLock('5.0.0').replace(
      'resolution: {integrity: sha512-5.0.0}',
      'resolution: {integrity: sha512-r1, revision: 1}',
    )
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': revised,
      'node_modules/.pnpm/lock.yaml': pnpmLock('5.0.0'),
    })
    expect(await run(pnpm())).toBe(
      'node_modules was installed from a different pnpm-lock.yaml (is-number@5.0.0 is installed from other bytes than the lockfile names) — run `pnpm install`',
    )
    await write({ 'node_modules/.pnpm/lock.yaml': revised })
    expect(await run(pnpm())).toBe('ok')
  })

  // pnpm 10.28 after `pnpm add -w -D prettier@3.3.3` over 3.4.2 (`pnpm
  // update`, `pnpm --filter x remove is-odd` alike): the record keeps the
  // old package, no importer reaching it, until a plain `pnpm install`.
  const withPrettier = (v: string, orphan: string): string =>
    pnpmLock('5.0.0')
      .replace(
        '  .: {}',
        `  .:\n    devDependencies:\n      prettier:\n        specifier: ${v}\n        version: ${v}`,
      )
      .replace(
        'packages:\n',
        `packages:\n\n  prettier@${v}:\n    resolution: {integrity: sha512-${v}}\n    engines: {node: '>=14'}\n    hasBin: true\n${orphan === '' ? '' : `\n  prettier@${orphan}:\n    resolution: {integrity: sha512-${orphan}}\n    engines: {node: '>=14'}\n    hasBin: true\n`}`,
      )
      .replace(
        'snapshots:\n',
        `snapshots:\n\n  prettier@${v}: {}\n${orphan === '' ? '' : `\n  prettier@${orphan}: {}\n`}`,
      )

  it('takes a package the install left behind that no importer reaches', async () => {
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': withPrettier('3.3.3', ''),
      'node_modules/.pnpm/lock.yaml': withPrettier('3.3.3', '3.4.2'),
    })
    expect(await run(pnpm())).toBe('ok')
  })

  // A pull that moves a transitive version under an unchanged importer:
  // the old one is still reached, so it is another install.
  it('refuses a package an importer reaches that the lockfile does not list', async () => {
    const lock = (v: string): string =>
      pnpmLock('5.0.0')
        .replace(
          'packages:\n',
          `packages:\n\n  kind-of@${v}:\n    resolution: {integrity: sha512-${v}}\n`,
        )
        .replace(
          '  is-number@5.0.0: {}',
          `  is-number@5.0.0:\n    dependencies:\n      kind-of: ${v}\n\n  kind-of@${v}: {}`,
        )
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': lock('3.2.2'),
      'node_modules/.pnpm/lock.yaml': lock('3.2.0'),
    })
    expect(await run(pnpm())).toBe(
      'node_modules was installed from a different pnpm-lock.yaml (kind-of@3.2.0 is installed, and the lockfile does not list it) — run `pnpm install`',
    )
  })
})

const yarnClassic = (
  v: string,
): string => `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


is-number@${v}:
  version "${v}"
  resolved "https://registry.yarnpkg.com/is-number/-/is-number-${v}.tgz#${v}"
  integrity sha512-${v}
`
const integrity = (v: string): string =>
  JSON.stringify({
    systemParams: 'linux-x64-127',
    topLevelPatterns: ['a@1.0.0', `is-number@${v}`],
    lockfileEntries: {
      [`is-number@${v}`]: `https://registry.yarnpkg.com/is-number/-/is-number-${v}.tgz#${v}`,
    },
  })

const yarnBerry = (
  v: string,
): string => `# This file is generated by running "yarn install" inside your project.

__metadata:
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
const yarnState = (
  v: string,
): string => `# Warning: This file is automatically generated. Removing it is fine, but will
# cause your node_modules installation to become invalidated.

__metadata:
  version: 1
  nmMode: classic

"a@workspace:packages/a":
  locations:
    - "node_modules/a"

"is-number@npm:${v}":
  locations:
    - "node_modules/is-number"

"root@workspace:.":
  locations:
    - ""
`

/** is-odd asks for ^6, keyed by `six`; is-number 7 for a. */
const oddLock = (six: string): string => `${yarnBerry('7.0.0')}
"${six}":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/6.0.0
  languageName: node
  linkType: hard

"is-odd@npm:3.0.1":
  version: 3.0.1
  resolution: "is-odd@npm:3.0.1"
  dependencies:
    is-number: "npm:^6.0.0"
  checksum: 10c0/3.0.1
  languageName: node
  linkType: hard
`
const OVERRIDE =
  '{ "name": "root", "private": true, "workspaces": ["packages/*"], "resolutions": { "is-odd/is-number": "7.0.0" } }'

describe('yarn(): node_modules/.yarn-integrity (1) and .yarn-state.yml (2+)', () => {
  it('refuses an entry Yarn 1 installed that the lockfile does not list', async () => {
    await write({
      ...MANIFESTS,
      'yarn.lock': yarnClassic('5.0.0'),
      'node_modules/.yarn-integrity': integrity('7.0.0'),
    })
    expect(await run(yarn())).toBe(
      'node_modules was installed from a different yarn.lock (is-number@7.0.0 is installed, and the lockfile does not list it) — run `yarn install`',
    )
    await write({ 'node_modules/.yarn-integrity': integrity('5.0.0') })
    expect(await run(yarn())).toBe('ok')
  })

  // A pull's most common change: an entry the lockfile adds, run before
  // the install. A `--production` install records the flag and no dev entry.
  it('refuses an entry the lockfile adds that Yarn 1 did not install, but not under --production', async () => {
    const added = `${yarnClassic('5.0.0')}
kleur@4.1.5:
  version "4.1.5"
  resolved "https://registry.yarnpkg.com/kleur/-/kleur-4.1.5.tgz#4.1.5"
  integrity sha512-kleur
`
    const record = (flags: string[]): string =>
      JSON.stringify({ ...JSON.parse(integrity('5.0.0')), flags })
    await write({
      ...MANIFESTS,
      'yarn.lock': added,
      'node_modules/.yarn-integrity': record([]),
    })
    expect(await run(yarn())).toBe(
      'node_modules was installed from a different yarn.lock (kleur@4.1.5 is not installed) — run `yarn install`',
    )
    await write({ 'node_modules/.yarn-integrity': record(['production']) })
    expect(await run(yarn())).toBe('ok')
  })

  // Yarn 1.22: a pull added packages/d asking for is-number 5.0.0, which
  // yarn.lock already held for another workspace, so the lockfile and its
  // record stayed as they were. d's task found the root's hoisted 7.0.0,
  // built against it and was saved; after `yarn install` every run replayed
  // the 7.0.0 build. The record names the workspaces it laid out.
  it('refuses a Yarn 1 workspace a pull added where Node finds another version', async () => {
    const entry = (v: string): string =>
      `https://registry.yarnpkg.com/is-number/-/is-number-${v}.tgz#${v}`
    const both = `${yarnClassic('7.0.0')}
is-number@5.0.0:
  version "5.0.0"
  resolved "${entry('5.0.0')}"
  integrity sha512-5.0.0
`
    const record = (workspaces: string[]): string =>
      JSON.stringify({
        systemParams: 'linux-x64-127',
        flags: [],
        topLevelPatterns: [...workspaces, 'is-number@5.0.0', 'is-number@7.0.0'],
        lockfileEntries: { 'is-number@5.0.0': entry('5.0.0'), 'is-number@7.0.0': entry('7.0.0') },
      })
    await write({
      ...MANIFESTS,
      'packages/b/package.json':
        '{ "name": "b", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
      'packages/d/package.json':
        '{ "name": "d", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
      'yarn.lock': both,
      'node_modules/.yarn-integrity': record(['a@1.0.0', 'b@1.0.0']),
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'packages/b/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    expect(await run(yarn(), 'packages/d')).toBe(
      "node_modules was installed from a different yarn.lock (packages/d's is-number is 7.0.0, the lockfile names 5.0.0) — run `yarn install`",
    )
    // CONTROL: the workspaces the install laid out run.
    expect(await run(yarn())).toBe('ok')
    // A verdict kept from before d came still reads d: its folder is new.
    await rm(path.join(root, 'packages', 'd'), { recursive: true })
    await rm(cacheDir, { recursive: true })
    await mkdir(cacheDir, { recursive: true })
    const past = new Date(Date.now() - 60_000)
    for (const rel of [
      'yarn.lock',
      'node_modules/.yarn-integrity',
      'node_modules',
      'packages',
      'package.json',
      'packages/a/package.json',
      'packages/b/package.json',
    ])
      await utimes(path.join(root, rel), past, past)
    expect(await run(yarn())).toBe('ok')
    expect(readdirSync(cacheDir).some((f) => f.startsWith('vx-lockfile-installed-'))).toBe(true)
    await write({
      'packages/d/package.json':
        '{ "name": "d", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
    })
    expect(await run(yarn(), 'packages/d')).toContain("packages/d's is-number is 7.0.0")
    // CONTROL: once installed, d is in the record.
    await write({
      'node_modules/.yarn-integrity': record(['a@1.0.0', 'b@1.0.0', 'd@1.0.0']),
      'packages/d/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    expect(await run(yarn(), 'packages/d')).toBe('ok')
  })

  // Yarn 1.22 (walk seed 501): a pull moved a's is-number from 7.0.0 to
  // 5.0.0, which yarn.lock already held for b, so neither yarn.lock nor the
  // record changed. a's task found its installed 7.0.0 and was saved under
  // the key 5.0.0 names; after `yarn install` every run replayed it. A
  // plain `yarn install` then says "Already up-to-date" and leaves 7.0.0
  // (walk seed 725), so the refusal names `--check-files`.
  it('refuses a Yarn 1 workspace whose range moved to a version already locked', async () => {
    const entry = (v: string): string =>
      `https://registry.yarnpkg.com/is-number/-/is-number-${v}.tgz#${v}`
    await write({
      ...MANIFESTS,
      'packages/b/package.json':
        '{ "name": "b", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
      'yarn.lock': `${yarnClassic('7.0.0')}
is-number@5.0.0:
  version "5.0.0"
  resolved "${entry('5.0.0')}"
  integrity sha512-5.0.0
`,
      'node_modules/.yarn-integrity': JSON.stringify({
        systemParams: 'linux-x64-127',
        flags: [],
        topLevelPatterns: ['a@1.0.0', 'b@1.0.0', 'is-number@5.0.0', 'is-number@7.0.0'],
        lockfileEntries: { 'is-number@5.0.0': entry('5.0.0'), 'is-number@7.0.0': entry('7.0.0') },
      }),
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'packages/b/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    const past = new Date(Date.now() - 60_000)
    for (const rel of [
      'yarn.lock',
      'node_modules/.yarn-integrity',
      'node_modules',
      'packages',
      'package.json',
      'packages/a/package.json',
      'packages/b/package.json',
    ])
      await utimes(path.join(root, rel), past, past)
    expect(await run(yarn())).toBe('ok')
    expect(readdirSync(cacheDir).some((f) => f.startsWith('vx-lockfile-installed-'))).toBe(true)
    // The pull: a's manifest alone moves, past the kept verdict.
    await write({
      'packages/a/package.json':
        '{ "name": "a", "version": "1.0.0", "dependencies": { "is-number": "5.0.0" } }',
    })
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `yarn install --check-files`",
    )
    // CONTROL: the install puts 5.0.0 where a finds it.
    await write({ 'packages/a/node_modules/is-number/package.json': pkg('5.0.0') })
    expect(await run(yarn())).toBe('ok')
  })

  // npm 11 then Yarn 4.19 in one checkout: npm nested a's is-number at
  // another version, and Yarn, which never prunes a folder its state does
  // not list, left it: `yarn install` alone never cleared the refusal.
  it('names a nested copy another tool left beside a Yarn 2+ install', async () => {
    await write({
      ...MANIFESTS,
      'yarn.lock': yarnBerry('5.0.0'),
      'node_modules/.yarn-state.yml': yarnState('5.0.0'),
      'node_modules/is-number/package.json': pkg('5.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `rm -rf packages/a/node_modules/is-number` and `yarn install`",
    )
    // One the state lists at another version than is there (walk seed 7533):
    // Yarn trusts its state, and lays nothing anew.
    const listed = yarnState('5.0.0').replace(
      '"node_modules/is-number"',
      '"node_modules/is-number"\n    - "packages/a/node_modules/is-number"',
    )
    await write({ 'node_modules/.yarn-state.yml': listed })
    expect(await run(yarn())).toContain(
      'run `rm -rf packages/a/node_modules/is-number` and `yarn install`',
    )
    // CONTROL: a copy the state lists as what is there is Yarn's own stale
    // install, which the install fixes.
    await write({
      'yarn.lock': oddLock('is-number@npm:6.0.0'),
      'node_modules/.yarn-state.yml': `${yarnState('7.0.0')}
"is-number@npm:6.0.0":
  locations:
    - "packages/a/node_modules/is-number"
`,
      'node_modules/is-number/package.json': pkg('7.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('6.0.0'),
    })
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 6.0.0, the lockfile names 7.0.0) — run `yarn install`",
    )
  })

  it('refuses a package Yarn 2+ installed that the lockfile does not resolve to', async () => {
    await write({
      ...MANIFESTS,
      'yarn.lock': yarnBerry('5.0.0'),
      'node_modules/.yarn-state.yml': yarnState('7.0.0'),
    })
    expect(await run(yarn())).toBe(
      'node_modules was installed from a different yarn.lock (is-number@npm:7.0.0 is installed, and the lockfile does not list it) — run `yarn install`',
    )
    await write({ 'node_modules/.yarn-state.yml': yarnState('5.0.0') })
    expect(await run(yarn())).toBe('ok')
  })

  // A pull that moves a workspace to a version the lockfile already holds
  // for another package (is-odd keeps is-number 6): the old install has no
  // package the new lockfile lacks, only one it now lacks (Yarn 4.19).
  it('refuses a Yarn 2+ workspace dependency installed at another version than the lockfile names', async () => {
    const both = yarnBerry('7.0.0').replace(
      '"is-number@npm:7.0.0":',
      `"is-number@npm:6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/6.0.0
  languageName: node
  linkType: hard

"is-number@npm:7.0.0":`,
    )
    await write({
      ...MANIFESTS,
      'yarn.lock': both,
      'node_modules/.yarn-state.yml': yarnState('6.0.0'),
      'node_modules/is-number/package.json': pkg('6.0.0'),
    })
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 6.0.0, the lockfile names 7.0.0) — run `yarn install`",
    )
    await write({ 'node_modules/is-number/package.json': pkg('7.0.0') })
    expect(await run(yarn())).toBe('ok')
    // A catalog edit naming the entry already installed, before the install:
    // yarn.lock and the state stay as they were, the kept match does not.
    await write({
      'yarn.lock': both.replace('is-number: "npm:7.0.0"', 'is-number: "catalog:"'),
      '.yarnrc.yml': 'catalog:\n  is-number: 6.0.0\n',
    })
    await write({ 'node_modules/is-number/package.json': pkg('6.0.0') })
    const past = new Date(Date.now() - 60_000)
    for (const rel of ['yarn.lock', '.yarnrc.yml', 'node_modules/.yarn-state.yml']) {
      await utimes(path.join(root, rel), past, past)
    }
    expect(await run(yarn())).toBe('ok')
    await write({ '.yarnrc.yml': 'catalog:\n  is-number: 7.0.0\n' })
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 6.0.0, the lockfile names 7.0.0) — run `yarn install`",
    )
    await write({ 'yarn.lock': both, '.yarnrc.yml': '' })
    // A focused install lists only the workspaces it installed, the root
    // always, without its dependencies: not checked. One it left out
    // refuses its own tasks where Node finds another version.
    await write({
      'node_modules/is-number/package.json': pkg('6.0.0'),
      'node_modules/.yarn-state.yml': yarnState('6.0.0').replace(/"a@workspace[^]*?\n\n/, ''),
    })
    expect(await run(yarn(), '.')).toBe('ok')
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 6.0.0, the lockfile names 7.0.0) — run `yarn install`",
    )
    // The root is listed by every focus, its dependencies not installed:
    // its is-number found is the focused workspace's (probed on babel).
    const rooted = both.replace(
      '  resolution: "root@workspace:."\n',
      '  resolution: "root@workspace:."\n  dependencies:\n    is-number: "npm:7.0.0"\n',
    )
    expect(rooted).not.toBe(both)
    const state = yarnState('6.0.0').replace(/"a@workspace[^]*?\n\n/, '')
    await write({
      'yarn.lock': rooted,
      'node_modules/.yarn-state.yml': `${state}\n"root@workspace:.":\n  locations:\n    - ""\n`,
    })
    expect(await run(yarn(), '.')).toBe('ok')
  })

  // A pull adds workspace a (is-number 7); the root keeps is-number 6. With
  // no install, Node finds the root's copy from a: it built against 6 and
  // was saved under the new lockfile's key (Yarn 4.19).
  it('refuses a Yarn 2+ workspace a pull added where Node finds another version', async () => {
    const lock = yarnBerry('7.0.0')
      .replace(
        '"is-number@npm:7.0.0":',
        `"is-number@npm:6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/6.0.0
  languageName: node
  linkType: hard

"is-number@npm:7.0.0":`,
      )
      .replace(
        '  resolution: "root@workspace:."\n',
        '  resolution: "root@workspace:."\n  dependencies:\n    is-number: "npm:6.0.0"\n',
      )
    const before = `${yarnState('6.0.0').replace(/"a@workspace[^]*?\n\n/, '')}`
    const refused = (whose: string) =>
      `node_modules was installed from a different yarn.lock (${whose} is-number is 6.0.0, the lockfile names 7.0.0) — run \`yarn install\``
    // The same pull bumps the root, which the state lists.
    const bumped = lock.replace('is-number: "npm:6.0.0"', 'is-number: "npm:7.0.0"')
    await write({
      ...MANIFESTS,
      'node_modules/.yarn-state.yml': before,
      'node_modules/is-number/package.json': pkg('6.0.0'),
      'yarn.lock': lock,
    })
    const installed = new Date(Date.now() - 60_000)
    await utimes(path.join(root, 'node_modules/.yarn-state.yml'), installed, installed)
    // a refuses its own tasks; the root's, listed and installed, run.
    expect(await run(yarn())).toBe(refused("packages/a's"))
    expect(await run(yarn(), '.')).toBe('ok')
    // A full install apart from a: the root is read too.
    await write({ 'yarn.lock': bumped })
    expect(await run(yarn(), '.')).toBe(refused("the root's"))
    // Yarn's record of the yarn.lock it installed from, v8-serialized:
    // lockFileChecksum is sha512 of 3 and the text (Yarn 4.19).
    const record = async (from: string, at: Date) => {
      const file = path.join(root, '.yarn/install-state.gz')
      const sum = new Bun.CryptoHasher('sha512').update(`3${from}`).digest('hex')
      await write({
        '.yarn/install-state.gz': Bun.gzipSync(`o"\x10lockFileChecksum"\x80\x01${sum}{`),
      })
      await utimes(file, at, at)
    }
    // A focus from this yarn.lock, restored with old mtimes onto a checkout,
    // its record written after build scripts ran: the root, listed without
    // its dependencies, is not read; a, left out, still refuses its own.
    await record(bumped, new Date(installed.getTime() + 5_000))
    expect(await run(yarn(), '.')).toBe('ok')
    expect(await run(yarn())).toBe(refused("packages/a's"))
    // `--mode=update-lockfile` wrote yarn.lock, then the record from it.
    const updated = new Date(Date.now() - 10_000)
    await utimes(path.join(root, 'yarn.lock'), updated, updated)
    await record(bumped, new Date())
    expect(await run(yarn(), '.')).toBe(refused("the root's"))
    // Yarn hashes yarn.lock's bytes, a byte order mark included.
    await write({ 'yarn.lock': `\uFEFF${bumped}` })
    await record(`\uFEFF${bumped}`, new Date(installed.getTime() + 5_000))
    expect(await run(yarn(), '.')).toBe('ok')
    // A focus after an unrelated pull: a's package.json older than the state.
    await write({ 'yarn.lock': bumped })
    await record(yarnBerry('6.0.0'), installed)
    const checkout = new Date(Date.now() - 90_000)
    await utimes(path.join(root, 'packages/a/package.json'), checkout, checkout)
    expect(await run(yarn(), '.')).toBe('ok')
    // The root depending on a: its code loads a's wrong copy too.
    await write({
      'yarn.lock': bumped.replace(
        '"root@workspace:."\n  dependencies:\n',
        '"root@workspace:."\n  dependencies:\n    a: "workspace:packages/a"\n',
      ),
    })
    expect(await run(yarn(), '.')).toBe(refused("packages/a's"))
    // CONTROL: the install puts a's own copy beside it, and the root's.
    await write({
      'node_modules/.yarn-state.yml': `${before}\n"a@workspace:packages/a":\n  locations:\n    - "node_modules/a"\n\n"is-number@npm:7.0.0":\n  locations:\n    - "packages/a/node_modules/is-number"\n`,
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
      'yarn.lock': lock,
    })
    expect(await run(yarn())).toBe('ok')
    expect(await run(yarn(), '.')).toBe('ok')
  })

  // `nodeLinker: pnpm` writes no .yarn-state.yml: its record is the store,
  // one directory per locator, named after the locator's hash (Yarn 4.19).
  it('refuses a package Yarn 2+ put in its pnpm store that the lockfile does not resolve to', async () => {
    const store = (v: string): Record<string, string> => ({
      [`node_modules/.store/is-number-npm-${v}-${v === '7.0.0' ? '060086935c' : 'ffffffffff'}/package/package.json`]:
        pkg(v),
      // A peer set's copy: virtual, named after no lockfile entry.
      'node_modules/.store/a-virtual-8d387c295e/package/package.json': '{}',
    })
    await write({ ...MANIFESTS, 'yarn.lock': yarnBerry('5.0.0'), ...store('7.0.0') })
    expect(await run(yarn())).toBe(
      'node_modules was installed from a different yarn.lock (node_modules/.store/is-number-npm-7.0.0-060086935c is installed, and the lockfile does not list it) — run `yarn install`',
    )
    await write({ 'yarn.lock': yarnBerry('7.0.0') })
    expect(await run(yarn())).toBe('ok')
  })

  // Yarn 4.19 `nodeLinker: pnpm` (walk seed 2001): a pull bumped a's
  // is-number to a version the store already held for another workspace,
  // so the store gained nothing. a still linked the old copy, built against
  // it and was saved under the new key; after `yarn install` every run
  // replayed it. Each workspace's link is read where Node finds it.
  it('refuses a Yarn 2+ pnpm-store workspace linking another version', async () => {
    const lock = `${yarnBerry('5.0.0')}
"is-number@npm:7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/7.0.0
  languageName: node
  linkType: hard
`
    await write({
      ...MANIFESTS,
      'yarn.lock': lock,
      'node_modules/.store/is-number-npm-5.0.0-60611fb090/package/package.json': pkg('5.0.0'),
      'node_modules/.store/is-number-npm-7.0.0-060086935c/package/package.json': pkg('7.0.0'),
    })
    await mkdir(path.join(root, 'packages/a/node_modules'), { recursive: true })
    const link = path.join(root, 'packages/a/node_modules/is-number')
    await symlink('../../../node_modules/.store/is-number-npm-7.0.0-060086935c/package', link)
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (packages/a's is-number is 7.0.0, the lockfile names 5.0.0) — run `yarn install`",
    )
    // CONTROL: the install links the version the lockfile names.
    await rm(link)
    await symlink('../../../node_modules/.store/is-number-npm-5.0.0-60611fb090/package', link)
    const past = new Date(Date.now() - 60_000)
    for (const rel of [
      'yarn.lock',
      'package.json',
      'node_modules',
      'node_modules/.store',
      'packages/a/node_modules',
    ])
      await utimes(path.join(root, rel), past, past)
    expect(await run(yarn())).toBe('ok')
    expect(readdirSync(cacheDir).some((f) => f.startsWith('vx-lockfile-installed-'))).toBe(true)
    // A relink the marker does not see moves past the kept verdict.
    await rm(link)
    await symlink('../../../node_modules/.store/is-number-npm-7.0.0-060086935c/package', link)
    expect(await run(yarn())).toContain("packages/a's is-number is 7.0.0")
  })

  it('refuses a Yarn 2+ pnpm-store package linking a dependency an override moved', async () => {
    const odd = 'node_modules/.store/is-odd-npm-3.0.1-93c3c3f41b'
    await write({
      ...MANIFESTS,
      'package.json': OVERRIDE,
      'yarn.lock': oddLock('is-number@npm:6.0.0'),
      'node_modules/.store/is-number-npm-6.0.0-30881e83e6/package/package.json': pkg('6.0.0'),
      'node_modules/.store/is-number-npm-7.0.0-060086935c/package/package.json': pkg('7.0.0'),
      [`${odd}/package/package.json`]: '{ "name": "is-odd", "version": "3.0.1" }',
    })
    await mkdir(path.join(root, odd, 'node_modules'), { recursive: true })
    const link = path.join(root, odd, 'node_modules/is-number')
    await symlink('../../is-number-npm-6.0.0-30881e83e6/package', link)
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (is-odd 3.0.1's is-number is 6.0.0, the lockfile names 7.0.0) — run `yarn install`",
    )
    // CONTROL: with no override, ^6 is keyed and the link is Yarn's.
    await write({
      'package.json': MANIFESTS['package.json'],
      'yarn.lock': oddLock('is-number@npm:6.0.0, is-number@npm:^6.0.0'),
    })
    expect(await run(yarn())).toBe('ok')
    // An override from 6 to 7 leaves yarn.lock as it was, past a kept verdict
    // (Yarn 4.19, walk seed 3005).
    const to = (v: string) => OVERRIDE.replace('"7.0.0"', `"${v}"`)
    await write({ 'package.json': to('6.0.0'), 'yarn.lock': oddLock('is-number@npm:6.0.0') })
    const past = new Date(Date.now() - 60_000)
    for (const rel of ['yarn.lock', 'package.json', 'node_modules', 'node_modules/.store'])
      await utimes(path.join(root, rel), past, past)
    expect(await run(yarn())).toBe('ok')
    await write({ 'package.json': to('7.0.0') })
    expect(await run(yarn())).toContain("is-odd 3.0.1's is-number is 6.0.0")
  })

  // Yarn 4.19 under `nmHoistingLimits: workspaces` lists only a workspace
  // another one links: a full install looked like a focus, so the listed
  // one, whose own node_modules a checkout left stale, was not read (walk
  // seed 4832).
  it('reads a listed workspace under nmHoistingLimits beside unlisted ones', async () => {
    await write({
      ...MANIFESTS,
      'packages/d/package.json': '{ "name": "d", "version": "1.0.0" }',
      'yarn.lock': `${yarnBerry('5.0.0')}
"d@workspace:packages/d":
  version: 0.0.0-use.local
  resolution: "d@workspace:packages/d"
  languageName: unknown
  linkType: soft
`,
      'node_modules/.yarn-state.yml': yarnState('5.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('7.0.0'),
      '.yarnrc.yml': 'nodeLinker: node-modules\n',
    })
    const old = new Date(Date.now() - 120_000)
    for (const rel of ['yarn.lock', 'packages/d/package.json'])
      await utimes(path.join(root, rel), old, old)
    // CONTROL: unlimited, a listed workspace beside an unlisted one is a focus.
    expect(await run(yarn())).toBe('ok')
    await write({ '.yarnrc.yml': 'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n' })
    expect(await run(yarn())).toContain("packages/a's is-number is 7.0.0, the lockfile names 5.0.0")
  })

  it('refuses a Yarn 2+ package whose dependency an override moved, where Node finds it', async () => {
    const state = yarnState('7.0.0').replace(
      '"root@workspace:."',
      `"is-number@npm:6.0.0":
  locations:
    - "node_modules/is-odd/node_modules/is-number"

"is-odd@npm:3.0.1":
  locations:
    - "node_modules/is-odd"

"root@workspace:."`,
    )
    await write({
      ...MANIFESTS,
      'package.json': OVERRIDE,
      'yarn.lock': oddLock('is-number@npm:6.0.0'),
      'node_modules/.yarn-state.yml': state,
      'node_modules/is-number/package.json': pkg('7.0.0'),
    })
    expect(await run(yarn())).toBe(
      "node_modules was installed from a different yarn.lock (is-odd 3.0.1's is-number is 6.0.0, the lockfile names 7.0.0) — run `yarn install`",
    )
    // CONTROL: with no override, ^6 is keyed and the nested copy is Yarn's.
    await write({
      'package.json': MANIFESTS['package.json'],
      'yarn.lock': oddLock('is-number@npm:6.0.0, is-number@npm:^6.0.0'),
    })
    expect(await run(yarn())).toBe('ok')
    // An override of another range, or of a parent's range, is not this one's.
    const over = (r: object) =>
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'], resolutions: r })
    await write({ 'package.json': over({ 'is-number@^5.0.0': '7.0.0' }) })
    expect(await run(yarn())).toBe('ok')
    await write({
      'package.json': over({ 'is-odd@3/is-number': '7.0.0' }),
      'yarn.lock': oddLock('is-number@npm:6.0.0'),
    })
    expect(await run(yarn())).toBe('ok')
    await write({ 'package.json': over({ 'is-number@^6.0.0': '7.0.0' }) })
    expect(await run(yarn())).toContain("is-odd 3.0.1's is-number is 6.0.0")
  })

  // Plug'n'Play writes no node_modules: its record is `.pnp.cjs`, the map
  // as a JSON string literal, escaped as Yarn 4.19 escapes it. After a pull
  // that bumped a version, `yarn run` ran the old one.
  it('refuses a package Yarn 2+ maps in .pnp.cjs that the lockfile does not resolve to', async () => {
    const state = (v: string): string =>
      JSON.stringify(
        {
          ignorePatternData: '(^(?:\\.yarn\\/sdks)$)',
          packageRegistryData: [
            [null, [[null, { packageLocation: './' }]]],
            ['a', [['workspace:packages/a', { packageDependencies: [['is-number', `npm:${v}`]] }]]],
            ['is-number', [[`npm:${v}`, { packageLocation: "../it's/is-number/" }]]],
            ['a', [['virtual:0123#workspace:packages/a', {}]]],
            ['root', [['workspace:.', {}]]],
          ],
        },
        null,
        2,
      )
    const pnp = (v: string): string =>
      `#!/usr/bin/env node\n"use strict";\n\nconst RAW_RUNTIME_STATE =\n'${state(v)
        .replaceAll('\\', '\\\\')
        .replaceAll("'", "\\'")
        .replaceAll('\n', '\\\n')}';\n\nfunction $$SETUP_STATE() {}\n`
    await write({ ...MANIFESTS, 'yarn.lock': yarnBerry('5.0.0'), '.pnp.cjs': pnp('7.0.0') })
    expect(await run(yarn())).toBe(
      "The Plug'n'Play map was installed from a different yarn.lock (is-number@npm:7.0.0 is installed, and the lockfile does not list it) — run `yarn install`",
    )
    await write({ 'yarn.lock': yarnBerry('7.0.0') })
    expect(await run(yarn())).toBe('ok')
    // `pnpEnableInlining: false` keeps the map in .pnp.data.json.
    await rm(path.join(root, '.pnp.cjs'))
    await write({ '.pnp.data.json': state('5.0.0') })
    expect(await run(yarn())).toContain('(is-number@npm:5.0.0 is installed')
  })
})

// Each parse of the lockfile, counted in a process of its own: a run whose
// key parsed the lockfile (its content changed since the memo) checked
// the install by parsing it again, 40-80 ms on a 10,000-package lockfile.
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

  it('bun(): one parse', async () => {
    await write({
      ...MANIFESTS,
      'bun.lock': bunLock('5.0.0'),
      'packages/a/node_modules/is-number/package.json': pkg('5.0.0'),
    })
    await mkdir(path.join(root, 'node_modules'))
    expect(await parses('bun')).toBe(1)
  })

  // The record is another file, parsed once of its own.
  it('pnpm(): one parse of the lockfile, one of the record', async () => {
    await write({
      ...MANIFESTS,
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'pnpm-lock.yaml': pnpmLock('5.0.0'),
      'node_modules/.pnpm/lock.yaml': pnpmLock('5.0.0'),
    })
    expect(await parses('pnpm')).toBe(2)
  })
})
