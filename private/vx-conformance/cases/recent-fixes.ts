// Cases drawn from vx fixes of November 2026: each guards a behaviour a
// bug once broke, written so any task runner can be held to it.
import { defineCase, type TaskSpec, type WorkspaceSpec } from '../src/spec.ts'
import { CONCAT, chainProject, one, out } from './shapes.ts'

const build = (extra: Partial<TaskSpec> = {}): TaskSpec => ({
  command: CONCAT,
  inputs: ['src/**'],
  outputs: ['dist/**'],
  ...extra,
})

/** Projects at these directories, each with a cached build of its sources. */
const atDirs = (dirs: Record<string, string>): WorkspaceSpec => ({
  projects: Object.fromEntries(
    Object.entries(dirs).map(([name, dir]) => [
      name,
      { dir, tasks: { build: build() }, files: { 'src/a.txt': `${name}\n` } },
    ]),
  ),
})

/** lib writes `gen/a.js` (its declared output) and `gen/note.txt` (not one); app reads `read`, isolated. */
const besideOutputs = (read: string): WorkspaceSpec => ({
  projects: {
    lib: {
      tasks: {
        build: {
          command: 'mkdir -p gen && echo a > gen/a.js && echo n > gen/note.txt',
          inputs: ['src/**'],
          outputs: ['gen/**/*.js'],
        },
      },
      files: { 'src/a.txt': 'a\n' },
    },
    // A task edge, no package dependency: app installs nothing of lib.
    app: {
      tasks: {
        build: build({
          command: `mkdir -p dist && cat ../lib/gen/${read} > dist/out.txt`,
          dependsOn: ['lib#build'],
          sandbox: {},
        }),
      },
      files: { 'src/a.txt': 'a\n' },
    },
  },
})

const A = 'packages/a/src/a.txt'

/**
 * An incremental tool, as `tsc -b` is: it emits a source only when its
 * state file's record of it differs, and rewrites the state only when it
 * emitted.
 */
const INCREMENTAL =
  'mkdir -p dist; e=0; for f in src/*.txt; do n=$(basename $f); h=$(cksum < $f); ' +
  'grep -qxF "$n $h" state 2>/dev/null || { cp $f dist/$n; e=1; }; done; ' +
  '[ $e = 0 ] || for f in src/*.txt; do echo "$(basename $f) $(cksum < $f)"; done > state'

export default [
  defineCase({
    id: 'outputs/incremental-state-beside-outputs-caches-no-partial-build',
    category: 'outputs',
    kind: 'correctness',
    title:
      'An incremental tool’s state file beside its outputs never leaves a partial build in the cache',
    why: 'An incremental tool keeps its state outside its outputs (`tsc -b` writes `tsconfig.tsbuildinfo` beside the tsconfig) and emits only what its state calls changed. A tool that empties `dist` before a run but keeps the state gets one changed file from the next build, and stores that partial `dist` as the result. A fresh checkout then restores it, and everything that imports the missing files fails.',
    from: ['undeclared-state'],
    workspace: one(build({ command: INCREMENTAL }), {
      'src/a.txt': 'a\n',
      'src/b.txt': 'b\n',
      '.gitignore': 'dist/\nstate\n',
    }),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [A]: 'a2\n' } },
      { run: 'build', expect: { exit: 0 } },
      // A fresh checkout: neither the outputs nor the state.
      {
        write: {
          'packages/a/dist/a.txt': null,
          'packages/a/dist/b.txt': null,
          'packages/a/state': null,
        },
      },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: { 'packages/a/dist/a.txt': 'a2\n', 'packages/a/dist/b.txt': 'b\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'outputs/untracked-incremental-state-caches-no-partial-build',
    category: 'outputs',
    kind: 'correctness',
    title:
      'An incremental tool’s state file declared as an output never leaves a partial build in the cache',
    why: 'A `.gitignore` that names `dist` but not `*.tsbuildinfo` leaves `tsc -b`’s state untracked. Keeping that state in step with `dist` is the tool’s job, or the task’s: it declares `tsconfig.tsbuildinfo` as an output, so the state is cleared, saved and restored with `dist`. A tool that clears `dist` but keeps the state anyway, or restores one without the other, stores or lays a partial build.',
    from: ['undeclared-state'],
    workspace: one(
      build({
        command: INCREMENTAL.replaceAll('state', 'tsconfig.tsbuildinfo'),
        outputs: ['dist/**', 'tsconfig.tsbuildinfo'],
      }),
      {
        'src/a.txt': 'a\n',
        'src/b.txt': 'b\n',
        '.gitignore': 'dist/\n',
      },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [A]: 'a2\n' } },
      { run: 'build', expect: { exit: 0 } },
      // A fresh checkout: neither the outputs nor the state.
      {
        write: {
          'packages/a/dist/a.txt': null,
          'packages/a/dist/b.txt': null,
          'packages/a/tsconfig.tsbuildinfo': null,
        },
      },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: { 'packages/a/dist/a.txt': 'a2\n', 'packages/a/dist/b.txt': 'b\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'outputs/kept-cache-beside-outputs-still-saves',
    category: 'outputs',
    kind: 'efficiency',
    title: 'A tool cache the outputs take back with `!` does not stop the build from caching',
    why: 'Next keeps its type-check state in `.next/cache`, and the usual outputs are `.next/**` without `.next/cache/**`, so the cache stays across builds. That state changes on every build. A tool that treats it as undeclared state stops saving every build after the first, and switching back to an earlier source rebuilds instead of replaying.',
    from: ['undeclared-state'],
    workspace: one(
      build({
        command:
          'mkdir -p .next/cache && cat src/a.txt > .next/out.txt && date +%s%N > .next/cache/.tsbuildinfo',
        outputs: ['.next/**', '!.next/cache/**'],
      }),
      { 'src/a.txt': 'a\n', '.gitignore': '.next/\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0, ran: ['a#build'] } },
      { write: { [A]: 'a2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'] } },
      { write: { [A]: 'a\n' } },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
      { write: { [A]: 'a2\n' } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['a#build'], files: { 'packages/a/.next/out.txt': 'a2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'outputs/whole-build-info-beside-outputs-still-saves',
    category: 'outputs',
    kind: 'efficiency',
    title: 'A build-info file that records no per-file state does not stop the build from caching',
    why: 'Vite’s template runs `tsc -b` with `noEmit` before `vite build`, and tsc writes `node_modules/.tmp/tsconfig.app.tsbuildinfo` holding only its root files and version. That file changes on every build but cannot leave outputs half-built: the build emits its whole project. A tool that treats it as incremental state stops saving every build after the first.',
    from: ['undeclared-state'],
    workspace: one(
      build({
        command:
          'mkdir -p node_modules/.tmp dist && echo "{\\"root\\":[\\"../../src/a.txt\\"],\\"version\\":\\"5.9.3\\",\\"at\\":\\"$(date +%s%N)\\"}" > node_modules/.tmp/tsconfig.app.tsbuildinfo && cat src/a.txt > dist/out.txt',
      }),
      { 'src/a.txt': 'a\n', '.gitignore': 'dist/\nnode_modules/\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0, ran: ['a#build'] } },
      { write: { [A]: 'a2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'] } },
      { write: { [A]: 'a\n' } },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
      { write: { [A]: 'a2\n' } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['a#build'], files: { [out('a')]: 'a2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'outputs/retry-saves-only-the-passing-attempt',
    category: 'outputs',
    kind: 'correctness',
    title: 'A file only a failed attempt wrote is not saved with the retry that passed',
    why: 'The stored result should be what a passing run produces. Here the first attempt writes `dist/stale.txt` and fails; the retry writes only `dist/out.txt` and passes. A tool that saves everything under `dist` stores the failed attempt’s leftover as part of a good build and restores it on every hit.',
    from: ['retries', 'overlapping-outputs'],
    needs: ['retries'],
    workspace: one(
      build({
        command:
          'mkdir -p dist; if [ -e tried ]; then cat src/a.txt > dist/out.txt; else touch tried; echo stale > dist/stale.txt; exit 1; fi',
        retries: 1,
      }),
      { 'src/a.txt': 'a\n', '.gitignore': 'tried\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [out('a')]: null, 'packages/a/dist/stale.txt': null } },
      {
        run: 'build',
        expect: { exit: 0, files: { [out('a')]: 'a\n', 'packages/a/dist/stale.txt': null } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/runtime-command-child-does-not-hold-the-run',
    category: 'inputs',
    kind: 'correctness',
    title: 'A key command that leaves a background child running does not hold up the run',
    why: 'A key command is done once its shell exits and its answer is printed. A child it started in the background, such as a daemon a version check wakes, can keep the output pipe open for a long time. A tool that waits for the pipe to close waits on that child, and every run, even one with nothing to do, stalls with it.',
    from: ['runtime-inputs'],
    needs: ['runtime-inputs'],
    workspace: one(build({ runtime: ['sleep 60 & echo v1'] })),
    steps: [{ run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\n' }, within: 30 } }],
  }),

  defineCase({
    id: 'env/inherited-ifs-does-not-split-words',
    category: 'env',
    kind: 'correctness',
    title: 'An `IFS` in the runner’s environment does not change how a task’s shell splits words',
    why: 'A task command is a shell command, and a fresh `sh` sets `IFS` to space, tab and newline whatever its environment says. A tool that hands the command to a shell that kept an inherited `IFS` splits words differently. The same command under the same key then prints different output depending on who started the run.',
    from: ['warm-shell'],
    workspace: one(
      build({ command: 'mkdir -p dist && X=a:b; set -- $X; echo "$#" > dist/out.txt' }),
    ),
    steps: [{ run: 'build', env: { IFS: ':' }, expect: { exit: 0, files: { [out('a')]: '1\n' } } }],
  }),

  defineCase({
    id: 'inputs/project-directory-starting-with-colon',
    category: 'inputs',
    kind: 'correctness',
    title: 'An edit in a project whose directory name starts with `:` runs its task again',
    why: 'A directory name is just a name, and `:top` is a legal one. Git reads a leading `:` in a path argument as special syntax, so a tool that passes the name to git unquoted lists the wrong files or none. The edit then falls outside the key and the stale result is replayed.',
    from: ['git-spawns-once', 'stale-hit-git'],
    workspace: atDirs({ top: 'packages/:top', b: 'packages/b' }),
    steps: [
      { run: 'build', expect: { exit: 0, ran: ['top#build', 'b#build'] } },
      { write: { 'packages/:top/src/a.txt': 'top2\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          ran: ['top#build'],
          notRan: ['b#build'],
          files: { 'packages/:top/dist/out.txt': 'top2\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'inputs/project-directory-with-glob-character',
    category: 'inputs',
    kind: 'efficiency',
    title: 'A project directory named `*g` keys only its own files, not those of `big` beside it',
    why: 'A `*` in a directory name is a literal character. A tool that passes the name to git as a pattern matches `big` too, so an edit in `big` changes the key of `*g` and runs it for nothing. The project’s files are the ones under its own directory, whatever its name looks like.',
    from: ['git-spawns-once', 'stale-hit-git'],
    workspace: atDirs({ star: 'packages/*g', big: 'packages/big' }),
    steps: [
      { run: 'build', expect: { exit: 0, ran: ['star#build', 'big#build'] } },
      { write: { 'packages/big/src/a.txt': 'big2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['big#build'], notRan: ['star#build'] } },
      { write: { 'packages/*g/src/a.txt': 'star2\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          ran: ['star#build'],
          notRan: ['big#build'],
          files: { 'packages/*g/dist/out.txt': 'star2\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'cache/conflicted-input-keys-as-resolved',
    category: 'cache',
    kind: 'efficiency',
    title:
      'An input built during a merge conflict replays once the conflict is resolved with the same bytes',
    why: 'A key is about the bytes a task reads. During a merge conflict git lists the file once per side, but the file on disk is one file. A tool that hashes each listing keys the same bytes differently before and after `git add`, so marking the conflict resolved rebuilds a task whose inputs did not change.',
    from: ['git-oid'],
    workspace: one(build()),
    steps: [
      {
        sh: [
          'git checkout -q -b side',
          `printf 'side\\n' > ${A}`,
          'git commit -qam side',
          'git checkout -q -',
          `printf 'main\\n' > ${A}`,
          'git commit -qam main',
          '! git merge -q side',
        ].join(' && '),
      },
      { write: { [A]: 'fixed\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'fixed\n' } } },
      { sh: `git add ${A}` },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
    ],
  }),

  defineCase({
    id: 'sandbox/dependency-output-read-passes',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated task may read the outputs of a task it depends on',
    why: 'Reading what a dependency built is the reason to depend on it, and those outputs fold into the task’s key through the dependency. Refusing the read makes isolation unusable for every build that consumes another project. The grant is the dependency’s declared outputs.',
    from: ['sandbox-request'],
    needs: ['sandbox'],
    workspace: besideOutputs('a.js'),
    steps: [{ run: 'build', expect: { exit: 0, files: { [out('app')]: 'a\n' } } }],
  }),

  defineCase({
    id: 'sandbox/read-beside-dependency-output-fails',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated task that reads a dependency file beside its declared outputs fails',
    why: 'The dependency declared `gen/**/*.js` as its outputs, so only those files are what it hands on. `gen/note.txt` sits in the same folder but nothing keys it: an edit to it would replay the dependant’s stale result. Granting the whole folder hides that gap, so the read must fail.',
    from: ['sandbox-request'],
    needs: ['sandbox'],
    workspace: besideOutputs('note.txt'),
    steps: [{ run: 'build', expect: { exit: 'fail' } }],
  }),

  defineCase({
    id: 'affected/own-untracked-output-selects-nothing',
    category: 'affected',
    kind: 'efficiency',
    title: 'Outputs a task wrote and git does not track do not make its project affected',
    why: 'Running a build leaves its outputs in the tree, often without a `.gitignore` line for them. Those files are what the task produced, not a change anyone made. A tool that reads them as new sources selects every project that was built once, and an affected run turns into a full one.',
    from: ['affected', 'affected-dry-reasons'],
    needs: ['affected'],
    workspace: one(build({ inputs: ['**'] })),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\n' } } },
      { affected: 'build', base: 'HEAD', expect: { exit: 0, notRan: ['a#build'] } },
    ],
  }),
  defineCase({
    id: 'env/variable-named-proto-reaches-task',
    category: 'env',
    kind: 'correctness',
    title: 'A declared variable named `__proto__` reaches the task and keys it',
    why: '`__proto__` is a legal variable name. A tool that builds the task’s environment as a plain JavaScript object sets the object’s prototype instead of a variable, so the task never sees it while the key still counts it. The task then runs without a value the key says it had.',
    from: ['env'],
    needs: ['env-inputs', 'env-any-name'],
    workspace: one(
      build({
        command: "mkdir -p dist && env | sed -n 's/^__proto__=//p' > dist/out.txt",
        env: ['__proto__'],
      }),
    ),
    steps: [
      {
        run: 'build',
        env: { ['__proto__']: 'v1' },
        expect: { exit: 0, files: { [out('a')]: 'v1\n' } },
      },
      {
        run: 'build',
        env: { ['__proto__']: 'v2' },
        expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'v2\n' } },
      },
    ],
  }),
  defineCase({
    id: 'inputs/brace-holding-escaped-brackets',
    category: 'inputs',
    kind: 'correctness',
    title: 'A brace input naming `src` and the escaped `app/\\[id\\]` keys both directories',
    why: 'Next.js routes live in folders like `app/[id]`, so a glob must escape the brackets to name the folder. `{src,app/\\[id\\]}` names two directories, each a tree of inputs. A tool that stops expanding the brace once it sees an escape matches neither, so an edit to the route replays a stale build.',
    from: ['util-paths'],
    workspace: one(
      build({
        command: "mkdir -p dist && cat src/a.txt 'app/[id]/page.txt' > dist/out.txt",
        inputs: ['{src,app/\\[id\\]}'],
      }),
      { 'src/a.txt': 'a\n', 'app/[id]/page.txt': 'p1\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\np1\n' } } },
      { write: { 'packages/a/app/[id]/page.txt': 'p2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'a\np2\n' } } },
      { write: { [A]: 'a2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'a2\np2\n' } } },
    ],
  }),

  defineCase({
    id: 'outputs/brace-holding-escaped-brackets',
    category: 'outputs',
    kind: 'correctness',
    title: 'A brace output whose alternative escapes `[` and `]` restores both trees',
    why: '`{dist,app/\\[id\\]}/**` names two output trees, one of them a folder with brackets in its name. A tool that stops expanding the brace once it sees an escape saves neither. A hit then restores nothing and the build looks done while its files are missing.',
    from: ['util-paths'],
    workspace: one(
      build({
        command:
          "mkdir -p dist 'app/[id]' && cat src/a.txt > dist/out.txt && cat src/a.txt > 'app/[id]/gen.txt'",
        outputs: ['{dist,app/\\[id\\]}/**'],
      }),
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/a/dist': null, 'packages/a/app': null } },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: { [out('a')]: 'a\n', 'packages/a/app/[id]/gen.txt': 'a\n' },
        },
      },
    ],
  }),
  defineCase({
    id: 'sandbox/other-project-read-through-git-fails',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated task that reads another project’s file through git fails',
    why: 'Git’s object store holds every committed file of every project. A task that runs `git show` against it reads another project’s source without touching that project’s folder, and nothing keys the file. Walling off the folders but not the repository leaves the same stale-hit hole open through git.',
    from: ['sandbox-grants.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: build({
              command:
                'mkdir -p dist && git --git-dir=../../.git show HEAD:packages/b/src/b.txt > dist/out.txt',
              sandbox: {},
            }),
          },
          files: { 'src/a.txt': 'a\n' },
        },
        b: { files: { 'src/b.txt': 'b\n' } },
      },
    },
    steps: [{ run: 'build', expect: { exit: 'fail' } }],
  }),
  defineCase({
    id: 'outputs/hit-restores-a-default-dir-mode',
    category: 'outputs',
    kind: 'correctness',
    title: 'A hit gives a standing output directory back the default mode its build left',
    why: 'One build leaves `dist/d` at the default 755, another locks it to 700. Replaying the first must open the directory again, since the mode is part of what that build produced. A tool that restores only modes a task changed leaves the folder locked from the other build, and whatever reads it next sees a tree no build made.',
    from: ['restore-dir-mode'],
    workspace: one(
      build({
        command:
          'mkdir -p dist/d && cat src/a.txt > dist/d/f && if grep -q tight src/a.txt; then chmod 700 dist/d; fi',
      }),
      { 'src/a.txt': 'open\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [A]: 'tight\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'] } },
      { check: { modes: { 'packages/a/dist/d': 0o700 } } },
      { write: { [A]: 'open\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/d/f': 'open\n' } } },
      { check: { modes: { 'packages/a/dist/d': 0o755 } } },
    ],
  }),
  defineCase({
    id: 'graph/dependency-left-out-by-sparse-checkout-not-replayed',
    category: 'graph',
    kind: 'correctness',
    title: 'A task whose dependency a sparse checkout left out does not replay its old result',
    why: 'A sparse checkout leaves some projects off disk, and `app` builds from `lib`. With `lib` gone, nothing can say whether `app`’s stored result still fits, so replaying it is a guess. The run should fail or refuse, never go green on a build whose dependency is missing.',
    from: ['sparse-checkout-config'],
    workspace: { projects: { lib: chainProject('lib'), app: chainProject('app', ['lib']) } },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'lib\napp\n' } } },
      { sh: "git sparse-checkout set --no-cone '/*' '!/packages/lib/' && rm -rf packages/lib" },
      { run: 'build', projects: ['app'], expect: { exit: 'fail' } },
    ],
  }),
  defineCase({
    id: 'inputs/negation-matching-a-directory-link-name-keeps-its-files',
    category: 'inputs',
    kind: 'correctness',
    title: 'A negation that matches a directory link’s name still keys the files behind it',
    why: 'Inputs are `src/**` but not `src/**/*.skip`, and `src/l.skip` is a link to a shared folder the build reads. Under a real folder named `l.skip` the negation matches none of its files, so they stay inputs; a link must not change that. A tool that matches the negation against the link’s own name drops every file behind it, and an edit there replays the old build.',
    from: ['linked-inputs'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: build({
              command:
                'mkdir -p dist && find -L src -type f ! -name "*.skip" | sort | xargs cat > dist/out.txt',
              inputs: ['src/**', '!src/**/*.skip'],
            }),
          },
          files: { 'src/a.txt': 'a\n' },
        },
      },
      files: { 'top/f.txt': 'one\n' },
    },
    steps: [
      { link: { 'packages/a/src/l.skip': '../../../top' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\none\n' } } },
      { write: { 'top/f.txt': 'two\n' } },
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'a\ntwo\n' } } },
    ],
  }),
  defineCase({
    id: 'outputs/committed-output-kept-when-inputs-negate-the-outputs',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A committed edit under the outputs is not reverted by a replay when the inputs negate the outputs',
    why: 'Inputs are everything but `out/**`, the common way to keep a build’s own writes out of its inputs. `out/LICENSE` is committed source under the outputs. The negation keeps the build’s writes out, but the committed file still decides what a replay writes back: a tool that drops it with the rest replays the old LICENSE over the one just committed.',
    from: ['stale-hit-git'],
    workspace: one(
      {
        command: 'mkdir -p out && cat src/*.txt > out/out.txt',
        inputs: ['**', '!out/**'],
        outputs: ['out/**'],
      },
      { 'src/a.txt': 'a\n', 'out/LICENSE': 'license v1', '.gitignore': 'out/out.txt\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/a/out/LICENSE': 'license v2' } },
      { commit: 'license v2' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/out/LICENSE': 'license v2' } } },
    ],
  }),
  defineCase({
    id: 'outputs/write-through-linked-output-dir-reaches-reader',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A task reading the directory an output link points at sees what was written through the link',
    why: '`out` is a link to `gen` inside the same project, and `make` declares `out/**`, so its writes land in `gen`. `use` reads `gen/**`. A tool that records the write only under `out` keeps its old fingerprint of `gen/x` and replays the result from before, under a green run.',
    from: ['stale-hit-digest'],
    workspace: {
      projects: {
        a: {
          tasks: {
            make: { command: 'cp src/p.txt out/x', inputs: ['src/**'], outputs: ['out/**'] },
            use: {
              command: 'mkdir -p dist && cat gen/x > dist/r.txt',
              dependsOn: ['make'],
              dependencyInputs: false,
              inputs: ['gen/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/p.txt': '1\n', 'gen/x': '1\n', '.gitignore': 'out\n' },
        },
      },
    },
    steps: [
      { link: { 'packages/a/out': 'gen' } },
      { run: 'use', expect: { exit: 0, files: { 'packages/a/dist/r.txt': '1\n' } } },
      { write: { 'packages/a/src/p.txt': '2\n' } },
      {
        run: 'use',
        expect: {
          exit: 0,
          files: { 'packages/a/gen/x': '2\n', 'packages/a/dist/r.txt': '2\n' },
        },
      },
    ],
  }),
  defineCase({
    id: 'outputs/hit-restores-node-modules-the-build-wrote',
    category: 'outputs',
    kind: 'correctness',
    title: 'A hit restores the node_modules a build wrote inside its output directory',
    why: 'Nuxt writes its server to `.output/server`, with the packages it imports in `.output/server/node_modules`, and the build declares `.output/**`. That folder is the build’s own, not an install. A tool that skips every `node_modules` when it saves replays a server whose imports are gone.',
    from: ['output-nested-node-modules'],
    workspace: one(
      {
        command:
          'mkdir -p .output/server/node_modules/dep && cat src/a.txt > .output/server/node_modules/dep/index.mjs && echo app > .output/server/index.mjs',
        inputs: ['src/**'],
        outputs: ['.output/**'],
      },
      { 'src/a.txt': 'a\n', '.gitignore': '.output\n' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { sh: 'rm -rf packages/a/.output' },
      {
        run: 'build',
        expect: {
          exit: 0,
          notRan: ['a#build'],
          files: {
            'packages/a/.output/server/index.mjs': 'app\n',
            'packages/a/.output/server/node_modules/dep/index.mjs': 'a\n',
          },
        },
      },
    ],
  }),
  defineCase({
    id: 'sandbox/root-output-beside-output-dir-lands',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated task’s output file at its project root lands beside its output directory',
    why: 'TypeScript writes `dist/` and a `tsconfig.tsbuildinfo` at the project root, and a build declares both. An isolated task whose write to the root file is kept in a throwaway layer reports success while that output is gone: the next build has no buildinfo, and a hit restores nothing for it.',
    from: ['sandbox-grants.unsafe'],
    needs: ['sandbox'],
    workspace: one({
      command: 'mkdir -p dist && cat src/a.txt > dist/out.txt && cat src/a.txt > build.log',
      inputs: ['src/**'],
      outputs: ['dist/**', '*.log'],
      sandbox: { read: ['.'] },
    }),
    steps: [
      {
        run: 'build',
        expect: { exit: 0, files: { [out('a')]: 'a\n', 'packages/a/build.log': 'a\n' } },
      },
      { sh: 'rm -rf packages/a/dist packages/a/build.log' },
      {
        run: 'build',
        expect: {
          exit: 0,
          notRan: ['a#build'],
          files: { [out('a')]: 'a\n', 'packages/a/build.log': 'a\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'inputs/workspace-dependency-version-bump-repacks',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A new version of a workspace package a project depends on runs that project’s pack again',
    why: 'Packing or publishing a package writes the version each `workspace:*` dependency has now in place of the range. Here `app` packs a tarball that names `lib`, and `lib`’s version moves from 0.0.0 to 1.0.0 with no other change. A tool that keys `app` on what `lib` installs but not on `lib`’s own version replays the old tarball, and the release ships depending on a version of `lib` that is not the one released with it.',
    from: ['vx-lockfile/bun', 'vx-lockfile/npm'],
    workspace: {
      projects: {
        lib: { files: { 'src/a.txt': 'lib\n' } },
        app: {
          deps: ['lib'],
          tasks: {
            pack: {
              command:
                'mkdir -p dist && bun pm pack --destination dist --quiet >/dev/null && tar -xzOf dist/*.tgz package/package.json | grep -o \'"lib": *"[^"]*"\' > dist/out.txt',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/a.txt': 'app\n' },
        },
      },
    },
    steps: [
      { run: 'pack', expect: { exit: 0, files: { [out('app')]: '"lib": "0.0.0"\n' } } },
      {
        write: {
          'packages/lib/package.json': JSON.stringify(
            { name: 'lib', version: '1.0.0', private: true, dependencies: {} },
            null,
            2,
          ),
        },
      },
      { install: true },
      {
        run: 'pack',
        expect: { exit: 0, ran: ['app#pack'], files: { [out('app')]: '"lib": "1.0.0"\n' } },
      },
    ],
  }),

  defineCase({
    id: 'sandbox/root-package-missing-optional-file-passes',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated task of the root package may look for a file that is not there',
    why: 'Most tools try optional files first: a local override, a config in one of five spellings. In a workspace that is one package, or whose root has tasks of its own, those lookups happen in the root. A sandbox that reports a file that does not exist as a refused read fails every such tool, and isolation cannot be turned on there.',
    from: ['sandbox-grants.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command:
                'mkdir -p out && { { cat < local.txt; } 2>/dev/null || cat tools/gen.txt; } > out/gen.txt',
              inputs: ['tools/**'],
              outputs: ['out/**'],
              sandbox: { read: ['.'] },
            },
          },
          files: { 'tools/gen.txt': 'one\n' },
        },
        a: { tasks: { build: { command: 'true', cache: false } }, files: { 'src/a.txt': 'a\n' } },
      },
    },
    steps: [{ run: 'build', expect: { exit: 0, files: { 'out/gen.txt': 'one\n' } } }],
  }),

  // #6333: `go build` at a repo's root stamps the build with `git status`,
  // whose index refresh writes in the repository's data, which isolation
  // keeps read-only. vx failed the task on that refused write.
  defineCase({
    id: 'sandbox/root-package-git-status-passes',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated task of the root package may run `git status` over a stale index',
    why: 'Build tools stamp what they build with the repository state, and `git status` refreshes git’s index as it reads it. Isolation keeps the repository read-only, so that refresh is refused and git goes on without it. A sandbox that fails the task for it fails every such build run from the root.',
    from: ['sandbox-outside-git.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command:
                'git status --short > /dev/null && mkdir -p out && cat tools/gen.txt > out/gen.txt',
              inputs: ['tools/**'],
              outputs: ['out/**'],
              sandbox: { read: ['.', '.git'] },
            },
          },
          files: { 'tools/gen.txt': 'one\n' },
        },
      },
    },
    steps: [
      { commit: 'tools' },
      { sh: 'touch -d "@$(( $(date +%s) + 5 ))" tools/gen.txt' },
      { run: 'build', expect: { exit: 0, files: { 'out/gen.txt': 'one\n' } } },
    ],
  }),

  // PR 6363: a shared config linked into a project and granted by its own
  // name was refused unrun, the fix line naming the grant it had.
  defineCase({
    id: 'sandbox/linked-shared-config-granted-by-name-runs',
    category: 'sandbox',
    kind: 'correctness',
    title:
      'An isolated task reads a shared config linked into its project, granted by its own name',
    why: 'Teams keep one config at the root and link it into each package. The task names the link in its inputs and its grants, as it names any file of its own. A sandbox that refuses the link, or misses an edit of the shared file, fails or replays every such build.',
    from: ['sandbox-hidden-reads.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        app: {
          tasks: {
            build: {
              command: 'mkdir -p out && cat conf.json > out/conf.json',
              inputs: ['conf.json'],
              outputs: ['out/**'],
              sandbox: { read: ['conf.json'] },
            },
          },
        },
      },
    },
    steps: [
      { write: { 'shared/conf.json': 'one\n' } },
      { link: { 'packages/app/conf.json': '../../shared/conf.json' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'packages/app/out/conf.json': 'one\n' } } },
      { write: { 'shared/conf.json': 'two\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/app/out/conf.json': 'two\n' } } },
    ],
  }),

  // PR 6386: a tool that took the workspace's absolute path for a relative
  // one (next build) opened `<app>/<abs app>/…`, no such file anywhere, and
  // the task failed every run with no grant to name.
  defineCase({
    id: 'sandbox/read-repeating-the-workspace-path-passes',
    category: 'sandbox',
    kind: 'correctness',
    title:
      'An isolated task passes when it looks for a file under its own absolute path, taken as relative',
    why: 'Some build tools join the workspace path onto the project folder and look for files there that no machine has; they do it with no isolation too. Isolation that fails the task for it, with nothing to grant, makes such a build impossible to isolate.',
    from: ['sandbox-open-flags'],
    needs: ['sandbox'],
    workspace: one(
      {
        command:
          'cat ".$(pwd -P)/src/gone.txt" 2>/dev/null; mkdir -p out && cat src/a.txt > out/a.txt',
        inputs: ['src/**'],
        outputs: ['out/**'],
        sandbox: { read: ['src'], write: ['out/'] },
      },
      { 'src/a.txt': 'a\n' },
    ),
    steps: [{ run: 'build', expect: { exit: 0, files: { 'packages/a/out/a.txt': 'a\n' } } }],
  }),

  // PR 6387: the same in a root project, where the folder it meant was
  // missing too.
  defineCase({
    id: 'sandbox/root-read-repeating-the-workspace-path-passes',
    category: 'sandbox',
    kind: 'correctness',
    title:
      'An isolated root task passes when it looks for a file under its own absolute path, taken as relative',
    why: 'Some build tools join the workspace path onto the project folder and look for files there that no machine has, also when the project is the workspace root. Isolation that fails the task for it, with nothing to grant, makes such a build impossible to isolate.',
    from: ['sandbox-open-flags'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command:
                'cat ".$(pwd -P)/gone/package.json" 2>/dev/null; mkdir -p out && cat src/a.txt > out/a.txt',
              inputs: ['src/**'],
              outputs: ['out/**'],
              sandbox: { read: ['src'], write: ['out/'] },
            },
          },
          files: { 'src/a.txt': 'a\n' },
        },
      },
    },
    steps: [{ run: 'build', expect: { exit: 0, files: { 'out/a.txt': 'a\n' } } }],
  }),

  // A root project's folder is the workspace's, held read-only: `rm -rf
  // out` failed there while a project below the root could remove its own.
  defineCase({
    id: 'sandbox/root-clean-and-rebuild-output-dir-passes',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated root task may delete its whole output folder and write it again',
    why: 'A repository of one package builds at the workspace root, and `rm -rf dist && tsc` is how a great many builds start. The folder is a declared output there as anywhere. Isolation that allows this only below the root fails the same build in a repository of one package.',
    from: ['sandbox-grant-remove.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command: 'rm -rf out && mkdir out && cat src/a.txt > out/a.txt',
              inputs: ['src/**'],
              outputs: ['out/**'],
              sandbox: { read: ['src'], write: ['out/'] },
            },
          },
          files: { 'src/a.txt': 'a\n' },
        },
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'out/a.txt': 'a\n' } } },
      { write: { 'src/a.txt': 'b\n' } },
      { run: 'build', expect: { exit: 0, files: { 'out/a.txt': 'b\n' } } },
    ],
  }),

  // A root project's read of its folder is cut around the workspace's
  // walls, and a link among its entries was bound as its target: a
  // committed `CLAUDE.md -> AGENTS.md` read as a plain file.
  defineCase({
    id: 'sandbox/root-read-keeps-a-top-level-link',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated root task sees a committed link at the top of the repository as a link',
    why: 'Repositories keep links at their top (`CLAUDE.md` pointing at `AGENTS.md`, `docs` at a built folder). A task of the root package that reads its folder must see them as the links they are, or git calls the clean tree changed and a build stamps itself dirty.',
    from: ['sandbox-git-discovery.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command: 'mkdir -p out && readlink CLAUDE.md > out/l.txt',
              inputs: ['AGENTS.md', 'CLAUDE.md'],
              outputs: ['out/**'],
              sandbox: { read: ['.'] },
            },
          },
          files: { 'AGENTS.md': 'a\n' },
        },
      },
    },
    steps: [
      { link: { 'CLAUDE.md': 'AGENTS.md' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'out/l.txt': 'AGENTS.md\n' } } },
    ],
  }),

  // A root project's link laid as a link was still judged a link the
  // sandbox lacks: a granted write through it landed, and was reported.
  defineCase({
    id: 'sandbox/root-write-through-a-top-level-link-passes',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated root task writes through a top-level link into a folder it may write',
    why: 'A repository links a folder at its top (`node_modules` into a store, `cache` into a build folder). A root task granted the folder the link leads to writes through the link, as every tool does, and that write is the one it was granted.',
    from: ['sandbox-git-discovery.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command: 'mkdir -p out && echo x > cache/f && cp cache/f out/f',
              inputs: ['a.txt', 'cache', 'store/keep'],
              outputs: ['out/**'],
              sandbox: { read: ['.'], write: ['store/', 'out/'] },
            },
          },
          files: { 'a.txt': 'a\n', 'store/keep': '' },
        },
      },
    },
    steps: [
      { link: { cache: 'store' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'out/f': 'x\n' } } },
    ],
  }),

  // A write grant naming a top-level link of a root project lays that
  // link itself; laid twice, the task failed before it started.
  defineCase({
    id: 'sandbox/root-write-grant-on-a-top-level-link-runs',
    category: 'sandbox',
    kind: 'correctness',
    title:
      'An isolated root task granted a write through a top-level link to its build folder runs',
    why: 'A repository keeps its build in a folder and links a familiar name to it (`out` to `build/out`). A root task granted the link writes its build there, as it would with no sandbox.',
    from: ['sandbox-git-discovery.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command: 'cp a.txt out/a.txt',
              inputs: ['a.txt', 'out', 'build/out/keep'],
              outputs: ['build/out/a.txt'],
              sandbox: { read: ['.'], write: ['out/'] },
            },
          },
          files: { 'a.txt': 'a\n', 'build/out/keep': '' },
        },
      },
    },
    steps: [
      { link: { out: 'build/out' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'build/out/a.txt': 'a\n' } } },
    ],
  }),

  // A write grant naming a top-level link to a file: the link was bound
  // as its target, read-only, and the task's write through it failed.
  defineCase({
    id: 'sandbox/root-write-grant-on-a-top-level-file-link-runs',
    category: 'sandbox',
    kind: 'correctness',
    title: 'An isolated root task granted a write through a top-level link to a file runs',
    why: 'A repository links a familiar file name to a file elsewhere (`version.txt` to `build/version.txt`). A root task granted the link writes through it, as it would with no sandbox.',
    from: ['sandbox-git-discovery.unsafe'],
    needs: ['sandbox'],
    workspace: {
      projects: {
        root: {
          dir: '.',
          tasks: {
            build: {
              command: 'cat a.txt > o.txt',
              inputs: ['a.txt', 'o.txt', 'build/keep'],
              outputs: ['build/o.txt'],
              sandbox: { read: ['.'], write: ['o.txt'] },
            },
          },
          files: { 'a.txt': 'a\n', 'build/keep': '' },
        },
      },
    },
    steps: [
      { link: { 'o.txt': 'build/o.txt' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'build/o.txt': 'a\n' } } },
    ],
  }),

  // PR 6335: past the cap on one argument, the sandbox's mounts went to a
  // file and vx's own edits of the line were skipped: a link beside a
  // folder punched around a deep write grant was gone.
  defineCase({
    id: 'sandbox/many-folders-beside-a-deep-write-grant-keep-links',
    category: 'sandbox',
    kind: 'correctness',
    title:
      'An isolated task keeps a link beside a folder of thousands, with a write grant deep inside it',
    why: 'A package store holds thousands of folders, and a tool may write into its own package there. Isolation must still show the link the project reads that package through. A sandbox that loses the link fails the task on a file that is there.',
    from: ['sandbox-node-modules-link.unsafe'],
    needs: ['sandbox'],
    workspace: one(
      {
        command: 'mkdir -p store/x/pkg/out && cat lib/index.txt > store/x/pkg/out/o.txt',
        inputs: ['src/**'],
        outputs: ['store/x/pkg/out/**'],
        sandbox: { read: ['.'], write: ['store/x/pkg/out/'] },
      },
      { 'src/a.txt': 'a\n', 'store/x/pkg/index.txt': 'x 1\n' },
    ),
    steps: [
      {
        sh: 'cd packages/a && ln -s store/x/pkg lib && mkdir -p store/x/pkg/out && seq -f "store/dep-%g-pppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppp" 1 1200 | xargs mkdir -p',
      },
      { commit: 'store' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/store/x/pkg/out/o.txt': 'x 1\n' } } },
    ],
  }),

  // 310550e: a literal output that is a link out of its project, or a
  // dangling one, was saved empty, and the next run replayed nothing.
  defineCase({
    id: 'outputs/literal-link-outputs-restored',
    category: 'outputs',
    kind: 'correctness',
    title:
      'Outputs named outright that are links out of the project, or dangling, come back as links',
    why: 'A link the task writes is an output like any file, whether the pattern names it outright or matches it with a wildcard. One that leads out of its project, or to a file not there yet, is still the link the build made. A tool that stores nothing for it replays an entry without it, and the next run is green with the link gone.',
    from: ['output-links'],
    workspace: {
      ...one({
        command: 'ln -sfn ../../shared/x.txt up.txt && ln -sfn later.txt dang.txt',
        inputs: ['src/**'],
        outputs: ['up.txt', 'dang.txt'],
      }),
      files: { 'shared/x.txt': 'x\n' },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'packages/a/up.txt': null, 'packages/a/dang.txt': null } },
      { run: 'build', expect: { exit: 0 } },
      {
        check: {
          links: { 'packages/a/up.txt': '../../shared/x.txt', 'packages/a/dang.txt': 'later.txt' },
        },
      },
    ],
  }),

  // 01295d2: a pattern with no fixed directory (`**/dist/**`) pruned no
  // directory the clean before a build emptied, so the emptied one was
  // stored as an output of the next build.
  defineCase({
    id: 'outputs/emptied-dir-under-rootless-glob-not-replayed',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A directory the last build wrote, under `**/dist/**`, is not replayed by the next build',
    why: 'The build writes `dist/<name>/a.js`, and renaming the source moves it. The old directory belongs to the old build, so the new build’s replay must not bring it back, empty or not. A tool that stores it gives every later checkout a stale directory the command never made, and a tool reading `dist` sees a module that no longer exists.',
    from: ['output-prune-rooted'],
    workspace: one(
      {
        command: 'mkdir -p dist/$(cat src/name) && cat src/name > dist/$(cat src/name)/a.js',
        inputs: ['src/**'],
        outputs: ['**/dist/**'],
      },
      { 'src/name': 'old' },
    ),
    steps: [
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/old/a.js': 'old' } } },
      { write: { 'packages/a/src/name': 'new' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/new/a.js': 'new' } } },
      { write: { 'packages/a/dist': null } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/new/a.js': 'new' } } },
      { check: { missing: ['packages/a/dist/old'] } },
    ],
  }),

  // 3f5ad76: a task's shell killed by a signal left what it forked running
  // past the run, holding its pipes and ports.
  defineCase({
    id: 'failure/killed-shell-takes-its-children',
    category: 'failure',
    kind: 'correctness',
    title: 'A task whose shell is killed leaves nothing it started running',
    why: 'A shell killed by the kernel or a SIGKILL (out of memory, a watchdog) runs no cleanup of its own. What it forked is still the task’s, and the run that started it is the only thing that knows. A tool that lets those children run on leaves a server holding its port and a process writing into the outputs after the run says it failed.',
    from: ['dead-shell-group'],
    workspace: one({ command: 'sleep 60 & kill -9 $$', cache: false }),
    steps: [{ run: 'build', expect: { exit: 'fail', within: 30, alone: true } }],
  }),
  defineCase({
    id: 'inputs/link-to-own-outputs-replays',
    category: 'inputs',
    kind: 'efficiency',
    title: 'A link inside the inputs pointing at the task’s own outputs does not rerun every build',
    why: '`src/www` is a committed link to `../dist`, where the build writes, a common way to serve a build from the source tree. What the build writes there is its output, not its input. A tool that keys the files behind the link sees each build change its own key: the result is never saved or never hit, and every run rebuilds.',
    from: ['linked-inputs'],
    workspace: one(
      {
        command: 'mkdir -p dist && cat src/a.txt > dist/out.txt && date +%s%N > dist/stamp',
        inputs: ['src/**'],
        outputs: ['dist/**'],
      },
      { 'src/a.txt': 'a\n', '.gitignore': 'dist\n' },
    ),
    steps: [
      { link: { 'packages/a/src/www': '../dist' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/out.txt': 'a\n' } } },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
      { write: { 'packages/a/src/a.txt': 'b\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['a#build'], files: { 'packages/a/dist/out.txt': 'b\n' } },
      },
    ],
  }),
  defineCase({
    id: 'inputs/link-to-dependency-outputs-replays',
    category: 'inputs',
    kind: 'efficiency',
    title: 'A link inside the inputs to what a dependency writes replays once that output is back',
    why: '`src/www` is a committed link to `../gen`, which `gen` writes and `build` depends on. Switching the seed to a new value and back must replay both tasks: the second time, every input is one the tool has seen. A tool that keys the files behind the link as they stood before `gen` ran keys each build on the last run’s output, so it never saves or never hits, and builds again.',
    from: ['linked-inputs'],
    workspace: {
      projects: {
        a: {
          tasks: {
            gen: {
              command: 'mkdir -p gen && cat seed.txt > gen/g.txt',
              inputs: ['seed.txt'],
              outputs: ['gen/**'],
            },
            build: {
              command: 'mkdir -p dist && cat src/www/g.txt > dist/out.txt',
              dependsOn: ['gen'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'seed.txt': '1\n', 'src/a.txt': 'a\n', '.gitignore': 'gen\ndist\n' },
        },
      },
    },
    steps: [
      { link: { 'packages/a/src/www': '../gen' } },
      { commit: 'link' },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/out.txt': '1\n' } } },
      { write: { 'packages/a/seed.txt': '2\n' } },
      { run: 'build', expect: { exit: 0, files: { 'packages/a/dist/out.txt': '2\n' } } },
      { write: { 'packages/a/seed.txt': '1\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          notRan: ['a#gen', 'a#build'],
          files: { 'packages/a/dist/out.txt': '1\n' },
        },
      },
    ],
  }),
]
