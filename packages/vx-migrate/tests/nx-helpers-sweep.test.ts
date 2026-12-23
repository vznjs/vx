// Item 812's sweep of nx-inputs, nx-outputs and nx-deps: pure functions,
// held here by their exact outputs. Each row fails with one line undone.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { emptyNxInputs, expandNxInputs } from '../src/nx/nx-inputs.js'
import { mapNxOutputs, nxDefaultOutputs, nxProjectOutputs } from '../src/nx/nx-outputs.js'
import { mapNxDeps, matchNxProjects } from '../src/nx/nx-deps.js'

function inputs(entries: unknown[], named: Record<string, unknown[]> = {}) {
  const into = emptyNxInputs()
  const todos: string[] = []
  expandNxInputs(entries, named, { rel: 'packages/a', name: 'a' }, into, todos)
  return { ...into, todos }
}

describe('expandNxInputs', () => {
  // A named input and the target both naming one variable listed it twice,
  // and vx lock refuses a name listed twice in inputs.env.
  it('names an env variable once, however many inputs name it', () => {
    expect(inputs([{ env: 'A' }, 'base'], { base: [{ env: 'A' }, { env: 'B' }] }).envNames).toEqual(
      ['A', 'B'],
    )
  })

  // Nx runs a runtime command as written, at the workspace root, and
  // hashes its stdout and stderr whatever it exits: `cat {workspaceRoot}/x`
  // hashed cat's error, and vx's probe failed the task on its exit 1
  // (Growth, 2026-10-16). The tokens are the paths they name, from the root.
  it('a runtime command’s path tokens are the paths, from the workspace root', () => {
    const got = inputs([
      { runtime: 'cat {workspaceRoot}/toolver.txt' },
      { runtime: 'ls {workspaceRoot}' },
      { runtime: 'cat {projectRoot}/v.txt && echo {projectName}' },
    ])
    expect(got.runtimeCmds).toEqual([
      '(cat ./toolver.txt) || echo "exit $?"',
      '(ls .) || echo "exit $?"',
      '(cat packages/a/v.txt && echo a) || echo "exit $?"',
    ])
  })

  // A probe sees none of the shell's own variables, so `echo $API_URL` printed
  // nothing: the task built without the value and replayed for every other.
  it('a variable a runtime command names is an env input', () => {
    const got = inputs([
      { runtime: 'echo $API_URL "${MODE:-dev}" $API_URL' },
      { runtime: 'cat $HOME/.toolver' },
      { env: 'MODE' },
    ])
    expect(got.envNames).toEqual(['API_URL', 'MODE'])
  })

  // Nx keys a runtime command's stdout and stderr and runs on whatever it
  // exits (`hash_runtime.rs`); vx's probe failed the task on a non-zero
  // exit, so `git describe` in a repo with no tags stopped every run. The
  // mapped command exits 0 and keys the error and the exit code, and a
  // change in what the probe reads still changes what it prints.
  it('a runtime command that exits non-zero keys its error and exit code', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-nx-runtime-'))
    try {
      const [missing, exits, commented] = inputs([
        { runtime: 'cat {workspaceRoot}/v.txt' },
        { runtime: 'echo partial; exit 3' },
        { runtime: 'echo kept # a note' },
      ]).runtimeCmds
      const probe = (cmd: string) => {
        const r = Bun.spawnSync(['sh', '-c', cmd], { cwd: dir, stderr: 'pipe' })
        return [r.exitCode, r.stdout.toString().trim(), r.stderr.toString().trim()] as const
      }
      const [code, out, err] = probe(missing!)
      expect([code, out]).toEqual([0, 'exit 1'])
      expect(err).toContain('v.txt')
      await writeFile(path.join(dir, 'v.txt'), 'v2\n')
      expect(probe(missing!)).toEqual([0, 'v2', ''])
      expect(probe(exits!)).toEqual([0, 'partial\nexit 3', ''])
      expect(probe(commented!)).toEqual([0, 'kept', ''])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // Nx 23's `{ workingDirectory }` keys where Nx was started; a vx task
  // runs in its project dir wherever vx starts. It was a todo, "not
  // representable". CONTROL: another value is still one.
  it('a workingDirectory input is nothing to key', () => {
    const got = inputs([
      { workingDirectory: 'relative' },
      { workingDirectory: 'absolute' },
      { workingDirectory: 'elsewhere' },
    ])
    expect([got.files, got.wsFiles, got.runtimeCmds, got.todos]).toEqual([
      [],
      [],
      [],
      ['input {"workingDirectory":"elsewhere"} not representable in vx'],
    ])
  })

  // Nx 23's `includeIgnored` hashes the path from disk, which a vx glob
  // never sees. A literal is a workspace-root probe; a glob or a
  // dependency's fileset is a todo; a negated literal filters nothing.
  it('an includeIgnored fileset: a literal is probed, a glob is a todo', () => {
    const got = inputs([
      { fileset: '{projectRoot}/gen/api.json', includeIgnored: true },
      { fileset: "{workspaceRoot}/it's.env", includeIgnored: true },
      { fileset: '!{projectRoot}/gen/old.json', includeIgnored: true },
      { fileset: '{projectRoot}/gen/**', includeIgnored: true },
      { fileset: '{projectRoot}/gen/x', includeIgnored: true, dependencies: true },
    ])
    const todo = (e: unknown) =>
      `input ${JSON.stringify(e)}: vx keys only the files git lists, so a gitignored match is ` +
      'not in the key — read it with a inputs.workspaceRuntime probe'
    expect([got.files, got.wsFiles, got.runtimeCmds, got.todos]).toEqual([
      [],
      [],
      [
        `cat -- packages/a/gen/api.json 2>/dev/null; echo "$?"`,
        `cat -- 'it'\\''s.env' 2>/dev/null; echo "$?"`,
      ],
      [
        todo({ fileset: '{projectRoot}/gen/**', includeIgnored: true }),
        todo({ fileset: '{projectRoot}/gen/x', includeIgnored: true, dependencies: true }),
      ],
    ])
  })

  it('a negated {workspaceRoot} glob stays negated', () => {
    expect(inputs(['{workspaceRoot}/*.json', '!{workspaceRoot}/secret.json']).wsFiles).toEqual([
      '*.json',
      '!secret.json',
    ])
  })

  it('an unsupported token is reported, not read as a named input', () => {
    expect(inputs(['{options.src}/**']).todos).toEqual([
      'input "{options.src}/**" uses a token vx does not support',
    ])
  })

  // Nx reads a project fileset of negations alone as every project file but
  // those; the control keeps a positive glob's list as written.
  it('a project fileset of negations alone starts from every project file', () => {
    const named = { noMarkdown: ['!{projectRoot}/**/*.md'] }
    expect([
      inputs(['noMarkdown', '^noMarkdown'], named).files,
      inputs(['{projectRoot}/src/**', 'noMarkdown'], named).files,
      inputs(['!{workspaceRoot}/secret.json']).files,
    ]).toEqual([['**/*', '!**/*.md'], ['src/**', '!**/*.md'], []])
  })

  // Nx 24.0.7 reads a workspace fileset of negations alone as every
  // workspace file but those: a root file edit re-ran
  // `['{projectRoot}/src/**/*', '!{workspaceRoot}/docs/**']`, a docs edit
  // hit. Written as the negations alone, `vx lock` refused it.
  it('a workspace fileset of negations alone starts from every workspace file', () => {
    expect([
      inputs(['{projectRoot}/src/**', '!{workspaceRoot}/docs/**']).wsFiles,
      inputs(['!{workspaceRoot}/secret.json']).wsFiles,
      inputs(['{workspaceRoot}/docs/**', '!{workspaceRoot}/docs/x.md']).wsFiles,
      inputs(['{workspaceRoot}/packages/a/src/**', '!{workspaceRoot}/docs/**']).wsFiles,
    ]).toEqual([['**/*', '!docs/**'], ['**/*', '!secret.json'], ['docs/**', '!docs/x.md'], []])
  })

  it('a named input that names itself terminates', () => {
    const got = inputs(['prod'], { prod: ['prod', '{projectRoot}/src/**'] })
    expect([got.files, got.todos]).toEqual([['src/**'], []])
  })

  // @nx/vitest infers `{ json: "{workspaceRoot}/tsconfig.json", fields:
  // ["compilerOptions"] }`; dropped, a compilerOptions edit was a hit.
  it('a {json} input keys its whole file', () => {
    const got = inputs([
      { json: '{workspaceRoot}/tsconfig.json', fields: ['compilerOptions'] },
      { json: '{projectRoot}/package.json' },
      { json: 'tsconfig.base.json' },
    ])
    expect([got.files, got.wsFiles, got.todos]).toEqual([
      ['package.json'],
      ['tsconfig.json', 'tsconfig.base.json'],
      [],
    ])
  })

  it('fileset, input and each fold-through object form', () => {
    const got = inputs(
      [
        { fileset: '{projectRoot}/lib/**' },
        { input: 'prod' },
        { input: 'prod', dependencies: true },
        { input: 'prod', projects: ['x', 'y'] },
        { input: 'prod', projects: 'z' },
        '^prod',
        '!^prod',
        { externalDependencies: ['react'] },
        { dependentTasksOutputFiles: '**/*.d.ts' },
      ],
      { prod: ['{projectRoot}/src/**'] },
    )
    expect(got.files).toEqual(['lib/**', 'src/**'])
    expect(got.upstream).toEqual([
      { name: 'prod', of: 'deps' },
      { name: 'prod', of: ['x', 'y'] },
      { name: 'prod', of: ['z'] },
      { name: 'prod', of: 'deps' },
    ])
    expect(got.todos).toEqual([
      'input {externalDependencies: ["react"]}: a @vzn/vx-lockfile plugin keys each task on its project\'s and the root\'s dependencies — one only another project installs is not keyed',
      // `dependentTasksOutputFiles` is nothing to map: vx folds the upstream keys (G-49).
    ])
  })

  // Nx's `splitInputsIntoSelfAndDependencies` (nx 23.3) still reads the
  // pre-17 `projects: "dependencies"` as `^input` and `"self"` as the own input.
  it('the legacy projects: "dependencies" and "self" spellings', () => {
    const got = inputs(
      [
        { input: 'prod', projects: 'dependencies' },
        { input: 'lib', projects: 'self' },
      ],
      { prod: ['{projectRoot}/src/**'], lib: ['{projectRoot}/lib/**'] },
    )
    expect([got.files, got.upstream, got.todos]).toEqual([
      ['lib/**'],
      [{ name: 'prod', of: 'deps' }],
      [],
    ])
  })
})

// analogjs's 32 `eslint:lint` tasks each carried the todo for `eslint`, a
// root devDependency every task's key already holds.
describe('a {workspaceRoot} input on the root project', () => {
  // Nx globs it over the whole workspace; a vx project glob stops at the
  // root project's own files, so sherif's `{workspaceRoot}/**/package.json`
  // missed every package's manifest (TanStack Query). CONTROL: a
  // `{projectRoot}` glob there is the project's own, as in Nx.
  it("is a workspace glob; a {projectRoot} one stays the project's", () => {
    const into = emptyNxInputs()
    const todos: string[] = []
    expandNxInputs(
      ['{workspaceRoot}/**/package.json', '!{workspaceRoot}/**/*.md', '{projectRoot}/src/**/*'],
      {},
      { rel: '', name: 'root' },
      into,
      todos,
    )
    expect([into.files, into.wsFiles, todos]).toEqual([
      ['src/**/*'],
      ['**/package.json', '!**/*.md'],
      [],
    ])
  })
})

describe('externalDependencies the root declares', () => {
  const run = (names: string[], rootDeps: string[]) => {
    const todos: string[] = []
    expandNxInputs(
      [{ externalDependencies: names }],
      {},
      { rel: 'packages/a', name: 'a', rootDeps: new Set(rootDeps) },
      emptyNxInputs(),
      todos,
    )
    return todos
  }
  it('are nothing to map; one the root lacks is still a todo', () => {
    expect([
      run(['eslint', 'vitest'], ['eslint', 'vitest', 'nx']),
      run(['eslint', 'react'], ['eslint']),
    ]).toEqual([
      [],
      [
        'input {externalDependencies: ["eslint","react"]}: a @vzn/vx-lockfile plugin keys each task on its project\'s and the root\'s dependencies — one only another project installs is not keyed',
      ],
    ])
  })
})

describe('mapNxOutputs', () => {
  const out = (
    outputs: string[],
    projectRel = 'packages/a',
    options: Record<string, unknown> = {},
  ) => {
    const todos: string[] = []
    return { ...mapNxOutputs(outputs, options, projectRel, 'a', todos), todos }
  }

  it('a glob and a bare path, root-relative or not, are kept as written', () => {
    // A bare path is the file or the tree under it to core (`asTrees`);
    // `<path>/**` saved nothing under a file (Next 27).
    expect(
      out(['{projectRoot}/dist/*/types', '{workspaceRoot}/coverage', '{projectRoot}/bin/tool']),
    ).toEqual({
      outFiles: ['dist/*/types', 'bin/tool'],
      wsOutFiles: ['coverage'],
      todos: [],
    })
  })

  it('the root project’s plain path is its own output; another’s is normalized at the root', () => {
    expect(out(['dist'], '.').outFiles).toEqual(['dist'])
    expect(out(['./build/../out'], 'packages/a').wsOutFiles).toEqual(['out'])
  })

  // Mapped as a `!` workspace glob, core refused the project's whole
  // config and none of its tasks ran (item 1051).
  it('a negated output takes a path back beside its positives (A-44)', () => {
    expect(
      out(['{projectRoot}/dist', '!{projectRoot}/dist/cache', '!{workspaceRoot}/dist/a/tmp']),
    ).toEqual({ outFiles: ['dist', '!dist/cache'], wsOutFiles: [], todos: [] })
    expect(out(['dist/a', '!dist/a/tmp'])).toEqual({
      outFiles: [],
      wsOutFiles: ['dist/a', '!dist/a/tmp'],
      todos: [],
    })
  })

  it('an output whose option is unset is dropped, as Nx drops it', () => {
    for (const outputFile of [undefined, '', false, null]) {
      expect(
        out(['{options.outputFile}', '{projectRoot}/dist'], 'packages/a', { outputFile }),
      ).toEqual({
        outFiles: ['dist'],
        wsOutFiles: [],
        todos: [],
      })
    }
  })

  it('an object option and an unknown token are reported', () => {
    expect(out(['{options.outDir}', '{foo}/x'], 'packages/a', { outDir: { a: 1 } }).todos).toEqual([
      'output "{options.outDir}": option "outDir" is not a literal string — resolve manually',
      'output "{foo}/x" uses a token vx does not support',
    ])
  })

  // Nx's `getOutputsForTargetAndConfiguration` (nx 23.2): a number is its
  // text in the path, and an `outputPath` list is each of its paths. vx
  // dropped the first with a todo and read the second as no outputPath,
  // caching Nx's default directories instead, so a hit restored nothing.
  it('a number option is its text; an outputPath list is each path', () => {
    expect(out(['dist/v{options.n}'], 'packages/a', { n: 5 })).toEqual({
      outFiles: [],
      wsOutFiles: ['dist/v5'],
      todos: [],
    })
    // Zero too, as Nx 24.1 writes it: the output was dropped, so the task
    // wrote shard-0 and a hit restored nothing.
    expect(out(['{projectRoot}/shard-{options.shard}'], 'packages/a', { shard: 0 })).toEqual({
      outFiles: ['shard-0'],
      wsOutFiles: [],
      todos: [],
    })
    const todos: string[] = []
    expect(
      nxDefaultOutputs('build', { outputPath: ['dist/a', 'dist/b'] }, 'packages/a', todos),
    ).toEqual(['dist/a', 'dist/b'])
    expect(todos).toEqual([])
  })

  // nx-examples' @nx/angular:application build: `{options.outputPath.base}`
  // was read as one key, no output, and a hit restored nothing. A missing
  // leaf is no output, as Nx drops it.
  it('a dotted option path walks the options', () => {
    const got = out(['{options.outputPath.base}', '{options.outputPath.server}'], 'apps/products', {
      outputPath: { base: 'dist/apps/products', browser: '' },
    })
    expect([got.outFiles, got.wsOutFiles, got.todos]).toEqual([[], ['dist/apps/products'], []])
  })

  // Nx 24's `{options.x ?? fallback}` (`nx show target outputs`, 24.0.6:
  // `dist/libs/a`, `libs/a/o2/a-x`). The key was read as
  // `outputPath ?? {workspaceRoot`, found no value, and the output was
  // dropped without a todo: a miss saved nothing and a hit restored nothing.
  it('a `??` fallback is the option when set, else the fallback', () => {
    const outputs = [
      '{options.outputPath ?? {workspaceRoot}/dist/{projectRoot}}',
      '{projectRoot}/o2/{projectName}-{options.missing ?? x}',
    ]
    expect(out(outputs, 'libs/a')).toEqual({
      outFiles: ['o2/a-x'],
      wsOutFiles: ['dist/libs/a'],
      todos: [],
    })
    expect(out(outputs, 'libs/a', { outputPath: 'out/a', missing: 'm' })).toEqual({
      outFiles: ['o2/a-m'],
      wsOutFiles: ['out/a'],
      todos: [],
    })
    expect(out(['{options.a ?? {options.b}}'], 'libs/a', { b: 'dist/b' }).wsOutFiles).toEqual([
      'dist/b',
    ])
    expect(out(['{options.a ?? {options.b}}'], 'libs/a')).toEqual({
      outFiles: [],
      wsOutFiles: [],
      todos: [],
    })
    // A literal before a fallback, which Nx refuses, is a todo, never a path.
    expect(out(['{options.a ?? b ?? c}'], 'libs/a').todos).toEqual([
      'output "{options.a ?? b ?? c}" uses a token vx does not support',
    ])
  })
})

describe('mapNxDeps', () => {
  const ui: PackageMeta = {
    name: '@acme/ui',
    dir: '/w/ui',
    packageJson: { name: '@acme/ui' } as never,
    configPath: null,
  }
  const byNode = new Map([['ui', ui]])
  const deps = (entries: unknown[]) => {
    const todos: string[] = []
    return {
      deps: mapNxDeps(
        entries,
        byNode,
        (t) => t.startsWith('test:') || ['build', 'rsbuild:typecheck', ':x'].includes(t),
        () => null,
        (p, t) => p === 'ui' && t === 'build',
        todos,
      ),
      todos,
    }
  }

  // Nx 19.5+ expands a target glob over every target name in the workspace
  // and keeps each edge the project has. Read as `project:target`,
  // TanStack/router's `test:e2e--*` named project `test` and each of 140
  // aggregators lost the modes it fans out to (2026-09-28).
  it('a target glob expands over the workspace target names, in each form', () => {
    // `test:e2e--webkit` is another project's: this one's glob skips it.
    const names = [
      'build',
      'build-esm',
      'test:e2e--chromium',
      'test:e2e--firefox',
      'test:e2e--webkit',
      'lint',
    ]
    const todos: string[] = []
    const got = mapNxDeps(
      [
        'test:e2e--*',
        'ui:build*',
        '^lint',
        '^lin[t]',
        { target: 'build-{esm,cjs}', projects: ['ui'] },
      ],
      byNode,
      (t) => t === 'test:e2e--chromium' || t === 'test:e2e--firefox',
      () => null,
      (p, t) => p === 'ui' && (t === 'build' || t === 'build-esm'),
      todos,
      (ps) => [...ps],
      names,
    )
    expect({ got, todos }).toEqual({
      got: [
        'test:e2e--chromium',
        'test:e2e--firefox',
        '@acme/ui#build',
        '@acme/ui#build-esm',
        '^lint',
      ],
      todos: [],
    })
  })

  // A `[` never matches its own text as a glob: the Jest atomizer's
  // `test-ci--src/app/[id]/page.test.tsx` (a Next.js route) lost its edge,
  // so `test-ci` ran green without that file's tests (nrwl/nx#36661).
  it('an entry that names a target exactly is that target, glob characters and all', () => {
    const spec = 'test-ci--src/app/[id]/page.test.tsx'
    const names = ['build', spec, 'test-ci--src/a.test.tsx']
    const todos: string[] = []
    const got = mapNxDeps(
      [spec, { target: spec }, `^${spec}`, `ui:${spec}`],
      byNode,
      (t) => t === spec,
      () => null,
      (p, t) => p === 'ui' && t === spec,
      todos,
      (ps) => [...ps],
      names,
    )
    expect({ got, todos }).toEqual({
      got: [spec, `^${spec}`, `@acme/ui#${spec}`],
      todos: [],
    })
  })

  // Nx reads `projects: "ui"` as `["ui"]`, and `params: "ignore"` is its
  // default: the string form dropped the edge as unrepresentable, and every
  // `params` drew a todo about forwarding (item 1053).
  it('a lone projects string is a one-entry list; only params forward is a todo', () => {
    expect(deps([{ target: 'build', projects: 'ui', params: 'ignore' }])).toEqual({
      deps: ['@acme/ui#build'],
      todos: [],
    })
    expect(deps([{ target: 'build', params: 'forward' }]).todos).toEqual([
      'dependsOn `params: "forward"` is not supported — forward args via `vx run … -- args` instead',
    ])
    // CONTROL: a name that is no package still says so.
    expect(deps([{ target: 'build', projects: ['nope'] }]).todos).toEqual([
      'dependsOn project "nope" is not a workspace package — edge dropped',
    ])
  })

  it('a colon at the start is no project separator; an empty target after one is dropped', () => {
    expect(deps([':x', 'ui:'])).toEqual({
      deps: [':x'],
      todos: [
        'dependsOn "ui:" names "ui", which is not a workspace package in this graph — edge dropped',
      ],
    })
  })

  // Item 915: Nx splits at the colon only when the head names a project;
  // `bare:build`, neither a package nor a target here, keeps its todo.
  it('a colon string whose head is no package is this project’s target when it has one', () => {
    expect(deps(['test:unit', 'test:unit:ci', 'ui:build', 'bare:build'])).toEqual({
      deps: ['test:unit', 'test:unit:ci', '@acme/ui#build'],
      todos: [
        'dependsOn "bare:build" names "bare", which is not a workspace package in this graph — edge dropped',
      ],
    })
  })

  // Nx's `splitTargetFromNodes` (nx 23.3): this project's own target ranks
  // first, then the named project's whole target name. `ui:build:esm` read
  // as `build` in configuration `esm` reached ui's `build`; `ui:pack:esm`,
  // with no `pack` on ui, dropped the edge. `ui:build:ci`, with no
  // `build:ci` target, is no edge in Nx: a colon names no configuration.
  it('a colon target: own first, then the named project’s whole target name', () => {
    const todos: string[] = []
    const got = mapNxDeps(
      ['ui:build:esm', 'ui:pack:esm', 'ui:lint', 'ui:build:ci'],
      byNode,
      (t) => t === 'ui:lint',
      (_p, t, c) => (t === 'build' && c === 'ci' ? 'build:ci' : null),
      (p, t) => p === 'ui' && ['build', 'build:esm', 'pack:esm', 'lint'].includes(t),
      todos,
    )
    expect([got, todos]).toEqual([['@acme/ui#build:esm', '@acme/ui#pack:esm', 'ui:lint'], []])
  })

  it('object forms: self, a named project by its package name, and the ones vx cannot take', () => {
    expect(
      deps([
        { target: 'build', projects: 'self' },
        { target: 'build', projects: ['ui'] },
        { target: 'build', projects: 7 },
        { projects: 'self' },
      ]),
    ).toEqual({
      deps: ['build', '@acme/ui#build'],
      todos: [
        'dependsOn {"target":"build","projects":"self"}: Nx 24 refuses `projects: "self"` (run `nx repair`); vx reads it as older Nx did',
        'dependsOn {"target":"build","projects":7} not representable in vx',
        'dependsOn {"projects":"self"} has no target — dropped',
      ],
    })
  })

  // Nx 24.0.6 refuses a run over `projects: "self"` or `"dependencies"`
  // (`assertNotLegacyProjectsString`); nx() ran it unsaid (probed).
  it('names the legacy projects strings Nx 24 refuses', () => {
    expect(deps([{ target: 'build', projects: 'dependencies' }])).toEqual({
      deps: ['^build'],
      todos: [
        'dependsOn {"target":"build","projects":"dependencies"}: Nx 24 refuses `projects: "dependencies"` (run `nx repair`); vx reads it as older Nx did',
      ],
    })
  })

  // nx-examples: `targetDefaults` give every `typecheck` a `codegen` one
  // project declares. Nx adds no edge where the target is missing and
  // says nothing; passed through, core refused the whole run. CONTROL:
  // the targets that exist keep their edges.
  it('an edge to a target its project lacks is dropped, silently, in every form', () => {
    expect(
      deps([
        'codegen',
        { target: 'codegen' },
        { target: 'codegen', projects: 'self' },
        'ui:codegen',
        { target: 'codegen', projects: ['ui'] },
        'build',
        'ui:build',
      ]),
    ).toEqual({
      deps: ['build', '@acme/ui#build'],
      // The legacy form's own line, not the missing target's.
      todos: [
        'dependsOn {"target":"codegen","projects":"self"}: Nx 24 refuses `projects: "self"` (run `nx repair`); vx reads it as older Nx did',
      ],
    })
  })

  // An inferred target's name holds a colon (`rsbuild:typecheck`); split
  // there, `^rsbuild:typecheck` named project `^rsbuild` and was dropped.
  it('`^name` passes through whatever the name holds', () => {
    expect(deps(['^rsbuild:typecheck', '^build'])).toEqual({
      deps: ['^rsbuild:typecheck', '^build'],
      todos: [],
    })
  })
})

// Item 912: Nx interpolates `{workspaceRoot}`, `{projectRoot}` and
// `{projectName}` anywhere in a path. Only a leading token was read, so
// `@nx/jest`'s `{workspaceRoot}/coverage/{projectRoot}` output became the
// literal glob `coverage/{projectRoot}/**` and a hit restored nothing.
describe('a token anywhere in a path interpolates as Nx does', () => {
  it('outputs: after the root, in the name, and one that lands in the project', () => {
    const todos: string[] = []
    const got = mapNxOutputs(
      [
        '{workspaceRoot}/coverage/{projectRoot}',
        '{workspaceRoot}/dist/{projectName}',
        '{workspaceRoot}/packages/a/build',
        'dist/{options.a}/{options.b}',
        '{workspaceRoot}/../escape',
      ],
      { a: 'x', b: 'y' },
      'packages/a',
      'a',
      todos,
    )
    expect(got).toEqual({
      outFiles: ['build'],
      wsOutFiles: ['coverage/packages/a', 'dist/a', 'dist/x/y'],
    })
    expect(todos).toEqual(['output "{workspaceRoot}/../escape" uses a token vx does not support'])
  })

  it('outputs of the root project', () => {
    const got = mapNxOutputs(['{workspaceRoot}/coverage/{projectRoot}x'], {}, '.', 'r', [])
    // A workspace path, as the root's inputs: it may lie in a nested project.
    expect(got).toEqual({ outFiles: [], wsOutFiles: ['coverage/x'] })
  })

  it('inputs: in and out of the project, negated too', () => {
    const got = inputs([
      '{workspaceRoot}/coverage/{projectRoot}/**',
      '{projectRoot}/src/{projectName}.ts',
      '!{workspaceRoot}/cfg/{projectName}.json',
    ])
    expect([got.files, got.wsFiles, got.todos]).toEqual([
      ['src/a.ts'],
      ['coverage/packages/a/**', '!cfg/a.json'],
      [],
    ])
  })
})

// A project dir is a path, not a glob: `packages/a{b}` read as a token
// dropped every `{projectRoot}` path with a todo, and `packages/[x]` read
// as a class became `packages/{[x],x}`, another project's tree too.
describe('a project dir holding glob characters stays literal', () => {
  const dirInputs = (rel: string, entries: unknown[], outputs: string[]) => {
    const into = emptyNxInputs()
    const todos: string[] = []
    expandNxInputs(entries, {}, { rel, name: 'a', outputs }, into, todos)
    return [into.files, into.wsFiles, into.runtimeCmds, todos]
  }

  it('outputs: in the project, at the root, and Nx’s defaults', () => {
    const outputs = ['{projectRoot}/dist', '{workspaceRoot}/coverage/{projectRoot}']
    const todos: string[] = []
    expect(mapNxOutputs(outputs, {}, 'packages/a{b}', 'a', todos)).toEqual({
      outFiles: ['dist'],
      wsOutFiles: ['coverage/packages/a\\{b\\}', 'coverage/packages/a\\{b\\}/**'],
    })
    expect(mapNxOutputs(outputs, {}, 'packages/[x]', 'a', todos)).toEqual({
      outFiles: ['dist'],
      wsOutFiles: ['coverage/packages/\\[x\\]', 'coverage/packages/\\[x\\]/**'],
    })
    const defaults = nxDefaultOutputs('build', {}, 'packages/a{b}', todos, new Set())
    expect(mapNxOutputs(defaults, {}, 'packages/a{b}', 'a', todos)).toEqual({
      outFiles: ['dist/**', 'build/**', 'public/**'],
      wsOutFiles: ['dist/packages/a\\{b\\}/**'],
    })
    expect(todos).toEqual([])
  })

  it('the literal outputs inputs are checked against', () => {
    const targets = {
      build: { outputs: ['{projectRoot}/dist', '{workspaceRoot}/cov/{projectRoot}'] },
    }
    expect(nxProjectOutputs(targets, 'packages/a{b}', 'a')).toEqual([
      'packages/a{b}/dist',
      'cov/packages/a{b}',
    ])
  })

  it('inputs: own, negated, at the root, an output skipped, a probed literal', () => {
    const entries = [
      '{projectRoot}/src/**',
      '!{projectRoot}/**/*.md',
      '{workspaceRoot}/cfg/{projectRoot}.json',
      '{projectRoot}/dist/**',
      { fileset: '{projectRoot}/.env', includeIgnored: true },
    ]
    expect(dirInputs('packages/a{b}', entries, ['packages/a{b}/dist'])).toEqual([
      ['src/**', '!**/*.md'],
      ['cfg/packages/a\\{b\\}.json'],
      ['cat -- \'packages/a{b}/.env\' 2>/dev/null; echo "$?"'],
      [],
    ])
    expect(dirInputs('packages/[x]', entries, ['packages/[x]/dist'])).toEqual([
      ['src/**', '!**/*.md'],
      ['cfg/packages/\\[x\\].json'],
      ['cat -- \'packages/[x]/.env\' 2>/dev/null; echo "$?"'],
      [],
    ])
  })
})

// Item 914: vx has no extglobs, so Nx's default `production` negation
// excluded nothing; and item 912 read a brace set as an unknown token.
describe('Nx glob grammar in inputs', () => {
  it('a brace set is a glob, not a token', () => {
    const got = inputs(['{projectRoot}/**/*.{ts,tsx}', '{workspaceRoot}/{a,b}.json'])
    expect([got.files, got.wsFiles, got.todos]).toEqual([['**/*.{ts,tsx}'], ['{a,b}.json'], []])
  })

  it('a class passes through', () => {
    const got = inputs(['{projectRoot}/src/**/*.[jt]s', '!{projectRoot}/**/*.[!j]sx'])
    expect([got.files, got.todos]).toEqual([['src/**/*.[jt]s', '!**/*.[!j]sx'], []])
  })

  it('Nx’s default production negation excludes the spec files', () => {
    const got = inputs(['!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)'])
    expect([got.files, got.todos]).toEqual([['**/*', '!**/{*.,}{spec,test}.[jt]s{x,}'], []])
  })

  // Nx's native glob reads a bare `(a|b)` as `{a,b}` and `(a)` as `a`; read
  // as literal text, `src/*.(js|ts)` keyed on nothing and an edit hit.
  it('a bare group is its alternatives', () => {
    const got = inputs(['{projectRoot}/src/*.(js|ts)', '!{projectRoot}/src/(gen)/**'])
    expect([got.files, got.todos]).toEqual([['src/*.{js,ts}', '!src/gen/**'], []])
  })

  it('a bare group whose alternative holds a brace or a comma is a todo', () => {
    const got = inputs(['{projectRoot}/src/*.({a,b}|c)'])
    expect([got.files, got.todos]).toEqual([
      [],
      ['input "{projectRoot}/src/*.({a,b}|c)": glob syntax vx cannot take — map manually'],
    ])
  })

  it('what has no safe form is a todo', () => {
    const got = inputs(['{projectRoot}/+(a|b).ts', '!{projectRoot}/!(a).ts'])
    expect([got.files, got.todos]).toEqual([
      [],
      [
        'input "{projectRoot}/+(a|b).ts": glob syntax vx cannot take — map manually',
        'input "!{projectRoot}/!(a).ts": glob syntax vx cannot take — map manually',
      ],
    ])
  })

  // Nx's matcher (globset, literal separator) reads `**` glued to text as
  // `*`, one level; core refuses the glued spelling, so copied verbatim it
  // failed the load.
  it('a ** glued to text is one level, as Nx reads it, in inputs and outputs', () => {
    const got = inputs(['{projectRoot}/src/**.ts', '!{projectRoot}/gen**', '{workspaceRoot}/**x/a'])
    const todos: string[] = []
    const out = mapNxOutputs(['{projectRoot}/dist/**.js'], {}, 'packages/a', 'a', todos)
    expect([got.files, got.wsFiles, got.todos, out.outFiles, todos]).toEqual([
      ['src/*.ts', '!gen*'],
      ['*x/a'],
      [],
      ['dist/*.js'],
      [],
    ])
  })
})

describe('matchNxProjects', () => {
  const nodes = [
    { name: 'lib-a', tags: ['lib', 'scope:web'], root: 'libs/shared/a' },
    { name: 'lib-b', tags: ['lib'], root: 'libs/shared/b' },
    { name: 'app', tags: ['app'], root: 'apps/app' },
    { name: 'app-e2e', tags: [], root: 'apps/app-e2e' },
    { name: 'app_old', tags: [], root: 'apps/old' },
  ]
  it('names, `*` patterns, tags and exclusions, as Nx reads a projects list', () => {
    expect(matchNxProjects(['app'], nodes)).toEqual(['app'])
    expect(matchNxProjects(['lib-*'], nodes)).toEqual(['lib-a', 'lib-b'])
    expect(matchNxProjects(['tag:scope:*'], nodes)).toEqual(['lib-a'])
    expect(matchNxProjects(['tag:lib', '!lib-b'], nodes)).toEqual(['lib-a'])
    // A list that opens with an exclusion starts from every node.
    expect(matchNxProjects(['!app'], nodes)).toEqual(['lib-a', 'lib-b', 'app-e2e', 'app_old'])
  })

  // Nx's `findMatchingProjects` (nx 23.2): what vx's name-only reading
  // missed. A directory pattern named no project; `name:` was a name
  // with a colon in it.
  it('a directory, a label, and a bare word that names no project', () => {
    expect(matchNxProjects(['libs/shared/*'], nodes)).toEqual(['lib-a', 'lib-b'])
    expect(matchNxProjects(['directory:apps/**'], nodes)).toEqual(['app', 'app-e2e', 'app_old'])
    expect(matchNxProjects(['name:app'], nodes)).toEqual(['app'])
    expect(matchNxProjects(['tag:scope:web'], nodes)).toEqual(['lib-a'])
    // A bare word stands in as a word: `old` is `app_old`, `e2e` is not
    // `app-e2e`'s (a hyphen joins); Nx does not escape it, so `lib.a` is
    // `lib-a`.
    expect(matchNxProjects(['old'], nodes)).toEqual(['app_old'])
    expect(matchNxProjects(['e2e'], nodes)).toEqual([])
    expect(matchNxProjects(['lib.a'], nodes)).toEqual(['lib-a'])
    // A name match wins: the directory is not tried.
    expect(matchNxProjects(['app*'], nodes)).toEqual(['app', 'app-e2e', 'app_old'])
    expect(matchNxProjects(['', 'nx-cloud:x'], nodes)).toEqual([])
  })
})
