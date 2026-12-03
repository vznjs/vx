// What a run is asked to run (`cli/select.ts`), driven at its exports. A
// sweep of the file (E-11, never swept before) found these unheld: each row
// names the mutant that passed the suite without it.

import { realpathSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import {
  findCwdProject,
  resolveFilters,
  taskEdgesFrom,
  workspaceGlobOwners,
} from '../src/cli/select.js'
import { parseRunArgs, resolveRunOptions } from '../src/cli/run.js'
import type { ProjectConfig } from '../src/config.js'
import type { ProjectEntry, ProjectMeta } from '../src/workspace/index.js'
import { lock } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root = ''
let metas: ProjectMeta[] = []

beforeAll(async () => {
  root = realpathSync(await makeWorkspace({ prefix: 'vx-select-' }))
  await addProject(root, 'lib', {
    config: `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
  })
  await addProject(root, 'app', {
    deps: { lib: 'workspace:*' },
    config: `export default { tasks: { build: { exec: { command: 'true' },
      inputs: { files: ['src/**'], workspaceFiles: ['tsconfig.base.json'] },
      outputs: { files: [] },
      cache: true } } }\n`,
  })
  // A sibling that shares the member's name as a PREFIX and is no project.
  await mkdir(path.join(root, 'packages', 'app-e2e'), { recursive: true })
  await Bun.write(path.join(root, 'tsconfig.base.json'), '{}\n')
  await lock(root)
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  metas = [
    { name: 'app', dir: path.join(root, 'packages', 'app') },
    { name: 'lib', dir: path.join(root, 'packages', 'lib') },
  ].map((m) => ({ ...m, configPath: path.join(m.dir, 'vx.config.mjs') })) as ProjectMeta[]
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Run `fn` with stderr captured; returns its result and what it wrote. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ value: T; stderr: string }> {
  let stderr = ''
  const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
    stderr += String(chunk)
    return true
  }) as never)
  try {
    return { value: await fn(), stderr }
  } finally {
    spy.mockRestore()
  }
}

describe('findCwdProject', () => {
  it('places a directory in a member only on a path boundary', async () => {
    // `packages/app-e2e` starts with `packages/app` as a STRING: without the
    // separator in the prefix test a run from there ran app's task.
    expect(await findCwdProject(path.join(root, 'packages', 'app-e2e'))).toBeNull()
    // CONTROL: the member itself and a directory under it.
    expect(await findCwdProject(path.join(root, 'packages', 'app'))).toBe('app')
    await mkdir(path.join(root, 'packages', 'app', 'src'), { recursive: true })
    expect(await findCwdProject(path.join(root, 'packages', 'app', 'src'))).toBe('app')
  })

  it('a config added since the lock is not there: the locked project around it places the run', async () => {
    // "Not in lock not there" (owner, 2026-11-25): a run never looks for a
    // config, so one written after the lock is no project until `vx lock`.
    const config = `export default { tasks: { build: { exec: { command: 'true' } } } }\n`
    const nested = path.join(root, 'packages', 'app', 'tools')
    const fresh = path.join(root, 'packages', 'fresh')
    await Bun.write(path.join(nested, 'vx.config.mjs'), config)
    await Bun.write(path.join(fresh, 'vx.config.mjs'), config)
    await mkdir(path.join(fresh, 'src'), { recursive: true })
    try {
      expect(await findCwdProject(nested)).toBe('app')
      expect(await findCwdProject(path.join(fresh, 'src'))).toBeNull()
    } finally {
      await rm(nested, { recursive: true, force: true })
      await rm(fresh, { recursive: true, force: true })
    }
  })
})

describe('resolveFilters', () => {
  it('a filter naming a config the lock lacks matches no project', async () => {
    const fresh = path.join(root, 'packages', 'fresh')
    await Bun.write(path.join(fresh, 'vx.config.mjs'), 'export default {}\n')
    try {
      for (const filter of ['./packages/fresh', 'packages/fresh']) {
        const { value } = await quiet(() => resolveFilters(root, [filter]))
        expect(value).toMatchObject({ error: expect.stringContaining('no projects matched') })
        expect(value).not.toHaveProperty('code')
      }
    } finally {
      await rm(fresh, { recursive: true, force: true })
    }
  })

  it('a filter typed in the other Unicode form of a project says so', async () => {
    // NFD on disk (macOS names files so), NFC typed: two edits apart, so the
    // refusal listed the project exactly as typed, with no hint.
    const ws = realpathSync(await makeWorkspace({ prefix: 'vx-select-nfd-' }))
    try {
      const nfd = 'cafe\u0301'
      await addProject(ws, nfd, {
        config: `export default { tasks: { t: { exec: { command: 'true' } } } }\n`,
      })
      await lock(ws)
      const name = (await quiet(() => resolveFilters(ws, [nfd]))).value as { projects?: unknown }
      expect(name).not.toHaveProperty('error')
      for (const typed of ['caf\u00e9', './packages/caf\u00e9']) {
        const { value } = await quiet(() => resolveFilters(ws, [typed]))
        expect((value as { error: string }).error).toEndWith(
          'though they look the same: the two are written in different Unicode forms (NFC and NFD)',
        )
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  it('a name that matches nothing beside a diff that matched nothing is a typo, not "nothing affected"', async () => {
    // With `some` for `every`, the git filter's empty answer spoke for both
    // and the typo exited 0 as "nothing affected since HEAD".
    const { value } = await quiet(() => resolveFilters(root, ['nosuch', '[HEAD]']))
    expect(value).toEqual({
      error: 'no projects matched filter(s): "nosuch". Projects: app, lib',
    })
  })

  it('a selector beside a ref that names no project is a typo, not "nothing affected"', async () => {
    // `apq[HEAD]` exited 0 as "nothing affected since HEAD" whatever the diff.
    const { value } = await quiet(() => resolveFilters(root, ['apq...[HEAD]']))
    expect(value).toEqual({
      error: 'no projects matched filter(s): "apq...[HEAD]". Did you mean app...[HEAD]?',
    })
    // CONTROL: a selector that names a project with an empty diff is "nothing affected".
    const named = await quiet(() => resolveFilters(root, ['app[HEAD]']))
    expect((named.value as { empty: string }).empty).toStartWith('nothing affected since HEAD')
  })

  it('a name or dir no project has is a typo with a git range too, not "nothing affected"', async () => {
    // The name was checked only against the diff's projects, so a misspelled
    // package in CI ran nothing and exited 0 (vercel/turborepo#9102's class).
    for (const f of ['nosuch[HEAD]', 'nosuch...[HEAD]', '{packages/nosuch}[HEAD]']) {
      const { value } = await quiet(() => resolveFilters(root, [f]))
      expect(value).toEqual({ error: `no projects matched filter(s): "${f}". Projects: app, lib` })
    }
    const near = await quiet(() => resolveFilters(root, ['apq[HEAD]']))
    expect(near.value).toEqual({
      error: 'no projects matched filter(s): "apq[HEAD]". Did you mean app[HEAD]?',
    })
    // CONTROL: a real name its diff did not reach is the exit-0 note.
    const named = await quiet(() => resolveFilters(root, ['app[HEAD]']))
    expect((named.value as { empty: string }).empty).toStartWith('nothing affected since HEAD')
  })

  it('a ./dir with a git ref hints the braced form that reads it', async () => {
    // `./packages/lib[HEAD]` is a path glob, as pnpm and Turbo read it; the
    // refusal listed the project names, where `{packages/lib}[HEAD]` works.
    for (const [f, meant] of [
      ['./packages/lib[HEAD]', '{packages/lib}[HEAD]'],
      ['./packages/*[HEAD]', '{packages/*}[HEAD]'],
      ['..../packages/lib[HEAD]', '...{packages/lib}[HEAD]'],
    ]) {
      const { value } = await quiet(() => resolveFilters(root, [f!]))
      expect(value).toEqual({
        error: `no projects matched filter(s): "${f}". A directory takes a git ref braced: did you mean ${meant}?`,
      })
      // CONTROL: the braced form it names reads.
      const braced = await quiet(() => resolveFilters(root, [meant!]))
      expect((braced.value as { empty: string }).empty).toStartWith('nothing affected since HEAD')
    }
    // CONTROL: a braced form that would match nothing is no hint.
    const none = await quiet(() => resolveFilters(root, ['./packages/nosuch[HEAD]']))
    expect(none.value).toEqual({
      error: 'no projects matched filter(s): "./packages/nosuch[HEAD]". Projects: app, lib',
    })
  })

  it('a path filter typed relative to a subfolder hints the root-relative path', async () => {
    // From packages/, `./lib` listed the project names: a path filter is
    // read from the workspace root, as pnpm users do not expect.
    const from = path.join(root, 'packages')
    for (const [f, meant] of [
      ['./lib', './packages/lib'],
      ['{lib}', '{packages/lib}'],
      ['!./lib', '!./packages/lib'],
      ['./lib...', './packages/lib...'],
      ['{lib}[HEAD]', '{packages/lib}[HEAD]'],
    ] as const) {
      const { value } = await quiet(() => resolveFilters(from, [f]))
      expect(value).toEqual({
        error: `no projects matched filter(s): "${f}". A path filter is relative to the workspace root: did you mean ${meant}?`,
      })
    }
    // CONTROL: a path that names nothing from the subfolder either, and the root.
    const none = await quiet(() => resolveFilters(from, ['./nosuch']))
    expect(none.value).toEqual({
      error: 'no projects matched filter(s): "./nosuch". Projects: app, lib',
    })
    const atRoot = await quiet(() => resolveFilters(root, ['./lib']))
    expect(atRoot.value).toEqual({
      error: 'no projects matched filter(s): "./lib". Did you mean lib?',
    })
  })

  it('a path filter that climbs from a project to its sibling hints the root-relative path', async () => {
    // From packages/app, pnpm's `../lib` was refused as outside the root, with no way on.
    const from = path.join(root, 'packages', 'app')
    const outside = (f: string) =>
      `filter "${f}" names a directory outside the workspace root: a path filter is relative to the root`
    for (const [f, meant] of [
      ['../lib', './packages/lib'],
      ['./../lib/', './packages/lib'],
      ['{../lib}^...', '{packages/lib}^...'],
      ['!../lib', '!./packages/lib'],
    ] as const) {
      const { value } = await quiet(() => resolveFilters(from, [f]))
      expect(value).toEqual({ error: `${outside(f)}; did you mean ${meant}?` })
    }
    // CONTROL: a climb to no project, and one out of the root, get no hint.
    for (const f of ['../nosuch', '../../..']) {
      const { value } = await quiet(() => resolveFilters(from, [f]))
      expect(value).toEqual({ error: outside(f) })
    }
  })

  it('a selector whose projects did not change, beside a change elsewhere, says so', async () => {
    // `app[HEAD]` with only lib changed said "nothing affected since HEAD".
    const loose = path.join(root, 'packages', 'lib', 'loose.txt')
    await Bun.write(loose, 'x\n')
    try {
      const { value } = await quiet(() => resolveFilters(root, ['app[HEAD]']))
      expect(value).toMatchObject({
        empty: 'nothing app[HEAD] selects changed since HEAD; the change reached lib',
      })
    } finally {
      await rm(loose, { force: true })
    }
  })

  it('a typo beside a walk that came back empty names the typo, with its hint', async () => {
    // `lib^...` matched lib, which depends on no project; `apq` matched
    // nothing. The empty walk's error hid the typo and its "did you mean".
    const { value } = await quiet(() => resolveFilters(root, ['apq', 'lib^...']))
    expect(value).toEqual({
      error: 'no projects matched filter(s): "apq". Did you mean app?',
    })
  })

  it('a typed filter spelled as --affected became still selects outright', async () => {
    // `--affected=HEAD --filter '...[HEAD]'`: the typed filter was taken for
    // the --affected one by its text, so its whole projects never ran.
    const loose = path.join(root, 'packages', 'lib', 'loose.txt')
    await Bun.write(loose, 'x\n')
    try {
      const { value } = await quiet(() =>
        resolveFilters(root, ['...[HEAD]', '...[HEAD]'], {}, { filter: '...[HEAD]' }),
      )
      // Every project is an --affected candidate; the run keeps the tasks.
      expect(value).toMatchObject({ outright: ['lib'] })
      expect((value as { names: string[] }).names).toContain('lib')
      // CONTROL: --affected alone selects no project outright.
      const alone = await quiet(() =>
        resolveFilters(root, ['...[HEAD]'], {}, { filter: '...[HEAD]' }),
      )
      expect(alone.value).not.toHaveProperty('outright')
    } finally {
      await rm(loose, { force: true })
    }
  })

  it('names a ref two empty diffs share once', async () => {
    // `--affected=HEAD --filter '[HEAD]'` said "nothing affected since HEAD, HEAD".
    const { value } = await quiet(() => resolveFilters(root, ['...[HEAD]', '[HEAD]']))
    expect((value as { empty: string }).empty).toStartWith('nothing affected since HEAD — ')
  })

  it('an empty walk from several matched projects speaks of them all', async () => {
    // "matched app, lib, which depends on no project" read as lib alone.
    const said = []
    for (const f of ['*^...', '...^*'])
      said.push((await quiet(() => resolveFilters(root, [f]))).value)
    expect(said).toEqual([
      {
        error: 'no projects selected: filter "*^..." matched app, lib, which depend on no project',
      },
      {
        error:
          'no projects selected: filter "...^*" matched app, lib, and no project depends on them',
      },
    ])
  })

  it('the refusal names only the filters that matched nothing', async () => {
    // It listed every filter: `app` and `!app` matched app, and an
    // `--affected` base appeared as a `...[<base>]` nobody typed.
    const { value } = await quiet(() => resolveFilters(root, ['app', '!app', 'apq']))
    expect(value).toEqual({ error: 'no projects matched filter(s): "apq". Did you mean app?' })
  })

  it('a comma list is named as one pattern per --filter, not a typo of its first name', async () => {
    // Nx's `--projects=app,lib` habit: the hint said "Did you mean app?" and dropped lib.
    const { value } = await quiet(() => resolveFilters(root, ['app,lib']))
    expect(value).toEqual({
      error:
        'no projects matched filter(s): "app,lib". A filter is one pattern: --filter app --filter lib',
    })
    // Beside a filter that matched, the same refusal.
    const beside = await quiet(() => resolveFilters(root, ['app', 'app,lib']))
    expect(beside.value).toEqual({
      error:
        'no projects matched filter(s): "app,lib". A filter is one pattern: --filter app --filter lib',
    })
  })

  it('a braced directory list is named as one braced directory per --filter (vercel/turborepo#6955)', async () => {
    // Turbo crashed on `--filter={cli,docs}`. vx refused it, but the hint
    // split the braces apart: `--filter {packages/app --filter packages/lib}`,
    // two filters that each name nothing.
    const { value } = await quiet(() => resolveFilters(root, ['{packages/app,packages/lib}']))
    expect(value).toEqual({
      error:
        'no projects matched filter(s): "{packages/app,packages/lib}". A filter is one pattern: --filter \'{packages/app}\' --filter \'{packages/lib}\'',
    })
    // Braced project names: `--filter {app}` is the directory app, refused again.
    const named = await quiet(() => resolveFilters(root, ['{app,packages/lib}']))
    expect(named.value).toEqual({
      error:
        'no projects matched filter(s): "{app,packages/lib}". A filter is one pattern: --filter app --filter \'{packages/lib}\'',
    })
    // The operators wrap the list: they were dropped, `{app,lib}...` hinted only the project list.
    const hint = async (f: string) =>
      ((await quiet(() => resolveFilters(root, [f]))).value as { error: string }).error.split(
        '". ',
      )[1]
    expect([
      await hint('{app,packages/lib}...'),
      await hint('!app,lib'),
      await hint('...^{app,lib}'),
    ]).toEqual([
      "A filter is one pattern: --filter app... --filter '{packages/lib}...'",
      "A filter is one pattern: --filter '!app' --filter '!lib'",
      "A filter is one pattern: --filter '...^app' --filter '...^lib'",
    ])
    // A comma inside a glob's own braces is no list: `./packages/{app,nope}` is one pattern.
    const glob = await quiet(() => resolveFilters(root, ['./packages/{nope,none}']))
    expect(glob.value).toEqual({
      error: 'no projects matched filter(s): "./packages/{nope,none}". Projects: app, lib',
    })
    // A malformed glob class is a filter that matched nothing, not a crash.
    const bad = await quiet(() => resolveFilters(root, ['{packages/a[}']))
    expect(bad.value).toEqual({
      error: 'no projects matched filter(s): "{packages/a[}". Projects: app, lib',
    })
  })

  it("the hint reads a pattern's name through its graph operators", async () => {
    const { value } = await quiet(() => resolveFilters(root, ['apq...']))
    expect(value).toEqual({
      error: 'no projects matched filter(s): "apq...". Did you mean app...?',
    })
  })

  it('a task id given as a filter is hinted as its project', async () => {
    const { value } = await quiet(() => resolveFilters(root, ['app#build...']))
    expect(value).toEqual({
      error:
        'no projects matched filter(s): "app#build...". A filter names projects; did you mean app...?',
    })
  })

  it('the hint reads a negated walk through its operators', async () => {
    // The strip's `^...` anchored to the string's start, so after `!` went
    // `...apq` kept its dots and `!...apq` listed the projects instead.
    const plain = await quiet(() => resolveFilters(root, ['lib', '!apq']))
    const walked = await quiet(() => resolveFilters(root, ['lib', '!...apq']))
    expect([plain.value, walked.value]).toEqual([
      { error: 'no projects matched filter(s): "!apq". Did you mean !app?' },
      { error: 'no projects matched filter(s): "!...apq". Did you mean !...app?' },
    ])
  })

  it('a diff that matched nothing beside a name that matched is not called a typo', async () => {
    const { value, stderr } = await quiet(() => resolveFilters(root, ['app', '[HEAD]']))
    expect({ value: { ...value, staged: undefined, discovered: undefined }, stderr }).toEqual({
      value: { names: ['app'], byDiff: true, staged: undefined, discovered: undefined },
      stderr: '',
    })
    // CONTROL: a name that matched nothing beside one that did refuses the
    // run (M, 2026-11-22): running only app hid the typo.
    const typo = await quiet(() => resolveFilters(root, ['app', 'nosuch']))
    expect(typo.value).toEqual({
      error: 'no projects matched filter(s): "nosuch". Projects: app, lib',
    })
    const near = await quiet(() => resolveFilters(root, ['app', 'apq']))
    expect(near.value).toEqual({
      error: 'no projects matched filter(s): "apq". Did you mean app?',
    })
  })

  it('vx watch refuses a filter that matched nothing beside one that matched', async () => {
    const parsed = parseRunArgs(['build', '--filter', 'app', '--filter', 'apq'], 'watch')
    const { value } = await quiet(() => resolveRunOptions(parsed, root, ['build'], 'watch'))
    expect(value).toMatchObject({
      error: 'no projects matched filter(s): "apq". Did you mean app?',
    })
  })

  it('a `tag:` filter in a workspace with no tags says so, not a project name', async () => {
    const { value } = await quiet(() => resolveFilters(root, ['tag:app']))
    expect(value).toEqual({
      error: 'no projects matched filter(s): "tag:app". No project declares tags',
    })
  })

  it('only an INCLUDED diff makes the selection diff-chosen', async () => {
    const { value } = await quiet(() => resolveFilters(root, ['app', '![HEAD]']))
    expect((value as { byDiff: boolean }).byDiff).toBe(false)
  })
})

describe('an exclusion that matches nothing', () => {
  let ws = ''
  beforeAll(async () => {
    ws = realpathSync(await makeWorkspace({ prefix: 'vx-select-neg-' }))
    for (const name of ['@m/slow-tests', '@m/app'])
      await addProject(ws, name, {
        config: `export default { tasks: { test: { exec: { command: 'true' } } } }\n`,
      })
    await lock(ws)
  })
  afterAll(async () => {
    await rm(ws, { recursive: true, force: true })
  })

  it('refuses, naming the one project the name opens', async () => {
    // `--filter '!@m/slow'` for `@m/slow-tests` excluded nothing, and the
    // hint listed every project: six edits is past the typo budget.
    const { value } = await quiet(() => resolveFilters(ws, ['!@m/slow']))
    expect(value).toEqual({
      error: 'no projects matched filter(s): "!@m/slow". Did you mean !@m/slow-tests?',
    })
    // CONTROL: a name two projects open is no single guess.
    const both = await quiet(() => resolveFilters(ws, ['!@m/']))
    expect(both.value).toEqual({
      error: 'no projects matched filter(s): "!@m/". Projects: @m/app, @m/slow-tests',
    })
  })
})

describe('taskEdgesFrom', () => {
  it('a project is no dependency of itself, and a negated spec is no edge', () => {
    // A self edge put `app` among its own dependencies (`app^...` selected
    // app); a `!lib#build` exclusion drew the very edge it removes.
    const entry = (name: string, config: ProjectConfig): [string, ProjectEntry] => [
      name,
      { name, config } as unknown as ProjectEntry,
    ]
    const staged = new Map([
      entry('app', {
        tasks: {
          lint: { dependsOn: ['app#build', '!lib#build'], exec: { command: 'true' } },
          build: { exec: { command: 'true' } },
        },
      }),
    ])
    expect(taskEdgesFrom(staged)).toEqual(new Map())
    // CONTROL: a plain cross-project spec is an edge.
    staged.get('app')!.config.tasks!['lint']!.dependsOn = ['lib#build']
    expect(taskEdgesFrom(staged)).toEqual(new Map([['app', ['lib']]]))
  })
})

describe('workspaceGlobOwners', () => {
  it('when the staged load fails, each locked config is still read', async () => {
    // One failing project anywhere failed the staged load, and the owners of
    // a changed root file came back empty: `--affected` then skipped a task
    // whose declared input had changed.
    const owners = await workspaceGlobOwners(root, metas, ['tsconfig.base.json'], {}, () =>
      Promise.reject(new Error('a config elsewhere does not load')),
    )
    expect(owners).toEqual(['app'])
  })
})

describe('resolveFilters — a scoped name typed without its scope (E-32)', () => {
  let scoped = ''
  beforeAll(async () => {
    scoped = realpathSync(await makeWorkspace({ prefix: 'vx-select-scoped-' }))
    for (const name of ['@acme/web', '@acme/dup', '@other/dup']) await addProject(scoped, name)
    await lock(scoped)
    const git = gitIn(scoped)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
  })
  afterAll(async () => {
    await rm(scoped, { recursive: true, force: true })
  })

  // The name after the scope selects its one project, as pnpm reads it
  // (G-129, which replaced E-32's hint for the exact name).
  it('selects the one project whose name after the scope it is, and hints a typo of one', async () => {
    const web = (await quiet(() => resolveFilters(scoped, ['web']))).value
    expect('names' in web ? web.names : web).toEqual(['@acme/web'])
    const errors = []
    for (const f of ['wbe', 'dup']) {
      errors.push((await quiet(() => resolveFilters(scoped, [f]))).value)
    }
    expect(errors).toEqual([
      { error: 'no projects matched filter(s): "wbe". Did you mean @acme/web?' },
      // Two scopes share the name: no single answer, so the projects (M-56).
      { error: 'no projects matched filter(s): "dup". Projects: @acme/dup, @acme/web, @other/dup' },
    ])
  })
})

describe('resolveFilters — `<name>...[ref]` over a task edge', () => {
  let ws = ''
  beforeAll(async () => {
    ws = realpathSync(await makeWorkspace({ prefix: 'vx-select-via-' }))
    await addProject(ws, 'lib', {
      config: `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
      files: { 'src/a.ts': '1\n' },
    })
    // e2e names lib only in a `dependsOn`, never in its package.json.
    await addProject(ws, 'e2e', {
      config: `export default { tasks: { test: { dependsOn: ['lib#build'], exec: { command: 'true' } } } }\n`,
    })
    await lock(ws)
    const git = gitIn(ws)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    await Bun.write(path.join(ws, 'packages', 'lib', 'src', 'a.ts'), '2\n')
    git('commit', '-qam', 'lib')
  })
  afterAll(async () => {
    await rm(ws, { recursive: true, force: true })
  })

  it('selects a project that depends on the changed one through a cross-project dependsOn', async () => {
    // `e2e...[HEAD~1]` walks dependents without a walk flag, so the task
    // edges were never loaded and e2e did not depend on lib.
    const { value } = await quiet(() => resolveFilters(ws, ['e2e...[HEAD~1]']))
    expect('names' in value ? value.names : value).toEqual(['e2e'])
    // CONTROL: the dependents walk loads the task edges and reaches e2e.
    const dents = (await quiet(() => resolveFilters(ws, ['...[HEAD~1]']))).value
    expect('names' in dents ? dents.names : dents).toEqual(['e2e', 'lib'])
  })
})
