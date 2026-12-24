// The `node_modules` grant core makes, where it leads somewhere no key
// answers for. A project's `node_modules` that is itself a link (`ln -s ..
// node_modules`, or to a sibling) was bound by its target: the task read a
// sibling's file, and `.git`, through it, and an edit there was an
// up-to-date stale hit. A `read: ['.']` punched around `dist/` bound the
// link by its target the same way. A linked package the key does answer
// for was bound whole too, its nested project included, whose files that
// key never folds (globs stop at a nested project); a read of its ignored
// files no task declares, which no hit lays, is noted. Linux-only for the
// strace line.
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type RunSummary } from '../src/orchestrator/index.js'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  expectOk,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available = await sandboxAvailable('sandbox node_modules link tests')

const appConfig = (cat: string, read: string, dependsOn: string[] = []): string => `
  export default {
    tasks: {
      test: {
        exec: {
          command: 'mkdir -p dist && cat < ${cat} > dist/out.txt',
          sandbox: { allow: { read: ['${read}'], write: ['dist/'] } },
        },
        dependsOn: ${JSON.stringify(dependsOn)},
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    },
  }
`

const keyedSource = `
  export default {
    tasks: {
      source: {
        exec: { command: 'true' },
        inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
      },
    },
  }
`

describe.skipIf(!available || process.platform !== 'linux')(
  'the node_modules grant reaches nothing the key does not answer for',
  () => {
    let fixture: Fixture

    beforeEach(async () => {
      fixture = await makeWorkspace({ '@x/app': ['@x/b'], '@x/b': [] })
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    const runTest = () =>
      run({ cwd: fixture.root, tasks: ['@x/app#test'], log: collectingLogger(fixture) })
    const testOutcome = (r: RunSummary) => r.outcomes.find((o) => o.node.id === '@x/app#test')

    /** `@x/b` holding `secret.txt` (and `src/`); returns its dir. */
    const sibling = () =>
      addProject(fixture.root, '@x/b', {
        files: { 'secret.txt': 'secret 1\n', 'src/index.js': 'export const b = 1\n' },
        config: keyedSource,
      })

    /** An edit to `file` must not replay the old read as a hit. */
    const neverStale = async (file: string, app: string): Promise<RunSummary> => {
      const first = await runTest()
      await writeFile(file, 'secret 2\n')
      const second = await runTest()
      const out = await readFile(path.join(app, 'dist', 'out.txt'), 'utf8').catch(() => '')
      expect([testOutcome(second)?.status, out]).not.toEqual(['cache-hit', 'secret 1\n'])
      return first
    }

    for (const read of ['src/**', '.']) {
      it(
        `a project's node_modules linked to the workspace root grants none of it (read ${read})`,
        async () => {
          const b = await sibling()
          const app = await addProject(fixture.root, '@x/app', {
            files: { 'src/index.js': '' },
            config: appConfig('node_modules/packages/x-b/secret.txt', read),
          })
          await symlink('../..', path.join(app, 'node_modules'))
          const first = await neverStale(path.join(b, 'secret.txt'), app)
          expect(testOutcome(first)?.status).toBe('failed')
        },
        TIMEOUT,
      )

      it(
        `a project's node_modules linked to an unkeyed sibling is withheld, the read reported (read ${read})`,
        async () => {
          const b = await sibling()
          const app = await addProject(fixture.root, '@x/app', {
            files: { 'src/index.js': '' },
            config: appConfig('node_modules/secret.txt', read),
          })
          await symlink('../x-b', path.join(app, 'node_modules'))
          const first = await neverStale(path.join(b, 'secret.txt'), app)
          expect(testOutcome(first)?.status).toBe('failed')
          expect(testOutcome(first)?.sandbox?.violations).toBeGreaterThan(0)
        },
        TIMEOUT,
      )
    }

    it(
      'CONTROL: a node_modules linked to a keyed sibling reads it, and an edit there re-runs',
      async () => {
        const b = await sibling()
        await writeFile(path.join(b, 'src', 'index.js'), 'secret 1\n')
        const app = await addProject(fixture.root, '@x/app', {
          files: { 'src/index.js': '' },
          config: appConfig('node_modules/src/index.js', '.', ['^source']),
        })
        await symlink('../x-b', path.join(app, 'node_modules'))
        expectOk(await runTest(), fixture)
        await writeFile(path.join(b, 'src', 'index.js'), 'secret 2\n')
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.status).toBe('success')
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('secret 2\n')
      },
      TIMEOUT,
    )

    it(
      "a keyed linked package's nested project is walled, the read reported",
      async () => {
        const b = await sibling()
        const nested = path.join(b, 'c')
        await mkdir(nested, { recursive: true })
        await writeFile(path.join(nested, 'package.json'), '{"name":"@x/c","version":"0.0.0"}')
        await writeFile(path.join(nested, 'vx.config.mjs'), 'export default { tasks: {} }\n')
        await writeFile(path.join(nested, 'secret.txt'), 'secret 1\n')
        const app = await addProject(fixture.root, '@x/app', {
          files: { 'src/index.js': '' },
          config: appConfig('node_modules/@x/b/c/secret.txt', 'src/**', ['^source']),
        })
        await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
        await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
        const first = await neverStale(path.join(nested, 'secret.txt'), app)
        expect(testOutcome(first)?.status).toBe('failed')
        expect(testOutcome(first)?.sandbox?.lines?.[0]).toBe(
          `openat(node_modules/@x/b/c/secret.txt) = -1 ENOENT  [${realpathSync(nested)}/secret.txt]`,
        )
      },
      TIMEOUT,
    )

    // A root `node_modules` linked out of the workspace (a store on another
    // disk, a container volume) was granted at its target only: the link's
    // own path was never bound, so `node_modules/.bin` on the task's PATH
    // led nowhere and the tool was "not found", vx saying to install it.
    it(
      'a root node_modules linked outside the workspace still puts its bin on PATH',
      async () => {
        const outside = await mkdtemp(path.join(tmpdir(), 'vx-outside-modules-'))
        try {
          await mkdir(path.join(outside, '.bin'), { recursive: true })
          await writeFile(path.join(outside, '.bin', 'hello'), '#!/bin/sh\necho hello\n', {
            mode: 0o755,
          })
          await rm(path.join(fixture.root, 'node_modules'), { recursive: true, force: true })
          await symlink(outside, path.join(fixture.root, 'node_modules'))
          const app = await addProject(fixture.root, '@x/app', {
            files: { 'src/index.js': '' },
            config: `export default { tasks: { test: { exec: { command: 'mkdir -p dist && hello > dist/out.txt', sandbox: { allow: { read: ['src/**'], write: ['dist/'] } } }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
          })
          expectOk(await runTest(), fixture)
          expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('hello\n')
        } finally {
          await rm(outside, { recursive: true, force: true })
        }
      },
      TIMEOUT,
    )

    /**
     * `@x/b#build` writing `dist/b.js` (git-ignored) under `outputs`, and
     * `@x/app` linked to it: returns `@x/b`'s dir.
     */
    const producer = async (outputs: string[], also = '') => {
      await writeFile(path.join(fixture.root, '.gitignore'), 'dist/\nnode_modules/\n')
      const b = await addProject(fixture.root, '@x/b', {
        files: { 'src/index.js': 'b 1\n', 'node_modules/dep/index.js': 'dep\n' },
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cp src/index.js dist/b.js${also}', sandbox: { allow: { read: ['src/**'], write: ['dist/'] } } }, inputs: { files: ['src/**'] }, outputs: { files: ${JSON.stringify(outputs)} }, cache: true } } }`,
      })
      const app = await addProject(fixture.root, '@x/app', {
        files: { 'src/index.js': '' },
        config: appConfig('node_modules/@x/b/dist/b.js', 'src/**', ['^build']),
      })
      await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
      await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
      return { b, app }
    }

    // `outputs: { files: [] }` beside a `dist/` the task writes: no hit lays
    // it, so after a branch switch `dist/` held the other branch's build,
    // `@x/b#build` hit, and `@x/app#test` read the old build and cached it.
    // A warning, never a refusal: a task may keep its own cache undeclared.
    it(
      "a read of a keyed linked package's ignored file no task declares is noted",
      async () => {
        const { app } = await producer([])
        const r = await runTest()
        expectOk(r, fixture)
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('b 1\n')
        expect(testOutcome(r)?.sandbox?.lines).toContain(
          `vx: the task read files no key holds that no task declares in its outputs: ` +
            `packages/x-b/dist/b.js. No hit lays them, so after a branch ` +
            `switch they can be another branch's. If @x/b#build writes them and this task's ` +
            `output depends on them, declare them in that task's outputs; if they are a cache, ` +
            `list them in this task's \`exec.sandbox.ignore.read\`, e.g. '../x-b/dist/**'.`,
        )
      },
      TIMEOUT,
    )

    // A narrower glob leaves the files beside it undeclared: `dist/*.js`
    // declared, `dist/b.d.ts` read was the other branch's after a switch.
    it(
      'a read of a file beside a narrower output glob of a keyed linked package is noted',
      async () => {
        const { app } = await producer(['dist/*.js'], ' && cp src/index.js dist/b.d.ts')
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          appConfig('node_modules/@x/b/dist/b.d.ts', 'src/**', ['^build']),
        )
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines).toContainEqual(
          expect.stringContaining(
            'the task read files no key holds that no task declares in its outputs: packages/x-b/dist/b.d.ts.',
          ),
        )
      },
      TIMEOUT,
    )

    // A tracked file of a keyed package no folded task's inputs hold:
    // `@x/b#build` keyed on `src/**`, the app reading b's `package.json`.
    // An edit to its `main` replayed the app's build.
    const partlyKeyed = async (inputs: string[] | undefined, read = 'package.json') => {
      await addProject(fixture.root, '@x/b', {
        files: { 'src/index.js': 'b 1\n', 'node_modules/dep/index.js': 'dep\n' },
        config:
          inputs === undefined
            ? 'export default { tasks: {} }'
            : `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ${JSON.stringify(inputs)} }, outputs: { files: [] }, cache: true } } }`,
      })
      const app = await addProject(fixture.root, '@x/app', {
        files: { 'src/index.js': '' },
        config: appConfig(`node_modules/@x/b/${read}`, 'src/**', ['^build']),
      })
      await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
      await rm(path.join(app, 'node_modules', '@x', 'b'), { force: true })
      await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
      const r = await runTest()
      expectOk(r, fixture)
      return testOutcome(r)?.sandbox?.lines ?? []
    }

    it(
      "a read of a keyed linked package's file no folded task's inputs hold is noted",
      async () => {
        expect(await partlyKeyed(['src/**'])).toContain(
          "vx: the task read a dependency's files its key does not hold: " +
            'packages/x-b/package.json. An edit there would not re-run it. If its output ' +
            "depends on them, add them to @x/b#build's `inputs.files`; if not, list them in " +
            "this task's `exec.sandbox.ignore.read`, e.g. '../x-b/package.json'.",
        )
      },
      TIMEOUT,
    )

    // A folded task in another project whose `outputs.workspaceFiles` land in
    // the keyed package holds those files: Playwright's protocol#build writes
    // packages/playwright-core/src/client/channels.d.ts, and its dependant
    // was told its key did not hold the file (2026-12-19).
    it(
      "a file another project's folded task declares in its workspace outputs is read unnoted",
      async () => {
        await addProject(fixture.root, '@x/gen', {
          files: { 'src/index.js': '' },
          config: `export default { tasks: { build: { exec: { command: 'echo gen > ../x-b/gen.d.ts' }, inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['packages/x-b/gen.d.ts'] }, cache: true } } }`,
        })
        await addProject(fixture.root, '@x/b', {
          files: { 'src/index.js': 'b 1\n' },
          config: `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
        })
        const app = await addProject(fixture.root, '@x/app', {
          files: { 'src/index.js': '' },
          config: appConfig('node_modules/@x/b/gen.d.ts', 'src/**', ['^build', '@x/gen#build']),
        })
        await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
        await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
        const r = await runTest()
        expectOk(r, fixture)
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('gen\n')
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('its key does not hold'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: the file in its inputs, or a package with the default build, is read unnoted',
      async () => {
        expect(await partlyKeyed(['src/**', 'package.json'])).not.toContainEqual(
          expect.stringContaining('its key does not hold'),
        )
        expect(await partlyKeyed(undefined)).not.toContainEqual(
          expect.stringContaining('its key does not hold'),
        )
        // Its own installed packages are the lockfile's to key.
        expect(await partlyKeyed(['src/**'], 'node_modules/dep/index.js')).not.toContainEqual(
          expect.stringContaining('its key does not hold'),
        )
      },
      TIMEOUT,
    )

    // `js`, granted `dist/*.js`, reaches the folder `types` fills: its files
    // are declared by `types`, and only `x.txt` by no task.
    it(
      'names no file another task it depends on declares',
      async () => {
        const inputs = { files: ['src/**'] }
        const task = (command: string, write: string, output: string) => ({
          exec: { command, sandbox: { allow: { read: ['src/'], write: [write] } } },
          inputs,
          outputs: { files: [output] },
          cache: true,
        })
        const fill = 'cp src/index.js dist/types/a; cp src/index.js dist/types/x.txt'
        const reads = async (file: string) => {
          const read = 'mkdir -p out; cat dist/o.js dist/types/' + file + ' > out/b.js'
          const test = {
            ...task(read, 'out/', 'out/**'),
            dependsOn: ['js', 'types'],
          }
          test.exec.sandbox.allow.read.push('dist/')
          const js = task('cp src/index.js dist/o.js', 'dist/*.js', 'dist/o.js')
          // No sandbox: its writes are no grant's, only its outputs name them.
          const types = {
            ...task(fill, '', 'dist/types/a'),
            exec: { command: `mkdir -p dist/types; ${fill}` },
            dependsOn: ['js'],
          }
          await addProject(fixture.root, '@x/app', {
            files: { 'src/index.js': file },
            config: `export default ${JSON.stringify({ tasks: { js, types, test } })}`,
          })
          const r = await runTest()
          expectOk(r, fixture)
          return (testOutcome(r)?.sandbox?.lines ?? []).filter((l) => l.includes('no key holds'))
        }
        expect(await reads('a')).toEqual([])
        expect(await reads('x.txt')).toEqual([expect.stringContaining('dist/types/x.txt')])
      },
      TIMEOUT,
    )

    it(
      'CONTROL: a file a narrower output glob matches is read unnoted',
      async () => {
        await producer(['dist/*.js'])
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: the ignored path declared in its outputs is read unnoted, its node_modules too',
      async () => {
        const { app } = await producer(['dist/**'])
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('b 1\n')
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          appConfig('node_modules/@x/b/node_modules/dep/index.js', 'src/**', ['^build']),
        )
        expectOk(await runTest(), fixture)
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('dep\n')
      },
      TIMEOUT,
    )

    // react-router: `tsc --noEmit` lists a dependency's `dist/` on its way
    // past it. A folder listed is a walk, not a read of what it holds.
    it(
      "CONTROL: a keyed linked package's ignored folder listed is not noted",
      async () => {
        const { app } = await producer([])
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          appConfig('src/index.js', 'src/**', ['^build']).replace(
            'cat < src/index.js',
            'ls node_modules/@x/b/dist >/dev/null && cat < src/index.js',
          ),
        )
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    // `tsc -b` with `read: ['../core']` built against core's undeclared,
    // ignored `lib/`: reached by a grant, not a link, it went unnoted.
    const granted = (dependsOn: string[]) =>
      appConfig('../x-b/dist/b.js', 'src/**', dependsOn).replace(
        "read: ['src/**']",
        "read: ['src/**', '../x-b']",
      )

    it(
      "a read through a grant of a keyed project's ignored file no task declares is noted",
      async () => {
        const { app } = await producer([])
        await rm(path.join(app, 'node_modules'), { recursive: true })
        await writeFile(path.join(app, 'vx.config.mjs'), granted(['^build']))
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines).toContain(
          `vx: the task read files no key holds that no task declares in its outputs: ` +
            `packages/x-b/dist/b.js. No hit lays them, so after a branch ` +
            `switch they can be another branch's. If @x/b#build writes them and this task's ` +
            `output depends on them, declare them in that task's outputs; if they are a cache, ` +
            `list them in this task's \`exec.sandbox.ignore.read\`, e.g. '../x-b/dist/**'.`,
        )
      },
      TIMEOUT,
    )

    // A generator writing into the root's `node_modules/.gen/` (a database
    // client), `outputs: { files: [] }`: no hit lays it, so after a branch
    // switch the folder held the other branch's client, and the dependant
    // cached what it built from it, unnoted: the folder is in no project.
    const rootGen = (workspaceFiles: string[]) => async () => {
      await writeFile(path.join(fixture.root, '.gitignore'), 'dist/\nnode_modules/\n')
      await addProject(fixture.root, '@x/b', {
        files: { 'src/index.js': 'client 1\n' },
        config: `export default { tasks: { build: { exec: { command: 'mkdir -p ../../node_modules/.gen/sub && cp src/index.js ../../node_modules/.gen/c.js && echo t > ../../node_modules/.gen/c.d.ts && echo s > ../../node_modules/.gen/sub/s.js', sandbox: { allow: { read: ['src/**'], write: ['../../node_modules/.gen/'] } } }, inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ${JSON.stringify(workspaceFiles)} }, cache: true } } }`,
      })
      const app = await addProject(fixture.root, '@x/app', {
        files: { 'src/index.js': '' },
        config: appConfig('../../node_modules/.gen/c.js', 'src/**', ['^build']).replace(
          "read: ['src/**']",
          "read: ['src/**', '../../node_modules/.gen']",
        ),
      })
      const r = await runTest()
      expectOk(r, fixture)
      expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('client 1\n')
      return testOutcome(r)?.sandbox?.lines ?? []
    }

    it(
      "a read of what a dependency's write grant left outside every project is noted",
      async () => {
        expect(await rootGen([])()).toContainEqual(
          expect.stringContaining(
            'the task read files no key holds that no task declares in its outputs: node_modules/.gen/c.js.',
          ),
        )
      },
      TIMEOUT,
    )

    // A glob claiming part of the folder keyed only what it matched: the
    // generator's `c.js` beside declared `*.d.ts`, or outside a declared
    // subfolder, was read unnoted, and after a branch switch the reader
    // cached what it built from the other branch's client.
    it.each([['node_modules/.gen/*.d.ts'], ['node_modules/.gen/sub/**']])(
      'a read of what a narrower output glob (%s) leaves out of that folder is noted',
      async (glob) => {
        expect(await rootGen([glob])()).toContainEqual(
          expect.stringContaining(
            'the task read files no key holds that no task declares in its outputs: node_modules/.gen/c.js.',
          ),
        )
      },
      TIMEOUT,
    )

    // `!` takes a file back from the folder the glob claimed: no hit lays it.
    it(
      'a read of what an output `!` entry takes back from that folder is noted',
      async () => {
        expect(await rootGen(['node_modules/.gen/**', '!node_modules/.gen/c.js'])()).toContainEqual(
          expect.stringContaining(
            'the task read files no key holds that no task declares in its outputs: node_modules/.gen/c.js.',
          ),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: a narrower output glob matching what it read is read unnoted',
      async () => {
        expect(await rootGen(['node_modules/.gen/*.js'])()).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: that folder declared in outputs.workspaceFiles is read unnoted',
      async () => {
        expect(await rootGen(['node_modules/.gen/**'])()).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    // Two tasks keeping a tool cache in one folder, each its own file: the
    // reader's own write grant there makes what it reads its own state.
    const sharedCache = (grant: string) => async () => {
      await writeFile(path.join(fixture.root, '.gitignore'), 'dist/\nnode_modules/\n')
      const cache = (name: string, read: string, write: string) =>
        `mkdir -p dist ../../node_modules/.cache/tool && cat ../../node_modules/.cache/tool/${read} 2>/dev/null; echo ${name} > ../../node_modules/.cache/tool/${name}; cp src/index.js dist/out.txt', sandbox: { allow: { read: ['src/**', '../../node_modules/.cache/tool/'], write: ['dist/', '${write}'] } } }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`
      await addProject(fixture.root, '@x/b', {
        files: { 'src/index.js': 'b\n' },
        config: `export default { tasks: { build: { exec: { command: '${cache('b', 'b', '../../node_modules/.cache/tool/')} } } }`,
      })
      await addProject(fixture.root, '@x/app', {
        files: { 'src/index.js': 'app\n' },
        config: `export default { tasks: { test: { dependsOn: ['^build'], exec: { command: '${cache('app', grant === '' ? 'app' : 'b', `../../node_modules/.cache/tool/${grant}`)} } } }`,
      })
      // The second run reads the file the first left.
      expectOk(await runTest(), fixture)
      await writeFile(path.join(fixture.root, 'packages/x-app/src/index.js'), 'app 2\n')
      const r = await runTest()
      expectOk(r, fixture)
      return testOutcome(r)?.sandbox?.lines ?? []
    }

    it(
      "a read of the reader's own file in a dependency's granted cache folder is not noted",
      async () => {
        expect(await sharedCache('')()).not.toContainEqual(expect.stringContaining('no key holds'))
      },
      TIMEOUT,
    )

    it(
      "CONTROL: a read of the dependency's file beside a narrower own grant is noted",
      async () => {
        expect(await sharedCache('app')()).toContainEqual(
          expect.stringContaining(
            'the task read files no key holds that no task declares in its outputs: node_modules/.cache/tool/b.',
          ),
        )
      },
      TIMEOUT,
    )

    // The generator writing into the reader's own project (`../app/gen/`,
    // git-ignored): the same, and no note, as the reader's own files.
    const intoReader =
      (ignore: string, inputs = "['src/**']") =>
      async () => {
        await writeFile(path.join(fixture.root, '.gitignore'), `dist/\nnode_modules/\n${ignore}`)
        await addProject(fixture.root, '@x/b', {
          files: { 'src/index.js': 'client 1\n' },
          config: `export default { tasks: { build: { exec: { command: 'mkdir -p ../x-app/gen && cp src/index.js ../x-app/gen/c.js', sandbox: { allow: { read: ['src/**'], write: ['../x-app/gen/'] } } }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true } } }`,
        })
        await addProject(fixture.root, '@x/app', {
          files: { 'src/index.js': '' },
          config: appConfig('gen/c.js', 'src/**', ['^build'])
            .replace("read: ['src/**']", "read: ['src/**', 'gen']")
            .replace("inputs: { files: ['src/**'] }", `inputs: { files: ${inputs} }`),
        })
        const r = await runTest()
        expectOk(r, fixture)
        return testOutcome(r)?.sandbox?.lines ?? []
      }

    it(
      "a read of what a dependency's write grant left in this project is noted",
      async () => {
        expect(await intoReader('gen/\n')()).toContainEqual(
          expect.stringContaining(
            'the task read files no key holds that no task declares in its outputs: packages/x-app/gen/c.js.',
          ),
        )
      },
      TIMEOUT,
    )

    // Git keeps no rule for it: untracked, it is no less another branch's.
    it(
      "a read of what a dependency's write grant left in a folder git keeps is noted",
      async () => {
        expect(await intoReader('')()).toContainEqual(
          expect.stringContaining(
            'no key holds that no task declares in its outputs: packages/x-app/gen/c.js.',
          ),
        )
      },
      TIMEOUT,
    )

    // `**/*.ts` heads at the project, yet keys no `gen/c.js`.
    it(
      'a folder under a narrower input glob is still noted',
      async () => {
        expect(await intoReader('', "['src/**', '**/*.ts']")()).toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: a folder this task keys is not noted',
      async () => {
        expect(await intoReader('gen/\n', "['src/**', 'gen/**']")()).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    // `**/*.js` heads at the project and keys `gen/c.js`: an input glob
    // that is not whole still keys what it matches.
    it(
      'CONTROL: a file this task keys by a narrower glob is not noted',
      async () => {
        expect(await intoReader('gen/\n', "['src/**', '**/*.js']")()).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    // Python's `__pycache__` beside a dependency's sources: a cache its
    // importers read, which no task should declare.
    it(
      'CONTROL: a read the task lists in ignore.read is not noted',
      async () => {
        const { app } = await producer([])
        await rm(path.join(app, 'node_modules'), { recursive: true })
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          granted(['^build']).replace(
            "write: ['dist/'] }",
            "write: ['dist/'] }, ignore: { read: ['../x-b/dist/**'] }",
          ),
        )
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'an ignore.read naming other paths leaves the note',
      async () => {
        const { app } = await producer([])
        await rm(path.join(app, 'node_modules'), { recursive: true })
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          granted(['^build']).replace(
            "write: ['dist/'] }",
            "write: ['dist/'] }, ignore: { read: ['../x-b/dist/**/__pycache__/**'] }",
          ),
        )
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines ?? []).toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: a project nested in the one a grant reaches is not its to declare',
      async () => {
        const { app } = await producer([])
        await rm(path.join(app, 'node_modules'), { recursive: true })
        const tools = path.join(fixture.root, 'packages/x-b/tools')
        await mkdir(path.join(tools, 'dist'), { recursive: true })
        await writeFile(path.join(tools, 'dist/t.js'), 't\n')
        await writeFile(path.join(tools, 'vx.config.mjs'), 'export default { tasks: {} }\n')
        await writeFile(
          path.join(app, 'vx.config.mjs'),
          granted(['^build']).replace('../x-b/dist/b.js', '../x-b/tools/dist/t.js'),
        )
        const r = await runTest()
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: a grant of a project no key folds notes nothing',
      async () => {
        const { app } = await producer([])
        await rm(path.join(app, 'node_modules'), { recursive: true })
        await mkdir(path.join(fixture.root, 'packages/x-b/dist'), { recursive: true })
        await writeFile(path.join(fixture.root, 'packages/x-b/dist/b.js'), 'b 0\n')
        await writeFile(path.join(app, 'vx.config.mjs'), granted([]))
        const r = await runTest()
        expectOk(r, fixture)
        expect(testOutcome(r)?.sandbox?.lines ?? []).not.toContainEqual(
          expect.stringContaining('no key holds'),
        )
      },
      TIMEOUT,
    )

    it(
      'CONTROL: the keyed linked package itself stays readable',
      async () => {
        await sibling()
        const app = await addProject(fixture.root, '@x/app', {
          files: { 'src/index.js': '' },
          config: appConfig('node_modules/@x/b/secret.txt', 'src/**', ['^source']),
        })
        await mkdir(path.join(app, 'node_modules', '@x'), { recursive: true })
        await symlink('../../../x-b', path.join(app, 'node_modules', '@x', 'b'))
        const r = await runTest()
        expectOk(r, fixture)
        expect(await readFile(path.join(app, 'dist', 'out.txt'), 'utf8')).toBe('secret 1\n')
      },
      TIMEOUT,
    )
  },
)

// A write grant in a package of a pnpm store punches the store's every
// folder: past the kernel's cap on one argument, SRT moves the mounts to a
// file bwrap reads through `--args`, and vx's own edits of the line (the
// links a punch hands over, the masks' read-only remount) looked for a
// line starting with bwrap and ran none. The top `node_modules` lost every
// package link (vitest's typecheck writes into its own `dist/`: `Cannot
// find module …/vitest.mjs`, no word from vx), and a write over the
// workspace's mask passed and vanished.
describe.skipIf(!available || process.platform !== 'linux')(
  'a sandbox whose mounts pass the line cap',
  () => {
    let fixture: Fixture

    beforeEach(async () => {
      fixture = await makeWorkspace({ '@x/app': [] })
      const store = path.join(fixture.root, 'node_modules', '.pnpm')
      const pkg = path.join(store, 'x@1.0.0', 'node_modules', 'x')
      await mkdir(path.join(pkg, 'dist'), { recursive: true })
      await writeFile(path.join(pkg, 'index.txt'), 'x 1\n')
      await symlink('.pnpm/x@1.0.0/node_modules/x', path.join(fixture.root, 'node_modules', 'x'))
      // Store folders past the cap on one argument (32 pages; 128 KiB on
      // x64), each ~300 bytes of mounts: a real pnpm store holds ~1,500.
      const page = Number(Bun.spawnSync(['getconf', 'PAGESIZE']).stdout.toString().trim()) || 4096
      const pad = 'p'.repeat(80)
      for (let i = 0; i < Math.ceil((page * 32 * 1.5) / 300); i++)
        await mkdir(path.join(store, `dep-${i}-${pad}@1.0.0`))
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    const runApp = async (command: string) => {
      await addProject(fixture.root, '@x/app', {
        files: { 'src/index.js': '' },
        config: `export default { tasks: { test: { exec: {
          command: ${JSON.stringify(command)},
          sandbox: { allow: { read: ['src/**'], write: ['../../node_modules/.pnpm/x@1.0.0/node_modules/x/dist/'] } },
        } } } }`,
      })
      const r = await run({
        cwd: fixture.root,
        tasks: ['@x/app#test'],
        log: collectingLogger(fixture),
      })
      return r.outcomes.find((o) => o.node.id === '@x/app#test')
    }

    it(
      'lays the package links the punch handed over',
      async () => {
        const o = await runApp(
          'cat ../../node_modules/x/index.txt && echo t > ../../node_modules/x/dist/t.txt',
        )
        expect([o?.status, o?.sandbox?.lines ?? []]).toEqual(['success', []])
        expect(
          await readFile(
            path.join(fixture.root, 'node_modules/.pnpm/x@1.0.0/node_modules/x/dist/t.txt'),
            'utf8',
          ),
        ).toBe('t\n')
      },
      TIMEOUT,
    )

    it(
      'keeps the masks read-only',
      async () => {
        const o = await runApp('echo t > ../../stray.txt')
        expect(o?.status).toBe('failed')
        // The shell writes its line in pieces, and each is logged as it comes.
        expect(fixture.log.join('').replace(/\s/g, '')).toContain('Read-onlyfilesystem')
      },
      TIMEOUT,
    )
  },
)
