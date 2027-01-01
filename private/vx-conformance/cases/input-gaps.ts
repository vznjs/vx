// What a key left out, and what a replay wrote over or gave back wrong: files
// that come and go mid-run, a repository `git status` fails in, names that are
// not UTF-8, committed pages and links under a task's outputs.
import { defineCase, type TaskSpec } from '../src/spec.ts'
import { CONCAT, one, out } from './shapes.ts'

const cached: TaskSpec = { command: CONCAT, inputs: ['src/**'], outputs: ['dist/**'] }

const waitFor = (file: string): string =>
  `i=0; while [ ! -f ${file} ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i+1)); done`

/** `then`, run once per case: the first run that reaches it leaves `.home/<mark>`. */
const once = (mark: string, then: string): string =>
  `if [ ! -e ../../.home/${mark} ]; then touch ../../.home/${mark}; ${then}; fi`

export default [
  defineCase({
    id: 'inputs/new-file-read-beside-a-broken-submodule',
    category: 'inputs',
    kind: 'correctness',
    title: 'A new source file is built although a submodule elsewhere lost its repository',
    why: 'A submodule’s `.git` names a folder that a cleanup, a half-done clone or a moved checkout can leave missing. `git status` then fails for the whole repository, while git still lists its files. A runner that learns of new files from `git status` alone replays the build from before the new file, green, with no word that git failed.',
    from: ['input-key-gaps'],
    workspace: one(cached),
    steps: [
      {
        sh: 'mkdir -p .home/up && echo s > .home/up/f && git -C .home/up init -q -b main && git -C .home/up add -A && git -C .home/up commit -qm up && git -c protocol.file.allow=always submodule add -q "$PWD/.home/up" vendor && git commit -qm submodule',
      },
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\n' } } },
      { sh: 'rm -rf .git/modules/vendor && ! git status >/dev/null 2>&1' },
      { write: { 'packages/a/src/b.txt': 'b\n' } },
      { run: 'build', expect: { files: { [out('a')]: 'a\nb\n' }, orRefused: true } },
    ],
  }),
  defineCase({
    id: 'inputs/file-added-and-gone-mid-run-not-replayed',
    category: 'inputs',
    kind: 'correctness',
    title: 'A source file that comes and goes while a task reads it is not replayed',
    why: 'Switching to a branch and back while a build runs lets the build read the branch’s files. The key describes the branch it started on. Stored under it, the result replays the other branch’s code on every later run, until someone clears the cache by hand.',
    from: ['input-key-gaps'],
    workspace: {
      projects: {
        a: {
          tasks: {
            read: {
              command: `touch ../../.home/started; ${waitFor('../../.home/there')}; cat src/*.txt > out.txt; touch ../../.home/read; ${waitFor('../../.home/back')}`,
              inputs: ['src/**'],
              outputs: ['out.txt'],
            },
            switch: {
              command: once(
                'switched',
                `${waitFor('../../.home/started')}; git checkout -q other; touch ../../.home/there; ${waitFor('../../.home/read')}; git checkout -q main; touch ../../.home/back`,
              ),
              inputs: [],
              cache: false,
            },
            all: { command: 'true', dependsOn: ['read', 'switch'], inputs: [], outputs: [] },
          },
          files: { 'src/a.txt': 'main\n', '.gitignore': 'out.txt\n' },
        },
      },
    },
    steps: [
      {
        sh: 'git branch -M main && git checkout -q -b other && echo other > packages/a/src/b.txt && git add -A && git commit -qm other && git checkout -q main',
      },
      { run: 'all', expect: { orFailed: true, exit: 0 } },
      { run: 'read', expect: { exit: 0, files: { 'packages/a/out.txt': 'main\n' } } },
    ],
  }),
  defineCase({
    id: 'inputs/non-utf8-root-input-behind-an-uncached-task',
    category: 'inputs',
    kind: 'correctness',
    title: 'An edit to a root input whose name is not UTF-8 is seen behind an uncached task too',
    why: 'A file from an old system may carry a name that is not UTF-8. It is an input like any other. A tool that refuses it on one run and leaves it out on the next replays the old build after an edit, with no word about it.',
    from: ['input-key-gaps'],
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
      { run: 'build', projects: ['a'], expect: { filesNot: { 'packages/a/dist/all': 'obad1' } } },
    ],
  }),
  defineCase({
    id: 'outputs/replay-keeps-an-edit-to-a-committed-page-a-task-updates',
    category: 'outputs',
    kind: 'correctness',
    title: 'A replay keeps a hand edit in a committed page the task updates',
    why: 'A task writes the generated part of a committed page at the root of the repository, and people write the rest. The page is an input and an output. A replay of the page as it was undoes the edit, committed or not, under a green run.',
    from: ['root-outputs'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            docs: {
              command:
                'v=$(cat src/a.txt); sed "1s/.*/$v/" docs/a.md > docs/.t && cat docs/.t > docs/a.md && rm docs/.t',
              inputs: ['src/**', 'docs/**'],
              outputs: [],
              rootOutputs: ['docs/a.md'],
            },
          },
          files: { 'src/a.txt': 'v1\n', 'docs/a.md': 'v0\nhand one\n', 'docs/index.md': 'i\n' },
        },
      },
    },
    steps: [
      { run: 'docs', expect: { exit: 0, files: { 'docs/a.md': 'v1\nhand one\n' } } },
      { run: 'docs', expect: { exit: 0, files: { 'docs/a.md': 'v1\nhand one\n' } } },
      { write: { 'docs/a.md': 'v1\nhand two\n' } },
      { run: 'docs', expect: { exit: 0, files: { 'docs/a.md': 'v1\nhand two\n' } } },
    ],
  }),
  defineCase({
    id: 'outputs/replay-keeps-a-package-page-committed-at-the-root',
    category: 'outputs',
    kind: 'correctness',
    title: 'A replay never writes over a newer commit of a page a package writes at the root',
    why: 'A package generates an API page into the root’s `docs`, and the page is committed. Someone corrects the page and commits it. The next run may write the page anew or leave it, but the old page put back from a store loses a commit nobody asked it to touch.',
    from: ['root-outputs'],
    workspace: {
      projects: {
        a: {
          tasks: {
            docs: {
              command:
                'if [ -e ../../.home/no ]; then exit 0; fi; mkdir -p ../../docs && cat src/a.txt > ../../docs/api.md',
              inputs: ['src/**'],
              outputs: [],
              rootOutputs: ['docs/api.md'],
            },
          },
          files: { 'src/a.txt': 'v1\n' },
        },
      },
      files: { 'docs/api.md': 'v0\n', 'docs/index.md': 'i\n' },
    },
    steps: [
      { run: 'docs', expect: { exit: 0, files: { 'docs/api.md': 'v1\n' } } },
      { commit: 'page' },
      { run: 'docs', expect: { exit: 0, files: { 'docs/api.md': 'v1\n' } } },
      { write: { 'docs/api.md': 'corrected\n' } },
      { commit: 'correct the page' },
      { sh: 'touch .home/no' },
      // The command would write nothing now: the old page can only come from a store.
      { run: 'docs', expect: { exit: 0, filesNot: { 'docs/api.md': 'v1\n' } } },
    ],
  }),
  defineCase({
    id: 'outputs/node-modules-inside-a-root-output-come-back',
    category: 'outputs',
    kind: 'correctness',
    title: 'Packages a build copies into its output folder at the root come back with it',
    why: 'A server build copies the packages it needs beside itself, into `dist/apps/web/node_modules`. They are the build’s own files. A replay that leaves them out gives back a server that does not start, and says nothing.',
    from: ['root-outputs'],
    workspace: {
      projects: {
        web: {
          tasks: {
            build: {
              command:
                'o=../../dist/apps/web; mkdir -p $o/node_modules/dep && echo s > $o/server.js && cat src/a.txt > $o/node_modules/dep/index.js',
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
      { sh: 'rm -rf dist' },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: {
            'dist/apps/web/server.js': 's\n',
            'dist/apps/web/node_modules/dep/index.js': 'v1\n',
          },
        },
      },
    ],
  }),
  defineCase({
    id: 'outputs/link-to-the-newest-build-comes-back-as-a-link',
    category: 'outputs',
    kind: 'correctness',
    title: 'A `current` link to the newest build comes back on the build it named',
    why: 'A build writes `rel/<version>` and points `current` at it, the way a server switches releases. Going back to an older source replays the older build. `current` must then lead to that build. A link left on the newer one, or on a folder that is gone, serves the wrong release or none.',
    from: ['root-outputs'],
    workspace: one({
      command:
        'v=$(cat src/a.txt); mkdir -p rel/$v && echo $v > rel/$v/f && rm -rf current && ln -s rel/$v current',
      inputs: ['src/**'],
      outputs: ['rel/**', 'current'],
    }),
    steps: [
      { write: { 'packages/a/.gitignore': 'rel/\ncurrent\n', 'packages/a/src/a.txt': '1\n' } },
      { commit: 'version 1' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/current/f': '1\n' } } },
      { write: { 'packages/a/src/a.txt': '2\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/current/f': '2\n' } } },
      { write: { 'packages/a/src/a.txt': '1\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/current/f': '1\n' } } },
      { check: { links: { 'packages/a/current': 'rel/1' } } },
    ],
  }),
  defineCase({
    id: 'outputs/folder-copied-into-an-output-lands-in-place-twice',
    category: 'outputs',
    kind: 'correctness',
    title: 'A build that copies a folder to `dist` gives the same tree every time',
    why: '`cp -r src dist` makes `dist` when there is none, and copies into it, as `dist/src`, when there is. The task declares the folder `dist`, so it is gone before each build. Left there empty, the second build ships its files one folder too deep and the page is not found.',
    from: ['root-outputs'],
    workspace: one({ command: 'cp -r src dist', inputs: ['src/**'], outputs: ['dist'] }),
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/a.txt': 'a\n' } } },
      { write: { 'packages/a/src/a.txt': 'v2\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/a.txt': 'v2\n' } } },
      { check: { missing: ['packages/a/dist/src'] } },
    ],
  }),
]
