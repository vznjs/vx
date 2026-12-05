// Inputs and outputs are a task's own, cached or not (M 2026-12-05). An
// uncached task's inputs still key its cached dependants, so the
// `node_modules` grant holds it to the same rule as a cached task: a link
// to a project no key answers for is withheld. Granted, an uncached `gen`
// read a sibling's file through it, and an edit there replayed the
// dependant's old bytes as a hit. A task with no inputs is keyless (no key
// folds it) and keeps every link. Linux-only, as the sibling suite.
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available = await sandboxAvailable('sandbox uncached link tests')

const appConfig = (genInputs: string) => `
  export default {
    tasks: {
      gen: {
        exec: {
          command: 'mkdir -p gen && cat < node_modules/@x/b/secret.txt > gen/out.txt',
          sandbox: { allow: { read: ['src/**'], write: ['gen/'] } },
        },
        ${genInputs}
        outputs: { files: ['gen/**'] },
      },
      build: {
        dependsOn: ['gen'],
        exec: {
          command: 'mkdir -p dist && cat < gen/out.txt > dist/out.txt',
          sandbox: { allow: { read: ['src/**'], write: ['dist/'] } },
        },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    },
  }
`

describe.skipIf(!available || process.platform !== 'linux')(
  'an uncached task with inputs is held to the node_modules rule',
  () => {
    let fixture: Fixture
    beforeEach(async () => {
      fixture = await makeWorkspace({ '@x/app': ['@x/b'], '@x/b': [] })
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    const setup = async (genInputs: string) => {
      const b = await addProject(fixture.root, '@x/b', {
        files: { 'secret.txt': 'secret 1\n', 'src/index.js': '' },
        config: `export default { tasks: { source: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
      })
      const app = await addProject(fixture.root, '@x/app', {
        deps: { '@x/b': 'workspace:*' },
        files: { 'src/index.js': '' },
        config: appConfig(genInputs),
      })
      await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
      await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
      return { b, app }
    }
    const build = () =>
      run({ cwd: fixture.root, tasks: ['@x/app#build'], log: collectingLogger(fixture) })

    it(
      'an unkeyed sibling is withheld from an uncached task with inputs',
      async () => {
        const { b, app } = await setup(`inputs: { files: ['src/**'] },`)
        const first = await build()
        await writeFile(path.join(b, 'secret.txt'), 'secret 2\n')
        const second = await build()
        const out = await readFile(path.join(app, 'dist', 'out.txt'), 'utf8').catch(() => '')
        const status = (r: typeof first, id: string) =>
          r.outcomes.find((o) => o.node.id === id)?.status
        expect([status(second, '@x/app#build'), out]).not.toEqual(['cache-hit', 'secret 1\n'])
        expect(status(first, '@x/app#gen')).toBe('failed')
        expect(
          first.outcomes.find((o) => o.node.id === '@x/app#gen')?.sandbox?.violations,
        ).toBeGreaterThan(0)
      },
      TIMEOUT,
    )

    it(
      'a persistent server with inputs is held the same: a cached e2e folds its key',
      async () => {
        const b = await addProject(fixture.root, '@x/b', {
          files: { 'secret.txt': 'secret 1\n', 'src/index.js': '' },
          config: `export default { tasks: { source: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
        })
        const app = await addProject(fixture.root, '@x/app', {
          deps: { '@x/b': 'workspace:*' },
          files: { 'src/index.js': '' },
          config: `export default { tasks: {
            serve: {
              exec: {
                command: 'cat < node_modules/@x/b/secret.txt > srv.txt && echo READY && sleep 30',
                persistent: { readyWhen: 'READY' },
                sandbox: { allow: { read: ['src/**'], write: ['srv.txt'] } },
              },
              inputs: { files: ['src/**'] },
            },
            e2e: {
              dependsOn: ['serve'],
              exec: {
                command: 'mkdir -p dist && cat < srv.txt > dist/out.txt',
                sandbox: { allow: { read: ['src/**', 'srv.txt'], write: ['dist/'] } },
              },
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
            },
          } }`,
        })
        await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
        await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
        const e2e = () =>
          run({ cwd: fixture.root, tasks: ['@x/app#e2e'], log: collectingLogger(fixture) })
        await e2e()
        await writeFile(path.join(b, 'secret.txt'), 'secret 2\n')
        const second = await e2e()
        const out = await readFile(path.join(app, 'dist', 'out.txt'), 'utf8').catch(() => '')
        const status = second.outcomes.find((o) => o.node.id === '@x/app#e2e')?.status
        expect([status, out]).not.toEqual(['cache-hit', 'secret 1\n'])
      },
      TIMEOUT,
    )

    it(
      'CONTROL: a task with no inputs is keyless and keeps the link',
      async () => {
        await setup('')
        const r = await build()
        expect(r.outcomes.find((o) => o.node.id === '@x/app#gen')?.status).toBe('success')
      },
      TIMEOUT,
    )
  },
)
