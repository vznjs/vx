// A `test` granted `read: ['.']` read its project's `dist/`, which `build`
// declares, with no `dependsOn` path to `build`: run alone it raced the
// build, and once `build` had run it cached what it read under a key that
// holds none of it, so a source edit replayed the old bytes. It passed
// silently; it now warns and names the edge (M 2026-12-10).
import { mkdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available = await sandboxAvailable('sandbox no-edge output read test')

const NOTE =
  "vx: the task read another task's declared output: dist/o.txt (p#build's). If its output " +
  'depends on them, depend on p#build (`dependsOn`): that edge keys them, and `vx lock` ' +
  'refuses them in inputs without it.'

const MISSED =
  "vx: the task looked for another task's declared output before it was there: dist/o.txt " +
  "(p#build's). If it needs them, depend on p#build (`dependsOn`) so it runs first: that " +
  'edge keys them too.'

// Linux: macOS logs no granted read.
describe.skipIf(process.platform !== 'linux' || !available)(
  "a granted read of another task's output with no edge",
  () => {
    let fixture: Fixture
    beforeEach(async () => {
      fixture = await makeWorkspace()
    })
    afterEach(async () => {
      await rm(fixture.root, { recursive: true, force: true })
    })

    const lines = async (
      dependsOn: string,
      built = true,
      excludeDependencies?: 'all',
      read = '.',
    ) => {
      await addProject(fixture.root, 'p', {
        files: { 'src/a.txt': 'A\n' },
        config: `export default { tasks: {
          build: {
            exec: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              sandbox: { allow: { read: ['.'], write: ['dist/'] } },
            },
            inputs: { files: ['src/**'] },
            outputs: { files: ['dist/**'] },
          },
          test: {
            ${dependsOn}
            exec: {
              command: 'mkdir -p out && cat dist/o.txt > out/t.txt',
              sandbox: { allow: { read: ['src/', '${read}'], write: ['out/'] } },
            },
            inputs: { files: ['src/**'] },
            outputs: { files: ['out/**'] },
          },
        } }\n`,
      })
      if (built) {
        const b = await run({
          cwd: fixture.root,
          tasks: ['p#build'],
          log: collectingLogger(fixture),
        })
        expect(b.ok).toBe(true)
      }
      const r = await run({
        cwd: fixture.root,
        tasks: ['p#test'],
        log: collectingLogger(fixture),
        ...(excludeDependencies === undefined ? {} : { excludeDependencies }),
      })
      expect(r.ok).toBe(built)
      return r.outcomes.find((o) => o.node.id === 'p#test')?.sandbox?.lines ?? []
    }

    it(
      'warns and names the edge',
      async () => {
        expect(await lines('')).toContain(NOTE)
      },
      TIMEOUT,
    )

    // Whoever followed the advice made the app wait for a task it never needed.
    it(
      "in a folder two tasks fill, names the other task's file, not the dependency's",
      async () => {
        const at = path.join(fixture.root, '.vx/workspace.mjs')
        const bare = await Bun.file(at).text()
        await Bun.write(
          at,
          bare.replace(
            'export default {',
            'export default { run: { rules: { exclusiveOutputs: false } },',
          ),
        )
        const fill = (file: string, dependsOn: string) => `{
          dependsOn: ${dependsOn},
          exec: { command: 'mkdir -p dist; echo x > dist/${file}',
            sandbox: { allow: { read: ['src/'], write: ['dist/'] } } },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        }`
        await addProject(fixture.root, 'lib', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            build: ${fill('lib.js', '[]')}, types: ${fill('lib.d.ts', "['build']")},
          } }\n`,
        })
        await addProject(fixture.root, 'mid', {
          config: `export default { tasks: { build: { dependsOn: ['lib#build'],
            exec: { command: 'true' }, inputs: { files: [] }, outputs: { files: [] }, cache: true,
          } } }\n`,
        })
        const app = async (file: string, cached = true, on = 'lib#build') => {
          await addProject(fixture.root, 'app', {
            files: { 'src/a.txt': file },
            config: `export default { tasks: { build: {
              dependsOn: ['${on}'],
              exec: { command: 'mkdir -p out; cat ../lib/dist/${file} > out/o',
                sandbox: { allow: { read: ['src/', '../lib/dist/'], write: ['out/'] } } },
              inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true,
            } } }\n`,
          })
          const r = await run({
            cwd: fixture.root,
            tasks: ['app#build'],
            log: collectingLogger(fixture),
            ...(cached ? {} : { force: true }),
          })
          expect(r.ok).toBe(true)
          return r.outcomes.flatMap((o) => o.sandbox?.lines ?? []).join('\n')
        }
        const types = await run({
          cwd: fixture.root,
          tasks: ['lib#types'],
          log: collectingLogger(fixture),
        })
        expect(types.ok).toBe(true)
        expect(await app('lib.js')).not.toContain("another task's declared output")
        expect(await app('lib.d.ts')).toContain('declared output: ../lib/dist/lib.d.ts (lib#types')
        expect(await app('lib.js', true, 'mid#build')).not.toContain(
          "another task's declared output",
        )
        // The dependency ran in this run, not restored.
        expect(await app('lib.js', false)).not.toContain("another task's declared output")
      },
      TIMEOUT,
    )

    // Told to depend on the task that runs after it, which `vx lock` refuses.
    it(
      "names no file the task keeps itself in a folder it shares, and another's still",
      async () => {
        const task = (own: string, dependsOn: string, reads = '') => `{
          ${dependsOn}
          exec: {
            command: 'mkdir -p dist; cat dist/.rec-${own} ${reads} || true; date > dist/.rec-${own}',
            sandbox: { allow: { read: ['.'], write: ['dist/'] } },
          },
          inputs: { files: ['src/**'] },
          outputs: { files: ['dist/**'], clean: false },
        }`
        const at = path.join(fixture.root, '.vx/workspace.mjs')
        const bare = await Bun.file(at).text()
        const shared = bare.replace(
          'export default {',
          'export default { run: { rules: { exclusiveOutputs: false } },',
        )
        expect(shared).not.toBe(bare)
        await Bun.write(at, shared)
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n', 'dist/.rec-js': '0', 'dist/.rec-css': '0' },
          config: `export default { tasks: {
            js: ${task('js', '')},
            js2: ${task('js2', "dependsOn: ['js'],", 'dist/.rec-css')},
            // Not its output: what it changes there, css made.
            post: {
              exec: {
                command: 'mkdir -p out; cat dist/.rec-css > out/o; echo >> dist/.rec-css',
                sandbox: { allow: { read: ['.'], write: ['dist/', 'out/'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: ['out/**'] },
            },
            css: ${task('css', "dependsOn: ['js2'],")},
          } }\n`,
        })
        const told = async (id: string) => {
          const r = await run({
            cwd: fixture.root,
            tasks: [id],
            log: collectingLogger(fixture),
          })
          expect(r.ok).toBe(true)
          return r.outcomes.flatMap((o) => o.sandbox?.lines ?? []).join('\n')
        }
        const [js, js2] = [await told('p#js'), await told('p#js2')]
        expect(await told('p#post')).toContain("declared output: dist/.rec-css (p#css's). If")
        expect(js).not.toContain("another task's declared output")
        expect(js2).toContain("declared output: dist/.rec-css (p#css's). If")
      },
      TIMEOUT,
    )

    // Run before `build` had written it, the test failed `No such file`
    // and vx said nothing: the miss names the edge too.
    it(
      'names the edge when the output was not there yet',
      async () => {
        expect(await lines('', false)).toContain(MISSED)
      },
      TIMEOUT,
    )

    // A pattern that matched nothing yet left no grant to judge.
    it(
      'names it under a pattern too',
      async () => {
        expect(await lines('', false, undefined, 'dist/*.txt')).toContain(MISSED)
      },
      TIMEOUT,
    )

    // Both in one run, `build` writing while `test` looked: by the note the
    // file was there, and the miss read as a hidden file's.
    it(
      'names the edge when the output came during the task',
      async () => {
        await lines('', false)
        await rm(path.join(fixture.root, 'packages/p/dist'), { recursive: true, force: true })
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'sleep 0.5; mkdir -p dist && cat src/a.txt > dist/o.txt',
                sandbox: { allow: { read: ['.'], write: ['dist/'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: ['dist/**'] },
            },
            test: {
              exec: {
                command: 'cat dist/o.txt; s=$?; sleep 1.5; exit $s',
                sandbox: { allow: { read: ['.'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        const r = await run({
          cwd: fixture.root,
          tasks: ['p#build', 'p#test'],
          log: collectingLogger(fixture),
        })
        const t = r.outcomes.find((o) => o.node.id === 'p#test')
        expect([t?.status, t?.sandbox?.lines ?? []]).toEqual(['failed', [MISSED]])
      },
      TIMEOUT,
    )

    // A resolver guessing `server.ts`, `server.tsx` beside the `server.js`
    // the build then made hid that one among 165 guesses (solid).
    it(
      'names first what the build then made',
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'sleep 0.5; mkdir -p dist && cat src/a.txt > dist/o.txt',
                sandbox: { allow: { read: ['.'], write: ['dist/'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: ['dist/**'] },
            },
            test: {
              exec: {
                command: 'cat dist/a.txt dist/b.txt dist/c.txt dist/d.txt dist/o.txt; s=$?; sleep 1.5; exit $s',
                sandbox: { allow: { read: ['.'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        const r = await run({
          cwd: fixture.root,
          tasks: ['p#build', 'p#test'],
          log: collectingLogger(fixture),
        })
        const t = r.outcomes.find((o) => o.node.id === 'p#test')
        expect(t?.sandbox?.lines?.[0]).toStartWith(
          "vx: the task looked for another task's declared output before it was there: " +
            "dist/o.txt (p#build's), dist/a.txt (p#build's)",
        )
      },
      TIMEOUT,
    )

    // `tsc --noEmit` lists `dist/` on its way past it: react-router's
    // type checks were each told to depend on the build.
    it(
      'CONTROL: a folder listed is no read',
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
                sandbox: { allow: { read: ['.'], write: ['dist/'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: ['dist/**'] },
            },
            test: {
              exec: { command: 'ls dist >/dev/null', sandbox: { allow: { read: ['.'] } } },
              inputs: { files: ['src/**'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        const log = collectingLogger(fixture)
        expect((await run({ cwd: fixture.root, tasks: ['p#build'], log })).ok).toBe(true)
        const r = await run({ cwd: fixture.root, tasks: ['p#test'], log })
        const t = r.outcomes.find((o) => o.node.id === 'p#test')
        expect([t?.status, t?.sandbox?.lines ?? []]).toEqual(['success', []])
      },
      TIMEOUT,
    )

    // The same before `build` made the folder: on a fresh checkout the
    // type check ran first.
    it(
      'CONTROL: a folder looked for before it was there is no miss',
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
                sandbox: { allow: { read: ['.'], write: ['dist/'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: ['dist/**'] },
            },
            test: {
              exec: {
                command: 'ls dist 2>/dev/null; true',
                sandbox: { allow: { read: ['.'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        const r = await run({
          cwd: fixture.root,
          tasks: ['p#test'],
          log: collectingLogger(fixture),
        })
        const t = r.outcomes.find((o) => o.node.id === 'p#test')
        expect([t?.status, t?.sandbox?.lines ?? []]).toEqual(['success', []])
      },
      TIMEOUT,
    )

    // `tsc` writing declarations into the build's `dist/` stats
    // `dist/sessions` before it makes it: a write, with its own note
    // (react-router).
    it(
      'CONTROL: a path looked for to write there is no miss',
      async () => {
        await addProject(fixture.root, 'p', {
          files: { 'src/a.txt': 'A\n' },
          config: `export default { tasks: {
            build: {
              exec: {
                command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
                sandbox: { allow: { read: ['.'], write: ['dist/'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: ['dist/**'] },
            },
            test: {
              exec: {
                command: 'test -d dist/sub || mkdir dist/sub 2>/dev/null; true',
                sandbox: { allow: { read: ['.'] } },
              },
              inputs: { files: ['src/**'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        const log = collectingLogger(fixture)
        expect((await run({ cwd: fixture.root, tasks: ['p#build'], log })).ok).toBe(true)
        const r = await run({ cwd: fixture.root, tasks: ['p#test'], log })
        const t = r.outcomes.find((o) => o.node.id === 'p#test')
        // Failed by the refused write, which names the edge itself.
        const lines = t?.sandbox?.lines ?? []
        expect(t?.status).toBe('failed')
        expect(lines).toContainEqual(expect.stringContaining('wrote another task'))
        expect(lines).not.toContainEqual(expect.stringContaining('looked for'))
      },
      TIMEOUT,
    )

    // `inputs.tasks: []` keeps the order and cuts the key link: the test
    // read `dist/` its `build` made, and after a source edit a hit
    // replayed what it made from the old bytes.
    it(
      'warns when the edge is there but no key folds it',
      async () => {
        const note = async (
          tasks: string,
          {
            files = "['test/**']",
            cache = true,
            through = false,
            group = false,
            exclude = false,
          } = {},
        ) => {
          await addProject(fixture.root, 'p', {
            files: { 'src/a.txt': 'A\n', 'test/t.txt': 'T\n' },
            config: `export default { tasks: {
              build: {
                exec: {
                  command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
                  sandbox: { allow: { read: ['.'], write: ['dist/'] } },
                },
                inputs: { files: ['src/**'] },
                outputs: { files: ['dist/**'] },
              },
              g: { dependsOn: ['build'] },
              mid: {
                dependsOn: ['build'],
                exec: { command: 'true' },
                inputs: { files: ['test/**'], tasks: [] },
                outputs: { files: [] },
              },
              test: {
                dependsOn: ['${through ? 'mid' : group ? 'g' : 'build'}'],
                exec: { command: 'cat dist/o.txt', sandbox: { allow: { read: ['.'] } } },
                inputs: { files: ${files}, tasks: ${tasks} },
                outputs: { files: [] },
                cache: ${cache},
              },
            } }\n`,
          })
          const r = await run({
            cwd: fixture.root,
            tasks: exclude ? ['p#test', 'p#build'] : ['p#test'],
            log: collectingLogger(fixture),
            ...(exclude ? { excludeDependencies: ['mid'], cacheFlags: { force: true } } : {}),
          })
          return r.outcomes.find((o) => o.node.id === 'p#test')?.sandbox?.lines ?? []
        }
        expect(await note('[]')).toContain(
          'vx: the task read the declared output of a task it depends on, which its key folds ' +
            "none of: dist/o.txt (p#build's). If its output depends on them, count p#build in " +
            '`inputs.tasks`: its key then moves with theirs.',
        )
        expect((await note("['build']")).join('\n')).not.toContain('declared output')
        // Its bytes in the key instead, as the docs say for `[]`.
        expect((await note('[]', { files: "['test/**', 'dist/**']" })).join('\n')).not.toContain(
          'declared output',
        )
        // No key, no hit to replay.
        expect((await note('[]', { cache: false })).join('\n')).not.toContain('declared output')
        // Its own list cut mid, and mid's cut build: counting mid keys
        // none of build, so the edge to build comes first.
        expect((await note('[]', { through: true })).join('\n')).toContain(
          "none of: dist/o.txt (p#build's). If its output depends on them, depend on p#build",
        )
        // A group between passes its members through: it is the one to count.
        expect(await note('[]', { group: true })).toContain(
          'vx: the task read the declared output of a task it depends on, which its key folds ' +
            "none of: dist/o.txt (p#build's). If its output depends on them, count p#g in " +
            '`inputs.tasks`: its key then moves with theirs.',
        )
        // Cut by the task between: `tasks: ['build']` here is refused, as
        // `dependsOn` names no `build`.
        expect(await note("['mid']", { through: true })).toContain(
          'vx: the task read the declared output of a task it depends on, which its key folds ' +
            "none of: dist/o.txt (p#build's). If its output depends on them, depend on p#build " +
            '(`dependsOn`), as a task between leaves it out of its key: its key then moves with theirs.',
        )
        // `--exclude-dependencies=mid` with build still run: the note is a
        // full run's, though mid's dropped edge left test ordered on build.
        for (const tasks of ["['mid']", '[]'])
          expect((await note(tasks, { through: true, exclude: true })).join('\n')).toContain(
            "none of: dist/o.txt (p#build's). If its output depends on them, depend on p#build",
          )
      },
      TIMEOUT,
    )

    // A read from another project is spelled from the cwd in the trace
    // (`q/../p/dist/o.txt`), or through a link (`node_modules/p`): judged
    // by that spelling, it lay under no output and went unnamed.
    it.each(['../p/dist/o.txt', 'node_modules/p/dist/o.txt'])(
      "names another project's output read as %s",
      async (spelled) => {
        const dir = await addProject(fixture.root, 'q', {
          files: { 't.txt': 'T\n' },
          config: `export default { tasks: {
            test: {
              exec: { command: 'cat ${spelled}', sandbox: { allow: { read: ['.', '../p/dist/'] } } },
              inputs: { files: ['t.txt'] },
              outputs: { files: [] },
            },
          } }\n`,
        })
        await mkdir(path.join(dir, 'node_modules'))
        await symlink('../../p', path.join(dir, 'node_modules', 'p'))
        const q = async () => {
          const r = await run({
            cwd: fixture.root,
            tasks: ['q#test'],
            log: collectingLogger(fixture),
          })
          return r.outcomes.find((o) => o.node.id === 'q#test')?.sandbox?.lines ?? []
        }
        await lines('', false)
        expect(await q()).toContain(MISSED.replace('dist/o.txt', '../p/dist/o.txt'))
        await lines('')
        expect(await q()).toContain(NOTE.replace('dist/o.txt', '../p/dist/o.txt'))
      },
      TIMEOUT,
    )

    it(
      'CONTROL: with the edge, says nothing',
      async () => {
        expect((await lines("dependsOn: ['build'],")).join('\n')).not.toContain('declared output')
        // `--exclude-dependencies` drops the edge from the schedule, not the
        // config: told to add it, a user finds it there already.
        expect((await lines("dependsOn: ['build'],", true, 'all')).join('\n')).not.toContain(
          'declared output',
        )
      },
      TIMEOUT,
    )
  },
)
