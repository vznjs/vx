// X-54: a task whose input globs can match another task's declared outputs
// is refused at graph build, with no opt-out (2026-10-16), unless the
// producer is a dependency its key does not fold. Such a key reads bytes a
// producer writes this run, so it cannot be derived until the producer ran;
// refused, every key is known before anything runs. Proven overlaps only, as
// for outputs.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { buildTaskGraph } from '../src/graph/index.js'
import type { PackageGraph, ProjectEntry } from '../src/workspace/index.js'
import type { ProjectConfig, TaskConfig, WorkspaceRules } from '../src/config.js'
import { planRun as corePlanRun } from '../src/orchestrator/index.js'
import { type Logger } from '../src/report/index.js'
import { planRun } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { noticed } from './helpers/notice.js'
import { BIN, vxSync } from './helpers/vx.js'
import { cpuClock } from './helpers/cpu-clock.js'

const silent = new Proxy({}, { get: () => () => undefined }) as Logger

function task(inputs: string[], outputs: string[], extra: Partial<TaskConfig> = {}): TaskConfig {
  return {
    exec: { command: 'x' },
    inputs: { files: inputs },
    outputs: { files: outputs },
    cache: true,
    ...extra,
  }
}

function wsTask(inputs: string[], outputs: string[]): TaskConfig {
  return {
    exec: { command: 'x' },
    inputs: { files: [], workspaceFiles: inputs },
    outputs: { files: [], workspaceFiles: outputs },
    cache: true,
  }
}

/** The refusal a graph meets, or null; every task requested. */
function refusal(
  projects: Record<string, Record<string, TaskConfig>>,
  rules?: WorkspaceRules,
  dirs: Record<string, string> = {},
  root = '/w',
): string | null {
  const entries = new Map<string, ProjectEntry>()
  for (const [name, tasks] of Object.entries(projects)) {
    entries.set(name, {
      name,
      dir: dirs[name]?.startsWith('/') === true ? dirs[name]! : `/w/${dirs[name] ?? name}`,
      configPath: `/w/${name}/vx.config.ts`,
      config: { tasks } as ProjectConfig,
    } as ProjectEntry)
  }
  try {
    buildTaskGraph({
      projects: entries,
      packageGraph: {
        edgeSource: true,
        directDeps: () => [],
        transitiveDeps: () => [],
      } as unknown as PackageGraph,
      requested: [...entries.values()].flatMap((e) =>
        Object.keys(e.config.tasks ?? {}).map((t) => ({ project: e.name, task: t })),
      ),
      workspaceRoot: root,
      rules,
    })
    return null
  } catch (e) {
    return (e as Error).message
  }
}

const app = (tasks: Record<string, TaskConfig>) => ({ app: tasks })
const build = task(['src/**'], ['dist/**'])

describe('vx lock refuses inputs that read another task’s outputs', () => {
  it('names the reader, the glob, the producer and both ways out', () => {
    expect(refusal(app({ build, test: task(['**'], ['coverage/**']) }))).toBe(
      'app#test reads "**" in inputs.files, which matches app#build\'s output "dist/**" — ' +
        "a task's key must not read the outputs of a task it does not depend on, or whose " +
        'key it already includes. Exclude it: add "!dist/**" to app#test\'s inputs.files, or ' +
        "depend on app#build and leave it out of app#test's inputs.tasks, so its key " +
        'hashes those bytes instead.',
    )
  })

  const refused: Array<[string, string[], string[]]> = [
    ['a literal input that is the output', ['dist/app.js'], ['dist/app.js']],
    ['a glob input over a literal output', ['dist/*.js'], ['dist/app.js']],
    ['a glob over a glob', ['**/*.js'], ['dist/**']],
    ['`**` over a subtree', ['**'], ['dist/**']],
    ['a literal directory output', ['**/*'], ['dist']],
    ['an input under the output', ['dist/types/**'], ['dist']],
    ['every file over a directory at any depth', ['**/*'], ['**/dist/**']],
  ]
  for (const [what, inputs, outputs] of refused) {
    it(`refuses ${what}: ${inputs.join()} against ${outputs.join()}`, () => {
      // No outputs: any, a literal too, meets `**/dist/**` at `<it>/dist/x`, a refusal of its own.
      const graph = app({ build: task(['src/**'], outputs), test: task(inputs, []) })
      expect(refusal(graph)).toMatch(
        /^app#test reads .* inputs\.tasks( and name every file it reads there in its inputs\.files)?, so its key hashes/,
      )
    })
  }

  // `outputsOverlap` reads a literal as a folder: `tsconfig.json` met
  // `**/dist`, and a committed `dist` (no ignore to pass it) was refused.
  it('passes a literal that is a file the output does not cover', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-literal-file-'))
    await writeFile(path.join(dir, 'tsconfig.json'), '{}')
    const graph = app({
      build: task(['src/**'], ['**/dist']),
      check: task(['tsconfig.json'], []),
    })
    expect(refusal(graph, undefined, { app: dir })).toBeNull()
    // CONTROL: a folder of that name may hold a dist.
    await mkdir(path.join(dir, 'made/tsconfig.json'), { recursive: true })
    const made = { app: path.join(dir, 'made') }
    expect(refusal(graph, undefined, made)).toMatch(/^app#check reads "tsconfig\.json"/)
    // A brace of such files is each file alone.
    await writeFile(path.join(dir, 'package.json'), '{}')
    const braced = app({
      build: task(['src/**'], ['**/dist']),
      check: task(['{tsconfig.json,./package.json}'], []),
    })
    expect(refusal(braced, undefined, { app: dir })).toBeNull()
    expect(refusal(braced, undefined, made)).toMatch(
      /^app#check reads "\{tsconfig\.json,\.\/package\.json\}"/,
    )
    await rm(dir, { recursive: true })
  })

  // A file git ignores is on the laptop and not on CI: `vx lock --check`
  // took the missing name for a folder and refused there alone.
  it('judges a missing file as it does one that is there', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-missing-file-'))
    for (const name of ['.env', '.env.local']) await Bun.write(path.join(root, 'here', name), '')
    const outputs = [
      '**/*.tsbuildinfo',
      '**/dist/**',
      '**/dist',
      '*/out',
      '.*/cache/**',
      '*.*/o/**',
    ]
    for (const name of ['.env', '.env.local'])
      for (const out of outputs)
        for (const at of ['here', 'gone']) {
          const own = app({ build: task(['src/**'], [out]), check: task([name], []) })
          expect(refusal(own, undefined, { app: path.join(root, at) }, root)).toBeNull()
          const rooted = {
            g: { gen: wsTask([], [`${at}/${out}`]) },
            r: { check: wsTask([`${at}/${name}`], []) },
          }
          expect(refusal(rooted, undefined, {}, root)).toBeNull()
        }
    // A folder a glob spells escaped.
    expect(
      refusal(
        app({ build: task(['src/**'], ['**/*.map']), check: task(['\\[id\\]/.env.local'], []) }),
      ),
    ).toBeNull()
    // CONTROL: a missing name the output spells as a folder, and one that is a folder.
    const gone = (name: string, out: string) =>
      refusal(app({ build: task(['src/**'], [out]), check: task([name], []) }))
    for (const name of ['A.app', '.next', 'gen'])
      for (const out of [`${name}/**`, `${name}/a.js`, `**/${name}/**`, name])
        expect(gone(name, out)).toMatch(/^app#check reads /)
    expect(gone('A.app', '*.app/**')).toMatch(/^app#check reads /)
    // The folder a build has yet to make: refused in a new clone as after it.
    expect(gone('gen', '**/*.js')).toMatch(/^app#check reads /)
    await mkdir(path.join(root, 'gen'))
    const folder = app({ build: task(['src/**'], ['**/*.js']), check: task(['gen'], []) })
    expect(refusal(folder, undefined, { app: root }, root)).toMatch(/^app#check reads /)
    await rm(root, { recursive: true })
  })

  // Only `inputs.files` names were looked for on disk.
  it('passes a named file read from the root beside what a task generates', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-literal-file-'))
    await Bun.write(path.join(root, 'c/src/index.ts'), '')
    await Bun.write(path.join(root, '[a]/src/index.ts'), '')
    const dirs = { a: path.join(root, '[a]'), c: path.join(root, 'c'), g: path.join(root, 'g') }
    const read = (name: string, gen: TaskConfig, of: 'c' | 'g') =>
      refusal(
        { c: {}, g: {}, [of]: { gen }, r: { check: wsTask([name], []) } },
        undefined,
        dirs,
        root,
      )
    for (const [gen, of] of [
      [wsTask([], ['c/src/**/*.gen.ts']), 'g'],
      [task([], ['src/**/*.gen.ts']), 'c'],
    ] as const) {
      expect(read('c/src/index.ts', gen, of)).toBeNull()
      // CONTROL: `c/src` is a folder.
      expect(read('c/src', gen, of)).toMatch(/^r#check reads /)
    }
    expect(read('c/src/index.ts', wsTask([], ['c/src/**']), 'g')).toMatch(/^r#check reads /)
    // A folder a glob spells escaped: its file is the one the output writes.
    const inA = (out: string) =>
      refusal(
        { a: { check: task(['src/index.ts'], []) }, g: { gen: wsTask([], [out]) } },
        undefined,
        dirs,
        root,
      )
    expect(inA('\\[a\\]/src/**/*.gen.ts')).toBeNull()
    for (const out of ['src/**', 'src/index.ts', 'src/*.ts', 'src'])
      expect(inA(`\\[a\\]/${out}`)).toMatch(/^a#check reads /)
    await rm(root, { recursive: true })
  })

  // "or depend on app#build" was said to a task that already did.
  it('says a reader that depends on the writer does, and only the fix left', () => {
    const test = task(['**'], [], { dependsOn: ['build'] })
    expect(refusal(app({ build, test }))).toBe(
      'app#test reads "**" in inputs.files, which matches app#build\'s output "dist/**" — ' +
        'it depends on app#build, whose key its own already includes. ' +
        'Exclude it: add "!dist/**" to app#test\'s inputs.files, or leave ' +
        "app#build out of app#test's inputs.tasks, so its key hashes those bytes instead.",
    )
  })

  // `!lib/**` empties the `lib/**` of `{src,lib}/**`, a refusal of its own.
  it('names the brace alternative to drop, not a take-back that empties it', () => {
    const asked = (...inputs: string[]) =>
      refusal(
        app({ build: task(['x'], ['lib/**']), test: task(inputs, [], { dependsOn: ['build'] }) }),
      )
    expect(asked('{src,lib}/**')).toContain('Exclude it: drop its "lib/**", or leave app#build out')
    expect(asked('{src,lib,lib/a}/**')).toContain('drop its "lib/**" and "lib/a/**", or leave')
    // `**` still reads it once `lib/**` is gone.
    expect(asked('{**,lib/**}')).toContain(
      'drop its "lib/**" and add "!lib/**" to app#test\'s inputs.files, or leave',
    )
    // So does it beside an entry of its own.
    expect(asked('**', 'lib/a/**')).toContain('drop its "lib/a/**" and add "!lib/**" to app#test')
    expect(asked('{src/**,**}', '!lib/**')).toBeNull()
    // `lib/keep` is a source the build hands back: never offered to drop.
    const kept = (...inputs: string[]) =>
      refusal(
        app({
          build: task(['x'], ['lib/**', '!lib/keep/**']),
          test: task(inputs, [], { dependsOn: ['build'] }),
        }),
      )
    expect(kept('{src,lib,lib/keep}/**')).toContain('Exclude it: drop its "lib/**", or leave')
    expect(kept('{src,lib/keep}/**')).toBeNull()
    expect(kept('**', 'lib/keep/**')).toContain('Exclude it: leave app#build out')
  })

  // `!dist/**` was named for an input `dist/**`, which that takes back whole:
  // a refusal of its own. Only the other way out is left.
  it('names no take-back that would empty the input it reads', () => {
    const tail = "app#test's inputs.tasks, so its key hashes those bytes instead."
    expect(refusal(app({ build, test: task(['dist/**'], []) }))).toBe(
      'app#test reads "dist/**" in inputs.files, which matches app#build\'s output "dist/**" — ' +
        "a task's key must not read the outputs of a task it does not depend on, or whose " +
        'key it already includes. Exclude it: depend on app#build and leave it out of ' +
        tail,
    )
    expect(
      refusal(app({ build, test: task(['dist/types/**'], [], { dependsOn: ['build'] }) })),
    ).toBe(
      'app#test reads "dist/types/**" in inputs.files, which matches app#build\'s output "dist/**" — ' +
        'it depends on app#build, whose key its own already includes. ' +
        "Exclude it: leave app#build out of app#test's inputs.tasks and name every file it reads " +
        'there in its inputs.files, so its key hashes those bytes instead.',
    )
  })

  // Left out of inputs.tasks as told, the same lines came back: codegen's key
  // still arrived through build.
  it('says to drop an entry whose files another dependency’s key covers', () => {
    const gen = task(['a'], ['gen/**'])
    const build = task(['src/**'], ['dist/**'], { dependsOn: ['gen'] })
    const test = (tasks?: string[], files = ['gen/**']): TaskConfig => ({
      ...task(files, [], { dependsOn: ['gen', 'build'] }),
      inputs: { files, ...(tasks === undefined ? {} : { tasks }) },
    })
    for (const tasks of [undefined, ['build'], ['*', '!gen']])
      expect(refusal(app({ gen, build, test: test(tasks) }))).toEndWith(
        "Exclude it: drop that entry, as app#test's key already covers those files through app#build.",
      )
    // A wider entry is taken back in part: dropping it would lose the rest.
    expect(refusal(app({ gen, build, test: test(undefined, ['**/*.ts']) }))).toEndWith(
      'Exclude it: add "!gen/**" to app#test\'s inputs.files.',
    )
    expect(refusal(app({ gen, build, test: test([]) }))).toBeNull()
    expect(refusal(app({ gen, build, test: test(undefined, ['src/**']) }))).toBeNull()
  })

  // `js` hands build/types back with its `!`, so its key reads it; its own
  // `build/**` was still taken to cover it, and it built from old types.
  it('refuses an input the reader’s own outputs hand back with a `!`', () => {
    const types = task(['src/**'], ['build/types/**'])
    const js = (out: string[], ins = ['src/**', 'build/types/**']) =>
      app({ types, js: task(ins, out) })
    expect(refusal(js(['build/**', '!build/types/**']))).toMatch(
      /^app#js reads "build\/types\/\*\*" in inputs\.files, which matches app#types's output/,
    )
    // CONTROL: not read, or what is handed back holds nothing it reads.
    expect(refusal(js(['build/**', '!build/types/**'], ['src/**']))).toBeNull()
    const top = (reads: string): TaskConfig => ({
      ...wsTask([reads], ['rep/**', '!rep/b/**']),
      dependsOn: ['w#t'],
    })
    const rep = (reads: string) => ({
      w: { t: wsTask(['src/x'], ['rep/**']) },
      c: { t: top(reads) },
    })
    expect(refusal(rep('*/out'), { exclusiveOutputs: false })).toBeNull()
    expect(refusal(rep('*/b/out'), { exclusiveOutputs: false })).toMatch(/^c#t reads "\*\/b\/out"/)
  })

  // Tasks with one `workspaceFiles` list are matched as one reader.
  it('judges each task of a shared workspaceFiles list by itself', () => {
    const list = ['rep/**/*.json']
    const write = (out: string) => wsTask(['src/x'], [out])
    // The second reader is the writer, or takes the output back as its own.
    expect(refusal({ a: { t: wsTask(list, []) }, b: { t: wsTask(list, ['rep/b/**']) } })).toMatch(
      /^a#t reads "rep\/\*\*\/\*\.json" in inputs\.workspaceFiles, which matches b#t's output/,
    )
    expect(refusal({ b: { t: wsTask(list, ['rep/b/**']) } })).toBeNull()
    // Only the one that depends on the writer and leaves it out may read it.
    const reader = (tasks?: string[]): TaskConfig => ({
      ...wsTask(list, []),
      inputs: { files: [], workspaceFiles: list, ...(tasks === undefined ? {} : { tasks }) },
      dependsOn: ['w#t'],
    })
    const w = { t: write('rep/w/**') }
    expect(refusal({ w, a: { t: reader([]) }, b: { t: reader([]) } })).toBeNull()
    expect(refusal({ w, a: { t: reader([]) }, b: { t: reader() } })).toMatch(
      /^b#t reads .* it depends on w#t, whose key its own already includes/,
    )
    expect(refusal({ w, a: { t: reader([]) }, b: { t: wsTask(list, []) } })).toMatch(/^b#t reads /)
  })

  // Followed, each of these led to a stale hit, to a cycle or back to itself.
  it('advises only what the next lock accepts and the key sees whole', () => {
    const gen = task(['a'], ['src/gen/**'])
    const half = task(['src/**/*.ts'], [], { dependsOn: ['gen'] })
    expect(refusal(app({ gen, test: half }))).toContain(
      "or leave app#gen out of app#test's inputs.tasks and name every file it reads there",
    )
    const first = refusal(
      app({ gen: { ...gen, dependsOn: ['format'] }, format: task(['src/**'], []) }),
    )
    expect(first).toEndWith(
      'app#gen waits for it, so it reads what the run before wrote. Exclude it: add "!src/gen/**" to app#format\'s inputs.files.',
    )
  })

  it('offers no unfolded read of an output git may ignore', async () => {
    const root = await makeWorkspace({ prefix: 'vx-advice-ignored-' })
    try {
      await writeFile(path.join(root, '.gitignore'), 'node_modules\nout/dist\n')
      const said = (outputs: string[], inputs: string[]) =>
        refusal(
          { app: { gen: task(['a'], outputs), use: task(inputs, []) } },
          undefined,
          { app: path.join(root, 'app') },
          root,
        )
      expect(said(['gen/icons-*/**'], ['gen/**'])).toEndWith(
        'Exclude it: add "!gen/icons-*/**" to app#use\'s inputs.files.',
      )
      expect(said(['gen/icons-*/**'], ['gen/icons-*/**'])).toEndWith('Exclude it: drop that entry.')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses over a producer that declares outputs and no inputs', () => {
    const gen: TaskConfig = { exec: { command: 'x' }, outputs: { files: ['src/gen/**'] } }
    expect(refusal({ a: { gen, build: task(['src/**'], ['out.txt']) } })).toContain(
      'matches a#gen\'s output "src/gen/**"',
    )
  })

  it('refuses with or without an edge, whichever is declared first', () => {
    const test = task(['**'], [], { dependsOn: ['build'] })
    expect(refusal(app({ test, build }))).toMatch(/^app#test reads "\*\*"/)
    expect(refusal(app({ build, test: task(['**'], []) }))).toMatch(/^app#test reads "\*\*"/)
  })

  it('refuses a workspaceFiles input over a root-anchored output', () => {
    expect(
      refusal({ a: { gen: wsTask([], ['gen/**']) }, b: { use: wsTask(['gen/api.ts'], []) } }),
    ).toMatch(/^b#use reads "gen\/api\.ts" in inputs\.workspaceFiles, which matches a#gen's/)
  })

  // A root-anchored output lands in any project, edge or no edge: an
  // up-front key read the project before the writer ran (X-135).
  it("refuses a files input over another task's workspaceFiles output in its project", () => {
    expect(
      refusal({
        g: { gen: wsTask([], ['app/gen/**']) },
        app: { build: task(['**'], ['dist/**']) },
      }),
    ).toBe(
      'app#build reads "**" in inputs.files, which matches g#gen\'s output "app/gen/**" — ' +
        "a task's key must not read the outputs of a task it does not depend on, or whose " +
        'key it already includes. Exclude it: add "!gen/**" to app#build\'s inputs.files, or ' +
        "depend on g#gen and leave it out of app#build's inputs.tasks, so its key " +
        'hashes those bytes instead.',
    )
  })

  // A project folder spelled with glob characters names itself: `app[1]/src/**`
  // read as a class matched `app1`, not the folder, so the overlap went unseen.
  it("refuses a files input in a folder named with glob characters over another task's output there", () => {
    expect(
      refusal(
        {
          g: { gen: wsTask([], [String.raw`app\[1\]/gen/a.ts`]) },
          app: { build: task(['**'], []) },
        },
        undefined,
        { app: 'app[1]' },
      ),
    ).toMatch(
      /^app#build reads "\*\*" in inputs\.files, which matches g#gen's output "app\\\\\[1\\\\\]\/gen\/a\.ts" — .*add "!gen\/a\.ts"/,
    )
    expect(
      refusal(
        { g: { gen: wsTask([], ['app1/gen/a.ts']) }, app: { build: task(['**'], []) } },
        undefined,
        { app: 'app[1]' },
      ),
    ).toBeNull()
  })

  it('CONTROL: a workspaceFiles output in another project, or taken back, passes', () => {
    const build = task(['**', '!gen/**'], ['dist/**'])
    expect(refusal({ g: { gen: wsTask([], ['app/gen/**']) }, app: { build } })).toBeNull()
    expect(
      refusal({ g: { gen: wsTask([], ['lib/gen/**']) }, app: { build: task(['**'], []) } }),
    ).toBeNull()
  })

  // `*/gen/**` was asked whole of app's `!gen/**`, which never covers it, and
  // the refusal told app to add `!*/gen/**`: its own `app/*/gen/**`.
  it('a glob workspaceFiles output is taken back by the part in the project, and said so', () => {
    const gen = wsTask([], ['*/gen/**'])
    expect(refusal({ g: { gen }, app: { build: task(['**', '!gen/**'], ['dist/**']) } })).toBeNull()
    expect(refusal({ g: { gen }, app: { build: task(['**'], ['dist/**']) } })).toContain(
      'add "!gen/**" to app#build\'s inputs.files',
    )
  })

  // A `**` above the project may name its folder itself: `**/gen` is all of
  // the project at gen, which its `!**/gen` (gen/**/gen) does not take back.
  it('a ** output above the project is not cut to it', () => {
    expect(
      refusal({ g: { make: wsTask([], ['**/gen']) }, gen: { build: task(['**', '!**/gen'], []) } }),
    ).toStartWith('gen#build reads "**" in inputs.files, which matches g#make\'s output "**/gen"')
  })

  it("refuses a workspaceFiles input over another project's files output, said in its terms", () => {
    expect(refusal({ a: { build }, b: { use: wsTask(['a/**'], []) } })).toMatch(
      /^b#use reads "a\/\*\*" in inputs\.workspaceFiles, which matches a#build's output "dist\/\*\*" .* add "!a\/dist\/\*\*" to b#use's inputs\.workspaceFiles/,
    )
    // A literal that output holds is taken back whole by it: no take-back is named.
    expect(refusal({ a: { build }, b: { use: wsTask(['a/dist/index.js'], []) } })).toMatch(
      /^b#use reads "a\/dist\/index\.js" in inputs\.workspaceFiles, .* Exclude it: depend on a#build/,
    )
  })
})

describe('vx lock passes what reads no other task’s outputs', () => {
  // A project's `files` globs never cross into a project below it.
  it("a root input inside a package that an outer project's wide output holds", () => {
    const read = (glob: string, output: TaskConfig, dirs = { r: '.', o: 'packages/o' }) =>
      refusal(
        { r: { gen: output }, lib: { t: task([], []) }, app: { use: wsTask([glob], []) } },
        undefined,
        { lib: 'packages/o/lib', app: 'packages/app', ...dirs },
      )
    const wide = task(['src/**'], ['**/*.js'])
    for (const glob of ['packages/o/lib/src/**', 'packages/o/lib/x.js', 'packages/o/lib/*.js'])
      expect([glob, read(glob, wide), read(glob, wide, { r: 'packages/o', o: '' })]).toEqual([
        glob,
        null,
        null,
      ])
    // CONTROL: one that starts above the package, or outside any, and a
    // root-anchored output, which does reach in.
    for (const glob of ['packages/o/**', 'packages/o/gen/a.js', 'packages/o/li*/x.js'])
      expect(read(glob, wide)).toStartWith(`app#use reads "${glob}"`)
    expect(read('packages/o/lib/x.js', wsTask([], ['packages/**/*.js']))).toStartWith('app#use')
  })

  it('an input set whose `!` entry takes the output back', () => {
    expect(refusal(app({ build, test: task(['**', '!dist/**'], []) }))).toBeNull()
    expect(
      refusal(app({ build: task(['src/**'], ['dist']), test: task(['**', '!dist'], []) })),
    ).toBeNull()
    expect(
      refusal(app({ build: task(['src/**'], ['dist/a.js']), test: task(['**', '!dist/**'], []) })),
    ).toBeNull()
  })

  it('CONTROL: a `!` entry that takes back only part of the output does not', () => {
    expect(refusal(app({ build, test: task(['**', '!dist/sub/**'], []) }))).toMatch(
      /^app#test reads "\*\*"/,
    )
  })

  it("a task's own outputs, already out of its key", () => {
    expect(refusal(app({ build: task(['**'], ['dist/**']) }))).toBeNull()
  })

  it('disjoint trees, and a task with no outputs to read', () => {
    expect(refusal(app({ build, test: task(['src/**', 'test/**'], ['coverage/**']) }))).toBeNull()
    expect(
      refusal(app({ build, ci: { dependsOn: ['build'] } as TaskConfig, lint: task(['**'], []) })),
    ).toMatch(/^app#lint reads/)
    expect(
      refusal(app({ ci: { dependsOn: ['lint'] } as TaskConfig, lint: task(['**'], []) })),
    ).toBeNull()
  })

  it("another project's files output: `files` inputs never leave the project", () => {
    expect(refusal({ a: { build }, b: { test: task(['**'], []) } })).toBeNull()
  })

  it('a task with no inputs and a keyed group read nothing the rule checks', () => {
    const group = {
      dependsOn: ['^build'],
      inputs: { files: ['**'] },
      outputs: { files: [] },
      cache: true,
    } as unknown as TaskConfig
    expect(refusal(app({ build, dev: { exec: { command: 'dev' } }, bundle: group }))).toBeNull()
  })

  it('an uncached task with inputs is held to it: its inputs key its dependants', () => {
    expect(refusal(app({ build, dev: task(['**'], [], { cache: false }) }))).toMatch(
      /^app#dev reads "\*\*"/,
    )
  })
})

describe('input overlaps end to end', () => {
  const config = `export default { tasks: {
    build: {
      exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    },
    test: {
      dependsOn: ['build'],
      exec: { command: 'cat dist/a.txt > out.txt' },
      inputs: { files: ['**'] }, outputs: { files: ['out.txt'] }, cache: true,
    },
  } }`

  it('`vx lock` refuses the reader until its key leaves the producer out', async () => {
    const root = await makeWorkspace({ prefix: 'vx-upfront-' })
    try {
      await addProject(root, 'app', { files: { 'src/a.txt': 'A1' }, config })
      const lock = () =>
        Bun.spawnSync({
          cmd: [process.execPath, path.join(import.meta.dir, '..', 'src', 'bin.ts'), 'lock'],
          cwd: root,
          stderr: 'pipe',
          env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false' },
        })
      const refused = lock()
      expect(refused.exitCode).toBe(1)
      expect(refused.stderr.toString()).toMatch(
        /app#test reads "\*\*" in inputs\.files, which matches app#build's output/,
      )
      const cfg = path.join(root, 'packages/app/vx.config.mjs')
      const text = await Bun.file(cfg).text()
      await Bun.write(cfg, text.replace("files: ['**'] }", "files: ['**'], tasks: [] }"))
      expect(lock().exitCode).toBe(0)
      const plan = await corePlanRun({ cwd: root, tasks: ['test'], log: silent })
      expect(plan.tasks.map((t) => t.node.id).sort()).toEqual(['app#build', 'app#test'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('`vx lock` refuses a dependency output git ignores that a decoupled glob never keys', async () => {
    // gen writes an ignored src/generated.ts; build reads src/** with gen left
    // out of its key. A glob keys no ignored file, so a schema edit re-ran gen
    // and build hit on its old key: the old generated code, replayed.
    const root = await makeWorkspace({ prefix: 'vx-upfront-ignored-' })
    try {
      const reader = (files: string) => `export default { tasks: {
        gen: {
          exec: { command: 'cp schema.txt src/generated.ts' },
          inputs: { files: ['schema.txt'] }, outputs: { files: ['src/generated.ts'] }, cache: true,
        },
        build: {
          dependsOn: ['gen'],
          exec: { command: 'mkdir -p dist && cat src/* > dist/a.txt' },
          inputs: { files: ${files}, tasks: [] }, outputs: { files: ['dist/**'] }, cache: true,
        },
      } }`
      await addProject(root, 'app', {
        files: { 'schema.txt': 'A1', 'src/a.ts': 'a', '.gitignore': 'src/generated.ts\n' },
        config: reader("['src/**']"),
      })
      const lock = () =>
        Bun.spawnSync({
          cmd: [process.execPath, path.join(import.meta.dir, '..', 'src', 'bin.ts'), 'lock'],
          cwd: root,
          stderr: 'pipe',
          env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false' },
        })
      const refused = lock()
      expect(refused.exitCode).toBe(1)
      expect(refused.stderr.toString()).toContain(
        'git ignores that output and a glob keys no ignored file',
      )
      expect(refused.stderr.toString()).toContain(
        'Key it: add "src/generated.ts" to app#build\'s inputs.files, or fold app#gen into its inputs.tasks',
      )
      const cfg = path.join(root, 'packages/app/vx.config.mjs')
      // One ignored alternative is that output: `{…,zz}` passed and replayed it.
      const braced = (files: string) =>
        reader(files).replace("files: ['src/generated.ts']", "files: ['{src/generated.ts,zz}']")
      await Bun.write(cfg, braced("['src/**']"))
      const braceRefused = lock()
      expect(braceRefused.exitCode).toBe(1)
      expect(braceRefused.stderr.toString()).toContain(
        'output "{src/generated.ts,zz}" (its "src/generated.ts") — git ignores that output',
      )
      expect(braceRefused.stderr.toString()).toContain(
        'Key it: add "src/generated.ts" to app#build\'s inputs.files',
      )
      await Bun.write(cfg, braced("['src/**', 'src/generated.ts']"))
      expect(lock().exitCode).toBe(0)
      // A wildcard folder git cannot be asked about may be the ignored one:
      // `s?c/generated.ts` passed and replayed it.
      await Bun.write(
        cfg,
        reader("['src/**']").replace("files: ['src/generated.ts']", "files: ['s?c/generated.ts']"),
      )
      const wild = lock()
      expect(wild.exitCode).toBe(1)
      expect(wild.stderr.toString()).toContain('git may ignore that output')
      expect(wild.stderr.toString()).toContain('Key it: fold app#gen into its inputs.tasks\n')
      // An escaped folder is literal: git was asked about it.
      await Bun.write(
        cfg,
        reader("['src/**', 'sr\\\\[c\\\\]/generated.ts']").replace(
          "files: ['src/generated.ts']",
          "files: ['sr\\\\[c\\\\]/generated.ts']",
        ),
      )
      expect(lock().exitCode).toBe(0)
      await Bun.write(cfg, reader("['src/**', 'src/generated.ts']"))
      expect(lock().exitCode).toBe(0)
      // A literal naming one file of an ignored folder keys only that file.
      const folder = (files: string) =>
        reader(files)
          .replace(
            'cp schema.txt src/generated.ts',
            'mkdir -p src/gen && cp schema.txt src/gen/a.ts',
          )
          .replace("outputs: { files: ['src/generated.ts'] }", "outputs: { files: ['src/gen/**'] }")
      await Bun.write(path.join(root, 'packages/app/.gitignore'), 'src/gen/\n')
      await Bun.write(cfg, folder("['src/**', 'src/gen/a.ts']"))
      expect(lock().exitCode).toBe(1)
      await Bun.write(cfg, folder("['src/**', 'src/gen/**']"))
      expect(lock().exitCode).toBe(0)
      // Not ignored, the glob keys it: nothing to refuse.
      await Bun.write(cfg, reader("['src/**']"))
      await Bun.write(path.join(root, 'packages/app/.gitignore'), '')
      expect(lock().exitCode).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('reads a brace naming an ignored output as each alternative alone', async () => {
    // `{dist,src}/**` names the ignored `dist` as `dist/**` does: the key walks
    // it. It was refused with the edge and passed without one.
    const root = await makeWorkspace({ prefix: 'vx-upfront-brace-' })
    try {
      const reader = (files: string, edge: boolean, out = 'dist/**') => `export default { tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['${out}'] }, cache: true,
        },
        lint: {
          ${edge ? "dependsOn: ['build']," : ''}
          exec: { command: 'cat dist/a.txt > out.txt' },
          inputs: { files: ${files}, tasks: [] }, outputs: { files: ['out.txt'] }, cache: true,
        },
      } }`
      await addProject(root, 'app', {
        files: { 'src/a.txt': 'A1', '.gitignore': 'dist/\ntypes/\nout.txt\n' },
        config: reader("['dist/**']", true),
      })
      const lock = () =>
        Bun.spawnSync({
          cmd: [process.execPath, path.join(import.meta.dir, '..', 'src', 'bin.ts'), 'lock'],
          cwd: root,
          stderr: 'pipe',
          env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false' },
        })
      const cfg = path.join(root, 'packages/app/vx.config.mjs')
      // Whatever its place in the list: a glob ahead that names no ignored path
      // left `dist/**` unread.
      for (const files of [
        "['dist/**']",
        "['{dist,src}/**']",
        "['{./dist,src}']",
        "['**/*.js', 'dist/**']",
      ]) {
        await Bun.write(cfg, reader(files, true))
        expect([files, lock().exitCode]).toEqual([files, 0])
        await Bun.write(cfg, reader(files, false))
        const refused = lock()
        expect([files, refused.exitCode]).toEqual([files, 1])
        expect(refused.stderr.toString()).toContain(
          "a task's key must not read the outputs of a task it does not depend on",
        )
      }
      // A brace output is keyed whole when its alternatives are named between
      // them, beside a glob that names none of it.
      for (const [files, code] of [
        ["['{dist,types}/**', '**/*.d.ts']", 0],
        ["['dist/**', 'types/**', '**/*.d.ts']", 0],
        ["['dist/**', '**/*.d.ts']", 1],
      ] as const) {
        await Bun.write(cfg, reader(files, true, '{dist,types}/**'))
        expect([files, lock().exitCode]).toEqual([files, code])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('an ignored output named in workspaceFiles is refused beside a files glob that reads none of it', async () => {
    const root = await makeWorkspace({ prefix: 'vx-overlap-fields-' })
    try {
      const config = (files: string) => `export default { tasks: {
        build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/a.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        },
        report: {
          exec: { command: 'cat dist/a.txt > out.txt' },
          inputs: { files: ${files}, workspaceFiles: ['packages/app/dist/**'] },
          outputs: { files: ['out.txt'] }, cache: true,
        },
      } }`
      await addProject(root, 'app', {
        files: { 'src/a.txt': 'A1', '.gitignore': 'dist/\nout.txt\n' },
        config: config("['src/**']"),
      })
      for (const files of ["['src/**']", "['**/*']"]) {
        await Bun.write(path.join(root, 'packages/app/vx.config.mjs'), config(files))
        const lock = Bun.spawnSync({
          cmd: [process.execPath, path.join(import.meta.dir, '..', 'src', 'bin.ts'), 'lock'],
          cwd: root,
          stderr: 'pipe',
          env: { ...process.env, VX_LOCK_REVIEW_FILES: 'false' },
        })
        expect([files, lock.exitCode]).toEqual([files, 1])
        expect(lock.stderr.toString()).toContain('in inputs.workspaceFiles, which matches')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // Every verb that builds the graph knows the packages, one with no config too.
  it('a wide root output beside a read of a package with no config: lock, select and a graph plugin', async () => {
    const root = await makeWorkspace({ prefix: 'vx-overlap-nested-' })
    try {
      const at = (name: string, text: string) => Bun.write(path.join(root, name), text)
      await at(
        'vx.config.mjs',
        `export default { tasks: { gen: { exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: ['**/*.js'] }, cache: true } } }`,
      )
      await at('packages/lib/package.json', '{"name":"lib"}')
      await at('packages/lib/x.js', '1')
      await addProject(root, 'app', {
        config: `export default { tasks: { use: { exec: { command: 'true' }, dependsOn: [],
          inputs: { files: [], workspaceFiles: ['packages/lib/x.js'] }, outputs: { files: [] }, cache: true } } }`,
      })
      const git = (...args: string[]) =>
        Bun.spawnSync(['git', '-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { cwd: root })
      git('init', '-q')
      const run = (...args: string[]) => {
        const r = vxSync(root, args, { bin: BIN })
        return [r.code, r.code === 0 ? '' : r.err]
      }
      expect(run('lock')).toEqual([0, ''])
      git('add', '-A')
      git('commit', '-qm', 'a')
      await at('packages/lib/x.js', '2')
      expect(run('show', 'use', '--affected=HEAD')).toEqual([0, ''])
      const file = path.join(root, '.vx/workspace.mjs')
      const plugins = await Bun.file(file).text()
      await Bun.write(
        file,
        plugins.replace('plugins: [', `plugins: [${pluginSource('org/graph', '{ graph() {} }')}, `),
      )
      expect(run('lock')).toEqual([0, ''])
      expect(run('run', 'app#use')).toEqual([0, ''])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("the default build a config's project gets reads `**` beside its tasks' outputs and loads", async () => {
    const root = await makeWorkspace({ prefix: 'vx-upfront-default-', edges: { app: ['lib'] } })
    try {
      await addProject(root, 'lib', {
        config: `export default { tasks: { test: {
          exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: ['coverage/**'] }, cache: true,
        } } }`,
      })
      await addProject(root, 'app', {
        config: `export default { tasks: { build: {
          dependsOn: ['^build'],
          exec: { command: 'true' },
          inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
        } } }`,
      })
      const plan = await planRun({ cwd: root, tasks: ['app#build', 'lib#test'], log: silent })
      expect(plan.tasks.map((t) => t.node.id).sort()).toEqual([
        'app#build',
        'lib#build',
        'lib#test',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('the removed upfrontKeys rule is an unknown key', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-upfront-bad-'))
    try {
      await writeFile(path.join(root, 'package.json'), '{"name":"r","private":true}')
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        'export default { run: { rules: { upfrontKeys: false } } }\n',
      )
      await expect(planRun({ cwd: root, tasks: ['build'], log: silent })).rejects.toThrow(
        /upfrontKeys/,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('input overlaps stay near-linear', () => {
  it('4,000 readers and writers in ONE project', () => {
    // All pairs over 8,000 sides is 32 million glob comparisons (4,000
    // outputs alone took 10.7 s all-pairs, item 741); the path index pairs
    // only the sides that can meet, as for outputs (item 746). The whole
    // graph build is ~100 ms locally and reached 251 ms on a CI runner
    // against a 250 ms bound, so the bound is 1 s: a tenth of that
    // all-pairs pass, and clear of runner noise.
    const TASKS = 4_000
    const tasks: Record<string, TaskConfig> = {}
    for (let t = 0; t < TASKS; t++) {
      tasks[`t${t}`] = task([`src/t${t}/**`, `cfg/t${t}.json`], [`dist/t${t}.js`, `out/t${t}/**`])
    }
    let best = Infinity
    for (let r = 0; r < 3; r++) {
      const cpu = cpuClock()
      expect(refusal({ app: tasks })).toBeNull()
      best = Math.min(best, cpu())
    }
    expect(best).toBeLessThan(1_000)
  }, 120_000)
})

describe('the reader-writer index finds every pair the rule refuses', () => {
  // The index pairs a reader with writers only (X-101): each shape an index
  // by path could miss, the glob on either side, in either order, in a
  // project and at the root.
  const shapes: Array<[string, string]> = [
    ['dist/a/**', 'dist/a/b/c/d.js'],
    ['*/app.js', 'dist/app.js'],
    ['{dist,lib}/app.js', 'lib/app.js'],
    ['*.js', 'app.js'],
    ['**/app.js', 'dist/sub/app.js'],
    ['dist', 'dist/a/b/c.js'],
    ['dist/**', 'dist'],
    ['dist/app*', 'dist/app.js'],
    ['dist/**', 'dist/sub/*.js'],
    ['gen/x.js', 'gen/x.js'],
  ]
  for (const [glob, other] of shapes) {
    for (const [read, written] of [
      [glob, other],
      [other, glob],
    ] as const) {
      it(`a reader of ${read} meets a writer of ${written}`, () => {
        const r = task([read], [])
        const w = task([], [written])
        expect(refusal(app({ r, w }))).toStartWith(`app#r reads ${JSON.stringify(read)}`)
        expect(refusal(app({ w, r }))).toStartWith(`app#r reads ${JSON.stringify(read)}`)
        expect(
          refusal({ p: { r: wsTask([read], []) }, q: { w: wsTask([], [written]) } }),
        ).toStartWith(`p#r reads ${JSON.stringify(read)} in inputs.workspaceFiles`)
      })
    }
  }
})

describe('input overlaps stay near-linear over a shared input', () => {
  it('4,000 readers of one shared input pair none of them', () => {
    // Every task reading `src/**` and the root `tsconfig.base.json` filed
    // all 4,000 readers under one glob, and the index paired each reader
    // with every other reader: 8 million pairs a reader-writer rule never
    // judges. 5,000 such tasks were 15 s of graph build (X-101).
    const PROJECTS = 400
    const projects: Record<string, Record<string, TaskConfig>> = {}
    for (let p = 0; p < PROJECTS; p++) {
      const tasks: Record<string, TaskConfig> = {}
      for (let t = 0; t < 10; t++) {
        tasks[`t${t}`] = {
          exec: { command: 'x' },
          inputs: { files: ['src/**'], workspaceFiles: ['tsconfig.base.json'] },
          outputs: { files: [`out/t${t}/**`] },
          cache: true,
        }
      }
      projects[`p${p}`] = tasks
    }
    let best = Infinity
    for (let r = 0; r < 3; r++) {
      const cpu = cpuClock()
      expect(refusal(projects)).toBeNull()
      best = Math.min(best, cpu())
    }
    expect(best).toBeLessThan(1_000)
  }, 120_000)
})

// One record per glob, reader and field: the second writer was never looked at.
it('of two tasks with one output glob, the one a reader does not wait for is refused, in either order', () => {
  const build = task(['src/**'], ['dist/**'])
  const types = task(['src/**'], ['dist/**'], { dependsOn: ['build'] })
  const test = task(['dist/**'], [], {
    dependsOn: ['build'],
    inputs: { files: ['dist/**'], tasks: [] },
  })
  const off = { exclusiveOutputs: false }
  for (const tasks of [
    { types, build, test },
    { build, types, test },
  ])
    expect(refusal(app(tasks), off)).toMatch(/^app#test reads "dist\/\*\*".*app#types/s)
  // CONTROL: a reader that waits for both.
  const waits = { ...test, dependsOn: ['build', 'types'] }
  expect(refusal(app({ build, types, test: waits }), off)).toBeNull()
})

describe('a task whose own outputs take back an input entry whole is always refused', () => {
  const off = { exclusiveOutputs: false }
  const said = (glob: string, field = 'files') =>
    `app#fmt: every file ${JSON.stringify(glob)} in inputs.${field} selects is also its ` +
    "own output — vx removes a task's outputs before it runs, so the task would delete its " +
    'own sources. A task that rewrites files in place (a formatter) sets outputs.clean: false ' +
    'and is not cached.'

  it('a formatter declaring its sources as outputs, whatever the rules', () => {
    expect(refusal(app({ fmt: task(['src/**'], ['src/**']) }))).toBe(said('src/**'))
    expect(refusal(app({ fmt: task(['src/**'], ['src/**']) }), off)).toBe(said('src/**'))
  })

  // A brace entry had no fixed prefix, so no output counted as near it and
  // `{src,lib}/**` over outputs `src` and `lib` cleaned its own sources.
  it('a brace entry each alternative of which is an output', () => {
    for (const g of ['{src,lib}/**', '{src/**,./src/**}', '{./src,lib/**}'])
      expect(refusal(app({ fmt: task([g], ['src', 'lib']) }), off)).toBe(said(g))
    // CONTROL: one alternative the outputs leave alone.
    expect(refusal(app({ fmt: task(['{src,docs}/**'], ['src', 'lib']) }), off)).toBeNull()
  })

  it('an input inside a wider output, and the workspaceFiles namespace', () => {
    expect(refusal(app({ fmt: task(['src/*.ts'], ['src/**']) }), off)).toBe(said('src/*.ts'))
    expect(refusal(app({ fmt: wsTask(['docs/**'], ['docs/**']) }), off)).toBe(
      said('docs/**', 'workspaceFiles'),
    )
  })

  // `**` sparing only the config (the config refusal asks for exactly
  // that `!`) deleted every source under `src` before each run.
  it('an output of the whole project tree, the config spared', () => {
    for (const all of ['**', '**/*', './**'])
      expect(refusal(app({ fmt: task(['src/**'], [all, '!vx.config.ts']) }), off)).toBe(
        said('src/**'),
      )
    expect(refusal(app({ fmt: task(['src/x.ts'], ['**', '!vx.config.ts']) }), off)).toBe(
      said('src/x.ts'),
    )
    expect(refusal(app({ fmt: wsTask(['docs/**'], ['**', '!package.json']) }), off)).toBe(
      said('docs/**', 'workspaceFiles'),
    )
  })

  // Each field was compared only with its own kind, so `src/**` read by
  // `files` and written as `app/src/**` by `workspaceFiles` passed and the
  // run deleted an untracked source.
  it('across the two fields, in workspace-relative form', () => {
    const cross = (
      inputs: NonNullable<TaskConfig['inputs']>,
      outputs: NonNullable<TaskConfig['outputs']>,
    ): TaskConfig => ({
      exec: { command: 'x' },
      inputs,
      outputs,
      cache: true,
    })
    expect(
      refusal(
        app({ fmt: cross({ files: ['src/**'] }, { files: [], workspaceFiles: ['app/src/**'] }) }),
      ),
    ).toBe(said('src/**'))
    expect(
      refusal(
        app({ fmt: cross({ files: [], workspaceFiles: ['app/src/**'] }, { files: ['src/**'] }) }),
      ),
    ).toBe(said('app/src/**', 'workspaceFiles'))
    expect(
      refusal(
        app({
          fmt: cross(
            { files: ['src/x.ts'] },
            { files: [], workspaceFiles: ['app/**', '!app/vx.config.ts'] },
          ),
        }),
      ),
    ).toBe(said('src/x.ts'))
    // CONTROL: another project's tree, and an output `!` taking it back.
    expect(
      refusal(
        app({ gen: cross({ files: ['src/**'] }, { files: [], workspaceFiles: ['lib/src/**'] }) }),
      ),
    ).toBeNull()
    expect(
      refusal(
        app({
          gen: cross(
            { files: ['src/**'] },
            { files: [], workspaceFiles: ['app/**', '!app/src/**'] },
          ),
        }),
      ),
    ).toBeNull()
  })

  it('CONTROL: an output that takes back only part of an input passes', () => {
    expect(refusal(app({ gen: task(['src/**'], ['src/gen/**']) }), off)).toBeNull()
    expect(refusal(app({ build: task(['**'], ['dist/**']) }), off)).toBeNull()
  })

  it('CONTROL: an input an output `!` entry takes back is no output, so it passes', () => {
    expect(
      refusal(app({ build: task(['dist/keep.txt'], ['dist/**', '!dist/keep.txt']) }), off),
    ).toBeNull()
  })
})

// A right config could not be locked: only the output's exact text took it back.
describe('a wildcard exclusion that covers the whole output', () => {
  const reads = (inputs: string[], output: string) =>
    refusal({ app: { gen: task(['a'], [output]), build: task(inputs, ['out/**']) } })
  it.each([
    [['src/**', '!src/*.gen.ts'], 'src/routes.gen.ts'],
    [['src/**', '!**/*.gen.ts'], 'src/routes.gen.ts'],
    [['src/**', '!src/**/*.gen.ts'], 'src/*.gen.ts'],
    [['src/**', '!src/**/gen/**'], 'src/gen/*.ts'],
    [['**', '!**/lib/**'], 'lib/**'],
    [['src/**', '!**/gen/**'], 'src/gen'],
    // Nothing takes it back: a file named `schema.json` is no folder of `.ts` files.
    [['**/*.ts'], 'schema.json'],
  ])('%j over %s passes', (inputs, output) => {
    expect(reads(inputs, output)).toBeNull()
  })
  it.each([
    [['src/**', '!src/*.txt'], 'src/routes.gen.ts'],
    [['src/**', '!src/*.gen.ts'], 'src/**/*.gen.ts'],
    // `lib` may be a folder: its files are still read.
    [['**', '!li*'], 'lib'],
    [['**', '!.ne*'], '.next'],
    // A name with a dot may be a folder too, once an input names files in it.
    [['app/A.app/**'], 'app/A.app'],
    [['app/A.app/Info.txt'], 'app/A.app'],
    [['app/*/**'], 'app/A.app'],
  ])('CONTROL: %j over %s is refused', (inputs, output) => {
    expect(reads(inputs, output)).toContain(`matches app#gen's output "${output}"`)
  })
})

// The writer never cleans, saves or restores what its own `!` leaves out.
describe('an output its own task leaves out', () => {
  const reads = (input: string, outputs: string[]) =>
    refusal({ app: { gen: task(['a'], outputs), docs: task([input], ['out/**']) } })
  const wsReads = (input: string, outputs: string[]) =>
    refusal({ app: { gen: wsTask([], outputs) }, web: { docs: wsTask([input], ['out/**']) } })
  it('may be read by another task', () => {
    expect(reads('src/api/custom.ts', ['src/api/**', '!src/api/custom.ts'])).toBeNull()
    expect(reads('docs/hand/**', ['docs/**', '!docs/hand/**'])).toBeNull()
    expect(wsReads('docs/hand/a.md', ['docs/**', '!docs/hand/**'])).toBeNull()
    expect(
      refusal({
        app: { gen: task(['a'], ['docs/**', '!docs/hand/**']) },
        web: { docs: wsTask(['app/docs/hand/**'], ['out/**']) },
      }),
    ).toBeNull()
  })
  it('CONTROL: an input only partly left out is refused', () => {
    expect(reads('src/api/*.ts', ['src/api/**', '!src/api/custom.ts'])).toContain('which matches')
    expect(wsReads('docs/**', ['docs/**', '!docs/hand/**'])).toContain('which matches')
  })
})

// Nothing keyed the ignored bytes, so the first build replayed for good.
it('refuses a wildcard read that spells an ignored output folder', async () => {
  const root = await makeWorkspace({ prefix: 'vx-overlap-spelled-' })
  try {
    await Bun.write(path.join(root, '.gitignore'), 'node_modules\ndist\n')
    await addProject(root, 'lib', {
      config: `export default { tasks: { build: { exec: { command: 'mkdir -p dist && echo 1 > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }\n`,
    })
    const reader = (glob: string) =>
      addProject(root, 'app', {
        config: `export default { tasks: { pack: { exec: { command: 'true' },
          inputs: { files: [], workspaceFiles: ['${glob}'] }, outputs: { files: [] }, cache: true } } }\n`,
      })
    const lock = () => vxSync(root, ['lock'], { bin: BIN })
    await reader('packages/*/dist/**')
    const spelled = lock()
    expect(spelled.code).toBe(1)
    expect(noticed(spelled.err)).toContain(`matches lib#build's output "dist/**"`)
    // CONTROL: `**` only happens on it, and keys the files git lists.
    await reader('packages/**/*.md')
    expect(lock().code).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('answers a root glob shared by 1,400 tasks once', () => {
  const projects: Record<string, Record<string, TaskConfig>> = {}
  for (let i = 0; i < 700; i++)
    projects[`p${i}`] = {
      build: { ...task(['src/**'], []), outputs: { files: [], workspaceFiles: [`r/p${i}.json`] } },
      lint: { ...wsTask(['*.config.js', 'r*.md'], []) },
    }
  const cpu = cpuClock()
  expect(refusal(projects)).toBeNull()
  expect(cpu()).toBeLessThan(12_000)
}, 60_000)

// Each reader met each output alone: 1,000 packages took 20 s and 2 GB.
it('answers a name anywhere in the repository, shared by 1,500 tasks, once per output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-overlap-anywhere-'))
  try {
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
    await writeFile(path.join(root, '.gitignore'), 'dist\n')
    const projects: Record<string, Record<string, TaskConfig>> = {}
    const dirs: Record<string, string> = {}
    for (let i = 0; i < 1_500; i++) {
      dirs[`p${i}`] = path.join(root, 'packages', `p${i}`)
      projects[`p${i}`] = {
        build: {
          ...task(['src/**'], ['dist/**']),
          inputs: { files: ['src/**'], workspaceFiles: ['**/tsconfig.json'] },
        },
      }
    }
    const cpu = cpuClock()
    expect(refusal(projects, undefined, dirs, root)).toBeNull()
    expect(cpu()).toBeLessThan(8_000)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

// All that lies below each reader was gathered to find the three outputs it
// reads: 7 of the 11 s `vx lock` took for 6,000 packages.
it('asks a reader of its dependencies’ outputs about those alone', () => {
  const work = (n: number): number => {
    const projects: Record<string, Record<string, TaskConfig>> = {}
    for (let i = 0; i < n; i++) {
      const deps = [1, 2, 3].filter((d) => d <= i).map((d) => `p${i - d}`)
      projects[`p${i}`] = {
        build: task([], ['dist/**'], {
          dependsOn: deps.map((d) => `${d}#build`),
          inputs: { files: ['src/**'], workspaceFiles: deps.map((d) => `${d}/dist/**`), tasks: [] },
        }),
      }
    }
    let added = 0
    const { add } = Set.prototype
    Set.prototype.add = function (value) {
      added++
      return add.call(this, value)
    }
    try {
      expect(refusal(projects)).toBeNull()
    } finally {
      Set.prototype.add = add
    }
    return added
  }
  expect(work(400) / work(200)).toBeLessThan(2.5)
})

// An `exec.remote: 'only'` task's files never come to this machine: a reader
// keyed on their bytes alone kept one key for ever, and its first result.
it('refuses a reader that keys files another machine keeps by their bytes', () => {
  const app = (tasks?: string[], remote?: 'only') => ({
    app: {
      gen: task(['src/**'], ['gen/**'], {
        exec: { command: 'x', ...(remote === undefined ? {} : { remote }) },
      }),
      check: task([], ['dist/**'], {
        dependsOn: ['gen'],
        inputs: { files: ['gen/**'], ...(tasks === undefined ? {} : { tasks }) },
      }),
    },
  })
  expect(refusal(app([]))).toBeNull()
  expect(refusal(app([], 'only'))).toContain(
    "app#gen is exec.remote: 'only', so its files never come to this machine",
  )
})

// Refused with a sentence that is not true: `src/index.ts` was taken for a
// folder another package's `*.gen.ts` may lie in, though it is a file on disk.
it('a named file beside what another package generates may be read', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-overlap-named-'))
  try {
    await Bun.write(path.join(root, 'client/src/index.ts'), '')
    await Bun.write(path.join(root, 'client/src/users/gen.ts'), '')
    const dirs = { client: path.join(root, 'client'), schema: path.join(root, 'schema') }
    const reads = (input: string, output: string) =>
      refusal(
        { client: { check: task([input], []) }, schema: { gen: wsTask([], [output]) } },
        undefined,
        dirs,
        root,
      )
    expect(reads('src/index.ts', 'client/src/**/*.gen.ts')).toBeNull()
    expect(reads('src/index.ts', 'client/src/*/gen.ts')).toBeNull()
    // CONTROL: a folder it writes in, and the file itself.
    expect(reads('src/users', 'client/src/*/gen.ts')).not.toBeNull()
    expect(reads('src/users/gen.ts', 'client/src/*/gen.ts')).not.toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// "fold the dependency it reaches app#gen through" was said where that one
// leaves app#gen out of its own key: folded, it changed nothing.
it('names the dependency whose key brings the writer, or the writer itself', () => {
  const app = (tasks?: string[]) => ({
    app: {
      gen: task(['src/**'], ['gen/**'], { exec: { command: 'x', remote: 'only' } }),
      mid: task([], ['mid/**'], {
        dependsOn: ['gen'],
        inputs: { files: ['src/**'], ...(tasks === undefined ? {} : { tasks }) },
      }),
      check: task([], ['dist/**'], {
        dependsOn: ['mid'],
        inputs: { files: ['gen/**'], tasks: [] },
      }),
    },
  })
  expect(refusal(app())).toEndWith('Drop that entry, and fold app#mid into its inputs.tasks.')
  expect(refusal(app([]))).toEndWith(
    'Drop that entry, and depend on app#gen and fold it into its inputs.tasks.',
  )
})
