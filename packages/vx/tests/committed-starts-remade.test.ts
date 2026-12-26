// The second half of committed-starts-kept.test.ts, in a file of its own for its time.

import { existsSync } from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { BIN, vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

freshEach()

for (const second of ['cat src/s > out/stamp', 'cat src/s >> out/list'])
  it(
    `a second task over the same folder (${second}) keeps what the first made`,
    async () => {
      await Bun.write(at('src/s'), 's\n')
      await adder()
      await Bun.write(
        at('.vx/workspace.mjs'),
        `export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }`,
      )
      const out = `outputs: { files: ['out/**'] }, cache: true`
      await Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: {
           first: { exec: { command: 'cat src/a.txt >> out/list' }, inputs: { files: ['src/a.txt'] }, ${out} },
           build: { dependsOn: ['first'], exec: { command: '${second}' }, inputs: { files: ['src/s'] }, ${out} } } }`,
      )
      expect(vxSync(root, ['lock']).code).toBe(0)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'two')
      const tail = second.includes('list') ? ' s' : ''
      for (const v of ['a', 'b', 'a']) {
        await Bun.write(at('src/a.txt'), `${v}\n`)
        for (let i = 0; i < 3; i++) {
          build()
          expect(await list()).toBe(`base ${v}${tail}`)
        }
      }
    },
    TIMEOUT,
  )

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

it(
  'text saved beside the command’s own write is in one of the versions vx wrote over',
  async () => {
    await adder('', '[ ! -e .tsave ] || echo mine >> out/list; cat src/a.txt >> out/list')
    const dir = at('.vx/cache/committed/overwritten/out')
    const versions = async () =>
      Promise.all((await readdir(dir)).map((f) => readFile(path.join(dir, f), 'utf8')))
    // On the first run here, whose own writes no earlier pass tells, and on a later one.
    for (const [v, next] of [
      ['b', 'c'],
      ['d', 'e'],
    ] as const) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      await Bun.write(at('.tsave'), '')
      build()
      await rm(at('.tsave'))
      expect(await list()).toBe(`base mine ${v}`)
      await Bun.write(at('src/a.txt'), `${next}\n`)
      expect(build()).not.toContain('is kept')
      expect(await list()).toBe(`base ${next}`)
      expect(await versions()).toContain(`base\nmine\n${v}\n`)
    }
    // Each build's, one of each: a page's last ones are not used up by five builds.
    for (const v of ['1', '2', '3', '4', '5', '1', '6', 'end']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build('--force')
      build('--force')
    }
    expect(await versions()).toEqual(
      expect.arrayContaining(['1', '2', '3', '4', '5', '6', 'end'].map((v) => `base\n${v}\n`)),
    )
  },
  TIMEOUT,
)

// Keyed without the deleted files, the build was saved under a key no later
// run asks: the next one built again.
it.each(['cat src/a.txt > out/list', 'cat src/a.txt >> out/list'])(
  'a build after a committed output is deleted is the next run’s hit: %s',
  async (command) => {
    await adder('', command)
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await rm(at('out/list'))
    expect(build()).not.toMatch(HIT)
    expect(await list()).toBe(command.includes('>>') ? 'base b' : 'b')
    expect(build()).toMatch(HIT)
    // Committed since: the next edit and delete too.
    git(root, 'commit', '-q', '-a', '-m', 'built')
    build()
    await Bun.write(at('src/a.txt'), 'c\n')
    await rm(at('out/list'))
    build()
    expect(await list()).toBe(command.includes('>>') ? 'base b c' : 'c')
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a committed output deleted for good, or that the build never writes, stays deleted',
  async () => {
    await adder('', 'mkdir -p out; for f in src/*; do cp $f out/$(basename $f); done')
    await Bun.write(at('src/b.txt'), 'b\n')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'two')
    await Bun.write(at('src/a.txt'), 'a2\n')
    build()
    // A source goes, and its build with it; the page is a person's.
    await rm(at('src/b.txt'))
    await rm(at('out/b.txt'))
    await rm(at('out/page'))
    for (const run of [1, 2, 3]) {
      build()
      expect((await readdir(at('out'))).sort(), `run ${run}`).toEqual(['a.txt', 'list'])
    }
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

for (const keep of ['', ', clean: false'])
  it(
    `a deleted folder of committed outputs is whole after an incremental build${keep}`,
    async () => {
      // As `tsc -b`: `state` says what was built, and only what changed is written.
      await adder()
      const command =
        'mkdir -p dist; touch state; for f in src/*; do n=$(basename $f); grep -qx "$n $(cat $f)" state || cp $f dist/$n; done; for f in src/*; do echo "$(basename $f) $(cat $f)"; done > state'
      await Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: ${JSON.stringify(command)} },
           inputs: { files: ['src/**'] }, outputs: { files: ['dist/**', 'state']${keep} }, cache: true } } }`,
      )
      await writeLocalWorkspace(root)
      await Bun.write(at('src/b.txt'), 'b\n')
      build()
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'built')
      build()
      await rm(at('dist'), { recursive: true })
      await Bun.write(at('src/a.txt'), 'a2\n')
      build()
      const whole = async (): Promise<string[]> => [
        await readFile(at('dist/a.txt'), 'utf8'),
        await readFile(at('dist/b.txt'), 'utf8'),
      ]
      expect(await whole()).toEqual(['a2\n', 'b\n'])
      // As every clone gets it.
      await rm(at('dist'), { recursive: true })
      expect(build()).toMatch(HIT)
      expect(await whole()).toEqual(['a2\n', 'b\n'])
    },
    TIMEOUT,
  )

it(
  'a hit after a killed build that kept its outputs lays them',
  async () => {
    await adder(
      '',
      'cat src/a.txt > out/list; if [ -f .tkill ]; then rm .tkill; exec sleep 30; fi',
      ', clean: false',
    )
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tkill'), '')
    const vx = Bun.spawn([process.execPath, BIN, 'run', 'build'], {
      cwd: root,
      env: { ...process.env, HOME: at('.thome') },
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    while (existsSync(at('.tkill'))) await Bun.sleep(10)
    vx.kill('SIGKILL')
    await vx.exited
    expect(await list()).toBe('b')
    await Bun.write(at('src/a.txt'), 'a\n')
    expect(build()).toMatch(HIT)
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'eight more saves of a source leave the version with the text saved beside the command',
  async () => {
    await adder('', '[ ! -e .tsave ] || echo mine >> out/list; cat src/a.txt >> out/list')
    build()
    await Bun.write(at('src/a.txt'), 'b\n')
    await Bun.write(at('.tsave'), '')
    build()
    await rm(at('.tsave'))
    for (const v of ['c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build()
    }
    const dir = at('.vx/cache/committed/overwritten/out')
    const kept = await Promise.all(
      (await readdir(dir)).map((n) => readFile(path.join(dir, n), 'utf8')),
    )
    expect(kept.join('')).toContain('mine')
  },
  TIMEOUT,
)
