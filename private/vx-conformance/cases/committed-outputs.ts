// What a build writes where something else already holds the file: a page a
// submodule commits, an output judged by its date, a second name of a file.
import { defineCase, type Case } from '../src/spec.ts'

export default [
  defineCase({
    id: 'outputs/replay-keeps-a-page-committed-in-a-submodule',
    category: 'outputs',
    kind: 'correctness',
    title: 'A replay never writes over a newer commit of a page in a docs submodule',
    why: 'The docs live in a repository of their own, held here as a submodule, and a package generates one page of them. Someone corrects that page and commits it there. The outer git lists none of the submodule’s files, so a tool that asks only the outer git sees no committed page. It then puts its stored page back, and the correction is gone under a green run.',
    from: ['submodule-committed-outputs'],
    workspace: {
      projects: {
        a: {
          tasks: {
            docs: {
              command:
                'if [ -e ../../.home/no ]; then exit 0; fi; mkdir -p ../../docs/api && cat src/a.txt > ../../docs/api/page.md',
              inputs: ['src/**'],
              outputs: [],
              rootOutputs: ['docs/api/**'],
            },
          },
          files: { 'src/a.txt': 'v1\n' },
        },
      },
      files: { 'docs/api/page.md': 'v0\n', 'docs/index.md': 'i\n' },
    },
    steps: [
      {
        sh: 'git rm -rq --cached docs && git -C docs init -q && git -C docs add -A && git -C docs commit -qm docs && git add docs && git commit -qm submodule',
      },
      { run: 'docs', expect: { exit: 0, files: { 'docs/api/page.md': 'v1\n' } } },
      { sh: 'git -C docs commit -qam page' },
      { run: 'docs', expect: { exit: 0, files: { 'docs/api/page.md': 'v1\n' } } },
      { write: { 'docs/api/page.md': 'corrected\n' } },
      { sh: 'git -C docs commit -qam corrected && touch .home/no' },
      // The command would write nothing now: the old page can only come from a store.
      { run: 'docs', expect: { exit: 0, filesNot: { 'docs/api/page.md': 'v1\n' } } },
    ],
  }),
  defineCase({
    id: 'outputs/committed-output-judged-by-its-date-follows-the-edit',
    category: 'outputs',
    kind: 'correctness',
    title: 'A command that skips work when its committed output is newer still builds each edit',
    why: 'Many builds compare dates: when the output is newer than the source, there is nothing to do. The output here is committed. A tool that touches or rewrites it before the command starts makes it newer than the edit just saved. The command then skips its work, and the old output is stored as the build of the new source.',
    from: ['committed-starts'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p gen; [ gen/list -nt src/a.txt ] || cat src/a.txt > gen/list',
              inputs: ['src/**'],
              outputs: ['gen/**'],
            },
          },
          files: { 'src/a.txt': 'one\n', 'gen/list': 'base\n' },
        },
      },
    },
    steps: [
      { sh: 'touch -d 2020-01-01 packages/a/gen/list' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/gen/list': 'one\n' } } },
      { write: { 'packages/a/src/a.txt': 'two\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/gen/list': 'two\n' } } },
      { write: { 'packages/a/src/a.txt': 'three\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/gen/list': 'three\n' } } },
    ],
  }),
  defineCase({
    id: 'cache/hard-link-to-a-library-costs-no-rebuild',
    category: 'cache',
    kind: 'efficiency',
    title: 'A step that hard-links a library’s files does not make the tasks beside it build again',
    why: 'A packaging step often hard-links a library’s built files into a folder of its own, which costs no copy. The files get a second name and keep every byte. A tool that reads the new link count or date as an edit throws away the builds that ran beside that step. The next run then builds them again though nobody changed anything.',
    from: ['hard-links'],
    workspace: {
      projects: {
        lib: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/a.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'one\n', '.gitignore': 'dist/\n' },
        },
        pack: {
          deps: ['lib'],
          tasks: {
            build: {
              command:
                'sleep 0.3; rm -rf out && mkdir -p out && ln ../lib/dist/a.txt out/ || cp ../lib/dist/a.txt out/',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['out/**'],
            },
          },
          files: { 'src/a.txt': 'p\n', '.gitignore': 'out/\n' },
        },
        web: {
          deps: ['lib'],
          tasks: {
            build: {
              command:
                'cat ../lib/dist/a.txt; sleep 1; mkdir -p dist && cat ../lib/dist/a.txt > dist/a.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'w\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/web/dist/a.txt': 'one\n' } } },
      { run: 'build', expect: { exit: 0, notRan: ['lib#build', 'web#build'] } },
      { write: { 'packages/lib/src/a.txt': 'two\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/web/dist/a.txt': 'two\n' } } },
      { run: 'build', expect: { exit: 0, notRan: ['lib#build', 'web#build'] } },
    ],
  }),
  defineCase({
    id: 'outputs/committed-dist-git-puts-back-mid-build-is-not-replayed',
    category: 'outputs',
    kind: 'correctness',
    title: 'A committed dist that git puts back during a build is not kept as that build’s result',
    why: 'Some repositories commit their dist. A build shows it as changed, and people clean that up in another terminal with `git checkout dist` or `git stash`, now and then while the build still runs. Git then writes the old dist over the new one. A tool that saves what it finds at the end keeps the old dist as the result of the new source, and serves it on every later run.',
    from: ['committed-starts'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              // The other terminal, at the one moment that matters.
              command:
                'mkdir -p dist; rm -f dist/a.txt; cat src/a.txt > dist/a.txt; if [ -f ../../.tidy ]; then git checkout -q -- dist; fi',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'one\n', 'dist/a.txt': 'one\n' },
        },
      },
    },
    steps: [
      { sh: 'git add -f packages/a/dist && git commit -qm dist' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/a.txt': 'one\n' } } },
      { write: { 'packages/a/src/a.txt': 'two\n' } },
      { sh: 'touch .tidy' },
      { run: 'build', expect: { exit: 0 } },
      { sh: 'rm .tidy' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/a.txt': 'two\n' } } },
    ],
  }),
] satisfies Case[]
