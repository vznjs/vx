// A sandboxed task reads the declared outputs of the tasks its key folds
// (its `dependsOn`), in any project: a `tools` project builds Node once and
// every other project runs it. Safe because the key already moves with
// them: a dependency's key folds the files that made its outputs. The
// dependency's sources, and the outputs of a task it does not depend on,
// stay behind the project wall.
import { realpathSync, statSync } from 'node:fs'
import { mkdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { taskShell } from '../src/util/index.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import {
  TIMEOUT,
  type Fixture,
  collectingLogger,
  makeWorkspace,
} from './helpers/sandbox-fixture.js'

const available = await sandboxAvailable('sandbox dependency outputs test')

// Builtins only, so a hermetic run needs no granted program.
const PEEK = [
  'read t 2>/dev/null < ../tools/out/bin/tool.txt && echo "$t" || echo NOOUT',
  'read s 2>/dev/null < ../tools/src/s.txt && echo "$s" || echo NOSRC',
  'read r 2>/dev/null < ../tools/root.txt && echo "$r" || echo NOROOT',
].join('; ')

describe.skipIf(!available)('a sandboxed task reads the outputs it depends on', () => {
  let fixture: Fixture

  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  const peek = async (
    use: string,
    sandbox = `{ allow: { read: ['.'] } }`,
    cache = 'cache: true,',
  ): Promise<string[]> => {
    await addProject(fixture.root, 'tools', {
      files: { 'src/s.txt': 'SRC\n' },
      config: `
        export default {
          tasks: {
            node: {
              exec: { command: 'mkdir -p out/bin && echo OUT > out/bin/tool.txt && echo ROOT > root.txt' },
              inputs: { files: ['src/**'] },
              outputs: { files: ['out/**', '*.txt'] },
              ${cache}
            },
          },
        }
      `,
    })
    await addProject(fixture.root, 'app', {
      files: { 'src/a.txt': 'A\n' },
      config: `
        export default {
          tasks: {
            use: {
              exec: { command: ${JSON.stringify(PEEK)}, sandbox: ${sandbox} },
              ${use}
            },
          },
        }
      `,
    })
    const r = await run({
      cwd: fixture.root,
      tasks: ['node', 'use'],
      log: collectingLogger(fixture),
    })
    if (!r.ok) throw new Error(`run failed:\n${fixture.log.join('\n')}`)
    return fixture.log
      .flatMap((l) => l.split('\n'))
      .map((l) => l.trim())
      .filter((l) => /^(OUT|NOOUT|SRC|NOSRC|ROOT|NOROOT)$/.test(l))
  }

  it(
    'CONTROL: without the edge, another project’s outputs are hidden',
    async () => {
      expect(await peek('')).toEqual(['NOOUT', 'NOSRC', 'NOROOT'])
    },
    TIMEOUT,
  )

  it(
    'with the edge, its outputs are readable and its sources are not',
    async () => {
      expect(await peek(`dependsOn: ['tools#node'],`)).toEqual(['OUT', 'NOSRC', 'ROOT'])
    },
    TIMEOUT,
  )

  it(
    'an uncached dependency’s outputs are readable too',
    async () => {
      expect(await peek(`dependsOn: ['tools#node'],`, undefined, '')).toEqual([
        'OUT',
        'NOSRC',
        'ROOT',
      ])
    },
    TIMEOUT,
  )

  it(
    'a hermetic task reads them too',
    async () => {
      expect(
        await peek(`dependsOn: ['tools#node'],`, `{ hermetic: true, allow: { read: ['.'] } }`),
      ).toEqual(['OUT', 'NOSRC', 'ROOT'])
    },
    TIMEOUT,
  )

  // `tsc -b` touches an up-to-date dependency's buildinfo when its sources
  // are newer than it (a branch switched and back, the dependency a hit),
  // and swallows the refusal; judged a write, the dependant failed every
  // run until `--force` (tsref repro1, 2026-11-12). The bind is read-only:
  // the touch lands nothing, and the dependency's file keeps its time.
  // `touch` without `-c` opens the file for writing first, and so does
  // uutils' (Ubuntu 26.04) with it: that refused open is the touch too.
  // Linux only: seatbelt logs a refused utimes as `file-write*`, as it logs
  // a refused write, so macOS cannot tell the touch from a write.
  it.skipIf(process.platform !== 'linux')(
    'a refused timestamp change on a dependency’s output is no violation and moves nothing',
    async () => {
      await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `export default { tasks: { node: {
          exec: { command: 'mkdir -p out/bin && echo OUT > out/bin/tool.txt && echo ROOT > root.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/**', '*.txt'] }, cache: true,
        } } }`,
      })
      const rel = '../tools/out/bin/tool.txt'
      const touch = `touch -c ${rel} 2>/dev/null; touch ${rel} 2>/dev/null; ${PEEK}`
      await addProject(fixture.root, 'app', {
        files: { 'src/a.txt': 'A\n' },
        config: `export default { tasks: { use: {
          exec: { command: ${JSON.stringify(touch)}, sandbox: { allow: { read: ['.'] } } },
          dependsOn: ['tools#node'],
        } } }`,
      })
      const log = collectingLogger(fixture)
      expect((await run({ cwd: fixture.root, tasks: ['node'], log })).ok).toBe(true)
      const tool = path.join(fixture.root, 'packages', 'tools', 'out', 'bin', 'tool.txt')
      const before = statSync(tool).mtimeMs
      fixture.log.length = 0
      const r = await run({ cwd: fixture.root, tasks: ['use'], log })
      const refused = r.outcomes.flatMap((o) => o.sandbox?.lines ?? [])
      expect({
        ok: r.ok,
        hinted: fixture.log.join('\n').includes('no grant covers'),
        ...(r.ok ? {} : { refused, log: fixture.log }),
      }).toEqual({ ok: true, hinted: false })
      expect(statSync(tool).mtimeMs).toBe(before)
    },
    TIMEOUT,
  )

  // tsc 7 (a Go binary) rebuilding a dependency it found out of date
  // opens its buildinfo with O_TRUNC, is refused, and sets the file's
  // time: read as a touch, the failed dependant named nothing (tsref,
  // 2026-12-10). A touch never truncates; a truncating open is a write.
  it.skipIf(process.platform !== 'linux')(
    'a refused truncating write before a timestamp change is named',
    async () => {
      await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `export default { tasks: { node: {
          exec: { command: 'echo OUT > tool.info' },
          inputs: { files: ['src/**'] }, outputs: { files: ['tool.info'] }, cache: true,
        } } }`,
      })
      const rel = '../tools/tool.info'
      const write = `true 2>/dev/null > ${rel}; touch -c ${rel} 2>/dev/null; exit 1`
      await addProject(fixture.root, 'app', {
        files: { 'src/a.txt': 'A\n' },
        config: `export default { tasks: { use: {
          exec: { command: ${JSON.stringify(write)}, sandbox: { allow: { read: ['.'] } } },
          dependsOn: ['tools#node'],
        } } }`,
      })
      const r = await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
      const lines = r.outcomes.find((o) => o.node.id === 'app#use')?.sandbox?.lines ?? []
      expect(lines.filter((l) => l.includes('declared outputs'))).toEqual([
        "vx: the task tried to write in a dependency's declared outputs (../tools/tool.info), " +
          "which the dependency's task writes; a write grant there is not the fix. If this task " +
          'rebuilds them, keep it from rebuilding them: a dependency file hidden from it can ' +
          'make them look stale. Under --exclude-dependencies, run it with its dependencies.',
      ])
    },
    TIMEOUT,
  )

  // `out -> real` under `out/**`: the walk met the link and bound nothing
  // (a link is a leaf), and the link itself lay in the walled project, so
  // the dependant met ENOENT at the outputs it depends on. Linux only:
  // seatbelt still refuses the lookup through the link in the walled
  // project (CI's Mac read NOOUT), which no mount can lay.
  it.skipIf(process.platform !== 'linux')(
    'outputs declared through a linked directory are readable',
    async () => {
      await mkdir(path.join(fixture.root, 'packages', 'tools', 'real'), { recursive: true })
      await symlink('real', path.join(fixture.root, 'packages', 'tools', 'out'))
      expect(await peek(`dependsOn: ['tools#node'],`)).toEqual(['OUT', 'NOSRC', 'ROOT'])
    },
    TIMEOUT,
  )

  // Bound file by file (a file beside them is no output), the link above
  // them is laid on its own: SRT bound only `real/bin/tool.txt`.
  it.skipIf(process.platform !== 'linux')(
    'outputs bound one by one through a linked directory are readable',
    async () => {
      const tools = path.join(fixture.root, 'packages', 'tools')
      await mkdir(path.join(tools, 'real'), { recursive: true })
      await symlink('real', path.join(tools, 'out'))
      await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `export default { tasks: { node: {
          exec: { command: 'mkdir -p out/bin && echo OUT > out/bin/tool.txt && echo N > out/bin/n.md' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/**/*.txt'] }, cache: true,
        } } }`,
      })
      const read = 'read t < ../tools/out/bin/tool.txt && echo "$t"'
      await addProject(fixture.root, 'app', {
        files: { 'src/a.txt': 'A\n' },
        config: `export default { tasks: { use: {
          exec: { command: ${JSON.stringify(read)}, sandbox: { allow: { read: ['.'] } } },
          dependsOn: ['tools#node'],
        } } }`,
      })
      const r = await run({
        cwd: fixture.root,
        tasks: ['node', 'use'],
        log: collectingLogger(fixture),
      })
      const said = fixture.log.flatMap((l) => l.split('\n')).map((l) => l.trim())
      expect({ ok: r.ok, out: said.includes('OUT') }).toEqual({ ok: true, out: true })
    },
    TIMEOUT,
  )

  it(
    'an edge the key does not fold grants nothing',
    async () => {
      expect(
        await peek(`dependsOn: ['tools#node'], inputs: { files: ['src/**'], tasks: [] },`),
      ).toEqual(['NOOUT', 'NOSRC', 'NOROOT'])
    },
    TIMEOUT,
  )
})

// Only the files the dependency's globs take are its outputs: a file
// beside them under the same head (one the dependency left, or one a `!`
// entry takes back) is no output, no key answers for it, and an edit to it
// replayed the old result as a hit. It stays hidden, and reaching for it is
// reported.
describe.skipIf(!available)('a dependency’s non-output files stay hidden', () => {
  let fixture: Fixture

  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  const READ = [
    'read o 2>/dev/null < ../tools/gen/out.js && echo "$o" || echo NOOUT',
    'read s 2>/dev/null < ../tools/gen/sub/s.js && echo "$s" || echo NOSUB',
    'read n 2>/dev/null < ../tools/gen/notes.txt && echo "$n" || echo NONOTE',
  ].join('; ')

  const peek = async (outputs: string[]) => {
    const tools = await addProject(fixture.root, 'tools', {
      files: { 'src/s.txt': 'SRC\n' },
      config: `
        export default {
          tasks: {
            gen: {
              exec: { command: 'mkdir -p gen/sub && echo OUT > gen/out.js && echo SUB > gen/sub/s.js && echo NOTE > gen/notes.txt' },
              inputs: { files: ['src/**'] },
              outputs: { files: ${JSON.stringify(outputs)} },
              cache: true,
            },
          },
        }
      `,
    })
    await addProject(fixture.root, 'app', {
      files: { 'src/a.txt': 'A\n' },
      config: `
        export default {
          tasks: {
            use: {
              exec: { command: ${JSON.stringify(READ)}, sandbox: { allow: { read: ['.'] } } },
              dependsOn: ['tools#gen'],
              inputs: { files: ['src/**'] },
              outputs: { files: [] },
              cache: true,
            },
          },
        }
      `,
    })
    const r = await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
    const seen = fixture.log
      .flatMap((l) => l.split('\n'))
      .map((l) => l.trim())
      .filter((l) => /^(OUT|NOOUT|SUB|NOSUB|NOTE|NONOTE)$/.test(l))
    const use = r.outcomes.find((o) => o.node.id === 'app#use')
    return { seen, use, notes: path.join(realpathSync(tools), 'gen', 'notes.txt') }
  }

  for (const outputs of [['gen/**/*.js'], ['gen/**', '!gen/notes.txt']]) {
    it(
      `${JSON.stringify(outputs)}: the outputs are readable, gen/notes.txt is not`,
      async () => {
        const { seen, use, notes } = await peek(outputs)
        expect(seen).toEqual(['OUT', 'SUB', 'NONOTE'])
        // The refused read is what keeps the hit honest: the task saw no
        // notes.txt, so its result does not depend on it. Reporting it is
        // strace's on Linux; macOS's log stream dropped the record once on
        // CI (#5124), so there the run may pass on what it could read.
        if (process.platform === 'linux') expect(use?.status).toBe('failed')
        if (process.platform === 'linux')
          expect(use?.sandbox?.lines).toEqual([
            `openat(../tools/gen/notes.txt) = -1 ENOENT  [${notes}]`,
          ])
      },
      TIMEOUT,
    )
  }
})

// cJSON's `build/libcjson.so.1` -> `libcjson.so.1.7.19`: a link among a
// dependency's outputs was bound only inside a directory bound whole, so
// beside a non-output file it was hidden, and its tests' loader met ENOENT.
// A link to an output file of the same task is granted; one to anything
// else stays hidden (bound, it would grant its target). Readable checked
// on Linux only: CI's Macs differed on the lookup through the link (NOA on
// one, AREAL on another).
describe.skipIf(!available)('a link among a dependency’s outputs', () => {
  let fixture: Fixture
  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  it(
    'to an output file is readable; to a non-output stays hidden',
    async () => {
      const tools = await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p lib && echo REAL > lib/libx.so.1.2 && ln -s libx.so.1.2 lib/libx.so.1 && ln -s libx.so.1 lib/libx.so && ln -s ../src/s.txt lib/libleak.so && echo LOG > lib/build.log' },
                inputs: { files: ['src/**'] },
                outputs: { files: ['lib/libx.so*', 'lib/libleak.so'] },
                cache: true,
              },
            },
          }
        `,
      })
      const READ = [
        'read a 2>/dev/null < ../tools/lib/libx.so && echo "A$a" || echo NOA',
        'read b 2>/dev/null < ../tools/lib/libx.so.1 && echo "B$b" || echo NOB',
        'read c 2>/dev/null < ../tools/lib/libleak.so && echo "C$c" || echo NOC',
      ].join('; ')
      await addProject(fixture.root, 'app', {
        config: `
          export default {
            tasks: {
              use: {
                exec: { command: ${JSON.stringify(READ)}, sandbox: { allow: { read: ['.'] } } },
                dependsOn: ['tools#gen'],
              },
            },
          }
        `,
      })
      const want = process.platform === 'linux' ? ['AREAL', 'BREAL', 'NOC'] : ['NOC']
      const seen = async () => {
        fixture.log.length = 0
        await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
        return fixture.log
          .flatMap((l) => l.split('\n'))
          .map((l) => l.trim())
          .filter((l) =>
            (process.platform === 'linux'
              ? /^(AREAL|NOA|BREAL|NOB|CSRC|NOC)$/
              : /^(CSRC|NOC)$/
            ).test(l),
          )
      }
      expect(await seen()).toEqual(want)
      // Restored from the cache, the links read the same.
      await rm(path.join(tools, 'lib'), { recursive: true })
      expect(await seen()).toEqual(want)
    },
    TIMEOUT,
  )

  it(
    'through a folder link to a source stays hidden',
    async () => {
      await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p lib && ln -s ../src lib/sub && ln -s sub/s.txt lib/libsub.so && echo LOG > lib/build.log' },
                inputs: { files: [] },
                outputs: { files: ['lib/**', '!lib/build.log'] },
              },
            },
          }
        `,
      })
      await addProject(fixture.root, 'app', {
        config: `
          export default {
            tasks: {
              use: {
                exec: { command: 'read c 2>/dev/null < ../tools/lib/libsub.so && echo "C$c" || echo NOC; read d 2>/dev/null < ../tools/src/s.txt && echo "D$d" || echo NOD', sandbox: { allow: { read: ['.'] } } },
                dependsOn: ['tools#gen'],
              },
            },
          }
        `,
      })
      await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
      const lines = fixture.log.flatMap((l) => l.split('\n')).map((l) => l.trim())
      expect(lines.filter((l) => /^(CSRC|NOC|DSRC|NOD)$/.test(l))).toEqual(['NOC', 'NOD'])
    },
    TIMEOUT,
  )

  it.skipIf(process.platform !== 'linux')(
    'under a glob head linked to a folder of the project',
    async () => {
      await addProject(fixture.root, 'tools', {
        config: `
          export default {
            tasks: {
              gen: {
                exec: { command: 'mkdir -p real && ln -sfn real out && echo REAL > real/libx.so.1.2 && ln -s libx.so.1.2 real/libx.so.1 && echo LOG > real/build.log' },
                inputs: { files: [] },
                outputs: { files: ['out/**', '!out/build.log'] },
              },
            },
          }
        `,
      })
      await addProject(fixture.root, 'app', {
        config: `
          export default {
            tasks: {
              use: {
                exec: { command: 'cat ../tools/out/libx.so.1', sandbox: { allow: { read: ['.'] } } },
                dependsOn: ['tools#gen'],
              },
            },
          }
        `,
      })
      const r = await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
      expect([r.ok, fixture.log.join('\n')]).toEqual([true, expect.stringContaining('REAL')])
    },
    TIMEOUT,
  )
})

describe.skipIf(!available)('a hermetic task runs a program its dependency built', () => {
  let fixture: Fixture

  beforeEach(async () => {
    fixture = await makeWorkspace()
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  // The task shell is the one interpreter a hermetic task reads unnamed;
  // macOS's `/bin/sh` is a stub that is not it.
  const SHELL = taskShell()

  it(
    'by its path in the dependency’s outputs',
    async () => {
      await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `
          export default {
            tasks: {
              node: {
                exec: { command: ${JSON.stringify(
                  `mkdir -p out/bin && printf '#!${SHELL}\\necho TOOLRAN\\n' > out/bin/hello && chmod +x out/bin/hello`,
                )} },
                inputs: { files: ['src/**'] },
                outputs: { files: ['out/**'] },
                cache: true,
              },
            },
          }
        `,
      })
      await addProject(fixture.root, 'app', {
        files: { 'src/a.txt': 'A\n' },
        config: `
          export default {
            tasks: {
              use: {
                exec: { command: '../tools/out/bin/hello', sandbox: { hermetic: true, allow: { read: ['.'] } } },
                dependsOn: ['tools#node'],
              },
            },
          }
        `,
      })
      const r = await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
      if (!r.ok) throw new Error(`run failed:\n${fixture.log.join('\n')}`)
      expect(fixture.log.join('\n')).toContain('TOOLRAN')
    },
    TIMEOUT,
  )

  it(
    'a write into them is the dependency’s work: no grant to write there is suggested',
    async () => {
      // `tsc -b` under --exclude-dependencies rebuilt the upstream project,
      // and the hints suggested `write: ['../tools/out/bin/tool.txt']` and
      // `['../']` for a refused write of its headless `*.txt` output.
      await addProject(fixture.root, 'tools', {
        files: { 'src/s.txt': 'SRC\n' },
        config: `
          export default {
            tasks: {
              node: {
                exec: { command: 'mkdir -p out/bin && echo OUT > out/bin/tool.txt && echo ROOT > root.txt' },
                inputs: { files: ['src/**'] },
                outputs: { files: ['out/**', '*.txt'] },
                cache: true,
              },
            },
          }
        `,
      })
      await addProject(fixture.root, 'app', {
        files: { 'src/a.txt': 'A\n' },
        config: `
          export default {
            tasks: {
              use: {
                exec: {
                  command: 'echo X > ../tools/out/bin/tool.txt; echo X > ../tools/root.txt',
                  sandbox: { allow: { read: ['.'] } },
                },
                dependsOn: ['tools#node'],
              },
            },
          }
        `,
      })
      const r = await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
      const use = r.outcomes.find((o) => o.node.id === 'app#use')!
      expect(use.status).toBe('failed')
      expect(use.sandbox?.fix?.write).toBeUndefined()
      const lines = use.sandbox?.lines ?? []
      expect(lines.filter((l) => l.includes('outside the project'))).toEqual([])
      // In another project: no `!` entry and grant to offer.
      expect(lines.filter((l) => l.includes("this task's own files"))).toEqual([])
      const named = lines
        .filter((l) => l.includes("a dependency's declared outputs"))
        .map((l) => ['../tools/out/bin/tool.txt', '../tools/root.txt'].every((p) => l.includes(p)))
      // Seatbelt logs a short task's refusals only now and then (CI: one of
      // two, or none), and the hint names what was logged: on macOS the
      // check is that no write grant is offered, above.
      if (process.platform === 'linux')
        expect(named.join() === 'true' ? named : { named, lines, log: fixture.log }).toEqual([true])
    },
    TIMEOUT,
  )

  // `ctest` writes `build/Testing/` beside CMake's `build/**`: its own
  // files, under the build task's glob. Told only to run its dependencies,
  // which it did, it had no way on; a `!` entry there and a grant here is.
  it(
    'a new file of its own under their glob is named a way out',
    async () => {
      const build = (outputs: string, write: string) =>
        addProject(fixture.root, 'tools', {
          config: `
          export default {
            tasks: {
              build: {
                exec: { command: 'mkdir -p build && echo B > build/bin.txt' },
                inputs: { files: [] },
                outputs: { files: ${outputs} },
                cache: true,
              },
              test: {
                exec: {
                  command: 'mkdir -p build/Testing && echo LOG > build/Testing/last.log',
                  sandbox: { allow: { read: ['.'], write: ${write} } },
                },
                dependsOn: ['build'],
              },
            },
          }
        `,
        })
      await build(`['build/**']`, '[]')
      let r = await run({ cwd: fixture.root, tasks: ['test'], log: collectingLogger(fixture) })
      let t = r.outcomes.find((o) => o.node.id === 'tools#test')!
      expect(t.status).toBe('failed')
      if (process.platform === 'linux')
        expect(
          (t.sandbox?.lines ?? []).find((l) => l.includes("a dependency's declared outputs")),
        ).toContain(
          "If they are this task's own files, have the command write elsewhere, or take them out " +
            "of the dependency's outputs (a `!` entry in its `outputs.files`) and grant them to " +
            'this task.',
        )
      await build(`['build/**', '!build/Testing/**']`, `['build/Testing/']`)
      r = await run({ cwd: fixture.root, tasks: ['test'], log: collectingLogger(fixture) })
      t = r.outcomes.find((o) => o.node.id === 'tools#test')!
      expect(t.status).toBe('success')
    },
    TIMEOUT,
  )

  // On macOS each file is a rule, and thousands are refused by name.
  it.skipIf(process.platform !== 'linux')(
    'thousands of files with a link among them, beside excluded ones, are all there',
    async () => {
      await addProject(fixture.root, 'lib', {
        config: `export default { tasks: { build: {
          exec: { command: 'mkdir -p dist && cd dist && for i in $(seq 3200); do echo $i > m$i.js; done && ln -s m7.js latest.js && echo m > a.map' },
          inputs: { files: [] }, outputs: { files: ['dist/**', '!dist/**/*.map'] }, cache: true } } }`,
      })
      await addProject(fixture.root, 'app', {
        config: `export default { tasks: { use: {
          exec: { command: 'cat ../lib/dist/latest.js && cat ../lib/dist/*.js | wc -l', sandbox: { allow: { read: ['.'] } } },
          dependsOn: ['lib#build'] } } }`,
      })
      const r = await run({ cwd: fixture.root, tasks: ['use'], log: collectingLogger(fixture) })
      expect({ ok: r.ok, log: fixture.log.join('') }).toMatchObject({ ok: true })
      expect(fixture.log.join('\n').split(/\s+/)).toEqual(expect.arrayContaining(['7', '3201']))
    },
    TIMEOUT,
  )
})
