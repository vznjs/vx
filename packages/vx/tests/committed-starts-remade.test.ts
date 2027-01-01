// The second half of committed-starts-kept.test.ts, in a file of its own for its time.

import { readFile, rm } from 'node:fs/promises'
import { expect, it } from 'bun:test'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

freshEach()

it(
  'a page a task before it lays as git holds it is no edit of a person',
  async () => {
    await Bun.write(at('src/s'), 's\n')
    await adder()
    await Bun.write(
      at('.vx/workspace.mjs'),
      `export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }`,
    )
    const out = `outputs: { files: ['out/**'] }`
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         first: { exec: { command: 'cat src/a.txt > out/a' }, inputs: { files: ['src/a.txt'] }, ${out} },
         build: { dependsOn: ['first'], exec: { command: 'cat src/s > out/s' }, inputs: { files: ['src/s'] }, ${out}, cache: true } } }`,
    )
    expect(vxSync(root, ['lock']).code).toBe(0)
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two')
    await Bun.write(at('src/s'), 't\n')
    build()
    for (let i = 0; i < 4; i++) {
      expect(build()).not.toContain('changed since')
      expect(await readFile(at('out/s'), 'utf8')).toBe('t\n')
    }
  },
  TIMEOUT,
)

it(
  'an edit put back to the text of the build before, while the task waits, is not laid over by a hit',
  async () => {
    await adder()
    await Bun.write(
      at('vx.config.mjs'),
      `export default { tasks: {
         slow: { exec: { command: '[ ! -f .tback ] || { rm .tback; echo A > out/list; }' }, inputs: { files: ['lib/**'] }, outputs: { files: [] }, cache: true },
         build: { dependsOn: ['slow'], exec: { command: 'cat src/a.txt >> out/list' },
           inputs: { files: ['src/**'], tasks: [] }, outputs: { files: ['out/**'] }, cache: true } } }`,
    )
    await Bun.write(at('lib/a'), 'a')
    await writeLocalWorkspace(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'waits')
    for (const text of ['B', 'A']) {
      await Bun.write(at('out/list'), `${text}\n`)
      build()
      expect(await list()).toBe(`${text} a`)
    }
    await Bun.write(at('out/list'), 'B\n')
    await Bun.write(at('.tback'), '')
    await Bun.write(at('lib/a'), 'b')
    build()
    expect(await list()).toBe('A a')
  },
  TIMEOUT,
)

// Keyed without the deleted files, the build was saved under a key no later
// run asks: the next one built again.
it.each([
  ['cat src/a.txt > out/list', 'b', 'c'],
  ['cat src/a.txt >> out/list', 'b', 'c'],
])(
  'a build after a committed output is deleted is the next run’s hit: %s',
  async (command, first, then) => {
    await adder('', command)
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await rm(at('out/list'))
    expect(build()).not.toMatch(HIT)
    expect(await list()).toBe(first)
    expect(build()).toMatch(HIT)
    // Committed since: the next edit and delete too.
    git(root, 'commit', '-q', '-a', '-m', 'built')
    build()
    await Bun.write(at('src/a.txt'), 'c\n')
    await rm(at('out/list'))
    build()
    expect(await list()).toBe(then)
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)
