// A workspace-root task (D-39): a `vx.config` at a root the package globs
// do not list makes the root package a project. Before, the file was
// ignored: `a#test` depending on `fixture-root#build` refused with "no such
// project", and every adoption path dropped the root tasks it met.
// Design: docs/design/root-project-2026-09-28.md.
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { loadResolvedProjects } from '../src/orchestrator/index.js'
import { lock, run } from './helpers/orchestrator.js'
import { affectedProjects } from '../src/workspace/index.js'
import { discoverCliProjects } from '../src/cli/workspace-config.js'
import { silentLogger, type Fixture } from './helpers/orchestrator-fixture.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const ROOT_CONFIG = `export default {
  tasks: {
    build: {
      exec: { command: 'mkdir -p out && cat tools/gen.txt > out/gen.txt' },
      inputs: { files: ['**/*', '!out/**'] }, outputs: { files: ['out/**'] }, cache: true,
    },
  },
}
`

describe('a root vx.config makes the root a project (D-39)', () => {
  let fixture: Fixture
  beforeEach(async () => {
    const root = await makeWorkspace({ prefix: 'vx-rootproj-' })
    fixture = { root, log: [], err: [] }
    await mkdir(path.join(root, 'tools'), { recursive: true })
    await writeFile(path.join(root, 'tools', 'gen.txt'), 'one\n')
    await addProject(root, 'a', {
      config: `export default { tasks: { test: { dependsOn: ['fixture-root#build'], exec: { command: 'cat ../../out/gen.txt' } } } }\n`,
      files: { 'src/index.js': 'export const a = 1\n' },
    })
  })
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true })
  })

  // As a lockfile plugin names it: by its package.json (the fixture's `packages()`).
  const names = async (): Promise<string[]> => {
    await lock(fixture.root)
    return (await discoverCliProjects(fixture.root)).map((p) => p.name)
  }

  it('is a project with the config, and is not without it', async () => {
    // Without it, `vx lock` refuses a's edge to the root.
    await expect(names()).rejects.toThrow(
      'tasks.test.dependsOn names fixture-root#build, but no project is named fixture-root',
    )
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    expect(await names()).toEqual(['a', 'fixture-root'])
  })

  it('runs before a member that depends on it', async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    const r = await run({ cwd: fixture.root, tasks: ['a#test'], log: silentLogger(fixture) })
    expect(r.ok).toBe(true)
    expect(r.outcomes.map((o) => o.node.id).sort()).toEqual(['a#test', 'fixture-root#build'])
  })

  // `vx show //#build` and `vx why //#build` read `//` as a project name, as
  // `vx run` did before E-100; `vx last --log` and `--stats` still did.
  it("show, why and last take //#task as the root project's task", async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    const r = await run({
      cwd: fixture.root,
      tasks: ['fixture-root#build'],
      log: silentLogger(fixture),
    })
    expect(r.ok).toBe(true)
    const bin = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
    const said = (...verb: string[]) => {
      const p = Bun.spawnSync({
        cmd: [process.execPath, bin, ...verb, '//#build', '--format', 'json'],
        cwd: path.join(fixture.root, 'packages', 'a'),
        env: { ...process.env, NO_COLOR: '1' },
      })
      return [verb.join(' '), p.exitCode, p.stdout.toString().includes('fixture-root')]
    }
    expect([said('show'), said('why'), said('last', '--log'), said('last', '--stats')]).toEqual([
      ['show', 0, true],
      ['why', 0, true],
      ['last --log', 0, true],
      ['last --stats', 0, true],
    ])
  })

  // Turbo spells the root package `//`: `dependsOn: ['//#build']` refused
  // "no such project or task" though the root is one. A scoped run (`a#test`)
  // must pull the root in too. CONTROL: with no root project, the refusal
  // says the root is no project rather than "no such project".
  it("takes Turbo's //#task as the root project's task", async () => {
    await writeFile(
      path.join(fixture.root, 'packages', 'a', 'vx.config.mjs'),
      `export default { tasks: { test: { dependsOn: ['//#build'], exec: { command: 'cat ../../out/gen.txt' } } } }\n`,
    )
    const refused = await run({ cwd: fixture.root, tasks: ['a#test'], log: silentLogger(fixture) })
      .then(() => '')
      .catch((e: Error) => e.message)
    expect(refused).toContain(
      "dependsOn names //#build, the workspace root's task, but the root declares no such task",
    )
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    const r = await run({ cwd: fixture.root, tasks: ['a#test'], log: silentLogger(fixture) })
    expect(r.ok).toBe(true)
    expect(r.outcomes.map((o) => o.node.id).sort()).toEqual(['a#test', 'fixture-root#build'])
    // The same spelling in `inputs.tasks`, a negated one included.
    await writeFile(
      path.join(fixture.root, 'packages', 'a', 'vx.config.mjs'),
      `export default { tasks: { test: { dependsOn: ['//#build'], exec: { command: 'true' }, inputs: { files: [], tasks: ['//#build', '!//#lint'] }, outputs: { files: [] }, cache: true } } }\n`,
    )
    await lock(fixture.root)
    const a = (await loadResolvedProjects(fixture.root)).get('a')!
    expect(a.config.tasks!['test']!.inputs!.tasks).toEqual([
      'fixture-root#build',
      '!fixture-root#lint',
    ])
  })

  // `//` is two edits from any two-letter name, so with no root project the
  // refusal hinted a member's task (X-13): say what `//` is instead.
  it('//#task says the root is no project only when it is none, never hinting a member', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-rootslash-'))
    try {
      await mkdir(path.join(root, 'packages', 'ui'), { recursive: true })
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
      )
      await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
      await writeFile(path.join(root, 'packages', 'ui', 'package.json'), '{"name":"ui"}')
      await writeFile(
        path.join(root, 'packages', 'ui', 'vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
      )
      const bin = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
      const said = (...args: string[]) => {
        const p = Bun.spawnSync({
          cmd: [process.execPath, bin, 'run', ...args],
          cwd: root,
          env: { ...process.env, NO_COLOR: '1' },
        })
        const err = p.stderr.toString()
        return [
          p.exitCode,
          err.includes('`//` is the workspace root, which is no project here'),
          err.includes('Did you mean'),
        ]
      }
      expect([said('//#build'), said('build', '--filter', '//')]).toEqual([
        [1, true, false],
        [1, true, false],
      ])
      const glob = Bun.spawnSync({
        cmd: [process.execPath, bin, 'run', '*#build'],
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      expect([glob.exitCode, glob.stderr.toString().includes('Did you mean')]).toEqual([1, false])
      expect(glob.stderr.toString()).toContain(
        "`*#build` names one project, not a pattern: run `build` with --filter '*' instead",
      )
      // A root project: `//#biuld` said the root is no project, though it is one.
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
      )
      const typo = Bun.spawnSync({
        cmd: [process.execPath, bin, 'run', '//#biuld'],
        cwd: root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      expect([typo.exitCode, typo.stderr.toString()]).toEqual([
        1,
        '✗ vx run  no projects declare task(s): //#biuld\n\n  fix  //#build\n',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // vercel/turborepo#3503: the root package holds every directory, so a
  // bare task run from inside a member inferred the root as its package.
  it('a bare task from inside a member runs the member, not the root that holds it', async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    await writeFile(
      path.join(fixture.root, 'packages', 'a', 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
    )
    const planned = (cwd: string): string[] => {
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          path.join(import.meta.dir, 'helpers', 'vx-locked.ts'),
          'run',
          'build',
          '--dry',
          '--format',
          'json',
        ],
        cwd,
        env: { ...process.env, NO_COLOR: '1', CI: '' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return (JSON.parse(p.stdout.toString()) as { tasks: { id: string }[] }).tasks.map((t) => t.id)
    }
    await mkdir(path.join(fixture.root, 'packages', 'a', 'src', 'deep'), { recursive: true })
    expect(planned(path.join(fixture.root, 'packages', 'a', 'src', 'deep'))).toEqual(['a#build'])
    // CONTROL: from a directory no member holds, the root project is the one.
    expect(planned(path.join(fixture.root, 'tools'))).toEqual(['fixture-root#build'])
  })

  // `turbo run //#build` runs the root's task from any package; vx read
  // `//` as a project name and said no project declares it.
  it("runs //#task as the root project's task, from the root or a member", async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    for (const cwd of [fixture.root, path.join(fixture.root, 'packages', 'a')]) {
      const r = await run({ cwd, tasks: ['//#build'], log: silentLogger(fixture) })
      expect([cwd, r.ok, r.outcomes.map((o) => o.node.id)]).toEqual([
        cwd,
        true,
        ['fixture-root#build'],
      ])
    }
  })

  it('an exclude-only filter keeps the root project, as it keeps every member (vercel/turborepo#12212)', async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    for (const name of ['b', 'c'])
      await addProject(fixture.root, name, {
        config: `export default { tasks: { build: { exec: { command: 'true' } } } }\n`,
      })
    const bin = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
    const planned = (...args: string[]): unknown => {
      const p = Bun.spawnSync({
        cmd: [process.execPath, bin, 'run', 'build', ...args, '--dry', '--format', 'json'],
        cwd: fixture.root,
        env: { ...process.env, NO_COLOR: '1' },
      })
      if (p.exitCode !== 0) return p.stderr.toString()
      return (JSON.parse(p.stdout.toString()) as { tasks: { id: string }[] }).tasks
        .map((t) => t.id)
        .sort()
    }
    expect([planned('--filter=!c'), planned('--filter=!./packages/c')]).toEqual([
      ['b#build', 'fixture-root#build'],
      ['b#build', 'fixture-root#build'],
    ])
  })

  it("keys on the files no member owns: a member's edit leaves it, a root file's moves it", async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    const key = async (): Promise<string> => {
      const r = await run({
        cwd: fixture.root,
        tasks: ['fixture-root#build'],
        log: silentLogger(fixture),
      })
      expect(r.ok).toBe(true)
      return r.outcomes.find((o) => o.node.id === 'fixture-root#build')!.hash!
    }
    const base = await key()
    await appendFile(path.join(fixture.root, 'packages', 'a', 'src', 'index.js'), '// edit\n')
    expect(await key()).toBe(base)
    await writeFile(path.join(fixture.root, 'tools', 'gen.txt'), 'two\n')
    expect(await key()).not.toBe(base)
  })

  it('--affected gives a file no member owns to the root, and a member file to the member', async () => {
    await writeFile(path.join(fixture.root, 'vx.config.mjs'), ROOT_CONFIG)
    // Committed with the lock, as `vx lock` leaves it to be.
    await lock(fixture.root)
    const git = gitIn(fixture.root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const affected = async (): Promise<string[]> => {
      const projects = await discoverCliProjects(fixture.root)
      return [
        ...(await affectedProjects({ workspaceRoot: fixture.root, since: 'HEAD', projects })),
      ].sort()
    }
    await writeFile(path.join(fixture.root, 'tools', 'gen.txt'), 'two\n')
    expect(await affected()).toEqual(['fixture-root'])
    git('checkout', '--', 'tools/gen.txt')
    await appendFile(path.join(fixture.root, 'packages', 'a', 'src', 'index.js'), '// edit\n')
    expect(await affected()).toEqual(['a'])
  })
})
