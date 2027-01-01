// A folder of outputs more than build works on: what each machine of a run,
// and every hit, finds in it.

import { expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { commit, dte, read, root, sh, task, workspace } from './worker-fixture.js'

it('keeps the page of a deleted source out of a committed output, on every run', async () => {
  // A record of the pages: only one that it names is removed.
  const tool =
    'for f in $(cat out/.rec); do [ -e src/$f ] || rm -f out/$f; done; for f in $(ls src); do grep -qx $f out/.rec || cp src/$f out/$f; done; ls src > out/.rec'
  await workspace({
    'app/src/a': 'a\n',
    'app/src/b': 'b\n',
    'app/out/a': 'a\n',
    'app/out/b': 'b\n',
    'app/out/.rec': 'a\nb\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { docs: ${task(tool, "inputs: { files: ['src/**'] }, outputs: { files: ['out/**'], clean: false }, cache: true")} } }`,
  })
  await rm(path.join(root, 'app/src/a'))
  for (let i = 0; i < 3; i++) {
    await dte('app#docs')
    expect(existsSync(path.join(root, 'app/out/a'))).toBe(false)
    expect(await read('app/out/b')).toBe('b\n')
  }
}, 60_000)

// Git's files were remembered by the globs alone: each package asked after the
// first was given the first one's, and its own deleted page stayed (2027-01-01).
for (const cache of [false, true])
  it(`a page the ${cache ? 'cached' : 'uncached'} generator deletes goes from every package`, async () => {
    const files: Record<string, string> = {}
    const names = ['a', 'b', 'c']
    for (const p of names) {
      for (const r of ['x', 'y']) {
        files[`${p}/routes/${r}`] = '1\n'
        files[`${p}/gen/${r}`] = `page ${r}\n`
      }
      files[`${p}/vx.config.mjs`] = `export default { name: '${p}', tasks: { gen: ${task(
        'rm -f gen/*; for r in $(ls routes); do echo page $r > gen/$r; done',
        `inputs: { files: ['routes/**'] }, outputs: { files: ['gen/**'] }, cache: ${cache}`,
      )}, build: ${task(
        'mkdir -p dist && ls gen > dist/list',
        "dependsOn: ['gen'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true",
      )} } }`
    }
    await workspace({ '.gitignore': 'dist\n.vx/cache\n', ...files })
    for (const p of names) await rm(path.join(root, `${p}/routes/y`))
    await commit()
    await dte(...names.map((p) => `${p}#build`))
    for (const p of names) {
      expect(existsSync(path.join(root, `${p}/gen/y`))).toBe(false)
      expect(await read(`${p}/dist/list`)).toBe('x\n')
    }
  }, 60_000)

/** A page for each source, and one record of what it built, as an incremental compiler keeps. */
const RECORDED = `mkdir -p dist; touch dist/.rec; : > .new
for f in src/*; do n=\${f##*/}; l="$n $(cat $f)"; echo "$l" >> .new; grep -qxF "$l" dist/.rec || cp $f dist/$n; done
while read n v; do [ -e src/$n ] || rm -f dist/$n; done < dist/.rec
cat .new > dist/.rec; rm .new
`

/** A library whose committed `dist` is kept from build to build, and an app of its pages. */
async function recorded(): Promise<void> {
  await workspace({
    '.gitignore': 'out\n.new\n.vx/cache\n',
    'lib/src/x': 'x\n',
    'lib/src/y': 'y\n',
    'lib/tool.sh': RECORDED,
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { build: ${task('sh tool.sh', "inputs: { files: ['src/**', 'tool.sh'] }, outputs: { files: ['dist/**'], clean: false }, cache: true")} } }`,
    'app/src/a': 'a\n',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'mkdir -p out && cp ../lib/dist/* out/',
      `dependsOn: ['lib#build'], inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true`,
    )} } }`,
  })
  await dte('app#build')
  await commit()
}
/** `git stash`, a build of what git holds, `git stash pop`. */
async function stashed(): Promise<void> {
  await sh(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'stash', '-qu'])
  await dte('app#build')
  await sh(['git', 'checkout', '-q', '.'])
  await sh(['git', 'clean', '-fdq', 'lib', 'app'])
  await sh(['git', 'stash', 'pop', '-q'])
}
const pages = async (): Promise<string[]> => {
  const at = async (dir: string) =>
    Promise.all(
      (await sh(['ls', dir]))
        .split('\n')
        .filter(Boolean)
        .map(async (f) => `${f}=${await read(`${dir}/${f}`)}`),
    )
  const lib = await at('lib/dist')
  expect(await at('app/out')).toEqual(lib)
  return lib
}

// Each worker asked git for a blob of a text only this machine holds, and the
// run failed until the page's deletion was committed (2026-12-24).
it('builds on a worker from committed outputs a person’s stash changed', async () => {
  await recorded()
  await writeFile(path.join(root, 'lib/src/y'), 'y2\n')
  await dte('app#build')
  await stashed()
  await rm(path.join(root, 'lib/src/y'))
  await dte('app#build')
  expect(await pages()).toEqual(['x=x\n'])
  await stashed()
  await dte('app#build')
  expect(await pages()).toEqual(['x=x\n'])
}, 60_000)
