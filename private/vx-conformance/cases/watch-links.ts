// Watch over what a save really changes: links and the folders they lead to,
// files git ignores, generated files, an edit undone, a server that stays up.
import type { TaskSpec, WatchPhase, WorkspaceSpec } from '../src/spec.ts'
import { defineCase } from '../src/spec.ts'
import { CONCAT, out } from './shapes.ts'

const OUT = out('app')

const build = (command = CONCAT, inputs = ['src/**']): TaskSpec => ({
  command,
  inputs,
  outputs: ['dist/**'],
})

/** `app` builds `read` into its output. */
const reads = (read: string, files: Record<string, string>, inputs?: string[]): WorkspaceSpec => ({
  projects: {
    app: {
      tasks: {
        build: build(
          `mkdir -p dist && { cat ${read} 2>/dev/null || echo none; } > dist/out.txt`,
          inputs,
        ),
      },
      files: { 'src/a.txt': 'a1\n' },
    },
  },
  files,
})

/** A save, and the build that must follow it. */
const then = (sh: string, text: string): WatchPhase => ({
  sh,
  expect: { ran: ['app#build'], files: { [OUT]: `${text}\n` } },
})

const waitFor = (file: string): string =>
  `i=0; while [ ! -f ${file} ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i+1)); done`

const SERVER =
  'echo s >> starts.txt; trap "echo x > stopped.txt; exit 0" TERM INT; echo Listening; sleep 600 & wait'

export default [
  defineCase({
    id: 'watch/linked-folder-replaced-still-watched',
    category: 'watch',
    kind: 'correctness',
    title: 'Edits behind a source link are still heard after the linked folder was replaced',
    why: 'A generator that clears its folder, or a branch switch, takes the shared folder away and puts another in its place. The link still leads there, so the next save in it changes the build. A watch that listens to the folder that went stays green on the old output until someone restarts it.',
    from: ['watch-linked-replaced'],
    workspace: reads('src/l/x.txt', { 'shared/x.txt': 'v1\n' }),
    steps: [
      { link: { 'packages/app/src/l': '../../../shared' } },
      { commit: 'link' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'v1\n' } } },
          then('cp -r shared new; echo v2 > new/x.txt; mv shared .home/old; mv new shared', 'v2'),
          then('echo v3 > shared/x.txt', 'v3'),
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/folder-made-again-beside-its-link',
    category: 'watch',
    kind: 'correctness',
    title: 'Edits in a source folder made again are heard when a link beside it leads there',
    why: 'A project often keeps a `latest` link beside the versions it names. The version folder is generated again, and the next save in it must build as it does without the link. A watch that goes deaf there gives no sign: it says it is watching and serves the old build.',
    from: ['watch-linked-replaced'],
    workspace: reads('src/v1/x.txt', { 'packages/app/src/v1/x.txt': 'v1\n' }),
    steps: [
      { link: { 'packages/app/src/latest': 'v1' } },
      { commit: 'link' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'v1\n' } } },
          then('cd packages/app/src; rm -r v1; mkdir v1; echo v2 > v1/x.txt', 'v2'),
          then('echo v3 > packages/app/src/v1/x.txt', 'v3'),
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/link-target-made-later-reruns',
    category: 'watch',
    kind: 'correctness',
    title: 'The file a source link leads to is heard when it is made after the watch started',
    why: 'A package commits a link to a file each developer makes, such as a local config. The watch is already running when they make it. From then on the build reads the file, so making it and editing it are both edits. Unheard, the build keeps the output of the missing file.',
    from: ['watch-linked-replaced'],
    workspace: reads('src/l', {}),
    steps: [
      { link: { 'packages/app/src/l': '../../../conf/x.txt' } },
      { commit: 'link' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'none\n' } } },
          then('mkdir conf; echo v1 > conf/x.txt', 'v1'),
          then('echo v2 > conf/x.txt', 'v2'),
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/moved-shared-link-reruns-its-readers',
    category: 'watch',
    kind: 'correctness',
    title: 'A shared `current` link moved to another version reruns the packages that link to it',
    why: 'Packages link to one shared `current`, so an upgrade moves one link. The build then reads other files, though no file in the package changed. A watch that listens only where the link led when it started stays green on the old version.',
    from: ['watch-linked-replaced'],
    workspace: reads('src/l/x.txt', { 'shared/v1/x.txt': 'v1\n', 'shared/v2/x.txt': 'v2\n' }),
    steps: [
      { link: { 'packages/app/src/l': '../../../shared/current', 'shared/current': 'v1' } },
      { commit: 'links' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'v1\n' } } },
          then('ln -s v2 shared/next; mv -T shared/next shared/current', 'v2'),
          then('echo v3 > shared/v2/x.txt', 'v3'),
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/link-inside-a-linked-folder-reruns',
    category: 'watch',
    kind: 'correctness',
    title: 'An edit is heard behind a link that lies in a linked source folder',
    why: 'Shared folders are often made of links themselves. The task opens the file through its own folder, so the file is its input however many links lead there. A watch that follows only the first link misses the save, and the output stays on the old text.',
    from: ['watch-linked-input'],
    workspace: reads('src/cfg/base.txt', {
      'shared/cfg/own.txt': 'o\n',
      'shared/base.txt': 'v1\n',
    }),
    steps: [
      {
        link: {
          'packages/app/src/cfg': '../../../shared/cfg',
          'shared/cfg/base.txt': '../base.txt',
        },
      },
      { commit: 'links' },
      {
        watch: 'build',
        phases: [{ expect: { files: { [OUT]: 'v1\n' } } }, then('echo v2 > shared/base.txt', 'v2')],
      },
    ],
  }),
  defineCase({
    id: 'watch/ignored-link-an-input-names-reruns',
    category: 'watch',
    kind: 'correctness',
    title: 'Editing the root .env a package links to reruns the task that names it as input',
    why: 'The package lists `.env` in its inputs, and `.env` is a git-ignored link to the one at the root. An edit of that file changes the build. Whether git tracks the link says nothing about whether the task reads it, and the user saves the file expecting the build to follow.',
    from: ['watch-linked-input'],
    workspace: reads('.env', { '.env': 'A=1\n', '.gitignore': '.env\n' }, ['src/**', '.env']),
    steps: [
      { link: { 'packages/app/.env': '../../.env' } },
      {
        watch: 'build',
        phases: [{ expect: { files: { [OUT]: 'A=1\n' } } }, then('echo A=2 > .env', 'A=2')],
      },
    ],
  }),
  defineCase({
    id: 'watch/deleted-output-of-an-uncached-task-comes-back',
    category: 'watch',
    kind: 'correctness',
    title: 'A build that reads generated files does not run without one that was deleted',
    why: 'An uncached generator writes two files and the build reads both. One is deleted while the watch runs, then the build’s own source is saved. Skipping the generator because its sources stand still builds the app without the file, under a green run.',
    from: ['watch-reach'],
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
              ...build(
                'mkdir -p dist; cat src/a.txt ../gen/gen/a.txt ../gen/gen/b.txt > dist/out.txt || true',
              ),
              dependsOn: ['^build'],
            },
          },
          files: { 'src/a.txt': 'a1\n' },
        },
      },
    },
    steps: [
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'a1\ns1\ns1\n' } } },
          { sh: 'rm packages/gen/gen/b.txt', expect: {} },
          {
            write: { 'packages/app/src/a.txt': 'a2\n' },
            expect: { files: { [OUT]: 'a2\ns1\ns1\n' } },
          },
        ],
      },
      { run: 'build', expect: { exit: 0, files: { [OUT]: 'a2\ns1\ns1\n' } } },
    ],
  }),
  defineCase({
    id: 'watch/edit-undone-during-the-run-reruns',
    category: 'watch',
    kind: 'correctness',
    title: 'A task that read an edit undone while it ran runs again',
    why: 'Saving an edit and undoing it while a test runs is everyday work. The test read the version that is gone, so its result belongs to no file on disk. Without another run the watch shows a pass or a failure for code nobody has.',
    from: ['watch-loop-edit-undone'],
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
            sh: `sleep 1; touch .home/arm; echo two > packages/a/src/a.txt; ${waitFor('.home/started')}; sleep 0.3; echo three > packages/a/src/a.txt; touch .home/there; ${waitFor('.home/read')}`,
            expect: { files: { 'packages/a/seen.txt': 'three\n' }, inFlight: true },
          },
          {
            sh: 'echo two > packages/a/src/a.txt; touch .home/back',
            expect: { files: { 'packages/a/seen.txt': 'two\n' } },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/edit-undone-during-the-first-run-reruns',
    category: 'watch',
    kind: 'correctness',
    title: 'A task that failed on an edit undone while the first run went on runs again',
    why: 'The first run of a watch is often the longest, and people keep typing under it. The check failed on a version that was undone before it ended. No file differs from the commit any more, so the watch must remember the edit itself, or it shows a failure for code nobody has until the next save.',
    from: ['watch-missed-edits'],
    workspace: {
      projects: {
        a: {
          tasks: {
            check: {
              command: `if [ ! -e began.txt ]; then echo 1 > began.txt; ${waitFor('../../.home/there')}; grep -q good src/a.txt; s=$?; touch ../../.home/read; ${waitFor('../../.home/back')}; exit $s; fi; cat src/a.txt > seen.txt`,
              inputs: ['src/**'],
              outputs: ['seen.txt'],
            },
          },
          files: { 'src/a.txt': 'good\n', '.gitignore': 'began.txt\nseen.txt\n' },
        },
      },
    },
    steps: [
      {
        watch: 'check',
        phases: [
          { expect: { files: { 'packages/a/began.txt': '1\n' }, inFlight: true } },
          {
            sh: `echo bad > packages/a/src/a.txt; touch .home/there; ${waitFor('.home/read')}; echo good > packages/a/src/a.txt; touch .home/back`,
            expect: { files: { 'packages/a/seen.txt': 'good\n' } },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/link-through-node-modules-back-reruns',
    category: 'watch',
    kind: 'correctness',
    title: 'Edits behind a link into node_modules are heard once its folder is back',
    why: 'A source folder can link to files of a package, and the package in node_modules is itself a link. A branch switch or an install takes the folder away for a moment. When it is back the build reads it again, so its return and each later save in it are edits.',
    from: ['watch-missed-edits'],
    workspace: reads('src/l/x.txt', {
      'shared/in/x.txt': 'v1\n',
      '.gitignore': 'node_modules\n.home\ndist\n',
    }),
    steps: [
      {
        link: {
          'packages/app/node_modules/shared': '../../../shared',
          'packages/app/src/l': '../node_modules/shared/in',
        },
      },
      { commit: 'link' },
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'v1\n' } } },
          then('mv shared .home/away', 'none'),
          { sh: 'mv .home/away shared', expect: { files: { [OUT]: 'v1\n' } } },
          then('echo v2 > shared/in/x.txt', 'v2'),
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/output-carved-from-a-shared-folder-does-not-loop',
    category: 'watch',
    kind: 'efficiency',
    title: 'Two tasks that share a build folder rerun nothing on their own output',
    why: 'One task writes the types into `build/types`, another writes the rest of `build` and leaves the types out. Git does not ignore the folder. What either task writes is its declared output, never an edit. A watch that takes it for one builds twice after each save, or without end.',
    from: ['watch-rules'],
    workspace: {
      projects: {
        app: {
          tasks: {
            types: {
              command: 'mkdir -p build/types && cat src/a.txt > build/types/a.txt',
              inputs: ['src/**'],
              outputs: ['build/types/**'],
            },
            build: {
              command: 'mkdir -p build && cat src/a.txt > build/a.txt',
              inputs: ['src/**'],
              outputs: ['build/**', '!build/types/**'],
              dependsOn: ['types', 'test'],
            },
            test: {
              command: 'cat src/a.txt > ../../.home/tested',
              inputs: ['src/**'],
              cache: false,
            },
          },
          files: { 'src/a.txt': 'a1\n' },
        },
      },
    },
    steps: [
      {
        watch: 'build',
        phases: [
          { expect: { files: { 'packages/app/build/types/a.txt': 'a1\n' } } },
          {
            write: { 'packages/app/src/a.txt': 'a2\n' },
            expect: {
              ran: ['app#build', 'app#types', 'app#test'],
              files: {
                'packages/app/build/a.txt': 'a2\n',
                'packages/app/build/types/a.txt': 'a2\n',
              },
            },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/root-uncached-task-not-rerun-by-a-package-edit',
    category: 'watch',
    kind: 'efficiency',
    title: 'Saving a file in a package does not run an uncached task of the root again',
    why: 'A generator at the root reads one schema and is not cached. A save in a package changes nothing it reads. Run again on every save, it makes each cycle of the watch as slow as the generator.',
    from: ['watch-reach'],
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
          tasks: { build: { ...build(), dependsOn: ['root#gen'] } },
          files: { 'src/a.txt': 'a1\n' },
        },
      },
    },
    steps: [
      {
        watch: 'build',
        phases: [
          { expect: { files: { [OUT]: 'a1\n' } } },
          {
            write: { 'packages/app/src/a.txt': 'a2\n' },
            expect: { ran: ['app#build'], notRan: ['root#gen'], files: { [OUT]: 'a2\n' } },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/library-typo-leaves-server-up',
    category: 'watch',
    kind: 'correctness',
    needs: ['watch', 'persistent'],
    title: 'A typo in a library does not stop the dev server that uses it',
    why: 'The library’s build fails for as long as the typo is there. The server still serves the last good build, and picks up the next one itself. A watch that stops it on the failure drops every open page and its state for a mistake that is fixed a second later.',
    from: ['held-persistent'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: build(
              'mkdir -p dist && ! grep -q bad src/a.txt && cat src/*.txt > dist/out.txt',
            ),
          },
          files: { 'src/a.txt': 'lib1\n' },
        },
        app: {
          deps: ['lib'],
          tasks: {
            dev: { command: SERVER, persistent: true, dependsOn: ['^build'], inputs: ['src/**'] },
          },
          files: { 'src/a.txt': 'app1\n' },
        },
      },
    },
    steps: [
      {
        watch: 'dev',
        projects: ['app'],
        phases: [
          { expect: { files: { 'packages/app/starts.txt': 's\n' }, inFlight: true } },
          {
            write: { 'packages/lib/src/a.txt': 'bad\n' },
            expect: {
              files: { 'packages/app/starts.txt': 's\n', 'packages/app/stopped.txt': null },
            },
          },
          {
            write: { 'packages/lib/src/a.txt': 'lib2\n' },
            expect: {
              files: {
                'packages/lib/dist/out.txt': 'lib2\n',
                'packages/app/starts.txt': 's\n',
                'packages/app/stopped.txt': null,
              },
            },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/slow-server-not-restarted-by-edits-elsewhere',
    category: 'watch',
    kind: 'correctness',
    needs: ['watch', 'persistent', 'ready'],
    title: 'A dev server still starting is not started again by a save in another package',
    why: 'A backend can take ten seconds or more to come up. Started from nothing at each save elsewhere, it stays down for as long as the developer keeps working, and nothing says why.',
    from: ['watch-ready-interrupt'],
    workspace: {
      projects: {
        lib: { tasks: { build: build() }, files: { 'src/a.txt': 'lib1\n' } },
        app: {
          tasks: {
            build: {
              command: `echo s >> starts.txt; ${waitFor('../../.home/go')}; echo Listening on 1; exec sleep 600`,
              persistent: { ready: 'Listening on' },
              inputs: ['src/**'],
            },
          },
          files: { 'src/a.txt': 'app1\n', '.gitignore': 'starts.txt\n' },
        },
      },
    },
    steps: [
      {
        watch: 'build',
        phases: [
          { expect: { files: { 'packages/app/starts.txt': 's\n' }, inFlight: true } },
          {
            write: { 'packages/lib/src/a.txt': 'lib2\n' },
            expect: {
              files: { 'packages/lib/dist/out.txt': 'lib2\n', 'packages/app/starts.txt': 's\n' },
              inFlight: true,
            },
          },
          {
            sh: 'touch .home/go',
            expect: {
              files: { 'packages/lib/dist/out.txt': 'lib2\n', 'packages/app/starts.txt': 's\n' },
            },
          },
        ],
      },
    ],
  }),
  defineCase({
    id: 'watch/pass-against-an-old-server-is-not-reused',
    category: 'watch',
    kind: 'correctness',
    needs: ['watch', 'persistent', 'ready', 'filter'],
    title: 'A test that met the server before it had the new code is run again later',
    why: 'A watch over a dev server and the tests that ask it runs the tests again after a save. A server that does not reload itself still answers with the old code. Saved as the result for the new code, that answer comes back green on every later run.',
    from: ['held-persistent'],
    workspace: {
      projects: {
        api: {
          tasks: {
            dev: {
              command: 'cp src/a.txt served.txt; echo Listening on 1; exec sleep 600',
              persistent: { ready: 'Listening on' },
              inputs: ['src/**'],
            },
          },
          files: { 'src/a.txt': 'api1\n', '.gitignore': 'served.txt\n' },
        },
        app: {
          deps: ['api'],
          tasks: {
            // One name for both, so the watch names the server too.
            dev: {
              command: 'mkdir -p dist && cat ../api/served.txt > dist/out.txt',
              dependsOn: ['^dev'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'app1\n' },
        },
      },
    },
    steps: [
      {
        watch: 'dev',
        phases: [
          { expect: { files: { [OUT]: 'api1\n' } } },
          { write: { 'packages/api/src/a.txt': 'api2\n' }, expect: { ran: ['app#dev'] } },
        ],
      },
      { run: 'dev', projects: ['app'], expect: { files: { [OUT]: 'api2\n' } } },
    ],
  }),
]
