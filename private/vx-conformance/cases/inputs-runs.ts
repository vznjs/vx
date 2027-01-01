// Inputs that move while a run is under way (a formatter rewriting its own
// sources, a task editing a file another reads), inputs that are a
// command's answer, and inputs a run cannot enter.
import { defineCase, type Case, type Step } from '../src/spec.ts'
import { out } from './shapes.ts'

/** For each seed: write it at `seedFile`, run `task`, and expect `outFile` to hold it. */
function seeded(seedFile: string, outFile: string, task: string, seeds: string[]): Step[] {
  return seeds.flatMap((seed): Step[] => [
    { write: { [seedFile]: seed } },
    { run: task, expect: { exit: 0, files: { [outFile]: seed } } },
  ])
}

const ABBA = ['A', 'B', 'B', 'A']

/** A wait of at most ~3 s for `file`: a tool that runs one task at a time still finishes. */
const waitFor = (file: string): string =>
  `i=0; while [ ! -f ${file} ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i+1)); done`

/** A build whose key is a command's output, run at the workspace root. */
function probed(runtime: string[], command = 'cat ../../marker > out.txt'): Case['workspace'] {
  return {
    projects: {
      a: {
        tasks: { build: { command, inputs: [], runtime, outputs: ['out.txt'] } },
        files: { '.gitignore': 'out.txt\n' },
      },
    },
    files: { marker: 'A\n' },
  }
}

export default [
  defineCase({
    id: 'inputs/formatter-rewrites-own-input',
    category: 'inputs',
    kind: 'correctness',
    title: 'A task rewriting its own input ahead of a reader leaves the reader’s output current',
    why: 'The reader’s key must see the bytes the formatter wrote in this run, not the ones it found before. A runner that hashes every input up front keys the reader on the old `a.txt` and stores the new output under that key. A later run with the old source then replays output built from the new one, so the build ships text the source no longer holds.',
    from: ['in-run-writes'],
    workspace: {
      projects: {
        a: {
          tasks: {
            fmt: {
              command: 'cp seed.txt a.txt',
              inputs: ['seed.txt', 'a.txt'],
              outputs: [],
              rewritesInputs: true,
            },
            build: {
              command: 'mkdir -p dist && cat a.txt > dist/out.txt',
              dependsOn: ['fmt'],
              inputs: ['a.txt'],
              outputs: ['dist/**'],
            },
          },
          files: { 'a.txt': 'X' },
        },
      },
    },
    steps: seeded('packages/a/seed.txt', out('a'), 'build', ABBA),
  }),

  defineCase({
    id: 'inputs/named-dependency-output-cascades',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A task depending on another project’s named task rebuilds when that task’s output changes',
    why: 'A task that depends on another task builds on what that task produced. When the upstream output changes, the dependant must run again, even though none of its own files changed. A runner that only looks at the dependant’s own inputs replays its old output, and the app ships with a generated file from an earlier seed.',
    from: ['in-run-writes'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            gen: { command: 'cp seed.txt out.txt', inputs: ['seed.txt'], outputs: ['out.txt'] },
          },
          files: { 'seed.txt': 'X', '.gitignore': 'out.txt\n' },
        },
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../lib/out.txt > dist/out.txt',
              dependsOn: ['lib#gen'],
              inputs: [],
              outputs: ['dist/**'],
            },
          },
        },
      },
    },
    steps: seeded('packages/lib/seed.txt', out('app'), 'build', ABBA),
  }),

  defineCase({
    id: 'inputs/edited-mid-run-not-replayed',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A result built from an input another task edited mid-run is not replayed once the input is put back',
    why: 'A key taken over the old bytes must not be stored with an output built from the new ones. Here another task edits `src/a.txt` while the reader runs, so the reader’s output reflects the edit but its key does not. Once the file is put back, that key matches again and replays the edit that is gone. A runner must re-check its inputs before storing.',
    from: ['unkeyed-upstream'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: {
              command: `${waitFor('../app/started')}; echo more >> src/a.txt; touch ../app/go`,
              inputs: [],
              cache: false,
            },
          },
          files: { 'src/a.txt': 'one\n' },
        },
        app: {
          tasks: {
            build: {
              command: `touch started; ${waitFor('go')}; cat ../lib/src/a.txt > out.txt`,
              inputs: ['src/**'],
              rootInputs: ['packages/lib/src/a.txt'],
              outputs: ['out.txt'],
            },
          },
          files: { 'src/x.txt': 'x', '.gitignore': 'out.txt\ngo\nstarted\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { orFailed: true, exit: 0, ran: ['lib#build', 'app#build'] } },
      { write: { 'packages/lib/src/a.txt': 'one\n', 'packages/app/go': '' } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { 'packages/app/out.txt': 'one\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/upstream-edited-mid-run-chain',
    category: 'inputs',
    kind: 'correctness',
    title:
      'Tasks built over a dependency whose input was edited mid-run are not replayed once it is put back',
    why: 'A stale key does not stay in one task: it flows down the chain. Each dependant folds the dependency’s key from before the edit, while its output carries the edit itself. If the dependency’s entry is not dropped, every task built on it is stored wrong too, and putting the file back replays the whole chain from a state that no longer exists.',
    from: ['unkeyed-upstream'],
    workspace: {
      projects: {
        edit: {
          tasks: {
            build: {
              command: `${waitFor('../app/started')}; echo two > ../app/src/a.txt; touch ../app/go`,
              inputs: [],
              cache: false,
            },
          },
        },
        app: {
          tasks: {
            gen: {
              command: `touch started; ${waitFor('go')}; mkdir -p gen && cp src/a.txt gen/gen.txt`,
              inputs: ['src/**'],
              outputs: ['gen/**'],
            },
            use: {
              command: 'mkdir -p out && cat gen/gen.txt > out/use.txt',
              dependsOn: ['gen'],
              inputs: ['lib/**'],
              outputs: ['out/**'],
            },
            build: {
              command: 'mkdir -p pkg && cat out/use.txt > pkg/p.txt',
              dependsOn: ['use'],
              inputs: ['lib/**'],
              outputs: ['pkg/**'],
            },
          },
          files: {
            'src/a.txt': 'one\n',
            'lib/x.txt': 'x',
            '.gitignore': 'gen/\nout/\npkg/\ngo\nstarted\n',
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { orFailed: true, exit: 0, ran: ['edit#build', 'app#gen'] } },
      { write: { 'packages/app/src/a.txt': 'one\n', 'packages/app/go': '' } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { 'packages/app/pkg/p.txt': 'one\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-output-change',
    category: 'inputs',
    kind: 'correctness',
    needs: ['runtime-inputs'],
    title: 'A change in what a key command prints runs the task again',
    why: 'A key command is how a task declares an input that is not a file, such as a tool’s version or a generated value. Its printed answer is part of the key, so a new answer must run the task again. Otherwise the runner replays output built for the old answer, for example a build made with a compiler version that is no longer installed.',
    from: ['runtime-inputs'],
    workspace: probed(['cat marker']),
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/a/out.txt': 'A\n' } } },
      { write: { marker: 'B\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['a#build'], files: { 'packages/a/out.txt': 'B\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-on-task-path',
    category: 'inputs',
    kind: 'correctness',
    needs: ['runtime-inputs', 'task-env'],
    title: 'A key command finds its tool on the PATH the task sets',
    why: 'A task that sets its own PATH runs the tool found there, so a key command naming that tool must ask the same one. Asked on the machine’s PATH instead, it reads another copy of the tool or none, and a change to the tool the task runs leaves the key as it was. The runner then replays output built with the old tool.',
    from: ['runtime-inputs'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mytool > out.txt',
              define: { PATH: '$ROOT/tools/bin:/usr/bin:/bin' },
              inputs: [],
              runtime: ['mytool'],
              outputs: ['out.txt'],
            },
          },
          files: { '.gitignore': 'out.txt\n' },
        },
      },
      files: { 'tools/bin/mytool': '#!/bin/sh\necho 1\n' },
    },
    steps: [
      { chmod: { 'tools/bin/mytool': 0o755 } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/out.txt': '1\n' } } },
      { write: { 'tools/bin/mytool': '#!/bin/sh\necho 2\n' } },
      { chmod: { 'tools/bin/mytool': 0o755 } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['a#build'], files: { 'packages/a/out.txt': '2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-output-same',
    category: 'inputs',
    kind: 'efficiency',
    needs: ['runtime-inputs'],
    title: 'A key command printing the same as before lets the task replay',
    why: 'A key command makes its answer part of the key, not a reason to always run. If it prints the same as before, nothing the task depends on has changed, and the stored result is still right. A runner that treats any key command as uncacheable rebuilds on every run, and the declared input buys only wasted time.',
    from: ['runtime-inputs'],
    workspace: probed(['cat marker']),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-command-fails',
    category: 'inputs',
    kind: 'correctness',
    needs: ['runtime-inputs'],
    title: 'A key command that exits non-zero fails the run without running the task',
    why: 'Without its answer the key is unknown, so the task can neither replay nor run safely. Running it and storing the result under a guessed key, or replaying an old entry, is how stale bytes reach a green build. A command that fails also often means a tool is missing or broken. The run must stop and say so.',
    from: ['runtime-inputs', 'inputs-resolution'],
    workspace: probed(['sh -c "exit 7"']),
    steps: [{ run: 'build', expect: { exit: 'fail', notRan: ['a#build'] } }],
  }),

  defineCase({
    id: 'inputs/runtime-shared-once',
    category: 'inputs',
    kind: 'efficiency',
    needs: ['runtime-inputs'],
    title: 'A key command two projects share is run once per run',
    why: 'A key command reads the state of the machine, which does not change during a run. When two projects declare the same command, its answer is the same for both, so running it twice only costs time. A slow command, such as asking a toolchain for its version, would otherwise be paid once per project on every run. A run that saves may ask it once more at its end, to check the answer held while its tasks ran, so a run that replays everything is the one counted.',
    from: ['runtime-inputs', 'inputs-resolution'],
    workspace: {
      projects: Object.fromEntries(
        ['a', 'b'].map((p) => [
          p,
          {
            tasks: {
              build: {
                command: `echo ${p} > out.txt`,
                inputs: [],
                runtime: ['mkdir -p dist && printf x >> dist/count && echo v1'],
                outputs: ['out.txt'],
              },
            },
            files: { '.gitignore': 'out.txt\n' },
          },
        ]),
      ),
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'dist/count': null } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['a#build', 'b#build'], files: { 'dist/count': 'x' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-shared-along-dependencies',
    category: 'inputs',
    kind: 'efficiency',
    needs: ['runtime-inputs'],
    title: 'A key command shared by packages that build on each other is not run once per package',
    why: 'Most workspaces key every build on the version of a tool, and most packages depend on another one. The answer is the same for all of them, and a run that replays everything changes nothing the command could read. Asked once per package, the version check of a few dozen milliseconds costs a workspace of a hundred packages seconds on every cached run.',
    from: ['probes-together'],
    workspace: {
      projects: Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `p${i}`,
          {
            tasks: {
              build: {
                command: 'mkdir -p dist && cp src.txt dist/out.txt',
                dependsOn: i === 0 ? [] : [`p${i - 1}#build`],
                inputs: ['src.txt'],
                runtime: ['printf x >> count && echo v1'],
                outputs: ['dist/**'],
              },
            },
            files: { 'src.txt': `${i}\n`, '.gitignore': 'dist\n' },
          },
        ]),
      ),
      files: { '.gitignore': 'count\n' },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { count: null } },
      { run: 'build', expect: { exit: 0, notRan: ['p0#build', 'p9#build'] } },
      { sh: 'test "$(wc -c < count)" -lt 10' },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-ignored-env-file',
    category: 'inputs',
    kind: 'correctness',
    needs: ['runtime-inputs'],
    title:
      'A gitignored `.env.local` keyed through a command’s output reruns the task when edited or removed',
    why: 'A gitignored file is local state and is no input by default, which is right. A user who wants such a file to count can say so through a key command, and that explicit choice must hold. Editing or removing `.env.local` must then run the task again; otherwise the build keeps an old API address or a value from a file that no longer exists.',
    from: ['runtime-inputs'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && (cat .env.local 2>/dev/null || echo none) > dist/out.txt',
              inputs: ['src/**'],
              runtime: ['cat packages/a/.env.local 2>/dev/null | cksum'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.env.local': 'API=a\n', '.gitignore': '.env*.local\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'API=a\n' } } },
      { write: { 'packages/a/.env.local': 'API=b\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'API=b\n' } } },
      { write: { 'packages/a/.env.local': null } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'none\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-reads-upstream-output',
    category: 'inputs',
    kind: 'correctness',
    needs: ['runtime-inputs'],
    title: 'A key command reading a dependency’s output answers after that dependency ran',
    why: 'A key command must answer for the state the task will run in. If it reads a dependency’s output before that dependency has run, it answers for the previous run. The task then builds from the new output but is stored under the old answer, and a later run replays the wrong result. The command must wait for the dependencies.',
    from: ['in-run-writes'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            gen: { command: 'cp seed.txt out.txt', inputs: ['seed.txt'], outputs: ['out.txt'] },
          },
          files: { 'seed.txt': 'X', '.gitignore': 'out.txt\n' },
        },
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../lib/out.txt > dist/out.txt',
              dependsOn: ['lib#gen'],
              inputs: [],
              runtime: ['cat packages/lib/out.txt 2>/dev/null || true'],
              outputs: ['dist/**'],
            },
          },
        },
      },
    },
    steps: seeded('packages/lib/seed.txt', out('app'), 'build', ABBA),
  }),

  defineCase({
    id: 'inputs/runtime-of-a-built-tool-on-an-uncached-task',
    category: 'inputs',
    kind: 'correctness',
    needs: ['runtime-inputs'],
    title:
      'An uncached task whose key asks a tool the workspace builds runs when the tool is replayed',
    why: 'A deploy that is never cached may still declare what it depends on, the answer of a tool built in the same workspace included. On the next CI job that tool comes from the cache and is not on disk when the run starts. The command must be asked after the tool is put back. Asked before, it finds no tool, and every CI job after the first one fails on a correct setup.',
    from: ['in-run-writes'],
    workspace: {
      projects: {
        cli: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cp cli.sh dist/cli.sh',
              inputs: ['cli.sh'],
              outputs: ['dist/**'],
            },
          },
          files: { 'cli.sh': 'echo 1\n', '.gitignore': 'dist\n' },
        },
        app: {
          tasks: {
            deploy: {
              command: 'sh ../cli/dist/cli.sh > out.txt',
              dependsOn: ['cli#build'],
              inputs: ['a.txt'],
              runtime: ['sh packages/cli/dist/cli.sh'],
              cache: false,
            },
          },
          files: { 'a.txt': 'a\n', '.gitignore': 'out.txt\n' },
        },
      },
    },
    steps: [
      { run: 'deploy', expect: { exit: 0, files: { 'packages/app/out.txt': '1\n' } } },
      { write: { 'packages/cli/dist': null, 'packages/app/out.txt': null } },
      { run: 'deploy', expect: { exit: 0, files: { 'packages/app/out.txt': '1\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/reader-of-dependency-output',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A task reading a same-project dependency’s output, its inputs excluding it, rebuilds when the source changes',
    why: 'A task may leave its dependency’s output out of its own inputs, since that output follows from the dependency’s inputs. Its key must then fold in the dependency’s key. When `src/a.txt` changes, the build runs and the test must run too. Otherwise the test result replayed is for the old source, and a broken change passes.',
    from: ['input-overlap'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cp src/a.txt dist/a.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            test: {
              command: 'cat dist/a.txt > out.txt',
              dependsOn: ['build'],
              inputs: ['**', '!dist/**'],
              outputs: ['out.txt'],
            },
          },
          files: { 'src/a.txt': 'A1\n', '.gitignore': 'out.txt\n' },
        },
      },
    },
    steps: [
      { run: 'test', expect: { exit: 0, files: { 'packages/a/out.txt': 'A1\n' } } },
      { write: { 'packages/a/src/a.txt': 'A2\n' } },
      {
        run: 'test',
        expect: { exit: 0, ran: ['a#build', 'a#test'], files: { 'packages/a/out.txt': 'A2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/reader-of-dependency-output-replays',
    category: 'inputs',
    kind: 'efficiency',
    title: 'A task reading a same-project dependency’s output replays when nothing changed',
    why: 'When nothing changed, both the build and the task that reads its output have results already stored. Folding the dependency’s key, rather than hashing its output after each run, lets the reader replay. A runner that cannot replay here reruns a test suite on every run though no source moved.',
    from: ['input-overlap'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cp src/a.txt dist/a.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            test: {
              command: 'cat dist/a.txt > out.txt',
              dependsOn: ['build'],
              inputs: ['**', '!dist/**'],
              outputs: ['out.txt'],
            },
          },
          files: { 'src/a.txt': 'A1\n', '.gitignore': 'out.txt\n' },
        },
      },
    },
    steps: [
      { run: 'test', expect: { exit: 0 } },
      { run: 'test', expect: { exit: 0, notRan: ['a#build', 'a#test'] } },
    ],
  }),

  defineCase({
    id: 'inputs/unsearchable-untracked-directory',
    category: 'inputs',
    kind: 'correctness',
    title: 'An untracked directory under an input glob that the user may not enter is no error',
    why: 'A directory the user may not enter holds nothing git or the task can read, so it is no input. It is often left by another tool, a container or a mounted volume. Failing the run there blocks every build over a folder unrelated to the source. The case runs as a normal user, since root can enter every directory.',
    from: ['unreadable-input'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/out.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n' },
        },
      },
    },
    steps: [
      { write: { 'packages/a/src/locked/y.txt': 'y\n' } },
      { chmod: { 'packages/a/src/locked': 0o000 } },
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\n' } } },
      { chmod: { 'packages/a/src/locked': 0o755 } },
    ],
  }),
]
