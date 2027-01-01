// What a run does with work around it: a generator, a server, an editor or
// another task that changes what a cached build reads while the run goes.
import { defineCase, MEET, type TaskSpec, type WorkspaceSpec } from '../src/spec.ts'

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

const FROM = ['noop-behind-generator']

const reaches = (id: string, workspace: WorkspaceSpec) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title: 'A build made from source an uncached task has just rewritten is not an old one',
    why: 'The generator reads a schema that lives outside the workspace, so it runs every time. When it writes new source, everything built from that source must be built from the new bytes. A project without a command of its own between the two changes nothing about that.',
    from: FROM,
    needs: ['uncached-task'],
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

const BY_HAND: TaskSpec = { dependsOn: ['^build', 'generate'], inputs: ['**'] }

const hold = (mark: string) =>
  `i=0; while [ ! -e ../../${MEET}/${mark} ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done`

/** app bundles lib, reached directly or through mid; an uncached task rewrites lib's dist while app builds. */
const distRewritten = (id: string, title: string, deep: boolean) =>
  defineCase({
    id,
    category: 'cache',
    kind: 'correctness',
    title,
    why: deep
      ? 'Where a package’s built files are kept in git, a `git checkout` or a `git stash` in another terminal writes the old ones back while an app further up bundles them. A bundler follows imports, so it also reads packages its own package never names. Stored, the app comes back later with files no build of that package made.'
      : 'A development build started in another terminal, or a checkout, can rewrite a package’s built files while an app bundles them. Stored, the app comes back later with files no build of that package made.',
    from: ['upstream-output-moved'],
    needs: ['uncached-task'],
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
          files: deep
            ? { 'src/a.txt': 'A\n', 'dist/o.txt': 'DEV\n' }
            : { 'src/a.txt': 'A\n', '.gitignore': 'dist/\n' },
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
              command: `mkdir -p ../../${MEET} && ${hold('started')} && ${deep ? 'git checkout -q -- ../lib/dist' : "printf 'DEV\\n' > ../lib/dist/o.txt"} && touch ../../${MEET}/changed`,
              cache: false,
            },
          },
        },
      },
    },
    steps: [
      ...(deep ? [{ sh: 'git add -f packages/lib/dist && git commit -qm dist' }] : []),
      { run: 'build', expect: { orFailed: true, exit: 0, files: { [APP]: 'DEV\n' } } },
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
    needs: ['uncached-task'],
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
      { run: 'build', expect: { orFailed: true, exit: 0, files: { [APP]: '1\nMID\n' } } },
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
    needs: ['uncached-task'],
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
      {
        run: 'build',
        expect: { orFailed: !kept, exit: 0, files: { [APP]: kept ? '1\nA\nB\n' : '1\nA\n' } },
      },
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
    needs: ['runtime-inputs', 'uncached-task'],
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
    needs: ['persistent', 'uncached-task'],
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
      {
        run: 'e2e',
        expect: { orFailed: edited, exit: 0, files: { [APP]: edited ? 'new\n' : 'old\n' } },
      },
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
    'cache/uncached-generator-behind-a-commandless-build',
    generated({ generate: fromOutside, build: BY_HAND, after: ['^build'] }),
  ),
  reaches(
    'cache/uncached-generator-in-a-project-with-no-build',
    generated({ generate: fromOutside, after: ['^build', '^generate'] }),
  ),
  // The control: the same task with a command. vx builds v2.
  reaches(
    'cache/uncached-generator-behind-a-build-with-a-command',
    generated({
      generate: fromOutside,
      build: { command: 'true', ...BY_HAND, outputs: [] },
      after: ['^build'],
    }),
  ),
  saves(
    'cache/cached-generator-behind-a-commandless-build',
    generated({ generate: fromSchema, build: BY_HAND, after: ['^build'], schema: true }),
  ),
  saves(
    'cache/cached-generator-in-a-project-with-no-build',
    generated({ generate: fromSchema, after: ['^build', '^generate'], schema: true }),
  ),
  distRewritten(
    'cache/output-two-packages-down-changed-mid-run-not-replayed',
    'A package two levels down, its build rewritten while an app bundles it, does not come back in the app',
    true,
  ),
  // The control: the app depends on the package itself.
  distRewritten(
    'cache/direct-output-changed-mid-run-not-replayed',
    'A package’s build rewritten while an app bundles it does not come back in the app',
    false,
  ),
  serverEdited(
    'cache/server-source-edited-mid-test-not-replayed',
    'A dev server’s source edited while a test runs against it: the test’s result does not come back for the old source',
    true,
  ),
  // The control: nobody edits.
  serverEdited(
    'cache/server-source-unedited-mid-test',
    'A test against a dev server whose source nobody edits gives the same result again',
    false,
  ),
  linkedUnderEdited(
    'cache/linked-folder-of-a-package-edited-mid-run-not-replayed',
    'A file behind a linked folder of a package, edited while an app builds on it, does not come back in the app',
    true,
  ),
  // The control: the folder is the package's own.
  linkedUnderEdited(
    'cache/own-folder-of-a-package-edited-mid-run-not-replayed',
    'A package’s source edited while an app builds on it does not come back in the app',
    false,
  ),
  deletedWhileWaiting(
    'cache/source-deleted-before-a-dependant-starts-not-replayed',
    'A package’s source deleted before an app builds on it, and restored later, is not missing from the app',
    false,
  ),
  // The control: nothing is deleted.
  deletedWhileWaiting(
    'cache/source-kept-before-a-dependant-starts',
    'An app built on a package while another of its tasks runs gives the same build again',
    true,
  ),
  editedWhileProbed(
    'cache/source-edited-while-a-runtime-input-answers-not-replayed',
    'A source edited while a runtime input answers, and put back, is not in the next build',
    false,
  ),
  // The control: nothing is edited.
  editedWhileProbed(
    'cache/source-kept-while-a-runtime-input-answers',
    'A build keyed on a runtime input while another task of its package ends gives the same build again',
    true,
  ),
  defineCase({
    id: 'outputs/clean-task-before-a-cached-build-leaves-the-build',
    category: 'outputs',
    kind: 'correctness',
    title: 'A build that depends on a clean task of another package is there after a cached run',
    why: 'Many repositories have one clean script that empties every build folder, and builds that run after it. When the build comes from the cache it must still land after the clean. Laid down first, it is deleted again, and a green run leaves no build to deploy.',
    from: ['overlapping-outputs'],
    needs: ['uncached-task'],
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
    id: 'cache/server-for-cached-tests-not-started-behind-a-root-task',
    category: 'cache',
    kind: 'efficiency',
    title: 'A server only a cached test needs is not started when an uncached root task runs first',
    why: 'A server is started only to serve the tasks that need it. Here the only one replays from the cache, and a small task that is never cached runs before it. That task changes nothing the test reads, so the server still serves nobody, and booting it costs its whole start-up time on every run.',
    from: ['held-servers'],
    needs: ['persistent', 'uncached-task'],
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
    id: 'cache/server-for-cached-tests-not-started-behind-an-uncached-task',
    category: 'cache',
    kind: 'efficiency',
    title:
      'A server only a cached test needs is not started when an uncached task of its package runs first',
    why: 'A server is started only to serve the tasks that need it. Here the only one replays from the cache, and a small task that is never cached runs before it. That task changes nothing the test reads, so the server still serves nobody, and booting it costs its whole start-up time on every run.',
    from: ['held-servers'],
    needs: ['persistent', 'uncached-task'],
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
    id: 'cache/server-behind-a-group-for-cached-tests-not-started',
    category: 'cache',
    kind: 'efficiency',
    title:
      'A server reached through a group is not started when the only test that needs it replays',
    why: 'A group names what a test needs, often a whole stack. The test replays from the cache, so the server behind the group serves nobody, and booting it costs its whole start-up time on every run.',
    from: ['held-server-under-idle'],
    needs: ['persistent', 'uncached-task'],
    workspace: {
      projects: {
        api: {
          tasks: {
            dev: {
              command: 'touch up; echo boot >> ../../boots.log; sleep 60',
              persistent: true,
              inputs: [],
            },
            stack: { dependsOn: ['dev'] },
          },
        },
        web: {
          tasks: {
            prep: { command: 'cat src/a.txt', inputs: ['src/**'], cache: false },
            e2e: {
              command:
                'until [ -e ../api/up ]; do sleep 0.05; done; mkdir -p dist && cat src/a.txt > dist/out.txt',
              dependsOn: ['api#stack', 'prep'],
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
    id: 'cache/server-behind-a-server-for-cached-tests-not-started',
    category: 'cache',
    kind: 'efficiency',
    title: 'A server only another server needs is not started when the test behind both replays',
    why: 'A web server needs its API server, and one test needs the web server. The test replays from the cache, so both servers serve nobody, and booting either costs its whole start-up time on every run.',
    from: ['held-server-under-idle'],
    needs: ['persistent', 'uncached-task'],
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
        ui: {
          tasks: {
            dev: {
              command: 'touch up; echo boot >> ../../boots.log; sleep 60',
              persistent: true,
              inputs: [],
              dependsOn: ['api#dev'],
            },
          },
        },
        web: {
          tasks: {
            prep: { command: 'cat src/a.txt', inputs: ['src/**'], cache: false },
            e2e: {
              command:
                'until [ -e ../ui/up ]; do sleep 0.05; done; mkdir -p dist && cat src/a.txt > dist/out.txt',
              dependsOn: ['ui#dev', 'prep'],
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
        expect: { exit: 0, ran: ['api#dev', 'ui#dev', 'web#e2e'], within: 30 },
      },
      {
        run: 'e2e',
        projects: ['web'],
        expect: { exit: 0, notRan: ['api#dev', 'ui#dev', 'web#e2e'], within: 30 },
      },
    ],
  }),
  defineCase({
    id: 'cache/server-for-cached-tests-keyed-on-a-tool-version-not-started',
    category: 'cache',
    kind: 'efficiency',
    title:
      'A server only a cached test needs is not started when the test is keyed on a tool version',
    why: 'An end-to-end test pins the version of its tool in its key. Nothing changed, the version included, so the test replays and the server serves nobody. Asked about the version only after the server is up, the runner starts it for nothing, and booting it costs its whole start-up time on every run.',
    from: ['held-server-under-idle'],
    needs: ['persistent', 'runtime-inputs'],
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
            e2e: {
              command:
                'until [ -e ../api/up ]; do sleep 0.05; done; mkdir -p dist && cat src/a.txt > dist/out.txt',
              dependsOn: ['api#dev'],
              inputs: ['src/**'],
              runtime: ['echo v1'],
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
    id: 'outputs/second-writer-of-a-folder-saves-no-earlier-files',
    category: 'outputs',
    kind: 'correctness',
    title: 'A task that adds to a folder another task fills saves only what this build made',
    why: 'Docs add one page per source file to the dist the build filled. After a page is renamed, the old page lies there from the last run. Saved with the new ones, it comes back on every machine, while a clean checkout never makes it.',
    from: ['outputs-start-state'],
    workspace: {
      sharedOutputs: true,
      projects: {
        app: {
          tasks: {
            compile: {
              command: 'mkdir -p dist && cat src/a.txt > dist/a.js',
              inputs: ['src/**'],
              outputs: ['dist/a.js'],
            },
            build: {
              command:
                'mkdir -p dist/docs && for f in pages/*; do cp $f dist/docs/$(basename $f).html; done',
              dependsOn: ['compile'],
              inputs: ['pages/**'],
              outputs: ['dist/docs/**'],
            },
          },
          files: {
            'src/a.txt': 'a\n',
            'pages/keep': 'k\n',
            'pages/old': 'o\n',
            '.gitignore': 'dist/\n',
          },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/app/dist/docs/old.html': 'o\n' } } },
      { write: { 'packages/app/pages/old': null, 'packages/app/pages/new': 'o\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: {
            'packages/app/dist/docs/old.html': null,
            'packages/app/dist/docs/new.html': 'o\n',
          },
        },
      },
      { sh: 'rm -rf packages/app/dist' },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: {
            'packages/app/dist/docs/old.html': null,
            'packages/app/dist/docs/new.html': 'o\n',
          },
        },
      },
    ],
  }),
  defineCase({
    id: 'outputs/task-between-two-writers-sees-only-the-first-ones-files',
    category: 'outputs',
    kind: 'correctness',
    title: 'A test between two tasks that fill one folder never sees the later task’s old files',
    why: 'The build fills dist, the test reads it, and the type step adds declarations after the test passed. When only the test changes, the declarations of the last run still lie in dist. A test that sees them can pass here, be saved as passed, and fail on a clean checkout.',
    from: ['outputs-start-state'],
    workspace: {
      sharedOutputs: true,
      projects: {
        app: {
          tasks: {
            compile: {
              command: 'mkdir -p dist && cat src/a.txt > dist/a.js',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            test: {
              command: 'mkdir -p seen && ls dist > seen/o.txt',
              dependsOn: ['compile'],
              inputs: ['test/**'],
              outputs: ['seen/**'],
            },
            build: {
              command: 'cat src/a.txt > dist/a.d.ts',
              dependsOn: ['compile', 'test'],
              inputs: ['src/**'],
              outputs: ['dist/a.d.ts'],
            },
          },
          files: { 'src/a.txt': 'a\n', 'test/t.txt': '1\n', '.gitignore': 'dist/\nseen/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/app/seen/o.txt': 'a.js\n' } } },
      { write: { 'packages/app/test/t.txt': '2\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: { 'packages/app/seen/o.txt': 'a.js\n', 'packages/app/dist/a.d.ts': 'a\n' },
        },
      },
    ],
  }),
  defineCase({
    id: 'outputs/retry-starts-from-the-files-the-first-attempt-found',
    category: 'outputs',
    kind: 'correctness',
    title: 'A retry finds its dependency’s files as they were, not as the failed attempt left them',
    why: 'A step that edits the built files in place fails halfway and is tried again. If the second attempt starts on half-edited files, the edit is applied twice, the attempt passes, and that result is saved for everyone.',
    from: ['outputs-start-state'],
    needs: ['retries', 'shared-output-kept'],
    workspace: {
      sharedOutputs: true,
      projects: {
        app: {
          tasks: {
            compile: {
              command: 'mkdir -p dist && cat src/a.txt > dist/a.js',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            build: {
              command:
                'echo banner >> dist/a.js && { [ -e ../../../outside/tried ] || { touch ../../../outside/tried; exit 1; }; }',
              dependsOn: ['compile'],
              inputs: ['banner.txt'],
              outputs: ['dist/**'],
              retries: 1,
            },
          },
          files: { 'src/a.txt': 'a\n', 'banner.txt': 'b\n', '.gitignore': 'dist/\n' },
        },
      },
      outside: { note: 'x\n' },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/app/dist/a.js': 'a\nbanner\n' } } },
      { sh: 'rm -rf packages/app/dist' },
      { run: 'build', expect: { exit: 0, files: { 'packages/app/dist/a.js': 'a\nbanner\n' } } },
    ],
  }),
  defineCase({
    id: 'outputs/unsaved-run-starts-from-the-committed-output',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A task that adds to a committed file writes the same file on every run that saves nothing',
    why: 'The task appends to a file git tracks, and these runs save nothing, as a pull request’s may. A clean checkout gives the committed line and the added one. Started on what its last run left, each run adds the line again, and the file never matches the one CI makes.',
    from: ['outputs-start-state'],
    workspace: {
      projects: {
        app: {
          tasks: {
            build: {
              command: 'cat src/a.txt >> log/list.txt',
              inputs: ['src/**'],
              outputs: ['log/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', 'log/list.txt': 'base\n' },
        },
      },
    },
    steps: [
      {
        run: 'build',
        readOnlyCache: true,
        expect: { exit: 0, files: { 'packages/app/log/list.txt': 'base\na\n' } },
      },
      {
        run: 'build',
        readOnlyCache: true,
        expect: { exit: 0, files: { 'packages/app/log/list.txt': 'base\na\n' } },
      },
    ],
  }),
  defineCase({
    id: 'graph/packages-that-share-dependencies-forty-deep',
    category: 'graph',
    kind: 'correctness',
    title: 'Forty packages that share dependencies, and build nothing themselves, end at once',
    why: 'Source-only packages have a build that only waits for the builds before it. Each depends on the three before it, so the paths from the last to the first are more than a billion. A tool that follows each path never ends.',
    from: ['nested-group-diamonds'],
    workspace: {
      projects: {
        ...Object.fromEntries(
          Array.from({ length: 40 }, (_, i) => [
            `p${String(i)}`,
            {
              deps: [i - 1, i - 2, i - 3].filter((j) => j >= 0).map((j) => `p${String(j)}`),
              tasks: { build: { dependsOn: ['^build'] } },
            },
          ]),
        ),
        app: {
          deps: ['p39', 'p38'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', projects: ['app'], expect: { exit: 0, within: 30, files: { [APP]: 'a\n' } } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, within: 30, notRan: ['app#build'], files: { [APP]: 'a\n' } },
      },
    ],
  }),
  defineCase({
    id: 'cache/build-after-a-generator-in-another-package-saved',
    category: 'cache',
    kind: 'efficiency',
    title: 'An app built after a generator that writes into another package is saved',
    why: 'API clients and types are often made by the schema’s package and written into the sources of the client’s package. The app that uses the client waits for the generator, so its build reads the new files. That build is good, and the next run with nothing changed must reuse it. A runner that took note of the client’s files before the generator wrote them builds the app again.',
    from: ['default-build-order'],
    workspace: {
      projects: {
        schema: {
          tasks: {
            gen: {
              command: 'mkdir -p ../client/src && cat schema.txt > ../client/src/gen.txt',
              inputs: ['schema.txt'],
              outputs: [],
              rootOutputs: ['packages/client/src/gen.txt'],
            },
          },
          files: { 'schema.txt': '1\n' },
        },
        client: { files: { 'src/gen.txt': '1\n' } },
        app: {
          deps: ['client'],
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../client/src/gen.txt > dist/o.txt',
              dependsOn: ['^build', 'schema#gen'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', projects: ['app'], expect: { exit: 0, files: { [APP]: '1\n' } } },
      { run: 'build', projects: ['app'], expect: { exit: 0, notRan: ['app#build'] } },
      { write: { 'packages/schema/schema.txt': '2\n' } },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, ran: ['app#build'], files: { [APP]: '2\n' } },
      },
      {
        run: 'build',
        projects: ['app'],
        expect: { exit: 0, notRan: ['app#build'], files: { [APP]: '2\n' } },
      },
    ],
  }),
]
