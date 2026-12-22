import { defineCase, type ProjectSpec, type WorkspaceSpec } from '../src/spec.ts'

const leaf = (files: Record<string, string> = { 'src/a.txt': 'a\n' }): ProjectSpec => ({
  tasks: { build: { command: 'true', inputs: ['src/**'], outputs: [] } },
  files,
})

/** A package whose build reads through the links in its `src`. */
const shares = (command: string): ProjectSpec => ({
  tasks: { build: { command, inputs: ['src/**'], outputs: [] } },
  files: { 'src/a.txt': 'a\n' },
})

/** app builds on lib's group, which waits for `edges` of core. */
function group(edges: string[], extra: boolean, linked: boolean): WorkspaceSpec {
  const task = { command: 'true', inputs: ['src/**'], outputs: [] }
  return {
    projects: {
      core: { tasks: { build: task, types: task }, files: { 'src/a.txt': 'core\n' } },
      lib: {
        deps: linked ? ['core'] : [],
        tasks: { build: { dependsOn: edges }, ...(extra ? { docs: task } : {}) },
        files: { 'src/a.txt': 'lib\n' },
      },
      app: {
        deps: linked ? ['lib'] : [],
        tasks: { build: { ...task, dependsOn: ['lib#build'] } },
        files: { 'src/a.txt': 'app\n' },
      },
    },
  }
}

/** app → mid → lib; app's check waits for every codegen below it. */
function codegen(lib: boolean): WorkspaceSpec {
  const task = { command: 'true', inputs: ['src/**'], outputs: [] }
  const files = { 'src/a.txt': 'a\n' }
  return {
    projects: {
      lib: { tasks: { build: task, ...(lib ? { codegen: task } : {}) }, files },
      mid: { deps: ['lib'], tasks: { build: task }, files },
      app: { deps: ['mid'], tasks: { check: { ...task, dependsOn: ['^codegen'] } }, files },
      other: { tasks: { codegen: task }, files },
    },
  }
}

/** The repository starts one folder above the workspace. */
const REPO_ABOVE = [
  'mv .git ../.git',
  'mkdir -p ../packages/app/src',
  'cp packages/app/src/a.txt ../packages/app/src/a.txt',
  'cd ..',
  'git add packages repo',
  'git -c user.name=c -c user.email=c@c commit -qm "the workspace is a subfolder"',
].join(' && ')

/** `outside`: the workspace gets a folder of its own to stand in, the repository's root. */
const below = (): WorkspaceSpec => ({
  projects: { app: leaf(), docs: leaf() },
  outside: { 'backend.txt': 'backend\n' },
})

export default [
  defineCase({
    id: 'affected/group-gains-an-edge-as-its-project-loses-a-task',
    category: 'affected',
    kind: 'correctness',
    title:
      'A group that gains a dependency still selects its dependants when its project lost a task',
    why: 'A task built on a group is built on everything the group waits for. When the group gains a dependency, that task’s result can change, so an affected run must select it. Removing an unrelated task from the same project in the same commit changes nothing about that.',
    from: ['affected-config-tasks'],
    needs: ['affected'],
    workspace: group(['core#build'], true, false),
    steps: [
      { configure: () => group(['core#build', 'core#types'], false, false) },
      { commit: 'the group waits for types, docs is gone' },
      { affected: 'build', base: 'HEAD~1', expect: { exit: 0, ran: ['app#build'] } },
    ],
  }),
  defineCase({
    id: 'affected/linked-group-gains-an-edge-as-its-project-loses-a-task',
    category: 'affected',
    kind: 'correctness',
    title: 'The same with the packages linked: a changed group selects its dependants',
    why: 'Here the packages also depend on each other in their manifests, as most workspaces do. The group’s new dependency reaches every task built on it. An affected run that skips them passes a change nobody built.',
    from: ['affected-config-tasks'],
    needs: ['affected'],
    workspace: group(['core#build'], true, true),
    steps: [
      { configure: () => group(['core#build', 'core#types'], false, true) },
      { commit: 'the group waits for types, docs is gone' },
      { affected: 'build', base: 'HEAD~1', expect: { exit: 0, ran: ['app#build'] } },
    ],
  }),
  defineCase({
    id: 'affected/upstream-task-deleted-selects-dependant',
    category: 'affected',
    kind: 'correctness',
    title: 'Deleting a dependency’s task selects the task that waited for it',
    why: 'A check that waited for code generation in its dependencies no longer gets it once that task is deleted. Its result can change or break, so an affected run must select it. Otherwise the pull request that removes the generator is green.',
    from: ['affected-pass-through'],
    needs: ['affected'],
    workspace: codegen(true),
    steps: [
      { configure: () => codegen(false) },
      { commit: 'lib has no codegen' },
      { affected: 'check', base: 'HEAD~1', expect: { exit: 0, ran: ['app#check'] } },
    ],
  }),
  defineCase({
    id: 'cache/unordered-read-of-ignored-output-saves-nothing-stale',
    category: 'cache',
    kind: 'correctness',
    title:
      'A task keyed on another task’s ignored output, with no order between them, is refused or right',
    why: 'The report names the build’s output as an input but never says it runs after the build. Run together, it can read a missing file and save that. A tool should refuse the setup or order the two, because a saved wrong report comes back on every later run.',
    from: ['input-overlap'],
    needs: ['multi-task'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'sleep 1; mkdir -p dist && cat src/a.txt > dist/o.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
            report: {
              command:
                'mkdir -p rep; cat dist/o.txt > rep/r.txt 2>/dev/null || echo none > rep/r.txt',
              inputs: ['**/*', '!rep/**'],
              rootInputs: ['packages/a/dist/**'],
              outputs: ['rep/**'],
            },
          },
          files: { 'src/a.txt': 'one\n', '.gitignore': 'dist/\nrep/\n' },
        },
      },
    },
    steps: [
      {
        run: 'build',
        also: ['report'],
        expect: { exit: 0, orRefused: true, files: { 'packages/a/rep/r.txt': 'one\n' } },
      },
    ],
  }),
  defineCase({
    id: 'affected/edit-in-a-workspace-below-the-repository-root',
    category: 'affected',
    kind: 'correctness',
    title: 'An uncommitted edit counts though the repository root holds a file of the same path',
    why: 'Many repositories keep the workspace in a subfolder, next to a backend. An edited file there must be judged by its own bytes, never by those of a file with the same relative path at the repository root. Mixing them up skips the task the edit changed.',
    from: ['affected-subfolder'],
    needs: ['affected'],
    workspace: below(),
    steps: [
      { sh: REPO_ABOVE },
      { write: { 'packages/app/src/a.txt': 'edited\n' } },
      {
        affected: 'build',
        base: 'HEAD',
        expect: { exit: 0, ran: ['app#build'], notRan: ['docs#build'] },
      },
    ],
  }),
  defineCase({
    id: 'affected/same-bytes-in-a-workspace-below-the-repository-root',
    category: 'affected',
    kind: 'efficiency',
    title: 'A file rewritten with the same bytes selects nothing in a subfolder workspace',
    why: 'A formatter or generator often writes a file back unchanged. Only its time moved, so no task’s result can differ. Selecting it runs work nobody asked for.',
    from: ['affected-subfolder'],
    needs: ['affected'],
    workspace: below(),
    steps: [
      { sh: REPO_ABOVE },
      { sh: 'rm ../packages/app/src/a.txt; touch -d "2001-01-01" packages/app/src/a.txt' },
      {
        affected: 'build',
        base: 'HEAD',
        expect: { exit: 0, notRan: ['app#build', 'docs#build'] },
      },
    ],
  }),
  defineCase({
    id: 'affected/assume-unchanged-file-in-a-workspace-below-the-repository-root',
    category: 'affected',
    kind: 'correctness',
    title: 'A file marked assume-unchanged does not stop an affected run in a subfolder workspace',
    why: 'Developers mark a local settings file this way so git leaves it alone. The affected run must still pick what the other edits reach. An error about a file nobody touched blocks all work.',
    from: ['affected-subfolder'],
    needs: ['affected'],
    workspace: below(),
    steps: [
      { sh: `${REPO_ABOVE} && git update-index --assume-unchanged repo/packages/docs/src/a.txt` },
      { write: { 'packages/app/src/a.txt': 'edited\n' } },
      { affected: 'build', base: 'HEAD', expect: { exit: 0, ran: ['app#build'] } },
    ],
  }),
  defineCase({
    id: 'affected/link-inside-a-linked-folder-selects-the-reader',
    category: 'affected',
    kind: 'correctness',
    title: 'An edit of a file that a link in a linked folder leads to selects the reader',
    why: 'Packages share settings through a link to one folder, and a file in that folder is often a link itself. The task reads the file at the end of both links. Skipping it ships a change nothing was built with.',
    from: ['affected-linked-inputs'],
    needs: ['affected'],
    workspace: {
      projects: { a: shares('cat src/cfg/base.txt'), b: leaf() },
      files: { 'shared/cfg/own.txt': 'o\n', 'shared/base.txt': '1\n' },
    },
    steps: [
      {
        link: {
          'packages/a/src/cfg': '../../../shared/cfg',
          'shared/cfg/base.txt': '../base.txt',
        },
      },
      { commit: 'links' },
      { write: { 'shared/base.txt': '2\n' } },
      { commit: 'edit' },
      {
        affected: 'build',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['a#build'], notRan: ['b#build'] },
      },
    ],
  }),
  defineCase({
    id: 'affected/moved-shared-link-selects-its-readers',
    category: 'affected',
    kind: 'correctness',
    title: 'Moving a shared `current` link to a new version selects its readers',
    why: 'Packages link to one shared `current`, so an upgrade is one link moved. Every file a reader opens through it is another file from then on.',
    from: ['affected-linked-inputs'],
    needs: ['affected'],
    workspace: {
      projects: { a: shares('cat src/cfg/t.txt'), b: leaf() },
      files: { 'shared/v1/t.txt': '1\n', 'shared/v2/t.txt': '2\n' },
    },
    steps: [
      { link: { 'packages/a/src/cfg': '../../../shared/current', 'shared/current': 'v1' } },
      { commit: 'links' },
      { link: { 'shared/current': 'v2' } },
      { commit: 'upgrade' },
      {
        affected: 'build',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['a#build'], notRan: ['b#build'] },
      },
    ],
  }),
  defineCase({
    id: 'inputs/generated-file-excluded-by-a-wildcard-runs',
    category: 'inputs',
    kind: 'correctness',
    title: 'A build that leaves generated files out of its inputs with a wildcard runs and replays',
    why: 'A code generator writes src/routes.gen.txt, and the build after it keys on the sources without the generated ones, `!src/**/*.gen.txt`, the usual spelling. A tool that reads the pair as a conflict refuses a correct config, and nothing runs.',
    from: ['input-overlap'],
    workspace: {
      projects: {
        app: {
          tasks: {
            gen: {
              command: 'mkdir -p src && tr a-z A-Z < schema/s.txt > src/routes.gen.txt',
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
      { run: 'build', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'a\nONE\n' } } },
      { write: { 'packages/app/dist': null } },
      { run: 'build', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'a\nONE\n' } } },
    ],
  }),
  defineCase({
    id: 'inputs/file-left-out-of-another-tasks-outputs-is-read',
    category: 'inputs',
    kind: 'correctness',
    title: 'A file one task leaves out of its outputs can be the input of another',
    why: 'A generator owns a folder but for one file written by hand, `!src/api/custom.txt`. A task that reads only that file needs no generator. A tool that takes it for generated refuses a correct config, or runs the task on every change of the schema.',
    from: ['input-overlap'],
    workspace: {
      projects: {
        app: {
          tasks: {
            gen: {
              command: 'mkdir -p src/api && cp schema/s.txt src/api/gen.txt',
              inputs: ['schema/**'],
              outputs: ['src/api/**', '!src/api/custom.txt'],
            },
            docs: {
              command: 'mkdir -p dist && cat src/api/custom.txt > dist/o.txt',
              inputs: ['src/api/custom.txt'],
              outputs: ['dist/**'],
            },
          },
          files: { 'schema/s.txt': 'one\n', 'src/api/custom.txt': 'h1\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'docs', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'h1\n' } } },
      { write: { 'packages/app/schema/s.txt': 'two\n' } },
      { run: 'gen', expect: { exit: 0, files: { 'packages/app/src/api/custom.txt': 'h1\n' } } },
      { run: 'docs', expect: { exit: 0, notRan: ['app#docs'] } },
      { write: { 'packages/app/src/api/custom.txt': 'h2\n' } },
      { run: 'docs', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'h2\n' } } },
    ],
  }),
  defineCase({
    id: 'cache/file-ignored-by-its-name-rebuilds-its-reader',
    category: 'cache',
    kind: 'correctness',
    title: 'A generated file git ignores by its name rebuilds the task that reads it',
    why: 'A repository ignores `*.css` and one task writes src/app.css beside the sources. The bundle keys on the files it reads, not on what made them. A key that skips the ignored file replays the old bundle after every style edit, on every machine.',
    from: ['ignored-by-pattern', 'unkeyed-output-ignored'],
    workspace: {
      projects: {
        app: {
          tasks: {
            css: {
              command: 'mkdir -p src && cp style/a.scss src/app.css',
              inputs: ['style/**'],
              outputs: ['src/*.css'],
            },
            bundle: {
              command: 'mkdir -p dist && cat src/main.txt src/app.css > dist/o.txt',
              dependsOn: ['css'],
              dependencyInputs: false,
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: {
            'style/a.scss': 'red\n',
            'src/main.txt': 'm\n',
            '.gitignore': 'dist/\n*.css\n',
          },
        },
      },
    },
    steps: [
      { run: 'bundle', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'm\nred\n' } } },
      { write: { 'packages/app/style/a.scss': 'blue\n' } },
      { run: 'bundle', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'm\nblue\n' } } },
    ],
  }),
  defineCase({
    id: 'inputs/exclusion-of-the-git-folder-runs',
    category: 'inputs',
    kind: 'correctness',
    title: 'An input list that leaves out the .git folder runs and replays',
    why: 'People write `!.git/**` out of habit from other tools. It leaves out what no tool reads anyway, so it is harmless. Refusing it stops the whole workspace for nothing.',
    from: ['one-alternative-brace'],
    workspace: {
      projects: {
        app: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat src/a.txt > dist/o.txt',
              inputs: ['src/**', '!.git/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'a\n', '.gitignore': 'dist/\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/app/dist/o.txt': 'a\n' } } },
      { run: 'build', expect: { exit: 0, notRan: ['app#build'] } },
    ],
  }),
  defineCase({
    id: 'affected/new-package-spares-packages-behind-a-root-task',
    category: 'affected',
    kind: 'efficiency',
    title: 'Adding a package does not select the packages that wait for a task of the root',
    why: 'Every test here waits for a small check at the root of the repository. Adding a package changes nothing that check reads, nor anything the other packages read. A tool that counts the root as changed runs the tests of the whole repository for one new package.',
    from: ['affected'],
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
