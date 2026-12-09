// Which tasks a `vx run` invocation actually selects.
//
// Two failure modes pinned here, both of the "exits 0 having silently
// not done what you asked" class:
//   1. a requested name that matches no project is dropped whenever
//      ANOTHER requested name resolves (`vx run build typo`);
//   2. an explicitly anchored `pkg#task` is cancelled when a
//      co-requested BARE task's filter selects nothing.

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import type { Logger } from '../src/report/index.js'
import { lock, planRun, run } from './helpers/orchestrator.js'
import { resolveRunOptions, parseRunArgs } from '../src/cli/run.js'
import { git, gitInit } from './helpers/workspace.js'

const TIMEOUT = 30_000
let root: string

function silent(): Logger & { lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    status(m: string) {
      lines.push(m)
    },
    taskStdout() {},
    taskStderr() {},
    taskComplete() {},
  }
}

async function addProject(name: string, tasks: string[]): Promise<void> {
  const dir = path.join(root, 'packages', name)
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
  await writeFile(path.join(dir, 'src', 'in.txt'), 'v1')
  const body = tasks
    .map(
      (t) => `${t}: {
        exec: { command: 'echo ${t} > ${t}.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['${t}.txt'] }, cache: true,
      }`,
    )
    .join(',\n')
  await writeFile(path.join(dir, 'vx.config.mjs'), `export default { tasks: { ${body} } }`)
}

describe('task selection', () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-select-'))
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
    await writeLocalWorkspace(root)
    await mkdir(path.join(root, 'packages'), { recursive: true })
    gitInit(root)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'a bogus BARE task fails the run even when another task resolves',
    async () => {
      await addProject('a', ['build'])
      const log = silent()
      const r = await run({ cwd: root, tasks: ['build', 'totallybogus'], log })
      expect(r.ok).toBe(false)
      expect(r.outcomes).toEqual([])
      expect(r.refused).toContain('no projects declare task(s): totallybogus.')
      expect(r.refused).not.toContain('Did you mean') // nothing within two edits
    },
    TIMEOUT,
  )

  it(
    'a near-miss names the declared task it is closest to',
    async () => {
      await addProject('a', ['build'])
      const log = silent()
      const r = await run({ cwd: root, tasks: ['buidl'], log })
      expect(r.ok).toBe(false)
      expect(r.refused).toContain('no projects declare task(s): buidl. Did you mean build?')
      // a workspace that HAS configs is a typo, not a first run
      expect(r.refused).not.toContain('vx init')
    },
    TIMEOUT,
  )

  it(
    "a project's name where a task goes names its tasks, not a near task",
    async () => {
      await addProject('lib', ['build', 'test'])
      await addProject('t', ['big'])
      const r = await run({ cwd: root, tasks: ['lib'], log: silent() })
      expect(r.ok).toBe(false)
      // It listed every task and said to run `vx lock`.
      expect(r.refused).toBe(
        'no projects declare task(s): lib. lib is a project: name one of its tasks, as lib#build, lib#test.',
      )
    },
    TIMEOUT,
  )

  it(
    'a qualified near-miss is hinted as a runnable spec, on either half — once',
    async () => {
      await addProject('app', ['build'])
      const log = silent()
      // Two typos of the same spec hint it ONCE; the old hint repeated it.
      const r = await run({ cwd: root, tasks: ['ap#build', 'app#buidl'], log })
      expect(r.refused).toContain(
        'no projects declare task(s): ap#build, app#buidl. Did you mean app#build?',
      )
    },
    TIMEOUT,
  )

  // `vx run typecheck` at a root whose members declare it said no project
  // did. A scoped run names the projects outside it and `--all`; a name
  // declared nowhere keeps the plain message (CONTROL). The hint said
  // "pass --filter" to a run that was given one (`--filter api`). A task
  // just added to the selected project's config is not locked yet, so the
  // lock line follows too.
  it(
    'a task only projects outside the selection declare says so, and names --all',
    async () => {
      await addProject('a', ['build'])
      await addProject('b', ['typecheck'])
      const hint =
        'no projects declare task(s): typecheck. Only projects outside the selection declare typecheck — pass --all, or a --filter that includes them. A run reads the lock: after editing a vx.config, run `vx lock`.'
      const log = silent()
      const r = await run({ cwd: root, projects: ['a'], tasks: ['typecheck'], log })
      expect(r.ok).toBe(false)
      expect(r.refused).toBe(hint)
      const plan = await planRun({
        cwd: root,
        projects: ['a'],
        tasks: ['typecheck'],
        log: silent(),
      })
      expect(plan.unresolvedHint).toBe(hint.slice(hint.indexOf(' Only')))
      // A member with no vx config is a scope with nothing to ask.
      await mkdir(path.join(root, 'packages', 'bare'), { recursive: true })
      await writeFile(path.join(root, 'packages', 'bare', 'package.json'), '{"name":"bare"}')
      const bare = await run({ cwd: root, projects: ['bare'], tasks: ['typecheck'], log: silent() })
      expect(bare.refused).toBe(hint)
      const none = await run({ cwd: root, projects: ['a'], tasks: ['nosuch'], log: silent() })
      expect(none.refused).toContain('no projects declare task(s): nosuch.')
      expect(none.refused).not.toContain('outside the selection')
    },
    TIMEOUT,
  )

  // `vx run typechek` from a project without it said "Tasks: build":
  // the hint was drawn from the selection only.
  it(
    'a near-miss of a task only projects outside the selection declare names it there',
    async () => {
      await addProject('a', ['build'])
      await addProject('b', ['typecheck'])
      await addProject('c', ['typecheck'])
      const one = await run({ cwd: root, projects: ['a'], tasks: ['typechek'], log: silent() })
      expect(one.refused).toBe(
        'no projects declare task(s): typechek. Did you mean typecheck? Only projects outside the selection declare typecheck — pass --all, or a --filter that includes them.',
      )
      const filtered = await run({
        cwd: root,
        projects: ['a'],
        handoff: { selectedByFilter: true },
        tasks: ['typechek'],
        log: silent(),
      })
      expect(filtered.refused).toContain(
        'Only projects outside the selection declare typecheck — widen --filter to include them, or drop it.',
      )
      // CONTROL: a near-miss the selection declares keeps the plain hint.
      const own = await run({ cwd: root, projects: ['b'], tasks: ['typechek'], log: silent() })
      expect(own.refused).toBe('no projects declare task(s): typechek. Did you mean typecheck?')
    },
    TIMEOUT,
  )

  it(
    'a bogus ANCHORED task fails the run even when another task resolves',
    async () => {
      await addProject('a', ['build'])
      const log = silent()
      const r = await run({ cwd: root, tasks: ['build', 'a#totallybogus'], log })
      expect(r.ok).toBe(false)
      expect(r.refused).toContain('no projects declare task(s): a#totallybogus.')
    },
    TIMEOUT,
  )

  it(
    'an anchored task naming an unknown PROJECT fails the run',
    async () => {
      await addProject('a', ['build'])
      const log = silent()
      const r = await run({ cwd: root, tasks: ['build', 'nosuchpkg#build'], log })
      expect(r.ok).toBe(false)
      expect(r.refused).toContain('no projects declare task(s): nosuchpkg#build.')
    },
    TIMEOUT,
  )

  it(
    'a name past any near miss says what exists instead (M-56)',
    async () => {
      await addProject('a', ['build', 'test'])
      await addProject('b', ['build'])
      const said = async (task: string): Promise<string | undefined> => {
        return (await run({ cwd: root, tasks: [task], log: silent() })).refused
      }
      expect([
        await said('deploy'),
        await said('zzz#build'),
        await said('a#deploy'),
        // A near project name with a wrong task said nothing past the name.
        await said('aa#deploy'),
        await said('aa#tset'),
        // CONTROL: a near miss still gets the one name, not the list.
        await said('biuld'),
        // A project's directory where its name goes: `packages/a` is `a`.
        await said('packages/a#build'),
        await said('packages/a/#tset'),
      ]).toEqual([
        'no projects declare task(s): deploy. Tasks: build, test. A run reads the lock: after editing a vx.config, run `vx lock`.',
        'no projects declare task(s): zzz#build. No project is named zzz; projects: a, b. A run reads the lock: after editing a vx.config, run `vx lock`.',
        "no projects declare task(s): a#deploy. a's tasks: build, test. A run reads the lock: after editing a vx.config, run `vx lock`.",
        "no projects declare task(s): aa#deploy. No project is named aa; a's tasks: build, test. A run reads the lock: after editing a vx.config, run `vx lock`.",
        'no projects declare task(s): aa#tset. Did you mean a#test?',
        'no projects declare task(s): biuld. Did you mean build?',
        'no projects declare task(s): packages/a#build. Did you mean a#build?',
        'no projects declare task(s): packages/a/#tset. Did you mean a#test?',
      ])
    },
    TIMEOUT,
  )

  // `café#build` typed in NFC beside a project named in NFD said
  // "No project is named café; projects: café": two edits apart, no hint.
  it(
    'a name that differs only in Unicode form says so',
    async () => {
      const nfd = 'café'
      await addProject(nfd, ['build'])
      const r = await run({ cwd: root, tasks: ['café#build'], log: silent() })
      expect(r.refused).toBe(
        `no projects declare task(s): café#build. café is not the project ${nfd}, though they look the same: the two are written in different Unicode forms (NFC and NFD). Set \`name\` in its vx.config to the form you type. A run reads the lock: after editing a vx.config, run \`vx lock\`.`,
      )
    },
    TIMEOUT,
  )

  // The same for a task: `uni#café` beside a task named in NFD listed
  // "uni's tasks: café", no hint.
  it(
    'a task name that differs only in Unicode form says so',
    async () => {
      const nfd = 'cafe\u0301'
      await addProject('uni', [nfd])
      const said = async (spec: string) =>
        (await run({ cwd: root, tasks: [spec], log: silent() })).refused
      expect([await said('uni#caf\u00e9'), await said('caf\u00e9')]).toEqual([
        `no projects declare task(s): uni#caf\u00e9. caf\u00e9 is not uni's task ${nfd}, though they look the same: the two are written in different Unicode forms (NFC and NFD). A run reads the lock: after editing a vx.config, run \`vx lock\`.`,
        `no projects declare task(s): caf\u00e9. caf\u00e9 is not the task ${nfd}, though they look the same: the two are written in different Unicode forms (NFC and NFD). A run reads the lock: after editing a vx.config, run \`vx lock\`.`,
      ])
    },
    TIMEOUT,
  )

  it(
    "a project's directory typed for its name hints the project, not a near name",
    async () => {
      // `packages/a#build` hinted `packages/b`'s neighbour by edit distance
      // (`b#build`): following it ran another project.
      await addProject('b', ['build'])
      await addProject('a', ['build'])
      await writeFile(
        path.join(root, 'packages', 'a', 'vx.config.mjs'),
        `export default { name: 'alpha', tasks: { build: { exec: { command: 'echo a' } } } }`,
      )
      const r = await run({ cwd: root, tasks: ['packages/a#build'], log: silent() })
      expect(r.refused).toContain(
        'no projects declare task(s): packages/a#build. Did you mean alpha#build?',
      )
      // CONTROL: a name that is no directory keeps the near-name hint.
      const near = await run({ cwd: root, tasks: ['bb#build'], log: silent() })
      expect(near.refused).toContain('Did you mean b#build?')
    },
    TIMEOUT,
  )

  it(
    'a bare task declared by only SOME projects stays green (sparse tasks are normal)',
    async () => {
      await addProject('a', ['build', 'lint'])
      await addProject('b', ['build'])
      const r = await run({ cwd: root, tasks: ['build', 'lint'], log: silent() })
      expect(r.ok).toBe(true)
      expect(r.outcomes.map((o) => o.node.id).sort()).toEqual(['a#build', 'a#lint', 'b#build'])
    },
    TIMEOUT,
  )

  it(
    'every requested name resolving runs them all',
    async () => {
      await addProject('a', ['build', 'test'])
      const r = await run({ cwd: root, tasks: ['build', 'test'], log: silent() })
      expect(r.ok).toBe(true)
      expect(r.outcomes.map((o) => o.node.id).sort()).toEqual(['a#build', 'a#test'])
    },
    TIMEOUT,
  )

  it(
    'an EMPTY project scope never reports a bare task as unresolved',
    async () => {
      // The "nothing changed" selection outcome: the scope is empty, so
      // no bare name can resolve. That is not a typo, and the CLI's
      // selection layer (not this guard) owns the message.
      await addProject('a', ['build'])
      const log = silent()
      const r = await run({ cwd: root, tasks: ['build'], projects: [], log })
      expect(r.ok).toBe(false)
      // The generic empty-graph message, NOT a per-name accusation.
      expect(r.refused).toContain('no projects declare task(s): build.')
    },
    TIMEOUT,
  )

  it(
    'an anchored task still runs when a co-requested bare task selects nothing',
    async () => {
      await addProject('a', ['build'])
      // An `--affected` selection reads the configs from the lock, as the run does.
      await lock(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'init')

      // `--affected=HEAD` selects nothing (clean tree at HEAD). The bare
      // `build` has no scope left — but `a#build` was named explicitly.
      const parsed = parseRunArgs(['a#build', 'build', '--affected=HEAD', '--force'])
      expect(parsed.error).toBeUndefined()
      const resolved = await resolveRunOptions(parsed, root, parsed.tasks)
      expect('nothingSelected' in resolved).toBe(false)
      expect('error' in resolved).toBe(false)
      if ('error' in resolved || 'nothingSelected' in resolved) throw new Error('unreachable')

      const r = await run({ ...resolved, log: silent() })
      expect(r.ok).toBe(true)
      expect(r.outcomes.map((o) => o.node.id)).toEqual(['a#build'])
    },
    TIMEOUT,
  )

  it.each([[['--filter', 'typo']], [['--filter', '[badref]']], [['--affected=badref']]])(
    'only pkg#task args still refuse %p as a bare task beside them does (X-39)',
    async (flags) => {
      await addProject('a', ['build'])
      await lock(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'init')
      const resolve = async (args: string[]) => {
        const parsed = parseRunArgs(args)
        expect(parsed.error).toBeUndefined()
        return await resolveRunOptions(parsed, root, parsed.tasks)
      }
      const mixed = await resolve(['build', 'a#build', ...flags])
      if (!('error' in mixed)) throw new Error(`the mixed run was not refused`)
      expect(await resolve(['a#build', ...flags])).toEqual(mixed)
      // CONTROL: a filter that resolves is checked and its scope dropped.
      const ok = await resolve(['a#build', '--filter', 'a'])
      if ('error' in ok || 'nothingSelected' in ok) throw new Error('unreachable')
      expect(ok.projects).toBeUndefined()
    },
    TIMEOUT,
  )

  // Turbo cross-products `web#lint build --filter docs` into web#build too;
  // vx gives the bare name the filter's scope only (docs/comparison.md's
  // flag map). The anchor's project is loaded, so it is in the graph's
  // reach — only the candidate scope keeps `build` out of it.
  it(
    'build --filter docs app#lint plans docs#build and app#lint, never app#build',
    async () => {
      await addProject('app', ['build', 'lint'])
      await addProject('docs', ['build', 'lint'])
      await lock(root)
      const parsed = parseRunArgs(['build', 'app#lint', '--filter', 'docs'])
      expect(parsed.error).toBeUndefined()
      const resolved = await resolveRunOptions(parsed, root, parsed.tasks)
      if ('error' in resolved || 'nothingSelected' in resolved) throw new Error('unreachable')

      const plan = await planRun({ ...resolved, log: silent() })
      expect(plan.tasks.map((t) => t.node.id).sort()).toEqual(['app#lint', 'docs#build'])
    },
    TIMEOUT,
  )

  // turborepo#9589, #11147: a project that does not declare the requested
  // task still had the task's dependencies planned in it.
  it(
    'a project without the requested task contributes none of its dependencies',
    async () => {
      for (const [name, tasks] of [
        [
          'web',
          `build: { exec: { command: 'true' } }, verify: { exec: { command: 'true' }, dependsOn: ['build'] }`,
        ],
        ['docs', `build: { exec: { command: 'true' } }`],
      ]) {
        const dir = path.join(root, 'packages', name!)
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
        await writeFile(path.join(dir, 'vx.config.mjs'), `export default { tasks: { ${tasks} } }`)
      }
      // A run reads only the lock.
      await lock(root)
      const parsed = parseRunArgs(['verify', '--all'])
      const resolved = await resolveRunOptions(parsed, root, parsed.tasks)
      if ('error' in resolved || 'nothingSelected' in resolved) throw new Error('unreachable')
      const plan = await planRun({ ...resolved, log: silent() })
      expect(plan.tasks.map((t) => t.node.id).sort()).toEqual(['web#build', 'web#verify'])
    },
    TIMEOUT,
  )

  // turborepo#9619: a root task named beside a negated filter was dropped.
  // vx has no `//#` spelling: the root is a project when the workspace lists it.
  it(
    'the workspace root listed as a project keeps its task under a negated filter',
    async () => {
      await writeFile(
        path.join(root, 'pnpm-workspace.yaml'),
        'packages:\n  - "."\n  - "packages/*"\n',
      )
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { root: { exec: { command: 'true' } } } }`,
      )
      await addProject('a', ['build'])
      await addProject('b', ['build'])
      await lock(root)
      const parsed = parseRunArgs(['build', 'root', '--filter', '!b'])
      expect(parsed.error).toBeUndefined()
      const resolved = await resolveRunOptions(parsed, root, parsed.tasks)
      if ('error' in resolved || 'nothingSelected' in resolved) throw new Error('unreachable')
      const plan = await planRun({ ...resolved, log: silent() })
      expect(plan.tasks.map((t) => t.node.id).sort()).toEqual(['a#build', 'r#root'])
    },
    TIMEOUT,
  )

  it(
    'a bare-only invocation whose filter selects nothing still exits clean',
    async () => {
      await addProject('a', ['build'])
      await lock(root)
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'init')

      const parsed = parseRunArgs(['build', '--affected=HEAD'])
      const resolved = await resolveRunOptions(parsed, root, parsed.tasks)
      expect('nothingSelected' in resolved).toBe(true)
    },
    TIMEOUT,
  )
})
