// Open vx bugs found by reading core, 22 December 2026: vx fails the first
// four, the watch case and the linked --affected case on main e54fd2f. Kept on a branch so each can be
// compared with other tools; the file joins the suite with the fixes.
import { defineCase, MEET, type Step, type TaskSpec, type WorkspaceSpec } from '../src/spec.ts'

const SCHEMA = '../../../outside/schema'
const GEN = 'packages/ui/src/gen.txt'
const APP = 'packages/app/dist/o.txt'

/** ui writes its source from a schema; app is built from that source. */
const generated = (o: {
  generate: TaskSpec
  build?: TaskSpec
  after: string[]
  schema?: boolean
}): WorkspaceSpec => ({
  projects: {
    ui: {
      tasks: { generate: o.generate, ...(o.build ? { build: o.build } : {}) },
      files: {
        'src/gen.txt': 'v1\n',
        'gen.config': 'c\n',
        ...(o.schema ? { schema: 'v1\n' } : {}),
      },
    },
    app: {
      deps: ['ui'],
      tasks: {
        build: {
          command: 'mkdir -p dist && cat ../ui/src/gen.txt src/a.txt > dist/o.txt',
          dependsOn: o.after,
          inputs: ['src/**'],
          outputs: ['dist/**'],
        },
      },
      files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
    },
  },
  ...(o.schema ? {} : { outside: { schema: 'v1\n' } }),
})

/** Not cached: what it reads is outside the workspace. Writes only when the content changed. */
const fromOutside: TaskSpec = {
  command: `cmp -s ${SCHEMA} src/gen.txt || cat ${SCHEMA} > src/gen.txt`,
  inputs: ['gen.config'],
  cache: false,
}
/** Cached: keyed on the schema in its own project. */
const fromSchema: TaskSpec = {
  command: 'cat schema > src/gen.txt',
  inputs: ['schema'],
  outputs: ['src/gen.txt'],
}

const FROM = ['tests/task-hash-derive.test.ts']

const reaches = (id: string, workspace: WorkspaceSpec) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title: 'A build made from source an uncached task has just rewritten is not an old one',
    why: 'The generator reads a schema that lives outside the workspace, so it runs every time. When it writes new source, everything built from that source must be built from the new bytes. A project without a command of its own between the two changes nothing about that.',
    from: FROM,
    workspace,
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP]: 'v1\na\n' } } },
      { run: 'build', expect: { exit: 0, files: { [APP]: 'v1\na\n' } } },
      { sh: 'sleep 0.2; echo v2 > ../outside/schema' },
      { run: 'build', expect: { exit: 0, files: { [GEN]: 'v2\n', [APP]: 'v2\na\n' } } },
    ],
  })

const saves = (id: string, workspace: WorkspaceSpec) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'efficiency',
    title: 'A build made from source a cached task has just rewritten is replayed by the next run',
    why: 'The generator and the build both ran and passed, and nothing changed after. The second run has nothing left to do. A tool that builds again costs one more full build for every schema change.',
    from: FROM,
    workspace,
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP]: 'v1\na\n' } } },
      { run: 'build', expect: { exit: 0 } },
      { sh: 'sleep 0.2' },
      { write: { 'packages/ui/schema': 'v2\n' } },
      { run: 'build', expect: { exit: 0, files: { [APP]: 'v2\na\n' } } },
      { run: 'build', expect: { exit: 0, notRan: ['app#build'], files: { [APP]: 'v2\na\n' } } },
    ],
  })

const dotenv = (id: string, link: boolean) =>
  defineCase({
    id,
    category: 'watch',
    kind: 'correctness',
    title: 'A watch builds again when a git-ignored .env its task names is edited',
    why: 'The package names `.env` in its inputs, so an edit of it changes the build. Whether the file is there itself or as a link to the one at the workspace root changes nothing for the user: they save the file and expect the build to follow.',
    from: FROM,
    workspace: {
      projects: {
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat .env src/a.txt > dist/o.txt',
              inputs: ['src/**', '.env'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n.env\n' },
        },
      },
      files: { '.env': 'A=1\n' },
    },
    steps: [
      link ? { link: { 'packages/app/.env': '../../.env' } } : { sh: 'cp .env packages/app/.env' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { [APP]: 'A=1\na\n' } } },
          {
            write: { [link ? '.env' : 'packages/app/.env']: 'A=2\n' },
            expect: { files: { [APP]: 'A=2\na\n' } },
          },
        ],
      },
    ],
  })

const BY_HAND: TaskSpec = { dependsOn: ['^build', 'generate'], inputs: ['**'] }

/** a reads a shared folder through a link; a file there may itself be a link. */
const linked = (id: string, chained: boolean) =>
  defineCase({
    id,
    category: 'affected',
    kind: 'correctness',
    title: chained
      ? 'An edit of a file that a link in a linked folder leads to selects the reader'
      : 'An edit of a file in a linked folder selects the reader',
    why: 'Packages share a config folder through a link. Selecting by change has to follow the link, or an edit of the shared file tests none of the packages that read it.',
    from: FROM,
    workspace: {
      projects: {
        a: {
          tasks: { test: { command: 'cat src/cfg/base.txt', inputs: ['src/**'], outputs: [] } },
          files: { 'src/a.txt': 'a\n' },
        },
        b: {
          tasks: { test: { command: 'true', inputs: ['src/**'], outputs: [] } },
          files: { 'src/b.txt': 'b\n' },
        },
      },
      files: {
        'shared/cfg/own.txt': 'o\n',
        [chained ? 'shared/base.txt' : 'shared/cfg/base.txt']: '1\n',
      },
    },
    steps: [
      {
        link: {
          'packages/a/src/cfg': '../../../shared/cfg',
          ...(chained ? { 'shared/cfg/base.txt': '../base.txt' } : {}),
        },
      },
      { commit: 'links' },
      { write: { [chained ? 'shared/base.txt' : 'shared/cfg/base.txt']: '2\n' } },
      { commit: 'edit' },
      {
        affected: 'test',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['a#test'], notRan: ['b#test'] },
      },
    ],
  })

/** a's folder links to a shared one; `chained`: the file itself is a link in there. */
const watched = (id: string, chained: boolean) =>
  defineCase({
    id,
    category: 'watch',
    kind: 'correctness',
    title: chained
      ? 'Watch hears an edit of a file that a link in a linked folder leads to'
      : 'Watch hears an edit of a file in a linked folder',
    why: 'The task reads the file through its own folder, so its inputs hold it. A save there must rerun the task while watch is on.',
    from: FROM,
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/cfg/base.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
      files: {
        'shared/cfg/own.txt': 'o\n',
        [chained ? 'shared/base.txt' : 'shared/cfg/base.txt']: '1\n',
      },
    },
    steps: [
      {
        link: {
          'packages/a/src/cfg': '../../../shared/cfg',
          ...(chained ? { 'shared/cfg/base.txt': '../base.txt' } : {}),
        },
      },
      { commit: 'links' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { 'packages/a/dist/o.txt': '1\n' } } },
          {
            write: { [chained ? 'shared/base.txt' : 'shared/cfg/base.txt']: '2\n' },
            expect: { files: { 'packages/a/dist/o.txt': '2\n' } },
          },
        ],
      },
    ],
  })

/**
 * a reads `src/cfg/t.txt`: `src/cfg` links to `shared/current`, itself a link to
 * v1. The upgrade moves it to v2. `direct`: the package's own link moves instead.
 */
const upgraded = (id: string, how: 'affected' | 'watch', direct: boolean) =>
  defineCase({
    id,
    category: how,
    kind: 'correctness',
    title:
      how === 'affected'
        ? 'Moving a shared `current` link to a new version selects its readers'
        : 'Watch hears a shared `current` link move to a new version',
    why: 'Packages link to one shared `current`, so an upgrade is one link moved. Every file the reader opens through it is another file from then on.',
    from: FROM,
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/cfg/t.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
        b: {
          tasks: { build: { command: 'true', inputs: ['src/**'], outputs: [] } },
          files: { 'src/b.txt': 'b\n' },
        },
      },
      files: { 'shared/v1/t.txt': '1\n', 'shared/v2/t.txt': '2\n' },
    },
    steps: [
      {
        link: {
          'packages/a/src/cfg': direct ? '../../../shared/v1' : '../../../shared/current',
          'shared/current': 'v1',
        },
      },
      { commit: 'links' },
      ...(how === 'watch'
        ? ([
            {
              watch: 'build',
              phases: [
                { expect: { files: { 'packages/a/dist/o.txt': '1\n' } } },
                {
                  sh: direct
                    ? 'ln -sfn ../../../shared/v2 packages/a/src/cfg'
                    : 'ln -sfn v2 shared/current',
                  expect: { files: { 'packages/a/dist/o.txt': '2\n' } },
                },
              ],
            },
          ] satisfies Step[])
        : ([
            {
              link: direct
                ? { 'packages/a/src/cfg': '../../../shared/v2' }
                : { 'shared/current': 'v2' },
            },
            { commit: 'upgrade' },
            {
              affected: 'build',
              base: 'HEAD~1',
              expect: { exit: 0, ran: ['a#build'], notRan: ['b#build'] },
            },
          ] satisfies Step[])),
    ],
  })

const waitFor = (file: string): string =>
  `i=0; while [ ! -f ${file} ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i+1)); done`

/** `then`, run once per case: the first run that reaches it leaves `.home/<mark>`. */
const once = (mark: string, then: string): string =>
  `if [ ! -e ../../.home/${mark} ]; then touch ../../.home/${mark}; ${then}; fi`

/** A sibling switches the folder to another branch's and back while a task reads it. */
const cameAndWent = (id: string, change: string, undo: string, title: string) =>
  defineCase({
    id,
    category: 'inputs',
    kind: 'correctness',
    title,
    why: 'Switching to a branch and back while a build runs lets the build read the branch’s files. The key describes the branch it started on. Stored under it, the result replays the other branch’s code on every later run, until someone clears the cache by hand.',
    from: FROM,
    workspace: {
      projects: {
        a: {
          tasks: {
            read: {
              command: `touch ../../.home/started; ${waitFor('../../.home/there')}; cat src/*.txt > out.txt; touch ../../.home/read; ${waitFor('../../.home/back')}`,
              inputs: ['src/**'],
              outputs: ['out.txt'],
            },
            meddle: {
              command: once(
                'meddled',
                `${waitFor('../../.home/started')}; ${change}; touch ../../.home/there; ${waitFor('../../.home/read')}; ${undo}; touch ../../.home/back`,
              ),
              inputs: [],
              cache: false,
            },
            all: { command: 'true', dependsOn: ['read', 'meddle'], inputs: [], outputs: [] },
          },
          files: { 'src/a.txt': 'main\n', '.gitignore': 'out.txt\n' },
        },
      },
    },
    steps: [
      { run: 'all', expect: { exit: 0 } },
      { run: 'read', expect: { exit: 0, files: { 'packages/a/out.txt': 'main\n' } } },
    ],
  })

/** Under watch, src changes and is put back while a cycle reads it: the last run must match the files. */
const watchedBack = (id: string, change: string, undo: string, title: string) =>
  defineCase({
    id,
    category: 'watch',
    kind: 'correctness',
    title,
    why: 'Saving an edit and undoing it while a test runs is everyday work. The run read the undone version. Without another run, the watch shows a pass or a failure that belongs to files that are gone.',
    from: FROM,
    workspace: {
      projects: {
        a: {
          tasks: {
            check: {
              command: `if [ -e ../../.home/arm ]; then rm ../../.home/arm; touch ../../.home/started; ${waitFor('../../.home/there')}; cat src/*.txt > seen.txt; touch ../../.home/read; ${waitFor('../../.home/back')}; else cat src/*.txt > seen.txt; fi`,
              inputs: ['src/**'],
              cache: false,
            },
          },
          files: { 'src/a.txt': 'one\n', '.gitignore': 'seen.txt\n' },
        },
      },
    },
    steps: [
      {
        watch: 'check',
        phases: [
          { expect: { files: { 'packages/a/seen.txt': 'one\n' } } },
          {
            sh: `sleep 1; touch .home/arm; printf 'two\\n' > packages/a/src/a.txt; ${waitFor('.home/started')}; sleep 0.3; ${change}; touch .home/there; ${waitFor('.home/read')}; ${undo}; touch .home/back`,
            expect: { files: { 'packages/a/seen.txt': 'two\n' } },
          },
        ],
      },
    ],
  })

const hold = (mark: string) =>
  `i=0; while [ ! -e ../../${MEET}/${mark} ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done`

/** app bundles lib, reached directly or through mid; an uncached task rewrites lib's dist while app builds. */
const distRewritten = (id: string, title: string, deep: boolean) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title,
    why: 'A development build started in another terminal, or a checkout, can rewrite a package’s built files while an app further up bundles them. A bundler follows imports, so it also reads packages its own package never names. Stored, the app comes back later with files no build of that package made.',
    from: ['upstream-output-moved'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
        mid: {
          deps: ['lib'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'M\n', '.gitignore': 'dist/\n' },
        },
        app: {
          deps: deep ? ['mid'] : ['lib'],
          tasks: {
            build: {
              command: `mkdir -p dist ../../${MEET} && touch ../../${MEET}/started && ${hold('changed')} && cat ../lib/dist/o.txt > dist/o.txt`,
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
        },
        dev: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${hold('started')} && printf 'DEV\\n' > ../lib/dist/o.txt && touch ../../${MEET}/changed`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP]: 'DEV\n' } } },
      {
        write: { 'packages/lib/dist': null, 'packages/mid/dist': null, 'packages/app/dist': null },
      },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { 'packages/lib/dist/o.txt': 'A\n', [APP]: 'A\n' } },
      },
    ],
  })

/**
 * lib's `src/shared` links to a folder of the repository; a file in it is edited while the app
 * builds on lib, whose own build came from the cache, and put back. `linked: false`: the folder is lib's own.
 */
const linkedUnderEdited = (id: string, title: string, linked: boolean) => {
  const file = linked ? 'shared/c.txt' : 'packages/lib/src/shared/c.txt'
  return defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title,
    why: 'Packages share icons, schemas or snippets through a link to one folder. An app that bundles the package from source reads the file as it is at that moment. Stored under the text from before the edit, the build comes back once the edit is undone.',
    from: ['upstream-input-moved'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/shared/c.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
        app: {
          deps: ['lib'],
          tasks: {
            build: {
              command: `mkdir -p dist ../../${MEET} && touch ../../${MEET}/started && ${hold('changed')} && cat src/a.txt ../lib/src/shared/c.txt > dist/o.txt`,
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': '1\n', '.gitignore': 'dist/\n' },
        },
        dev: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${hold('started')} && printf 'MID\n' > ../../${file} && touch ../../${MEET}/changed`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { write: { [file]: 'old\n' } },
      ...(linked ? [{ link: { 'packages/lib/src/shared': '../../../shared' } }] : []),
      { commit: 'shared' },
      { run: 'build', projects: ['lib'], expect: { exit: 0 } },
      { run: 'build', expect: { exit: 0, files: { [APP]: '1\nMID\n' } } },
      { write: { [file]: 'old\n', 'packages/app/dist': null } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, files: { [APP]: '1\nold\n' } },
      },
    ],
  })
}

/**
 * A committed source of lib is deleted while another task of the package runs, before the package's test
 * starts, and restored once the run is over. lib's own build came from the cache. `kept`: nothing is deleted.
 */
const deletedWhileWaiting = (id: string, title: string, kept: boolean) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title,
    why: 'A file is deleted by mistake, or moved out of the way for a moment, while a run goes. A task that starts after it works without the file. Stored under the sources from before, that result comes back once the file is restored.',
    from: ['upstream-input-moved'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/*.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            generate: {
              command: `mkdir -p ../../${MEET} && touch ../../${MEET}/started && ${hold('changed')}`,
              inputs: ['schema'],
              cache: false,
            },
          },
          files: { 'src/a.txt': 'A\n', 'src/b.txt': 'B\n', schema: 's\n', '.gitignore': 'dist/\n' },
        },
        app: {
          deps: ['lib'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt ../lib/src/*.txt > dist/o.txt',
              dependsOn: ['^build', 'lib#generate'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': '1\n', '.gitignore': 'dist/\n' },
        },
        dev: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${hold('started')} && sleep 0.3 && ${kept ? 'true' : 'rm ../../packages/lib/src/b.txt'} && touch ../../${MEET}/changed`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'build', projects: ['lib'], expect: { exit: 0 } },
      { run: 'build', expect: { exit: 0, files: { [APP]: kept ? '1\nA\nB\n' : '1\nA\n' } } },
      { write: { 'packages/lib/src/b.txt': 'B\n', 'packages/app/dist': null } },
      { run: 'build', projects: ['app'], expect: { exit: 0, files: { [APP]: '1\nA\nB\n' } } },
    ],
  })

/**
 * A build is keyed on a command's output, as a tool's version. While that command answers, a source is
 * edited and another task of the package ends. The edit is undone after the run. `kept`: nothing is edited.
 */
const editedWhileProbed = (id: string, title: string, kept: boolean) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title,
    why: 'Keying a build on a tool’s version takes a moment, and a save in the editor can fall into it. The build then runs on the edit. Remembered for the sources from before, it comes back once the edit is undone, on every later run.',
    from: ['upstream-input-moved'],
    needs: ['runtime-inputs'],
    workspace: {
      projects: {
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/*.txt > dist/o.txt',
              inputs: ['src/**'],
              runtime: ['sh probe.sh'],
              outputs: ['dist/**'],
            },
            lint: { command: hold('edited'), inputs: ['schema'], cache: false },
          },
          files: { 'src/a.txt': 'A\n', 'src/b.txt': 'B\n', schema: 's\n', '.gitignore': 'dist/\n' },
        },
        // Brings lint into the run.
        all: { tasks: { build: { command: 'true', dependsOn: ['app#lint'], cache: false } } },
        dev: {
          tasks: {
            build: {
              command: `mkdir -p ../../${MEET} && ${hold('asked')} && ${kept ? 'true' : "printf 'EDIT\\n' > ../../packages/app/src/b.txt"} && touch ../../${MEET}/edited && sleep 0.4 && touch ../../${MEET}/go`,
              cache: false,
            },
          },
        },
      },
      files: {
        'probe.sh': `mkdir -p ${MEET}; touch ${MEET}/asked; i=0; while [ ! -e ${MEET}/go ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; echo v1\n`,
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/app/src/b.txt': 'B\n', 'packages/app/dist': null } },
      { run: 'build', projects: ['app'], expect: { exit: 0, files: { [APP]: 'A\nB\n' } } },
    ],
  })

/** A dev server's source edited while a cached e2e test behind it runs, and put back once the run is over. */
const serverEdited = (id: string, title: string, edited: boolean) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title,
    why: 'A dev server reloads its source on every save, so a test running against it sees the edit. Stored under the source from before, the result comes back once the edit is undone or stashed, for code that was never tested.',
    from: ['persistent', 'upstream-input-moved'],
    needs: ['persistent'],
    workspace: {
      projects: {
        web: {
          tasks: { dev: { command: 'sleep 60', persistent: true, inputs: ['src/**'] } },
          files: { 'src/a.txt': 'old\n' },
        },
        app: {
          deps: ['web'],
          tasks: {
            e2e: {
              command: `mkdir -p dist ../../${MEET} && touch ../../${MEET}/started && ${hold('changed')} && cat ../web/src/a.txt > dist/o.txt`,
              dependsOn: ['web#dev'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'x\n', '.gitignore': 'dist/\n' },
        },
        editor: {
          tasks: {
            e2e: {
              command: `mkdir -p ../../${MEET} && ${hold('started')} && ${edited ? "printf 'new\\n' > ../web/src/a.txt && " : ''}touch ../../${MEET}/changed`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      { run: 'e2e', expect: { exit: 0, files: { [APP]: edited ? 'new\n' : 'old\n' } } },
      { write: { 'packages/web/src/a.txt': 'old\n', 'packages/app/dist': null } },
      {
        run: 'e2e',
        projects: ['app'],
        expect: { exit: 0, files: { [APP]: 'old\n' } },
      },
    ],
  })

export default [
  reaches(
    'cache/finder-uncached-generator-behind-a-commandless-build',
    generated({ generate: fromOutside, build: BY_HAND, after: ['^build'] }),
  ),
  reaches(
    'cache/finder-uncached-generator-in-a-project-with-no-build',
    generated({ generate: fromOutside, after: ['^build', '^generate'] }),
  ),
  // The control: the same task with a command. vx builds v2.
  reaches(
    'cache/finder-uncached-generator-behind-a-build-with-a-command',
    generated({
      generate: fromOutside,
      build: { command: 'true', ...BY_HAND, outputs: [] },
      after: ['^build'],
    }),
  ),
  saves(
    'cache/finder-cached-generator-behind-a-commandless-build',
    generated({ generate: fromSchema, build: BY_HAND, after: ['^build'], schema: true }),
  ),
  saves(
    'cache/finder-cached-generator-in-a-project-with-no-build',
    generated({ generate: fromSchema, after: ['^build', '^generate'], schema: true }),
  ),
  defineCase({
    id: 'watch/finder-uncached-task-with-a-deleted-output',
    category: 'watch',
    kind: 'correctness',
    title: 'A watch that builds on generated files puts back one that was deleted',
    why: 'The build reads two generated files. One is deleted while the watch runs, then the build’s own source changes. A build made without the file is wrong, and must not be replayed later either.',
    from: FROM,
    workspace: {
      projects: {
        gen: {
          tasks: {
            build: {
              command: 'mkdir -p gen && cat schema > gen/a.txt && cat schema > gen/b.txt',
              inputs: ['schema'],
              outputs: ['gen/**'],
              cache: false,
            },
          },
          files: { schema: 's1\n', '.gitignore': 'gen/\n' },
        },
        app: {
          deps: ['gen'],
          tasks: {
            build: {
              command:
                'mkdir -p dist; cat src/a.txt ../gen/gen/a.txt ../gen/gen/b.txt > dist/o.txt || true',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': '1\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      {
        watch: 'build',
        phases: [
          { expect: { files: { [APP]: '1\ns1\ns1\n' } } },
          { sh: 'rm packages/gen/gen/b.txt', expect: {} },
          {
            write: { 'packages/app/src/a.txt': '2\n' },
            expect: { files: { [APP]: '2\ns1\ns1\n' } },
          },
        ],
      },
      { run: 'build', expect: { exit: 0, files: { [APP]: '2\ns1\ns1\n' } } },
    ],
  }),
  dotenv('watch/finder-ignored-env-link-edit-reruns', true),
  // The control: the same file, no link.
  dotenv('watch/finder-ignored-env-file-edit-reruns', false),
  linked('affected/finder-link-inside-a-linked-folder-selects-the-reader', true),
  // The control: the linked folder holds the file itself.
  linked('affected/finder-file-inside-a-linked-folder-selects-the-reader', false),
  watched('watch/finder-link-inside-a-linked-folder-reruns', true),
  watched('watch/finder-file-inside-a-linked-folder-reruns', false),
  upgraded('affected/finder-moved-current-link-selects-its-readers', 'affected', false),
  upgraded('watch/finder-moved-current-link-reruns', 'watch', false),
  // The controls: the package's own link moves.
  upgraded('affected/finder-moved-own-link-selects-its-reader', 'affected', true),
  upgraded('watch/finder-moved-own-link-reruns', 'watch', true),
  cameAndWent(
    'inputs/finder-file-added-and-gone-mid-run-not-replayed',
    "printf 'branch\\n' > src/b.txt",
    'rm src/b.txt',
    'A source file that comes and goes while a task reads it is not replayed',
  ),
  // The control: the branch changes a file both have.
  cameAndWent(
    'inputs/finder-file-edited-and-back-mid-run-not-replayed',
    "printf 'branch\\n' > src/a.txt",
    "printf 'main\\n' > src/a.txt",
    'A source file edited and put back while a task reads it is not replayed',
  ),
  watchedBack(
    'watch/finder-edit-undone-mid-cycle-reruns',
    "printf 'three\\n' > packages/a/src/a.txt",
    "printf 'two\\n' > packages/a/src/a.txt",
    'A watch runs again after an edit made and undone while it was running',
  ),
  watchedBack(
    'watch/finder-file-added-and-gone-mid-cycle-reruns',
    "printf 'three\\n' > packages/a/src/b.txt",
    'rm packages/a/src/b.txt',
    'A watch runs again after a file came and went while it was running',
  ),
  distRewritten(
    'cache/finder-output-two-packages-down-changed-mid-run-not-replayed',
    'A package two levels down, its build rewritten while an app bundles it, does not come back in the app',
    true,
  ),
  // The control: the app depends on the package itself.
  distRewritten(
    'cache/finder-direct-output-changed-mid-run-not-replayed',
    'A package’s build rewritten while an app bundles it does not come back in the app',
    false,
  ),
  serverEdited(
    'cache/finder-server-source-edited-mid-test-not-replayed',
    'A dev server’s source edited while a test runs against it: the test’s result does not come back for the old source',
    true,
  ),
  // The control: nobody edits.
  serverEdited(
    'cache/finder-server-source-unedited-mid-test',
    'A test against a dev server whose source nobody edits gives the same result again',
    false,
  ),
  linkedUnderEdited(
    'cache/finder-linked-folder-of-a-package-edited-mid-run-not-replayed',
    'A file behind a linked folder of a package, edited while an app builds on it, does not come back in the app',
    true,
  ),
  // The control: the folder is the package's own.
  linkedUnderEdited(
    'cache/finder-own-folder-of-a-package-edited-mid-run-not-replayed',
    'A package’s source edited while an app builds on it does not come back in the app',
    false,
  ),
  deletedWhileWaiting(
    'cache/finder-source-deleted-before-a-dependant-starts-not-replayed',
    'A package’s source deleted before an app builds on it, and restored later, is not missing from the app',
    false,
  ),
  // The control: nothing is deleted.
  deletedWhileWaiting(
    'cache/finder-source-kept-before-a-dependant-starts',
    'An app built on a package while another of its tasks runs gives the same build again',
    true,
  ),
  editedWhileProbed(
    'cache/finder-source-edited-while-a-runtime-input-answers-not-replayed',
    'A source edited while a runtime input answers, and put back, is not in the next build',
    false,
  ),
  // The control: nothing is edited.
  editedWhileProbed(
    'cache/finder-source-kept-while-a-runtime-input-answers',
    'A build keyed on a runtime input while another task of its package ends gives the same build again',
    true,
  ),
  defineCase({
    id: 'outputs/finder-clean-task-before-a-cached-build-leaves-the-build',
    category: 'outputs',
    kind: 'correctness',
    title: 'A build that depends on a clean task of another package is there after a cached run',
    why: 'Many repositories have one clean script that empties every build folder, and builds that run after it. When the build comes from the cache it must still land after the clean. Laid down first, it is deleted again, and a green run leaves no build to deploy.',
    from: FROM,
    workspace: {
      projects: {
        tools: {
          tasks: {
            clean: { command: 'sleep 0.5; rm -rf ../app/dist', inputs: ['keep'], cache: false },
          },
          files: { keep: 'k\n' },
        },
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              dependsOn: ['tools#clean'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP]: 'A\n' } } },
      { run: 'build', expect: { exit: 0, files: { [APP]: 'A\n' } } },
    ],
  }),
  defineCase({
    id: 'watch/finder-root-uncached-task-not-rerun-by-a-package-edit',
    category: 'watch',
    kind: 'efficiency',
    title: 'An edit in one package does not run an uncached task of the root again while watching',
    why: 'A generator at the root of the repository reads the schema and is not cached. Every save in a package that runs it again makes each cycle of the watch as slow as the generator, though nothing it reads changed.',
    from: FROM,
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            gen: { command: 'cat schema.txt > /dev/null', inputs: ['schema.txt'], cache: false },
          },
          files: { 'schema.txt': 's\n' },
        },
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              dependsOn: ['root#gen'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': '1\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      {
        watch: 'build',
        phases: [
          { expect: { files: { [APP]: '1\n' } } },
          {
            write: { 'packages/app/src/a.txt': '2\n' },
            expect: { ran: ['app#build'], notRan: ['root#gen'], files: { [APP]: '2\n' } },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'sandbox/finder-root-generator-into-a-package',
    category: 'sandbox',
    needs: ['sandbox'],
    kind: 'correctness',
    title: 'A build that reads what a sandboxed root generator writes is not the old one',
    why: 'A generator at the root of the repository writes a source file of a package, and the build of that package reads the file. After the schema changes, the generator writes a new file, and the build must be made from it. A build looked up before the generator ran is the old one, under a green run.',
    from: FROM,
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            gen: {
              command: 'cat schema.txt > packages/app/src/gen/o.txt',
              inputs: ['schema.txt'],
              cache: false,
              sandbox: { write: ['packages/app/src/gen/'] },
            },
          },
          files: { 'schema.txt': 's1\n' },
        },
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt src/gen/o.txt > dist/o.txt',
              dependsOn: ['root#gen'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
              dependencyInputs: false,
            },
          },
          files: { 'src/a.txt': 'a\n', 'src/gen/o.txt': 's1\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [APP]: 'a\ns1\n' } } },
      { write: { 'schema.txt': 's2\n' } },
      { run: 'build', expect: { exit: 0, files: { [APP]: 'a\ns2\n' } } },
    ],
  }),
  defineCase({
    id: 'cache/finder-server-for-cached-tests-not-started-behind-a-root-task',
    category: 'cache',
    kind: 'efficiency',
    title: 'A server only a cached test needs is not started when an uncached root task runs first',
    why: 'A server is started only to serve the tasks that need it. Here the only one replays from the cache, and a small task that is never cached runs before it. That task changes nothing the test reads, so the server still serves nobody, and booting it costs its whole start-up time on every run.',
    from: FROM,
    needs: ['persistent'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: { prep: { command: 'cat version.txt', inputs: ['version.txt'], cache: false } },
          files: { 'version.txt': '1\n' },
        },
        api: {
          tasks: {
            dev: {
              command: 'touch up; echo boot >> ../../boots.log; sleep 60',
              persistent: true,
              inputs: [],
            },
          },
        },
        web: {
          tasks: {
            e2e: {
              command:
                'until [ -e ../api/up ]; do sleep 0.05; done; mkdir -p dist && cat src/a.txt > dist/out.txt',
              dependsOn: ['api#dev', 'root#prep'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'web\n' },
        },
      },
    },
    steps: [
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, ran: ['api#dev', 'web#e2e'], within: 30 },
      },
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, notRan: ['api#dev', 'web#e2e'], within: 30 },
      },
    ],
  }),
  defineCase({
    id: 'cache/finder-server-for-cached-tests-not-started-behind-an-uncached-task',
    category: 'cache',
    kind: 'efficiency',
    title:
      'A server only a cached test needs is not started when an uncached task of its package runs first',
    why: 'A server is started only to serve the tasks that need it. Here the only one replays from the cache, and a small task that is never cached runs before it. That task changes nothing the test reads, so the server still serves nobody, and booting it costs its whole start-up time on every run.',
    from: FROM,
    needs: ['persistent'],
    workspace: {
      projects: {
        api: {
          tasks: {
            dev: {
              command: 'touch up; echo boot >> ../../boots.log; sleep 60',
              persistent: true,
              inputs: [],
            },
          },
        },
        web: {
          tasks: {
            prep: { command: 'cat src/a.txt', inputs: ['src/**'], cache: false },
            e2e: {
              command:
                'until [ -e ../api/up ]; do sleep 0.05; done; mkdir -p dist && cat src/a.txt > dist/out.txt',
              dependsOn: ['api#dev', 'prep'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'web\n' },
        },
      },
    },
    steps: [
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, ran: ['api#dev', 'web#e2e'], within: 30 },
      },
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, notRan: ['api#dev', 'web#e2e'], within: 30 },
      },
    ],
  }),
  defineCase({
    id: 'cache/finder-server-for-cached-tests-not-started-behind-a-root-output',
    category: 'cache',
    kind: 'efficiency',
    title:
      'A server only a cached test needs is not started when a cached build before it writes to the root',
    why: 'A server is started only to serve the tasks that need it. Here everything replays from the cache, so nothing needs it. One of the replayed builds puts its files in a shared folder at the root of the repository. That folder has nothing to do with the test or the server, and booting the server costs its whole start-up time on every run.',
    from: FROM,
    needs: ['persistent'],
    workspace: {
      projects: {
        api: {
          tasks: {
            dev: {
              command: 'touch up; echo boot >> ../../boots.log; sleep 60',
              persistent: true,
              inputs: [],
            },
          },
        },
        lib: {
          tasks: {
            build: {
              command:
                'mkdir -p ../../dist/packages/lib && cp src/a.txt ../../dist/packages/lib/o.txt',
              inputs: ['src/**'],
              outputs: [],
              rootOutputs: ['dist/packages/lib/**'],
            },
          },
          files: { 'src/a.txt': 'lib\n' },
        },
        web: {
          tasks: {
            e2e: {
              command:
                'until [ -e ../api/up ]; do sleep 0.05; done; mkdir -p dist && cat src/a.txt > dist/out.txt',
              dependsOn: ['api#dev', 'lib#build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'web\n' },
        },
      },
    },
    steps: [
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, ran: ['api#dev', 'web#e2e'], within: 30 },
      },
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, notRan: ['api#dev', 'web#e2e'], within: 30 },
      },
    ],
  }),
  defineCase({
    id: 'inputs/finder-non-utf8-root-input-behind-an-uncached-task',
    category: 'inputs',
    kind: 'correctness',
    title: 'An edit to a root input whose name is not UTF-8 is seen behind an uncached task too',
    why: 'A file from an old system may carry a name that is not UTF-8. It is an input like any other. A tool that refuses it on one run and leaves it out on the next replays the old build after an edit, with no word about it.',
    from: FROM,
    workspace: {
      projects: {
        tools: { tasks: { prep: { command: 'true', inputs: [], cache: false } } },
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../../shared/* > dist/all',
              dependsOn: ['tools#prep'],
              inputs: ['src/**'],
              rootInputs: ['shared/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/i': '1' },
        },
      },
      files: { 'shared/ok': 'o' },
    },
    // A tool may refuse such a name, on every run: then nothing is built.
    steps: [
      { sh: `printf bad1 > "shared/$(printf 'x\\377y')" && git add -A && git commit -qm bad` },
      { run: 'build', projects: ['a'], expect: {} },
      { sh: `printf bad2 > "shared/$(printf 'x\\377y')"` },
      { run: 'build', projects: ['a'], expect: {} },
      { sh: 'test "$(cat packages/a/dist/all 2>/dev/null)" != obad1' },
    ],
  }),
  defineCase({
    id: 'outputs/finder-replay-keeps-an-edit-to-a-committed-page-a-root-task-updates',
    category: 'outputs',
    kind: 'correctness',
    title: 'A replay does not undo an edit to a committed page that is both input and output',
    why: 'A docs task often rewrites the generated part of a committed page and keeps the part written by hand. The page is among its inputs, so an edit is a new input. A tool that leaves it out replays the old page over the edit, and an edit that was not committed is lost.',
    from: FROM,
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            docs: {
              command:
                't=$(tail -n +2 docs/api.md) && printf "%s\\n%s\\n" "$(cat src/v)" "$t" > docs/api.md',
              inputs: ['src/**', 'docs/**'],
              rootOutputs: ['docs/api.md'],
            },
          },
          files: { 'src/v': 'v1\n', 'docs/api.md': 'v1\nfirst\n' },
        },
        a: { files: { 'src/i': '1' } },
      },
    },
    steps: [
      {
        run: 'docs',
        projects: ['root'],
        expect: { exit: 0, files: { 'docs/api.md': 'v1\nfirst\n' } },
      },
      {
        run: 'docs',
        projects: ['root'],
        expect: { exit: 0, files: { 'docs/api.md': 'v1\nfirst\n' } },
      },
      { write: { 'docs/api.md': 'v1\nedited\n' } },
      {
        run: 'docs',
        projects: ['root'],
        expect: { exit: 0, files: { 'docs/api.md': 'v1\nedited\n' } },
      },
    ],
  }),
  defineCase({
    id: 'outputs/finder-node-modules-inside-a-root-output-come-back',
    category: 'outputs',
    kind: 'correctness',
    title:
      'The node_modules a build puts inside its folder at the repository root come back with it',
    why: 'A server build puts the packages it needs in a `node_modules` folder inside its output, as Next standalone and Nuxt do. Here the output is `dist/apps/web` at the root of the repository. A replay that leaves that folder out hands over a server that cannot start, or one that runs with the packages of another build.',
    from: FROM,
    workspace: {
      projects: {
        web: {
          tasks: {
            build: {
              command:
                'd=../../dist/apps/web/server && mkdir -p $d/node_modules/dep && cp src/a.txt $d/node_modules/dep/index.txt && cp src/a.txt $d/app.txt',
              inputs: ['src/**'],
              outputs: [],
              rootOutputs: ['dist/apps/web/**'],
            },
          },
          files: { 'src/a.txt': 'v1\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/web/src/a.txt': 'v2\n' } },
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/web/src/a.txt': 'v1\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: {
            'dist/apps/web/server/app.txt': 'v1\n',
            'dist/apps/web/server/node_modules/dep/index.txt': 'v1\n',
          },
        },
      },
    ],
  }),
  defineCase({
    id: 'affected/finder-new-package-spares-packages-behind-a-root-task',
    category: 'affected',
    kind: 'efficiency',
    title: 'Adding a package does not select the packages that wait for a task of the root',
    why: 'Every test here waits for a small check at the root of the repository. Adding a package changes nothing that check reads, nor anything the other packages read. A tool that counts the root as changed runs the tests of the whole repository for one new package.',
    from: FROM,
    needs: ['affected'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: { check: { command: 'cat conf/rules', inputs: ['conf/**'], cache: false } },
          files: { 'conf/rules': 'r\n' },
        },
        a: {
          tasks: {
            test: { command: 'cat src/a.txt', dependsOn: ['root#check'], inputs: ['src/**'] },
          },
          files: { 'src/a.txt': 'a\n' },
        },
        b: {
          tasks: {
            test: { command: 'cat src/a.txt', dependsOn: ['root#check'], inputs: ['src/**'] },
          },
          files: { 'src/a.txt': 'b\n' },
        },
      },
    },
    steps: [
      // As most repositories list their members: a new one edits no root file.
      {
        sh: `sed -i -z 's#"workspaces": *\\[[^]]*\\]#"workspaces": ["packages/*"]#' package.json && grep -q 'packages/[*]' package.json`,
      },
      { install: true },
      { commit: 'members' },
      {
        write: {
          'packages/c/package.json': '{ "name": "c", "version": "0.0.0", "private": true }\n',
          'packages/c/src/a.txt': 'c\n',
        },
      },
      { install: true },
      {
        configure: (ws) => ({
          ...ws,
          projects: {
            ...ws.projects,
            c: {
              tasks: {
                test: { command: 'cat src/a.txt', dependsOn: ['root#check'], inputs: ['src/**'] },
              },
            },
          },
        }),
      },
      { commit: 'c' },
      {
        affected: 'test',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['c#test'], notRan: ['a#test', 'b#test'] },
      },
    ],
  }),
]
