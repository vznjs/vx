import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GeneratedTask } from '@vzn/vx'
import {
  excludeSiblingOutputs,
  excludeWorkspaceOutputs,
  resolveSharedOutputs,
  resolveSharedWorkspaceOutputs,
  uncachedOutputs,
  unkey,
} from '../src/shared-outputs.js'

function task(name: string, outputs: string[], dependsOn: string[] = []): GeneratedTask {
  return {
    name,
    todos: [],
    task: {
      exec: { command: name },
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      inputs: { files: ['**/*'] },
      outputs: { files: outputs },
      cache: true,
    },
  }
}

describe('resolveSharedOutputs — two targets on one output path', () => {
  it('keeps the cache on the task with a ^ edge and uncaches the siblings with a todo', () => {
    // strapi, 2026-09-11: build, build:code and build:types all on dist/**.
    const tasks = resolveSharedOutputs([
      task('build:code', ['dist/**']),
      task('build:types', ['dist/**']),
      task('build', ['dist/**'], ['^build']),
    ])
    expect(tasks[2]!.task!['cache']).toBeDefined()
    expect(tasks[2]!.todos).toEqual([])
    for (const t of [tasks[0]!, tasks[1]!]) {
      expect(t.task!['cache']).toBeUndefined()
      expect(t.todos).toHaveLength(1)
      expect(t.todos[0]).toContain('"dist/**"')
      expect(t.todos[0]).toContain('"build" also declares')
      expect(t.todos[0]).toContain('runs uncached')
    }
  })

  it('uncaches a dependant too: the default rules refuse the pair edge or not (X-53)', () => {
    // twenty: build → dist, build:individual depends on build → dist/individual;
    // and strapi's chain, build:types depending on build, both on dist/**.
    const twenty = resolveSharedOutputs([
      task('build', ['dist'], ['^build']),
      task('build:individual', ['dist/individual'], ['build']),
    ])
    expect(twenty.map((t) => [t.name, t.task!['cache'] !== undefined, t.todos.length])).toEqual([
      ['build', true, 0],
      ['build:individual', false, 1],
    ])
    const strapi = resolveSharedOutputs([
      task('build', ['dist/**'], ['^build']),
      task('build:types', ['dist/**'], ['build']),
      task('build:code', ['dist/**']),
    ])
    expect(strapi.map((t) => [t.name, t.task!['cache'] !== undefined])).toEqual([
      ['build', true],
      ['build:types', false],
      ['build:code', false],
    ])
    expect(strapi[1]!.todos[0]).toEndWith('Give it its own output path to cache it.')
  })

  it('leaves a shared tsbuildinfo to the keeper and keeps the other task cached', () => {
    // create-t3-turbo: build and typecheck both output .cache/tsbuildinfo.json
    // (Growth funnel F8); tsc's incremental state is no product.
    const tasks = resolveSharedOutputs([
      task('build', ['.cache/tsbuildinfo.json', 'dist/**'], ['^build']),
      task('typecheck', ['.cache/tsbuildinfo.json'], ['^build']),
      task('emit', ['.cache/tsbuildinfo.json', 'lib/**']),
    ])
    const outputs = (t: GeneratedTask) =>
      (t.task!['outputs'] as { files: string[] } | undefined)?.files
    expect(tasks.map((t) => [t.name, outputs(t), t.todos.length])).toEqual([
      ['build', ['.cache/tsbuildinfo.json', 'dist/**'], 0],
      ['typecheck', [], 1],
      // A task that emits more stays uncached: tsc skips what the keeper's
      // tsbuildinfo calls built, so its save could be a partial dist.
      ['emit', undefined, 1],
    ])
    // Dropped, so named: a hit restores no tsc state for typecheck.
    expect(tasks[1]!.todos[0]).toBe(
      'declares the output ".cache/tsbuildinfo.json" that "build" also declares — one path ' +
        "belongs to one cached task in vx, so it is dropped from this task's outputs and a hit " +
        'restores no tsc state here; point its tsBuildInfoFile elsewhere to keep it',
    )
  })

  it('keeps the cache on build, over a sibling with a ^ edge', () => {
    // typescript-eslint types: typecheck needs build and writes declarations
    // into build's dist; build was the one left uncached.
    const tasks = resolveSharedOutputs([
      task('build', [
        'dist/**/*.{js,cjs,mjs,jsx,json,d.ts,d.cts,d.mts}{,.map}',
        'dist/tsconfig.build.tsbuildinfo',
      ]),
      task(
        'typecheck',
        ['dist/**/*.{d.ts,d.cts,d.mts}', 'dist/*.tsbuildinfo'],
        ['build', '^typecheck'],
      ),
    ])
    expect(tasks.map((t) => [t.name, t.task!['cache'] !== undefined, t.todos.length])).toEqual([
      ['build', true, 0],
      ['typecheck', false, 1],
    ])
  })

  it("takes a sibling's tree back from a dir-at-any-depth keeper, keeping both cached", () => {
    // solid: build outputs `**/dist`, which meets types' `types/**` and
    // coverage's `coverage/**` only at a `dist` nested in their trees; Turbo
    // caches all three. Each kept task gives the other's tree back with `!`.
    // turbo() adds `**/types` beside `**/types/**`, which meets build's
    // `dist/**` only at a `types` nested in it, and `**/types/**` meets
    // `**/dist/**` at `dist/types/x`, which build gives back too, and
    // `coverage/**` at `coverage/types/x`, which coverage gives back.
    const tasks = resolveSharedOutputs([
      task('build', ['dist/**', '**/dist/**', '**/dist'], ['^build']),
      task('types', ['types/**', '**/types/**', '**/types'], ['^types']),
      task('coverage', ['coverage/**']),
    ])
    const outputs = (t: GeneratedTask) =>
      (t.task!['outputs'] as { files: string[] } | undefined)?.files
    expect(tasks.map((t) => [t.name, outputs(t), t.todos.length])).toEqual([
      [
        'build',
        [
          'dist/**',
          '**/dist/**',
          '**/dist',
          '!types/**',
          '!**/types/**',
          '!**/types',
          '!coverage/**',
        ],
        0,
      ],
      ['types', ['types/**', '**/types/**', '**/types', '!coverage/**'], 0],
      ['coverage', ['coverage/**', '!**/types/**', '!**/types'], 0],
    ])
    // CONTROL: a sibling tree with that name in its path is the keeper's
    // product, and a keeper rooted at a literal directory is no dir at any
    // depth: both still uncache the sibling.
    for (const [keep, other] of [
      ['**/dist', 'dist/types/**'],
      ['lib/**/dist', 'lib/types/**'],
    ]) {
      const pair = resolveSharedOutputs([task('build', [keep!]), task('types', [other!])])
      expect(outputs(pair[0]!)).toEqual([keep!])
      expect(outputs(pair[1]!)).toBeUndefined()
    }
  })

  it("takes a sibling's root file back from a tree's root, keeping both cached", () => {
    // tldraw: build's Turbo `dist-*/**` maps with `dist-*` beside it (Turbo's
    // `/**` matches zero segments), which met build-types' `*.tsbuildinfo`
    // only at a `dist-x.tsbuildinfo`: 35 build-types ran uncached.
    const outputs = (t: GeneratedTask) =>
      (t.task!['outputs'] as { files: string[] } | undefined)?.files
    const tasks = resolveSharedOutputs([
      task('build', ['dist/**', 'dist-*/**', 'dist-*'], ['^build-types', 'build-types']),
      task('build-types', ['.tsbuild/**', '*.tsbuildinfo'], ['^build-types']),
    ])
    expect(tasks.map((t) => [t.name, outputs(t), t.todos])).toEqual([
      ['build', ['dist/**', 'dist-*/**', 'dist-*', '!*.tsbuildinfo'], []],
      ['build-types', ['.tsbuild/**', '*.tsbuildinfo'], []],
    ])
    // CONTROL: a one-segment glob no tree roots, or one that names nothing,
    // still uncaches the sibling.
    for (const [keep, other] of [
      [['dist-*'], ['*.tsbuildinfo']],
      [['*', '*/**'], ['*.tsbuildinfo']],
    ]) {
      const pair = resolveSharedOutputs([task('build', keep!), task('types', other!)])
      expect(outputs(pair[1]!)).toBeUndefined()
    }
  })

  it("spells out a sibling's own `!` over the other's file, keeping both cached", () => {
    // Turbo's with-tailwind: components `dist/**` with `!dist/**/*.css`
    // beside styles' `dist/index.css`. Core reads only a literal take-back,
    // and components (tsc) ran uncached.
    const outputs = (t: GeneratedTask) =>
      (t.task!['outputs'] as { files: string[] } | undefined)?.files
    const tasks = resolveSharedOutputs([
      task('build:styles', ['dist/index.css'], ['^build']),
      task('build:components', ['dist/**', '!dist/**/*.css'], ['^build']),
    ])
    expect(tasks.map((t) => [t.name, outputs(t), t.todos])).toEqual([
      ['build:styles', ['dist/index.css'], []],
      ['build:components', ['dist/**', '!dist/**/*.css', '!dist/index.css'], []],
    ])
    // CONTROL: a `!` that misses the file, or a file named by a wildcard,
    // still uncaches.
    for (const [styles, comps] of [
      [['dist/index.css'], ['dist/**', '!dist/**/*.map']],
      [['dist/*.css'], ['dist/**', '!dist/**/*.css']],
    ]) {
      const pair = resolveSharedOutputs([task('styles', styles!), task('comps', comps!)])
      expect(outputs(pair[1]!)).toBeUndefined()
    }
  })

  it('names both globs when they only overlap', () => {
    // build declares only dist/**; the todo said test declared "**/*.snap"
    // "that build also declares".
    const [, test] = resolveSharedOutputs([
      task('build', ['dist/**'], ['^build']),
      task('test', ['**/*.snap']),
    ])
    expect(test!.todos[0]).toStartWith(
      'declares the output "**/*.snap", which overlaps the output "dist/**" that "build" declares — ',
    )
  })

  it('keeps the first declared when no task has a ^ edge', () => {
    const tasks = resolveSharedOutputs([task('a', ['out/**']), task('b', ['out/**'])])
    expect(tasks[0]!.task!['cache']).toBeDefined()
    expect(tasks[1]!.task!['cache']).toBeUndefined()
  })

  it("leaves distinct paths alone, the loader's own conservative test", () => {
    // `dist/vx-*` and `dist/other.txt` share a prefix and match disjoint
    // sets; a literal a glob matches is an overlap.
    const tasks = resolveSharedOutputs([
      task('a', ['dist/vx-*']),
      task('b', ['dist/other.txt']),
      task('c', ['lib/**']),
      task('d', ['lib/index.js']),
    ])
    expect(tasks[0]!.task!['cache']).toBeDefined()
    expect(tasks[1]!.task!['cache']).toBeDefined()
    expect(tasks[2]!.task!['cache']).toBeDefined()
    expect(tasks[3]!.task!['cache']).toBeUndefined()
  })

  it('sees every overlap the LOADER sees, because it asks the loader’s own rule', () => {
    // The gap this file had while it carried a copy of core's function:
    // each pair below is refused by `buildTaskGraph`, and each was missed
    // here, so the migration wrote a config that would not load. The
    // second pair is the commonest turbo.json shape there is —
    // `"outputs": ["dist"]` — against a sibling target's file.
    const pairs: [string, string][] = [
      ['./dist/**', 'dist/**'],
      ['dist', 'dist/app.js'],
      ['dist//**', 'dist/**'],
      ['dist/', 'dist/sub/x.txt'],
    ]
    for (const [a, b] of pairs) {
      const tasks = resolveSharedOutputs([task('one', [a]), task('two', [b])])
      expect([a, b, tasks[1]!.task!['cache']]).toEqual([a, b, undefined])
      expect([a, b, tasks[0]!.task!['cache'] !== undefined]).toEqual([a, b, true])
    }
  })

  it('CONTROL: distinct trees stay cached however they are spelled', () => {
    // Folding the spelling must not make disjoint paths overlap, or the
    // row above would pass by uncaching everything — and an over-eager
    // migration silently drops caching a repo was entitled to.
    for (const [a, b] of [
      ['./dist/**', 'build/**'],
      ['dist', 'distant/app.js'],
      ['dist/a', 'dist/b'],
    ] as [string, string][]) {
      const tasks = resolveSharedOutputs([task('one', [a]), task('two', [b])])
      expect([a, b, tasks[0]!.task!['cache'] !== undefined]).toEqual([a, b, true])
      expect([a, b, tasks[1]!.task!['cache'] !== undefined]).toEqual([a, b, true])
    }
  })

  it('ignores tasks with no cache, no outputs or no representation', () => {
    const bare: GeneratedTask = { name: 'x', todos: [], task: { exec: { command: 'x' } } }
    const skipped: GeneratedTask = { name: 'y', todos: ['no shell equivalent'], task: null }
    const tasks = resolveSharedOutputs([bare, skipped, task('z', ['dist/**'])])
    expect(tasks[2]!.task!['cache']).toBeDefined()
    expect(bare.todos).toEqual([])
  })
})

// Each task's outputs are looked up only along its literal prefix's chain
// (every pair was compared: 1,000 packages took 9 s to map). Each row is a
// path a clash can take through that index; a missed candidate is a pair
// left cached on one path.
describe('resolveSharedWorkspaceOutputs — the clashes the prefix index finds', () => {
  const ws = (name: string, outputs: string[]): GeneratedTask => ({
    name,
    todos: [],
    task: {
      exec: { command: name },
      inputs: { files: ['**/*'] },
      outputs: { files: [], workspaceFiles: outputs },
      cache: true,
    },
  })
  const clashes = (projects: { name: string; tasks: GeneratedTask[] }[]): string[] => {
    const all = projects.map((p) => ({ ...p, dir: `/r/packages/${p.name}` }))
    resolveSharedWorkspaceOutputs('/r', all)
    return all.flatMap((p) =>
      p.tasks.filter((t) => t.task!['cache'] === undefined).map((t) => `${p.name}#${t.name}`),
    )
  }
  it.each([
    // A later glob under a kept one's subtree, and the reverse.
    [[ws('w', ['packages/b/**'])], [task('build', ['dist/**'])], ['b#build']],
    [[task('build', ['dist/**'])], [ws('w', ['packages/a/**'])], ['b#w']],
    [[ws('w', ['packages/b/dist/**'])], [task('build', ['**'])], ['b#build']],
    // No literal prefix: every kept glob is a candidate, and a kept one is
    // one for every later glob (it matches the literal output).
    [[ws('w', ['**/dist/**'])], [ws('w', ['**/dist/**'])], ['b#w']],
    [[ws('w', ['**/out.txt'])], [task('gen', ['out.txt'])], ['b#gen']],
    // A brace ends the prefix where it starts.
    [[ws('w', ['packages/{a,b}/out/**'])], [ws('w', ['packages/{a,b}/out/**'])], ['b#w']],
    // Controls: siblings never clash, however many.
    [[task('build', ['dist/**'])], [task('build', ['dist/**'])], []],
    [[ws('w', ['packages/a/dist/**'])], [ws('w', ['packages/b/dist/**'])], []],
  ])('%#', (a, b, expected) => {
    expect(
      clashes([
        { name: 'a', tasks: a },
        { name: 'b', tasks: b },
      ]),
    ).toEqual(expected)
  })
})

const reader = (name: string, files: string[], workspaceFiles?: string[]): GeneratedTask => ({
  name,
  todos: [],
  task: {
    exec: { command: name },
    inputs: { files, ...(workspaceFiles ? { workspaceFiles } : {}) },
  },
})
const inputsOf = (t: GeneratedTask) => t.task!['inputs'] as Record<string, string[]> | undefined

describe('excludeSiblingOutputs — no key reads a sibling output (X-54)', () => {
  it('takes back each overlapping output once, and uncaches a literal reader', () => {
    const tasks = excludeSiblingOutputs([
      task('build', ['dist/**']),
      reader('test', ['**/*', '!dist/**']),
      reader('lint', ['src/**', 'dist/index.js']),
      // CONTROL: disjoint inputs stay as they are.
      reader('fmt', ['src/**']),
    ])
    expect([
      inputsOf(tasks[0]!)?.['files'],
      inputsOf(tasks[1]!)?.['files'],
      inputsOf(tasks[2]!),
      tasks[2]!.todos,
      inputsOf(tasks[3]!)?.['files'],
    ]).toEqual([
      ['**/*'],
      ['**/*', '!dist/**'],
      undefined,
      [
        'reads "dist/index.js", which "build" writes — vx keys a task only on files no other ' +
          'task writes, so it runs uncached; read the source instead in a vx.config to cache it',
      ],
      ['src/**'],
    ])
  })

  it('a reader over the whole package gains the sibling output', () => {
    const tasks = excludeSiblingOutputs([task('build', ['dist/**']), reader('test', ['**/*'])])
    expect(inputsOf(tasks[1]!)?.['files']).toEqual(['**/*', '!dist/**'])
  })

  // supabase's kb 12-05: build depends on generate:markdown and names its
  // output in a jit input; `!public/markdown/**` beside it, vx lock refused.
  it('drops a glob wholly inside a sibling output instead of cancelling it', () => {
    const gen = task('gen', ['out/**'])
    const build = {
      ...reader('build', ['**/*', 'out/**']),
      task: {
        ...reader('build', []).task,
        dependsOn: ['gen'],
        inputs: { files: ['**/*', 'out/**'] },
      },
    }
    const only = {
      ...reader('only', []),
      task: { ...reader('only', []).task, dependsOn: ['gen'], inputs: { files: ['out/**'] } },
    }
    // Its negation alone left `['!**/*.md']`, which `vx lock` refused (Nx fuzz).
    const negated = {
      ...reader('negated', []),
      task: {
        ...reader('negated', []).task,
        dependsOn: ['gen'],
        inputs: { files: ['out/**', '!**/*.md'] },
      },
    }
    // A no-op left with no input to key is refused: it becomes its group.
    const noop = {
      name: 'noop',
      todos: [],
      task: { dependsOn: ['gen'], inputs: { files: ['out/**'] } },
    }
    const [, b, o, n, g] = excludeSiblingOutputs([gen, build, only, negated, noop], true)
    expect([
      inputsOf(b!)?.['files'],
      b!.todos,
      inputsOf(o!)?.['files'],
      inputsOf(n!)?.['files'],
      g!.task,
    ]).toEqual([['**/*', '!out/**'], [], [], [], { dependsOn: ['gen'] }])
  })

  // Dropped whole, `{src,dist}/**` took `src/**` out of the key with it.
  it('uncaches a reader whose brace glob lies only partly inside a reached output', () => {
    const build = {
      ...reader('build', []),
      task: {
        exec: { command: 'build' },
        dependsOn: ['gen'],
        inputs: { files: ['{src,dist}/**'] },
      },
    }
    const [, b] = excludeSiblingOutputs([task('gen', ['dist/**']), build], true)
    expect([inputsOf(b!), b!.todos.length]).toEqual([undefined, 1])
  })

  // A no-op (inputs, no command) runs nothing and core exempts it from the
  // overlap check: its glob inside a sibling's output stays, with no `!`
  // that vx lock refuses beside it.
  it('leaves a no-op reading inside a sibling output alone', () => {
    const noop: GeneratedTask = { name: 'gen', todos: [], task: { inputs: { files: ['dist/**'] } } }
    const [, n] = excludeSiblingOutputs([task('test', ['dist/**']), noop], true)
    expect(inputsOf(n!)?.['files']).toEqual(['dist/**'])
  })

  // langchainjs 12-05: google's `build` outputs `**/dist`; `outputsOverlap`
  // reads `tsconfig.json` as a folder holding a `dist`, which a file is not.
  it('keeps a literal file reader keyed beside a dir-at-any-depth output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vx-sibling-'))
    writeFileSync(join(dir, 'tsconfig.json'), '{}')
    mkdirSync(join(dir, 'dist'))
    writeFileSync(join(dir, 'dist/index.js'), '')
    const run = (at: string | undefined) =>
      excludeSiblingOutputs(
        [
          task('build', ['**/dist', '**/dist/**']),
          reader('check', ['tsconfig.json']),
          reader('lint', ['dist/index.js']),
        ],
        true,
        at,
      )
    const [, check, lint] = run(dir)
    expect([inputsOf(check!)?.['files'], check!.todos]).toEqual([['tsconfig.json'], []])
    // CONTROL: a file the output covers still uncaches its reader.
    expect(inputsOf(lint!)).toBeUndefined()
    // CONTROL: with no folder to look in, a literal may be a folder.
    expect(inputsOf(run(undefined)[1]!)).toBeUndefined()
    rmSync(dir, { recursive: true })
  })

  // Turbo walks an explicit glob on disk: taken back, `gen/**` left build
  // keyed on none of what gen wrote, and no edge carried gen's key.
  it("walking globs, uncaches a reader whose glob names a sibling's output it has no edge to", () => {
    const edged = {
      ...reader('edged', ['gen/**']),
      task: { dependsOn: ['mid'], inputs: { files: ['gen/**'] } },
    }
    const tasks = excludeSiblingOutputs(
      [
        task('gen', ['gen/**']),
        { ...task('mid', []), task: { dependsOn: ['gen'] } },
        reader('build', ['src/**', 'gen/**']),
        edged,
        // CONTROL: a glob led by `**` walks the whole package, as the default.
        reader('lint', ['**/*.ts']),
      ],
      true,
    )
    expect([
      inputsOf(tasks[2]!),
      tasks[2]!.todos,
      inputsOf(tasks[3]!)?.['files'],
      inputsOf(tasks[4]!)?.['files'],
    ]).toEqual([
      undefined,
      [
        'reads "gen/**", which "gen" writes and no dependsOn reaches — vx keys a task only on ' +
          'files no other task writes, so it runs uncached; add the edge or read the source ' +
          'instead in a vx.config to cache it',
      ],
      // `!gen/**` beside it, vx lock refused: the glob goes, mid's key folds
      // gen's, and the no-op left keying nothing is its group.
      undefined,
      ['**/*.ts', '!gen/**'],
    ])
    // Not walking (Nx), with no edge: the `!gen/**` beside it was refused.
    const nx = excludeSiblingOutputs([task('gen', ['gen/**']), reader('build', ['gen/**'])])
    expect([inputsOf(nx[1]!), nx[1]!.todos]).toEqual([undefined, tasks[2]!.todos])
  })
})

describe('excludeWorkspaceOutputs — workspace inputs against every output (X-54)', () => {
  // Turbo's `globalDependencies` gives every task one list, and `.env*` may name
  // any folder: per task it was matched against every output again (28 s of a
  // `vx lock` at 4,800 packages). Each reader still gets its own answer.
  it('matches a list many tasks share once, and answers each task by itself', () => {
    const N = 3_000
    const projects = Array.from({ length: N }, (_, i) => ({
      name: `p${i}`,
      dir: `/w/packages/p${i}`,
      tasks: [
        reader('test', ['src/**'], ['.env*', 'packages/p1/gen/*']),
        task('build', ['dist/**']),
      ],
    }))
    const gen = task('gen', ['gen/**'])
    ;(gen.task!['inputs'] as Record<string, unknown>)['workspaceFiles'] = [
      '.env*',
      'packages/p1/gen/*',
    ]
    projects[1]!.tasks.push(gen)
    const before = process.cpuUsage()
    excludeWorkspaceOutputs('/w', projects)
    const { user, system } = process.cpuUsage(before)
    expect((user + system) / 1e6).toBeLessThan(8)
    for (const p of projects) expect(inputsOf(p.tasks[0]!)).toBeUndefined()
    // The writer reads its own output through the same list: left alone.
    expect(inputsOf(gen)?.['workspaceFiles']).toEqual(['.env*', 'packages/p1/gen/*'])
  }, 60_000)

  it('takes back workspace and rebased project outputs, skips its own', () => {
    const gen: GeneratedTask = {
      name: 'gen',
      todos: [],
      task: {
        exec: { command: 'gen' },
        inputs: { files: ['**/*'], workspaceFiles: ['tools/**'] },
        outputs: { workspaceFiles: ['tools/out/**'] },
        cache: true,
      },
    }
    const r = reader('test', ['src/**'], ['packages/**', 'tools/**', 'other/**'])
    excludeWorkspaceOutputs('/w', [
      { name: 'a', dir: '/w/packages/a', tasks: [task('build', ['dist/**'])] },
      { name: 'b', dir: '/w/packages/b', tasks: [r, gen] },
    ])
    expect([inputsOf(r)?.['workspaceFiles'], inputsOf(gen)?.['workspaceFiles']]).toEqual([
      ['packages/**', 'tools/**', 'other/**', '!packages/a/dist/**', '!tools/out/**'],
      ['tools/**'],
    ])
  })

  it('uncaches a literal workspace reader', () => {
    const r = reader('test', ['src/**'], ['packages/a/dist/index.js'])
    excludeWorkspaceOutputs('/w', [
      { name: 'a', dir: '/w/packages/a', tasks: [task('build', ['dist/**'])] },
      { name: 'b', dir: '/w/packages/b', tasks: [r] },
    ])
    expect([inputsOf(r), r.todos.length]).toEqual([undefined, 1])
  })

  // A `**/dist/**` output at its workspace path (`packages/a/**/dist/**`)
  // takes `packages/a/dist/**` back as vx lock reads it, which a
  // prefix-only check missed: the `!` went in and vx lock refused it.
  it('uncaches a workspace reader inside a dir-at-any-depth output', () => {
    const r = reader('lint', ['src/**'], ['packages/a/dist/**'])
    excludeWorkspaceOutputs('/w', [
      { name: 'a', dir: '/w/packages/a', tasks: [task('test', ['**/dist/**'])] },
      { name: 'b', dir: '/w/packages/b', tasks: [r] },
    ])
    expect([inputsOf(r), r.todos.length]).toEqual([undefined, 1])
  })

  // `$TURBO_ROOT$/packages/a/dist/**` beside a's `dist/**` became the glob
  // and its `!`, which vx lock refuses.
  it('uncaches a workspace reader whose glob lies wholly inside an output', () => {
    const r = reader('test', ['src/**'], ['packages/a/dist/**', 'tsconfig.json'])
    excludeWorkspaceOutputs('/w', [
      { name: 'a', dir: '/w/packages/a', tasks: [task('build', ['dist/**'])] },
      { name: 'b', dir: '/w/packages/b', tasks: [r] },
    ])
    expect([inputsOf(r), r.todos]).toEqual([
      undefined,
      [
        'reads "packages/a/dist/**", which a#build writes — vx keys a task only on files no ' +
          'other task writes, so it runs uncached; read the source instead in a vx.config to ' +
          'cache it',
      ],
    ])
    // CONTROL: a reader over more than the output keeps it, taken back.
    const wide = reader('test', ['src/**'], ['packages/a/**'])
    excludeWorkspaceOutputs('/w', [
      { name: 'a', dir: '/w/packages/a', tasks: [task('build', ['dist/**'])] },
      { name: 'b', dir: '/w/packages/b', tasks: [wide] },
    ])
    expect(inputsOf(wide)?.['workspaceFiles']).toEqual(['packages/a/**', '!packages/a/dist/**'])
  })

  // Core refuses a project's `inputs.files` over another task's workspace
  // output inside it (X-135): Turbo's `**/*` beside a codegen writing
  // `packages/lib/generated/**` from another package.
  it("takes another task's workspace output back from a project's own inputs", () => {
    const writer = (out: string): GeneratedTask => ({
      name: 'gen',
      todos: [],
      task: {
        exec: { command: 'gen' },
        inputs: { files: ['src/**'] },
        outputs: { workspaceFiles: [out] },
        cache: true,
      },
    })
    const lib = reader('build', ['**/*'])
    const root = reader('lint', ['**/*'])
    const other = reader('test', ['src/**'])
    excludeWorkspaceOutputs('/w', [
      { name: 'app', dir: '/w/packages/app', tasks: [writer('packages/lib/generated/**')] },
      { name: 'lib', dir: '/w/packages/lib', tasks: [lib, other] },
      { name: 'root', dir: '/w', tasks: [root] },
    ])
    expect([
      inputsOf(lib)?.['files'],
      inputsOf(other)?.['files'],
      inputsOf(root)?.['files'],
    ]).toEqual([['**/*', '!generated/**'], ['src/**'], ['**/*', '!packages/lib/generated/**']])
  })

  it('uncaches a project reader of a literal an output reaches from above', () => {
    const writer: GeneratedTask = {
      name: 'gen',
      todos: [],
      task: {
        exec: { command: 'gen' },
        inputs: { files: ['src/**'] },
        outputs: { workspaceFiles: ['**/gen/**'] },
        cache: true,
      },
    }
    const literal = reader('test', ['gen/a.ts'])
    excludeWorkspaceOutputs('/w', [
      { name: 'app', dir: '/w/packages/app', tasks: [writer] },
      { name: 'lib', dir: '/w/packages/lib', tasks: [literal] },
    ])
    expect([inputsOf(literal), literal.todos]).toEqual([
      undefined,
      [
        'reads "gen/a.ts", which app#gen writes — vx keys a task only on files no other task ' +
          'writes, so it runs uncached; read the source instead in a vx.config to cache it',
      ],
    ])
  })
})

describe('resolveSharedOutputs — a task that finishes what one before it wrote', () => {
  it('runs uncached and declares nothing, so it clears nothing', () => {
    // mastra, 2026-11-20: build (api-extractor over dist) depends on
    // build:lib (tsdown into dist); build's clean deleted build:lib's work.
    const tasks = resolveSharedOutputs([
      task('build:lib', ['dist/**']),
      task('build', ['dist/**'], ['build:lib']),
    ])
    expect(tasks[0]!.task!['cache']).toBe(true)
    expect([tasks[1]!.task!['cache'], tasks[1]!.task!['outputs']]).toEqual([undefined, undefined])
    expect(tasks[1]!.todos).toEqual([
      'declares the output "dist/**" that "build:lib" also declares and runs after it — ' +
        "vx clears a task's outputs before it runs, which would delete that task's work, so this " +
        'one runs uncached and declares none. Give it its own output path to cache it.',
    ])
    // CONTROL: no edge between them, no such word.
    const apart = resolveSharedOutputs([task('build:lib', ['dist/**']), task('build', ['dist/**'])])
    expect(apart[1]!.todos.join()).not.toContain('runs after it')
  })

  it('a path the earlier task leaves to it with a `!` keeps both cached', () => {
    const tasks = resolveSharedOutputs([
      task('build', ['dist/**', '!dist/index.css']),
      task('styles', ['dist/index.css'], ['build']),
    ])
    expect(tasks.map((t) => [t.task!['cache'], t.todos])).toEqual([
      [true, []],
      [true, []],
    ])
  })

  it('reads what a task that runs uncached writes too, through a group', () => {
    // ngrx: `build-package` is not cached and `build` copies files into its
    // dist: green, with nothing but the copies in it.
    const before = { name: 'pkg', todos: [], task: { exec: { command: 'tsc' } } }
    uncachedOutputs.set(before.task, { files: ['dist/**'], workspaceFiles: [] })
    const group = { name: 'g', todos: [], task: { dependsOn: ['pkg'] } }
    const tasks = resolveSharedOutputs([before, group, task('build', ['dist/**'], ['g'])])
    expect(tasks[2]!.task!['cache']).toBeUndefined()
    // CONTROL: another path keeps its cache.
    expect(
      resolveSharedOutputs([before, group, task('build', ['lib/**'], ['g'])])[2]!.task!['cache'],
    ).toBe(true)
  })
})

// turbo.json fuzz seed 610: a package with no `gen` script (a no-op) whose
// turbo `dependencyOutputs` came from an uncached ^build was unkeyed to `{}`,
// a task vx lock refuses.
it('unkeying a no-op leaves a group, not an empty task', () => {
  const noop: Record<string, unknown> = { inputs: { files: ['dist/**'] } }
  unkey(noop)
  expect(noop).toEqual({ dependsOn: [] })
  // CONTROL: a task with a command keeps no made-up edge.
  const t: Record<string, unknown> = { exec: { command: 'x' }, inputs: { files: [] }, cache: true }
  unkey(t)
  expect(t).toEqual({ exec: { command: 'x' } })
})

// One task per test file is a common Nx shape: every pair of a package's
// globs was matched, over a minute for these.
it('maps a package of 1,500 tasks with an output each', () => {
  const many = Array.from({ length: 1_500 }, (_, i) => ({
    ...task(`t${i}`, [`reports/${i}.xml`]),
  }))
  for (const t of many) (t.task!['inputs'] as { files: string[] }).files = ['src/**']
  const out = excludeSiblingOutputs(resolveSharedOutputs(many))
  expect(out.every((t) => t.task!['cache'] === true && t.todos.length === 0)).toBe(true)
}, 30_000)
