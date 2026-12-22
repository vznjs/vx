// pnpm 10+ keeps `patchedDependencies` and `overrides` in
// pnpm-workspace.yaml or the root manifest's `pnpm` field, and the install
// records what each one did in pnpm-lock.yaml, per project (D-142). Folded
// from the settings into every task, one patch for a package only `lib`
// reaches re-keyed every project (2026-10-17), so neither is folded.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { pnpm } from '../src/index.js'
import * as pnpmLock from '../src/pnpm.js'
import { lockedKey } from './helpers/key.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-pnpm-ws-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

// Where a patch applies is the lockfile's to say: pnpm-lock.yaml records
// each patch's hash, and the package it patches sits in some projects'
// closures only (2026-10-17: "Our pnpm should be able to tell where
// the patch version is used").
const lock = (hash: string): string => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

patchedDependencies:
  is-number@7.0.0:
    hash: ${hash}
    path: patches/is-number@7.0.0.patch

importers:

  .: {}

  packages/a:
    dependencies:
      is-buffer:
        specifier: 1.1.6
        version: 1.1.6

  packages/b:
    dependencies:
      is-odd:
        specifier: 3.0.1
        version: 3.0.1

packages:

  is-buffer@1.1.6:
    resolution: {integrity: sha512-buf}

  is-number@7.0.0:
    resolution: {integrity: sha512-n7}

  is-odd@3.0.1:
    resolution: {integrity: sha512-odd}

snapshots:

  is-buffer@1.1.6: {}

  is-number@7.0.0: {}

  is-odd@3.0.1:
    dependencies:
      is-number: 7.0.0
`

it('a patch edit moves only the projects whose closure holds the patched package', () => {
  const one = pnpmLock.importerDigests(pnpmLock.parseLockfile(lock('h1')))
  const two = pnpmLock.importerDigests(pnpmLock.parseLockfile(lock('h2')))
  expect([...one.keys()].sort()).toEqual(['.', 'packages/a', 'packages/b'])
  expect([...one.keys()].filter((d) => one.get(d) !== two.get(d))).toEqual(['packages/b'])
})

it("the root manifest's pnpm field keys no task", async () => {
  await writeFile(path.join(root, 'pnpm-lock.yaml'), lock('h1'))
  const key = () => lockedKey(pnpm(), root, path.join(root, '.vx', 'cache'))
  await writeFile(path.join(root, 'package.json'), '{"name":"root"}')
  const base = await key()
  expect(Object.keys(base ?? {})).toEqual(['pnpm'])
  await writeFile(
    path.join(root, 'package.json'),
    '{"name":"root","pnpm":{"onlyBuiltDependencies":["dep"]}}',
  )
  expect(await key()).toEqual(base)
})
