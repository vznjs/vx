// Cases drawn from the hardening finds of 13–21 November 2026: each guards
// a behaviour a bug once broke, written so any task runner can be held to it.
import { defineCase, MEET, type TaskSpec, type WorkspaceSpec } from '../src/spec.ts'
import { CONCAT } from './shapes.ts'

const LIB_A = 'packages/lib/src/a.txt'
const APP_OUT = 'packages/app/dist/o.txt'
const LIB_OUT = 'packages/lib/dist/out.txt'
const TOP_OUT = 'packages/top/dist/o.txt'

/** Waits up to 20 s for a mark in the shared directory: a tool that runs one task at a time still ends. */
const waitFor = (mark: string) =>
  `i=0; while [ ! -e ../../${MEET}/${mark} ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done`

/**
 * lib builds its source into `dist`; app, after it, reads lib's `read` (its
 * source, as a bundler does, or its built output) once `editor` has
 * rewritten lib's `edit` mid-run, as a sibling task or an editor does while
 * a dependant builds.
 */
const editedUnderDependant = (read = 'src/a.txt', edit = read): WorkspaceSpec => ({
  projects: {
    lib: {
      tasks: { build: { command: CONCAT, inputs: ['src/**'], outputs: ['dist/**'] } },
      files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
    },
    app: {
      deps: ['lib'],
      tasks: {
        build: {
          command: `mkdir -p ../../${MEET} dist && touch ../../${MEET}/started && ${waitFor('edited')} && cat ../lib/${read} > dist/o.txt`,
          dependsOn: ['^build'],
          inputs: ['src/**'],
          outputs: ['dist/**'],
        },
      },
      files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
    },
    editor: {
      tasks: {
        build: {
          command: `mkdir -p ../../${MEET} && ${waitFor('started')} && printf 'B\\n' > ../lib/${edit} && touch ../../${MEET}/edited`,
          cache: false,
        },
      },
    },
  },
})

const lateWriter = (): TaskSpec => ({
  command:
    'mkdir -p dist && cat src/*.txt > dist/out.txt && (sleep 0.05; echo late > dist/late.txt) >/dev/null 2>&1 &',
  inputs: ['src/**'],
  outputs: ['dist/**'],
})

export default [
  defineCase({
    id: 'inputs/generated-file-excluded-by-a-wildcard-runs',
    category: 'inputs',
    kind: 'correctness',
    title: 'A build that leaves generated files out of its inputs with a wildcard runs and replays',
    why: 'A code generator writes src/routes.gen.txt, and the build after it keys on the sources without the generated ones, `!src/**/*.gen.txt`, the usual spelling. A tool that reads the pair as a conflict refuses a correct config, and nothing runs.',
    from: ['hardening-findings'],
    workspace: {
      projects: {
        app: {
          tasks: {
            gen: {
              command: 'tr a-z A-Z < schema/s.txt > src/routes.gen.txt',
              inputs: ['schema/**'],
              outputs: ['src/routes.gen.txt'],
            },
            build: {
              command: 'mkdir -p dist && cat src/a.txt src/routes.gen.txt > dist/o.txt',
              dependsOn: ['gen'],
              inputs: ['src/**', '!src/**/*.gen.txt'],
              outputs: ['dist/**'],
            },
          },
          files: { 'schema/s.txt': 'one\n', 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'a\nONE\n' } } },
      { write: { 'packages/app/dist': null } },
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'a\nONE\n' } } },
    ],
  }),

  defineCase({
    id: 'cache/dependency-input-edited-mid-run-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title:
      'A dependency’s source edited while its dependant builds is not replayed once the edit is undone',
    why: 'A bundler reads a workspace package’s source while it builds, and an editor or a sibling task can change that source mid-build. The dependant then holds bytes from the edited source, yet the run worked out its key from the source as it was. Stored under that key, the build comes back once the edit is undone: a green run that ships code nobody has on disk.',
    from: ['upstream-input-moved'],
    workspace: editedUnderDependant(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'B\n' } } },
      { write: { [LIB_A]: 'A\n', 'packages/app/dist': null } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { [APP_OUT]: 'A\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/deep-dependency-input-edited-mid-run-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title:
      'A source two packages down, edited and put back while a build reads it, is not replayed',
    why: 'A task in one package can rewrite another package’s source for a moment, a code generator or a translation step, and put it back. A build two packages up that reads that source in the moment holds bytes no key describes. Stored, here or in a shared cache, it comes back on the next run or on a teammate’s machine as code nobody has on disk.',
    from: ['upstream-input-moved'],
    workspace: {
      projects: {
        lib: {
          tasks: { build: { command: CONCAT, inputs: ['src/**'], outputs: ['dist/**'] } },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
        mid: {
          deps: ['lib'],
          tasks: {
            build: {
              command: CONCAT,
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'm\n', '.gitignore': 'dist/\n' },
        },
        app: {
          deps: ['mid'],
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} dist && touch ../../${MEET}/started && ${waitFor('edited')} && cat ../lib/src/a.txt > dist/o.txt && touch ../../${MEET}/read`,
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
        },
        editor: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${waitFor('started')} && printf 'B\\n' > ../lib/src/a.txt && touch ../../${MEET}/edited && ${waitFor('read')} && printf 'A\\n' > ../lib/src/a.txt`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'B\n', [LIB_A]: 'A\n' } } },
      { write: { 'packages/app/dist': null } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { [APP_OUT]: 'A\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/forced-chain-saves-its-dependants',
    category: 'cache',
    kind: 'correctness',
    title: 'A forced run over a cached chain saves the fresh result of a package that changed',
    why: 'A forced run rewrites every output, a dependency’s included, with the same bytes at a later time. A runner that takes that fresh write for an outside edit refuses to save the dependant that changed, and the next run builds it again.',
    from: ['upstream-output-moved'],
    needs: ['force'],
    workspace: {
      projects: {
        lib: {
          // Past a whole second, so the forced write has another mtime.
          tasks: {
            build: { command: `sleep 1.1 && ${CONCAT}`, inputs: ['src/**'], outputs: ['dist/**'] },
          },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
        app: {
          deps: ['lib'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt ../lib/dist/out.txt > dist/o.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, ran: ['lib#build', 'app#build'] } },
      { write: { 'packages/app/src/a.txt': 'y\n' } },
      { run: 'build', force: true, expect: { exit: 0, ran: ['lib#build', 'app#build'] } },
      { write: { 'packages/app/dist': null } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['lib#build', 'app#build'], files: { [APP_OUT]: 'y\nA\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/dependency-output-changed-mid-run-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title:
      'A dependency’s output changed while its dependant builds is not replayed once it is put back',
    why: 'A checkout, a stash or a sibling task can rewrite a package’s built files while a dependant reads them. The dependant then holds bytes no key describes, since a key follows the dependency’s inputs, not the files on disk. Stored, that build replays the changed files after the dependency’s own output is put back, and the dependant ships code that matches nothing.',
    from: ['upstream-output-moved'],
    workspace: editedUnderDependant('dist/out.txt', 'dist/out.txt'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'B\n' } } },
      { write: { 'packages/lib/dist': null, 'packages/app/dist': null } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { [LIB_OUT]: 'A\n', [APP_OUT]: 'A\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/task-over-dependant-of-changed-dependency-output-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title:
      'A task built on a dependant that read a dependency’s output changed mid-build is not replayed',
    why: 'When a dependency’s built files change while its dependant reads them, the dependant’s result holds bytes no key describes, and so does every task built on that result. Storing only the dependant’s result is not enough: a task one step further on, stored under its own key, comes back after the dependency is put back and ships the changed bytes.',
    from: ['upstream-output-moved'],
    workspace: {
      projects: {
        ...editedUnderDependant('dist/out.txt', 'dist/out.txt').projects,
        top: {
          deps: ['app'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../app/dist/o.txt > dist/o.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'y\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [TOP_OUT]: 'B\n' } } },
      {
        write: {
          'packages/lib/dist': null,
          'packages/app/dist': null,
          'packages/top/dist': null,
        },
      },
      {
        run: 'build',
        projects: ['top'],
        expect: { exit: 0, files: { [LIB_OUT]: 'A\n', [TOP_OUT]: 'A\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/file-added-to-absent-input-folder-mid-run-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title:
      'A file a sibling task adds to an input folder that did not exist yet is not replayed once removed',
    why: 'A task can declare a folder another task fills, generated code under `gen/`, before that folder exists. When a sibling task or an editor writes the first file there while the build reads it, the build holds bytes from a file its key never saw. Stored under that key, the build comes back after the file is gone: a green run that ships code nobody has on disk.',
    from: ['inputs-moved'],
    workspace: {
      projects: {
        app: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} dist && touch ../../${MEET}/started && ${waitFor('edited')} && cat src/* gen/* > dist/o.txt 2>/dev/null; true`,
              inputs: ['src/**', 'gen/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
        },
        editor: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${waitFor('started')} && mkdir -p ../app/gen && printf 'B\\n' > ../app/gen/new.txt && touch ../../${MEET}/edited`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'x\nB\n' } } },
      { write: { 'packages/app/gen': null, 'packages/app/dist': null } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { [APP_OUT]: 'x\n' } },
      },
    ],
  }),

  defineCase({
    id: 'outputs/write-just-after-exit-cached-whole',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A build whose helper processes finish just after it exits is cached with what they wrote',
    why: 'Bundlers such as Turbopack run pools of worker processes that are still closing for a moment after the main command returns. What they write in that moment belongs to the build. A tool that stores the outputs at the instant the command exits, or refuses to store the build at all, gives a partial result or rebuilds on every run.',
    from: ['left-running-save'],
    workspace: {
      projects: {
        a: {
          tasks: { build: lateWriter() },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/a/dist': null } },
      {
        run: 'build',
        expect: {
          exit: 0,
          notRan: ['a#build'],
          files: { 'packages/a/dist/out.txt': 'a\n', 'packages/a/dist/late.txt': 'late\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'outputs/output-past-2-gib-cached',
    category: 'outputs',
    kind: 'efficiency',
    title: 'A build whose outputs pass 2 GiB is cached and comes back',
    why: 'A Next.js standalone build with its traced dependencies can pass 2 GB. Kept on this machine, such a build costs only disk to store and replay. A tool that refuses outputs past a size limit rebuilds it on every run, which for a build this size is minutes each time.',
    from: ['artifact-ceiling-tree'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command:
                'mkdir -p dist && cat src/*.txt > dist/out.txt && truncate -s 2200M dist/big.bin',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/a/dist': null } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['a#build'], files: { 'packages/a/dist/out.txt': 'a\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/file-added-under-uncached-dependency-mid-run-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title:
      'A file created in an uncached dependency’s source while it builds is not replayed once it is deleted',
    why: 'A code generator that is never cached reads every file in its folder, and an editor or a sibling task can add one while it runs. Its dependant then builds from a file the run never keyed. Stored under the key without it, that build comes back after the file is deleted: a green run that ships code nobody has on disk.',
    from: ['inputs-moved'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} dist && touch ../../${MEET}/started && ${waitFor('created')} && cat src/*.txt > dist/out.txt`,
              inputs: ['src/**'],
              outputs: ['dist/**'],
              cache: false,
            },
          },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
        app: {
          deps: ['lib'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../lib/dist/out.txt > dist/o.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
        },
        editor: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${waitFor('started')} && printf 'N\\n' > ../lib/src/new.txt && touch ../../${MEET}/created`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP_OUT]: 'A\nN\n' } } },
      { write: { 'packages/lib/src/new.txt': null, 'packages/app/dist': null } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { [APP_OUT]: 'A\n' } },
      },
    ],
  }),
  defineCase({
    id: 'cache/runtime-input-changed-mid-run-not-replayed',
    category: 'cache',
    kind: 'correctness',
    title: 'A tool upgraded while a task builds with it is not replayed once the tool goes back',
    why: 'A key command such as a version check is asked once, and a tool can be upgraded from another terminal while the task runs. The task then builds with the new tool under the old version’s key. Once the tool goes back, that key replays the new tool’s output: a green run built by a tool nobody has installed.',
    from: ['in-run-writes'],
    needs: ['runtime-inputs'],
    workspace: {
      files: { 'tool.txt': 'v1\n', '.gitignore': 'tool.txt\n' },
      projects: {
        lib: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} dist && touch ../../${MEET}/started && ${waitFor('upgraded')} && cat ../../tool.txt > dist/out.txt`,
              inputs: ['src/**'],
              runtime: ['cat tool.txt'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
        upgrader: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${waitFor('started')} && printf 'v2\\n' > ../../tool.txt && touch ../../${MEET}/upgraded`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [LIB_OUT]: 'v2\n' } } },
      { write: { 'tool.txt': 'v1\n', 'packages/lib/dist': null } },
      {
        run: 'build',
        projects: ['lib'],
        expect: { exit: 0, files: { [LIB_OUT]: 'v1\n' } },
      },
    ],
  }),
  defineCase({
    id: 'cache/restored-codegen-keeps-dependant-cached',
    category: 'cache',
    kind: 'correctness',
    title: 'A build over restored generated code leaves the task after it cached',
    why: 'Generated code is a common first step: `gen` writes `gen/`, `build` reads it. Back on a source the cache has seen, `gen` and `build` come back from the cache, and the task after `build` runs on a new input. It must be saved: a tool that takes the restored `gen/` for an edit made during the run runs that task again on every later run, for nothing.',
    from: ['upstream-input-moved'],
    workspace: {
      projects: {
        app: {
          tasks: {
            gen: {
              command: 'mkdir -p gen && cat src/a.txt > gen/g.txt',
              inputs: ['src/**'],
              outputs: ['gen/**'],
            },
            build: {
              command: 'mkdir -p out && cat gen/g.txt > out/o.txt',
              dependsOn: ['gen'],
              inputs: ['gen/**'],
              dependencyInputs: false,
              outputs: ['out/**'],
            },
            test: {
              command: 'mkdir -p res && cat t.txt out/o.txt > res/r.txt',
              dependsOn: ['build'],
              inputs: ['t.txt'],
              outputs: ['res/**'],
            },
          },
          files: { 'src/a.txt': '0\n', 't.txt': 't0\n', '.gitignore': 'gen/\nout/\nres/\n' },
        },
      },
    },
    steps: [
      { run: 'test', expect: { exit: 0 } },
      { write: { 'packages/app/src/a.txt': '1\n' } },
      { run: 'test', expect: { exit: 0 } },
      { write: { 'packages/app/src/a.txt': '0\n', 'packages/app/t.txt': 't1\n' } },
      { run: 'test', expect: { exit: 0, files: { 'packages/app/res/r.txt': 't1\n0\n' } } },
      {
        run: 'test',
        expect: { exit: 0, notRan: ['app#test'], files: { 'packages/app/res/r.txt': 't1\n0\n' } },
      },
    ],
  }),
  defineCase({
    id: 'cache/unkeyed-reader-of-ignored-generated-file-under-a-glob',
    category: 'cache',
    kind: 'correctness',
    title:
      'A build that reads ignored generated code through a glob, not keyed on its generator, is not replayed stale',
    why: 'Code generators often write into `src/` and the file is gitignored. A build that reads `src/**` and leaves the generator out of its key must still key the generated bytes. A glob that skips ignored files keys nothing, and a schema edit replays the old build. A tool may refuse the workspace instead.',
    from: ['input-overlap'],
    needs: ['dependency-inputs-off'],
    workspace: {
      projects: {
        a: {
          tasks: {
            codegen: {
              command: 'cat schema.txt > src/gen.txt',
              inputs: ['schema.txt'],
              outputs: ['src/gen.txt'],
            },
            build: {
              command: 'mkdir -p dist && cat src/*.txt > dist/out.txt',
              dependsOn: ['codegen'],
              dependencyInputs: false,
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'schema.txt': 'v1\n', 'src/a.txt': 'a\n', '.gitignore': 'src/gen.txt\ndist/\n' },
        },
      },
    },
    steps: [
      {
        run: 'build',
        expect: { exit: 0, orRefused: true, files: { 'packages/a/dist/out.txt': 'a\nv1\n' } },
      },
      { write: { 'packages/a/schema.txt': 'v2\n' } },
      {
        run: 'build',
        expect: { exit: 0, orRefused: true, files: { 'packages/a/dist/out.txt': 'a\nv2\n' } },
      },
    ],
  }),
  defineCase({
    id: 'cache/root-link-into-member-reruns-on-edit',
    category: 'cache',
    kind: 'correctness',
    title: 'A root task reading a link into a member reruns when the member’s file changes',
    why: 'A workspace root often links a file to one inside a member, such as a README.md that points at the main package’s own. A root task that names that file in its inputs reads it through the link. An edit to the member’s file must run it again with the new bytes; a replay hands back output made from the old ones.',
    from: ['root-workspace-link', 'root-project'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            check: {
              command: 'mkdir -p out && cat README.md > out/check.txt',
              inputs: [],
              rootInputs: ['README.md'],
              outputs: ['out/**'],
            },
          },
        },
        ai: { files: { 'README.md': 'R1\n' } },
      },
    },
    steps: [
      { link: { 'README.md': 'packages/ai/README.md' } },
      { commit: 'link the readme' },
      {
        run: 'check',
        expect: { exit: 0, ran: ['root#check'], files: { 'out/check.txt': 'R1\n' } },
      },
      { write: { 'packages/ai/README.md': 'R2\n' } },
      {
        run: 'check',
        expect: { exit: 0, ran: ['root#check'], files: { 'out/check.txt': 'R2\n' } },
      },
    ],
  }),
  defineCase({
    id: 'cache/link-in-a-package-with-no-build-reruns-dependant',
    category: 'cache',
    kind: 'correctness',
    title:
      'A dependant reading a link in a package with no build reruns when the link’s target changes',
    why: 'A package with no build of its own often links a file to another package’s, such as a README.md pointing at the main one. A dependant that copies that file reads it through the link. An edit to the target must run the dependant again with the new bytes; a replay hands back output made from the old ones, and a runner that cannot key the link must not fail the build.',
    from: ['failed-default-build'],
    workspace: {
      projects: {
        lib: { files: { 'README.md': 'R1\n' } },
        p: { files: { 'src/a.txt': 'p\n' } },
        q: {
          deps: ['p'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../p/README.md > dist/o.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'q\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { link: { 'packages/p/README.md': '../lib/README.md' } },
      { commit: 'link the readme' },
      {
        run: 'build',
        expect: { exit: 0, ran: ['q#build'], files: { 'packages/q/dist/o.txt': 'R1\n' } },
      },
      { write: { 'packages/lib/README.md': 'R2\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['q#build'], files: { 'packages/q/dist/o.txt': 'R2\n' } },
      },
    ],
  }),
]
