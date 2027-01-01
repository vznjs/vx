// An uncached task's key vouches for none of its outputs: it ran again and
// may have written something else. Where it declares some, its dependants'
// keys fold the files it left (`TaskOutcome.made`), so they are saved, hit
// while it writes the same, and run when it does not.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'

const TIMEOUT = 60_000

let root = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const BUILD = `
  exec: { command: 'mkdir -p dist && cat src/gen/api.txt > dist/out.txt && echo ran >> ../../runs.log' },
  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
`
const GEN = `exec: { command: 'mkdir -p src/gen && cat ../../schema.txt > src/gen/api.txt' }, outputs: { files: ['src/gen/**'] }`

async function workspace(tasks: string, committed = false): Promise<void> {
  root = await makeWorkspace({ prefix: 'vx-uncached-generator-', edges: { app: [] } })
  await addProject(root, 'app', `export default { tasks: { ${tasks} } }`)
  await mkdir(path.join(root, 'packages/app/src/gen'), { recursive: true })
  await writeFile(path.join(root, 'packages/app/src/main.txt'), 'main\n')
  if (committed) await writeFile(path.join(root, 'packages/app/src/gen/api.txt'), 'one\n')
  await writeFile(
    path.join(root, '.gitignore'),
    `dist\nschema.txt\nruns.log\n.vx/cache\n${committed ? '' : 'packages/app/src/gen\n'}`,
  )
  await schema('one')
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
}

const schema = (text: string): Promise<void> =>
  writeFile(path.join(root, 'schema.txt'), `${text}\n`)

/** Runs `build`, and how many builds ran their command so far. */
async function build(...args: string[]): Promise<number> {
  const r = await vx(root, ['run', 'build', '--all', ...args])
  expect(r.out + r.err).not.toContain('not saved —')
  expect(r.code).toBe(0)
  const log = await readFile(path.join(root, 'runs.log'), 'utf8').catch(() => '')
  return log.split('\n').length - 1
}

const built = (): Promise<string> => readFile(path.join(root, 'packages/app/dist/out.txt'), 'utf8')

/** Saved on the first run, reused while `gen` writes the same, run again when it does not. */
async function follows(): Promise<void> {
  expect(await build()).toBe(1)
  expect(await build()).toBe(1)
  await schema('two')
  expect(await build()).toBe(2)
  expect(await built()).toBe('two\n')
  await schema('one')
  expect(await build()).toBe(2)
  expect(await built()).toBe('one\n')
}

describe('a cached task over an uncached generator', () => {
  it(
    'has `vx why` name the file under the generator that moved its key',
    async () => {
      await workspace(
        `gen: { ${GEN}, inputs: { files: ['gen.cfg'] } }, build: { dependsOn: ['gen'], ${BUILD} }`,
      )
      const cfg = path.join(root, 'packages/app/gen.cfg')
      await writeFile(cfg, 'a')
      await build()
      await writeFile(cfg, 'b')
      await build()
      expect((await vx(root, ['why', 'app#build'])).out).toContain('gen.cfg')
      await schema('two')
      await build()
      expect((await vx(root, ['why', 'app#build'])).out).toContain('src/gen/api.txt')
    },
    TIMEOUT,
  )

  for (const committed of [false, true])
    it(
      `is keyed by what the generator wrote, ${committed ? 'committed' : 'git-ignored'}`,
      async () => {
        await workspace(`gen: { ${GEN} }, build: { dependsOn: ['gen'], ${BUILD} }`, committed)
        await follows()
      },
      TIMEOUT,
    )

  it(
    'is keyed by what the generator wrote though its own inputs did not move',
    async () => {
      await workspace(
        `gen: { ${GEN}, inputs: { files: ['package.json'] } }, build: { dependsOn: ['gen'], ${BUILD} }`,
      )
      await follows()
    },
    TIMEOUT,
  )

  it(
    'is keyed by it through a group, and through an uncached task between',
    async () => {
      await workspace(`
        gen: { ${GEN} },
        codegen: { dependsOn: ['gen'] },
        copy: {
          dependsOn: ['codegen'],
          exec: { command: 'mkdir -p tmp && wc -c < src/main.txt > tmp/size.txt' },
          outputs: { files: ['tmp/**'] },
        },
        build: { dependsOn: ['copy'], ${BUILD} },
      `)
      await follows()
    },
    TIMEOUT,
  )

  it(
    'is not saved where a task without inputs or outputs stands below the generator',
    async () => {
      await workspace(`
        fetch: { exec: { command: 'true' } },
        gen: { dependsOn: ['fetch'], ${GEN} },
        build: { dependsOn: ['gen'], ${BUILD} },
      `)
      for (const n of [1, 2]) {
        const r = await vx(root, ['run', 'build', '--all'])
        expect(r.out + r.err).toContain('app#build: not saved — its key folds app#fetch')
        expect((await readFile(path.join(root, 'runs.log'), 'utf8')).split('\n').length - 1).toBe(n)
      }
    },
    TIMEOUT,
  )

  it(
    '`--dry` keys it by the files that lie there, and `vx why` names the one that moved',
    async () => {
      await workspace(`gen: { ${GEN} }, build: { dependsOn: ['gen'], ${BUILD} }`)
      await build()
      const dry = await vx(root, ['run', 'build', '--all', '--dry', '--format', 'json'])
      const tasks = (JSON.parse(dry.out) as { tasks: { id: string; cacheStatus: string }[] }).tasks
      expect(tasks.find((t) => t.id === 'app#build')?.cacheStatus).toBe('hit-local')
      await schema('two')
      await build()
      const why = await vx(root, ['why', 'app#build'])
      expect(why.out).toContain('src/gen/api.txt')
    },
    TIMEOUT,
  )

  it(
    'hits without the generator, over what its last run left',
    async () => {
      await workspace(`gen: { ${GEN} }, build: { dependsOn: ['gen'], ${BUILD} }`)
      expect(await build()).toBe(1)
      expect(await build('--exclude-dependencies')).toBe(1)
    },
    TIMEOUT,
  )
})

// Without the generator's files only the `!` entry was left, which a config
// may not hold: a workspace with a `graph` plugin could not lock.
it(
  'locks a reader that names only its generator’s files, less some',
  async () => {
    const reads = BUILD.replace("'src/**'", "'src/gen/**', '!src/gen/tmp/**'")
    await workspace(`gen: { ${GEN} }, build: { dependsOn: ['gen'], ${reads} }`)
    await writeLocalWorkspace(root, [pluginSource('org/graph', '{ graph: () => undefined }')])
    await follows()
  },
  TIMEOUT,
)
