// A folder of outputs more than build works on: what each machine of a run,
// and every hit, finds in it.

import { expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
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

// The record popped from the stash named the new page as built, and no worker
// had it: the page was missing from the app, then deleted here (2026-12-24).
it('gives a worker the pages a record popped from a stash names', async () => {
  await recorded()
  await writeFile(path.join(root, 'lib/src/z'), 'z\n')
  await sh(['git', 'add', 'lib/src/z'])
  await dte('app#build')
  await stashed()
  await dte('app#build')
  await writeFile(path.join(root, 'lib/src/x'), 'x2\n')
  await dte('app#build')
  expect(await pages()).toEqual(['x=x2\n', 'y=y\n', 'z=z\n'])
  await dte('app#build')
  expect(await pages()).toEqual(['x=x2\n', 'y=y\n', 'z=z\n'])
  // Its source deleted, its page goes: the worker had it to remove.
  await sh(['git', 'rm', '-qf', 'lib/src/z'])
  await dte('app#build')
  expect(await pages()).toEqual(['x=x2\n', 'y=y\n'])
}, 60_000)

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

// Sent as `dist/z`, the page took the link's place on the worker, and git's
// ignored files were sent with it.
it('gives a worker the pages behind an output link where they lie, and no ignored file', async () => {
  await recorded()
  await rename(path.join(root, 'lib/dist'), path.join(root, 'lib/build'))
  await symlink('build', path.join(root, 'lib/dist'))
  await writeFile(path.join(root, '.gitignore'), 'out\n.new\n.vx/cache\n*.log\n')
  const config = path.join(root, 'app/vx.config.mjs')
  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace('../lib/dist/*', '../lib/build/*'),
  )
  await commit()
  await writeFile(path.join(root, 'lib/src/z'), 'z\n')
  await sh(['git', 'add', 'lib/src/z'])
  await dte('app#build')
  await stashed()
  await writeFile(path.join(root, 'lib/dist/big.log'), 'big\n')
  await writeFile(path.join(root, 'lib/src/x'), 'x2\n')
  await dte('app#build')
  expect((await sh(['ls', 'app/out'])).trim().split('\n')).toEqual(['x', 'y', 'z'])
  expect(await read('app/out/x')).toBe('x2\n')
}, 60_000)
