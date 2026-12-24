// `--affected` under a Yarn 4 catalog edit: `.yarnrc.yml` is no input, so
// what it says of yarn.lock reaches selection through what `vx lock` records.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { affectedIds, commitAll } from './helpers/affected.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'

const PLUGIN_INDEX = path.resolve(import.meta.dir, '..', 'src', 'index.ts')

const pkg = (name: string, range: string, version: string) => `"${name}@npm:${range}":
  version: ${version}
  resolution: "${name}@npm:${version}"
  checksum: 10c0/${name}${version}
  languageName: node
  linkType: hard
`
const ws = (name: string, dir: string, deps: Record<string, string>) => `"${name}@workspace:${dir}":
  version: 0.0.0-use.local
  resolution: "${name}@workspace:${dir}"
${
  Object.keys(deps).length === 0
    ? ''
    : `  dependencies:\n${Object.entries(deps)
        .map(([k, v]) => `    ${k}: "${v}"\n`)
        .join('')}`
}  languageName: unknown
  linkType: soft
`
const lock = (kind = '6.0.0') =>
  [
    '__metadata:\n  version: 8\n  cacheKey: 10c0\n',
    ws('a', 'packages/a', { 'is-number': 'catalog:', 'kind-of': 'npm:^6.0.0' }),
    ws('b', 'packages/b', { 'kind-of': 'npm:^6.0.0' }),
    ws('root', '.', {}),
    ws('six', 'packages/six', { 'is-number': 'npm:^6.0.0' }),
    ws('seven', 'packages/seven', { 'is-number': 'npm:^7.0.0' }),
    pkg('is-number', '^6.0.0', '6.0.0'),
    pkg('is-number', '^7.0.0', '7.0.0'),
    pkg('kind-of', '^6.0.0', kind),
  ].join('\n')

let root: string
const catalog = (range: string) =>
  writeFile(
    path.join(root, '.yarnrc.yml'),
    `nodeLinker: node-modules\ncatalog:\n  is-number: ${range}\n`,
  )
/** Each package's `build`, keyed on `external` alone where it names one. */
const setup = async (options: string, external: Record<string, string> = {}) => {
  for (const name of ['a', 'b', 'six', 'seven']) {
    const dir = path.join(root, 'packages', name)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
    const inputs = {
      files: ['src/**'],
      ...(external[name] === undefined ? {} : { external: [external[name]] }),
    }
    const build = { exec: { command: 'echo built' }, inputs, outputs: { files: [] }, cache: true }
    await writeFile(
      path.join(dir, 'vx.config.mjs'),
      `export default ${JSON.stringify({ tasks: { build } })}\n`,
    )
  }
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    localWorkspaceSource(
      [`yarn(${options})`],
      `import { yarn } from ${JSON.stringify(PLUGIN_INDEX)}\n`,
    ),
  )
  await catalog('^6.0.0')
  await writeFile(path.join(root, 'yarn.lock'), lock())
  commitAll(root)
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-yarn-catalog-affected-'))
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
  )
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('selects a task on the catalog name when the same change moves yarn.lock elsewhere', async () => {
  await setup('', { a: 'is-number' })
  // a#build names is-number alone: the bump of kind-of is not its.
  await writeFile(path.join(root, 'yarn.lock'), lock('6.0.1'))
  expect(affectedIds(root, 'build')).toEqual(['b#build'])
  await catalog('^7.0.0')
  expect(affectedIds(root, 'build')).toEqual(['a#build', 'b#build'])
})

it("scope 'workspace': a catalog edit under the same yarn.lock selects every project", async () => {
  await setup("{ scope: 'workspace' }")
  await catalog('^7.0.0')
  expect(affectedIds(root, 'build')).toEqual(['a#build', 'b#build', 'seven#build', 'six#build'])
})

// Read under the new catalog, no package of the old lockfile reached the entry
// the old one led to, and an entry nobody reaches is every project's.
it('a catalog bump to a range another package uses selects the package that uses the catalog', async () => {
  await setup('')
  const bumped = lock()
  await catalog('5.0.0')
  await writeFile(path.join(root, 'yarn.lock'), `${bumped}\n${pkg('is-number', '5.0.0', '5.0.0')}`)
  commitAll(root)
  await catalog('^6.0.0')
  await writeFile(path.join(root, 'yarn.lock'), bumped)
  expect(affectedIds(root, 'build')).toEqual(['a#build'])
})
