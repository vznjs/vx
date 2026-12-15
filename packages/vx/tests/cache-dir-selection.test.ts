// `--cache-dir` reaches every cache a run verb opens — the selection
// paths too. `--affected` owners, the picker and the watch sweep once
// opened a cache to load the staged configs; opening it at the
// workspace's default dir created `.vx/cache/cache.db` beside the
// one the user pointed at, and printed the schema notice against the
// wrong index.

import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { lock } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { discoverCliProjects, loadCliProjects } from '../src/cli/workspace-config.js'
import { skipAsRoot } from './helpers/nonroot-gate.js'
import { summarized } from './helpers/parity.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const VX = path.resolve(import.meta.dir, '..', 'src', 'bin.ts')
const TIMEOUT = 30_000

const CONFIG = `
  export default {
    tasks: {
      build: {
        exec: { command: 'echo built' },
        inputs: { files: ['src/**'], workspaceFiles: ['shared/**'] }, outputs: { files: [] }, cache: true,
      },
    },
  }
`

// Root writes anywhere, so the case skips there — unless VX_REQUIRE_NONROOT
// says CI expected to run it (see helpers/nonroot-gate.ts).
describe.skipIf(skipAsRoot('a cache directory this user cannot write into'))(
  'a cache directory this user cannot write into',
  () => {
    let root: string
    let ro: string
    beforeEach(async () => {
      root = await makeWorkspace({ prefix: 'vx-cache-dir-ro-' })
      ro = await mkdtemp(path.join(os.tmpdir(), 'vx-ro-cache-'))
      await addProject(root, 'app', { config: CONFIG, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
    })
    afterEach(async () => {
      const { chmod, readdir } = await import('node:fs/promises')
      await chmod(ro, 0o755)
      for (const f of await readdir(ro)) await chmod(path.join(ro, f), 0o755)
      await rm(root, { recursive: true, force: true })
      await rm(ro, { recursive: true, force: true })
    })

    const vx = async (
      args: string[],
      cacheDir: string | null = ro,
      bin = BIN,
    ): Promise<{ code: number; out: string; err: string }> => {
      const flags = cacheDir === null ? [] : ['--cache-dir', cacheDir]
      const proc = Bun.spawn([process.execPath, bin, ...args, ...flags], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, NO_COLOR: '1' },
      })
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { code, out, err }
    }

    it(
      'serves hits from it, saves nothing and records no run, saying so once',
      async () => {
        // A first run fills the cache as this user; then the directory and
        // its files stop being writable, the way a CI image's baked cache
        // or another user's `.vx` is (2026-10-16: serve hits). The task
        // writes an output, so the hit restores a file.
        const app = path.join(root, 'packages', 'app')
        await Bun.write(
          path.join(app, 'vx.config.mjs'),
          `export default { tasks: { build: {
            exec: { command: 'echo built && mkdir -p dist && cp src/index.js dist/' },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
          } } }`,
        )
        await Bun.write(path.join(app, '.gitignore'), 'dist/\n')
        const first = await vx(['run', 'build', '--all'])
        expect(`${first.code}\n${first.err}`).toStartWith('0\n')
        const { chmod, readdir, stat } = await import('node:fs/promises')
        for (const f of await readdir(ro)) await chmod(path.join(ro, f), 0o444)
        await chmod(ro, 0o555)
        const snapshot = async () =>
          Promise.all(
            (await readdir(ro)).sort().map(async (f) => {
              const s = await stat(path.join(ro, f))
              return `${f} ${s.size} ${s.mtimeMs}`
            }),
          )
        const before = await snapshot()
        await rm(path.join(app, 'dist'), { recursive: true })
        const hit = await vx(['run', 'build', '--all'])
        expect(`${hit.code}\n${hit.err}`).toStartWith('0\n')
        expect(hit.out + hit.err).toContain('local 1↓')
        const notice =
          /cache directory .* is not writable \(EACCES: [^\n]*\) — serving hits from it; this run saves nothing and records no history\. To save, make it writable by this user \(a container run as root leaves it root's\) or pass --cache-dir <path>\n/
        expect(hit.out + hit.err).toMatch(notice)
        // That one line is all it says: no per-write warning follows.
        expect((hit.out + hit.err).match(/\[vx\]/g)?.length).toBe(1)
        expect(hit.out + hit.err).not.toContain('internal error')
        expect(await Bun.file(path.join(app, 'dist', 'index.js')).text()).toBe('export {}\n')
        // A miss runs and is not saved.
        await Bun.write(path.join(app, 'src', 'index.js'), 'export {} // b\n')
        const miss = await vx(['run', 'build', '--all'])
        expect(`${miss.code}\n${miss.err}`).toStartWith('0\n')
        expect(miss.out).toContain('1 not saved')
        expect(miss.out + miss.err).not.toContain('1↑')
        expect(miss.out + miss.err).toMatch(notice)
        expect((miss.out + miss.err).match(/\[vx\]/g)?.length).toBe(1)
        expect(miss.out + miss.err).not.toContain('internal error')
        expect(await snapshot()).toEqual(before)
      },
      TIMEOUT,
    )

    it(
      'serves a hit looked up after another hit restored',
      async () => {
        // A restore queues output stamps; the next lookup wrote them and
        // failed its task with `attempt to write a readonly database`.
        // b's key folds a's outputs, so it is looked up after a restores.
        const config = (name: string, deps: string) => `export default { tasks: { build: {
          exec: { command: 'mkdir -p dist && echo ${name} > dist/out.txt' },
          dependsOn: [${deps}],
          inputs: { files: ['src/**'], ${deps === '' ? '' : "workspaceFiles: ['packages/a/dist/**'], tasks: []"} },
          outputs: { files: ['dist/**'] },
          cache: true,
        } } }`
        for (const [name, deps] of [
          ['a', ''],
          ['b', "'a#build'"],
        ] as const)
          await addProject(root, name, {
            config: config(name, deps),
            files: { 'src/i.js': name, '.gitignore': 'dist/\n' },
          })
        const git = gitIn(root)
        git('add', '-A')
        git('commit', '-q', '-m', 'two')
        expect((await vx(['run', 'build', '--all'])).code).toBe(0)
        const { chmod, readdir } = await import('node:fs/promises')
        for (const f of await readdir(ro)) await chmod(path.join(ro, f), 0o444)
        await chmod(ro, 0o555)
        for (const p of ['a', 'b'])
          await rm(path.join(root, 'packages', p, 'dist'), { recursive: true })
        const hit = await vx(['run', 'build', '--all'])
        expect(hit.out + hit.err).not.toContain('internal error')
        expect(hit.code).toBe(0)
        expect(await Bun.file(path.join(root, 'packages', 'b', 'dist', 'out.txt')).text()).toBe(
          'b\n',
        )
      },
      TIMEOUT,
    )

    it(
      'an index whose entries are in the shared store is refused by name, and read verbs read it',
      async () => {
        // Runs with a home keep their entries in the shared store, so the
        // workspace index holds no entry tables. Read-only (another user's
        // `.vx`), a run told it by VX_CACHE_DIR opens no store and tried to
        // add them: `attempt to write a readonly database`, as a bug in vx.
        // `vx last` wrote its packed hits out and failed the same.
        const local = path.join(root, '.vx', 'cache')
        const home = await mkdtemp(path.join(os.tmpdir(), 'vx-ro-home-'))
        const run = async (args: string[], cacheDir?: string) => {
          const env: Record<string, string | undefined> = {
            ...process.env,
            NO_COLOR: '1',
            HOME: home,
          }
          delete env['VX_CACHE_DIR']
          if (cacheDir !== undefined) env['VX_CACHE_DIR'] = cacheDir
          const proc = Bun.spawn([process.execPath, BIN, ...args], {
            cwd: root,
            stdout: 'pipe',
            stderr: 'pipe',
            env,
          })
          const [out, err, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ])
          return { code, out, err }
        }
        const { chmod, readdir } = await import('node:fs/promises')
        let names: string[] = []
        try {
          expect((await run(['run', 'build', '--all'])).code).toBe(0)
          expect((await run(['run', 'build', '--all'])).code).toBe(0)
          names = await readdir(local)
          for (const f of names) await chmod(path.join(local, f), 0o555)
          await chmod(local, 0o555)
          const refused = await run(['run', 'build', '--all'], local)
          expect(refused.code).toBe(1)
          expect(refused.err).toContain(
            `cache directory ${local} is not writable (EACCES: permission denied, access '${local}') and holds no entries this run reads; make it writable by this user, or pass --cache-dir <path>`,
          )
          expect(refused.err).not.toContain('SQLite')
          const last = await run(['last'])
          expect(`${last.code}\n${last.err}`).toStartWith('0\n')
          expect(last.out + last.err).not.toContain('SQLite')
        } finally {
          await chmod(local, 0o755)
          for (const f of names) await chmod(path.join(local, f), 0o755)
          await rm(home, { recursive: true, force: true })
        }
      },
      TIMEOUT,
    )

    it(
      'an empty one is refused the same way, with no SQLite stack',
      async () => {
        // No index yet: bun:sqlite threw `unable to open database file`
        // creating one, before the refusal ran (Growth's
        // readonly-cache-dir-crash.sh, 2026-10-16).
        const { chmod } = await import('node:fs/promises')
        await chmod(ro, 0o555)
        const r = await vx(['run', 'build', '--all'])
        expect(r.code).toBe(1)
        expect(r.err).toMatch(/cache directory .* is not writable \(EACCES: /)
        expect(r.err).not.toContain('SQLiteError')
        expect(r.err).not.toContain('\n    at ')
      },
      TIMEOUT,
    )

    it(
      'a reader evaluates live on it and stores nothing',
      async () => {
        // `vx show` reads the workspace's own cache (it takes no --cache-dir),
        // so that is the directory that stops being writable here.
        const own = path.join(root, '.vx', 'cache')
        const first = await vx(['run', 'build', '--all'], null)
        expect(`${first.code}\n${first.err}`).toStartWith('0\n')
        const { chmod, readdir } = await import('node:fs/promises')
        for (const f of await readdir(own)) await chmod(path.join(own, f), 0o444)
        await chmod(own, 0o555)
        try {
          const shown = await vx(['show'], null)
          expect(`${shown.code}\n${shown.err}`).toStartWith('0\n')
          expect(shown.out).toContain('app')
          // A config edited since `vx lock` is no store crash either: show
          // reads the lock, never the config. Bare vx, not the helper, which
          // locks the edit first.
          const config = path.join(root, 'packages', 'app', 'vx.config.mjs')
          await Bun.write(
            config,
            (await Bun.file(config).text()).replace("'echo built'", "'echo changed'"),
          )
          const edited = await vx(['show'], null, VX)
          expect(`${edited.code}\n${edited.err}`).toStartWith('0\n')
        } finally {
          await chmod(own, 0o755)
          // 0o755, not 0o644: the run leaves a directory there too (the
          // config bundle, `compiled/`), and rm cannot enter one without x.
          for (const f of await readdir(own)) await chmod(path.join(own, f), 0o755)
        }
      },
      TIMEOUT,
    )

    it(
      'a prune is refused up front with the directory named; a dry run still reads',
      async () => {
        const first = await vx(['run', 'build', '--all'])
        expect(`${first.code}\n${first.err}`).toStartWith('0\n')
        const { chmod, readdir } = await import('node:fs/promises')
        for (const f of await readdir(ro)) await chmod(path.join(ro, f), 0o444)
        await chmod(ro, 0o555)
        const pruned = await vx(['cache', 'clean', '--max-size', '1K'])
        expect(pruned.code).toBe(1)
        expect(pruned.err).toMatch(
          /^✗ vx cache clean  cache directory .* is not writable \(EACCES: /,
        )
        expect(pruned.err).not.toContain('\n    at ')
        const dry = await vx(['cache', 'clean', '--max-size', '1K', '--dry'])
        expect(`${dry.code}\n${dry.err}`).toStartWith('0\n')
      },
      TIMEOUT,
    )

    it(
      'a read-only checkout with no cache yet says so in one line, and so does a verb writing the tree',
      async () => {
        // `.vx` stops being writable: the cache directory cannot be created
        // under it, and neither can .vx/projects.lock.
        const { chmod, rm } = await import('node:fs/promises')
        expect((await vx(['lock'], null)).code).toBe(0)
        // A fresh checkout has no .vx/cache (gitignored), though `vx lock` made one here.
        await rm(path.join(root, '.vx', 'cache'), { recursive: true, force: true })
        await chmod(path.join(root, '.vx'), 0o555)
        try {
          const ran = await vx(['run', 'build', '--all'], null, VX)
          expect(ran.code).toBe(1)
          expect(ran.err).toMatch(
            /^✗ vx run  cannot create cache directory .*\.vx\/cache \(EACCES: /,
          )
          expect(ran.err).toContain('--cache-dir <path>')
          expect(ran.err).not.toContain('\n    at ')
          // A reading verb needs no cache to exist (E-38): it reads here.
          const shown = await vx(['show'], null)
          expect(`${shown.code}\n${shown.err}`).toBe('0\n')
          // A lock that changes nothing writes nothing, so it passes here.
          const same = await vx(['lock'], null)
          expect(`${same.code}\n${same.err}`).toBe('0\n')
          const config = path.join(root, 'packages', 'app', 'vx.config.mjs')
          await Bun.write(
            config,
            (await Bun.file(config).text()).replace("'echo built'", "'echo changed'"),
          )
          const locked = await vx(['lock'], null)
          expect(locked.code).toBe(1)
          expect(locked.err).toMatch(
            /^vx: EACCES: permission denied, open '.*\.vx\/projects\.lock' — a path vx must write is not writable by this user\n$/,
          )
        } finally {
          await chmod(path.join(root, '.vx'), 0o755)
        }
      },
      TIMEOUT,
    )
  },
)

describe('the run’s --cache-dir reaches selection', () => {
  let root: string
  let elsewhere: string
  // What the workspace's own cache dir holds besides the config bundle,
  // which lives there whatever `cache.dir` says.
  const defaultCache = (dir: string): string[] => {
    const cache = path.join(dir, '.vx', 'cache')
    const own = new Set(['compiled'])
    return existsSync(cache) ? readdirSync(cache).filter((n) => !own.has(n)) : []
  }
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-cache-dir-sel-' })
    elsewhere = await mkdtemp(path.join(os.tmpdir(), 'vx-cache-dir-elsewhere-'))
    await addProject(root, 'app', { config: CONFIG, files: { 'src/index.js': 'export {}\n' } })
    await Bun.write(path.join(root, 'shared', 'schema.json'), '{}')
    await lock(root)
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
  })

  it('loadCliProjects opens no cache, at the given dir or the workspace default', async () => {
    const metas = await discoverCliProjects(root)
    const staged = await loadCliProjects(root, metas, 'all', { cacheDir: elsewhere })
    expect([...staged.keys()]).toEqual(['app'])
    expect(existsSync(path.join(elsewhere, 'cache.db'))).toBe(false)
    expect(defaultCache(root)).toEqual([])
  })

  it(
    'an --affected run over an orphan change keeps every cache under --cache-dir',
    async () => {
      // An uncommitted edit to a path no project owns: `--affected` asks the
      // staged configs which task's workspaceFiles glob claims it.
      await Bun.write(path.join(root, 'shared', 'schema.json'), '{"v":2}')
      const proc = Bun.spawn(
        [process.execPath, BIN, 'run', 'build', '--filter', '[HEAD]', '--cache-dir', elsewhere],
        { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } },
      )
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect(`${code}\n${err}${out}`).toStartWith('0\n')
      expect(out + err).toContain('app')
      expect(existsSync(path.join(elsewhere, 'cache.db'))).toBe(true)
      expect(defaultCache(root)).toEqual([])
    },
    TIMEOUT,
  )
})

// nx#7692: two checkouts of one commit at different paths derived
// different keys, so a cache they shared never hit across them.
describe('two checkouts of one commit sharing --cache-dir', () => {
  it(
    'the second checkout, at another and longer path, restores what the first saved',
    async () => {
      const first = await makeWorkspace({ prefix: 'vx-two-checkouts-' })
      const parent = await mkdtemp(path.join(os.tmpdir(), 'vx-two-checkouts-other-'))
      const shared = await mkdtemp(path.join(os.tmpdir(), 'vx-two-checkouts-cache-'))
      try {
        await addProject(first, 'app', {
          config: `
            export default {
              tasks: {
                build: {
                  exec: { command: 'mkdir -p dist && cat src/in.txt > dist/out.txt' },
                  inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
                },
              },
            }
          `,
          files: { 'src/in.txt': 'v1\n' },
        })
        const git = gitIn(first)
        git('add', '-A')
        git('commit', '-q', '-m', 'init')
        const second = path.join(parent, 'a', 'deeper', 'checkout')
        git('clone', '-q', first, second)

        const statusIn = async (cwd: string) =>
          (await summarized(cwd, ['build', '--all', '--cache-dir', shared])).tasks.get(
            'app#build',
          )?.['status']
        expect(await statusIn(first)).toBe('success')
        expect(await statusIn(second)).toBe('cache-hit')
        expect(await Bun.file(path.join(second, 'packages', 'app', 'dist', 'out.txt')).text()).toBe(
          'v1\n',
        )
      } finally {
        await rm(first, { recursive: true, force: true })
        await rm(parent, { recursive: true, force: true })
        await rm(shared, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})

// No workspace edit makes a --cache-dir usable, so watching on after the
// first cycle refused it idled forever under a "watching" line.
describe('a cache dir that cannot be made', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-cache-dir-file-' })
    await addProject(root, 'app', { config: CONFIG, files: { 'src/index.js': 'export {}\n' } })
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    await Bun.write(path.join(root, 'blocked'), '')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'vx watch refuses it as vx run does, and exits',
    async () => {
      for (const verb of ['run', 'watch']) {
        const proc = Bun.spawn(
          [
            process.execPath,
            BIN,
            verb,
            'build',
            '--all',
            '--cache-dir',
            path.join(root, 'blocked'),
          ],
          {
            cwd: root,
            stdout: 'pipe',
            stderr: 'pipe',
            env: { ...process.env, NO_COLOR: '1' },
            timeout: 15_000,
          },
        )
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        expect({ verb, signal: proc.signalCode, code }).toEqual({ verb, signal: null, code: 1 })
        expect(err).toContain('is a file, not a directory')
        expect(out + err).not.toContain('watching')
      }
    },
    TIMEOUT,
  )
})
