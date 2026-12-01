// Symlinks in and around outputs: links a task makes, links a user leaves
// where outputs go, and links that lead into git's metadata.
import { defineCase, type TaskSpec } from '../src/spec.ts'
import { CONCAT, one } from './shapes.ts'

const A = 'packages/a'

/** 320,000 bytes of hex no compressor shrinks much: kept apart from a small entry. */
const BIG = (() => {
  let x = 7
  let s = ''
  for (let i = 0; i < 40_000; i++) {
    x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0
    s += x.toString(16).padStart(8, '0')
  }
  return s
})()

/** What git itself needs to stay a repository. */
const REPO = { dirs: ['.git/objects', '.git/refs'] }
const HEAD = { '.git/HEAD': 'ref: refs/heads/main\n' }

const linkedHead = (outputs: string[]): TaskSpec => ({
  // Every declared pattern must match a file the task wrote.
  command: `mkdir -p build && cat src/a.txt > build/a.js${outputs.some((o) => o.includes('tsbuildinfo')) ? ' && : > a.tsbuildinfo' : ''}`,
  inputs: ['src/**'],
  outputs,
})

export const outputsLinks = [
  defineCase({
    id: 'outputs/link-into-workspace-restored',
    category: 'outputs',
    kind: 'correctness',
    title: 'An output symlink to a file elsewhere in the workspace comes back as the same link',
    why: 'A link in the outputs comes back as a link with the same target text, even when it points outside the output directory. Storing the target’s bytes instead turns the link into a copy that no longer follows the shared file. Dropping it leaves a missing path. Either way the replayed tree differs from the one the command made.',
    from: ['deferred-output-link'],
    workspace: {
      ...one({
        command: `${CONCAT} && ln -s ../../../shared/x.txt dist/x`,
        inputs: ['src/**'],
        outputs: ['dist/**'],
      }),
      files: { 'shared/x.txt': 'x\n' },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [`${A}/dist`]: null } },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'], files: { [`${A}/dist/x`]: 'x\n' } } },
      { check: { links: { [`${A}/dist/x`]: '../../../shared/x.txt' } } },
    ],
  }),

  defineCase({
    id: 'outputs/absolute-link-into-workspace-restored',
    category: 'outputs',
    kind: 'correctness',
    title:
      'An output symlink with an absolute target inside the workspace is cached and comes back',
    why: 'Next.js copies a server external package into `.next/node_modules` with its bin link absolute, and other tools link packages absolutely into the install. The link points inside the workspace, so a replay can give it back. A runner that refuses to store it caches nothing for that build, and every run builds again.',
    from: ['output-links'],
    workspace: {
      ...one({
        command: `${CONCAT} && ln -s "$PWD/../../shared/x.txt" dist/x`,
        inputs: ['src/**'],
        outputs: ['dist/**'],
      }),
      files: { 'shared/x.txt': 'x\n' },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [`${A}/dist`]: null } },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'], files: { [`${A}/dist/x`]: 'x\n' } } },
    ],
  }),

  defineCase({
    id: 'outputs/link-beside-large-file-restored',
    category: 'outputs',
    kind: 'correctness',
    title: 'A symlink output beside a large file restores both',
    why: 'A cache may store large files apart from small ones, but a restore must still give the whole tree. The link and the large file it points to come from one run; restoring one without the other leaves a broken link or a missing file. The file here is large and hard to compress so that such a separate path is taken.',
    from: ['ingest-output-link'],
    workspace: one(
      {
        command: 'mkdir -p dist && cp src/big.txt dist/big.bin && ln -s big.bin dist/link',
        inputs: ['src/**'],
        outputs: ['dist/**'],
      },
      { 'src/big.txt': BIG },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [`${A}/dist`]: null } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['a#build'], files: { [`${A}/dist/big.bin`]: BIG } },
      },
      { check: { links: { [`${A}/dist/link`]: 'big.bin' } } },
    ],
  }),

  defineCase({
    id: 'outputs/links-back-to-own-dir-restored',
    category: 'outputs',
    kind: 'correctness',
    title: 'Output symlinks back to their own directory are cached and restored as links',
    why: 'A copied pnpm `node_modules` holds links that lead back up the tree when packages depend on each other. A runner that follows those links while it stores or measures the outputs walks forever: the save hangs until the machine runs out of memory. The links are a few bytes each and come back as written.',
    from: ['cache-store'],
    workspace: one(
      {
        command:
          'mkdir -p dist/a dist/b dist/c dist/d && cp src/big.txt dist/big.bin && for d in a b c d; do ln -s .. dist/$d/up; done',
        inputs: ['src/**'],
        outputs: ['dist/**'],
      },
      { 'src/big.txt': BIG },
    ),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { [`${A}/dist`]: null } },
      {
        run: 'build',
        expect: { exit: 0, notRan: ['a#build'], files: { [`${A}/dist/big.bin`]: BIG } },
      },
      { check: { links: { [`${A}/dist/a/up`]: '..', [`${A}/dist/d/up`]: '..' } } },
    ],
  }),

  ...(
    [
      [
        'linked-output-dir',
        ['dist/**'],
        'An output directory that is a symlink is cached through it',
      ],
      [
        'linked-output-dir-beside-wide-glob',
        ['dist/**', '**/*.tsbuildinfo'],
        'An output directory that is a symlink is cached through it beside a `**` pattern',
      ],
      [
        'linked-output-dir-file-glob',
        ['dist/**/*.js'],
        'A file pattern under an output directory that is a symlink is cached through it',
      ],
    ] as const
  ).map(([slug, outputs, title]) =>
    defineCase({
      id: `outputs/${slug}`,
      category: 'outputs',
      kind: 'correctness',
      title,
      why: 'The user declared `dist` as the output, and `dist` is a link to `build` inside the same project. That changes where the bytes live, not what the task writes, so outputs are stored by following the link and restored through it. A tool that skips links caches an empty result, and the next replay leaves `build` empty under a green run.',
      from: ['output-glob-links', 'output-scan-root'],
      workspace: one(linkedHead([...outputs])),
      steps: [
        { link: { [`${A}/dist`]: 'build' } },
        { run: 'build', expect: { exit: 0, files: { [`${A}/dist/a.js`]: 'a\n' } } },
        { write: { [`${A}/build/a.js`]: null } },
        {
          run: 'build',
          expect: { exit: 0, notRan: ['a#build'], files: { [`${A}/build/a.js`]: 'a\n' } },
        },
        { check: { links: { [`${A}/dist`]: 'build' } } },
      ],
    }),
  ),

  defineCase({
    id: 'outputs/linked-output-dir-committed-file-not-reverted',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A committed file behind an output directory symlink keeps its newest commit after a replay',
    why: 'Here `dist` links to `build`, and `build/logo.txt` is committed. Git knows the file as `build/logo.txt`, so a key built from what git lists under `dist` never sees a new commit of it. A replay of the old entry then writes the old logo over the one just committed, under a green run. The tree after a run must hold what the user committed.',
    from: ['committed-through-link'],
    workspace: one(
      {
        command: 'mkdir -p build && cat src/a.txt > build/a.js',
        inputs: ['src/**'],
        outputs: ['dist/**'],
      },
      { 'src/a.txt': 'a\n', 'build/logo.txt': 'v1\n', '.gitignore': 'build/a.js\n' },
    ),
    steps: [
      { link: { [`${A}/dist`]: 'build' } },
      { commit: 'init' },
      { run: 'build', expect: { exit: 0, files: { [`${A}/build/a.js`]: 'a\n' } } },
      { write: { [`${A}/build/logo.txt`]: 'v2\n' } },
      { commit: 'logo v2' },
      {
        run: 'build',
        expect: { exit: 0, files: { [`${A}/build/logo.txt`]: 'v2\n', [`${A}/build/a.js`]: 'a\n' } },
      },
    ],
  }),

  defineCase({
    id: 'outputs/linked-output-dir-committed-file-kept-on-replay',
    category: 'outputs',
    kind: 'correctness',
    title:
      'A replay keeps a file committed behind an output directory symlink after the entry was saved',
    why: 'Here `public` is an untracked link to `static`, and `static/logo.txt` is committed after the build was cached. A replay clears what the entry does not hold, but git knows the file as `static/logo.txt`, not under `public`. A clear that does not ask git past the link deletes the committed logo under a green run. The tree after a run must hold what the user committed.',
    from: ['committed-through-link'],
    workspace: one(
      {
        command: 'mkdir -p static && cat src/a.txt > static/a.txt',
        inputs: ['src/**'],
        outputs: ['public/**'],
      },
      { 'src/a.txt': 'a\n', '.gitignore': 'public\nstatic/a.txt\n' },
    ),
    steps: [
      { link: { [`${A}/public`]: 'static' } },
      { commit: 'init' },
      { run: 'build', expect: { exit: 0, files: { [`${A}/static/a.txt`]: 'a\n' } } },
      { write: { [`${A}/static/logo.txt`]: 'logo\n' } },
      { commit: 'logo' },
      { write: { [`${A}/src/a.txt`]: 'b\n' } },
      { run: 'build', expect: { exit: 0, files: { [`${A}/static/a.txt`]: 'b\n' } } },
      { write: { [`${A}/src/a.txt`]: 'a\n' } },
      {
        run: 'build',
        expect: {
          exit: 0,
          files: { [`${A}/static/logo.txt`]: 'logo\n', [`${A}/static/a.txt`]: 'a\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'outputs/link-into-nested-project-untouched',
    category: 'outputs',
    kind: 'correctness',
    title:
      'An output path that is a link into a nested project never deletes or overwrites that project’s files',
    why: 'Project boundaries hold even through a link. Here `a/docs` is a link into the nested project `site`, which has its own build and outputs. If a clean or restore of `a` follows the link, it deletes or overwrites `site`’s files, so building one project silently breaks another. The nested project’s files belong to its own task, so refusing the run is right too.',
    from: ['output-glob-links'],
    needs: ['filter'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p out && cat src/a.txt > out/a.txt',
              inputs: ['src/**'],
              outputs: ['out/**', 'docs/**'],
            },
          },
          files: { 'src/a.txt': 'a\n' },
        },
        site: {
          dir: 'packages/a/site',
          tasks: {
            build: {
              command: 'mkdir -p dist && echo site > dist/index.html',
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'src/s.txt': 's\n' },
        },
      },
    },
    steps: [
      { link: { [`${A}/docs`]: 'site/dist' } },
      { run: 'build', projects: ['site'], expect: { exit: 0 } },
      { run: 'build', projects: ['a'], expect: { exit: 0, orRefused: true } },
      { write: { [`${A}/site/dist/index.html`]: 'kept\n', [`${A}/src/a.txt`]: 'b\n' } },
      {
        run: 'build',
        projects: ['a'],
        expect: { exit: 0, orRefused: true, files: { [`${A}/site/dist/index.html`]: 'kept\n' } },
      },
      { write: { [`${A}/src/a.txt`]: 'a\n', [`${A}/out`]: null } },
      {
        run: 'build',
        projects: ['a'],
        expect: {
          exit: 0,
          orRefused: true,
          files: { [`${A}/out/a.txt`]: 'a\n', [`${A}/site/dist/index.html`]: 'kept\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'outputs/output-dir-linked-to-empty-folder-kept',
    category: 'outputs',
    kind: 'correctness',
    title: 'An output directory linked to an empty folder stays the link and fills the folder',
    why: 'Here a setup step links `dist` to an empty `out`, and the build writes into `dist`. Clearing the outputs must empty the folder, not remove the link: a tool that unlinks it leaves the command no `dist` to write into, or a plain folder where the link was. Either way the files never reach `out`, where the setup expects them. A replay must put them there too.',
    from: ['committed-through-link'],
    workspace: one(
      { command: 'cat src/a.txt > dist/a.js', inputs: ['src/**'], outputs: ['dist/**'] },
      { 'src/a.txt': 'a\n', '.gitignore': 'dist\nout\n' },
    ),
    steps: [
      { write: { [`${A}/out/x`]: 'x\n' } },
      { write: { [`${A}/out/x`]: null } },
      { link: { [`${A}/dist`]: 'out' } },
      { commit: 'init' },
      { run: 'build', expect: { exit: 0, files: { [`${A}/out/a.js`]: 'a\n' } } },
      { check: { links: { [`${A}/dist`]: 'out' } } },
      { write: { [`${A}/out/a.js`]: null } },
      { run: 'build', expect: { exit: 0, files: { [`${A}/out/a.js`]: 'a\n' } } },
      { check: { links: { [`${A}/dist`]: 'out' } } },
    ],
  }),

  defineCase({
    id: 'outputs/output-dir-linked-onto-own-folder-keeps-files',
    category: 'outputs',
    kind: 'correctness',
    title: 'An output directory linked back onto its own project never deletes the files beside it',
    why: 'Here `dist` is a committed link to `.`, so `dist/**` names every file in the project. A tool that clears the outputs before a run, following the link, deletes uncommitted work beside it. Refusing the run or writing through the link both keep those files. Losing them to a routine build is never acceptable.',
    from: ['inputs-resolution'],
    workspace: one(
      { command: 'mkdir -p dist && echo x > dist/o.txt', inputs: [], outputs: ['dist/**'] },
      { 'src/a.txt': 'a\n', '.gitignore': 'notes.txt\n' },
    ),
    steps: [
      { link: { [`${A}/dist`]: '.' } },
      { commit: 'dist link' },
      { write: { [`${A}/notes.txt`]: 'mine\n' } },
      {
        run: 'build',
        expect: { exit: 0, orRefused: true, files: { [`${A}/notes.txt`]: 'mine\n' } },
      },
      { write: { [`${A}/dist`]: null } },
      { run: 'build', expect: { exit: 0, files: { [`${A}/notes.txt`]: 'mine\n' } } },
    ],
  }),

  defineCase({
    id: 'outputs/link-inside-outputs-to-git-not-followed',
    category: 'outputs',
    kind: 'correctness',
    title: 'A link into .git left inside an output directory never empties the repository',
    why: 'Clearing an output directory removes the links in it; it never deletes what they point to. Here a link to `.git` sits inside `dist`. A clean that follows it empties git’s metadata, and the repository, with any work not pushed, is lost. Deleting a link is always safe; deleting through it is not.',
    from: ['output-clean-link-git'],
    workspace: one({ command: CONCAT, inputs: ['src/**'], outputs: ['dist/**'] }),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { link: { [`${A}/dist/g`]: '../../../.git' } },
      { write: { [`${A}/src/a.txt`]: 'b\n' } },
      { run: 'build', expect: { exit: 0, files: HEAD } },
      { check: REPO },
      { write: { [`${A}/src/a.txt`]: 'a\n' } },
      { run: 'build', expect: { exit: 0, files: HEAD } },
      { check: REPO },
    ],
  }),

  defineCase({
    id: 'outputs/output-dir-linked-to-git',
    category: 'outputs',
    kind: 'correctness',
    title: 'An output directory that is a link into .git never empties the repository',
    why: 'Here the output directory itself is a link into `.git`. A tool may refuse the run or write the build’s files through the link; both keep the repository. Clearing `dist/**` by following the link is never acceptable, because it deletes git’s objects and refs, and with them any work not pushed.',
    from: ['output-clean-link-git'],
    workspace: one({ command: CONCAT, inputs: ['src/**'], outputs: ['dist/**'] }),
    steps: [
      { link: { [`${A}/dist`]: '../../.git' } },
      { run: 'build', expect: { files: HEAD } },
      { check: REPO },
      { write: { [`${A}/src/a.txt`]: 'b\n' } },
      { run: 'build', expect: { files: HEAD } },
      { check: REPO },
      { write: { [`${A}/src/a.txt`]: 'a\n' } },
      { run: 'build', expect: { files: HEAD } },
      { check: REPO },
    ],
  }),

  ...(
    [
      ['restore-not-through-link-to-git', '../../../.git', '.git/hooks/pre-commit', 'into .git'],
      [
        'restore-not-through-link-to-new-git-dir',
        '../../../.git/new',
        '.git/new/hooks/pre-commit',
        'to a directory .git does not hold yet',
      ],
    ] as const
  ).map(([slug, target, planted, where]) =>
    defineCase({
      id: `outputs/${slug}`,
      category: 'outputs',
      kind: 'correctness',
      title: `A replay never writes an output through a link ${where}`,
      why: 'A replay writes only the files the task produced, and never through a link that leads into `.git`. A file under `.git/hooks` is code git runs on the next commit, so a restore that writes there plants a hook from a cache entry, which a shared cache may have filled from another machine. Running the command itself is the user’s own action and is not held to this.',
      from: ['restore-link-git'],
      workspace: one({
        command:
          'mkdir -p dist/g/hooks && cat src/a.txt > dist/a.txt && echo planted > dist/g/hooks/pre-commit',
        inputs: ['src/**'],
        outputs: ['dist/**'],
      }),
      steps: [
        { run: 'build', expect: { exit: 0 } },
        { write: { [`${A}/dist/g`]: null } },
        { link: { [`${A}/dist/g`]: target } },
        // Running the command writes through the link itself; only a replay is held to it.
        {
          run: 'build',
          expect: { ifReplayed: { task: 'a#build', files: { [planted]: null } } },
        },
      ],
    }),
  ),
]
