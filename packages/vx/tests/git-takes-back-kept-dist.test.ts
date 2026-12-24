// A build that keeps its outputs writes a list of what is up to date into its
// committed `out`. Git took the pages back while it ran, and the next builds
// trusted the list: they missed pages, or kept old ones.

import { existsSync } from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import { expect, it } from 'bun:test'
import { at, build, freshEach, HIT, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git } from './helpers/workspace.js'

freshEach()

// Writes the pages whose digest its list lacks, then the list. Under `.late`
// git takes the last commit back between the two.
const TOOL = `mkdir -p out; touch out/.info
for f in src/*; do b=$(basename $f); grep -qxF "$b $(cksum < $f)" out/.info || cp $f out/$b; done
if [ -f .late ]; then unset GIT_DIR; $(cat .late); fi
for f in src/*; do echo "$(basename $f) $(cksum < $f)"; done > out/.info
`

async function keeper(): Promise<void> {
  await Bun.write(at('tool.sh'), TOOL)
  await Bun.write(
    at('vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: 'sh tool.sh' }, cache: true,
       inputs: { files: ['src/**'] }, outputs: { files: ['out/**'], clean: false } } } }`,
  )
  await Bun.write(at('src/a'), 'a0\n')
  await Bun.write(at('src/b'), 'b0\n')
  await writeLocalWorkspace(root)
}

const commit = (name: string): void => {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', name)
}

async function pages(): Promise<Record<string, string>> {
  const names = (await readdir(at('out'))).filter((n) => n !== '.info').sort()
  return Object.fromEntries(
    await Promise.all(names.map(async (n) => [n, await readFile(at(`out/${n}`), 'utf8')])),
  )
}

for (const how of ['git reset -q --hard HEAD~1', 'git revert --no-edit HEAD'])
  it(
    `${how} during a build that keeps its outputs: the first commit of them`,
    async () => {
      await keeper()
      commit('src')
      build()
      commit('built')
      await Bun.write(at('src/c'), 'c0\n')
      await Bun.write(at('.late'), how)
      build()
      expect(existsSync(at('out/a'))).toBe(false)
      await rm(at('.late'))
      expect(build()).not.toMatch(HIT)
      const all = { a: 'a0\n', b: 'b0\n', c: 'c0\n' }
      expect(await pages()).toEqual(all)
      await rm(at('out'), { recursive: true })
      build()
      expect(await pages()).toEqual(all)
    },
    TIMEOUT,
  )

it(
  'git lays older pages during a build that keeps its outputs',
  async () => {
    await keeper()
    build()
    commit('built')
    await Bun.write(at('src/a'), 'a1\n')
    commit('src')
    build()
    commit('built again')
    await Bun.write(at('src/c'), 'c0\n')
    await Bun.write(at('.late'), 'git reset -q --hard HEAD~1')
    build()
    expect((await pages()).a).toBe('a0\n')
    await rm(at('.late'))
    build()
    expect(await pages()).toEqual({ a: 'a1\n', b: 'b0\n', c: 'c0\n' })
  },
  TIMEOUT,
)
