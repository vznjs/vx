// A `file:` directory dependency: pnpm and bun copy the directory into
// node_modules at install, npm links it, and their lockfiles record only
// its path. An edit inside it changed what a task reads while no key
// moved, so the hit replayed output built from the old copy (Growth,
// file-dir-dep-stale.sh). The lockfile texts are the ones pnpm 10.28,
// bun 1.4 and npm 10.9 wrote for `"dep": "file:../../vendor/dep"` in
// packages/lib.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type Logger } from '@vzn/vx'
import { planRun } from '@vzn/vx/testing'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { affectedIds, commitAll, lockAt, moved } from './helpers/affected.js'

const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')
const BUILD =
  "export default { tasks: { build: { exec: { command: 'echo built' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n"

const silent = (): Logger =>
  ({
    runStart() {},
    taskStart() {},
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
    runStatus() {},
    runEnd() {},
    status() {},
  }) as never

const LOCKS = {
  pnpm: {
    file: 'pnpm-lock.yaml',
    text: `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/lib:
    dependencies:
      dep:
        specifier: file:../../vendor/dep
        version: file:vendor/dep

  packages/other: {}

packages:

  dep@file:vendor/dep:
    resolution: {directory: vendor/dep, type: directory}

snapshots:

  dep@file:vendor/dep: {}
`,
  },
  bun: {
    file: 'bun.lock',
    text: `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "r",
    },
    "packages/lib": {
      "name": "lib",
      "version": "1.0.0",
      "dependencies": {
        "dep": "file:../../vendor/dep",
      },
    },
    "packages/other": {
      "name": "other",
      "version": "1.0.0",
    },
  },
  "packages": {
    "lib": ["lib@workspace:packages/lib"],

    "other": ["other@workspace:packages/other"],

    "lib/dep": ["dep@file:vendor/dep", {}],
  }
}
`,
  },
  // npm links a `file:` directory into node_modules instead of copying it:
  // what a task reads is the directory as it is now.
  npm: {
    file: 'package-lock.json',
    text: `${JSON.stringify(
      {
        name: 'r',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'r', workspaces: ['packages/*'] },
          'node_modules/dep': { resolved: 'vendor/dep', link: true },
          'node_modules/lib': { resolved: 'packages/lib', link: true },
          'node_modules/other': { resolved: 'packages/other', link: true },
          'packages/lib': { version: '1.0.0', dependencies: { dep: 'file:../../vendor/dep' } },
          'packages/other': { version: '1.0.0' },
          'vendor/dep': { version: '1.0.0' },
        },
      },
      null,
      2,
    )}\n`,
  },
  // With `install-links=true` npm copies the directory instead and records
  // it as `resolved: "file:vendor/dep"`, no integrity: the copy is what a
  // task reads, and a fresh install takes the directory as it is now.
  'npm install-links': {
    file: 'package-lock.json',
    text: `${JSON.stringify(
      {
        name: 'r',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'r', workspaces: ['packages/*'] },
          'node_modules/dep': { version: '1.0.0', resolved: 'file:vendor/dep' },
          'node_modules/lib': { resolved: 'packages/lib', link: true },
          'node_modules/other': { resolved: 'packages/other', link: true },
          'packages/lib': { version: '1.0.0', dependencies: { dep: 'file:../../vendor/dep' } },
          'packages/other': { version: '1.0.0' },
        },
      },
      null,
      2,
    )}\n`,
  },
  // A `!` glob in the root's workspaces matched every path, so the linked
  // directory read as a workspace: a project, its content in no key.
  'npm !glob': {
    file: 'package-lock.json',
    text: `${JSON.stringify(
      {
        name: 'r',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'r', workspaces: ['packages/*', '!**/test/**'] },
          'node_modules/dep': { resolved: 'vendor/dep', link: true },
          'node_modules/lib': { resolved: 'packages/lib', link: true },
          'node_modules/other': { resolved: 'packages/other', link: true },
          'packages/lib': { version: '1.0.0', dependencies: { dep: 'file:../../vendor/dep' } },
          'packages/other': { version: '1.0.0' },
          'vendor/dep': { version: '1.0.0' },
        },
      },
      null,
      2,
    )}\n`,
  },
  // pnpm links a `link:` directory that is no importer; the lockfile
  // records only its path.
  'pnpm link:': {
    file: 'pnpm-lock.yaml',
    spec: 'link:../../vendor/dep',
    text: `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  packages/lib:
    dependencies:
      dep:
        specifier: link:../../vendor/dep
        version: link:../../vendor/dep

  packages/other: {}
`,
  },
  // An override to a `link:` directory reached only through a package:
  // pnpm writes the link in the snapshot, root-relative, and no importer
  // names it, so its content was never read and an edit moved no key.
  'pnpm link: override': {
    file: 'pnpm-lock.yaml',
    spec: '1.0.0',
    text: `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

overrides:
  inner: link:./vendor/dep

importers:

  .: {}

  packages/lib:
    dependencies:
      dep:
        specifier: 1.0.0
        version: 1.0.0

  packages/other: {}

packages:

  dep@1.0.0:
    resolution: {integrity: sha512-dep}

snapshots:

  dep@1.0.0:
    dependencies:
      inner: link:vendor/dep
`,
  },
  // Bun links a `link:` directory and records only its path, root-relative
  // (bun 1.4.4).
  'bun link:': {
    file: 'bun.lock',
    spec: 'link:../../vendor/dep',
    text: `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "r",
    },
    "packages/lib": {
      "name": "lib",
      "version": "1.0.0",
      "dependencies": {
        "dep": "link:../../vendor/dep",
      },
    },
    "packages/other": {
      "name": "other",
      "version": "1.0.0",
    },
  },
  "packages": {
    "dep": ["dep@link:./vendor/dep", {}],

    "lib": ["lib@workspace:packages/lib"],

    "other": ["other@workspace:packages/other"],
  }
}
`,
  },
  // Yarn berry links a `portal:` directory; its entry records no hash.
  'yarn portal:': {
    file: 'yarn.lock',
    spec: 'portal:../../vendor/dep',
    text: `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 8
  cacheKey: 10c0

"dep@portal:../../vendor/dep::locator=lib%40workspace%3Apackages%2Flib":
  version: 0.0.0-use.local
  resolution: "dep@portal:../../vendor/dep::locator=lib%40workspace%3Apackages%2Flib"
  languageName: node
  linkType: soft

"lib@workspace:packages/lib":
  version: 0.0.0-use.local
  resolution: "lib@workspace:packages/lib"
  dependencies:
    dep: "portal:../../vendor/dep"
  languageName: unknown
  linkType: soft

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  languageName: unknown
  linkType: soft

"r@workspace:.":
  version: 0.0.0-use.local
  resolution: "r@workspace:."
  languageName: unknown
  linkType: soft
`,
  },
  // Yarn classic links a `link:` directory and records no hash of it.
  'yarn link:': {
    file: 'yarn.lock',
    spec: 'link:../../vendor/dep',
    reaches: ['lib#build', 'other#build'],
    text: `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"dep@link:vendor/dep":
  version "0.0.0"
  uid ""
`,
  },
  // Yarn classic copies a `file:` directory and records no hash of it. Its
  // digest is the whole lockfile's, so every project moves.
  yarn: {
    reaches: ['lib#build', 'other#build'],
    file: 'yarn.lock',
    text: `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"dep@file:vendor/dep":
  version "1.0.0"
`,
  },
} as const

/** Where each manager that copies a `file:` directory puts the copy lib resolves. */
const COPIES: Partial<Record<keyof typeof LOCKS, string>> = {
  pnpm: 'packages/lib/node_modules/dep',
  bun: 'packages/lib/node_modules/dep',
  'npm install-links': 'node_modules/dep',
  yarn: 'node_modules/dep',
}

for (const row of [
  'pnpm',
  'bun',
  'npm',
  'npm install-links',
  'npm !glob',
  'pnpm link:',
  'pnpm link: override',
  'bun link:',
  'yarn portal:',
  'yarn link:',
  'yarn',
] as const) {
  const lock: { file: string; text: string; spec?: string; reaches?: readonly string[] } =
    LOCKS[row]
  const reaches = lock.reaches ?? ['lib#build']
  const pm = row.split(' ')[0]!
  describe(`${row}: a \`file:\` directory dependency`, () => {
    let root: string
    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), `vx-file-dir-${pm}-`))
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
      )
      await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
      await mkdir(path.join(root, 'vendor/dep'), { recursive: true })
      await writeFile(
        path.join(root, 'vendor/dep/package.json'),
        JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js' }),
      )
      await writeFile(path.join(root, 'vendor/dep/index.js'), '// dep v1\n')
      for (const name of ['lib', 'other']) {
        const dir = path.join(root, 'packages', name)
        await mkdir(path.join(dir, 'src'), { recursive: true })
        const deps =
          name === 'lib' ? { dependencies: { dep: lock.spec ?? 'file:../../vendor/dep' } } : {}
        await writeFile(
          path.join(dir, 'package.json'),
          JSON.stringify({ name, version: '1.0.0', ...deps }),
        )
        await writeFile(path.join(dir, 'src', 'index.js'), `// ${name}\n`)
        await writeFile(path.join(dir, 'vx.config.mjs'), BUILD)
      }
      await writeFile(path.join(root, lock.file), lock.text)
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        localWorkspaceSource(
          [`${pm}()`],
          `import { ${pm} } from ${JSON.stringify(PLUGIN_INDEX)}\n`,
        ),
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

    it('an edit inside the directory re-keys and selects the projects reaching it', async () => {
      commitAll(root)
      const before = await hashes()
      // CONTROL: nothing changed, nothing moves.
      expect(moved(before, await hashes())).toEqual([])
      await writeFile(path.join(root, 'vendor/dep/index.js'), '// dep v2\n')
      expect(moved(before, await hashes())).toEqual([...reaches])
      expect(affectedIds(root, 'build')).toEqual([...reaches])
    })

    // The install copies a file git ignores (a vendored package's built
    // `dist/`) and the key hashes it, but no diff lists it: selection
    // compares the directory's hash with the one the base's lock records.
    it('an edit to a file git ignores in the directory selects the projects reaching it', async () => {
      await writeFile(path.join(root, '.gitignore'), 'vendor/dep/dist/\n')
      await mkdir(path.join(root, 'vendor/dep/dist'))
      await writeFile(path.join(root, 'vendor/dep/dist/index.js'), '// built v1\n')
      lockAt(root)
      commitAll(root)
      // CONTROL: the record matches the directory, nothing is selected.
      expect(affectedIds(root, 'build', { lock: false })).toEqual([])
      await writeFile(path.join(root, 'vendor/dep/dist/index.js'), '// built v2\n')
      expect(affectedIds(root, 'build', { lock: false })).toEqual([...reaches])
      // Re-locked, the base's record still holds the old hash.
      expect(affectedIds(root, 'build')).toEqual([...reaches])
    })

    it('a file added to the directory re-keys the project reaching it', async () => {
      const before = await hashes()
      await writeFile(path.join(root, 'vendor/dep/extra.js'), '// new\n')
      expect(moved(before, await hashes())).toEqual([...reaches])
    })

    it('a file the directory links to is its content', async () => {
      await writeFile(path.join(root, 'vendor/shared.js'), '// shared v1\n')
      await symlink('../shared.js', path.join(root, 'vendor/dep/shared.js'))
      const before = await hashes()
      await writeFile(path.join(root, 'vendor/shared.js'), '// shared v2\n')
      expect(moved(before, await hashes())).toEqual([...reaches])
    })

    // A copy the install made is what a task reads: an edit to the source,
    // saved by rename or not reinstalled, leaves the copy as it was, and a
    // build then saved under the source's new key replayed the old copy's
    // output after the reinstall.
    const copy = COPIES[row]
    if (copy !== undefined)
      it('the installed copy is keyed too', async () => {
        await mkdir(path.join(root, copy), { recursive: true })
        await writeFile(path.join(root, copy, 'index.js'), '// dep v1\n')
        const before = await hashes()
        // CONTROL: nothing changed, nothing moves.
        expect(moved(before, await hashes())).toEqual([])
        await writeFile(path.join(root, copy, 'index.js'), '// dep v2\n')
        expect(moved(before, await hashes())).toEqual([...reaches])
      })

    // A workspace's own copy is its own: on the dependency's shared node,
    // another project that added the dependency re-keyed this one too.
    if (row === 'bun')
      it('another project adding the dependency re-keys that project alone', async () => {
        await mkdir(path.join(root, copy!), { recursive: true })
        await writeFile(path.join(root, copy!, 'index.js'), '// dep v1\n')
        const before = await hashes()
        await writeFile(
          path.join(root, 'bun.lock'),
          lock.text
            .replace(
              '"name": "other",\n      "version": "1.0.0",',
              '"name": "other",\n      "version": "1.0.0",\n      "dependencies": {\n        "dep": "file:../../vendor/dep",\n      },',
            )
            .replace(
              '"lib/dep": ["dep@file:vendor/dep", {}],',
              '"lib/dep": ["dep@file:vendor/dep", {}],\n\n    "other/dep": ["dep@file:vendor/dep", {}],',
            ),
        )
        const theirs = path.join(root, 'packages/other/node_modules/dep')
        await mkdir(theirs, { recursive: true })
        await writeFile(path.join(theirs, 'index.js'), '// dep v1\n')
        expect(moved(before, await hashes())).toEqual(['other#build'])
        // Its copy is its own key's alone.
        const added = await hashes()
        await writeFile(path.join(theirs, 'index.js'), '// dep v2\n')
        expect(moved(added, await hashes())).toEqual(['other#build'])
      })

    it("the directory's own node_modules is not its content", async () => {
      const before = await hashes()
      await mkdir(path.join(root, 'vendor/dep/node_modules/x'), { recursive: true })
      await writeFile(path.join(root, 'vendor/dep/node_modules/x/index.js'), '// x\n')
      expect(moved(before, await hashes())).toEqual([])
    })
  })
}

// bun.lock keeps the integrity Bun first read for a local tarball, and a
// copy installed from another one (a checkout of the old bun.lock, no
// install) built under the old key: the hit replayed its output.
describe('bun: a local tarball dependency', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-tarball-bun-'))
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*', 'apps/web/*'] }),
    )
    const specs: Record<string, string> = {
      'packages/lib': 'file:../../vendor/dep.tgz',
      'apps/web/app': 'file:../../../vendor/dep.tgz',
    }
    for (const at of ['packages/lib', 'packages/other', 'apps/web/app']) {
      const name = path.basename(at)
      const dir = path.join(root, at)
      await mkdir(path.join(dir, 'src'), { recursive: true })
      const deps = specs[at] !== undefined ? { dependencies: { dep: specs[at] } } : {}
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, version: '1.0.0', ...deps }),
      )
      await writeFile(path.join(dir, 'src', 'index.js'), `// ${name}\n`)
      await writeFile(path.join(dir, 'vx.config.mjs'), BUILD)
    }
    await writeFile(
      path.join(root, 'bun.lock'),
      `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "r" },
    "packages/lib": { "name": "lib", "version": "1.0.0", "dependencies": { "dep": "file:../../vendor/dep.tgz" } },
    "packages/other": { "name": "other", "version": "1.0.0" },
    "apps/web/app": { "name": "app", "version": "1.0.0", "dependencies": { "dep": "file:../../../vendor/dep.tgz" } },
  },
  "packages": {
    "app": ["app@workspace:apps/web/app"],

    "dep": ["dep@../../vendor/dep.tgz", {}, "sha512-v1"],

    "lib": ["lib@workspace:packages/lib"],

    "other": ["other@workspace:packages/other"],
  }
}
`,
    )
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('the installed copy is keyed', async () => {
    const hashes = async (): Promise<Record<string, string>> => {
      const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
      return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.hash]))
    }
    // The id spells the path as packages/lib wrote it; each copy is its own workspace's.
    for (const [at, id] of [
      ['packages/lib', 'lib#build'],
      ['apps/web/app', 'app#build'],
    ] as const) {
      const copy = path.join(root, at, 'node_modules/dep')
      await mkdir(copy, { recursive: true })
      await writeFile(path.join(copy, 'index.js'), '// dep v1\n')
      const before = await hashes()
      // CONTROL: nothing changed, nothing moves.
      expect(moved(before, await hashes())).toEqual([])
      await writeFile(path.join(copy, 'index.js'), '// dep v2\n')
      expect(moved(before, await hashes())).toEqual([id])
    }
  })
})

// A git dependency's id names the commit bun.lock resolved, not the one
// installed: a checkout of an older bun.lock, no install, built the newer
// commit's copy under the older key.
describe('bun: a git dependency', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-git-bun-'))
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*', 'apps/web/*'] }),
    )
    const specs: Record<string, string> = {
      'packages/lib': 'git+ssh://git@github.com/x/dep.git',
      'apps/web/app': 'x/dep',
    }
    for (const at of ['packages/lib', 'packages/other', 'apps/web/app']) {
      const name = path.basename(at)
      const dir = path.join(root, at)
      await mkdir(path.join(dir, 'src'), { recursive: true })
      const deps = specs[at] !== undefined ? { dependencies: { dep: specs[at] } } : {}
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, version: '1.0.0', ...deps }),
      )
      await writeFile(path.join(dir, 'src', 'index.js'), `// ${name}\n`)
      await writeFile(path.join(dir, 'vx.config.mjs'), BUILD)
    }
    await writeFile(
      path.join(root, 'bun.lock'),
      `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "r" },
    "packages/lib": { "name": "lib", "version": "1.0.0", "dependencies": { "dep": "git+ssh://git@github.com/x/dep.git" } },
    "packages/other": { "name": "other", "version": "1.0.0" },
    "apps/web/app": { "name": "app", "version": "1.0.0", "dependencies": { "dep": "x/dep" } },
  },
  "packages": {
    "app": ["app@workspace:apps/web/app"],

    "dep": ["dep@github:x/dep#a1b2c3", {}, "x-dep-a1b2c3"],

    "lib": ["lib@workspace:packages/lib"],

    "other": ["other@workspace:packages/other"],
  }
}
`,
    )
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('the installed copy is keyed', async () => {
    const hashes = async (): Promise<Record<string, string>> => {
      const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
      return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.hash]))
    }
    // Each copy is its own workspace's, whichever spelling asked for it.
    for (const [at, id] of [
      ['packages/lib', 'lib#build'],
      ['apps/web/app', 'app#build'],
    ] as const) {
      const copy = path.join(root, at, 'node_modules/dep')
      await mkdir(copy, { recursive: true })
      await writeFile(path.join(copy, 'index.js'), '// dep v1\n')
      const before = await hashes()
      // CONTROL: nothing changed, nothing moves.
      expect(moved(before, await hashes())).toEqual([])
      await writeFile(path.join(copy, 'index.js'), '// dep v2\n')
      expect(moved(before, await hashes())).toEqual([id])
    }
    // The root copy, which a workspace with none of its own reads.
    const rootCopy = path.join(root, 'node_modules/dep')
    await mkdir(rootCopy, { recursive: true })
    await writeFile(path.join(rootCopy, 'index.js'), '// dep v1\n')
    const before = await hashes()
    await writeFile(path.join(rootCopy, 'index.js'), '// dep v2\n')
    expect(moved(before, await hashes())).toEqual(['app#build', 'lib#build'])
  })
})

// A nested workspace that asks for the dependency and has no copy of its
// own reads its parent workspace's, as Node looks up from there.
describe('bun: a nested workspace reads its parent’s copy', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-nested-copy-bun-'))
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['apps/web', 'apps/web/app'] }),
    )
    await mkdir(path.join(root, 'vendor/dep'), { recursive: true })
    await writeFile(path.join(root, 'vendor/dep/index.js'), '// dep\n')
    const specs: Record<string, string> = {
      'apps/web': 'file:../../vendor/dep',
      'apps/web/app': 'file:../../../vendor/dep',
    }
    for (const [at, spec] of Object.entries(specs)) {
      const dir = path.join(root, at)
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: path.basename(at), version: '1.0.0', dependencies: { dep: spec } }),
      )
      await writeFile(path.join(dir, 'src', 'index.js'), `// ${at}\n`)
      await writeFile(path.join(dir, 'vx.config.mjs'), BUILD)
    }
    await writeFile(
      path.join(root, 'bun.lock'),
      `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "r" },
    "apps/web": { "name": "web", "version": "1.0.0", "dependencies": { "dep": "file:../../vendor/dep" } },
    "apps/web/app": { "name": "app", "version": "1.0.0", "dependencies": { "dep": "file:../../../vendor/dep" } },
  },
  "packages": {
    "app": ["app@workspace:apps/web/app"],

    "web": ["web@workspace:apps/web"],

    "web/dep": ["dep@file:vendor/dep", {}],
  }
}
`,
    )
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource(['bun()'], `import { bun } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('an edit to the parent’s copy re-keys the child too', async () => {
    const hashes = async (): Promise<Record<string, string>> => {
      const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
      return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.hash]))
    }
    const copy = path.join(root, 'apps/web/node_modules/dep')
    await mkdir(copy, { recursive: true })
    await writeFile(path.join(copy, 'index.js'), '// dep v1\n')
    const before = await hashes()
    expect(moved(before, await hashes())).toEqual([])
    await writeFile(path.join(copy, 'index.js'), '// dep v2\n')
    expect(moved(before, await hashes())).toEqual(['app#build', 'web#build'])
  })
})

// npm's record names what package-lock.json resolved, not always what it
// installed: a git dependency's old commit after a swap and an install, a
// local tarball's old integrity after a checkout and an install. The hit
// replayed the old output over the new files.
const SHA1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SHA2 = 'f1e2d3c4b5a60718293a4b5c6d7e8f9012345678'
for (const [kind, specs, hoisted, nested] of [
  [
    'git',
    { lib: 'git+ssh://git@github.com/x/dep.git', app: `github:x/dep#${SHA2}` },
    { resolved: `git+ssh://git@github.com/x/dep.git#${SHA1}` },
    { resolved: `git+ssh://git@github.com/x/dep.git#${SHA2}` },
  ],
  [
    'local tarball',
    { lib: 'file:../../vendor/dep.tgz', app: 'file:../../vendor/dep2.tgz' },
    { resolved: 'file:vendor/dep.tgz', integrity: 'sha512-AAAA' },
    { resolved: 'file:vendor/dep2.tgz', integrity: 'sha512-BBBB' },
  ],
] as const) {
  describe(`npm: a ${kind} dependency`, () => {
    let root: string
    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), `vx-${kind.replace(' ', '-')}-npm-`))
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
      )
      for (const name of ['lib', 'app', 'other']) {
        const dir = path.join(root, 'packages', name)
        await mkdir(path.join(dir, 'src'), { recursive: true })
        const spec: string | undefined = (specs as Record<string, string>)[name]
        const deps = spec !== undefined ? { dependencies: { dep: spec } } : {}
        await writeFile(
          path.join(dir, 'package.json'),
          JSON.stringify({ name, version: '1.0.0', ...deps }),
        )
        await writeFile(path.join(dir, 'src', 'index.js'), `// ${name}\n`)
        await writeFile(path.join(dir, 'vx.config.mjs'), BUILD)
      }
      await writeFile(
        path.join(root, 'package-lock.json'),
        `${JSON.stringify(
          {
            name: 'r',
            lockfileVersion: 3,
            requires: true,
            packages: {
              '': { name: 'r', workspaces: ['packages/*'] },
              'node_modules/app': { resolved: 'packages/app', link: true },
              'node_modules/dep': { version: '1.0.0', ...hoisted },
              'node_modules/lib': { resolved: 'packages/lib', link: true },
              'node_modules/other': { resolved: 'packages/other', link: true },
              'packages/app': { version: '1.0.0', dependencies: { dep: specs.app } },
              'packages/app/node_modules/dep': { version: '1.0.0', ...nested },
              'packages/lib': {
                version: '1.0.0',
                dependencies: { dep: specs.lib },
              },
              'packages/other': { version: '1.0.0' },
            },
          },
          null,
          2,
        )}\n`,
      )
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        localWorkspaceSource(['npm()'], `import { npm } from ${JSON.stringify(PLUGIN_INDEX)}\n`),
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
    })
    afterEach(async () => {
      await rm(root, { recursive: true, force: true })
    })

    it('the installed copy is keyed', async () => {
      const hashes = async (): Promise<Record<string, string>> => {
        const plan = await planRun({ cwd: root, tasks: ['build'], log: silent() })
        return Object.fromEntries(plan.tasks.map((t) => [t.node.id, t.hash]))
      }
      for (const [at, id] of [
        ['node_modules/dep', 'lib#build'],
        ['packages/app/node_modules/dep', 'app#build'],
      ] as const) {
        const copy = path.join(root, at)
        await mkdir(copy, { recursive: true })
        await writeFile(path.join(copy, 'index.js'), '// dep v1\n')
        const before = await hashes()
        // CONTROL: nothing changed, nothing moves.
        expect(moved(before, await hashes())).toEqual([])
        await writeFile(path.join(copy, 'index.js'), '// dep v2\n')
        expect(moved(before, await hashes())).toEqual([id])
      }
    })
  })
}
