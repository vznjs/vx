// Another name for a file is no write of it. A step that hard-links a
// library's files into a folder of its own (a deploy, `cp -al`) moved their
// ctime, so every task built beside it was refused as built over a change.
import { link, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const TIMEOUT = 60_000
let root = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const project = (name: string, deps: string, command: string, out: string): Promise<string> =>
  addProject(root, name, {
    deps: deps === '' ? {} : { lib: 'workspace:*' },
    config: `export default { tasks: { build: { ${deps} exec: { command: ${JSON.stringify(command)} },
      inputs: { files: ['src/**', 'package.json'] }, outputs: { files: ['${out}/**'] }, cache: true } } }`,
    files: { 'src/a': `${name}\n` },
  })

const commit = (): void => {
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}

it(
  'a task that hard-links a library costs the tasks beside it nothing',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-hard-links-' })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist\nout\n')
    const lib = await project('lib', '', 'mkdir -p dist && cp src/a dist/a', 'dist')
    const dep = "dependsOn: ['lib#build'],"
    await project(
      'app',
      dep,
      'sleep 0.2; mkdir -p out && ln ../lib/dist/a out/a && ln ../lib/package.json out/p',
      'out',
    )
    await project(
      'web',
      dep,
      'cat ../lib/dist/a; sleep 0.8; mkdir -p dist; cat ../lib/dist/a > dist/a',
      'dist',
    )
    commit()
    for (const round of ['first', 'edit', 'edit again']) {
      if (round !== 'first') await writeFile(path.join(lib, 'src/a'), `${round}\n`)
      const built = await vx(root, ['run', 'build', '--all'])
      expect(built.code, built.text).toBe(0)
      // The old out holds second names of the library's files: cleared, they go.
      expect(built.text, round).toMatch(/cache +local 3↑/)
      expect((await vx(root, ['run', 'build', '--all'])).text, round).toMatch(/cache +local 3✓/)
    }
  },
  TIMEOUT,
)

for (const [how, back] of [
  ['moved', 'mv src/a src/b; echo bad > src/a; SLEEP; cat src/a > dist/a; mv src/b src/a'],
  [
    'copied',
    'cp -p src/a src/b; echo bad > src/a; SLEEP; cat src/a > dist/a; cp -p src/b src/a; rm src/b',
  ],
] as const)
  it(
    `a hard-linked source ${how} away and back during a build is still seen`,
    async () => {
      root = await makeWorkspace({ prefix: 'vx-hard-links-' })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist\nother\n.swap\n')
      const app = await project(
        'app',
        '',
        `mkdir -p dist; sleep 0.1; if [ -e .swap ]; then ${back.replace('SLEEP', 'sleep 0.1')}; else cat src/a > dist/a; fi`,
        'dist',
      )
      await link(path.join(app, 'src/a'), path.join(app, 'other'))
      commit()
      await writeFile(path.join(app, '.swap'), '')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await readFile(path.join(app, 'dist/a'), 'utf8')).toBe('bad\n')
      await rm(path.join(app, '.swap'))
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await readFile(path.join(app, 'dist/a'), 'utf8')).toBe('app\n')
    },
    TIMEOUT,
  )
