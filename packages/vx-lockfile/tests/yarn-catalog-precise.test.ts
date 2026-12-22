// Yarn 4 keeps catalogs in `.yarnrc.yml`, and yarn.lock records each
// workspace's `catalog:` literally beside the entry the range resolved to:
// a catalog moved between two ranges the lockfile already holds rewrites not
// a byte of it (yarn 4.18.1). The digest reads the catalog to reach the
// entry it names; no other setting of the file says a thing of the lockfile.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { yarn } from '../src/index.js'
import { lockedKey } from './helpers/key.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-yarn-catalog-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const lock = `__metadata:
  version: 8
  cacheKey: 10c0

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
  dependencies:
    is-number: "catalog:"
    seven: "npm:is-number@^7.0.0"
    six: "npm:is-number@^6.0.0"
  languageName: unknown
  linkType: soft

"is-number@npm:^6.0.0, six@npm:is-number@^6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/6
  languageName: node
  linkType: hard

"is-number@npm:^7.0.0, seven@npm:is-number@^7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/7
  languageName: node
  linkType: hard
`
const rc = (range: string, linker = 'node-modules') =>
  writeFile(
    path.join(root, '.yarnrc.yml'),
    `nodeLinker: ${linker}\ncatalog:\n  is-number: ${range}\n`,
  )

it.each(['project', 'workspace'] as const)(
  'scope %s: a catalog edit under the same yarn.lock moves the key, a linker does not',
  async (scope) => {
    await writeFile(path.join(root, 'yarn.lock'), lock)
    const key = () => lockedKey(yarn({ scope }), root, path.join(root, '.vx', 'cache'))
    await rc('^6.0.0')
    const six = await key()
    await rc('^6.0.0', 'pnpm')
    expect(await key()).toEqual(six)
    await rc('^7.0.0')
    expect(await key()).not.toEqual(six)
    // Back again: no memo of the other reading answers.
    await rc('^6.0.0')
    expect(await key()).toEqual(six)
  },
)
