// A task keys on what its project installs: an external dependency the
// lockfile resolves for that project (and for the projects it links). The
// harness installs offline, so every external package here is a local
// directory (`file:` or `link:`), changed by an edit to it or by pointing a
// manifest at another directory and installing again.
import { defineCase, projectDir, type ProjectSpec, type WorkspaceSpec } from '../src/spec.ts'
import { out } from './shapes.ts'

/** A project's package.json, its dependencies as written. */
function manifest(name: string, deps: Record<string, string> = {}): string {
  return JSON.stringify({ name, version: '0.0.0', private: true, dependencies: deps }, null, 2)
}

/** The root package.json, with fields a case adds (root dependencies, overrides). */
function rootManifest(projects: WorkspaceSpec['projects'], extra: object): string {
  return JSON.stringify(
    {
      name: 'conformance',
      private: true,
      packageManager: `bun@${Bun.version}`,
      workspaces: Object.entries(projects).map(([n, p]) => projectDir(n, p)),
      ...extra,
    },
    null,
    2,
  )
}

/** A local package `name` at `vendor/<dir>` holding v.txt = `<dir>`. */
function vendored(dir: string, name: string, deps: Record<string, string> = {}) {
  return {
    [`vendor/${dir}/package.json`]: JSON.stringify({ name, version: '1.0.0', dependencies: deps }),
    [`vendor/${dir}/v.txt`]: `${dir}\n`,
  }
}

/** A project whose build writes `command`'s stdout to dist/out.txt, keyed on src/**. */
function reader(name: string, deps: Record<string, string>, command: string): ProjectSpec {
  return {
    tasks: {
      build: {
        command: `mkdir -p dist && ${command} > dist/out.txt`,
        inputs: ['src/**'],
        outputs: ['dist/**'],
      },
    },
    files: { 'package.json': manifest(name, deps), 'src/a.txt': `${name}\n` },
  }
}

const FROM_CLOSURE = 'vx-lockfile/closure-per-project'

/** a → x, b → y, c → x and the workspace b; the root depends on nothing. */
function closures(): WorkspaceSpec {
  return {
    projects: {
      a: reader('a', { x: 'file:../../vendor/x1' }, 'cat node_modules/x/v.txt'),
      b: reader('b', { y: 'file:../../vendor/y1' }, 'cat node_modules/y/v.txt'),
      c: reader(
        'c',
        { b: 'workspace:*', x: 'file:../../vendor/x1' },
        'cat node_modules/x/v.txt node_modules/b/node_modules/y/v.txt',
      ),
    },
    files: {
      ...vendored('x1', 'x'),
      ...vendored('x2', 'x'),
      ...vendored('y1', 'y'),
      ...vendored('y2', 'y'),
    },
  }
}
const bumpY = [
  { write: { 'packages/b/package.json': manifest('b', { y: 'file:../../vendor/y2' }) } },
  { install: true as const },
]
/** The root moves its own dependency r to r2. */
const bumpRootNamed = [
  { write: { 'package.json': externalNamed('y1', undefined, 'r2').files!['package.json']! } },
  { install: true as const },
]
const bumpX = [
  { write: { 'packages/a/package.json': manifest('a', { x: 'file:../../vendor/x2' }) } },
  {
    write: {
      'packages/c/package.json': manifest('c', { b: 'workspace:*', x: 'file:../../vendor/x2' }),
    },
  },
  { install: true as const },
]

/** lib → dep, a `file:` directory at vendor/dep; other depends on nothing. */
function fileDir(spec = 'file:../../vendor/dep'): WorkspaceSpec {
  return {
    projects: {
      lib: reader('lib', { dep: spec }, 'cat node_modules/dep/*.txt'),
      other: reader('other', {}, 'cat src/a.txt'),
    },
    files: vendored('dep', 'dep'),
  }
}

/** lib → dep, a `file:` directory inside `other`'s own directory; third on its own. */
function extraInProject(): WorkspaceSpec {
  return {
    projects: {
      lib: reader('lib', { dep: 'file:../other/vendor' }, 'cat node_modules/dep/v.txt'),
      other: {
        ...reader('other', {}, 'cat src/a.txt'),
        files: {
          'package.json': manifest('other'),
          'src/a.txt': 'other\n',
          'vendor/package.json': JSON.stringify({ name: 'dep', version: '1.0.0' }),
          'vendor/v.txt': 'v1\n',
        },
      },
      third: reader('third', {}, 'cat src/a.txt'),
    },
  }
}

/** The root depends on the workspace lib; app declares nothing; lib → util. */
function rootDep(): WorkspaceSpec {
  const projects: WorkspaceSpec['projects'] = {
    app: {
      tasks: {
        build: {
          command: `mkdir -p dist && cat src/a.txt > dist/out.txt`,
          dependsOn: ['^build'],
          inputs: ['src/**'],
          outputs: ['dist/**'],
        },
      },
      files: { 'package.json': manifest('app'), 'src/a.txt': 'app\n' },
    },
    lib: {
      ...reader('lib', { util: 'workspace:*' }, 'cat src/a.txt'),
      tasks: {
        build: {
          command: 'mkdir -p dist && cat src/a.txt > dist/out.txt',
          dependsOn: ['^build'],
          inputs: ['src/**'],
          outputs: ['dist/**'],
        },
      },
    },
    util: {
      tasks: {
        build: {
          command: 'mkdir -p dist && cat src/a.txt > dist/out.txt',
          dependsOn: ['^build'],
          inputs: ['src/**'],
          outputs: ['dist/**'],
        },
      },
      files: { 'package.json': manifest('util'), 'src/a.txt': 'util\n' },
    },
  }
  return {
    projects,
    files: { 'package.json': rootManifest(projects, { devDependencies: { lib: 'workspace:*' } }) },
  }
}

/** b → yy (vendor/y) → z (vendor/z1); a → x on its own. The root may override z. */
function overridden(overrides?: Record<string, string>): WorkspaceSpec {
  const projects: WorkspaceSpec['projects'] = {
    a: reader('a', { x: 'file:../../vendor/x1' }, 'cat node_modules/x/v.txt'),
    b: reader('b', { yy: 'file:../../vendor/y' }, 'cat node_modules/yy/../z/v.txt'),
  }
  return {
    projects,
    files: {
      ...vendored('x1', 'x'),
      ...vendored('y', 'yy', { z: 'file:../z1' }),
      ...vendored('z1', 'z'),
      ...vendored('z2', 'z'),
      'package.json': rootManifest(projects, overrides ? { overrides } : {}),
    },
  }
}
const rootWith = (ws: WorkspaceSpec, extra: object) => rootManifest(ws.projects, extra)

const READ_X = 'cat "$(ls -d node_modules/x ../../node_modules/x 2>/dev/null | head -1)/v.txt"'

/** a takes x from the root's catalog, which points at vendor/`dir`; b takes nothing. */
function catalogued(dir: string): WorkspaceSpec {
  const projects: WorkspaceSpec['projects'] = {
    a: reader('a', { x: 'catalog:' }, READ_X),
    b: reader('b', {}, 'cat src/a.txt'),
  }
  return {
    projects,
    files: {
      ...vendored('x1', 'x'),
      ...vendored('x2', 'x'),
      'package.json': rootManifest(projects, { catalog: { x: `file:./vendor/${dir}` } }),
    },
  }
}

/** The root installs `foo` and `bar` from the named vendor directories; a reads both through the root. */
function rootAliases(foo: string, bar: string): WorkspaceSpec {
  const projects = {
    a: reader('a', {}, 'cat ../../node_modules/foo/v.txt ../../node_modules/bar/v.txt'),
  }
  return {
    projects,
    files: {
      ...vendored('x1', 'x'),
      ...vendored('y1', 'y'),
      'package.json': rootManifest(projects, {
        devDependencies: { foo: `file:./vendor/${foo}`, bar: `file:./vendor/${bar}` },
      }),
    },
  }
}

/** A local package `name` beside the repository, at `../outside/<dir>`, holding v.txt = `<dir>`. */
function outsideVendored(dir: string, name: string) {
  return {
    [`${dir}/package.json`]: JSON.stringify({ name, version: '1.0.0' }),
    [`${dir}/v.txt`]: `${dir}\n`,
  }
}

/** From a project's directory to `../outside/<dir>` beside the repository. */
const OUT = '../../../outside'

/** lib → dep (`protocol` + a directory beside the repository); other depends on nothing. */
function outsideDir(protocol: 'file:' | 'link:', dir = 'dep'): WorkspaceSpec {
  return {
    projects: {
      lib: reader('lib', { dep: `${protocol}${OUT}/${dir}` }, 'cat node_modules/dep/*.txt'),
      other: reader('other', {}, 'cat src/a.txt'),
    },
    outside: { ...outsideVendored('dep', 'dep'), ...outsideVendored('dep2', 'dep') },
  }
}

/** a installs `foo` and `bar`, each a `link:` to the named vendor directory. */
function linkAliases(foo: string, bar: string): ProjectSpec {
  return reader(
    'a',
    { foo: `link:../../vendor/${foo}`, bar: `link:../../vendor/${bar}` },
    'cat node_modules/foo/v.txt node_modules/bar/v.txt',
  )
}

/**
 * app → confdep, a registry package at `version`, or (with `via`) app →
 * confwrap@1.0.0 → confdep, the version only the lockfile names. The
 * harness installs offline, so both versions sit in Bun's cache, as a
 * registry install leaves them; bun.lock is byte for byte what Bun 1.4
 * writes for that install, so the install after the pull rewrites nothing.
 */
function registry(version: string, via = false): WorkspaceSpec {
  const cache = '.home/.cache/.bun/install/cache'
  const pkg = (name: string, v: string, deps: Record<string, string>, main: string) => ({
    [`${cache}/${name}@${v}@@@1/package.json`]: JSON.stringify({
      name,
      version: v,
      dependencies: deps,
    }),
    [`${cache}/${name}@${v}@@@1/index.js`]: main,
  })
  const [dep, spec] = via ? ['confwrap', '1.0.0'] : ['confdep', version]
  const wrap = via
    ? `\n\n    "confwrap": ["confwrap@1.0.0", "", { "dependencies": { "confdep": "^1.0.0" } }, ""],`
    : ''
  return {
    projects: {
      app: reader('app', { [dep]: spec }, `bun -e "process.stdout.write(require('${dep}'))"`),
    },
    files: {
      ...pkg('confdep', '1.0.0', {}, "module.exports = 'confdep 1.0.0\\n'\n"),
      ...pkg('confdep', '1.1.0', {}, "module.exports = 'confdep 1.1.0\\n'\n"),
      ...pkg('confwrap', '1.0.0', { confdep: '^1.0.0' }, "module.exports = require('confdep')\n"),
      'bun.lock': `{
  "lockfileVersion": 1,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "conformance",
    },
    "packages/app": {
      "name": "app",
      "version": "0.0.0",
      "dependencies": {
        "${dep}": "${spec}",
      },
    },
  },
  "packages": {
    "app": ["app@workspace:packages/app"],

    "confdep": ["confdep@${version}", "", {}, ""],${wrap}
  }
}
`,
    },
  }
}
const REGISTRY = '@acme:registry=https://npm.example.com/\n'

const FROM_INSTALLED = 'vx-lockfile/installed-tree'

const FROM_EXTERNAL = ['inputs-external', 'vx-lockfile/external-per-name']

/**
 * a → xx (vendor/xx → z, vendor/z1) and y; a's build reads z through xx and
 * is keyed on `xx` alone. c → y, keyed on all it installs. The root may
 * override z, and declares the tool r (vendor/r1 or vendor/r2).
 */
function externalNamed(y = 'y1', overrides?: Record<string, string>, r = 'r1'): WorkspaceSpec {
  const projects: WorkspaceSpec['projects'] = {
    a: {
      tasks: {
        build: {
          command: 'mkdir -p dist && cat node_modules/xx/../z/v.txt > dist/out.txt',
          inputs: ['src/**'],
          outputs: ['dist/**'],
          external: ['xx'],
        },
      },
      files: {
        'package.json': manifest('a', {
          xx: 'file:../../vendor/xx',
          y: `file:../../vendor/${y}`,
        }),
        'src/a.txt': 'a\n',
      },
    },
    c: {
      ...reader('c', { y: `file:../../vendor/${y}` }, 'cat node_modules/y/v.txt'),
    },
  }
  return {
    projects,
    files: {
      ...vendored('xx', 'xx', { z: 'file:../z1' }),
      ...vendored('z1', 'z'),
      ...vendored('z2', 'z'),
      ...vendored('y1', 'y'),
      ...vendored('y2', 'y'),
      ...vendored('r1', 'r'),
      ...vendored('r2', 'r'),
      'package.json': rootManifest(projects, {
        devDependencies: { r: `file:./vendor/${r}` },
        ...(overrides ? { overrides } : {}),
      }),
    },
  }
}
/** Both projects move to y2. */
const bumpYNamed = [
  { write: { 'packages/a/package.json': externalNamed('y2').projects.a!.files!['package.json']! } },
  { write: { 'packages/c/package.json': externalNamed('y2').projects.c!.files!['package.json']! } },
  { install: true as const },
]

export default [
  defineCase({
    id: 'inputs/lockfile-dependency-change-reruns',
    category: 'inputs',
    kind: 'correctness',
    title: 'A project’s external dependency changing in the lockfile runs its task again',
    why: 'An installed package is code the task runs or bundles, as much as its own source. When the lockfile resolves a different version for the project, the task’s output can change, so the task must run again. A runner blind to dependencies replays a build made with the old package, and an upgrade or a security fix never reaches what ships.',
    from: [FROM_CLOSURE],
    workspace: closures(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'x1\n' } } },
      ...bumpX,
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'x2\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/lockfile-linked-workspace-dependency-change-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A change to an external dependency of a workspace package a project links runs that project’s task again',
    why: 'What a project can import through a linked workspace package includes that package’s own dependencies. Here `c` reads `y` through `b`, so a new `y` reaches `c` even though `c`’s manifest never names it. A runner that keys `c` only on its direct dependencies replays a build made with the old `y`, and the change ships in `b` but not in `c`.',
    from: [FROM_CLOSURE],
    workspace: closures(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('c')]: 'x1\ny1\n' } } },
      ...bumpY,
      {
        run: 'build',
        expect: {
          exit: 0,
          ran: ['b#build', 'c#build'],
          files: { [out('b')]: 'y2\n', [out('c')]: 'x1\ny2\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'inputs/lockfile-change-outside-closure-replays',
    category: 'inputs',
    kind: 'efficiency',
    title: 'A lockfile change no part of a project’s dependencies holds replays its task',
    why: 'A lockfile holds every project’s dependencies, but each task uses only its own project’s share. A change to `y`, which `a` never installs, cannot change `a`’s output. A runner that keys every task on the whole lockfile rebuilds every project after any dependency bump, and in a large repo almost no change replays at all.',
    from: [FROM_CLOSURE],
    workspace: closures(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      ...bumpY,
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
    ],
  }),

  defineCase({
    id: 'affected/lockfile-change-selects-its-closure',
    category: 'affected',
    kind: 'correctness',
    title:
      'A committed dependency change selects the projects whose dependencies hold it, through a linked workspace too, and no other',
    why: 'The changed project edited no file of its own; only the lockfile records that a dependency it uses moved. That dependency is what it now imports, so its result can change. Selecting by changed files alone misses it, and selecting every project on any lockfile change runs far too much.',
    from: [FROM_CLOSURE],
    needs: ['affected'],
    workspace: closures(),
    steps: [
      ...bumpY,
      { commit: 'bump y' },
      {
        affected: 'build',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['b#build', 'c#build'], notRan: ['a#build'] },
      },
    ],
  }),

  defineCase({
    id: 'inputs/catalog-change-reruns-its-readers',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A catalog entry pointed elsewhere runs the task of the project that takes it, and no other',
    why: 'The project’s own manifest still says catalog:, so its files do not change; only the root and the lockfile do. The package it installs is now different, and so is what its build reads. The project that takes that entry must run again, and projects that do not take it must replay.',
    from: [FROM_CLOSURE],
    workspace: catalogued('x1'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'x1\n' } } },
      {
        write: {
          'package.json': rootWith(catalogued('x2'), { catalog: { x: 'file:./vendor/x2' } }),
        },
      },
      { install: true },
      {
        run: 'build',
        expect: { exit: 0, ran: ['a#build'], notRan: ['b#build'], files: { [out('a')]: 'x2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/reinstall-without-change-replays',
    category: 'inputs',
    kind: 'efficiency',
    title: 'Installing again with nothing changed replays every task',
    why: 'An install that resolves the same packages leaves every task’s dependencies as they were. A key built from what is resolved, not from file times or a fresh `node_modules`, stays the same. A runner that reruns after each install throws away the cache on every CI job, since most jobs install first.',
    from: [FROM_CLOSURE],
    workspace: closures(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['a#build', 'b#build', 'c#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/lockfile-alias-swap-reruns',
    category: 'inputs',
    kind: 'correctness',
    title: 'Swapping which packages two dependency names install runs the task again',
    why: 'The same packages are installed, but the name `foo` now resolves to the other one. A key that collects only the set of installed versions sees no change, though every `import` of `foo` now loads different code. The runner then replays output built with the old mapping. Each dependency name and what it resolves to must count together.',
    from: ['vx-lockfile/dependency-names'],
    workspace: {
      projects: {
        a: reader(
          'a',
          { foo: 'file:../../vendor/x1', bar: 'file:../../vendor/y1' },
          'cat node_modules/foo/v.txt node_modules/bar/v.txt',
        ),
      },
      files: { ...vendored('x1', 'x'), ...vendored('y1', 'y') },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'x1\ny1\n' } } },
      {
        write: {
          'packages/a/package.json': manifest('a', {
            foo: 'file:../../vendor/y1',
            bar: 'file:../../vendor/x1',
          }),
        },
      },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'y1\nx1\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/lockfile-root-alias-swap-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'Swapping which packages two of the root’s dependency names install runs a task reading them',
    why: 'Packages the root installs sit where every project resolves them, so a project can read them without naming them. Swapping which package the root’s `foo` and `bar` install changes what such a project loads. If the root’s dependencies are left out of the key, the task replays output built with the old packages under a green run.',
    from: ['vx-lockfile/dependency-names'],
    workspace: rootAliases('x1', 'y1'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'x1\ny1\n' } } },
      { write: { 'package.json': rootAliases('y1', 'x1').files!['package.json']! } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'y1\nx1\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/file-dir-dependency-edit-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit inside a local directory dependency runs the task of the project depending on it',
    why: 'A `file:` dependency is a local directory, and the lockfile names only its path. So when a file inside it changes, the lockfile stays the same while the installed code does not. A runner that keys on the lockfile alone replays the old build. The directory’s content is the dependency’s version and must be part of the key.',
    from: ['vx-lockfile/file-dir-dep'],
    workspace: fileDir(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { 'vendor/dep/v.txt': 'dep v2\n' } },
      { install: true },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep v2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/file-dir-dependency-edit-spares-others',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'An edit inside a local directory dependency replays the projects that do not depend on it',
    why: 'A local directory dependency belongs to the projects that install it, not to the whole workspace. `other` does not depend on it, so an edit there cannot change `other`’s output. Treating the edit as a change for every project reruns unrelated builds each time the vendored code moves, which wastes CI time with nothing gained.',
    from: ['vx-lockfile/file-dir-dep'],
    workspace: fileDir(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'vendor/dep/v.txt': 'dep v2\n' } },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['other#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/file-dir-dependency-new-file-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A file added to a local directory dependency runs the task of the project depending on it',
    why: 'A new file in a local directory dependency is installed with the rest and can be imported, globbed or bundled. The lockfile still names the same path, so only the directory’s file list shows the change. A runner that hashes only the files it saw before replays a build that misses the new file.',
    from: ['vx-lockfile/file-dir-dep'],
    workspace: fileDir(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'vendor/dep/w.txt': 'new\n' } },
      { install: true },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep\nnew\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/file-dir-dependency-linked-file-reruns',
    category: 'inputs',
    kind: 'correctness',
    title: 'An edit to a file a local directory dependency links to runs the task depending on it',
    why: 'A symlink in a local directory dependency installs as the file it points to, so that file is part of the dependency’s content. Editing it changes what the task reads, even though no file inside the directory changed. A runner that hashes the link text rather than its target replays output built from the old file.',
    from: ['vx-lockfile/file-dir-dep'],
    workspace: { ...fileDir(), files: { ...vendored('dep', 'dep'), 'vendor/shared.txt': 's1\n' } },
    steps: [
      { link: { 'vendor/dep/w.txt': '../shared.txt' } },
      { install: true },
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\ns1\n' } } },
      { write: { 'vendor/shared.txt': 's2\n' } },
      { install: true },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep\ns2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'cache/file-dir-dependency-built-by-a-task-is-saved',
    category: 'cache',
    kind: 'efficiency',
    title: 'A run that builds a local directory dependency saves its results',
    why: 'A Rust or codegen package often writes the folder another package depends on with `file:`. The task that uses it waits for the task that builds it, so its key already says what the folder is built from. A tool that takes the folder’s own files for a changed install throws the results away, and a fresh CI machine never gets a hit.',
    from: ['extra-moved-mid-run'],
    needs: ['package-manager'],
    workspace: {
      projects: {
        gen: {
          tasks: {
            build: {
              command: 'cp src/a.txt pkg/out.txt',
              inputs: ['src/**'],
              outputs: ['pkg/out.txt'],
            },
          },
          files: {
            '.gitignore': 'pkg/out.txt\n',
            'src/a.txt': 'a\n',
            'pkg/package.json': JSON.stringify({ name: 'dep', version: '1.0.0' }),
          },
        },
        web: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat ../gen/pkg/out.txt src/a.txt > dist/out.txt',
              dependsOn: ['gen#build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: {
            'package.json': manifest('web', { dep: 'file:../gen/pkg' }),
            'src/a.txt': 'web\n',
          },
        },
        other: reader('other', {}, 'cat src/a.txt'),
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('web')]: 'a\nweb\n' } } },
      {
        run: 'build',
        expect: {
          exit: 0,
          notRan: ['gen#build', 'web#build', 'other#build'],
          files: { [out('web')]: 'a\nweb\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'inputs/file-dir-dependency-own-node-modules-ignored',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'A change in a local directory dependency’s own node_modules replays the task depending on it',
    why: 'An install copies a local directory dependency without its `node_modules`, so files there never reach the project. A change inside it changes nothing the task reads. A runner that hashes it reruns the task whenever the dependency’s own tools install or update, which can be on every run.',
    from: ['vx-lockfile/file-dir-dep'],
    needs: ['package-manager'],
    workspace: fileDir(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'vendor/dep/node_modules/q/index.js': '// q\n' } },
      { run: 'build', expect: { exit: 0, notRan: ['lib#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/link-dir-dependency-edit-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit inside a `link:` directory dependency runs the task of the project depending on it',
    why: 'A `link:` dependency is a symlink to a directory, so an edit there is live in the project at once, with no install. The lockfile does not change, and the project’s own files do not either. A runner must still key on the linked directory’s content, or it replays the old build while the code it imports has changed.',
    from: ['vx-lockfile/file-dir-dep'],
    needs: ['package-manager'],
    workspace: fileDir('link:../../vendor/dep'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { 'vendor/dep/v.txt': 'dep v2\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep v2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/global-link-dependency-edit-reruns',
    category: 'inputs',
    kind: 'correctness',
    title: 'An edit inside a package linked by name (`link:dep`) runs the task depending on it',
    why: 'A `link:<name>` dependency points at a folder the user registered with `bun link`, so the manifest names no path at all. The folder is still what the project imports, and an edit there is live at once. A runner that keys only path-shaped links misses it and replays the old build.',
    from: ['vx-lockfile/linked-dirs'],
    workspace: {
      projects: {
        lib: reader('lib', {}, 'cat node_modules/dep/*.txt'),
        other: reader('other', {}, 'cat src/a.txt'),
      },
      files: vendored('dep', 'dep'),
    },
    steps: [
      { sh: 'cd vendor/dep && bun link >/dev/null' },
      { write: { 'packages/lib/package.json': manifest('lib', { dep: 'link:dep' }) } },
      // The manifest is written again, so a tool that keeps its scripts there gets them back.
      { configure: (ws) => ws },
      { install: true },
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { 'vendor/dep/v.txt': 'dep v2\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep v2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'affected/file-dir-dependency-edit-selects-dependent',
    category: 'affected',
    kind: 'correctness',
    title:
      'A committed edit inside a local directory dependency selects the project depending on it',
    why: 'A changed-projects check must follow the same edges a key does. The edit lies under `vendor/`, which belongs to no project, but `lib` installs that directory. If the check only maps changed paths to the project holding them, it finds nothing and CI skips `lib`, so a broken dependency merges untested.',
    from: ['vx-lockfile/file-dir-dep'],
    needs: ['affected'],
    workspace: fileDir(),
    steps: [
      { write: { 'vendor/dep/v.txt': 'dep v2\n' } },
      { commit: 'edit dep' },
      { install: true },
      { affected: 'build', base: 'HEAD~1', expect: { exit: 0, ran: ['lib#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/file-dep-inside-other-project-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit to a local dependency kept inside another project’s directory runs the task of the project depending on it',
    why: 'A local dependency kept in another project’s directory is still the dependency of the project that installs it. When its content changes, `lib`’s installed copy changes, and `lib`’s build must run again. A runner that counts the files only for the project holding them replays `lib`’s old build.',
    from: ['vx-lockfile/extra-in-project'],
    workspace: extraInProject(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'v1\n' } } },
      { write: { 'packages/other/vendor/v.txt': 'v2\n' } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'v2\n' } } },
    ],
  }),

  defineCase({
    id: 'affected/file-dep-inside-other-project-selects-dependent',
    category: 'affected',
    kind: 'correctness',
    title:
      'A committed edit to a local dependency kept inside another project’s directory selects the project depending on it',
    why: 'The edit is under `other`’s directory, but `lib` is the project that installs it. A changed-projects check that maps a path only to the project holding it selects `other` and skips `lib`. CI then never tests the project the change reaches, and a pull request that breaks `lib` shows green.',
    from: ['vx-lockfile/extra-in-project'],
    needs: ['affected'],
    workspace: extraInProject(),
    steps: [
      { write: { 'packages/other/vendor/v.txt': 'v2\n' } },
      { commit: 'edit dep' },
      { install: true },
      { affected: 'build', base: 'HEAD~1', expect: { exit: 0, ran: ['lib#build'] } },
    ],
  }),

  defineCase({
    id: 'affected/beside-file-dep-selects-owner-only',
    category: 'affected',
    kind: 'efficiency',
    title:
      'A committed edit beside a local dependency, in the project that holds it, selects only that project',
    why: 'Installing a local dependency from another project’s directory claims that directory, not the whole project. An edit to `other`’s source, next to it, reaches only `other`. Selecting `lib` too, or every project, makes each pull request touching `other` run tests that cannot fail from it.',
    from: ['vx-lockfile/extra-in-project'],
    needs: ['affected'],
    workspace: extraInProject(),
    steps: [
      { write: { 'packages/other/src/a.txt': 'other2\n' } },
      { commit: 'edit other' },
      {
        affected: 'build',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['other#build'], notRan: ['lib#build', 'third#build'] },
      },
    ],
  }),

  defineCase({
    id: 'inputs/link-to-workspace-dependency-change-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A change to the dependencies of a workspace package linked under another name runs the linking project’s task again',
    why: '`"y": "link:../b"` installs `b` itself, so what `a` imports through `y` is everything `b` reaches. When `b`’s dependency `ms` changes, `a` loads the new `ms` too. A runner that does not follow a link into a workspace package treats `y` as opaque, and replays `a`’s build made with the old `ms`.',
    from: ['vx-lockfile/link-to-workspace'],
    workspace: {
      projects: {
        a: reader('a', { y: 'link:../b' }, 'cat node_modules/y/node_modules/ms/v.txt'),
        b: reader('b', { ms: 'file:../../vendor/ms1' }, 'cat node_modules/ms/v.txt'),
      },
      files: { ...vendored('ms1', 'ms'), ...vendored('ms2', 'ms') },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'ms1\n' } } },
      { write: { 'packages/b/package.json': manifest('b', { ms: 'file:../../vendor/ms2' }) } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'ms2\n' } } },
    ],
  }),

  defineCase({
    id: 'graph/link-to-workspace-is-dependency',
    category: 'graph',
    kind: 'correctness',
    title: 'A workspace package linked under another name is a dependency: its build runs first',
    why: '`"y": "link:../b"` installs the workspace package `b`, just as `"b": "workspace:*"` does. `a` reads `b`’s build, so `b` must build first. A runner that only treats `workspace:` as a link between projects may build both at once, and `a` then reads a missing or old `dist`, failing or shipping stale code.',
    from: ['vx-lockfile/link-to-workspace'],
    needs: ['package-manager'],
    workspace: {
      projects: {
        a: {
          tasks: {
            build: {
              command: 'mkdir -p dist && cat node_modules/y/dist/out.txt src/a.txt > dist/out.txt',
              dependsOn: ['^build'],
              inputs: ['src/**'],
              outputs: ['dist/**'],
            },
          },
          files: { 'package.json': manifest('a', { y: 'link:../b' }), 'src/a.txt': 'a\n' },
        },
        b: reader('b', {}, 'cat src/a.txt'),
      },
    },
    steps: [
      {
        run: 'build',
        expect: {
          exit: 0,
          order: [['b#build', 'a#build']],
          files: { [out('a')]: 'b\na\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'inputs/nested-workspace-dependency-change-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A dependency change of a workspace nested in another’s directory runs the nested project’s task again',
    why: 'A workspace package can sit inside another project’s directory, and it keeps its own dependencies. When `n`’s dependency changes, `n`’s installed code changes, and its task must run again. A runner that finds a project’s dependencies by directory may give them to the outer project, and replay `n`’s old build.',
    from: ['vx-lockfile/npm-nested-workspace'],
    workspace: {
      projects: {
        a: reader('a', {}, 'cat src/a.txt'),
        n: {
          ...reader('n', { d: 'file:../../../../vendor/d1' }, 'cat node_modules/d/v.txt'),
          dir: 'packages/a/packages/n',
        },
      },
      files: { ...vendored('d1', 'd'), ...vendored('d2', 'd') },
    },
    steps: [
      {
        run: 'build',
        expect: { exit: 0, files: { 'packages/a/packages/n/dist/out.txt': 'd1\n' } },
      },
      {
        write: {
          'packages/a/packages/n/package.json': manifest('n', { d: 'file:../../../../vendor/d2' }),
        },
      },
      { install: true },
      {
        run: 'build',
        expect: {
          exit: 0,
          ran: ['n#build'],
          files: { 'packages/a/packages/n/dist/out.txt': 'd2\n' },
        },
      },
    ],
  }),

  defineCase({
    id: 'inputs/nested-workspace-dependency-change-spares-outer',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'A dependency change of a workspace nested in another’s directory replays the outer project’s task',
    why: 'A project inside another’s directory is a project of its own, with its own dependencies. A change to the nested project’s dependency does not touch the outer one, so the outer task should replay. A runner that folds nested manifests into the outer project reruns it on every change of the nested one.',
    from: ['vx-lockfile/npm-nested-workspace'],
    workspace: {
      projects: {
        a: reader('a', {}, 'cat src/a.txt'),
        n: {
          ...reader('n', { d: 'file:../../../../vendor/d1' }, 'cat node_modules/d/v.txt'),
          dir: 'packages/a/packages/n',
        },
      },
      files: { ...vendored('d1', 'd'), ...vendored('d2', 'd') },
    },
    steps: [
      { run: 'build', expect: { exit: 0 } },
      {
        write: {
          'packages/a/packages/n/package.json': manifest('n', { d: 'file:../../../../vendor/d2' }),
        },
      },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/override-reruns-reaching-project',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An override that forces a different transitive dependency runs the task of the project reaching it',
    why: 'An override in the root manifest can swap a package deep in a project’s dependency tree. Here `b` reaches `z` through `yy`, and the override replaces it. The project’s own manifest is unchanged, so a runner that keys only on direct dependencies replays `b`’s build with the old `z`. The resolved tree is what the task loads.',
    from: ['vx-lockfile/overrides-precise'],
    workspace: overridden(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('b')]: 'z1\n' } } },
      {
        write: { 'package.json': rootWith(overridden(), { overrides: { z: 'file:./vendor/z2' } }) },
      },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['b#build'], files: { [out('b')]: 'z2\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/override-spares-unreached-project',
    category: 'inputs',
    kind: 'efficiency',
    title: 'An override replays the task of a project that does not reach the overridden package',
    why: 'An override changes only the projects whose dependency tree contains the package it forces. `a` never reaches `z`, so its installed code is the same as before. A runner that treats any change to the root manifest as a change for every project rebuilds the whole workspace for a fix that touches one tree.',
    from: ['vx-lockfile/overrides-precise'],
    workspace: overridden(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      {
        write: { 'package.json': rootWith(overridden(), { overrides: { z: 'file:./vendor/z2' } }) },
      },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['a#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/override-respelled-same-resolution-replays',
    category: 'inputs',
    kind: 'efficiency',
    title: 'Respelling an override so it resolves the same package replays every task',
    why: 'What a task loads is the package an override resolves to, not how the override is written. `file:./vendor/z2` and `file:vendor/z2` install the same directory. A runner that keys on the manifest text reruns every task after a cosmetic edit. Keying on the resolution keeps the cache, and still sees a real change.',
    from: ['vx-lockfile/overrides-precise'],
    workspace: overridden({ z: 'file:./vendor/z2' }),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('b')]: 'z2\n' } } },
      { write: { 'package.json': rootWith(overridden(), { overrides: { z: 'file:vendor/z2' } }) } },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['a#build', 'b#build'] } },
    ],
  }),

  defineCase({
    id: 'graph/root-workspace-dependency-no-cycle',
    category: 'graph',
    kind: 'correctness',
    title: 'A package the root depends on that itself depends on another workspace forms no cycle',
    why: '`util` can reach `lib` through the root, but `lib` depends on `util`. Adding the root’s dependencies as an edge from every project would give `util` an edge back to `lib`, a cycle no manifest wrote. The runner would then refuse to build or pick an order at random. The root’s edge must not point a package at what depends on it.',
    from: ['vx-lockfile/root-workspace-dep'],
    needs: ['package-manager'],
    workspace: rootDep(),
    steps: [
      {
        run: 'build',
        projects: ['lib'],
        expect: { exit: 0, ran: ['util#build', 'lib#build'], order: [['util#build', 'lib#build']] },
      },
    ],
  }),

  // Local directory dependencies beside the repository, and `link:` ones:
  // a link installs nothing, so an edit behind it reaches the task with no
  // install, and the lockfile still names only the path.
  defineCase({
    id: 'inputs/outside-file-dependency-edit-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit inside a `file:` dependency beside the repository runs the task of the project depending on it',
    why: 'The dependency lives beside the repository, so no git status shows the edit and the lockfile names only its path. The task still reads its files through the install. A key built only from the repository misses the change and replays a result built from the old code.',
    from: ['vx-lockfile/outside-dir-dep'],
    workspace: outsideDir('file:'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { '../outside/dep/v.txt': 'dep v2\n' } },
      { install: true },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep v2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/outside-file-dependency-edit-spares-others',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'An edit inside a `file:` dependency beside the repository replays the projects that do not depend on it',
    why: 'Only the projects that depend on the outside folder read its files. An edit there cannot change the output of a project that never installs it. Running those projects again for a change they do not read spends a full build on each, every time the shared folder moves.',
    from: ['vx-lockfile/outside-dir-dep'],
    workspace: outsideDir('file:'),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { '../outside/dep/v.txt': 'dep v2\n' } },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['other#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/outside-file-dependency-retarget-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'Pointing a `file:` dependency at another directory beside the repository runs the task again',
    why: 'Pointing the dependency at another folder changes the code the task installs and reads, even if the name stays the same. The manifest and lockfile record the new path. A key that does not follow the new folder’s content replays a result built from the old folder.',
    from: ['vx-lockfile/outside-dir-dep', FROM_CLOSURE],
    workspace: outsideDir('file:'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { 'packages/lib/package.json': manifest('lib', { dep: `file:${OUT}/dep2` }) } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep2\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/outside-link-dependency-edit-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit inside a `link:` dependency beside the repository runs the task of the project depending on it, with no install',
    why: 'node_modules holds a link to the folder, so an edit there is what the task reads at once, with no install. Nothing in the repository changed, and git sees nothing. A key that only looks inside the repository replays the old output while the code it read has moved.',
    from: ['vx-lockfile/outside-dir-dep'],
    needs: ['package-manager'],
    workspace: outsideDir('link:'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { '../outside/dep/v.txt': 'dep v2\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep v2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/outside-link-dependency-new-file-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A file added to a `link:` dependency beside the repository runs the task of the project depending on it',
    why: 'A linked folder is read live, so a file added there is part of what the task can import, with no install. Adding a module is as much a change as editing one. A key that only hashed the files present at install time misses it, and the build replays without the new file.',
    from: ['vx-lockfile/outside-dir-dep'],
    needs: ['package-manager'],
    workspace: outsideDir('link:'),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { '../outside/dep/w.txt': 'new\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep\nnew\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/outside-link-dependency-edit-spares-others',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'An edit inside a `link:` dependency beside the repository replays the projects that do not depend on it',
    why: 'Only the projects that link the outside folder read its files. An edit there cannot change the output of a project that does not depend on it. Running every project on such an edit spends builds that produce the same bytes and makes a shared folder cost the whole workspace.',
    from: ['vx-lockfile/outside-dir-dep'],
    needs: ['package-manager'],
    workspace: outsideDir('link:'),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { '../outside/dep/v.txt': 'dep v2\n' } },
      { run: 'build', expect: { exit: 0, notRan: ['other#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/outside-link-dependency-retarget-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'Pointing a `link:` dependency at another directory beside the repository runs the task again',
    why: 'Pointing the link at another folder changes the code behind the same name, though the name is unchanged. The task reads the new folder’s files from then on. A key that keeps hashing the old target, or only the name, replays a result built from code that is no longer installed.',
    from: ['vx-lockfile/outside-dir-dep', FROM_CLOSURE],
    workspace: outsideDir('link:'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'dep\n' } } },
      { write: { 'packages/lib/package.json': manifest('lib', { dep: `link:${OUT}/dep2` }) } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep2\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/outside-link-dependency-reinstall-replays',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'Installing again with a `link:` dependency beside the repository unchanged replays the task',
    why: 'Installing again with nothing changed leaves the same link to the same folder with the same files. The task reads exactly what it read before, so its result is already on disk. Running it again because an install touched node_modules costs a full build for nothing.',
    from: ['vx-lockfile/outside-dir-dep'],
    workspace: outsideDir('link:'),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { install: true },
      { run: 'build', expect: { exit: 0, notRan: ['lib#build', 'other#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/link-dir-dependency-new-file-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A file added to a `link:` directory dependency runs the task of the project depending on it, with no install',
    why: 'A linked folder is read live, so a file added to it is something the task can now import, with no install step. Adding a module is as much a change as editing one. A key that only covers files known at install time replays the old build without the new file.',
    from: ['vx-lockfile/file-dir-dep'],
    needs: ['package-manager'],
    workspace: fileDir('link:../../vendor/dep'),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'vendor/dep/w.txt': 'new\n' } },
      {
        run: 'build',
        expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'dep\nnew\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/link-dir-dependency-edit-spares-others',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'An edit inside a `link:` directory dependency replays the projects that do not depend on it',
    why: 'Only the projects that link the folder read its files. An edit inside it cannot change the output of a project that does not depend on it. Running those projects again spends a build each on bytes that cannot differ, on every save in the shared folder.',
    from: ['vx-lockfile/file-dir-dep'],
    needs: ['package-manager'],
    workspace: fileDir('link:../../vendor/dep'),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      { write: { 'vendor/dep/v.txt': 'dep v2\n' } },
      { run: 'build', expect: { exit: 0, notRan: ['other#build'] } },
    ],
  }),

  defineCase({
    id: 'inputs/link-dir-dependency-retarget-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'Pointing a `link:` dependency at another directory in the repository runs the task again',
    why: 'Pointing the link at another folder in the repository changes the code behind the same name. The task reads the new folder from then on. A key that keeps hashing the old folder, or only the dependency’s name, replays a result built from code that is no longer linked.',
    from: ['vx-lockfile/file-dir-dep', FROM_CLOSURE],
    workspace: {
      projects: { lib: reader('lib', { x: 'link:../../vendor/x1' }, 'cat node_modules/x/v.txt') },
      files: { ...vendored('x1', 'x'), ...vendored('x2', 'x') },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'x1\n' } } },
      { write: { 'packages/lib/package.json': manifest('lib', { x: 'link:../../vendor/x2' }) } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'x2\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/link-dep-inside-other-project-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit to a `link:` dependency kept inside another project’s directory runs the task of the project depending on it',
    why: 'The edited folder sits inside another project’s directory, but the dependant links it and reads its files. Which project owns the folder on disk does not decide who reads it. A key that charges the edit only to the owner replays the dependant with code it no longer reads.',
    from: ['vx-lockfile/extra-in-project'],
    needs: ['package-manager'],
    workspace: {
      ...extraInProject(),
      projects: {
        ...extraInProject().projects,
        lib: reader('lib', { dep: 'link:../other/vendor' }, 'cat node_modules/dep/v.txt'),
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('lib')]: 'v1\n' } } },
      { write: { 'packages/other/vendor/v.txt': 'v2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['lib#build'], files: { [out('lib')]: 'v2\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/link-alias-swap-reruns',
    category: 'inputs',
    kind: 'correctness',
    title: 'Swapping which `link:` directories two dependency names point at runs the task again',
    why: 'The same two folders are linked as before, but each name now points at the other one. The task imports by name, so it now reads different code. A key that only collects the set of linked folders sees no change and replays a result built from the old pairing.',
    from: ['vx-lockfile/dependency-names'],
    workspace: {
      projects: { a: linkAliases('x1', 'y1') },
      files: { ...vendored('x1', 'x'), ...vendored('y1', 'y') },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'x1\ny1\n' } } },
      { write: { 'packages/a/package.json': linkAliases('y1', 'x1').files!['package.json']! } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'y1\nx1\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/alias-retarget-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'Pointing a dependency name at another package, the import name unchanged, runs the task again',
    why: 'The task imports the same name either way, but that name now resolves to a different package. What the task reads has changed even though its source has not. A key that sees only the import name, not what it installs to, replays a result built from the old package.',
    from: ['vx-lockfile/dependency-names'],
    workspace: {
      projects: { a: reader('a', { foo: 'file:../../vendor/x1' }, 'cat node_modules/foo/v.txt') },
      files: { ...vendored('x1', 'x'), ...vendored('y1', 'y') },
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'x1\n' } } },
      { write: { 'packages/a/package.json': manifest('a', { foo: 'file:../../vendor/y1' }) } },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'y1\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/outside-link-alias-edit-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'An edit behind a dependency installed under another name, linked from beside the repository, runs the task again',
    why: 'The dependency is installed under another name and linked from beside the repository, so neither git nor the name shows the edit. The task still reads the linked files. A key that follows only repository files, or the package’s own name, replays an output built from the old code.',
    from: ['vx-lockfile/dependency-names', 'vx-lockfile/outside-dir-dep'],
    needs: ['package-manager'],
    workspace: {
      projects: { a: reader('a', { foo: `link:${OUT}/dep` }, 'cat node_modules/foo/v.txt') },
      outside: outsideVendored('dep', 'dep'),
    },
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'dep\n' } } },
      { write: { '../outside/dep/v.txt': 'dep v2\n' } },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'dep v2\n' } } },
    ],
  }),
  defineCase({
    id: 'inputs/lockfile-pull-without-install-never-caches-the-old-package',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A pulled dependency bump run before the install never caches a build of the old package',
    why: 'A `git pull` brings the new manifest and lockfile but not the packages: until the install, `node_modules` still holds the old version. A task run then builds against the old package, and a runner that keys on the lockfile saves that build under the new lockfile’s key. After the install nothing in the key changes, so the stale build replays from then on, to teammates too through a shared cache. Refusing to run until the install, or keying on what is installed, keeps the new version’s build.',
    from: [FROM_INSTALLED],
    workspace: registry('1.0.0'),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'confdep 1.0.0\n' } } },
      {
        write: {
          'packages/app/package.json': manifest('app', { confdep: '1.1.0' }),
          'bun.lock': registry('1.1.0').files!['bun.lock']!,
        },
      },
      // What the pull brings beside them: the tool's own record of the lockfile (`vx lock`).
      { configure: (ws) => ws },
      { commit: 'pull: confdep 1.1.0' },
      { run: 'build', expect: { orRefused: true } },
      { install: true },
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'confdep 1.1.0\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/lockfile-pull-transitive-without-install-never-caches-the-old-package',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A pulled bump of a transitive dependency run before the install never caches a build of the old package',
    why: 'Here only the lockfile changes: app’s manifest still names confwrap 1.0.0, and the new lockfile resolves confwrap’s own dependency confdep to 1.1.0. Until the install, the old confdep is what confwrap loads. A runner that checks only the project’s direct dependencies against the install, or none, saves the build of the old package under the new lockfile’s key, and it replays after the install.',
    from: [FROM_INSTALLED],
    workspace: registry('1.0.0', true),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'confdep 1.0.0\n' } } },
      { write: { 'bun.lock': registry('1.1.0', true).files!['bun.lock']! } },
      // What the pull brings beside them: the tool's own record of the lockfile (`vx lock`).
      { configure: (ws) => ws },
      { commit: 'pull: confdep 1.1.0' },
      { run: 'build', expect: { orRefused: true } },
      { install: true },
      { run: 'build', expect: { exit: 0, files: { [out('app')]: 'confdep 1.1.0\n' } } },
    ],
  }),

  defineCase({
    id: 'inputs/external-unnamed-dependency-change-replays',
    category: 'inputs',
    kind: 'efficiency',
    title:
      'A change to an installed package a task does not name among its external dependencies replays it',
    why: 'A task that names the packages it uses says the rest cannot change its output. Here `a`’s build reads only `xx`, so a new `y` leaves it as it was, while `c`, keyed on all it installs, runs again. A runner that keys every task on all of its project’s packages reruns a lint or a test after each bump of a package it never loads.',
    from: FROM_EXTERNAL,
    needs: ['external-dependencies'],
    workspace: externalNamed(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'z1\n', [out('c')]: 'y1\n' } } },
      ...bumpYNamed,
      {
        run: 'build',
        expect: { exit: 0, ran: ['c#build'], notRan: ['a#build'], files: { [out('c')]: 'y2\n' } },
      },
    ],
  }),

  defineCase({
    id: 'inputs/external-named-dependency-transitive-change-reruns',
    category: 'inputs',
    kind: 'correctness',
    title: 'A change to what a named external dependency installs in turn runs the task again',
    why: 'Naming a package keys the task on that package and on everything it installs, since that is what loading it runs. Here an override swaps `z`, which `xx` installs, and `a`’s build reads it. A runner that keys only the named package’s own version replays a build made with the old `z`, under a green run.',
    from: FROM_EXTERNAL,
    needs: ['external-dependencies'],
    workspace: externalNamed(),
    steps: [
      { run: 'build', expect: { exit: 0, files: { [out('a')]: 'z1\n' } } },
      {
        write: {
          'package.json': externalNamed('y1', { z: 'file:./vendor/z2' }).files!['package.json']!,
        },
      },
      { install: true },
      { run: 'build', expect: { exit: 0, ran: ['a#build'], files: { [out('a')]: 'z2\n' } } },
    ],
  }),

  defineCase({
    id: 'affected/external-unnamed-dependency-change-skips-task',
    category: 'affected',
    kind: 'efficiency',
    title:
      'A committed change to a package a task does not name among its external dependencies leaves that task out of affected',
    why: 'Affected answers which tasks a change can reach, without running them. `a` installs the new `y`, but its build names only `xx`, so the change cannot reach it; `c`, keyed on all it installs, is selected. A runner that selects every task of a project whose packages moved runs work whose result it could have told was the same.',
    from: FROM_EXTERNAL,
    needs: ['external-dependencies'],
    workspace: externalNamed(),
    steps: [
      ...bumpYNamed,
      { commit: 'bump y' },
      {
        affected: 'build',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['c#build'], notRan: ['a#build'] },
      },
    ],
  }),
  defineCase({
    id: 'inputs/external-root-dependency-change-reruns',
    category: 'inputs',
    kind: 'correctness',
    title:
      'A change to a dependency the workspace root declares runs a task again, whatever its external dependencies name',
    why: 'A project lists the packages it uses, but the root’s are not its to choose: a compiler, a test runner or a config the whole workspace shares runs every task. Here the root moves `r` while `a`’s build names only `xx`. A runner that filters the root’s packages by the project’s list replays a build made with the old tool, under a green run.',
    from: FROM_EXTERNAL,
    needs: ['external-dependencies'],
    workspace: externalNamed(),
    steps: [
      { run: 'build', expect: { exit: 0 } },
      ...bumpRootNamed,
      { run: 'build', expect: { exit: 0, ran: ['a#build', 'c#build'] } },
    ],
  }),

  defineCase({
    id: 'affected/external-root-dependency-change-selects-task',
    category: 'affected',
    kind: 'correctness',
    title:
      'A committed change to a dependency the workspace root declares selects a task, whatever its external dependencies name',
    why: 'The root’s packages reach every project, and no project’s list can rule them out. Here the root moves `r` while `a`’s build names only `xx`. A runner that leaves `a` out of affected never checks the change against it, and the build that ships was made with the old tool.',
    from: FROM_EXTERNAL,
    needs: ['external-dependencies', 'affected'],
    workspace: externalNamed(),
    steps: [
      ...bumpRootNamed,
      { commit: 'bump r' },
      {
        affected: 'build',
        base: 'HEAD~1',
        expect: { exit: 0, ran: ['a#build', 'c#build'] },
      },
    ],
  }),

  defineCase({
    id: 'cache/registry-sign-in-replays',
    category: 'cache',
    kind: 'efficiency',
    title: 'A registry token a CI job writes into .npmrc replays the tasks',
    why: 'CI signs in to a private registry with a token that lives for one job, and writes it into the repository’s `.npmrc`. The token decides who may download, not what is installed, so no task’s result depends on it. A runner that keys the file as it stands gives every job keys of its own: nothing is ever replayed, and every job uploads it all again.',
    from: ['vx-lockfile/settings'],
    needs: ['package-manager'],
    workspace: {
      projects: { lib: reader('lib', {}, 'cat src/a.txt') },
      files: { '.npmrc': REGISTRY },
    },
    steps: [
      { write: { '.npmrc': `${REGISTRY}//npm.example.com/:_authToken=job-1\n` } },
      { run: 'build', expect: { exit: 0, ran: ['lib#build'] } },
      { write: { '.npmrc': `${REGISTRY}//npm.example.com/:_authToken=job-2\n` } },
      { run: 'build', expect: { exit: 0, notRan: ['lib#build'] } },
    ],
  }),

  defineCase({
    id: 'config/built-manifest-is-no-new-package',
    category: 'config',
    kind: 'correctness',
    title:
      'A package.json a build writes into its ignored output folder does not block the next run',
    why: 'A library that ships two module formats writes a `package.json` beside each. With packages listed as `packages/**`, that file matches the list, though git ignores the folder and no clone has it. A runner that takes it for a package the lockfile lacks refuses until an install, and that install writes build output into the lockfile.',
    from: ['vx-lockfile/ignored-member'],
    needs: ['package-manager'],
    workspace: {
      projects: {
        lib: reader(
          'lib',
          {},
          `mkdir -p dist/cjs && echo '{"name":"lib-cjs","type":"commonjs"}' > dist/cjs/package.json && cat src/a.txt`,
        ),
        app: reader('app', {}, 'cat src/a.txt'),
      },
      files: {
        'package.json': JSON.stringify({
          name: 'conformance',
          private: true,
          packageManager: `bun@${Bun.version}`,
          workspaces: ['packages/**'],
        }),
      },
    },
    steps: [
      { run: 'build', expect: { exit: 0, ran: ['lib#build', 'app#build'] } },
      // A task's definition changes, so the runner reads the workspace again.
      {
        configure: (ws) => {
          ws.projects['app']!.tasks!['build']!.command += ' && echo new >> dist/out.txt'
          return ws
        },
      },
      {
        run: 'build',
        expect: { exit: 0, ran: ['app#build'], files: { [out('app')]: 'app\nnew\n' } },
      },
    ],
  }),
]
