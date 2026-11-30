// Each plugin claims its manager's install settings — files no lockfile
// records that lay `node_modules` out anew (pnpm's `node-linker`, bun's
// `linker`, a registry in `.npmrc`, Yarn 4's catalogs) — and folds each
// whole into every task, named by the file in `vx why`. A change to one
// selects every project under `--affected`.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { VxPlugin } from '@vzn/vx'
import { bun, npm, pnpm, yarn } from '../src/index.js'
import { lockedKey } from './helpers/key.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-settings-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const CASES = [
  {
    make: pnpm,
    files: ['pnpm-lock.yaml'],
    settings: ['pnpm-workspace.yaml', '.npmrc', 'package.json', 'package.json5', 'package.yaml'],
  },
  { make: bun, files: ['bun.lock'], settings: ['bunfig.toml', '.npmrc'] },
  { make: npm, files: ['npm-shrinkwrap.json', 'package-lock.json'], settings: ['.npmrc'] },
  {
    make: yarn,
    files: ['yarn.lock'],
    settings: ['.yarnrc.yml', '.yarnrc', '.npmrc', 'package.json'],
  },
] as const

/** One run's key for a task at the root: a fresh context, as core hands each run. */
async function key(plugin: VxPlugin): Promise<Readonly<Record<string, string>> | undefined> {
  return lockedKey(plugin, root, path.join(root, '.vx', 'cache'))
}

describe('install settings', () => {
  for (const c of CASES) {
    it(`${c.make.name}() claims ${c.settings.join(' and ')} and folds each into every task`, async () => {
      const plugin = c.make()
      expect(plugin.fingerprint?.files).toEqual([...c.files, ...c.settings])
      // No lockfile and no settings: nothing to fold.
      expect(await key(plugin)).toBeUndefined()
      const seen = new Set<string>()
      for (const file of c.settings) {
        await writeFile(path.join(root, file), `# ${file} v1\n`)
        const one = await key(plugin)
        expect(Object.keys(one ?? {})).toContain(file)
        seen.add(JSON.stringify(one))
        await writeFile(path.join(root, file), `# ${file} v2\n`)
        seen.add(JSON.stringify(await key(plugin)))
      }
      // Each write moved the key.
      expect(seen.size).toBe(c.settings.length * 2)
    })

    it(`${c.make.name}(): a settings change selects every project under --affected`, async () => {
      const change = {
        file: c.settings[0],
        before: new TextEncoder().encode('a'),
        after: new TextEncoder().encode('b'),
      }
      const ctx = { workspaceRoot: root, cacheDir: root, warn() {}, projects: [] }
      expect(await c.make().fingerprint!.affected(change, ctx)).toBeUndefined()
    })
  }
})

// pnpm 12.15+ reads settings from the local files pnpm-workspace.yaml's
// `include` names. Folded alone, a `nodeLinker` moved there was no
// setting: a linker switch kept every key and restored outputs built
// against the old node_modules.
describe('pnpm-workspace.yaml include', () => {
  const yaml = "packages: ['packages/*']\ninclude:\n  ./config/policies.yaml: [nodeLinker]\n"

  it('folds the settings of each included file into every task', async () => {
    await mkdir(path.join(root, 'config'))
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), yaml)
    await writeFile(path.join(root, 'config', 'policies.yaml'), 'nodeLinker: isolated\n')
    const before = await key(pnpm())
    await writeFile(path.join(root, 'config', 'policies.yaml'), 'nodeLinker: hoisted\n')
    expect(await key(pnpm())).not.toEqual(before)
  })

  it('an edit to an included file selects every project under --affected', async () => {
    const ctx = { workspaceRoot: root, cacheDir: root, warn() {}, projects: [] }
    const claim = pnpm().fingerprint!
    const bytes = new TextEncoder().encode(yaml)
    expect(await claim.extraFiles!('pnpm-workspace.yaml', bytes, ctx)).toEqual([
      'config/policies.yaml',
    ])
    const extras = new Map([
      [
        'config/policies.yaml',
        {
          before: new TextEncoder().encode('nodeLinker: isolated\n'),
          after: new TextEncoder().encode('nodeLinker: hoisted\n'),
        },
      ],
    ])
    const change = { file: 'pnpm-workspace.yaml', before: bytes, after: bytes, extras }
    expect(await claim.affected(change, ctx)).toBeUndefined()
  })
})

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
