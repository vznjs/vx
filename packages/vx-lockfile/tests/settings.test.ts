// vx sits above the package manager: how one is configured (a registry, its
// token, a linker) is no input of a task. A plugin reads the settings files
// to read its lockfile as the manager does, and never claims one, so an edit
// to one moves no key, selects nothing under `--affected`, leaves
// `.vx/dependencies.lock` as it was and is no event of `vx watch`, which
// hears the claimed root files alone. A CI job that wrote its own registry
// token into `.npmrc` missed on every task.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { VxPlugin } from '@vzn/vx'
import { bun, npm, pnpm, yarn } from '../src/index.js'
import { affectedIds, commitAll } from './helpers/affected.js'
import { lockedKey } from './helpers/key.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'

const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-settings-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const PNPM = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      is-odd:
        specifier: 3.0.1
        version: 3.0.1

packages:

  is-odd@3.0.1:
    resolution: {integrity: sha512-odd}

snapshots:

  is-odd@3.0.1: {}
`
const BUN = JSON.stringify({
  lockfileVersion: 1,
  workspaces: { '': { name: 'root', dependencies: { 'is-odd': '3.0.1' } } },
  packages: { 'is-odd': ['is-odd@3.0.1', '', {}, 'sha512-odd'] },
})
const NPM = JSON.stringify({
  name: 'root',
  lockfileVersion: 3,
  packages: {
    '': { name: 'root', dependencies: { 'is-odd': '3.0.1' } },
    'node_modules/is-odd': { version: '3.0.1', integrity: 'sha512-odd' },
  },
})
const BERRY = `__metadata:
  version: 8
  cacheKey: 10c0

"is-odd@npm:3.0.1":
  version: 3.0.1
  resolution: "is-odd@npm:3.0.1"
  checksum: 10c0/odd
  languageName: node
  linkType: hard

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
  dependencies:
    is-odd: "npm:3.0.1"
  languageName: unknown
  linkType: soft
`
const NPMRC = '//npm.example.com/:_authToken=one\nregistry=https://npm.example.com/\n'

const CASES: {
  make: () => VxPlugin
  claims: string[]
  lock: [string, string]
  settings: Record<string, string>
}[] = [
  {
    make: pnpm,
    claims: ['pnpm-lock.yaml'],
    lock: ['pnpm-lock.yaml', PNPM],
    settings: {
      '.npmrc': NPMRC,
      'pnpm-workspace.yaml':
        "packages: []\nminimumReleaseAgeExclude: ['is-odd@3.0.1']\nonlyBuiltDependencies: [is-odd]\n",
    },
  },
  {
    make: bun,
    claims: ['bun.lock'],
    lock: ['bun.lock', BUN],
    settings: {
      '.npmrc': NPMRC,
      'bunfig.toml': '[install]\nlinker = "isolated"\n[install.registry]\ntoken = "one"\n',
    },
  },
  {
    make: npm,
    claims: ['npm-shrinkwrap.json', 'package-lock.json'],
    lock: ['package-lock.json', NPM],
    settings: { '.npmrc': NPMRC },
  },
  {
    make: yarn,
    claims: ['yarn.lock', 'package.json'],
    lock: ['yarn.lock', BERRY],
    settings: {
      '.npmrc': NPMRC,
      '.yarnrc': 'ignore-scripts true\n',
      '.yarnrc.yml': 'nodeLinker: node-modules\nnpmAuthToken: one\n',
    },
  },
]

for (const c of CASES) {
  const name = c.make.name
  describe(`${name}()`, () => {
    beforeEach(async () => {
      await writeFile(path.join(root, c.lock[0]), c.lock[1])
      await writeFile(
        path.join(root, 'package.json'),
        '{"name":"root","private":true,"dependencies":{"is-odd":"3.0.1"}}',
      )
    })

    it('claims no settings file', () => {
      expect(c.make().fingerprint?.files).toEqual(c.claims)
    })

    it('keys no settings file, unreadable or not', async () => {
      const key = () => lockedKey(c.make(), root, path.join(root, '.vx', 'cache'))
      const bare = await key()
      expect(Object.keys(bare ?? {})).toContain(name)
      for (const [file, text] of Object.entries(c.settings)) {
        await writeFile(path.join(root, file), text)
        expect({ file, key: await key() }).toEqual({ file, key: bare })
      }
      await rm(path.join(root, '.npmrc'))
      await mkdir(path.join(root, '.npmrc'))
      expect(await key()).toEqual(bare)
      // CONTROL: the lockfile does.
      await writeFile(
        path.join(root, c.lock[0]),
        c.lock[1].replace('sha512-odd', 'sha512-x').replace('10c0/odd', '10c0/x'),
      )
      expect(await key()).not.toEqual(bare)
    })

    it('a settings edit leaves the committed lock right and selects nothing', async () => {
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        "export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }\n",
      )
      await Bun.write(path.join(root, 'src/a.txt'), 'a\n')
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        localWorkspaceSource(
          [`${name}()`],
          `import { ${name} } from ${JSON.stringify(PLUGIN_INDEX)}\n`,
        ),
      )
      Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
      commitAll(root)
      const lock = () => Bun.file(path.join(root, '.vx/dependencies.lock')).text()
      const committed = await lock()
      expect(committed).toContain(c.lock[0])
      for (const [file, text] of Object.entries(c.settings))
        await writeFile(path.join(root, file), text)
      // No new `vx lock`: a run on the committed one is not refused.
      expect(affectedIds(root, 'build', { lock: false })).toEqual([])
      expect(affectedIds(root, 'build')).toEqual([])
      expect(await lock()).toBe(committed)
    })
  })
}

it('reads workspace globs from pnpm-workspace.yaml alone, as pnpm installs them', async () => {
  // pnpm 12.25 installed no `packages` an included file listed: a merged
  // read refused the lockfile it wrote as out of date.
  await mkdir(path.join(root, 'cfg'))
  await mkdir(path.join(root, 'packages', 'a'), { recursive: true })
  await writeFile(path.join(root, 'package.json'), '{"name":"root","private":true}')
  await writeFile(path.join(root, 'packages', 'a', 'package.json'), '{"name":"a"}')
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'include:\n  ./cfg/ws.yaml: [packages]\n')
  await writeFile(path.join(root, 'cfg', 'ws.yaml'), "packages: ['packages/*']\n")
  await writeFile(
    path.join(root, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
  )
  const ctx = {
    workspaceRoot: root,
    cacheDir: path.join(root, '.vx', 'cache'),
    projects: [],
    warn() {},
    worktreeChanges: async () => null,
  }
  expect(await pnpm().discover!(ctx)).toEqual([])
})
